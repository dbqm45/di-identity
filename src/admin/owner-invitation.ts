import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { safeBaseUrl } from './apps.ts';
import type { AdminStore } from './store.ts';

/**
 * The first administrator of an organization (step 7 of docs/plan-administrator-firmy.md): the suite owner runs
 * `org invite-admin <alias>` on the server and sends the printed link. The person signs in once through the suite and
 * joins the organization with di-admin:admin; nobody has to add them or grant the role afterwards.
 *
 * The link is an ordinary invitation of the console (one use, 7 days, only a SHA-256 of the token stored), with the
 * suite owner as its author. An invitation of a person works only while its author administers the organization
 * (step 2); the owner's does not depend on that, since the organization has no administrator yet. Any administrator of
 * the organization sees it on the Invitations page and can revoke it.
 */
export const SUITE_OWNER = {
  /** Never a person's or service account's `sub` (those are Keycloak ids): a colon is in none of them. */
  sub: 'suite:owner',
  name: 'Suite owner',
} as const;

export const ADMIN_ROLE = 'di-admin:admin';
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** A new one-time link with di-admin:admin for `organization`, at the console's public address. Prints nothing itself. */
export async function inviteFirstAdmin(input: {
  store: AdminStore;
  organization: string;
  /** ADMIN_PUBLIC_URL: the console's public origin, where the link leads. */
  publicUrl: string | undefined;
  /** Throws when the organization is not in the suite realm. */
  organizationExists: (alias: string) => Promise<unknown>;
  now?: () => number;
}): Promise<{ link: string; expiresAt: Date }> {
  const now = input.now ?? Date.now;
  if (!ALIAS.test(input.organization)) throw new Error('give the organization alias, as in org create');
  const base = safeBaseUrl(input.publicUrl);
  // Only https, or http on localhost (safeBaseUrl); without a path, query or fragment beyond the origin's own.
  if (!base) {
    throw new Error('ADMIN_PUBLIC_URL must be the console\'s public https:// address (http:// only on localhost)');
  }
  await input.organizationExists(input.organization);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now() + INVITATION_TTL_MS);
  await input.store.createInvitation(createHash('sha256').update(token).digest('hex'), {
    id: randomUUID(), organization: input.organization, roles: [ADMIN_ROLE], createdBySub: SUITE_OWNER.sub, createdByName: SUITE_OWNER.name, expiresAt,
  });
  await input.store.record({ organization: input.organization, actorSub: SUITE_OWNER.sub, actorName: SUITE_OWNER.name, kind: 'invitation_created', subject: ADMIN_ROLE });
  return { link: `${base}/admin/join/${token}`, expiresAt };
}
