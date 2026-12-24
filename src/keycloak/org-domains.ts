import { AdminError, type Admin } from './admin.ts';
import { organizationByAlias } from './agents.ts';

/**
 * An organization's domains in Keycloak (step 6 of docs/plan-administrator-firmy.md, D4). Only a domain the console
 * has seen confirmed by its TXT record comes here, marked `verified`; those set by `org create` stay as they are.
 * Keycloak keeps a domain to one organization of the realm: adding one another organization has is refused with
 * DomainTakenError, which never names that organization (Keycloak's own message does, so it is not passed on).
 */
export class DomainTakenError extends Error {
  constructor() {
    super('the domain is another organization\'s');
  }
}

interface Domain { name: string; verified?: boolean }
interface FullOrganization { id: string; alias?: string; domains?: Domain[]; [key: string]: unknown }

const PAGE = 100;

/** The alias of the organization of the realm that has the domain, or null. */
export async function domainHolder(admin: Admin, realm: string, domain: string): Promise<string | null> {
  for (let first = 0; ; first += PAGE) {
    const page = await admin.call<FullOrganization[]>('GET', `/${realm}/organizations?search=${encodeURIComponent(domain)}&briefRepresentation=false&first=${first}&max=${PAGE}`);
    const holder = page.find((o) => (o.domains ?? []).some((d) => d.name === domain));
    if (holder) return holder.alias ?? null;
    if (page.length < PAGE) return null;
  }
}

const full = async (admin: Admin, realm: string, organization: string) => {
  const org = await organizationByAlias(admin, realm, organization);
  return admin.call<FullOrganization>('GET', `/${realm}/organizations/${org.id}`);
};

/** Adds a confirmed domain to the organization; nothing when it has it already. */
export async function addOrgDomain(admin: Admin, input: { realm: string; organization: string; domain: string }): Promise<void> {
  const org = await full(admin, input.realm, input.organization);
  const domains = org.domains ?? [];
  if (domains.some((d) => d.name === input.domain)) return;
  const holder = await domainHolder(admin, input.realm, input.domain);
  if (holder && holder !== input.organization) throw new DomainTakenError();
  try {
    await admin.call('PUT', `/${input.realm}/organizations/${org.id}`, { ...org, domains: [...domains, { name: input.domain, verified: true }] });
  } catch (err) {
    // Taken meanwhile: Keycloak answers 400 (26.x) or 409 and names the other organization.
    if (err instanceof AdminError && (err.status === 400 || err.status === 409) && /already linked/i.test(err.message)) throw new DomainTakenError();
    throw err;
  }
}

/** Removes a domain from the organization; false when it did not have it. The caller checks that nothing uses it. */
export async function removeOrgDomain(admin: Admin, input: { realm: string; organization: string; domain: string }): Promise<boolean> {
  const org = await full(admin, input.realm, input.organization);
  const domains = org.domains ?? [];
  if (!domains.some((d) => d.name === input.domain)) return false;
  await admin.call('PUT', `/${input.realm}/organizations/${org.id}`, { ...org, domains: domains.filter((d) => d.name !== input.domain) });
  return true;
}
