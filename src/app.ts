import express, {
  type Request,
  type Response,
  type NextFunction,
} from 'express';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import QRCode from 'qrcode';
import { CATALOG_VERSION } from './testing/catalog.js';
import { SDK_VERSION } from './testing/sdk-version.js';
import {
  Engine,
  ApiError,
  DEFAULT_TIMEOUT_SECONDS,
  equalSecret,
  liveRun,
  redactedDetail,
} from './testing/engine.js';
import {
  feed,
  PublishError,
  publishFromRuns,
  publishFromUpload,
} from './testing/published.js';
import {
  auditReport,
  junitReport,
  workspaceJunitReport,
} from './testing/report.js';
import type { ManualAnswer, Workspace } from './testing/types.js';
import {
  MissingRun,
  PublishedStoreFull,
  type PublishedStore,
} from './testing/store.js';
import type { TenantTrust } from './testing/trust.js';
/** An error's name, message and first stack frames, without URLs or secrets. */
function redactedStack(error: unknown) {
  if (!(error instanceof Error)) return 'non-error value thrown';
  const frames = (error.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 6)
    .map(shortFrame);
  return [`${error.name}: ${redactedDetail(error)}`, ...frames].join(' | ');
}
/** A stack frame with its file named from src/, dist/ or node_modules/ instead of the full path. */
function shortFrame(line: string) {
  const frame = line.trim();
  for (const directory of ['/node_modules/', '/dist/', '/src/']) {
    const at = frame.indexOf(directory);
    if (at < 0) continue;
    return `${frame.slice(0, frame.lastIndexOf(' ', at) + 1)}(${frame.slice(at + 1)}`;
  }
  return frame;
}
/** The HTTP status and the message a client gets for an error; details stay in the log. */
function failure(error: unknown): { status: number; message: string } {
  if (error instanceof PublishError) return { status: 400, message: error.message };
  if (error instanceof PublishedStoreFull)
    return {
      status: 409,
      message: 'Published results are at their limit; ask the operator to remove old ones',
    };
  if (error instanceof ApiError) return { status: error.status, message: error.message };
  if (error instanceof MissingRun) return { status: 404, message: 'Run not found' };
  if ((error as { status?: number })?.status === 413)
    return { status: 413, message: 'Request body too large' };
  if (error instanceof SyntaxError) return { status: 400, message: 'Invalid JSON body' };
  return { status: 500, message: 'Internal service error' };
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
function text(value: unknown, name: string, max = 128): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new ApiError(400, `Invalid ${name}`);
  return value;
}
function integer(value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  const result = Number(value);
  if (
    typeof value === 'boolean' ||
    value === null ||
    value === '' ||
    !Number.isInteger(result) ||
    result < min ||
    result > max
  )
    throw new ApiError(400, `Expected integer between ${min} and ${max}`);
  return result;
}
function optionalText(value: unknown, name: string, max = 128) {
  return value === undefined || value === null || value === ''
    ? undefined
    : text(value, name, max);
}
function walletInput(value: unknown): Workspace['wallet'] {
  if (!object(value)) throw new ApiError(400, 'Expected wallet metadata');
  const wallet: Workspace['wallet'] = { name: text(value.name, 'wallet.name') };
  for (const key of ['version', 'platform', 'device'] as const) {
    const item = optionalText(value[key], `wallet.${key}`);
    if (item) wallet[key] = item;
  }
  return wallet;
}
/** Requests per client address and hour; 0 or unset switches a limit off. */
export type RateLimits = {
  /** POST /v1/workspaces */
  workspaces?: number;
  /** POST /v1/workspaces/<id>/runs */
  runs?: number;
  /** POST /v1/workspaces/<id>/publish and POST /v1/uploads */
  publish?: number;
};
/** The address a limit counts by: an IPv4 address, or the /64 of an IPv6 address. */
export function clientKey(address: string | undefined) {
  if (!address) return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  if (!address.includes(':')) return address;
  // A client usually owns a whole /64, so the last 64 bits do not tell clients apart.
  const [head, tail = ''] = address.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::')
    ? [...left, ...Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => '0'), ...right]
    : left;
  return `${groups.slice(0, 4).join(':')}::/64`;
}
/**
 * Counts requests per key in fixed windows. Returns 0 when the request is within the limit,
 * otherwise the seconds until the window ends.
 */
export function rateLimiter(max: number, windowMs: number, now = () => Date.now()) {
  const windows = new Map<string, { count: number; endsAt: number }>();
  return (key: string) => {
    const time = now();
    // Bound the memory: forget ended windows once many keys have been seen.
    if (windows.size >= 10000)
      for (const [k, w] of windows) if (w.endsAt <= time) windows.delete(k);
    let window = windows.get(key);
    if (!window || window.endsAt <= time) {
      window = { count: 0, endsAt: time + windowMs };
      windows.set(key, window);
    }
    if (window.count >= max) return Math.max(1, Math.ceil((window.endsAt - time) / 1000));
    window.count++;
    return 0;
  };
}
// Access model: the workspace ID (128-bit random) and run IDs (UUID v4) are
// capabilities. Anyone holding the link can use that workspace. Protect the
// whole instance at the proxy (SSO or IP allow-list) when it is reachable
// beyond a trusted network.
export function createApp(
  engine: Engine,
  options: {
    publicDir: string;
    publicOrigin: string;
    trust?: () => TenantTrust[];
    /** Published results; without it the publish routes answer 404. */
    published?: PublishedStore;
    /** Bearer token that may remove published results; without it removal is off. */
    adminToken?: string;
    /** The built page (dist/web/browser); without it / and /w/<id> answer 503. */
    webDir?: string;
    /** Per-client limits on the routes that store something; without it nothing is limited. */
    rateLimits?: RateLimits;
    /** Express "trust proxy": how many proxies in front set X-Forwarded-For (see QA_TRUST_PROXY). */
    trustProxy?: number | string | boolean;
  },
) {
  const published = () => {
    if (!options.published) throw new ApiError(404, 'Publishing is not enabled');
    return options.published;
  };
  // The public feed is serialized once and rebuilt only after a publish or removal,
  // so anonymous readers cannot make the process clone and sort the store per request.
  let feedCache: string | undefined;
  const app = express();
  app.disable('x-powered-by');
  if (options.trustProxy !== undefined) app.set('trust proxy', options.trustProxy);
  const origin = new URL(options.publicOrigin);
  // HSTS covers a hostname with all its ports, so it is left out on localhost, where it
  // would break other local services served over plain HTTP.
  const hsts =
    origin.protocol === 'https:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) &&
    !origin.hostname.endsWith('.localhost');
  app.use((_req, res, next) => {
    res.locals.requestId = randomUUID();
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Request-Id': res.locals.requestId,
      // The page loads only its own bundle, styles, fonts and QR images, and calls only
      // this API. Angular adds component styles as <style> elements, hence 'unsafe-inline'
      // for styles (not for scripts).
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; " +
        "base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      ...(hsts ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    });
    next();
  });
  const hour = 3600000;
  const limit = (max: number | undefined) => {
    const check = max ? rateLimiter(max, hour) : undefined;
    return (req: Request, res: Response, next: NextFunction) => {
      const retryAfter = check?.(clientKey(req.ip)) ?? 0;
      if (retryAfter) {
        res.set('Retry-After', String(retryAfter));
        throw new ApiError(429, 'Too many requests from this address; try again later');
      }
      next();
    };
  };
  const limits = {
    workspaces: limit(options.rateLimits?.workspaces),
    runs: limit(options.rateLimits?.runs),
    publish: limit(options.rateLimits?.publish),
  };
  app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (_req, res) => {
    try {
      await engine.ready();
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });
  // Signature-fault delivery: the wallet fetches a deliberately corrupted request object here.
  app.all(
    '/protocol/:id/:token/request',
    express.urlencoded({ extended: false, limit: '32kb' }),
    async (req, res) => {
      if (!uuid.test(String(req.params.id)))
        throw new ApiError(404, 'Request not found');
      if (!['GET', 'POST'].includes(req.method)) {
        res.set('Allow', 'GET, POST');
        throw new ApiError(405, 'Method not allowed');
      }
      const body = new URLSearchParams();
      if (req.method === 'POST') {
        if (!req.is('application/x-www-form-urlencoded'))
          throw new ApiError(415, 'Expected form-encoded request');
        for (const [key, value] of Object.entries(req.body ?? {})) {
          if (typeof value !== 'string')
            throw new ApiError(400, 'Invalid form value');
          body.set(key, value);
        }
      }
      const response = await engine.faultRequest(
        String(req.params.id),
        String(req.params.token),
        req.method,
        body.toString(),
      );

      if (!response) {
        throw new ApiError(502, 'Fault fixture could not be activated');
      }

      if (typeof response === 'number') {
        res.status(response).json({
          error: {
            code: `HTTP_${response}`,
            message: `Simulated HTTP ${response}`,
          },
        });
        return;
      }

      res.type('application/oauth-authz-req+jwt').send(response);
    },
  );
  // A self-reported result: a workspace JSON report from another instance. It
  // carries the audit events of every run, so it gets a larger body limit.
  app.post(
    '/v1/uploads',
    limits.publish,
    express.json({ limit: '5mb' }),
    async (req, res) => {
      const store = published();
      const result = publishFromUpload(req.body, engine.catalog, options.publicOrigin);
      await store.add(result);
      feedCache = undefined;
      res.status(201).location('/v1/published').json(result);
    },
  );
  const lookup = async (req: Request) => {
    const id = String(req.params.id);
    if (!uuid.test(id)) throw new ApiError(404, 'Run not found');
    return engine.lookup(id);
  };
  // Registered before the 64 kB JSON limit below: a presentation can be larger.
  // What navigator.credentials.get returned on the page for a dc-api step: the
  // wallet's encrypted response, or its OAuth error.
  app.post(
    '/v1/runs/:id/dc-api/response',
    express.json({ limit: '1mb' }),
    async (req, res) => {
      const run = await lookup(req);
      if (!object(req.body)) throw new ApiError(400, 'Expected a JSON object');
      const { response, error } = req.body;
      if (typeof response === 'string' && response && response.length <= 1048576)
        res.json(liveRun(await engine.dcApiResponse(run.id, { response })));
      else if (typeof error === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(error))
        res.json(
          liveRun(
            await engine.dcApiResponse(run.id, {
              error,
              error_description: optionalText(
                req.body.error_description,
                'error_description',
                500,
              ),
            }),
          ),
        );
      else throw new ApiError(400, 'Expected response or error');
    },
  );
  app.use(express.json({ limit: '64kb' }));
  app.get('/v1/environment', (_req, res) => {
    const file = path.join(options.publicDir, 'trust', 'trust.json');
    res.json({
      catalogVersion: CATALOG_VERSION,
      sdkVersion: SDK_VERSION,
      publicOrigin: options.publicOrigin,
      backendProfiles: engine.backendProfiles(),
      // The fixed tenants of this instance and where each one's access certificate comes from.
      tenants: options.trust?.() ?? [],
      trust: fs.existsSync(file)
        ? {
            ...JSON.parse(fs.readFileSync(file, 'utf8')),
            rootCertificateUrl: `${options.publicOrigin}/trust/test-root.pem`,
          }
        : null,
    });
  });
  app.get('/v1/scenarios', (_req, res) => {
    res.json({
      catalogVersion: CATALOG_VERSION,
      sections: [...new Set(engine.catalog.map((s) => s.section))],
      scenarios: engine.catalog,
    });
  });
  app.post('/v1/workspaces', limits.workspaces, async (req, res) => {
    if (!object(req.body)) throw new ApiError(400, 'Expected a JSON object');
    const workspace = await engine.createWorkspace({
      tester: optionalText(req.body.tester, 'tester'),
      wallet: walletInput(req.body.wallet),
    });
    res
      .status(201)
      .location(`/v1/workspaces/${workspace.id}`)
      .json(workspace);
  });
  app.get('/v1/workspaces/:ws', async (req, res) => {
    res.json(await engine.workspace(String(req.params.ws)));
  });
  app.patch('/v1/workspaces/:ws', async (req, res) => {
    if (!object(req.body)) throw new ApiError(400, 'Expected a JSON object');
    const changes: Partial<Pick<Workspace, 'tester' | 'wallet'>> = {};
    if ('tester' in req.body) changes.tester = optionalText(req.body.tester, 'tester');
    if ('wallet' in req.body) changes.wallet = walletInput(req.body.wallet);
    res.json(await engine.updateWorkspace(String(req.params.ws), changes));
  });
  app.get('/v1/workspaces/:ws/runs', async (req, res) => {
    const workspace = await engine.workspace(String(req.params.ws));
    const limit = integer(req.query.limit, 100, 1, 500);
    const runs = (await engine.runs(workspace.id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(liveRun);
    res.json({ runs });
  });
  app.post('/v1/workspaces/:ws/runs', limits.runs, async (req, res) => {
    if (!object(req.body)) throw new ApiError(400, 'Expected scenarioId');
    const { run } = await engine.create({
      workspaceId: String(req.params.ws),
      scenarioId: text(req.body.scenarioId, 'scenarioId'),
      timeoutSeconds: integer(req.body.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, 1, 3600),
    });
    res.status(201).location(`/v1/runs/${run.id}`).json(liveRun(run));
  });
  app.get('/v1/workspaces/:ws/report', async (req, res) => {
    const workspace = await engine.workspace(String(req.params.ws));
    const runs = (await engine.runs(workspace.id)).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    if (req.query.format === 'junit')
      res.type('application/xml').send(workspaceJunitReport(workspace, runs));
    else
      res.json({
        workspace,
        catalogVersion: CATALOG_VERSION,
        runs: runs.map(auditReport),
      });
  });
  app.post('/v1/workspaces/:ws/publish', limits.publish, async (req, res) => {
    // A JSON content type needs a CORS preflight, so another site cannot make a
    // logged-in tester's browser publish a workspace with a plain form post.
    if (!req.is('application/json'))
      throw new ApiError(415, 'Expected Content-Type: application/json');
    const store = published();
    const workspace = await engine.workspace(String(req.params.ws));
    const runs = await engine.runs(workspace.id);
    const record = publishFromRuns(workspace, runs, options.publicOrigin);
    await store.add(record);
    feedCache = undefined;
    res.status(201).location('/v1/published').json(record);
  });
  // The public feed of published results. Readable without the team login.
  app.get('/v1/published', async (_req, res) => {
    const store = published();
    feedCache ??= JSON.stringify(feed(await store.list(), engine.catalog));
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=60',
    });
    res.type('application/json').send(feedCache);
  });
  app.delete('/v1/published/:id', async (req, res) => {
    const store = published();
    const token = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
    if (!options.adminToken || !token || !equalSecret(token, options.adminToken))
      throw new ApiError(403, 'Removing published results needs the admin token');
    if (!(await store.delete(String(req.params.id))))
      throw new ApiError(404, 'Published result not found');
    feedCache = undefined;
    res.status(204).end();
  });
  app.get('/v1/runs/:id', async (req, res) => {
    let run = await lookup(req);
    const waitMs = integer(req.query.waitMs, 0, 0, 25000);
    const end = Date.now() + waitMs;
    do {
      if (waitMs === 0) await engine.tick(run.id);
      else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            engine.tick(run.id),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, Math.max(0, end - Date.now()));
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      run = await engine.lookup(run.id);
      if (run.state === 'finished' || Date.now() >= end || res.destroyed) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(250, end - Date.now())),
      );
    } while (!res.destroyed);
    if (!res.destroyed) res.json(liveRun(run));
  });
  app.get('/v1/runs/:id/report', async (req, res) => {
    const run = await lookup(req);
    if (
      req.query.format !== undefined &&
      !['json', 'junit'].includes(String(req.query.format))
    )
      throw new ApiError(400, 'Supported formats: json, junit');
    if (req.query.format === 'junit')
      res.type('application/xml').send(junitReport(run));
    else res.json(auditReport(run));
  });
  app.post('/v1/runs/:id/answers', async (req, res) => {
    const run = await lookup(req);
    if (!object(req.body) || !object(req.body.answers))
      throw new ApiError(400, 'Expected answers');
    const answers: Record<string, ManualAnswer> = {};
    const at = new Date().toISOString();
    for (const [id, value] of Object.entries(req.body.answers)) {
      if (!object(value) || !['yes', 'no'].includes(String(value.answer)))
        throw new ApiError(400, `Answer for ${id} must be yes or no`);
      answers[id] = {
        answer: value.answer as 'yes' | 'no',
        note: optionalText(value.note, 'note', 1000),
        at,
      };
    }
    res.json(liveRun(await engine.answer(run.id, answers)));
  });
  app.post('/v1/runs/:id/controls/:control', async (req, res) => {
    const run = await lookup(req);
    res.json(liveRun(await engine.control(run.id, String(req.params.control))));
  });
  app.delete('/v1/runs/:id', async (req, res) => {
    const run = await lookup(req);
    await engine.delete(run.id);
    res.status(204).end();
  });
  app.use('/v1', (_req, _res) => {
    throw new ApiError(404, 'API endpoint not found');
  });
  app.get('/api/qr-code', async (req, res) => {
    const value = text(req.query.value, 'value', 4096);
    res
      .type('image/svg+xml')
      .send(
        await QRCode.toString(value, { type: 'svg', margin: 1, width: 260 }),
      );
  });
  // The page is the Angular app in web/ (built to dist/web/browser). Its bundle is served under
  // /web/ (deployUrl in web/angular.json), so a hosted proxy can open the bundle for the public
  // results page with one path prefix. public/ keeps the trust files.
  const webDir = options.webDir;
  if (webDir) app.use('/web', express.static(webDir, { index: false }));
  app.use(express.static(options.publicDir, { index: false }));
  // Same-device return after a presentation (EUDIPLO redirectUri with {sessionId}).
  app.get('/r/:sessionId', async (req, res) => {
    const run = await engine.redirectReceived(String(req.params.sessionId));
    res.redirect(
      303,
      run ? `/w/${encodeURIComponent(run.owner)}?run=${run.id}` : '/',
    );
  });
  // The page reads the workspace from the path: /w/<workspace id>. Its routes are client-side.
  // /start creates or joins a workspace. /results is the public results page, reading only
  // GET /v1/published.
  app.get(['/', '/start', '/w/:ws', '/results'], (_req, res) => {
    if (!webDir)
      throw new ApiError(503, 'The page is not built; run pnpm build');
    res.sendFile(path.join(webDir, 'index.html'));
  });
  app.use((_req, _res) => {
    throw new ApiError(404, 'Not found');
  });
  app.use(
    (error: unknown, req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) return;
      const { status, message } = failure(error);
      const requestId: string = res.locals.requestId;
      if (status === 500)
        // The route pattern, not the URL: workspace and run IDs are access rights.
        console.error(
          `Wallet QA operation failed (request ${requestId}, ${req.method} ${req.route?.path ?? 'unmatched route'}): ${redactedStack(error)}`,
        );
      res.status(status).json({
        error: {
          code: `HTTP_${status}`,
          message,
          ...(status === 500 ? { requestId } : {}),
        },
      });
    },
  );
  return app;
}
