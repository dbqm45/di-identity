import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstSteps, type FirstStepsState } from '../src/admin/first-steps.ts';
import { suiteApplications } from '../src/admin/apps.ts';
import { loadSuite } from '../src/keycloak/configure.ts';
import { adminToken, setup, signIn } from './admin-fixtures.ts';

// Step 5 of docs/plan-administrator-firmy.md: the administrator's start page lists the first steps, worked out from the
// organization's state (no table of its own), each with a link and whether it is done. Only what the organization can
// do; the invitation step warns about Google's test users (D7); the list goes once everything is done.

const ADMIN = { id: 'a-1', roles: ['di-admin:admin'] };
const base: FirstStepsState = {
  org: 'acme',
  people: [ADMIN],
  on: new Set(['di-admin', 'di-release', 'di-channels', 'di-definition']),
  domains: [],
  provider: false,
  model: false,
  modelAllowed: true,
  slack: 'unknown',
};
const ids = (s: FirstStepsState) => firstSteps(s).map((x) => `${x.id}${x.done ? '+' : ''}`);

test('FS-01: a new organization: every step open, in order, each with its page', () => {
  const steps = firstSteps(base);
  assert.deepEqual(steps.map((s) => [s.id, s.done, s.href]), [
    ['admin', false, '/admin/o/acme/invitations'],
    ['team', false, '/admin/o/acme/invitations'],
    ['apps', false, '/admin/o/acme/apps'],
    ['sign-in', false, '/admin/o/acme/sign-in'],
    ['model', false, '/admin/o/acme/model'],
    ['slack', false, '/admin/o/acme/channels'],
  ]);
  assert.match(steps.find((s) => s.id === 'team')!.text, /Google/);
  assert.match(steps.find((s) => s.id === 'team')!.text, /test users/);
});

test('FS-02: done from the state: a second admin, a member, a role in an application, the sign-in, the model, Slack', () => {
  const done = {
    ...base,
    people: [ADMIN, { id: 'a-2', roles: ['di-admin:admin'] }, { id: 'p-1', roles: ['di-release:viewer'] }],
    domains: ['acme.test'], provider: true, model: true, slack: 'connected' as const,
  };
  assert.deepEqual(firstSteps(done).filter((s) => !s.done), [], 'all done: the list goes');
  assert.deepEqual(ids({ ...base, people: [ADMIN, { id: 'p-1', roles: [] }] }), ['admin', 'team+', 'apps', 'sign-in', 'model', 'slack']);
  assert.deepEqual(ids({ ...base, people: [{ ...ADMIN, roles: ['di-admin:admin', 'di-release:admin'] }] }), ['admin', 'team', 'apps+', 'sign-in', 'model', 'slack']);
  assert.deepEqual(ids({ ...base, people: [ADMIN, { id: 'p-1', roles: ['di-release:viewer'] }] }), ['admin', 'team+', 'apps+', 'sign-in', 'model', 'slack']);
  assert.deepEqual(ids({ ...base, slack: 'attention' }), ['admin', 'team', 'apps', 'sign-in', 'model', 'slack'], 'attention is not done');
  // With the organization's own sign-in, nobody waits for Google's test users.
  assert.doesNotMatch(firstSteps({ ...base, domains: ['acme.test'], provider: true }).find((s) => s.id === 'team')!.text, /test users/);
});

test('FS-03: only what the organization can do: no model before step 8, no Slack without DI Channels', () => {
  // Without a domain the sign-in step says to add and confirm one first (step 6).
  assert.match(firstSteps(base).find((s) => s.id === 'sign-in')!.text, /TXT record/);
  assert.match(firstSteps({ ...base, domains: ['acme.test'] }).find((s) => s.id === 'sign-in')!.text, /acme\.test/);
  assert.ok(!ids({ ...base, modelAllowed: false }).some((i) => i.startsWith('model')), 'gap I3: not for a second organization yet');
  const noChannels = new Set([...base.on].filter((a) => a !== 'di-channels'));
  assert.ok(!ids({ ...base, on: noChannels }).some((i) => i.startsWith('slack')));
  // A role only in an application that is off does not count.
  assert.deepEqual(ids({ ...base, on: new Set(['di-admin']), people: [ADMIN, { id: 'p-1', roles: ['di-release:viewer'] }] }), ['admin', 'team+', 'apps', 'sign-in', 'model']);
});

const APPS = suiteApplications(loadSuite(), {}).map((a) => ({ ...a, singleOrganization: a.clientId === 'di-definition' || a.clientId === 'di-decision' }));
const section = (html: string) => /<section class="[^"]*ac-first-steps[^"]*"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';

test('FS-04: the start page of an administrator shows the list; a member of the organization never does', async () => {
  const t = setup();
  const { session } = await signIn(t.app, t.issuer);
  const home = (await t.app.inject({ url: '/admin/o/acme', headers: { cookie: session! } })).body;
  const list = section(home);
  assert.ok(list, 'shown');
  assert.match(list, /data-step="admin" data-done="false"/);
  assert.match(list, /data-step="team" data-done="true"/, 'Ola is a member');
  assert.match(list, /data-step="apps" data-done="true"/, 'Ola holds di-release:editor');
  assert.match(list, /data-step="sign-in" data-done="false"[\s\S]*?href="\/admin\/o\/acme\/sign-in"/, 'acme has the domain acme.test');
  assert.ok(home.indexOf('ac-first-steps') < home.indexOf('Your apps'), 'above the applications');

  // A member who is not an administrator.
  t.issuer.state.next = adminToken([], ['acme'], 'p-ola');
  const member = (await signIn(t.app, t.issuer)).session!;
  assert.equal(section((await t.app.inject({ url: '/admin/o/acme', headers: { cookie: member } })).body), '');
});

test('FS-05: everything done: no list, the start page as before', async () => {
  const t = setup();
  t.people.get('acme')!.push({ id: 'a-2', name: 'Druga', email: 'druga@acme.test', roles: ['di-admin:admin'], legacyRoles: [] });
  t.providers.set('acme', { alias: 'org-acme', kind: 'oidc', issuer: 'https://idp.acme.test', clientId: 'c', metadataUrl: '', domain: 'acme.test', secret: 's' });
  await t.store.saveModelConnection({
    organization: 'acme', base_url: 'https://gw.acme.test', auth: 'suite_token', protocol: 'anthropic', default_model: 'big', fast_model: null,
    updated_at: '2026-12-24T10:00:00Z', updated_by: { name: 'Adm', id: 'a-1' },
  }, null);
  t.store.off.add('acme\ndi-channels');
  const { session } = await signIn(t.app, t.issuer);
  const home = (await t.app.inject({ url: '/admin/o/acme', headers: { cookie: session! } })).body;
  assert.equal(section(home), '');
  assert.match(home, /Your apps/);
});

test('FS-06: a second organization (SUITE_ORGANIZATION is another): no AI model step, no Slack step while DI Channels is unavailable', async () => {
  const t = setup({ applications: APPS, suiteOrganization: 'acme' });
  t.people.get('globex')!.push({ id: '11111111-1111-4111-8111-111111111111', name: 'Adm Test', email: 'adm@acme.test', roles: ['di-admin:admin'], legacyRoles: [] });
  t.issuer.state.next = adminToken(['admin'], ['globex']);
  const { session } = await signIn(t.app, t.issuer);
  const list = section((await t.app.inject({ url: '/admin/o/globex', headers: { cookie: session! } })).body);
  assert.ok(list);
  assert.doesNotMatch(list, /data-step="model"|data-step="slack"/);
  assert.match(list, /data-step="sign-in"/, 'globex has the domain globex.test');
});
