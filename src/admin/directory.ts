import { AdminError, type Admin } from '../keycloak/admin.ts';
import { listAgents, organizationByAlias, setAgentEnabled } from '../keycloak/agents.ts';
import { addMember, findPerson } from '../keycloak/people.ts';
import { grantMemberRole, orgRoleHolders, revokeMemberRole } from '../keycloak/org-roles.ts';
import { getOrgProvider, removeOrgProvider, setOrgProvider, setOrgSamlProvider, type OrgProvider } from '../keycloak/org-provider.ts';

export type { OrgProvider };

/**
 * What the admin console (docs/plan-admin-console.md) reads and changes in Keycloak, with the di-identity service
 * account. Kept behind an interface so the console's rules (organization scope, last admin, the log) are tested
 * without a Keycloak; the calls themselves are tested on a real one (test/keycloak.test.ts).
 */
export interface Person {
  /** The suite `sub`. */
  id: string;
  name: string;
  email: string;
  /** Product roles in this organization (through its role groups) as `<client>:<role>`. */
  roles: string[];
  /**
   * Product roles granted before roles per organization, valid in every organization of the person
   * (docs/plan-role-per-organizacja.md); `identity roles migrate` (step 5) moves them into the organizations' groups.
   */
  legacyRoles: string[];
}

export interface AgentView {
  clientId: string;
  owner: string;
  reviewBy: string;
  enabled: boolean;
}

/** Members of the organization holding one product role directly: ids of people and of agents. */
export interface RoleHolders {
  people: string[];
  agents: string[];
}

/** A refusal with a message for the admin (409 in the console). */
export class DirectoryError extends Error {}

export interface Directory {
  /** People of the organization (never agents), with their product roles. */
  people(organization: string): Promise<Person[]>;
  /** Adds a person who has signed in to the suite at least once; DirectoryError otherwise. */
  add(organization: string, email: string): Promise<Person>;
  /** Adds the person with this `sub` (from an invitation); `added` false when they already were a member. */
  join(organization: string, id: string): Promise<{ person: Person; added: boolean }>;
  remove(organization: string, id: string): Promise<void>;
  /** Gives a member a product role in this organization only. */
  grant(organization: string, id: string, role: string): Promise<void>;
  /** Takes a product role away in this organization only (a legacy realm-wide role stays until it is migrated). */
  revoke(organization: string, id: string, role: string): Promise<void>;
  agents(organization: string): Promise<AgentView[]>;
  /**
   * Who of the organization holds each product role (`<client>:<role>`), read per role rather than per person.
   * `complete` is false when a role has more holders in the whole realm than the console reads (ROLE_HOLDERS_MAX).
   */
  roleHolders(organization: string): Promise<{ roles: Record<string, RoleHolders>; complete: boolean }>;
  setAgent(clientId: string, enabled: boolean): Promise<void>;
  /** The organization's domains (set when it was created). */
  domains(organization: string): Promise<string[]>;
  /** The organization's own OIDC provider (AC1b.2), without its secret. */
  provider(organization: string): Promise<OrgProvider | null>;
  /** Creates or updates it; a missing `clientSecret` keeps the stored one. DirectoryError with a reason otherwise. */
  setProvider(organization: string, input: { issuer: string; clientId: string; clientSecret?: string; domain: string }): Promise<OrgProvider>;
  /** The organization's own SAML 2.0 provider from its metadata address (docs/plan-saml.md); replaces an OIDC one. */
  setSamlProvider(organization: string, input: { metadataUrl: string; domain: string }): Promise<OrgProvider>;
  removeProvider(organization: string): Promise<boolean>;
}

interface Member {
  id: string;
  username?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
}

/** Holders of one role read per page of the realm's users in that role, at most this many (then `complete` is false). */
export const ROLE_HOLDERS_PAGE = 500;
export const ROLE_HOLDERS_MAX = 5000;

const nameOf = (m: Member) => [m.firstName, m.lastName].filter(Boolean).join(' ') || m.username || m.id;

/** The issuer's OpenID metadata, fetched with the console's address checks (src/admin/discovery.ts). */
export type Discover = (issuer: string) => Promise<Record<string, unknown>>;

/** The SAML metadata (XML) of an address, fetched with the same checks. */
export type FetchSaml = (url: string) => Promise<string>;

const unavailable = async (): Promise<never> => {
  throw new DirectoryError('setting up a provider is not available here');
};

export function keycloakDirectory(admin: Admin, realm: string, products: Record<string, string[]>, discover: Discover = unavailable, fetchSaml: FetchSaml = unavailable): Directory {
  const R = `/${realm}`;
  const rolesOf = async (id: string): Promise<string[]> => {
    const mappings = await admin.call<{ clientMappings?: Record<string, { client?: string; mappings?: { name: string }[] }> }>('GET', `${R}/users/${id}/role-mappings`);
    const out: string[] = [];
    for (const [client, m] of Object.entries(mappings.clientMappings ?? {})) {
      const clientId = m.client ?? client;
      if (!products[clientId]) continue;
      for (const r of m.mappings ?? []) if (products[clientId]!.includes(r.name)) out.push(`${clientId}:${r.name}`);
    }
    return out.sort();
  };
  const isProduct = (role: string) => {
    const [client, name] = role.split(':');
    return Boolean(client && name && products[client]?.includes(name));
  };
  /** Each member's product roles in the organization, from its role groups. */
  const orgRolesOf = async (orgId: string): Promise<Map<string, string[]>> => {
    const byUser = new Map<string, string[]>();
    for (const [role, ids] of (await orgRoleHolders(admin, realm, orgId)).roles) {
      if (!isProduct(role)) continue;
      for (const id of ids) byUser.set(id, [...(byUser.get(id) ?? []), role]);
    }
    return byUser;
  };
  const person = async (m: Member, inOrg: string[] = []): Promise<Person> => ({
    id: m.id, name: nameOf(m), email: m.email ?? '', roles: [...inOrg].sort(), legacyRoles: await rolesOf(m.id),
  });
  return {
    async people(organization) {
      const org = await organizationByAlias(admin, realm, organization);
      const members = await admin.call<Member[]>('GET', `${R}/organizations/${org.id}/members?max=1000&briefRepresentation=false`);
      const people = members.filter((m) => !m.username?.startsWith('service-account-'));
      const inOrg = await orgRolesOf(org.id);
      return (await Promise.all(people.map((m) => person(m, inOrg.get(m.id))))).sort((a, b) => a.name.localeCompare(b.name));
    },
    async add(organization, email) {
      let found;
      try {
        found = await findPerson(admin, realm, email);
      } catch (err) {
        throw new DirectoryError(/is an agent/.test((err as Error).message) ? 'an agent cannot be added as a person' : 'no person with this e-mail has signed in to the suite yet');
      }
      await addMember(admin, { realm, organization, who: found.id });
      const org = await organizationByAlias(admin, realm, organization);
      return person(found as Member, (await orgRolesOf(org.id)).get(found.id));
    },
    async join(organization, id) {
      const found = await findPerson(admin, realm, id);
      const added = await addMember(admin, { realm, organization, who: found.id });
      const org = await organizationByAlias(admin, realm, organization);
      return { person: await person(found as Member, (await orgRolesOf(org.id)).get(found.id)), added };
    },
    async remove(organization, id) {
      const org = await organizationByAlias(admin, realm, organization);
      await admin.call('DELETE', `${R}/organizations/${org.id}/members/${id}`);
    },
    async grant(organization, id, role) {
      const org = await organizationByAlias(admin, realm, organization);
      await grantMemberRole(admin, { realm, orgId: org.id, userId: id, role });
    },
    async revoke(organization, id, role) {
      const org = await organizationByAlias(admin, realm, organization);
      await revokeMemberRole(admin, { realm, orgId: org.id, userId: id, role });
    },
    async agents(organization) {
      return listAgents(admin, realm, organization);
    },
    async roleHolders(organization) {
      const org = await organizationByAlias(admin, realm, organization);
      const members = await admin.call<Member[]>('GET', `${R}/organizations/${org.id}/members?max=1000&briefRepresentation=true`);
      const people = new Set<string>();
      const agents = new Set<string>();
      for (const m of members) {
        if (m.username?.startsWith('service-account-agent-')) agents.add(m.id);
        else if (!m.username?.startsWith('service-account-')) people.add(m.id);
      }
      let complete = true;
      const usersInRole = async (clientUuid: string, role: string): Promise<string[]> => {
        const out: string[] = [];
        for (let first = 0; first < ROLE_HOLDERS_MAX; first += ROLE_HOLDERS_PAGE) {
          const page = await admin.call<Member[]>('GET', `${R}/clients/${clientUuid}/roles/${encodeURIComponent(role)}/users?briefRepresentation=true&first=${first}&max=${ROLE_HOLDERS_PAGE}`);
          out.push(...page.map((u) => u.id));
          if (page.length < ROLE_HOLDERS_PAGE) return out;
        }
        complete = false;
        return out;
      };
      const entries = await Promise.all(
        Object.entries(products).map(async ([clientId, roles]) => {
          const client = (await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=${encodeURIComponent(clientId)}`))[0];
          return Promise.all(
            roles.map(async (role): Promise<[string, RoleHolders]> => {
              const ids = client ? await usersInRole(client.id, role) : [];
              return [`${clientId}:${role}`, { people: ids.filter((id) => people.has(id)), agents: ids.filter((id) => agents.has(id)) }];
            }),
          );
        }),
      );
      // Holders through the organization's role groups count too (roles per organization); a legacy realm-wide
      // holder stays counted until migrated (step 5), since the token still gives that role here in the transition.
      const grouped = await orgRoleHolders(admin, realm, org.id);
      const roles = Object.fromEntries(entries.flat()) as Record<string, RoleHolders>;
      for (const [role, ids] of grouped.roles) {
        const h = roles[role];
        if (!h) continue;
        for (const id of ids) {
          if (people.has(id) && !h.people.includes(id)) h.people.push(id);
          if (agents.has(id) && !h.agents.includes(id)) h.agents.push(id);
        }
      }
      return { roles, complete: complete && grouped.complete };
    },
    async setAgent(clientId, enabled) {
      await setAgentEnabled(admin, realm, clientId, enabled);
    },
    async domains(organization) {
      const org = await organizationByAlias(admin, realm, organization);
      const full = await admin.call<{ domains?: { name: string }[] }>('GET', `${R}/organizations/${org.id}`);
      return (full.domains ?? []).map((d) => d.name);
    },
    async provider(organization) {
      return getOrgProvider(admin, realm, organization);
    },
    async setProvider(organization, input) {
      try {
        return await setOrgProvider(admin, { realm, organization, ...input, discover });
      } catch (err) {
        // Our own reasons (the domain, the secret, the metadata, the address) are for the admin; Keycloak's are not.
        if (err instanceof AdminError || !(err instanceof Error)) throw err;
        throw new DirectoryError(err.message);
      }
    },
    async setSamlProvider(organization, input) {
      try {
        return await setOrgSamlProvider(admin, { realm, organization, ...input, fetchMetadata: fetchSaml });
      } catch (err) {
        if (err instanceof AdminError || !(err instanceof Error)) throw err;
        throw new DirectoryError(err.message);
      }
    },
    async removeProvider(organization) {
      return removeOrgProvider(admin, realm, organization);
    },
  };
}
