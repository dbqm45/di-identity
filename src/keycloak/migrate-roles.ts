import type { Admin } from './admin.ts';
import { grantMemberRole } from './org-roles.ts';

/**
 * Step 5 of docs/plan-role-per-organizacja.md: moves product roles granted realm-wide (before roles per organization)
 * into the role groups of every organization the person or agent belongs to, so nobody loses access (owner's
 * decision 2, 2026-12-01), then takes the realm-wide grant away. A dry run (the default) only reports; `apply` does it.
 * Run again, it finds nothing to move. People in more than one organization are listed for the admin to review: they
 * now hold the role in each.
 */
interface User {
  id: string;
  username?: string;
}
interface Org {
  id: string;
  alias: string;
}

export interface Move {
  userId: string;
  username: string;
  agent: boolean;
  /** `<client>:<role>` */
  role: string;
  organizations: string[];
}

export interface MigrationReport {
  moves: Move[];
  /** Holders of a realm-wide role who are in no organization: the role is left as it is, for a person to decide. */
  orphans: Move[];
  /** Usernames of people (not agents) whose roles now hold in several organizations: for the admin to review. */
  review: string[];
}

/** Pure: what to move, from each holder's realm-wide product roles and organizations. */
export function planMigration(holders: { userId: string; username: string; roles: string[]; organizations: string[] }[]): MigrationReport {
  const moves: Move[] = [];
  const orphans: Move[] = [];
  const review = new Set<string>();
  for (const h of holders) {
    const agent = h.username.startsWith('service-account-agent-');
    for (const role of h.roles) {
      const move = { userId: h.userId, username: h.username, agent, role, organizations: [...h.organizations].sort() };
      (h.organizations.length ? moves : orphans).push(move);
      if (!agent && h.organizations.length > 1) review.add(h.username);
    }
  }
  return { moves, orphans, review: [...review].sort() };
}

/**
 * Reads every holder of a product role granted directly in the realm, plans the moves and, with `apply`, makes them.
 * @param products client id → its roles (keycloak/suite.json, without di-identity)
 */
export async function migrateRoles(admin: Admin, input: { realm: string; products: Record<string, string[]>; apply: boolean }): Promise<MigrationReport> {
  const R = `/${input.realm}`;
  const clients = new Map<string, string>();
  const direct = new Map<string, { username: string; roles: string[] }>();
  for (const [clientId, roles] of Object.entries(input.products)) {
    const client = (await admin.call<User[]>('GET', `${R}/clients?clientId=${encodeURIComponent(clientId)}`))[0];
    if (!client) continue;
    clients.set(clientId, client.id);
    for (const role of roles) {
      for (let first = 0; ; first += 500) {
        const page = await admin.call<User[]>('GET', `${R}/clients/${client.id}/roles/${encodeURIComponent(role)}/users?briefRepresentation=true&first=${first}&max=500`);
        for (const u of page) {
          // Only direct grants: holders through a group come back from this listing too, so check the user's own mappings.
          const own = await admin.call<{ name: string }[]>('GET', `${R}/users/${u.id}/role-mappings/clients/${client.id}`);
          if (!own.some((r) => r.name === role)) continue;
          const entry = direct.get(u.id) ?? { username: u.username ?? u.id, roles: [] };
          if (!entry.roles.includes(`${clientId}:${role}`)) entry.roles.push(`${clientId}:${role}`);
          direct.set(u.id, entry);
        }
        if (page.length < 500) break;
      }
    }
  }
  const holders = [];
  for (const [userId, d] of direct) {
    const orgs = await admin.call<Org[]>('GET', `${R}/organizations/members/${userId}/organizations?briefRepresentation=true`);
    holders.push({ userId, username: d.username, roles: d.roles.sort(), organizations: orgs.map((o) => o.alias) });
  }
  const report = planMigration(holders);
  if (!input.apply) return report;

  const orgIds = new Map((await admin.call<Org[]>('GET', `${R}/organizations?briefRepresentation=true&max=1000`)).map((o) => [o.alias, o.id]));
  for (const m of report.moves) {
    for (const alias of m.organizations) await grantMemberRole(admin, { realm: input.realm, orgId: orgIds.get(alias)!, userId: m.userId, role: m.role });
    const [clientId, role] = m.role.split(':') as [string, string];
    const clientUuid = clients.get(clientId)!;
    if (m.agent) {
      // An agent's token names the application as an audience only through a mapper of its own client (step 4).
      const agentClientId = m.username.replace(/^service-account-/, '');
      const agentClient = (await admin.call<User[]>('GET', `${R}/clients?clientId=${encodeURIComponent(agentClientId)}`))[0];
      if (agentClient) {
        const mappers = await admin.call<{ name: string }[]>('GET', `${R}/clients/${agentClient.id}/protocol-mappers/models`);
        if (!mappers.some((x) => x.name === `audience ${clientId}`)) {
          await admin.call('POST', `${R}/clients/${agentClient.id}/protocol-mappers/models`, {
            name: `audience ${clientId}`, protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
            config: { 'included.client.audience': clientId, 'access.token.claim': 'true', 'introspection.token.claim': 'true' },
          });
        }
      }
    }
    const rep = await admin.call<Record<string, unknown>>('GET', `${R}/clients/${clientUuid}/roles/${encodeURIComponent(role)}`);
    await admin.call('DELETE', `${R}/users/${m.userId}/role-mappings/clients/${clientUuid}`, [rep]);
  }
  return report;
}
