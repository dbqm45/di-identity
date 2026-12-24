import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminToken, setup, signIn } from './admin-fixtures.ts';

// Step 8a of docs/plan-model-wielu-firm.md (M3): the installation's gateway key of DI Channels, DI Definition and
// DI Decision goes only to the gateway of SUITE_ORGANIZATION. The AI model page of any other organization says so;
// app_key stays possible there, since qa sends a person's own key (M4).

const NOTE = /keys the applications hold in their own configuration are for acme only/;

async function modelPage(org: string, suiteOrganization?: string, auth?: 'suite_token' | 'app_key') {
  const t = setup(suiteOrganization ? { suiteOrganization } : {});
  if (org === 'globex') t.people.get('globex')!.push({ id: '11111111-1111-4111-8111-111111111111', name: 'Adm Test', email: 'adm@acme.test', roles: ['di-admin:admin'], legacyRoles: [] });
  if (auth) {
    await t.store.saveModelConnection({
      organization: org, base_url: `https://llm.${org}.example.com`, auth, protocol: 'anthropic', default_model: 'big', fast_model: null,
      updated_at: '2026-12-24T10:00:00Z', updated_by: { name: 'Adm', id: 'a-1' },
    }, null);
  }
  t.issuer.state.next = adminToken(['admin'], [org]);
  const { session } = await signIn(t.app, t.issuer);
  const res = await t.app.inject({ url: `/admin/o/${org}/model`, headers: { cookie: session! } });
  assert.equal(res.statusCode, 200);
  return res.body;
}

test('MK-01: another organization than SUITE_ORGANIZATION is told the installation\'s keys are not for it', async () => {
  const page = await modelPage('globex', 'acme');
  assert.match(page, NOTE);
  assert.match(page, /qa --assist/);
  assert.match(page, /name="auth" value="app_key"/, 'still possible: qa sends a person\'s own key');
});

test('MK-02: with app_key chosen there, the page says which applications give it no AI', async () => {
  const page = await modelPage('globex', 'acme', 'app_key');
  assert.match(page, /data-note="app-key"[\s\S]*?DI Channels, DI Definition and DI Decision give globex no AI with a key/);
  assert.doesNotMatch(await modelPage('globex', 'acme', 'suite_token'), /data-note="app-key"/);
});

test('MK-03: one organization works as today: SUITE_ORGANIZATION itself, and any organization without it', async () => {
  for (const [org, suiteOrganization] of [['acme', 'acme'], ['globex', undefined]] as const) {
    const page = await modelPage(org, suiteOrganization, 'app_key');
    assert.doesNotMatch(page, NOTE, org);
    assert.doesNotMatch(page, /data-note="app-key"/, org);
  }
});
