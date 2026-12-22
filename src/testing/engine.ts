import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { SCENARIOS, CATALOG_VERSION, scenarioForRun } from './catalog.js';
import {
  applyAnswers,
  evaluate,
  initialAssertions,
  manualAssertions,
  minimizeEvidence,
  noEvidence,
} from './assertions.js';
import {
  corruptSignature,
  DC_API_PROTOCOL,
  digest,
  type Backend,
  type DcApiResponse,
} from './eudiplo.js';
import {
  finish,
  record,
  type ManualAnswer,
  type Run,
  type RunControl,
  type Scenario,
  type SessionEvidence,
  type Step,
  type Workspace,
} from './types.js';
import { BackendRegistry } from './backends.js';
import type { RunStore, WorkspaceStore } from './store.js';
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export const equalSecret = (a: string, b: string) =>
  timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
/** How long a run waits for the wallet unless the caller says otherwise. */
export const DEFAULT_TIMEOUT_SECONDS = 600;
export type CreateRunInput = {
  workspaceId: string;
  scenarioId: string;
  timeoutSeconds?: number;
};
/** 128-bit random, URL-safe. The workspace link is the access right, so it must not be guessable. */
export const newWorkspaceId = () => randomBytes(16).toString('base64url');
export const workspaceIdPattern = /^[A-Za-z0-9_-]{22}$/;
/** An error message short enough for a log line or a verdict, without URLs or secrets. */
export function redactedDetail(error: unknown) {
  if (!(error instanceof Error) || !error.message)
    return 'Unknown backend error';
  return error.message
    .replace(
      /(authorization|bearer|token|secret|password)\s*[=:]\s*[^\s,;]+/gi,
      '$1=[redacted]',
    )
    .replace(/https?:\/\/[^\s,;]+/gi, '[URL redacted]')
    .slice(0, 240);
}
export class Engine {
  private backends: BackendRegistry;
  /** Ticks in flight, so a run is polled by one caller at a time and the others share the result. */
  private ticking = new Map<string, Promise<void>>();
  private cleaning = new Set<string>();
  readonly catalog: Scenario[];
  constructor(
    public store: RunStore,
    public workspaces: WorkspaceStore,
    backend: Backend | BackendRegistry,
    private options: {
      publicOrigin: string;
      retentionMs: number;
      pollMs: number;
      versions: Run['versions'];
      /** Defaults to the built-in catalog; tests and later custom catalogs pass their own. */
      catalog?: Scenario[];
      /** Runs one workspace may hold at a time (default 500). */
      maxRunsPerWorkspace?: number;
      /** Runs the instance holds at a time, over all workspaces (default 10000). */
      maxRuns?: number;
    },
  ) {
    this.catalog = options.catalog ?? SCENARIOS;
    this.backends =
      backend instanceof BackendRegistry
        ? backend
        : new BackendRegistry([
            {
              backend,
              binding: {
                profileId: 'default',
                instanceId: 'default',
                tenantId: 'eudiplo-config',
                configVersion: 'default',
                eudiploVersion: options.versions.eudiplo,
                identityHash: digest(JSON.stringify(options.versions)),
              },
            },
          ]);
  }
  backendProfiles() {
    return this.backends.profiles();
  }
  async createWorkspace(input: Pick<Workspace, 'tester' | 'wallet'>) {
    const now = new Date().toISOString();
    const workspace: Workspace = {
      id: newWorkspaceId(),
      ...input,
      createdAt: now,
      lastSeenAt: now,
    };
    await this.workspaces.put(workspace);
    return workspace;
  }
  /** Looks up a workspace and marks it as used, which keeps it from expiring. */
  async workspace(id: string) {
    if (!workspaceIdPattern.test(id))
      throw new ApiError(404, 'Workspace not found');
    const workspace = await this.workspaces.get(id);
    if (!workspace || this.workspaceExpired(workspace))
      throw new ApiError(404, 'Workspace not found');
    // Touch at most once a minute to keep writes rare.
    if (Date.now() - Date.parse(workspace.lastSeenAt) > 60000) {
      workspace.lastSeenAt = new Date().toISOString();
      await this.workspaces.put(workspace);
    }
    return workspace;
  }
  async updateWorkspace(
    id: string,
    changes: Partial<Pick<Workspace, 'tester' | 'wallet'>>,
  ) {
    const workspace = await this.workspace(id);
    const next = { ...workspace, ...changes, lastSeenAt: new Date().toISOString() };
    await this.workspaces.put(next);
    return next;
  }
  private workspaceExpired(workspace: Workspace) {
    return (
      Date.parse(workspace.lastSeenAt) + this.options.retentionMs <= Date.now()
    );
  }
  async runs(workspaceId: string) {
    return (await this.store.listByOwner(workspaceId)).filter(
      (r) => !r.deleted && Date.parse(r.expiresAt) > Date.now(),
    );
  }
  async create(input: CreateRunInput) {
    const workspace = await this.workspace(input.workspaceId);
    const scenario = this.catalog.find((s) => s.id === input.scenarioId);
    if (!scenario) throw new ApiError(404, 'Unknown scenario');
    if (
      (await this.runs(workspace.id)).length >=
      (this.options.maxRunsPerWorkspace ?? 500)
    )
      throw new ApiError(
        429,
        'This workspace holds its maximum number of runs; delete old runs or start a new workspace',
      );
    if ((await this.store.count()) >= (this.options.maxRuns ?? 10000))
      throw new ApiError(429, 'Retained run limit reached; delete old runs');
    const id = randomUUID();
    const now = new Date();
    const instantiated = scenarioForRun(scenario, id, now);
    const steps: Run['steps'] = instantiated.steps.map((definition) => {
      let backend: Step['backend'];
      try {
        backend = this.backends.snapshot(definition.backendProfile);
      } catch {
        throw new ApiError(
          503,
          `Backend profile ${definition.backendProfile} is not configured`,
        );
      }
      return {
        definition,
        backend,
        state: 'preparing',
        assertions: initialAssertions(definition),
        observations: [],
      };
    });
    const run: Run = {
      id,
      owner: workspace.id,
      scenario: instantiated,
      state: 'preparing',
      verdict: null,
      manual: manualAssertions(instantiated),
      answers: {},
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      deadlineAt: new Date(
        now.getTime() + (input.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
      ).toISOString(),
      expiresAt: new Date(
        now.getTime() + this.options.retentionMs,
      ).toISOString(),
      currentStep: 0,
      steps,
      wallet: workspace.wallet,
      versions: { ...this.options.versions, catalog: CATALOG_VERSION },
      events: [],
    };
    record(run, 'run.created');
    if (scenario.availability !== 'ready')
      finish(run, 'skipped', scenario.unavailableReason!);
    await this.store.create(run);
    await this.tick(id);
    return { run: (await this.store.get(id))! };
  }
  async lookup(id: string) {
    const run = await this.store.get(id);
    if (!run || run.deleted || Date.parse(run.expiresAt) <= Date.now())
      throw new ApiError(404, 'Run not found');
    return run;
  }
  /**
   * Moves a run forward: starts the next step, polls EUDIPLO, evaluates. Concurrent
   * calls for the same run share one pass.
   */
  tick(id: string): Promise<void> {
    const running = this.ticking.get(id);
    if (running) return running;
    const pass = this.advance(id).finally(() => this.ticking.delete(id));
    this.ticking.set(id, pass);
    return pass;
  }
  /** Changes a run and drops what a finished step no longer needs. */
  private update<T>(id: string, operation: (run: Run) => Promise<T> | T) {
    return this.store.update(id, async (run) => {
      const result = await operation(run);
      minimizeEvidence(run);
      return result;
    });
  }
  // EUDIPLO is never called inside a store update: updates run one after another, so a slow
  // backend would hold up every other run. Each pass decides under the lock what to do, does
  // the network call outside, and applies the result in a second update that checks the run
  // is still where it was.
  private async advance(id: string) {
    let startIndex: number | undefined;
    let poll: { index: number; sessionId: string; backend: Step['backend'] } | undefined;
    await this.update(id, (run) => {
      if (run.deleted || run.state === 'finished') return;
      // The server side is done; only checklist answers can finish the run now.
      if (run.state === 'awaiting_tester') {
        evaluate(run);
        return;
      }
      if (Date.now() >= Date.parse(run.deadlineAt)) {
        const problem = run.steps[run.currentStep].pollError;
        if (problem)
          finish(run, 'error', 'Backend evidence unavailable at deadline');
        else noEvidence(run, 'Deadline reached without all required evidence');
        return;
      }
      const step = run.steps[run.currentStep];
      if (step.state === 'preparing') {
        if (step.startedAt) {
          if (Date.now() - Date.parse(step.startedAt) > 30000)
            finish(
              run,
              'error',
              'Interrupted or timed-out scenario preparation; create a new run',
            );
          return;
        }
        // Persist the reservation before external effects so a step is never started twice.
        step.startedAt = new Date().toISOString();
        startIndex = run.currentStep;
        record(run, 'step.preparing');
        return;
      }
      if (
        step.definition.httpStatus === undefined &&
        step.sessionId &&
        (!step.lastPolledAt ||
          Date.now() - Date.parse(step.lastPolledAt) >= this.options.pollMs)
      ) {
        step.lastPolledAt = new Date().toISOString();
        poll = {
          index: run.currentStep,
          sessionId: step.sessionId,
          backend: step.backend,
        };
        return;
      }
      evaluate(run);
    });
    if (poll) {
      const { index, sessionId, backend } = poll;
      let session: SessionEvidence | undefined;
      let failure: unknown;
      try {
        session = await this.backends.resolve(backend).session(sessionId);
      } catch (error) {
        failure = error ?? new Error('Unknown backend error');
      }
      await this.update(id, (run) => {
        const step = run.steps[index];
        // The run moved on while EUDIPLO answered: the evidence no longer applies.
        if (
          run.deleted ||
          run.state !== 'awaiting_wallet' ||
          run.currentStep !== index ||
          step.sessionId !== sessionId
        )
          return;
        if (!session) {
          if (!step.pollError) {
            console.error(
              `EUDIPLO session retrieval failed (run ${run.id}, step ${step.definition.id}, profile ${step.definition.backendProfile}): ${redactedDetail(failure)}`,
            );
            record(run, 'session.unavailable');
          }
          step.pollError = 'Could not retrieve valid backend evidence';
          return;
        }
        if (JSON.stringify(session) !== JSON.stringify(step.session))
          record(run, 'session.changed', session.status);
        step.session = session;
        step.pollError = undefined;
        if (Date.now() >= Date.parse(run.deadlineAt)) {
          noEvidence(run, 'Evidence arrived after the run deadline');
          return;
        }
        evaluate(run);
      });
    }
    if (startIndex !== undefined) {
      const reserved = (await this.store.get(id))!;
      const step = reserved.steps[startIndex];
      try {
        const result = await this.backends
          .resolve(step.backend)
          .start(step.definition);
        if (!result.sessionId || !result.uri)
          throw new Error(
            'Backend did not return a session and interaction URI',
          );
        if (step.definition.channel === 'dc-api' && !result.dcApi?.request)
          throw new Error(
            'Backend did not return a Digital Credentials API request',
          );
        await this.update(id, (run) => {
          const current = run.steps[startIndex!];
          current.sessionId = result.sessionId;
          if (run.state === 'finished' || run.deleted) return;
          if (current.definition.channel === 'dc-api') {
            // The browser hands the request over; there is no link or QR code.
            let responseUri: unknown;
            try {
              responseUri = JSON.parse(
                Buffer.from(
                  result.dcApi!.request.split('.')[1],
                  'base64url',
                ).toString(),
              ).response_uri;
            } catch {
              /* Reported below. */
            }
            if (typeof responseUri !== 'string') {
              finish(
                run,
                'error',
                'Backend did not return a Digital Credentials API request',
              );
              return;
            }
            current.dcApi = {
              protocol: DC_API_PROTOCOL,
              request: result.dcApi!.request,
              responseUri,
            };
          } else {
            current.uri = result.uri;
            current.crossDeviceUri = result.crossDeviceUri;
          }
          if (current.definition.kind === 'fault') {
            const uri = new URL(result.uri);
            const sourceUri = uri.searchParams.get('request_uri');
            if (!sourceUri) {
              finish(
                run,
                'error',
                'Protocol fault requires an offer with request_uri',
              );
              return;
            }
            const token = randomBytes(32).toString('base64url');
            current.fault = { sourceUri, token };
            const faultUri = `${this.options.publicOrigin}/protocol/${id}/${token}/request`;
            uri.searchParams.set('request_uri', faultUri);
            current.uri = uri.toString();
            if (result.crossDeviceUri) {
              const cross = new URL(result.crossDeviceUri);
              cross.searchParams.set('request_uri', faultUri);
              current.crossDeviceUri = cross.toString();
            }
          }
          current.state = 'awaiting_wallet';
          run.state = 'awaiting_wallet';
          record(run, 'step.ready');
        });
      } catch (error) {
        const detail = redactedDetail(error);
        console.error(
          `EUDIPLO offer preparation failed (run ${id}, step ${step.definition.id}, profile ${step.definition.backendProfile}): ${detail}`,
        );
        await this.update(id, (run) => {
          finish(run, 'error', `Could not prepare backend scenario: ${detail}`);
        });
      }
    }
    // Advancing a step is visible as preparing until the next tick; no offer is re-used.
  }
  async faultRequest(id: string, token: string, method: string, body?: string) {
    const current = (run: Run) => {
      const step = run.steps[run.currentStep];
      if (
        run.deleted ||
        run.state === 'finished' ||
        !step.fault ||
        !equalSecret(step.fault.token, token) ||
        Date.parse(run.deadlineAt) <= Date.now()
      ) {
        throw new ApiError(404, 'Request not found');
      }
      return step as Step & { fault: NonNullable<Step['fault']> };
    };
    const source = await this.update(id, (run) => {
      const step = current(run);
      const httpStatus = step.definition.httpStatus;
      if (httpStatus === undefined)
        return { uri: step.fault.sourceUri, backend: step.backend };
      step.fault.deliveredAt ??= new Date().toISOString();
      step.fault.servedHttpStatus = httpStatus;
      record(run, 'fault.http.served', `HTTP ${httpStatus}`);
      return httpStatus;
    });
    if (typeof source === 'number') return source;
    let result: ReturnType<typeof corruptSignature> | undefined;
    let failure: unknown;
    try {
      result = corruptSignature(
        await this.backends
          .resolve(source.backend)
          .requestObject(source.uri, method, body),
      );
    } catch (error) {
      failure = error ?? new Error('Unknown backend error');
    }
    return this.update(id, (run) => {
      const step = current(run);
      if (!result) {
        console.error(
          `EUDIPLO request-object retrieval failed (run ${run.id}, step ${step.definition.id}, profile ${step.definition.backendProfile}): ${redactedDetail(failure)}`,
        );
        finish(
          run,
          'error',
          'Could not verify and activate the signature fault',
        );
        return null;
      }
      step.fault.deliveredAt = new Date().toISOString();
      step.fault.originalSha256 = result.originalSha256;
      step.fault.mutatedSha256 = result.mutatedSha256;
      record(run, 'fault.served', 'invalid_signature');
      return result.jwt;
    });
  }
  /**
   * Takes what navigator.credentials.get returned on the page and forwards it to
   * the verifier. The verdict still comes from the EUDIPLO session, like for a
   * response the wallet posts itself.
   */
  async dcApiResponse(id: string, body: DcApiResponse) {
    const run = await this.lookup(id);
    const step = run.steps[run.currentStep];
    if (
      run.state === 'finished' ||
      step.state !== 'awaiting_wallet' ||
      !step.dcApi ||
      Date.parse(run.deadlineAt) <= Date.now()
    )
      throw new ApiError(
        409,
        'This run is not waiting for a Digital Credentials API response',
      );
    const backend = this.backends.resolve(step.backend);
    if (!backend.dcApiResponse)
      throw new ApiError(501, 'This backend has no Digital Credentials API support');
    let status: number;
    try {
      status = await backend.dcApiResponse(step.dcApi.responseUri, body);
    } catch (error) {
      console.error(
        `EUDIPLO DC API response delivery failed (run ${run.id}, step ${step.definition.id}, profile ${step.definition.backendProfile}): ${redactedDetail(error)}`,
      );
      throw new ApiError(502, 'Could not deliver the wallet response to EUDIPLO');
    }
    const accepted = status >= 200 && status < 300;
    await this.store.update(id, async (current) => {
      // Only the outcome is kept; the response itself holds the presentation.
      record(
        current,
        accepted ? 'dcapi.response.delivered' : 'dcapi.response.refused',
        'error' in body ? `wallet error ${body.error}` : `HTTP ${status}`,
      );
    });
    if (!accepted)
      throw new ApiError(
        422,
        `EUDIPLO refused the wallet response (HTTP ${status})`,
      );
    // Poll right away, whatever the poll interval says.
    await this.store.update(id, async (current) => {
      current.steps[current.currentStep].lastPolledAt = undefined;
    });
    // A pass that began before the delivery may hold older evidence; let it end first.
    await this.ticking.get(id);
    await this.tick(id);
    return this.lookup(id);
  }
  /** Records the wallet's same-device redirect and returns the run it belongs to. */
  async redirectReceived(sessionId: string) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(sessionId)) return undefined;
    const run = await this.store.findBySession(sessionId);
    if (!run || run.deleted) return undefined;
    await this.store.update(run.id, async (current) => {
      record(current, 'redirect.received', sessionId);
    });
    return run;
  }
  /** Stores checklist answers and re-evaluates. Answers can change until the run finishes. */
  async answer(id: string, answers: Record<string, ManualAnswer>) {
    await this.tick(id);
    return this.update(id, (run) => {
      if (run.deleted) throw new ApiError(404, 'Run not found');
      if (run.state === 'finished')
        throw new ApiError(409, 'The run is finished; start a new run to retry');
      const known = new Set(run.manual.map((a) => a.id));
      for (const key of Object.keys(answers))
        if (!known.has(key))
          throw new ApiError(400, `Unknown checklist item ${key}`);
      applyAnswers(run, answers);
      evaluate(run);
      return run;
    });
  }
  /** Runs a scenario control, e.g. revoking the credential issued in an earlier step. */
  async control(id: string, controlId: string) {
    const run = await this.lookup(id);
    const control = run.scenario.controls?.find((c) => c.id === controlId);
    if (!control) throw new ApiError(404, 'Unknown control');
    if (!controlAvailable(run, control))
      throw new ApiError(409, 'This control is not available in the current step');
    const step = run.steps.find((s) => s.definition.id === control.stepId);
    if (!step?.sessionId)
      throw new ApiError(409, 'The step holding the credential has no session');
    try {
      await this.backends
        .resolve(step.backend)
        .setStatus(step.sessionId, control.status);
    } catch (error) {
      console.error(
        `EUDIPLO status update failed (run ${run.id}, control ${control.id}): ${redactedDetail(error)}`,
      );
      throw new ApiError(502, 'EUDIPLO could not update the credential status');
    }
    return this.store.update(id, async (current) => {
      current.controlsUsed = { ...current.controlsUsed, [control.id]: new Date().toISOString() };
      record(current, 'control.applied', `${control.id}: status ${control.status}`);
      return current;
    });
  }
  async delete(id: string) {
    await this.update(id, (run) => {
      finish(run, 'inconclusive', 'Run cancelled by caller');
      run.deleted = true;
      record(run, 'run.deleted');
    });
    await this.cleanup(id);
  }
  private async cleanup(id: string) {
    // One cleanup per run at a time: a second one would delete the same sessions again.
    if (this.cleaning.has(id)) return;
    this.cleaning.add(id);
    try {
      const run = await this.store.get(id);
      if (!run) return;
      // Wait for an in-flight offer creation to attach its session before cleanup.
      if (
        run.steps.some(
          (s) =>
            s.startedAt &&
            !s.sessionId &&
            Date.now() - Date.parse(s.startedAt) < 30000,
        )
      )
        return;
      const cleaned: string[] = [];
      let complete = true;
      for (const step of run.steps) {
        if (!step.sessionId || step.cleaned) continue;
        try {
          await this.backends.resolve(step.backend).deleteSession(step.sessionId);
          cleaned.push(step.sessionId);
        } catch (error) {
          console.error(
            `EUDIPLO session cleanup failed (run ${run.id}, step ${step.definition.id}, profile ${step.definition.backendProfile}): ${redactedDetail(error)}`,
          );
          // Keep the tombstone for the next cleanup attempt.
          complete = false;
          break;
        }
      }
      if (cleaned.length)
        await this.store.update(id, async (current) => {
          for (const step of current.steps)
            if (step.sessionId && cleaned.includes(step.sessionId)) step.cleaned = true;
        });
      if (complete) await this.store.delete(id);
    } finally {
      this.cleaning.delete(id);
    }
  }
  async sweep() {
    const expired = (await this.workspaces.list()).filter((w) =>
      this.workspaceExpired(w),
    );
    const due = new Map<string, Run>();
    for (const workspace of expired) {
      for (const run of await this.store.listByOwner(workspace.id))
        due.set(run.id, { ...run, deleted: true });
      await this.workspaces.delete(workspace.id);
    }
    for (const run of await this.store.listDue(new Date().toISOString()))
      if (!due.has(run.id)) due.set(run.id, run);
    // Runs are independent, so a slow EUDIPLO answer for one does not delay the others.
    const runs = [...due.values()];
    const workers = Array.from({ length: Math.min(8, runs.length) }, async () => {
      for (let run = runs.pop(); run; run = runs.pop()) {
        try {
          if (run.deleted || Date.parse(run.expiresAt) <= Date.now())
            await this.delete(run.id);
          else if (run.state !== 'finished') await this.tick(run.id);
        } catch {
          /* Transient errors are retried on the next sweep. */
        }
      }
    });
    await Promise.all(workers);
  }
  async ready() {
    await this.store.count();
    await this.backends.health();
  }
}
export function controlAvailable(run: Run, control: RunControl) {
  if (run.state === 'finished' || run.deleted) return false;
  if (!control.availableFromStep) return true;
  const from = run.steps.findIndex(
    (s) => s.definition.id === control.availableFromStep,
  );
  return from >= 0 && run.currentStep >= from;
}
export function liveRun(run: Run) {
  const steps = run.steps.map((step) => ({
    id: step.definition.id,
    kind: step.definition.kind,
    /** What the wallet should do: complete it, or refuse (rejected, verifier_rejects). */
    expected: step.definition.expected,
    state: step.state,
    instruction: step.definition.instruction ?? null,
    backend: step.backend ?? null,
    interaction: {
      uri: step.uri ?? null,
      crossDeviceUri: step.crossDeviceUri ?? null,
      transactionCode: step.definition.txCode ?? null,
      /** Set instead of uri: the page passes it to navigator.credentials.get. */
      dcApi: step.dcApi
        ? { protocol: step.dcApi.protocol, request: step.dcApi.request }
        : null,
    },
    assertions: step.assertions.filter((a) => a.source !== 'wallet'),
    backendStatus: step.session?.status ?? null,
    backendError: step.pollError ?? null,
  }));
  return {
    id: run.id,
    workspaceId: run.owner,
    scenarioId: run.scenario.id,
    scenarioLabel: run.scenario.label,
    scenarioVersion: run.scenario.version,
    state: run.state,
    completed: run.state === 'finished',
    passed: run.verdict === null ? null : run.verdict === 'passed',
    verdict: run.verdict,
    attested: run.verdict === 'passed' ? !!run.attested : null,
    reason: run.reason ?? null,
    awaitingTester: run.state === 'awaiting_tester',
    noEvidence: run.serverNoEvidence ?? null,
    currentStep: steps[run.currentStep],
    steps,
    checklist: (run.scenario.manual ?? []).map((check) => {
      const assertion = run.manual.find((a) => a.id === check.id);
      return {
        id: check.id,
        ask: check.ask,
        expect: check.expect,
        blocking: check.blocking ?? true,
        status: assertion?.status ?? 'pending',
        answer: run.answers[check.id]?.answer ?? null,
        note: run.answers[check.id]?.note ?? null,
      };
    }),
    controls: (run.scenario.controls ?? []).map((control) => ({
      id: control.id,
      label: control.label,
      available: controlAvailable(run, control),
      usedAt: run.controlsUsed?.[control.id] ?? null,
    })),
    assertions: [
      ...steps.flatMap((step) =>
        step.assertions.map((assertion) => ({
          ...assertion,
          stepId: step.id,
        })),
      ),
      ...run.manual.map((assertion) => ({ ...assertion, stepId: null })),
    ],
    wallet: run.wallet,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    deadlineAt: run.deadlineAt,
    expiresAt: run.expiresAt,
    pollAfterMs: run.state === 'finished' ? null : 1000,
  };
}
