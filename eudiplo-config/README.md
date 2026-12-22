# EUDIPLO test configuration

This directory is the import root, containing one folder per tenant:

- `base/`: the baseline issuer/verifier tenant, used by profile `default`.
- `issuer-dpop-v1/`: a dedicated DPoP-required issuer, used by profile `dpop-v1`.

Each tenant folder contains its own `info.json`, issuance settings, credentials,
key chains and client. Both issuers use the built-in authorization server; the second
requires DPoP. The base tenant also contains the presentation fixtures.
Docker copies this root to `CONFIG_FOLDER`; folder names become tenant IDs.
Wallet QA links profiles to these tenants in `config/eudiplo-backends.json`.

Files follow EUDIPLO’s `assets/config/demo` reference: each uses the corresponding
`https://eudiplo.dev/schemas/v2/<Resource>ConfigFile.schema.json` URL (status lists still
`v1`, EUDIPLO has no v2 for them; trust lists `v3`, which EUDIPLO 11 requires),
`metadata.generation: 1`, and a `spec` containing the configuration. Placeholders such as
`${VAR}` need a default or a set variable: EUDIPLO 11 dropped `CONFIG_VARIABLE_STRICT` and
refuses to start while it is set. Key chains use `spec.keySource` with `type: "private-jwk"`. The default
EUDIPLO image is `ghcr.io/eudiplo/eudiplo:main` (`EUDIPLO_VERSION`); the client roles
(`credentials:status` for the revoke and suspend controls) need the v2 client schema.

Status lists: `issuance/status-lists/list.json` (`status-list-2bit`) is the event access
attestation's own list, with 2 bits per entry so the suspend control (status 2) works.
EUDIPLO cannot change the bits of an existing list, and it issues from the oldest list bound
to a credential, so `list-retired-1bit.json` keeps the earlier 1-bit list `status-list`
but unbinds it (`credentialConfigurationId: null`, applied by `CONFIG_IMPORT_MODE=upsert`).
Credentials already issued with it keep working; on a fresh database it is just a spare
shared list.

Both tenants set `statusListConfig.immediateUpdate` in `info.json`: EUDIPLO then signs a
new status list token with every status change. Without it a revocation or suspension is
published only when the token expires (one hour), and P-REVOKED and P-SUSPENDED would see
the credential as valid.

EUDIPLO requires `trusted_authorities` on every DCQL credential query. `base/trust-lists/
qa-issuers.json` is an ETSI trust list of this tenant's own issuer (attestation and status
list key chains, signed with the trust-list key chain). Its `spec.scheme` holds the scheme
information ETSI TS 119 602 asks for (name, operator address, information URI, legal notice);
the values describe a test instance. Presentations of credentials Wallet
QA issues reference it by `trustListId`. Presentations of PIDs from the PID provider test
environment reference that provider's trust list, and those that accept any PID list both.

Wallet providers: each tenant's `issuance/issuance.json` lists the wallet-provider trust
lists in `spec.walletProviderTrustLists`, the same entries in every tenant (`pnpm test`
checks that). EUDIPLO checks key attestations against them and rejects every one while
there is none; plain `jwt` proofs need no list. Both tenants have the list because every
credential accepts attestation proofs, so a wallet that always sends them would otherwise
fail I-DPOP for a reason that is not DPoP. The entries are the wallet providers list of
the EU reference implementation (`trustedlist.serviceproviders.eudiw.dev`), which covers
`wallet-provider.eudiw.dev`, and the German national wallet providers list of the sandbox
(`trustlists-sandbox.eudi-wallet.gov.de`). `verifierX509Der` pins the certificate that
signs each list (valid until May 2028 and September 2031). More trusted providers change no verdict, but one list EUDIPLO
cannot load or verify fails every key attestation of the tenant, so only lists that stay
available belong here. How a provider gets added is in the top-level
[README](../README.md#wallet-providers).

Test client secrets are included directly in each tenant's `clients/test.json` and
mirrored in `config/eudiplo-backends.json` as the default of `${EUDIPLO_<TENANT>__CLIENT_SECRET:…}`.
Keep both files aligned when changing a client. A hosted instance replaces them through its
overlay and those variables ([docs/hosting.md](../docs/hosting.md#what-a-deployment-changes)).

## Signing keys and certificates

The key chains in this directory were generated with `pnpm fixtures:generate localhost`:
every access, attestation, status-list and trust-list key is a fresh P-256 key with a
leaf certificate for `localhost`, issued by the "Wallet QA Test Root CA" published in
`public/trust/` (`test-root.pem`, `wallet-qa-test-root.der`, `trust.json`). This is test
material only. Leaf certificates are valid for one year. EUDIPLO refuses to issue a
credential that would be valid after its signing certificate expires
(`credential_request_denied`), so no credential has a `lifeTime` of more than 90 days, and
issuance of the 90-day credentials stops 90 days before the leaf certificates expire.
Regenerate before that, or when the public hostname changes:

```sh
rm -rf fixtures && pnpm fixtures:generate <host> fixtures eudiplo-config
rsync -a --delete --exclude README.md fixtures/config/ eudiplo-config/
cp -R fixtures/public/. public/trust/ && rm -f public/trust/test-root.srl
```

`fixtures/ca` holds the private root key and is ignored by git. A new root means
wallets that pinned the old one must be updated.

A hosted instance uses this directory as it is, plus its own overlay: at startup
`scripts/eudiplo-entrypoint.sh` copies every file of the deployment's overlay over the same
path here (its key chains, and for example an access certificate from its registrar or
presentation configs with registration certificates). See
[docs/hosting.md](../docs/hosting.md#what-a-deployment-changes).

This root signs credential material only. HTTPS for the stack is rooted in the
committed Wallet QA TLS Test Root in `deploy/tls/` (see the top-level README).

## Scenarios

`qa-loyalty-member` requests only the member ID for the multi-step selective
disclosure case. The run supplies a unique member ID during issuance and checks it
against the verified presentation.

`qa-*` files belong to the Wallet QA catalog. `qa-pid-*` request the QA PID (no
`trusted_authorities`); the older `pid-*` files request a PID from the PID provider test
environment. `qa-reject-access-*` sign with a broken access certificate selected through
`accessKeyChainId`; the key chains are generated (see above). Signature corruption and
HTTP faults are served by Wallet QA's per-run protocol route and use
`qa-loyalty-member` as their valid baseline.

Config import uses `upsert`. If startup reports "Configuration bundle has blocking
issues", inspect the returned import plan's `issues`: schema validation alone does not
check missing references or unresolved placeholders. `pnpm test` checks that each
tenant's references resolve within the tenant.
