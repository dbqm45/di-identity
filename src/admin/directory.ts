import { AdminError, type Admin } from '../keycloak/admin.ts';
import { listAgents, organizationByAlias, setAgentEnabled } from '../keycloak/agents.ts';
import { addMember, addableByEmail, findPerson } from '../keycloak/people.ts';
import { grantMemberRole, holdsMemberRole, orgRoleHolders, revokeMemberRole } from '../keycloak/org-roles.ts';
import { DomainTakenError, addOrgDomain, domainHolder, removeOrgDomain } from '../keycloak/org-domains.ts';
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
   * Product roles granted realm-wide before roles per organization: they give nothing in any organization any more
   * (step 6 of docs/plan-role-per-organizacja.md); `identity roles migrate apply` moves them into the groups.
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

/** The one refusal of adding by e-mail: it never tells whether the person has an account or is in another organization. */
export const NOT_ADDABLE = 'This person cannot be added by e-mail.';

/** The one refusal of a domain another organization has: it never says which (step 6, D4). */
export const DOMAIN_TAKEN = 'This domain cannot be added: it is used in the suite already.';

export interface Directory {
  /** People of the organization (never agents), with their product roles. */
  people(organization: string): Promise<Person[]>;
  /** Whether the person is an admin of the organization (di-admin:admin there) now, with an enabled account. */
  administers(organization: string, id: string): Promise<boolean>;
  /** Adds a person who has signed in to the suite once and is in no other organization; DirectoryError (NOT_ADDABLE) otherwise. */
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
   * `complete` is false when a role group has more members than the console reads (GROUP_MEMBERS_MAX).
   */
  roleHolders(organization: string): Promise<{ roles: Record<string, RoleHolders>; complete: boolean }>;
  setAgent(clientId: string, enabled: boolean): Promise<void>;
  /** The organization's domains (set when it was created, or confirmed by their TXT record in the console). */
  domains(organization: string): Promise<string[]>;
  /** Whether another organization of the suite has the domain. */
  domainTaken(organization: string, domain: string): Promise<boolean>;
  /** Adds a domain confirmed by its TXT record; DirectoryError (DOMAIN_TAKEN) when another organization has it. */
  addDomain(organization: string, domain: string): Promise<void>;
  /** Removes a domain; false when the organization did not have it. */
  removeDomain(organization: string, domain: string): Promise<boolean>;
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
    async administers(organization, id) {
      const org = await organizationByAlias(admin, realm, organization);
      return holdsMemberRole(admin, { realm, orgId: org.id, userId: id, role: 'di-admin:admin' });
    },
    async add(organization, email) {
      const found = await addableByEmail(admin, { realm, organization, email });
      if (!found) throw new DirectoryError(NOT_ADDABLE);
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
      // Only holders through the organization's role groups (roles per organization, step 6 of
      // docs/plan-role-per-organizacja.md): a realm-wide grant gives nothing in any organization.
      const org = await organizationByAlias(admin, realm, organization);
      const members = await admin.call<Member[]>('GET', `${R}/organizations/${org.id}/members?max=1000&briefRepresentation=true`);
      const people = new Set<string>();
      const agents = new Set<string>();
      for (const m of members) {
        if (m.username?.startsWith('service-account-agent-')) agents.add(m.id);
        else if (!m.username?.startsWith('service-account-')) people.add(m.id);
      }
      const grouped = await orgRoleHolders(admin, realm, org.id);
      const roles: Record<string, RoleHolders> = {};
      for (const [clientId, names] of Object.entries(products)) {
        for (const role of names) {
          const ids = grouped.roles.get(`${clientId}:${role}`) ?? [];
          roles[`${clientId}:${role}`] = { people: ids.filter((id) => people.has(id)), agents: ids.filter((id) => agents.has(id)) };
        }
      }
      return { roles, complete: grouped.complete };
    },
    async setAgent(clientId, enabled) {
      await setAgentEnabled(admin, realm, clientId, enabled);
    },
    async domains(organization) {
      const org = await organizationByAlias(admin, realm, organization);
      const full = await admin.call<{ domains?: { name: string }[] }>('GET', `${R}/organizations/${org.id}`);
      return (full.domains ?? []).map((d) => d.name);
    },
    async domainTaken(organization, domain) {
      const holder = await domainHolder(admin, realm, domain);
      return holder !== null && holder !== organization;
    },
    async addDomain(organization, domain) {
      try {
        await addOrgDomain(admin, { realm, organization, domain });
      } catch (err) {
        if (err instanceof DomainTakenError) throw new DirectoryError(DOMAIN_TAKEN);
        throw err;
      }
    },
    async removeDomain(organization, domain) {
      return removeOrgDomain(admin, { realm, organization, domain });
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
