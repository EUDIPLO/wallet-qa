// End-to-end check of a running stack through Wallet QA's own API: starts every ready test
// once and expects its first step to reach the wallet hand-off (an offer or request from
// EUDIPLO). Unlike scripts/smoke.ts it runs no Wallet QA code of the checkout, so it tests the
// image that is deployed, with the EUDIPLO SDK built into it.
//
//   QA_URL=http://127.0.0.1:8787 pnpm smoke:api
const base = (process.env.QA_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
// A hosted instance behind the team login (docs/hosting.md): QA_AUTH=user:password.
const authorization = process.env.QA_AUTH
  ? { Authorization: `Basic ${Buffer.from(process.env.QA_AUTH).toString('base64')}` }
  : undefined;

type LiveRun = {
  id: string;
  state: string;
  verdict: string | null;
  reason: string | null;
  currentStep: { id: string; interaction: { uri: string | null; dcApi: unknown } };
};
async function api<T>(route: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...authorization },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok)
    throw new Error(`${method} ${route}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

await api('/health/ready');
const { scenarios } = await api<{
  scenarios: { id: string; availability: string }[];
}>('/v1/scenarios');
const workspace = await api<{ id: string }>('/v1/workspaces', 'POST', {
  tester: 'smoke',
  wallet: { name: 'Smoke check (no wallet)' },
});
let failed = 0;
for (const scenario of scenarios) {
  if (scenario.availability !== 'ready') {
    console.log(`SKIP ${scenario.id}`);
    continue;
  }
  let run: LiveRun | undefined;
  try {
    run = await api<LiveRun>(`/v1/workspaces/${workspace.id}/runs`, 'POST', {
      scenarioId: scenario.id,
      timeoutSeconds: 60,
    });
    for (let attempt = 0; run.state === 'preparing' && attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      run = await api<LiveRun>(`/v1/runs/${run.id}`);
    }
    const { uri, dcApi } = run.currentStep.interaction;
    if (run.state !== 'awaiting_wallet' || (!uri && !dcApi))
      throw new Error(`state ${run.state}, verdict ${run.verdict}: ${run.reason ?? 'no offer or request'}`);
    console.log(`PASS ${scenario.id}/${run.currentStep.id}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${scenario.id}: ${error instanceof Error ? error.message : error}`);
  } finally {
    // Deleting the run also deletes its EUDIPLO session.
    if (run) await api(`/v1/runs/${run.id}`, 'DELETE').catch(() => failed++);
  }
}
console.log(
  failed
    ? `${failed} checks failed`
    : 'Every ready test starts; wallet completion needs a wallet.',
);
process.exitCode = failed ? 1 : 0;
