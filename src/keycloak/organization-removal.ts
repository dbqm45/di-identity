import { AdminError, type Admin } from './admin.ts';
import { setAgentEnabled } from './agents.ts';
import type { SuiteConfig } from './configure.ts';
import { modelScopeName } from './model-scopes.ts';
import { orgRoleHolders, roleGroups } from './org-roles.ts';
import { providerAlias } from './org-provider.ts';
import type { OwnRows, RemovalStore } from '../admin/removals.ts';

/**
 * Deleting an organization (dbqm45/pdi docs/plan-usuwanie-organizacji.md, step 1). Only the suite's operator runs it,
 * from the CLI; no route does (decision 1). In the order of decision 2:
 *
 * - `freeze`: the alias is blocked (so `org create` refuses it), the organization is turned off in Keycloak, every
 *   member loses their roles and membership, its agents are turned off, open invitations are revoked and the console
 *   sessions lose it. From then on no token carries the organization, so no application can make it again.
 * - the applications delete their data and sessions (their own commands, steps 2–8 of the plan);
 * - `delete`: the organization in Keycloak with its groups and domains, its own provider, its model scope, its agents'
 *   clients, the accounts of the people it had that are in no other organization (decision 3), and this service's
 *   rows; the alias stays blocked.
 * - `unblock`: only for an organization deleted to the end; `org create` then makes it from nothing.
 *
 * Each takes a dry run (only counts) or `confirm` with the same alias (decision 5), refuses the default organization
 * (decision 4), may run again after a partial failure, and writes a trail entry with counts only.
 */
export interface RemovalDeps {
  admin: Admin;
  suite: SuiteConfig;
  store: RemovalStore;
  /** SUITE_ORGANIZATION: never frozen, deleted or unblocked. */
  defaultOrganization: string;
}

export type RemovalMode = { dryRun: true } | { dryRun?: false; confirm: string; operator: string };

export interface FreezeCounts {
  people: number;
  agents: number;
  agentsOn: number;
  roleMemberships: number;
  invitations: number;
}

export interface DeleteCounts {
  organization: number;
  domains: number;
  roleGroups: number;
  provider: number;
  modelScope: number;
  agents: number;
  /** Accounts deleted: in no other organization. */
  people: number;
  /** People who keep their account: they are in another organization. */
  peopleKept: number;
  rows: OwnRows;
}

export interface Outcome<C> {
  alias: string;
  dryRun: boolean;
  /** Nothing was left to do (e.g. delete run again after it finished). */
  nothingToDo?: boolean;
  counts: C;
}

interface Org {
  id: string;
  alias?: string;
  name?: string;
  enabled?: boolean;
  domains?: { name: string }[];
}

interface User {
  id: string;
  username?: string;
  enabled?: boolean;
  attributes?: Record<string, string[]>;
}

interface Named {
  id: string;
  name?: string;
  clientId?: string;
  enabled?: boolean;
}

const ALIAS = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const PAGE = 100;
const MEMBERS_PAGE = 500;

const isAgentAccount = (u: User) => Boolean(u.username?.startsWith('service-account-') || u.attributes?.kind?.includes('agent'));

function check(deps: RemovalDeps, alias: string, mode: RemovalMode): void {
  if (!ALIAS.test(alias)) throw new Error('the organization alias is lowercase letters, digits, dot, dash and underscore');
  if (!deps.defaultOrganization) throw new Error('SUITE_ORGANIZATION is not set: the default organization must be known to refuse it');
  if (alias === deps.defaultOrganization) throw new Error(`${alias} is the default organization (SUITE_ORGANIZATION): it cannot be frozen, deleted or unblocked`);
  if (!mode.dryRun) {
    if (mode.confirm !== alias) throw new Error(`--confirm must repeat the alias: --confirm ${alias}`);
    if (!mode.operator.trim()) throw new Error('the operator is needed for the trail');
  }
}

/** The organization with this alias (its full representation), or null. */
export async function findOrganization(admin: Admin, realm: string, alias: string): Promise<Org | null> {
  for (let first = 0; ; first += PAGE) {
    const page = await admin.call<Org[]>('GET', `/${realm}/organizations?briefRepresentation=true&first=${first}&max=${PAGE}`);
    const found = page.find((o) => o.alias === alias);
    if (found) return admin.call<Org>('GET', `/${realm}/organizations/${found.id}`);
    if (page.length < PAGE) return null;
  }
}

/** Refuses an organization that is turned off (frozen): nobody is added to it, gets a role in it or an agent in it. */
export async function assertOrganizationOn(admin: Admin, realm: string, alias: string): Promise<void> {
  const org = await findOrganization(admin, realm, alias);
  if (org && org.enabled === false) throw new Error(`organization ${alias} is turned off (frozen for deletion)`);
}

/** Refuses turning on an agent of an organization that is turned off (frozen): its agents stay off until deleted. */
export async function assertAgentOrganizationOn(admin: Admin, realm: string, clientId: string): Promise<void> {
  const account = (await admin.call<User[]>('GET', `/${realm}/users?username=${encodeURIComponent(`service-account-${clientId}`)}&exact=true&briefRepresentation=false`))[0];
  const alias = account?.attributes?.organization?.[0];
  if (alias) await assertOrganizationOn(admin, realm, alias);
}

/** Refuses an alias that is blocked: being deleted or deleted and not unblocked. */
export async function assertNotBlocked(store: RemovalStore, alias: string): Promise<void> {
  const b = await store.blocked(alias);
  if (b?.state === 'frozen') throw new Error(`organization ${alias} is being deleted (frozen); its alias is blocked`);
  if (b?.state === 'deleted') throw new Error(`the alias ${alias} belongs to a deleted organization and is blocked; org unblock ${alias} --confirm ${alias} frees it`);
}

async function members(admin: Admin, realm: string, orgId: string): Promise<User[]> {
  const out: User[] = [];
  for (let first = 0; ; first += MEMBERS_PAGE) {
    const page = await admin.call<User[]>('GET', `/${realm}/organizations/${orgId}/members?first=${first}&max=${MEMBERS_PAGE}&briefRepresentation=false`);
    out.push(...page);
    if (page.length < MEMBERS_PAGE) return out;
  }
}

/**
 * The agents of the organization, by their service account's `organization` attribute (set by `agent create`), not by
 * the client id, whose persona and alias both may hold dashes. Found also after `freeze` took them out of the members.
 */
async function agentClients(admin: Admin, realm: string, alias: string): Promise<Named[]> {
  const q = encodeURIComponent(`kind:agent organization:${alias}`);
  const accounts = await admin.call<User[]>('GET', `/${realm}/users?q=${q}&briefRepresentation=false&max=1000`);
  const out: Named[] = [];
  for (const a of accounts) {
    if (!a.attributes?.kind?.includes('agent') || a.attributes.organization?.[0] !== alias || !a.username?.startsWith('service-account-agent-')) continue;
    const clientId = a.username.replace(/^service-account-/, '');
    const client = (await admin.call<Named[]>('GET', `/${realm}/clients?clientId=${encodeURIComponent(clientId)}`))[0];
    if (client) out.push(client);
  }
  return out;
}

export async function freezeOrganization(deps: RemovalDeps, alias: string, mode: RemovalMode): Promise<Outcome<FreezeCounts>> {
  check(deps, alias, mode);
  const { admin, suite, store } = deps;
  const R = `/${suite.realm}`;
  const blocked = await store.blocked(alias);
  if (blocked?.state === 'deleted') throw new Error(`organization ${alias} is already deleted`);
  const org = await findOrganization(admin, suite.realm, alias);
  if (!org) {
    if (blocked) throw new Error(`organization ${alias} is frozen and no longer in Keycloak: finish with org delete ${alias}`);
    throw new Error(`organization ${alias} does not exist`);
  }
  const all = await members(admin, suite.realm, org.id);
  const people = all.filter((m) => !isAgentAccount(m));
  const agents = await agentClients(admin, suite.realm, alias);
  const holders = await orgRoleHolders(admin, suite.realm, org.id);
  const groups = await roleGroups(admin, suite.realm, org.id);
  const roleMemberships = [...holders.roles.values()].reduce((n, ids) => n + ids.length, 0);
  const counts: FreezeCounts = { people: people.length, agents: agents.length, agentsOn: agents.filter((a) => a.enabled).length, roleMemberships, invitations: 0 };
  if (mode.dryRun) return { alias, dryRun: true, counts };

  // The block first: from here on `org create` refuses the alias, whatever fails below.
  await store.freeze(alias, people.map((p) => p.id));
  if (org.enabled !== false) await admin.call('PUT', `${R}/organizations/${org.id}`, { ...org, enabled: false });
  for (const a of agents) if (a.enabled) await setAgentEnabled(admin, suite.realm, a.clientId!, false);
  for (const [name, ids] of holders.roles) {
    const group = groups.get(name);
    if (group) for (const id of ids) await admin.call('DELETE', `${R}/organizations/${org.id}/groups/${group}/members/${id}`);
  }
  for (const m of all) await admin.call('DELETE', `${R}/organizations/${org.id}/members/${m.id}`);
  counts.invitations = await store.closeAccess(alias);
  await store.record({ alias, action: 'freeze', operator: mode.operator, counts: { ...counts } });
  return { alias, dryRun: false, counts };
}

/** The organizations of a user other than `alias`, or null when the user no longer exists. */
async function otherOrganizations(admin: Admin, realm: string, userId: string, alias: string): Promise<string[] | null> {
  try {
    await admin.call('GET', `/${realm}/users/${userId}`);
  } catch (err) {
    if (err instanceof AdminError && err.status === 404) return null;
    throw err;
  }
  const orgs = await admin.call<{ alias?: string }[]>('GET', `/${realm}/organizations/members/${userId}/organizations`);
  return orgs.map((o) => o.alias ?? '').filter((a) => a && a !== alias);
}

async function provider(admin: Admin, realm: string, alias: string): Promise<boolean> {
  try {
    await admin.call('GET', `/${realm}/identity-provider/instances/${encodeURIComponent(providerAlias(alias))}`);
    return true;
  } catch (err) {
    if (err instanceof AdminError && err.status === 404) return false;
    throw err;
  }
}

export async function deleteOrganization(
  deps: RemovalDeps, alias: string, mode: RemovalMode, appCounts: Record<string, unknown> = {},
): Promise<Outcome<DeleteCounts>> {
  check(deps, alias, mode);
  const { admin, suite, store } = deps;
  const R = `/${suite.realm}`;
  const blocked = await store.blocked(alias);
  const empty: DeleteCounts = { organization: 0, domains: 0, roleGroups: 0, provider: 0, modelScope: 0, agents: 0, people: 0, peopleKept: 0, rows: {} };
  if (blocked?.state === 'deleted') return { alias, dryRun: Boolean(mode.dryRun), nothingToDo: true, counts: empty };
  if (!blocked) throw new Error(`organization ${alias} is not frozen: run org freeze ${alias} first, then the applications' deletion`);

  const org = await findOrganization(admin, suite.realm, alias);
  // Someone added after the freeze (Keycloak's console is not public, but still): they go as the frozen ones do.
  const left = org ? (await members(admin, suite.realm, org.id)).filter((m) => !isAgentAccount(m)).map((m) => m.id) : [];
  const candidates = [...new Set([...blocked.members, ...left])];
  const remove: string[] = [];
  let kept = 0;
  for (const id of candidates) {
    const others = await otherOrganizations(admin, suite.realm, id, alias);
    if (others === null) continue;
    const user = await admin.call<User>('GET', `${R}/users/${id}`);
    if (isAgentAccount(user)) continue;
    if (others.length) kept++;
    else remove.push(id);
  }
  const agents = await agentClients(admin, suite.realm, alias);
  const scope = (await admin.call<Named[]>('GET', `${R}/client-scopes`)).find((s) => s.name === modelScopeName(alias));
  const hasProvider = await provider(admin, suite.realm, alias);
  const groups = org ? (await roleGroups(admin, suite.realm, org.id)).size : 0;
  const counts: DeleteCounts = {
    organization: org ? 1 : 0,
    domains: org?.domains?.length ?? 0,
    roleGroups: groups,
    provider: hasProvider ? 1 : 0,
    modelScope: scope ? 1 : 0,
    agents: agents.length,
    people: remove.length,
    peopleKept: kept,
    rows: await store.countRows(alias, remove),
  };
  if (mode.dryRun) return { alias, dryRun: true, counts };

  if (hasProvider) {
    if (org) {
      const linked = await admin.call<{ alias: string }[]>('GET', `${R}/organizations/${org.id}/identity-providers`);
      if (linked.some((l) => l.alias === providerAlias(alias))) await admin.call('DELETE', `${R}/organizations/${org.id}/identity-providers/${providerAlias(alias)}`);
    }
    await admin.call('DELETE', `${R}/identity-provider/instances/${encodeURIComponent(providerAlias(alias))}`);
  }
  for (const a of agents) await admin.call('DELETE', `${R}/clients/${a.id}`);
  if (scope) {
    // Keycloak refuses to delete a client scope a client still has.
    for (const c of suite.modelClients ?? []) {
      const client = (await admin.call<Named[]>('GET', `${R}/clients?clientId=${encodeURIComponent(c.clientId)}`))[0];
      if (!client) continue;
      const optional = await admin.call<Named[]>('GET', `${R}/clients/${client.id}/optional-client-scopes`);
      if (optional.some((s) => s.id === scope.id)) await admin.call('DELETE', `${R}/clients/${client.id}/optional-client-scopes/${scope.id}`);
    }
    await admin.call('DELETE', `${R}/client-scopes/${scope.id}`);
  }
  if (org) await admin.call('DELETE', `${R}/organizations/${org.id}`);
  for (const id of remove) {
    try {
      await admin.call('DELETE', `${R}/users/${id}`);
    } catch (err) {
      // A managed member may go with the organization itself.
      if (!(err instanceof AdminError && err.status === 404)) throw err;
    }
  }
  counts.rows = await store.deleteRows(alias, remove);
  await store.markDeleted(alias);
  await store.record({ alias, action: 'delete', operator: mode.operator, counts: { ...counts, applications: appCounts } });
  return { alias, dryRun: false, counts };
}

export async function unblockOrganization(deps: RemovalDeps, alias: string, mode: RemovalMode): Promise<Outcome<{ unblocked: number }>> {
  check(deps, alias, mode);
  const blocked = await deps.store.blocked(alias);
  if (!blocked) throw new Error(`the alias ${alias} is not blocked`);
  if (blocked.state !== 'deleted') throw new Error(`organization ${alias} is frozen, not deleted to the end: finish with org delete ${alias} first`);
  if (await findOrganization(deps.admin, deps.suite.realm, alias)) throw new Error(`organization ${alias} is still in Keycloak: run org delete ${alias} again`);
  if (mode.dryRun) return { alias, dryRun: true, counts: { unblocked: 1 } };
  await deps.store.unblock(alias);
  await deps.store.record({ alias, action: 'unblock', operator: mode.operator, counts: { unblocked: 1 } });
  return { alias, dryRun: false, counts: { unblocked: 1 } };
}

/**
 * The applications' counts for the trail of `org delete --counts`: an object of applications, each an object of
 * non-negative whole numbers (decision 5: numbers only, never the organization's data).
 */
export function parseAppCounts(text: string): Record<string, Record<string, number>> {
  if (text.length > 20_000) throw new Error('--counts is too long');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('--counts must be JSON: {"<application>": {"<what>": <number>}}');
  }
  const KEY = /^[a-z0-9][a-z0-9_.-]{0,62}$/i;
  const bad = () => new Error('--counts must be {"<application>": {"<what>": <whole number ≥ 0>}}');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad();
  const out: Record<string, Record<string, number>> = {};
  for (const [app, inner] of Object.entries(value)) {
    if (!KEY.test(app) || !inner || typeof inner !== 'object' || Array.isArray(inner)) throw bad();
    out[app] = {};
    for (const [what, n] of Object.entries(inner)) {
      if (!KEY.test(what) || !Number.isSafeInteger(n) || (n as number) < 0) throw bad();
      out[app][what] = n as number;
    }
  }
  return out;
}
