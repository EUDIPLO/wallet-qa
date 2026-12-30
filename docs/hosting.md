# Hosting Wallet QA

A hosted instance (e.g. `conformance.eudiplo.com`) is the easy setup for testers: no Docker,
no TLS root on the phone, no `adb reverse`, physical iPhones work, and the whole team shares
workspaces and results. The local stack stays for developing Wallet QA itself.

## What an instance is

A Wallet QA instance is **one EUDIPLO instance with a fixed set of tenants**, all set up for
**one wallet trust setup** (the same registrar and trust anchors):

| Tenant | Used for |
| --- | --- |
| `base` | Most tests: PID, loyalty, event and mixed credentials, every presentation and rejection test. |
| `issuer-dpop-v1` | Issuance with DPoP-bound access tokens (I-DPOP). |
| later `qa-issuer-wia`, `qa-issuer-untrusted` | Wallet attestation, an issuer outside the wallet's trust ([design](design.md)). |

Separate tenants exist because some settings apply to a whole tenant, not to one credential.
Each test step names the tenant it uses (the backend profiles in `config/eudiplo-backends.json`);
testers never choose or configure tenants, and nobody changes certificates from the page.
That is decided when the instance is deployed, because every workspace shares the tenants and
a change would hit other testers' runs.

All wallet builds that share the trust setup (Android and iOS, versions, dev and nightly
builds) can be tested on the same instance; each workspace records which build it tests. A
wallet with other trust anchors (another member state's wallet, another registrar) needs its
own instance: the same repository with its own `.env.hosted` and trust material.

The start page shows the setup under **This instance**: the tenants, where each one's access
certificate comes from, and what the wallet has to trust. The same data is at
`/v1/environment` (`tenants`).

## Local and hosted

It is the same Compose stack with an override on top. There are two hosted variants that
differ only in the TLS proxy:

| Variant | Override | Env template | Use when |
| --- | --- | --- | --- |
| Bundled Caddy | `docker-compose.hosted.yml` | `.env.hosted.example` | The server has nothing on ports 80/443; Caddy gets the certificates. |
| Existing Traefik | `docker-compose.traefik.yml` | `.env.traefik.example` | Traefik already terminates TLS on the server ([below](#with-an-existing-traefik)); Caddy is not started. |

Both behave the same towards testers and wallets:

| | Local (`docker-compose.yml`) | Hosted (`+ docker-compose.hosted.yml`) |
| --- | --- | --- |
| Hostnames | `localhost:8443`, `localhost:3443` | `QA_HOST`, `EUDIPLO_HOST` on port 443 |
| TLS | Caddy internal CA, test root on every device | Let's Encrypt via Caddy or your Traefik, nothing to install |
| Images | built from the checkout | published: `ghcr.io/eudiplo/wallet-qa`, `ghcr.io/eudiplo/wallet-qa-eudiplo` |
| EUDIPLO tenant config | committed `eudiplo-config/` | the same, from the image, plus the deployment's overlay (`QA_FIXTURES_DIR/overlay`) |
| Key chains | committed, for `localhost` | in the overlay: generated for `EUDIPLO_HOST`, or the deployment's own |
| `/trust` on Wallet QA | committed `public/trust/` | `QA_FIXTURES_DIR/public` |
| Wallet QA page and API | open on `localhost` | basic auth (one team login); wallet-facing paths and the published results stay open |
| EUDIPLO management API (`/api`) | on `localhost` | blocked at the proxy; only Wallet QA reaches it inside the stack |
| EUDIPLO database | lost on `down` | `eudiplo-db` volume |

## Requirements

- A Linux VM with Docker Engine and the Compose plugin (2.24 or later), 2 vCPU and 4 GB RAM
  are plenty.
- Two DNS names pointing at it, for example `conformance.eudiplo.com` (Wallet QA) and
  `issuer.conformance.eudiplo.com` (EUDIPLO).
- Ports 80 and 443 open to the internet (Let's Encrypt and the wallets), served either by the
  bundled Caddy or by your existing Traefik.

## 1. Generate the trust material

On a trusted machine with Node and OpenSSL, in a checkout of this repository:

```sh
pnpm install
pnpm fixtures:generate issuer.conformance.eudiplo.com ../wallet-qa-fixtures
```

This creates:

| Directory | Content | Where it goes |
| --- | --- | --- |
| `overlay/` | the key chains (private keys) per tenant | the server, `QA_FIXTURES_DIR/overlay`; add your own files here (next section) |
| `config/` | the whole tenant config with these key chains | not needed for hosting (it updates `eudiplo-config/` for local use) |
| `public/` | root certificate, `trust.json`, leaf certificates | the server, `QA_FIXTURES_DIR/public` |
| `ca/` | the root CA's private key | offline backup only; not needed to run |

To issue new certificates but keep the root certificate that wallets already trust and the keys
of the key chains, name the `ca/` directory of an earlier output: `FIXTURE_CA=../wallet-qa-fixtures/ca pnpm fixtures:generate <host> <new directory>`.

Never commit the output. Regenerating is cheap: run the generator again, replace `public/` and
the key chains in `overlay/` (keep your own files there) and restart.

## What a deployment changes

The repository holds the complete EUDIPLO config, and it works as it is wherever the wallet
trusts the generated Wallet QA test root. A deployment for a real wallet trust setup changes
only what git cannot hold, in **`QA_FIXTURES_DIR/overlay`**. Its layout is
`<tenant>/<path in the tenant config>`; at startup every file there replaces (or adds) the file
at the same path in the tenant config from git (`scripts/eudiplo-entrypoint.sh`, logged as
`[config-overlay] …`). Everything else, including new tests, keeps coming from git.

| What | File in the overlay | When |
| --- | --- | --- |
| Key chains for your hostname | `<tenant>/key-chains/*.json` | Always; the generator writes them. |
| **Access certificate** the wallet trusts | `base/key-chains/access.json`: keep `spec.id` (`access`) and the key, put the chain your registrar or PKI issued for that key in `spec.crt` (leaf first). Create the CSR from the generated key (below), or replace `keySource` with your own key. | When wallets should trust your registrar instead of the Wallet QA test root. |
| **Registration certificates** for presentations | `base/presentation/<config>.json`: a copy of the presentation config from git with `"registration_cert": { "jwt": "<registration certificate>" }` added to `spec`. | For every presentation that should carry one. See the checks below. |
| **Registration certificate** for issuance | `<tenant>/issuance/issuance.json`: a copy of the issuance config from git with `"registrationCertificate": { "enabled": true, "mode": "import", "jwt": "<registration certificate>" }` added to `spec`. Keep `"mode": "import"` (see below). The copy replaces the file from git, so take over later changes there, such as new `walletProviderTrustLists` entries. | When the issuer metadata should carry one. One per tenant. |
| **Wallet providers** the issuers trust | `<tenant>/issuance/issuance.json`, for both tenants: a copy of the issuance config from git with your entries in `spec.walletProviderTrustLists` (a published wallet-provider list as `url` with its signer in `verifierX509Der`, or a managed list as `trustListId`; see [Wallet providers](../README.md#wallet-providers)). | When wallets send key attestations from a wallet provider that the lists in git do not cover. For a provider any instance could accept, open a pull request instead. |
| Issuer certificates | `<tenant>/key-chains/attestation.json`, `status-list.json`, `trust-list.json` | When wallets should trust the issuer through your own PKI instead of the test root. |
| **Client secrets** of your own | `<tenant>/clients/test.json`: a copy of the client from git with `"secret": "${EUDIPLO_BASE__CLIENT_SECRET}"` (tenant `base`) or `"secret": "${EUDIPLO_ISSUER_DPOP_V1__CLIENT_SECRET}"` (tenant `issuer-dpop-v1`), and both variables set for the `eudiplo` and the `app` container. | When the instance should not share its client secrets with the repository, for example before `/api` becomes reachable. See below. |

A CSR for the generated access key, to send to your registrar:

```sh
node -e 'const fs=require("fs");const k=JSON.parse(fs.readFileSync(process.argv[1])).spec.keySource.jwk;process.stdout.write(require("crypto").createPrivateKey({key:k,format:"jwk"}).export({type:"pkcs8",format:"pem"}))' \
  /srv/wallet-qa/fixtures/overlay/base/key-chains/access.json > access.key
openssl req -new -key access.key -subj '/CN=<verifier name>' -out access.csr && rm access.key
```

Leave alone what the tests depend on being broken: `base/key-chains/access-untrusted.json`
must stay chained to the untrusted root, or R-ACCESS-UNTRUSTED passes for the wrong reason.
A copied presentation config replaces the one from git completely, so compare it after a
`git pull` that changed the original.

**Registration certificates** are JWTs your registrar issued; EUDIPLO (v10 and later) uses
them as given and neither creates nor renews them. No registrar account is needed, and a
`registrar.json` in the overlay is no longer a config EUDIPLO knows.

- A presentation request carries its config's `registration_cert.jwt` as `verifier_info`.
  EUDIPLO checks the certificate when it imports the config and again for every request, and
  refuses it when it is expired or not yet valid, when it does not belong to the access
  certificate the config signs with (`accessKeyChainId`), or when its `credentials` do not
  cover every credential query of the config's `dcql_query` (over-asking). So each distinct
  query needs its own certificate, and `qa-reject-access-untrusted`, which signs with another
  key chain, cannot use one issued for `access`. `SKIP_OVERASKING_CHECK=true` on EUDIPLO
  turns the over-asking check off.
- The issuer metadata carries `registrationCertificate.jwt` as `issuer_info` while the
  certificate is valid. An expired one is left out with a warning in the EUDIPLO log.
  The issuance configs in git still declare an old `$schema` (v2), so EUDIPLO migrates them
  on import, and its IssuanceConfig v6 → v7 step drops `jwt` unless `mode` is `"import"`
  (the old default, `generate`, never served `jwt`). Without `"mode": "import"` the import
  stores only `enabled: true`, logs `registrationCertificate is enabled but no jwt is
  configured` when the metadata is built, and reports the file as unchanged on every later
  start. The migration removes `mode` again.

**Client secrets.** The secrets in `eudiplo-config/*/clients` are test values that everyone
can read. An instance gets its own by overlaying each tenant's `clients/test.json` (table
above) and setting `EUDIPLO_BASE__CLIENT_SECRET` and `EUDIPLO_ISSUER_DPOP_V1__CLIENT_SECRET`
(`openssl rand -hex 32` each) in its env file; Compose passes them to both containers.

- EUDIPLO reads `${EUDIPLO_<TENANT>__…}` in a client's `secret` as a reference to that
  variable. A tenant's files may only name variables with its own prefix, and a secret field
  takes no `${VAR:default}`, which is why the client files in git hold the value itself.
- Wallet QA reads the same variables through `config/eudiplo-backends.json`
  (`${EUDIPLO_BASE__CLIENT_SECRET:<test secret>}`), so it falls back to the secrets from git
  when they are unset.
- Set both sides together. With the overlay file but without the variable, EUDIPLO refuses
  the tenant's whole config import (`SECRET_REFERENCE_REFUSED`) and keeps what its database
  holds; with the variable but without the overlay file, Wallet QA gets `401` from EUDIPLO.
- On the next start EUDIPLO updates the client in an existing database; the old secret stops
  working at once.

After a restart, **This instance** on the start page shows who issued each tenant's access
certificate (`/v1/environment`, `tenants`), so you and the testers can see whether the
instance matches the wallet's trust.

## 2. Configure the server

```sh
git clone <wallet-qa repository> /srv/wallet-qa/app
mkdir -p /srv/wallet-qa/fixtures
# copy overlay/ and public/ from step 1 into /srv/wallet-qa/fixtures, then add your own
# files to overlay/ (see "What a deployment changes")
cd /srv/wallet-qa/app
cp .env.hosted.example .env.hosted
```

Fill in `.env.hosted`: both hostnames, `ACME_EMAIL`, `QA_FIXTURES_DIR=/srv/wallet-qa/fixtures`,
two fresh secrets (`openssl rand -hex 32` each) and the team login:

```sh
docker run --rm caddy:2.10.2-alpine caddy hash-password --plaintext '<password>'
```

Put the output into `QA_AUTH_HASH` **in single quotes** (it contains `$`), and the user name
into `QA_AUTH_USER`. Keep the file readable only by the deploying user.

## 3. Start and check

```sh
docker compose -p wallet-qa --env-file .env.hosted \
  -f docker-compose.yml -f docker-compose.hosted.yml pull
docker compose -p wallet-qa --env-file .env.hosted \
  -f docker-compose.yml -f docker-compose.hosted.yml up -d --wait
```

`pull` fetches the published images (tag `WALLET_QA_TAG`, default `main`; EUDIPLO base
`EUDIPLO_VERSION`, default `main`); see [Images](#images) for the tags and for building them
on the server instead.

Caddy requests the certificates on the first request to each hostname; give it a minute.
Then:

```sh
curl -s https://conformance.eudiplo.com/health/ready
curl -s -o /dev/null -w '%{http_code}\n' https://conformance.eudiplo.com/                   # 401
curl -s -o /dev/null -w '%{http_code}\n' -u 'qa:<password>' https://conformance.eudiplo.com/ # 200
curl -s https://conformance.eudiplo.com/trust/trust.json      # eudiploHost = your EUDIPLO_HOST
curl -s -o /dev/null -w '%{http_code}\n' https://issuer.conformance.eudiplo.com/api/version   # 404
EUDIPLO_BASE_URL=http://localhost:3000 EUDIPLO_PUBLIC_URL=https://issuer.conformance.eudiplo.com pnpm smoke
```

`pnpm smoke` needs `pnpm install` on the server and starts (and deletes) one EUDIPLO session
per test step. Finally open the page and check **This instance**: each tenant's access
certificate should be issued by what your wallets trust.

## With an existing Traefik

If Traefik already terminates TLS on the server, use `docker-compose.traefik.yml` instead of
`docker-compose.hosted.yml`. Caddy is not started; EUDIPLO and Wallet QA join Traefik's Docker
network and carry labels that do what `deploy/Caddyfile.hosted` does:

| Router | Rule | Middleware |
| --- | --- | --- |
| `wallet-qa-open` | `QA_HOST` and `/protocol/`, `/trust/`, `/health/`, `/r/`, `/results`, `/web/`, `/v1/published` (priority 200) | none: wallets call these, and the results page is public |
| `wallet-qa` | `QA_HOST` (priority 100) | `wallet-qa-auth` (basic auth) |
| `wallet-qa-eudiplo` | `EUDIPLO_HOST` and not `/api` | none; `/api` has no router, so Traefik answers 404 |

Your Traefik needs the Docker provider (`exposedByDefault=false` is fine, the services set
`traefik.enable=true`), an HTTPS entrypoint and a certificate resolver. Name them in
`.env.traefik` (copy of `.env.traefik.example`): `TRAEFIK_NETWORK` (the external Docker network
Traefik is attached to, default `traefik`), `TRAEFIK_ENTRYPOINT` (default `websecure`) and
`TRAEFIK_CERTRESOLVER` (default `letsencrypt`). The rest of `.env.traefik` is as in step 2:
hostnames, `QA_FIXTURES_DIR`, the two EUDIPLO secrets and the login. For the hash,
`htpasswd -nbB qa '<password>' | cut -d: -f2` works as well as `caddy hash-password`; keep it
in single quotes.

```sh
docker compose -p wallet-qa --env-file .env.traefik \
  -f docker-compose.yml -f docker-compose.traefik.yml pull
docker compose -p wallet-qa --env-file .env.traefik \
  -f docker-compose.yml -f docker-compose.traefik.yml up -d --wait
```

Then run the checks of step 3; they are the same. If you route HTTP to HTTPS in Traefik, do it
on the entrypoint; the routers here only listen on `TRAEFIK_ENTRYPOINT`.

## Updating

```sh
git pull
docker compose -p wallet-qa --env-file .env.hosted \
  -f docker-compose.yml -f docker-compose.hosted.yml pull
docker compose -p wallet-qa --env-file .env.hosted \
  -f docker-compose.yml -f docker-compose.hosted.yml up -d --wait
```

(With Traefik: `.env.traefik` and `docker-compose.traefik.yml`.) `git pull` is still needed:
the Compose files and the Caddyfile come from the checkout. Runs, workspaces (`qa-data`),
EUDIPLO's database (`eudiplo-db`) and, with Caddy, its certificates (`caddy-data`) are volumes
and survive. EUDIPLO re-imports the tenant config on every start.

### Move an instance to other hostnames

The hostname of EUDIPLO is part of the issuer identifier, the status list URLs and the issuer
certificates, so a move changes all of them. Keep the root certificate, or every tester has to
install a new one.

1. Point the new DNS names at the server and keep the old ones.
2. Generate the fixtures for the new `EUDIPLO_HOST` with the existing root and keys (`FIXTURE_CA`,
   [step 1](#1-generate-the-trust-material)). EUDIPLO keeps serving the trust list it signed
   before the move until it renews it, and rejects that list if the key changed.
3. Back up `QA_FIXTURES_DIR`. In `overlay/`, replace the `attestation`, `status-list`,
   `trust-list` and `access-untrusted` key chains. Keep your own files, such as `clients/`. An
   access certificate from a registrar stays valid if it does not name the hostname; keep its
   key chain and its entries in `public/`, and change only `eudiploHost` in `trust.json`.
4. Set `QA_HOST` and `EUDIPLO_HOST` to the new names and restart.
5. Route the old names to the same services for as long as someone uses them. In Traefik, put
   both in the rule: ``Host(`new.example`) || Host(`old.example`)``. Do not redirect the old
   EUDIPLO hostname: wallets with older credentials ask it for the status list, and not every
   wallet follows a redirect.

EUDIPLO stored the image links in the issuer metadata at its first import, so they keep the old
hostname. Status lists get the new one when their token expires, within an hour by default.

Testers start again from new offers: wallets see a new issuer, and credentials issued before
the move name the old one. Workspace links work under both names, but the browser's own list
of workspaces belongs to the old address. Published results stay and keep the address they
were published on.

### Images

Every push to `main` publishes both images (`.github/workflows/publish.yml`) with the tags
`main` and `sha-<commit>`; a release tag `v1.2.3` publishes `1.2.3`, `1.2` and `latest`.
`WALLET_QA_TAG` picks the tag; pin a `sha-<commit>` or a release to decide yourself when the
instance changes. Keep the checkout at the same commit as the images.

Both images are published twice per tag, once for each EUDIPLO version, and
`EUDIPLO_VERSION` picks which pair the instance runs. `wallet-qa-eudiplo` is built on that
version's EUDIPLO image, `wallet-qa` with that version's `@eudiplo/sdk-core`, so the SDK
matches the EUDIPLO it talks to:

| `EUDIPLO_VERSION` | EUDIPLO image | EUDIPLO SDK | Image tag (with `WALLET_QA_TAG=main`) |
| --- | --- | --- | --- |
| `main` (default) | `ghcr.io/eudiplo/eudiplo:main`, EUDIPLO's main branch | npm dist-tag `main` | `main-eudiplo-main`, also plain `main` |
| `latest` | `ghcr.io/eudiplo/eudiplo:latest`, EUDIPLO's last release | npm dist-tag `latest` | `main-eudiplo-latest` |

Images are published only after the tests pass for that commit, including a start of every
ready test against a real EUDIPLO of both versions (`.github/workflows/test.yml`, job `e2e`):
an instance that pulls `main` on its own gets nothing that failed them. The same job runs
every night, so a change in EUDIPLO `main` that no longer fits shows up there. Both images
are built for `linux/amd64` and `linux/arm64`.

All of them are built on the EUDIPLO image and SDK as they were at the last push to `main`
here; a change in EUDIPLO alone does not publish anything. Running the workflow by hand
rebuilds them on the current ones. Take both images from the same tag: `wallet-qa` and
`wallet-qa-eudiplo` of different EUDIPLO versions do not belong together.

To build on the server instead (local changes, or an EUDIPLO version other than `main` and
`latest` through `EUDIPLO_VERSION`), leave out `pull` and start with `up --build -d --wait`.
The next `pull` replaces those builds with the published images again, where they exist.
`pull` only warns when it cannot fetch an image that can also be built, and `up` then builds
it; check its output if the packages are not public. Run `pnpm smoke` (or `pnpm smoke:api`
against the running Wallet QA) after a change of the EUDIPLO version.

Back up the `qa-data` volume if run history matters; everything else can be rebuilt. It
holds the run database (`runs.db` with its `-wal` and `-shm` files; copy them while Wallet QA
is stopped, or use `sqlite3 runs.db ".backup copy.db"`), `workspaces.json` and
`published.json`. The first start after an update from a version with `runs.json` imports
that file into `runs.db` and renames it to `runs.json.imported`; `QA_DATA_FILE` may keep
naming the old file.

### Unprivileged containers

Wallet QA and its EUDIPLO image run as the unprivileged `node` user (uid 1000). Named Docker
volumes created by these images already belong to it. Two cases need a hand:

- **Volumes created by an older Wallet QA** (before the containers ran as `node`) belong to
  root. Give them to uid 1000 once:

  ```sh
  for v in wallet-qa_qa-data wallet-qa_eudiplo-db wallet-qa_eudiplo-uploads; do
    docker run --rm -v "$v:/v" alpine chown -R 1000:1000 /v
  done
  ```

- **Bind mounts** (the overlay, or data directories you mount yourself) must be readable, and
  data directories writable, by uid 1000. The generator writes the overlay with mode 600, so
  either own it as uid 1000 (`chown -R 1000:1000 "$QA_FIXTURES_DIR"`) or, with rootless Podman,
  map your user to uid 1000 in the container (`UserNS=keep-id:uid=1000,gid=1000` in a Quadlet,
  `--userns keep-id:uid=1000,gid=1000` with `podman run`).

## Access and abuse

- The Wallet QA page and API need the team login (basic auth). To change it, set a new hash
  and run the `up` command again. Inside the instance, a workspace link is still the access
  right to that workspace.
- Open without login, because wallets call them: `/protocol/*` (fault request objects),
  `/trust/*`, `/health/*`, `/r/*` (redirects to the workspace page, which asks for the login),
  and the EUDIPLO hostname apart from `/api`.
- Open without login by design: the published results page and its feed (`/results`,
  `/v1/published`), and the page's bundle under `/web/` that `/results` loads. The bundle is
  the same static code for every visitor and holds no data. Publishing, uploads and removal
  stay behind the login.
- The login is optional. Without it (remove the basic auth middleware from the proxy, as
  `conformance.eudiplo.com` does), anyone with the address can create workspaces, publish and
  upload; workspace retention and `QA_PUBLISHED_MAX` bound what they can store, and removal
  still needs `QA_ADMIN_TOKEN`.
- Limits per client address and hour keep one client from using up what all share: new
  workspaces (`QA_RATE_WORKSPACES`, 60), new runs (`QA_RATE_RUNS`, 600), publishes and uploads
  (`QA_RATE_PUBLISH`, 30). A workspace holds at most `QA_WORKSPACE_MAX_RUNS` runs (500).
  Raise them for a team behind one address or a CI that runs the whole catalog often.
- **Set `QA_TRUST_PROXY`** to the number of proxies between the client and Wallet QA. The
  Compose stacks set 1 (Caddy or Traefik). A deployment without Compose (Podman Quadlets,
  Kubernetes) has to set it itself: unset, Wallet QA sees every request coming from the
  proxy, and the limits above apply to all testers together. With a CDN or a second proxy
  in front, add one for each.
- Published results stay until removed. Set `QA_ADMIN_TOKEN` (at least 32 characters,
  `openssl rand -hex 32`) to remove one with
  `curl -u 'qa:<password>' -X DELETE -H "Authorization: Bearer $QA_ADMIN_TOKEN" https://$QA_HOST/v1/published/<id>`.
  Removal requests come in as issues in EUDIPLO/wallet-qa.
- Workspaces and runs are deleted after `QA_RETENTION_HOURS` without use.
- Credentials issued here are test credentials; they are worthless outside wallets that
  trust the instance.
- The EUDIPLO client secrets in `eudiplo-config/*/clients` are public. That is safe only
  because `/api` is blocked at the proxy; keep that block if you change the Caddyfile or the
  Traefik labels, or give the instance its own client secrets first
  ([What a deployment changes](#what-a-deployment-changes)). Wallet QA's
  clients have `presentation:manage` so they can read the key chains for **This instance**.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Caddy has no certificate | DNS points at the server, ports 80/443 are open, `docker compose -p wallet-qa logs caddy`. |
| Wallets reject presentation requests | **This instance** on the start page: is the access certificate issued by what the wallet trusts? Check `overlay/base/key-chains/access.json` and the `[config-overlay]` lines in `docker compose -p wallet-qa logs eudiplo`. |
| Requests carry no registration certificate | The presentation config in the overlay needs `spec.registration_cert.jwt`; check the `[config-overlay]` lines and import errors (`REGISTRATION_CERTIFICATE_REFUSED`) in `docker compose -p wallet-qa logs eudiplo`. For issuance, `spec.registrationCertificate` needs `enabled: true`, `mode: "import"` and a certificate that has not expired. |
| The browser keeps asking for the login | Wrong user or hash; the hash must be in single quotes in `.env.hosted`. |
| `Certificate validation failed` in EUDIPLO logs | An access certificate expired: generated ones last 365 days (regenerate), your own as long as your registrar issued them. |
| EUDIPLO does not start after a config change | `docker compose -p wallet-qa logs eudiplo`; the import aborts on unknown variables or invalid files. |
