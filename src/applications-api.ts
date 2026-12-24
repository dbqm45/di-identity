import type { FastifyInstance } from 'fastify';
import { requireIdentity, requireRole, requireService } from './app.ts';
import type { Verifier } from './auth/oidc.ts';
import type { Application } from './admin/apps.ts';
import { appsOn, unavailableIn } from './admin/packages.ts';
import { AdminError, type Admin } from './keycloak/admin.ts';
import { organizationByAlias } from './keycloak/agents.ts';
import { orgRoleHolders } from './keycloak/org-roles.ts';

/**
 * The suite's applications for one person in one organization, for other suite applications' app switcher (contract
 * 0.38.0, `contract/applications.schema.json`; decision W5 of dbqm45/pdi docs/plan-redesign-suity.md):
 * `GET /api/suite/applications?organization=<alias>&sub=<person>` with a service token holding the role
 * `applications-reader` of di-identity. The same list as the Admin Console's own switcher and start page: the
 * applications turned on in the organization, the console first, each with its address from APP_URL_… (never from the
 * request) and whether the person holds a role there. 404 when the person is not a member; never an e-mail or a role.
 */
export interface SuiteApplication {
  app: string;
  name: string;
  url: string | null;
  access: boolean;
}

/** The Admin Console's tile: every member may open the suite's start page, so it always has access. */
export const CONSOLE = { clientId: 'di-admin', name: 'Admin Console' } as const;

const ORGANIZATION = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAMP = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * The list for one person, in the order of the console's switcher: the console, then the applications of
 * keycloak/suite.json that the organization has on and may use (`unavailableIn`, step 4 of
 * docs/plan-administrator-firmy.md). `roles` are the person's product roles in the organization (`<client>:<role>`);
 * `consoleUrl` the console's own start page (`<ADMIN_PUBLIC_URL>/admin`).
 */
export function applicationsFor(input: {
  applications: Application[]; consoleUrl: string | null; off: Iterable<string>; roles: string[]; organization: string; suiteOrganization?: string;
}): SuiteApplication[] {
  const unavailable = unavailableIn(input.organization, input.applications, input.suiteOrganization, (id) => id).keys();
  const on = appsOn(input.applications.map((a) => a.clientId), input.off, unavailable);
  const others = input.applications
    .filter((a) => a.clientId !== CONSOLE.clientId && on.has(a.clientId))
    .map((a) => ({ app: a.clientId, name: a.name, url: a.url, access: input.roles.some((r) => r.startsWith(`${a.clientId}:`)) }));
  return [{ app: CONSOLE.clientId, name: CONSOLE.name, url: input.consoleUrl, access: true }, ...others];
}

/**
 * A member's product roles in the organization from its role groups (docs/plan-role-per-organizacja.md), or null when
 * the person is not a member of it (or not a person of the realm). Realm-wide legacy roles do not count, as on the
 * console's start page.
 */
export function keycloakMemberRoles(admin: Admin, realm: string, products: Record<string, string[]>) {
  const isProduct = (role: string) => {
    const [client, name] = role.split(':');
    return Boolean(client && name && products[client]?.includes(name));
  };
  return async (organization: string, sub: string): Promise<string[] | null> => {
    let orgs: { alias?: string }[];
    try {
      orgs = await admin.call<{ alias?: string }[]>('GET', `/${realm}/organizations/members/${sub}/organizations?briefRepresentation=true`);
    } catch (err) {
      if (err instanceof AdminError && err.status === 404) return null;
      throw err;
    }
    if (!orgs.some((o) => o.alias === organization)) return null;
    const org = await organizationByAlias(admin, realm, organization);
    const roles: string[] = [];
    for (const [role, ids] of (await orgRoleHolders(admin, realm, org.id)).roles) if (isProduct(role) && ids.includes(sub)) roles.push(role);
    return roles.sort();
  };
}

export function applicationsRoutes(
  app: FastifyInstance,
  input: {
    verifier: Verifier;
    applications: Application[];
    consoleUrl: string | null;
    memberRoles: (organization: string, sub: string) => Promise<string[] | null>;
    appsOff: (organization: string) => Promise<string[]>;
    /** SUITE_ORGANIZATION: the applications marked `singleOrganization` are left out for every other organization. */
    suiteOrganization?: string;
    now?: () => Date;
  },
): void {
  const now = input.now ?? (() => new Date());
  const guard = [requireIdentity(input.verifier), requireService(), requireRole('applications-reader')];
  app.get('/api/suite/applications', { preHandler: guard }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const organization = typeof query.organization === 'string' ? query.organization : '';
    const sub = typeof query.sub === 'string' ? query.sub : '';
    if (!ORGANIZATION.test(organization)) return reply.code(400).send({ error: 'organization must be an organization alias' });
    if (!UUID.test(sub)) return reply.code(400).send({ error: 'sub must be a suite person id' });
    const roles = await input.memberRoles(organization, sub);
    if (!roles) return reply.code(404).send({ error: 'no such person in this organization' });
    const applications = applicationsFor({
      applications: input.applications, consoleUrl: input.consoleUrl, off: await input.appsOff(organization), roles, organization,
      ...(input.suiteOrganization ? { suiteOrganization: input.suiteOrganization } : {}),
    });
    return { organization, generated_at: STAMP(now()), applications };
  });
}
