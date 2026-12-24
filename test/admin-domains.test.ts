import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TXT_NAME, normalDomain, txtValue, txtMatches } from '../src/admin/domains.ts';
import { PUBLIC, setup, signIn } from './admin-fixtures.ts';

// Step 6 of docs/plan-administrator-firmy.md (D4): the organization's domain from the console, confirmed by a TXT record
// in DNS before it goes to Keycloak. A domain sends everybody with an address there to the organization's own sign-in,
// so without proof an organization could take somebody else's domain, or gmail.com.

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';

async function console(dns: Record<string, string[][] | Error> = {}) {
  const asked: string[] = [];
  const t = setup({
    resolveTxt: async (name) => {
      asked.push(name);
      const answer = dns[name];
      if (answer instanceof Error) throw answer;
      if (!answer) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
      return answer;
    },
  });
  const { session } = await signIn(t.app, t.issuer);
  const get = (url: string) => t.app.inject({ url, headers: { cookie: session! } });
  const csrf = csrfOf((await get('/admin/o/acme/sign-in')).body);
  const post = (url: string, form: Record<string, string> = {}) =>
    t.app.inject({ method: 'POST', url, headers: { cookie: session!, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, payload: new URLSearchParams({ csrf, ...form }).toString() });
  return { ...t, get, post, asked, dns };
}
const tokenOn = (html: string, domain: string) => new RegExp(`data-pending="${domain.replace(/\./g, '\\.')}"[\\s\\S]*?di-suite-domain=([\\w-]+)`).exec(html)?.[1] ?? '';

test('DM-01: domain names: lowercase, no trailing dot, a real host name of two labels or more', () => {
  assert.equal(normalDomain(' Example.COM. '), 'example.com');
  assert.equal(normalDomain('xn--bcher-kva.example'), 'xn--bcher-kva.example');
  for (const bad of ['', 'localhost', 'com', '1.2.3.4', 'a..b.com', '-a.com', 'a-.com', 'exa mple.com', 'example.c', `${'a'.repeat(64)}.com`, 'http://example.com', '*.example.com']) {
    assert.equal(normalDomain(bad), null, bad);
  }
  assert.equal(TXT_NAME('acme.example'), '_di-suite.acme.example');
  assert.equal(txtValue('tok'), 'di-suite-domain=tok');
  assert.equal(txtMatches([['di-suite-domain=tok']], 'tok'), true);
  assert.equal(txtMatches([['di-suite-', 'domain=tok']], 'tok'), true, 'a long record comes in pieces');
  assert.equal(txtMatches([['di-suite-domain=other'], ['v=spf1 -all']], 'tok'), false);
});

test('DM-02: adding a domain: it waits for its TXT record, with the name and value to put in DNS; nothing in Keycloak yet', async () => {
  const t = await console();
  const added = await t.post('/admin/o/acme/sign-in/domains', { domain: 'Acme-Corp.example' });
  assert.equal(added.statusCode, 303);
  const page = (await t.get('/admin/o/acme/sign-in')).body;
  const token = tokenOn(page, 'acme-corp.example');
  assert.match(token, /^[\w-]{22,}$/);
  assert.match(page, /_di-suite\.acme-corp\.example/);
  assert.deepEqual(await t.directory.domains('acme'), ['acme.test'], 'not in Keycloak before the check');
  assert.deepEqual(t.store.events.map((e) => [e.kind, e.subject]), [['domain_requested', 'acme-corp.example']]);
  // Adding it again keeps the same record to put in DNS.
  await t.post('/admin/o/acme/sign-in/domains', { domain: 'acme-corp.example' });
  assert.equal(tokenOn((await t.get('/admin/o/acme/sign-in')).body, 'acme-corp.example'), token);
  // Not offered for the organization's own sign-in until it is confirmed.
  assert.doesNotMatch(page, /<option>acme-corp\.example<\/option>/);

  assert.equal((await t.post('/admin/o/acme/sign-in/domains', { domain: 'not a domain' })).statusCode, 400);
  assert.equal((await t.post('/admin/o/acme/sign-in/domains', { domain: 'acme.test' })).statusCode, 303, 'already its own: nothing to do');
  const taken = await t.post('/admin/o/acme/sign-in/domains', { domain: 'globex.test' });
  assert.equal(taken.statusCode, 409);
  assert.match(taken.body, /This domain cannot be added/);
  assert.doesNotMatch(taken.body, /globex(?!\.test)/, 'never who has it');
});

test('DM-03: Check: only the right TXT record moves the domain to Keycloak; the organization can then use it for its sign-in', async () => {
  const t = await console();
  await t.post('/admin/o/acme/sign-in/domains', { domain: 'acme-corp.example' });
  const token = tokenOn((await t.get('/admin/o/acme/sign-in')).body, 'acme-corp.example');

  const missing = await t.post('/admin/o/acme/sign-in/domains/check', { domain: 'acme-corp.example' });
  assert.equal(missing.statusCode, 409);
  assert.match(missing.body, /did not find the record/);
  t.dns['_di-suite.acme-corp.example'] = [['di-suite-domain=somebody-else']];
  assert.equal((await t.post('/admin/o/acme/sign-in/domains/check', { domain: 'acme-corp.example' })).statusCode, 409);
  t.dns['_di-suite.acme-corp.example'] = Object.assign(new Error('queryTxt ETIMEOUT'), { code: 'ETIMEOUT' });
  const timeout = await t.post('/admin/o/acme/sign-in/domains/check', { domain: 'acme-corp.example' });
  assert.equal(timeout.statusCode, 503);
  assert.deepEqual(await t.directory.domains('acme'), ['acme.test']);

  t.dns['_di-suite.acme-corp.example'] = [['v=spf1 -all'], [`di-suite-domain=${token}`]];
  assert.equal((await t.post('/admin/o/acme/sign-in/domains/check', { domain: 'acme-corp.example' })).statusCode, 303);
  assert.deepEqual(await t.directory.domains('acme'), ['acme.test', 'acme-corp.example']);
  const page = (await t.get('/admin/o/acme/sign-in')).body;
  assert.doesNotMatch(page, /data-pending=/);
  assert.match(page, /<option>acme-corp\.example<\/option>/);
  assert.deepEqual(t.store.events.map((e) => e.kind), ['domain_requested', 'domain_confirmed']);
  assert.equal((await t.post('/admin/o/acme/sign-in/domains/check', { domain: 'nope.example' })).statusCode, 404, 'only a domain waiting here');
});

test('DM-04: a domain another organization confirmed meanwhile is refused at Check, without saying by whom', async () => {
  const t = await console();
  await t.post('/admin/o/acme/sign-in/domains', { domain: 'shared.example' });
  const token = tokenOn((await t.get('/admin/o/acme/sign-in')).body, 'shared.example');
  t.dns['_di-suite.shared.example'] = [[`di-suite-domain=${token}`]];
  await t.directory.addDomain('globex', 'shared.example');
  const res = await t.post('/admin/o/acme/sign-in/domains/check', { domain: 'shared.example' });
  assert.equal(res.statusCode, 409);
  assert.match(res.body, /This domain cannot be added/);
  assert.deepEqual(await t.directory.domains('acme'), ['acme.test']);
});

test('DM-05: removing a waiting domain, or a confirmed one nothing uses; never the one of the organization\'s sign-in', async () => {
  const t = await console();
  await t.post('/admin/o/acme/sign-in/domains', { domain: 'old.example' });
  const ask = await t.get('/admin/o/acme/sign-in/domains/remove?domain=old.example');
  assert.equal(ask.statusCode, 200);
  assert.match(ask.body, /Remove old\.example/);
  assert.equal((await t.post('/admin/o/acme/sign-in/domains/remove', { domain: 'old.example' })).statusCode, 303);
  assert.doesNotMatch((await t.get('/admin/o/acme/sign-in')).body, /data-pending="old\.example"/);

  t.providers.set('acme', { alias: 'org-acme', kind: 'oidc', issuer: 'https://idp.acme.test', clientId: 'c', metadataUrl: '', domain: 'acme.test', secret: 's' });
  const used = await t.post('/admin/o/acme/sign-in/domains/remove', { domain: 'acme.test' });
  assert.equal(used.statusCode, 409);
  assert.match(used.body, /sign-in of acme uses it/);
  assert.equal((await t.get('/admin/o/acme/sign-in/domains/remove?domain=acme.test')).statusCode, 409);
  t.providers.delete('acme');
  assert.equal((await t.post('/admin/o/acme/sign-in/domains/remove', { domain: 'acme.test' })).statusCode, 303);
  assert.deepEqual(await t.directory.domains('acme'), []);
  assert.equal((await t.post('/admin/o/acme/sign-in/domains/remove', { domain: 'nope.example' })).statusCode, 404);
  assert.deepEqual(t.store.events.map((e) => [e.kind, e.subject]), [
    ['domain_requested', 'old.example'], ['domain_removed', 'old.example'], ['domain_removed', 'acme.test'],
  ]);
});

test('DM-06: at most 10 domains waiting; the page with no domain at all says to add one before the sign-in forms', async () => {
  const t = await console();
  for (let i = 0; i < 10; i++) assert.equal((await t.post('/admin/o/acme/sign-in/domains', { domain: `d${i}.example` })).statusCode, 303);
  const more = await t.post('/admin/o/acme/sign-in/domains', { domain: 'd10.example' });
  assert.equal(more.statusCode, 409);
  assert.match(more.body, /10 domains/);
  await t.post('/admin/o/acme/sign-in/domains/remove', { domain: 'acme.test' });
  assert.match((await t.get('/admin/o/acme/sign-in')).body, /Add your domain and confirm it first/);
});
