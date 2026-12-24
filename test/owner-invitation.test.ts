import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ADMIN_LOGIN_COOKIE, ADMIN_SESSION_COOKIE } from '../src/admin/routes.ts';
import { SUITE_OWNER, inviteFirstAdmin } from '../src/admin/owner-invitation.ts';
import { memoryAdminStore } from '../src/admin/store.ts';
import { token } from './helpers.ts';
import { PUBLIC, adminToken, cookieOf, setup, signIn } from './admin-fixtures.ts';

// Step 7 of docs/plan-administrator-firmy.md: `org invite-admin <alias>` prints a one-time link with di-admin:admin.
// The person signs in once and is the organization's administrator; no add-member, no role grant, no second refusal.

const NOW = Date.parse('2026-12-24T10:00:00Z');
const exists = (known: string[]) => async (alias: string) => {
  if (!known.includes(alias)) throw new Error(`organization ${alias} does not exist`);
};
const tokenOf = (link: string) => /\/admin\/join\/([\w-]{43})$/.exec(link)?.[1] ?? '';

test('OI-01: one link with di-admin:admin for 7 days; only its hash is stored, the change log names the suite owner', async () => {
  const store = memoryAdminStore(() => NOW);
  const made = await inviteFirstAdmin({ store, organization: 'globex', publicUrl: 'https://identity.example.com/', organizationExists: exists(['globex']), now: () => NOW });
  assert.match(made.link, /^https:\/\/identity\.example\.com\/admin\/join\/[\w-]{43}$/);
  assert.equal(made.expiresAt.toISOString(), '2026-12-31T10:00:00.000Z');
  const [invitation] = await store.invitations('globex');
  assert.deepEqual([invitation?.roles, invitation?.createdBySub, invitation?.createdByName], [['di-admin:admin'], SUITE_OWNER.sub, SUITE_OWNER.name]);
  assert.ok(await store.invitationByHash(createHash('sha256').update(tokenOf(made.link)).digest('hex')));
  assert.ok(!JSON.stringify(await store.invitations('globex')).includes(tokenOf(made.link)), 'the token itself is never stored');
  assert.deepEqual((await store.latest('globex', 10)).map((e) => [e.actorName, e.kind, e.subject]), [[SUITE_OWNER.name, 'invitation_created', 'di-admin:admin']]);
  const second = await inviteFirstAdmin({ store, organization: 'globex', publicUrl: 'https://identity.example.com', organizationExists: exists(['globex']), now: () => NOW });
  assert.notEqual(second.link, made.link, 'a new link each time');
});

test('OI-02: no link for an organization that does not exist, or without a usable console address', async () => {
  const store = memoryAdminStore(() => NOW);
  const make = (organization: string, publicUrl: string | undefined) =>
    inviteFirstAdmin({ store, organization, publicUrl, organizationExists: exists(['globex']), now: () => NOW });
  await assert.rejects(make('initech', 'https://identity.example.com'), /organization initech does not exist/);
  await assert.rejects(make('Globex Corp', 'https://identity.example.com'), /organization alias/);
  for (const bad of [undefined, '', 'http://identity.example.com', 'https://identity.example.com/?x=1']) {
    await assert.rejects(make('globex', bad), /ADMIN_PUBLIC_URL/, String(bad));
  }
  assert.deepEqual(await store.invitations('globex'), []);
  assert.deepEqual(await store.latest('globex', 10), []);
});

/** A person of no organization takes the owner's link for globex (which has no administrator yet). */
async function takeOwnerLink() {
  const t = setup({ now: () => NOW });
  const made = await inviteFirstAdmin({ store: t.store, organization: 'globex', publicUrl: PUBLIC, organizationExists: exists(['globex']), now: () => NOW });
  const open = await t.app.inject({ url: `/admin/join/${tokenOf(made.link)}` });
  assert.equal(open.statusCode, 302, open.body);
  t.issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: 'p-join', name: 'Zaproszona Osoba', resource_access: {}, organization: {} });
  const back = await t.app.inject({ url: `/admin/callback?${t.issuer.approve(String(open.headers.location))}`, headers: { cookie: cookieOf(open.headers['set-cookie'], ADMIN_LOGIN_COOKIE) ?? '' } });
  return { ...t, made, back };
}

test('OI-03: the person signs in once and is the administrator of that organization only', async () => {
  const t = await takeOwnerLink();
  assert.equal(t.back.statusCode, 200, t.back.body);
  assert.match(t.back.body, /You joined globex/);
  assert.match(t.back.body, /di-admin:admin/);
  assert.deepEqual(t.people.get('globex')!.find((p) => p.id === 'p-join')?.roles, ['di-admin:admin']);
  assert.ok(!t.people.get('acme')!.some((p) => p.id === 'p-join'));
  assert.deepEqual(t.grantLog, ['globex p-join +di-admin:admin']);
  assert.deepEqual((await t.store.latest('globex', 10)).map((e) => e.kind), ['invitation_accepted', 'invitation_created']);
  // The start page's button: Keycloak's session signs them in again without a prompt; the token now has the role.
  t.issuer.state.next = adminToken(['admin'], ['globex'], 'p-join');
  const { session } = await signIn(t.app, t.issuer);
  assert.ok(session);
  assert.equal((await t.app.inject({ url: '/admin/o/globex/people', headers: { cookie: session! } })).statusCode, 200);
  assert.equal((await t.app.inject({ url: '/admin/o/acme/people', headers: { cookie: session! } })).statusCode, 404);
  // Once only.
  assert.equal((await t.app.inject({ url: `/admin/join/${tokenOf(t.made.link)}` })).statusCode, 410);
});

test('OI-04: the owner\'s link is open on the Invitations page and an administrator can revoke it', async () => {
  const t = setup({ now: () => NOW });
  const made = await inviteFirstAdmin({ store: t.store, organization: 'acme', publicUrl: PUBLIC, organizationExists: exists(['acme']), now: () => NOW });
  const { session } = await signIn(t.app, t.issuer);
  const page = (await t.app.inject({ url: '/admin/o/acme/invitations', headers: { cookie: session! } })).body;
  assert.match(page, /di-admin:admin<\/td><td>Suite owner<br>/);
  assert.doesNotMatch(page, /not valid/);
  const id = /data-invitation="([^"]+)"/.exec(page)?.[1] ?? '';
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';
  const revoked = await t.app.inject({ method: 'POST', url: `/admin/o/acme/invitations/${id}/revoke`, headers: { cookie: session!, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, payload: new URLSearchParams({ csrf }).toString() });
  assert.equal(revoked.statusCode, 303);
  assert.equal((await t.app.inject({ url: `/admin/join/${tokenOf(made.link)}` })).statusCode, 410);
  assert.equal(cookieOf(revoked.headers['set-cookie'], ADMIN_SESSION_COOKIE), undefined);
});

test('OI-05: no person can be the suite owner: its subject is no Keycloak id', () => {
  assert.doesNotMatch(SUITE_OWNER.sub, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.doesNotMatch(SUITE_OWNER.sub, /^[A-Za-z0-9-]{1,64}$/, 'never a value a person or service account could carry as sub');
});
