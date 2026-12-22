# Changelog

What hosts and testers notice, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are the tags of this
repository ([CONTRIBUTING.md](CONTRIBUTING.md#releases)). No version has been tagged yet:
everything before *Unreleased* is in the git history.

## Unreleased

### Changed

- **Runs are stored in SQLite** (`runs.db`, one row per run) instead of one JSON file that
  was rewritten on every change. `QA_DATA_FILE` now defaults to `data/runs.db`. An existing
  `runs.json` is imported on the first start and renamed to `runs.json.imported`; a
  `QA_DATA_FILE` that still names it keeps working.
- **A slow EUDIPLO no longer stalls other testers.** Wallet QA calls EUDIPLO outside its
  write queue and looks at several runs at once.
- **Disclosed claim values are dropped once a step is decided.** The run keeps their
  SHA-256, as the audit report always showed.
- **Images are published only after the tests pass**, including a start of every ready test
  against EUDIPLO `main` and `latest`. The same tests run nightly.
- The Wallet QA image is smaller (no package manager, production dependencies only), has a
  `HEALTHCHECK`, and both images are also built for `linux/arm64`.
- A run without `timeoutSeconds` waits 600 seconds whichever way it is created.
- Node.js 22.22.3 is the oldest supported version (the page's build already needed it).

### Added

- **Limits per client address and hour** on new workspaces, new runs, publishes and uploads
  (`QA_RATE_WORKSPACES`, `QA_RATE_RUNS`, `QA_RATE_PUBLISH`), and a limit of runs per
  workspace (`QA_WORKSPACE_MAX_RUNS`). **Hosts without the Compose files must set
  `QA_TRUST_PROXY`** to the number of proxies in front of Wallet QA, or all clients share
  one limit ([docs/hosting.md](docs/hosting.md#access-and-abuse)).
- `Content-Security-Policy`, `X-Frame-Options`, and `Strict-Transport-Security` on HTTPS
  hostnames other than `localhost`.
- `X-Request-Id` on every response; a 500 answer and its log line carry the same ID, and
  the log line has the route and a redacted stack trace.
- `pnpm smoke:api`: starts every ready test through the API of a running Wallet QA.
- `pnpm lint` (Biome), `pnpm typecheck` (tests and scripts included), `pnpm check`.
- `CONTRIBUTING.md` and this changelog.
