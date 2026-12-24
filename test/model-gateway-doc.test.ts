import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadSuite, MODEL_GATEWAY_AUDIENCE } from '../src/keycloak/configure.ts';
import { modelScopeName } from '../src/keycloak/model-scopes.ts';

// docs/gateway-modelu.md (AN14 step 4) tells an organization what its model gateway receives and checks, with the
// Envoy example in docs/examples/; both follow keycloak/suite.json and configure.ts.

const guide = readFileSync(new URL('../docs/gateway-modelu.md', import.meta.url), 'utf8');
const envoy = readFileSync(new URL('../docs/examples/envoy-model-gateway.yaml', import.meta.url), 'utf8');
const suite = loadSuite();

test('the guide and the Envoy example name the audience of the model gateway clients, one per organization (step 8a)', () => {
  assert.ok(guide.includes(`\`${MODEL_GATEWAY_AUDIENCE}\``));
  assert.ok(guide.includes(`\`${MODEL_GATEWAY_AUDIENCE}:<alias>\``));
  assert.ok(guide.includes(`\`${modelScopeName('<alias>')}\``));
  assert.match(envoy, new RegExp(`audiences: \\[${MODEL_GATEWAY_AUDIENCE}:[a-z0-9-]+\\]`));
});

test('the guide names every model client as an azp, and the Envoy example lets only model clients in', () => {
  const models = (suite.modelClients ?? []).map((c) => c.clientId);
  assert.ok(models.length > 0);
  for (const id of models) assert.ok(guide.includes(`\`${id}\``), `${id} is missing from docs/gateway-modelu.md`);
  const allowed = [...envoy.matchAll(/string_match: \{ exact: ([\w-]+) \}/g)].map((m) => m[1] ?? '');
  assert.ok(allowed.length > 0);
  for (const id of allowed) assert.ok(models.includes(id), `the Envoy example lets in ${id}, which is not a model client`);
});

test('the guide gives the token lifetime the realm sets and the realm of the issuer', () => {
  assert.ok(guide.includes(`ważny ${suite.personTokenSeconds} s`));
  assert.ok(guide.includes(`/realms/${suite.realm}`));
  assert.match(envoy, new RegExp(`/realms/${suite.realm}/protocol/openid-connect/certs`));
});

test('the Envoy example keeps the token from the backend and the keys at most 10 minutes', () => {
  assert.match(envoy, /forward: false/);
  const cache = Number(/cache_duration: (\d+)s/.exec(envoy)?.[1]);
  assert.ok(cache > 0 && cache <= 600);
});
