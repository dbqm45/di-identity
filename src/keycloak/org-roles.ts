import type { Admin } from './admin.ts';
import { organizationByAlias } from './agents.ts';
import { findPerson } from './people.ts';

/**
 * Product roles per organization (docs/plan-role-per-organizacja.md, step 4): a role is held through a group of the
 * organization named after it (`<client>:<role>`, e.g. `di-release:editor`), with that client role mapped to the group
 * (Keycloak 26.7 organization groups). The token then carries it only under `organization.<alias>` (step 3). Groups
 * are made on first use; only the organizations API can touch them (checked on 26.7.5).
 */
interface Named {
  id: string;
  name?: string;
  username?: string;
  enabled?: boolean;
}

/** The group name of a product role: the role itself, `<client>:<role>`. */
export const roleGroupName = (role: string): string => role;

/** At most this many members are read per role group (then the holders are incomplete, like ROLE_HOLDERS_MAX). */
export const GROUP_MEMBERS_MAX = 5000;

/** A product role `<client>:<role>` that exists, as its client uuid and representation. */
async function clientRole(admin: Admin, realm: string, spec: string): Promise<{ clientUuid: string; role: Named }> {
  const [client, role, extra] = spec.split(':');
  if (!client || !role || extra !== undefined) throw new Error(`role ${spec} is not <client>:<role>, e.g. di-release-control:admin`);
  if (client.startsWith('agent-')) throw new Error('roles are granted on product clients, not on agents');
  const target = (await admin.call<Named[]>('GET', `/${realm}/clients?clientId=${encodeURIComponent(client)}`))[0];
  if (!target) throw new Error(`client ${client} does not exist`);
  return { clientUuid: target.id, role: await admin.call<Named>('GET', `/${realm}/clients/${target.id}/roles/${encodeURIComponent(role)}`) };
}

/** The organization's groups of product roles, by name. */
export async function roleGroups(admin: Admin, realm: string, orgId: string): Promise<Map<string, string>> {
  const groups = await admin.call<Named[]>('GET', `/${realm}/organizations/${orgId}/groups?max=1000&briefRepresentation=true`);
  return new Map(groups.filter((g) => g.name?.includes(':')).map((g) => [g.name!, g.id]));
}

/** The group of `role` in the organization, made (with the client role mapped to it) when missing. */
async function ensureRoleGroup(admin: Admin, realm: string, orgId: string, role: string): Promise<string> {
  const name = roleGroupName(role);
  const known = (await roleGroups(admin, realm, orgId)).get(name);
  if (known) return known;
  const { clientUuid, role: rep } = await clientRole(admin, realm, role);
  const id = await admin.create(`/${realm}/organizations/${orgId}/groups`, { name });
  await admin.call('POST', `/${realm}/organizations/${orgId}/groups/${id}/role-mappings/clients/${clientUuid}`, [rep]);
  return id;
}

/** Gives a member of the organization (a person or an agent's service account) a product role there. */
export async function grantMemberRole(admin: Admin, input: { realm: string; orgId: string; userId: string; role: string }): Promise<void> {
  const members = await admin.call<Named[]>('GET', `/${input.realm}/organizations/${input.orgId}/members?max=1000&briefRepresentation=true`);
  if (!members.some((m) => m.id === input.userId)) throw new Error('not a member of the organization');
  const group = await ensureRoleGroup(admin, input.realm, input.orgId, input.role);
  // Keycloak answers 409 to adding a member twice; granting a role held already changes nothing.
  if ((await groupMembers(admin, input.realm, input.orgId, group)).ids.includes(input.userId)) return;
  await admin.call('PUT', `/${input.realm}/organizations/${input.orgId}/groups/${group}/members/${input.userId}`);
}

/** Takes a product role away from a member in the organization; nothing happens when they did not hold it there. */
export async function revokeMemberRole(admin: Admin, input: { realm: string; orgId: string; userId: string; role: string }): Promise<void> {
  const group = (await roleGroups(admin, input.realm, input.orgId)).get(roleGroupName(input.role));
  if (!group) return;
  const holders = await groupMembers(admin, input.realm, input.orgId, group);
  if (holders.ids.includes(input.userId)) await admin.call('DELETE', `/${input.realm}/organizations/${input.orgId}/groups/${group}/members/${input.userId}`);
}

/** Grants a product role to a person in an organization (by e-mail, user name or `sub`). */
export async function grantOrgRole(admin: Admin, input: { realm: string; organization: string; who: string; role: string }): Promise<void> {
  const org = await organizationByAlias(admin, input.realm, input.organization);
  const person = await findPerson(admin, input.realm, input.who);
  await grantMemberRole(admin, { realm: input.realm, orgId: org.id, userId: person.id, role: input.role });
}

/** Takes a product role away from a person in an organization. */
export async function revokeOrgRole(admin: Admin, input: { realm: string; organization: string; who: string; role: string }): Promise<void> {
  const org = await organizationByAlias(admin, input.realm, input.organization);
  const person = await findPerson(admin, input.realm, input.who);
  await revokeMemberRole(admin, { realm: input.realm, orgId: org.id, userId: person.id, role: input.role });
}

/** Whether an enabled member of the organization holds the role there now (one group read, not every role). */
export async function holdsMemberRole(admin: Admin, input: { realm: string; orgId: string; userId: string; role: string }): Promise<boolean> {
  const group = (await roleGroups(admin, input.realm, input.orgId)).get(roleGroupName(input.role));
  return Boolean(group && (await groupMembers(admin, input.realm, input.orgId, group)).enabled.has(input.userId));
}

/** Members of one group, read in pages; `complete` is false past GROUP_MEMBERS_MAX. */
async function groupMembers(admin: Admin, realm: string, orgId: string, groupId: string): Promise<{ ids: string[]; enabled: Set<string>; complete: boolean }> {
  const ids: string[] = [];
  const enabled = new Set<string>();
  for (let first = 0; first < GROUP_MEMBERS_MAX; first += 500) {
    const page = await admin.call<Named[]>('GET', `/${realm}/organizations/${orgId}/groups/${groupId}/members?first=${first}&max=500&briefRepresentation=true`);
    ids.push(...page.map((m) => m.id));
    for (const m of page) if (m.enabled) enabled.add(m.id);
    if (page.length < 500) return { ids, enabled, complete: true };
  }
  return { ids, enabled, complete: false };
}

/** Who holds each product role in the organization through its groups: role → user ids. */
export async function orgRoleHolders(admin: Admin, realm: string, orgId: string): Promise<{ roles: Map<string, string[]>; complete: boolean }> {
  const roles = new Map<string, string[]>();
  let complete = true;
  for (const [name, id] of await roleGroups(admin, realm, orgId)) {
    const members = await groupMembers(admin, realm, orgId, id);
    roles.set(name, members.ids);
    complete &&= members.complete;
  }
  return { roles, complete };
}
