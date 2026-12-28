import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keycloakAdmin } from '../src/keycloak/admin.ts';
import { configure, loadSuite } from '../src/keycloak/configure.ts';
import { clientSecrets, secretVariable } from '../src/keycloak/secrets.ts';
import {
  addKey,
  duration,
  nextStep,
  parseStamp,
  planAdd,
  planPromote,
  planRetire,
  promoteKey,
  readKeys,
  retireKeys,
  signingKeys,
  stamp,
  type SigningKey,
} from '../src/keycloak/signing-keys.ts';

// Rules of the signing key change (docs/plan-zmiana-klucza.md, K1–K4) as pure functions of the keys and a clock.

const T0 = new Date('2026-12-28T12:00:00Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const key = (over: Partial<SigningKey>): SigningKey => ({ id: 'c1', name: 'rsa-generated', kid: 'k1', priority: 100, state: 'signing', createdAt: null, passiveSince: null, ...over });
const old = key({});
const added = key({ id: 'c2', name: `suite-rsa-${stamp(T0)}`, kid: 'k2', priority: 99, state: 'waiting', createdAt: T0 });
const passive = (since: Date) => key({ name: `rsa-generated-passive-${stamp(since)}`, state: 'passive', passiveSince: since });

test('a stamp is UTC to the minute and reads back', () => {
  assert.equal(stamp(new Date('2026-12-28T14:05:59.999Z')), '20261228T1405Z');
  assert.deepEqual(parseStamp('20261228T1405Z'), new Date('2026-12-28T14:05:00Z'));
  for (const bad of ['2026-12-28T14:05Z', '20261328T1405Z', '20261228T1405', 'x']) assert.equal(parseStamp(bad), null, bad);
});

test('keys are read from the realm: only RS256 signing keys, state, times from the name', () => {
  const keys = readKeys(
    {
      active: { RS256: 'k2', HS512: 'h' },
      keys: [
        { providerId: 'c1', providerPriority: 100, kid: 'k1', status: 'PASSIVE', type: 'RSA', algorithm: 'RS256', use: 'SIG' },
        { providerId: 'c2', providerPriority: 100, kid: 'k2', status: 'ACTIVE', type: 'RSA', algorithm: 'RS256', use: 'SIG' },
        { providerId: 'c3', providerPriority: 99, kid: 'k3', status: 'ACTIVE', type: 'RSA', algorithm: 'RS256', use: 'SIG' },
        { providerId: 'c4', providerPriority: 100, kid: 'e', status: 'ACTIVE', type: 'RSA', algorithm: 'RSA-OAEP', use: 'ENC' },
        { providerId: 'c5', providerPriority: 100, kid: 'h', status: 'ACTIVE', type: 'OCT', algorithm: 'HS512', use: 'SIG' },
      ],
    },
    [
      { id: 'c1', name: 'rsa-generated-passive-20261228T1300Z' },
      { id: 'c2', name: 'suite-rsa-20261228T1100Z' },
      { id: 'c3', name: 'suite-rsa-20261229T0900Z' },
    ],
  );
  assert.deepEqual(keys.map((k) => [k.kid, k.state]), [['k2', 'signing'], ['k3', 'waiting'], ['k1', 'passive']]);
  assert.deepEqual(keys[0]!.createdAt, new Date('2026-12-28T11:00:00Z'));
  assert.deepEqual(keys[2]!.passiveSince, new Date('2026-12-28T13:00:00Z'));
  assert.equal(keys[2]!.createdAt, null, 'the default key has no time in its name and no certificate here');
});

test('add: one below the signing key, never while another waits', () => {
  assert.deepEqual(planAdd([old], T0), { ok: true, name: 'suite-rsa-20261228T1200Z', priority: 99 });
  const again = planAdd([old, added], T0);
  assert.equal(again.ok, false);
  assert.match(!again.ok ? again.reason : '', /already waiting; run keys promote/);
  assert.equal(planAdd([passive(T0)], T0).ok, false, 'no signing key: refused');
});

test('promote: only 60 minutes after add, unless --emergency', () => {
  const cases: [number, boolean][] = [[0, false], [59, false], [60, true], [24 * 60, true]];
  for (const [minutes, ok] of cases) assert.equal(planPromote([old, added], at(minutes)).ok, ok, `${minutes} min`);
  const early = planPromote([old, added], at(15));
  assert.match(!early.ok ? early.reason : '', /^keys promote after 2026-12-28T13:00:00\.000Z \(in 45 min\)$/);
  assert.deepEqual(!early.ok && early.readyAt, at(60));
  const now = planPromote([old, added], at(5), true);
  assert.ok(now.ok, 'emergency skips the window');
  assert.equal(now.ok && now.demoteName, 'rsa-generated-passive-20261228T1205Z');
  assert.equal(now.ok && now.priority, 100, 'the new key takes the old key priority');
  assert.equal(planPromote([old], at(90)).ok, false, 'nothing waiting');
  assert.equal(planPromote([old, added, { ...added, id: 'c3', kid: 'k3' }], at(90)).ok, false, 'two waiting');
  assert.equal(planPromote([old, { ...added, name: 'my-key', createdAt: null }], at(90)).ok, false, 'no time: only --emergency');
});

test('a key promoted twice keeps one passive mark in its name', () => {
  const p = planPromote([key({ name: 'suite-rsa-20251228T1200Z-passive-20251229T1200Z' }), added], at(60));
  assert.equal(p.ok && p.demoteName, 'suite-rsa-20251228T1200Z-passive-20261228T1300Z');
});

test('retire: passive keys 24 hours after promote; unknown times only with --emergency', () => {
  const day = 24 * 60;
  const cases: [number, boolean][] = [[0, false], [day - 1, false], [day, true]];
  for (const [minutes, ok] of cases) assert.equal(planRetire([added, passive(T0)], at(minutes)).ok, ok, `${minutes} min`);
  const early = planRetire([added, passive(T0)], at(60));
  assert.match(!early.ok ? early.reason : '', /keys retire after 2026-12-29T12:00:00\.000Z \(in 23 h\)/);
  const mixed = planRetire([added, passive(T0), { ...passive(at(day)), id: 'c9', kid: 'k9' }], at(day));
  assert.ok(mixed.ok);
  assert.deepEqual(mixed.ok && mixed.remove.map((k) => k.id), ['c1']);
  assert.deepEqual(mixed.ok && mixed.keep.map((k) => k.key.id), ['c9']);
  const byHand = { ...passive(T0), name: 'rsa-generated', passiveSince: null };
  assert.equal(planRetire([added, byHand], at(day * 3)).ok, false);
  assert.deepEqual((planRetire([added, byHand], T0, true) as { remove: SigningKey[] }).remove.map((k) => k.id), ['c1']);
  assert.equal(planRetire([old], T0, true).ok, false, 'nothing passive');
});

test('the next step names the command and when it may run', () => {
  assert.match(nextStep([old], T0), /^next: keys add/);
  assert.match(nextStep([old, added], at(10)), /^next: keys promote after .* \(in 50 min\)$/);
  assert.equal(nextStep([old, added], at(60)), 'next: keys promote (now)');
  const signsNow = { ...added, state: 'signing' as const, priority: 100 };
  assert.match(nextStep([signsNow, passive(at(60))], at(61)), /^next: rsa-generated-passive-20261228T1300Z: keys retire after .* \(in 23 h 59 min\)$/);
  assert.equal(nextStep([signsNow, passive(at(60))], at(60 + 24 * 60)), 'next: keys retire (now)');
  assert.deepEqual([duration(1), duration(60_000), duration(61 * 60_000), duration(2 * 3600_000)], ['1 min', '1 min', '1 h 1 min', '2 h']);
});

// --- the whole cycle on a real Keycloak (CI starts one; locally: docker run, see README.md) ---

const url = process.env.KEYCLOAK_URL;
const skip = !url && 'KEYCLOAK_URL is not set';
const suite = { ...loadSuite(), realm: `suite-keys-${Date.now().toString(36)}` };
const admin = keycloakAdmin({ url: url ?? 'http://localhost', username: process.env.KEYCLOAK_ADMIN_USERNAME ?? 'admin', password: process.env.KEYCLOAK_ADMIN_PASSWORD ?? 'admin' });
const issuer = `${url}/realms/${suite.realm}`;

const jwksKids = async (): Promise<string[]> =>
  ((await (await fetch(`${issuer}/protocol/openid-connect/certs`)).json()) as { keys: { kid: string; alg?: string; use?: string }[] }).keys
    .filter((k) => k.alg === 'RS256' && k.use === 'sig')
    .map((k) => k.kid)
    .sort();

/** The `kid` of a fresh token of the di-identity service account. */
async function tokenKid(secret: string): Promise<string> {
  const res = await fetch(`${issuer}/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'di-identity', client_secret: secret }),
  });
  const body = (await res.json()) as { access_token?: string };
  assert.ok(body.access_token, `token request: HTTP ${res.status}`);
  return (JSON.parse(Buffer.from(body.access_token.split('.')[0]!, 'base64url').toString()) as { kid: string }).kid;
}

/** Everything about the realm's keys that `configure` must never change. */
const snapshot = async () => (await signingKeys(admin, suite.realm)).map((k) => `${k.id} ${k.name} ${k.kid} ${k.priority} ${k.state}`).sort();

test('the signing key changes in three steps on a real Keycloak, and configure keeps every step', { skip }, async (t) => {
  t.after(() => admin.call('DELETE', `/${suite.realm}`));
  await configure(admin, suite, {});
  const secret = (await clientSecrets(admin, suite)).get(secretVariable('di-identity'))!;
  const first = (await signingKeys(admin, suite.realm))[0]!;
  assert.equal(first.state, 'signing');
  assert.equal(await tokenKid(secret), first.kid);
  const keepsKeys = async (step: string) => {
    const before = await snapshot();
    await configure(admin, suite, {});
    assert.deepEqual(await snapshot(), before, `configure changed the keys after ${step}`);
  };
  await keepsKeys('the start');
  // A person's session from before the change, through a test-only client of this test realm (the suite's clients
  // never take passwords): its refresh token is signed with the HMAC key, so it outlives the RSA key (K5).
  const login = 'test-login';
  await admin.create(`/${suite.realm}/clients`, { clientId: login, publicClient: true, directAccessGrantsEnabled: true, standardFlowEnabled: false });
  await admin.create(`/${suite.realm}/users`, {
    username: 'ola-keys', enabled: true, firstName: 'Ola', lastName: 'Keys', email: 'ola-keys@example.com', emailVerified: true,
    credentials: [{ type: 'password', value: 'test-only', temporary: false }],
  });
  const tokens = async (form: Record<string, string>) =>
    (await (await fetch(`${issuer}/protocol/openid-connect/token`, { method: 'POST', body: new URLSearchParams({ client_id: login, ...form }) })).json()) as Record<string, string>;
  const session = await tokens({ grant_type: 'password', username: 'ola-keys', password: 'test-only', scope: 'openid' });
  const alg = (jwt: string | undefined) => (JSON.parse(Buffer.from(String(jwt).split('.')[0]!, 'base64url').toString()) as { alg: string }).alg;
  assert.equal(alg(session.refresh_token), 'HS512');

  // The clock is the test's: add stamps the name with it, and the windows count from those stamps.
  const t0 = new Date(Date.now() - 2 * 24 * 3600_000);
  const next = await addKey(admin, suite.realm, t0);
  assert.equal(next.state, 'waiting');
  assert.deepEqual(await jwksKids(), [first.kid, next.kid].sort(), 'after add the JWKS has both keys');
  assert.equal(await tokenKid(secret), first.kid, 'the old key still signs');
  await assert.rejects(addKey(admin, suite.realm, t0), /already waiting/);
  await keepsKeys('add');

  await assert.rejects(promoteKey(admin, suite.realm, { now: new Date(t0.getTime() + 59 * 60_000) }), /keys promote after/);
  const promotedAt = new Date(t0.getTime() + 60 * 60_000);
  const { promoted, demoted } = await promoteKey(admin, suite.realm, { now: promotedAt });
  assert.equal(promoted.kid, next.kid);
  assert.equal(promoted.priority, first.priority, 'the new key took the old priority');
  assert.equal(demoted.kid, first.kid);
  assert.match(demoted.name, /^rsa-generated-passive-\d{8}T\d{4}Z$/);
  assert.equal(await tokenKid(secret), next.kid, 'after promote the new key signs');
  assert.deepEqual(await jwksKids(), [first.kid, next.kid].sort(), 'the old key stays in the JWKS');
  await keepsKeys('promote');

  await assert.rejects(retireKeys(admin, suite.realm, { now: new Date(promotedAt.getTime() + 23 * 3600_000) }), /keys retire after/);
  const { removed } = await retireKeys(admin, suite.realm, { now: new Date(promotedAt.getTime() + 24 * 3600_000) });
  assert.deepEqual(removed.map((k) => k.kid), [first.kid]);
  assert.deepEqual(await jwksKids(), [next.kid], 'after retire the JWKS has one key');
  assert.equal(await tokenKid(secret), next.kid);
  const refreshed = await tokens({ grant_type: 'refresh_token', refresh_token: session.refresh_token! });
  assert.ok(refreshed.access_token, 'a session from before the change still refreshes after retire');
  assert.equal(alg(refreshed.access_token), 'RS256');
  await keepsKeys('retire');
});
