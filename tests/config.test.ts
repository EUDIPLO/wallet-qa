import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('fixture generation preserves all tenant wrappers and DPoP policies with distinct certificate keys', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'wallet-qa-tenant-fixtures-'));
  const output = path.join(directory, 'generated');
  const json = async (filename: string) => JSON.parse(await readFile(filename, 'utf8'));
  try {
    execFileSync(process.execPath, ['scripts/generate-fixtures.mjs', 'issuer.test', output], { stdio: 'pipe' });
    const root = new X509Certificate(await readFile(path.join(output, 'public/test-root.pem')));
    const keys = new Set<string>();
    for (const tenant of ['base', 'issuer-dpop-v1']) {
      for (const name of ['access', 'attestation', 'status-list', 'trust-list']) {
        const relative = `${tenant}/key-chains/${name}.json`;
        const source = await json(`eudiplo-config/${relative}`);
        const generated = await json(path.join(output, 'config', relative));
        assert.equal(generated.$schema, source.$schema);
        assert.deepEqual(generated.metadata, source.metadata);
        assert.equal(generated.spec.id, source.spec.id);
        const key = createPublicKey(createPrivateKey({ format: 'jwk', key: generated.spec.keySource.jwk }));
        const certificate = new X509Certificate(generated.spec.crt[0]);
        assert.ok(certificate.verify(root.publicKey));
        assert.equal(certificate.checkHost('issuer.test'), 'issuer.test');
        assert.deepEqual(certificate.publicKey.export({ format: 'jwk' }), key.export({ format: 'jwk' }));
        keys.add(JSON.stringify(key.export({ format: 'jwk' })));
      }
      const issuance = await json(path.join(output, 'config', tenant, 'issuance/issuance.json'));
      assert.equal(issuance.spec.authorizationServers[0].type, 'built-in');
      assert.equal(issuance.spec.authorizationServers[0].requireDPoP, tenant === 'issuer-dpop-v1');
      assert.equal(issuance.spec.dPopRequired, tenant === 'issuer-dpop-v1');
    }
    assert.equal(keys.size, 8);
    assert.throws(() => execFileSync(process.execPath, ['scripts/generate-fixtures.mjs', 'issuer.test', output], { stdio: 'pipe' }), /Output already exists/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('fixture generation for a new hostname can keep the root CA and the leaf keys', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'wallet-qa-existing-ca-'));
  const generate = (host: string, name: string, ca?: string) =>
    execFileSync(process.execPath, ['scripts/generate-fixtures.mjs', host, path.join(directory, name)], {
      stdio: 'pipe', env: { ...process.env, FIXTURE_CA: ca ?? '' },
    });
  const file = (...parts: string[]) => readFile(path.join(directory, ...parts), 'utf8');
  try {
    generate('old.test', 'old');
    generate('new.test', 'new', path.join(directory, 'old/ca'));
    for (const root of ['public/test-root.pem', 'ca/untrusted-root.pem'])
      assert.equal(await file('new', root), await file('old', root));
    const root = new X509Certificate(await file('new/public/test-root.pem'));
    const leaf = new X509Certificate(await file('new/public/base/attestation.pem'));
    assert.ok(leaf.verify(root.publicKey));
    assert.equal(leaf.checkHost('new.test'), 'new.test');
    assert.equal(leaf.checkHost('old.test'), undefined);
    const before = new X509Certificate(await file('old/public/base/attestation.pem'));
    assert.deepEqual(leaf.publicKey.export({ format: 'jwk' }), before.publicKey.export({ format: 'jwk' }));
    const trust = async (name: string) => JSON.parse(await file(name, 'public/trust.json'));
    assert.equal((await trust('new')).sha256, (await trust('old')).sha256);
    assert.throws(() => generate('new.test', 'missing', path.join(directory, 'old/public')), /FIXTURE_CA has no root.key/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('mounted tenant configs contain all referenced resources and no unresolved secret placeholders', async () => {
  const { readdir } = await import('node:fs/promises');
  const references: Record<string, string> = {
    keychainid: 'KeyChain', signingkeyid: 'KeyChain',
    credentialconfigid: 'CredentialConfig', credentialconfigurationid: 'CredentialConfig',
    presentationconfigid: 'PresentationConfig', webhookendpointid: 'WebhookEndpoint',
    attributeproviderid: 'AttributeProvider', trustlistid: 'TrustList',
    allowedpresentationconfigs: 'PresentationConfig', allowedissuanceconfigs: 'CredentialConfig',
  };
  for (const tenant of await readdir('eudiplo-config', { withFileTypes: true })) {
    if (!tenant.isDirectory()) continue;
    const documents: { file: string; document: any }[] = [];
    async function collect(directory: string) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await collect(file);
        else if (entry.name.endsWith('.json')) documents.push({ file, document: JSON.parse(await readFile(file, 'utf8')) });
      }
    }
    await collect(path.join('eudiplo-config', tenant.name));
    const available = new Set(documents.map(({ document }) => {
      const kind = /\/([A-Za-z]+)ConfigFile\.schema\.json$/.exec(document.$schema)![1];
      // Schema names omit "Config" for credentials and presentations.
      return `${['Credential', 'Presentation'].includes(kind) ? kind + 'Config' : kind}/${document.spec.id ?? document.spec.clientId ?? ''}`;
    }));
    const issues: string[] = [];
    function visit(value: unknown, location: string) {
      if (typeof value === 'string' && /^\$\{/.test(value)) issues.push(`${location}: unresolved placeholder`);
      if (!value || typeof value !== 'object') return;
      for (const [field, item] of Object.entries(value)) {
        const normalized = field.toLowerCase();
        const target = normalized.endsWith('keychainid') ? 'KeyChain' : references[normalized];
        if (target) for (const id of Array.isArray(item) ? item : [item]) {
          if (typeof id === 'string' && id && !available.has(`${target}/${id}`)) issues.push(`${location}/${field}: missing ${target}/${id}`);
        }
        visit(item, `${location}/${field}`);
      }
    }
    for (const { file, document } of documents) visit(document.spec, file + '/spec');
    assert.deepEqual(issues, [], `Invalid startup bundle for ${tenant.name}`);
  }
});

test('every issuer trusts the same wallet providers through pinned wallet-provider trust lists', async () => {
  const lists = async (tenant: string) =>
    JSON.parse(await readFile(`eudiplo-config/${tenant}/issuance/issuance.json`, 'utf8')).spec.walletProviderTrustLists;
  const base = await lists('base');
  // Without a list EUDIPLO rejects every key attestation proof (issue #18).
  assert.ok(Array.isArray(base) && base.length > 0);
  // Every credential accepts attestation proofs, so a wallet that always sends them needs
  // its provider in every issuer tenant, or I-DPOP fails for a reason that is not DPoP.
  assert.deepEqual(await lists('issuer-dpop-v1'), base);
  for (const list of base) {
    if (list.trustListId) continue; // a managed list; the reference test above checks it exists
    assert.equal(new URL(list.url).protocol, 'https:');
    // EUDIPLO cannot load an external list without the certificate or key that signs it,
    // and one list it cannot load fails every attestation.
    assert.ok(list.verifierX509Der || list.verifierKey, `${list.url}: no signer pinned`);
    if (list.verifierX509Der) {
      const signer = new X509Certificate(Buffer.from(list.verifierX509Der, 'base64'));
      assert.ok(new Date(signer.validTo) > new Date(), `${list.url}: the pinned signer certificate expired on ${signer.validTo}`);
    }
  }
});
