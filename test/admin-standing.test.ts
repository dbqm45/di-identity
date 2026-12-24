import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_LOGIN_COOKIE } from '../src/admin/routes.ts';
import { token } from './helpers.ts';
import { ADMIN_SUB, PUBLIC, adminToken, cookieOf, setup, signIn } from './admin-fixtures.ts';

// Step 2 of docs/plan-administrator-firmy.md (gap I1): the admin role taken away during a session, and the invitation
// links of a person who no longer is an admin, stop working. Every route is in test/admin-isolation.test.ts (IS-09).

const SECOND = '33333333-3333-4333-8333-333333333333';
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
const linkIn = (html: string) => /value="http[^"]+(\/admin\/join\/[\w-]{43})"/.exec(html)?.[1] ?? '';

/** acme with two admins; the second one is signed in and has opened a page. */
async function secondAdmin() {
  let clock = Date.parse('2026-12-24T10:00:00Z');
  const t = setup({ now: () => clock });
  t.people.get('acme')!.push({ id: SECOND, name: 'Druga Osoba', email: 'druga@acme.test', roles: ['di-admin:admin', 'di-release:viewer'], legacyRoles: [] });
  t.issuer.state.next = adminToken(['admin'], ['acme'], SECOND);
  const { session } = await signIn(t.app, t.issuer);
  const get = (url: string, cookie = session!) => t.app.inject({ url, headers: { cookie } });
  const csrf = csrfOf((await get('/admin/o/acme/people')).body);
  assert.ok(csrf);
  const post = (url: string, form: Record<string, string> = {}, as = { cookie: session!, csrf }) =>
    t.app.inject({ method: 'POST', url, headers: { cookie: as.cookie, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, payload: new URLSearchParams({ csrf: as.csrf, ...form }).toString() });
  const me = () => t.people.get('acme')!.find((p) => p.id === SECOND)!;
  /** Outside this console: a command on the server, for example. */
  const demote = () => { me().roles = me().roles.filter((r) => r !== 'di-admin:admin'); };
  const firstAdmin = async () => {
    t.issuer.state.next = adminToken();
    const cookie = (await signIn(t.app, t.issuer)).session!;
    return { cookie, csrf: csrfOf((await get('/admin/o/acme/people', cookie)).body) };
  };
  return { ...t, get, post, me, demote, firstAdmin, tick: (ms: number) => { clock += ms; } };
}

async function join(t: Pick<ReturnType<typeof setup>, 'app' | 'issuer'>, path: string, meanwhile = () => {}) {
  const open = await t.app.inject({ url: path });
  if (open.statusCode !== 302) return open;
  t.issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: 'p-join', name: 'Zaproszona Osoba', resource_access: {}, organization: {} });
  const url = `/admin/callback?${t.issuer.approve(String(open.headers.location))}`;
  meanwhile();
  return t.app.inject({ url, headers: { cookie: cookieOf(open.headers['set-cookie'], ADMIN_LOGIN_COOKIE) ?? '' } });
}

test('ST-01: a role taken away outside the console: no change from then on, pages at most 60 s', async () => {
  const t = await secondAdmin();
  t.demote();
  assert.equal((await t.get('/admin/o/acme/people')).statusCode, 200, 'a page read a moment ago may still open');
  const refused = await t.post('/admin/o/acme/people/p-ola/remove');
  assert.equal(refused.statusCode, 403);
  assert.match(refused.body, /admin role of DI Admin Console/);
  assert.ok(t.people.get('acme')!.some((p) => p.id === 'p-ola'));
  assert.equal((await t.get('/admin/o/acme/people')).statusCode, 403, 'the refused change is remembered for the pages too');

  const quiet = await secondAdmin();
  quiet.demote();
  quiet.tick(59_000);
  assert.equal((await quiet.get('/admin/o/acme/log')).statusCode, 200);
  quiet.tick(1_000);
  assert.equal((await quiet.get('/admin/o/acme/log')).statusCode, 403);
  const home = await quiet.get('/admin/o/acme');
  assert.equal(home.statusCode, 200, 'still a member: the start page');
  assert.doesNotMatch(home.body, /href="\/admin\/o\/acme\/people"/);
});

test('ST-02: a role taken away, or the person removed, in this console ends their pages at once', async () => {
  for (const action of ['revoke', 'remove']) {
    const t = await secondAdmin();
    const first = await t.firstAdmin();
    assert.equal((await t.post(`/admin/o/acme/people/${SECOND}/${action}`, action === 'revoke' ? { role: 'di-admin:admin' } : {}, first)).statusCode, 303);
    assert.equal((await t.get('/admin/o/acme/people')).statusCode, 403, action);
    assert.equal((await t.post('/admin/o/acme/agents/disable-all')).statusCode, 403, action);
    const home = await t.get('/admin/o/acme');
    assert.equal(home.statusCode, action === 'revoke' ? 200 : 404, `${action}: the start page is for members`);
    assert.equal((await t.get('/admin/o/acme/people', first.cookie)).statusCode, 200, 'the other admin works on');
  }
});

test('ST-03: a session never gains: a role given during it opens the console after the next sign-in', async () => {
  const t = setup();
  t.issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: 'p-ola', name: 'Ola Test', resource_access: {}, organization: { acme: { groups: [] } } });
  const { session } = await signIn(t.app, t.issuer);
  t.people.get('acme')!.find((p) => p.id === 'p-ola')!.roles.push('di-admin:admin');
  assert.equal((await t.app.inject({ url: '/admin/o/acme/people', headers: { cookie: session! } })).statusCode, 403);
  t.issuer.state.next = adminToken(['admin'], ['acme'], 'p-ola');
  const again = await signIn(t.app, t.issuer);
  assert.equal((await t.app.inject({ url: '/admin/o/acme/people', headers: { cookie: again.session! } })).statusCode, 200);
});

test('ST-04: a link stops working once its author is no admin, also between opening it and signing in; the list says why', async () => {
  const t = await secondAdmin();
  const link = linkIn((await t.post('/admin/o/acme/invitations', { role: 'di-admin:admin' })).body);
  const first = await t.firstAdmin();
  const mine = linkIn((await t.post('/admin/o/acme/invitations', { role: 'di-release:viewer' }, first)).body);
  const late = await join(t, link, t.demote);
  assert.equal(late.statusCode, 410);
  assert.equal((await join(t, link)).statusCode, 410);
  assert.ok(!t.people.get('acme')!.some((p) => p.id === 'p-join'), 'nobody joined');
  assert.equal(t.store.events.filter((e) => e.kind === 'invitation_accepted').length, 0);

  const list = (await t.get('/admin/o/acme/invitations', first.cookie)).body;
  const rows = [...list.matchAll(/<tr><td>(di-[^<]+)<\/td>[\s\S]*?<\/span><\/td><td>([^<]+)<\/td>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(rows, [['di-release:viewer', 'open'], ['di-admin:admin', 'not valid: its author is no longer an administrator']]);
  assert.equal((await join(t, mine)).statusCode, 200, 'the link of an admin works');
});

test('ST-05: when Keycloak does not answer, the console refuses, and an invitation is not used up', async () => {
  const t = await secondAdmin();
  const link = linkIn((await t.post('/admin/o/acme/invitations', { role: 'di-release:viewer' })).body);
  t.down.value = true;
  const before = structuredClone(t.store.events);
  const change = await t.post('/admin/o/acme/apps/sprintdeck/turn-off');
  assert.equal(change.statusCode, 503);
  assert.doesNotMatch(change.body, /ECONNREFUSED|keycloak:8080/);
  t.tick(60_000);
  for (const page of ['', '/people', '/log', '/agents/disable-all']) assert.equal((await t.get(`/admin/o/acme${page}`)).statusCode, 503, page);
  assert.equal((await join(t, link)).statusCode, 503);
  assert.deepEqual(t.store.events, before);
  assert.deepEqual(await t.store.appsOff('acme'), []);
  t.down.value = false;
  assert.equal((await t.get('/admin/o/acme/people')).statusCode, 200, 'the session is still there');
  assert.equal((await join(t, link)).statusCode, 200);
});

test('ST-07: a new link is shown although another author cannot be read, and the form offers only applications that are on', async () => {
  const t = await secondAdmin();
  const first = await t.firstAdmin();
  await t.post('/admin/o/acme/invitations', { role: 'di-release:viewer' }, first);
  await t.store.setAppOff('acme', 'di-release', true, ADMIN_SUB);
  const answer = t.directory.administers;
  t.directory.administers = async (org, id) => { if (id === ADMIN_SUB) throw new Error('timeout'); return answer(org, id); };
  const made = await t.post('/admin/o/acme/invitations', { role: 'di-admin:admin' });
  assert.equal(made.statusCode, 200);
  assert.ok(linkIn(made.body));
  assert.doesNotMatch(made.body, /name="role" value="di-release:/);
});

test('ST-06: Keycloak is asked once a minute for pages, at each change, and never about an organization the person does not administer', async () => {
  const t = await secondAdmin();
  t.standingAsked.length = 0;
  for (const page of ['', '/people', '/log', '/apps']) await t.get(`/admin/o/acme${page}`);
  assert.deepEqual(t.standingAsked, [], 'the reading of the sign-in\'s first page is used');
  await t.post('/admin/o/acme/apps/sprintdeck/turn-off');
  await t.post('/admin/o/acme/apps/sprintdeck/turn-on');
  assert.deepEqual(t.standingAsked, [`acme ${SECOND}`, `acme ${SECOND}`]);
  await t.get('/admin/o/globex/people');
  await t.post('/admin/o/globex/agents/disable-all');
  assert.equal(t.standingAsked.length, 2);
  assert.notEqual(SECOND, ADMIN_SUB);
});
