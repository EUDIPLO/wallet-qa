# Contributing to Wallet QA

Wallet QA is part of the [EUDIPLO](https://github.com/EUDIPLO) project. Issues and pull
requests are welcome in [EUDIPLO/wallet-qa](https://github.com/EUDIPLO/wallet-qa). Report
security issues as the
[EUDIPLO security policy](https://github.com/EUDIPLO/.github/blob/main/SECURITY.md) describes,
not in a public issue.

## Before you open a pull request

```sh
pnpm install
pnpm check        # lint, typecheck, build, unit tests: what CI runs
```

Node.js 22.22.3 or newer and pnpm 11 (`packageManager` in `package.json`). CI runs the checks
on the oldest supported Node and on the one in the image.

A change to the EUDIPLO configuration (`eudiplo-config/`), the catalog or the backend code
should also start against a real EUDIPLO:

```sh
cp .env.example .env                                  # set the two EUDIPLO secrets
docker compose -p wallet-qa up --build -d --wait
pnpm smoke:api                                        # starts every ready test once
```

CI does this for EUDIPLO `main` and `latest`. Tests that need a wallet cannot run there; say
in the pull request which tests you ran with which wallet.

## Sign your commits (DCO)

Every commit needs a `Signed-off-by` line, the
[Developer Certificate of Origin](https://developercertificate.org/). The DCO check on the
pull request fails without it:

```sh
git commit -s
```

For commits you already made: `git rebase --signoff main`.

## Commit and pull request titles

[Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`,
`build(deps):`, with a scope where it helps (`fix(docker):`, `fix(web):`). Pull requests are
squashed, so the pull request title becomes the commit on `main`.

## What to keep in step

- **Page contract.** The visible texts and `data-*` attributes listed in the README under
  *Page contract for UI automation* are an interface for UI automation. Change them only on
  purpose, with the README and the tests in `tests/web.test.ts`.
- **Catalog.** A changed test gets a new `version`; a changed set of tests a new
  `CATALOG_VERSION` (`src/testing/catalog.ts`). Published results name both.
- **Both tenants.** `walletProviderTrustLists` is the same in `eudiplo-config/base` and
  `eudiplo-config/issuer-dpop-v1`; `pnpm test` checks it.
- **Changelog.** Add a line under *Unreleased* in [CHANGELOG.md](CHANGELOG.md) for anything
  a host or tester notices.

## Trusting a wallet provider on the public instance

See [Wallet providers](README.md#wallet-providers): a pull request for a provider on a
published list, an issue otherwise. Test providers and test certificates only.

## Releases

Every push to `main` publishes the images as `main` and `sha-<commit>`, once the tests pass.
A release is a tag on `main`:

1. Move the *Unreleased* entries in `CHANGELOG.md` under the new version and merge that.
2. `git tag -s v1.2.3 && git push origin v1.2.3`

The tag publishes `1.2.3`, `1.2` and `latest` (each also with `-eudiplo-main` and
`-eudiplo-latest`, see [docs/hosting.md](docs/hosting.md#updating)). Hosts that should not
follow `main` set `WALLET_QA_TAG` to a release. Versions follow
[Semantic Versioning](https://semver.org/) for what a host depends on: environment
variables, the data directory, the HTTP API and the page contract.
