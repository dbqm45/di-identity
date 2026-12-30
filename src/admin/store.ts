import type pg from 'pg';
import type { Check, Listing, ModelConnection } from './model-connection.ts';
import { CONTRACT_VERSION, type AgentPermissions, type AgentRow, type Person } from './agent-permissions.ts';

/**
 * Sessions and the change log of the admin console (docs/plan-admin-console.md). A session is found by the SHA-256 of
 * its cookie value; the value itself is never stored.
 */
export interface AdminSession {
  sub: string;
  name: string;
  /** The organizations this person administers (di-admin:admin): every console page and change checks this list. */
  organizations: string[];
  /** Every organization the person is a member of, for the suite's start page (docs/plan-admin-console-wyglad.md, decision 6). */
  memberOf: string[];
  /** Hidden in every form; a change without it is refused. */
  csrf: string;
  expiresAt: Date;
}

export interface AdminEvent {
  organization: string;
  actorSub: string;
  actorName: string;
  kind: string;
  subject: string;
  at?: Date;
}

/** An invitation by link (docs/plan-admin-console-ac1b.md); found by the SHA-256 of its token. */
export interface Invitation {
  id: string;
  organization: string;
  /** Product roles as `<client>:<role>`. */
  roles: string[];
  createdBySub: string;
  createdByName: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  usedBySub: string | null;
  revokedAt: Date | null;
}

export type NewInvitation = Pick<Invitation, 'id' | 'organization' | 'roles' | 'createdBySub' | 'createdByName' | 'expiresAt'>;

/** A domain waiting for its TXT record (step 6 of docs/plan-administrator-firmy.md, D4). */
export interface PendingDomain {
  organization: string;
  domain: string;
  /** Published in DNS as `di-suite-domain=<token>`; no secret. */
  token: string;
  createdBySub: string;
  createdByName: string;
  createdAt: Date;
}

export interface AdminStore {
  saveSession(idHash: string, session: AdminSession): Promise<void>;
  session(idHash: string): Promise<AdminSession | null>;
  endSession(idHash: string): Promise<void>;
  record(event: AdminEvent): Promise<void>;
  /** The organization's latest events, newest first. */
  latest(organization: string, limit: number): Promise<AdminEvent[]>;
  createInvitation(tokenHash: string, invitation: NewInvitation): Promise<void>;
  /** The organization's invitations, newest first. */
  invitations(organization: string): Promise<Invitation[]>;
  invitationByHash(tokenHash: string): Promise<Invitation | null>;
  /** Marks it used by `sub`, only if still open at `at`; false when it was not (used, revoked or expired meanwhile). */
  useInvitation(id: string, sub: string, at: Date): Promise<boolean>;
  /** Revokes an open invitation of the organization; false when there was none. */
  revokeInvitation(organization: string, id: string, at: Date): Promise<boolean>;
  /** The applications (client ids) the organization has turned off; none means every application is on. */
  appsOff(organization: string): Promise<string[]>;
  /** Turns an application off (`off`) or on again in the organization; `by` is the admin's subject. */
  setAppOff(organization: string, clientId: string, off: boolean, by: string): Promise<void>;
  /** The organization's connection to its model (AN14), or null. */
  modelConnection(organization: string): Promise<ModelConnection | null>;
  /**
   * Saves the whole connection, only if it is still the one with `base` as its `updated_at` (null: none yet); false when
   * someone changed or removed it meanwhile.
   */
  saveModelConnection(connection: ModelConnection, base: string | null): Promise<boolean>;
  /** Keeps the latest listing (and the protocol it found), without changing `updated_at`; false without a connection. */
  setModelListing(organization: string, listing: Listing): Promise<boolean>;
  /** Keeps the latest check of one model, replacing the earlier one of that model; false without a connection. */
  setModelCheck(organization: string, check: Check): Promise<boolean>;
  /** Removes the connection; false when there was none. */
  removeModelConnection(organization: string): Promise<boolean>;
  /** The organization's agent permissions matrix (AN16), or null when it has none. */
  agentPermissions(organization: string): Promise<AgentPermissions | null>;
  /**
   * Saves the whole matrix, only if it is still the one with `base` as its `updated_at` (null: none yet); false when
   * someone changed or removed it meanwhile.
   */
  saveAgentPermissions(matrix: AgentPermissions, base: string | null): Promise<boolean>;
  /** Removes the matrix, only if it is still the one with `base` as its `updated_at`; false otherwise. */
  removeAgentPermissions(organization: string, base: string): Promise<boolean>;
  /** The organization's domains waiting for their TXT record, oldest first. */
  pendingDomains(organization: string): Promise<PendingDomain[]>;
  /** Adds one; an existing one keeps its token. Returns the stored one. */
  addPendingDomain(d: Omit<PendingDomain, 'createdAt'>): Promise<PendingDomain>;
  removePendingDomain(organization: string, domain: string): Promise<boolean>;
}

/** The checks kept: at most one per model, only of the models still chosen (contract 0.40.0). */
export const keptChecks = (connection: Pick<ModelConnection, 'default_model' | 'fast_model'>, checks: Check[]): Check[] => {
  const chosen = [connection.default_model, connection.fast_model].filter((m): m is string => m !== null);
  return chosen.flatMap((m) => checks.filter((c) => c.model === m).slice(-1));
};

interface InvitationRow {
  id: string; organization: string; roles: string[]; created_by_sub: string; created_by_name: string; created_at: Date; expires_at: Date;
  used_at: Date | null; used_by_sub: string | null; revoked_at: Date | null;
}
const INVITATION_COLUMNS = 'SELECT id, organization, roles, created_by_sub, created_by_name, created_at, expires_at, used_at, used_by_sub, revoked_at FROM admin_invitations';
const fromRow = (r: InvitationRow): Invitation => ({
  id: r.id, organization: r.organization, roles: r.roles, createdBySub: r.created_by_sub, createdByName: r.created_by_name, createdAt: r.created_at,
  expiresAt: r.expires_at, usedAt: r.used_at, usedBySub: r.used_by_sub, revokedAt: r.revoked_at,
});

interface ModelRow {
  organization: string; base_url: string; auth: ModelConnection['auth']; protocol: ModelConnection['protocol']; default_model: string | null; fast_model: string | null;
  listing: Listing | null; checks: Check[]; updated_at: string; updated_by: ModelConnection['updated_by'];
}
const modelFromRow = (r: ModelRow): ModelConnection => ({
  organization: r.organization, base_url: r.base_url, auth: r.auth, protocol: r.protocol, default_model: r.default_model, fast_model: r.fast_model,
  ...(r.listing ? { listing: r.listing } : {}), ...(r.checks.length ? { checks: r.checks } : {}), updated_at: r.updated_at, updated_by: r.updated_by,
});

interface PermissionsRow { organization: string; agents: AgentRow[]; updated_at: string; updated_by: Person }
const permissionsFromRow = (r: PermissionsRow): AgentPermissions => ({
  contract_version: CONTRACT_VERSION, organization: r.organization, updated_at: r.updated_at, updated_by: r.updated_by, agents: r.agents,
});

interface PendingRow { organization: string; domain: string; token: string; created_by_sub: string; created_by_name: string; created_at: Date }
const PENDING_COLUMNS = 'SELECT organization, domain, token, created_by_sub, created_by_name, created_at FROM admin_pending_domains';
const fromPendingRow = (r: PendingRow): PendingDomain => ({
  organization: r.organization, domain: r.domain, token: r.token, createdBySub: r.created_by_sub, createdByName: r.created_by_name, createdAt: r.created_at,
});

export function postgresAdminStore(pool: pg.Pool): AdminStore {
  return {
    async agentPermissions(organization) {
      const { rows } = await pool.query<PermissionsRow>('SELECT organization, agents, updated_at, updated_by FROM agent_permissions WHERE organization = $1', [organization]);
      return rows[0] ? permissionsFromRow(rows[0]) : null;
    },
    async saveAgentPermissions(m, base) {
      const values = [m.organization, JSON.stringify(m.agents), m.updated_at, JSON.stringify(m.updated_by)];
      const { rowCount } = base === null
        ? await pool.query('INSERT INTO agent_permissions (organization, agents, updated_at, updated_by) VALUES ($1, $2, $3, $4) ON CONFLICT (organization) DO NOTHING', values)
        : await pool.query('UPDATE agent_permissions SET agents = $2, updated_at = $3, updated_by = $4 WHERE organization = $1 AND updated_at = $5', [...values, base]);
      return rowCount === 1;
    },
    async removeAgentPermissions(organization, base) {
      const { rowCount } = await pool.query('DELETE FROM agent_permissions WHERE organization = $1 AND updated_at = $2', [organization, base]);
      return rowCount === 1;
    },
    async modelConnection(organization) {
      const { rows } = await pool.query<ModelRow>(
        'SELECT organization, base_url, auth, protocol, default_model, fast_model, listing, checks, updated_at, updated_by FROM model_connections WHERE organization = $1',
        [organization],
      );
      return rows[0] ? modelFromRow(rows[0]) : null;
    },
    async saveModelConnection(c, base) {
      const values = [c.organization, c.base_url, c.auth, c.protocol, c.default_model, c.fast_model, c.listing ? JSON.stringify(c.listing) : null,
        JSON.stringify(keptChecks(c, c.checks ?? [])), c.updated_at, JSON.stringify(c.updated_by)];
      const { rowCount } = base === null
        ? await pool.query(
          `INSERT INTO model_connections (organization, base_url, auth, protocol, default_model, fast_model, listing, checks, updated_at, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (organization) DO NOTHING`, values)
        : await pool.query(
          `UPDATE model_connections SET base_url = $2, auth = $3, protocol = $4, default_model = $5, fast_model = $6, listing = $7, checks = $8, updated_at = $9,
           updated_by = $10 WHERE organization = $1 AND updated_at = $11`, [...values, base]);
      return rowCount === 1;
    },
    async setModelListing(organization, listing) {
      const { rowCount } = await pool.query(
        `UPDATE model_connections SET listing = $2, protocol = CASE WHEN $3::text IS NULL THEN protocol ELSE $3 END WHERE organization = $1`,
        [organization, JSON.stringify(listing), listing.outcome === 'listed' ? listing.protocol : null],
      );
      return rowCount === 1;
    },
    async setModelCheck(organization, check) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<ModelRow>('SELECT default_model, fast_model, checks FROM model_connections WHERE organization = $1 FOR UPDATE', [organization]);
        const r = rows[0];
        if (!r) {
          await client.query('ROLLBACK');
          return false;
        }
        await client.query('UPDATE model_connections SET checks = $2 WHERE organization = $1', [organization, JSON.stringify(keptChecks(r, [...r.checks.filter((x) => x.model !== check.model), check]))]);
        await client.query('COMMIT');
        return true;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async removeModelConnection(organization) {
      const { rowCount } = await pool.query('DELETE FROM model_connections WHERE organization = $1', [organization]);
      return rowCount === 1;
    },
    async pendingDomains(organization) {
      const { rows } = await pool.query<PendingRow>(`${PENDING_COLUMNS} WHERE organization = $1 ORDER BY created_at, domain`, [organization]);
      return rows.map(fromPendingRow);
    },
    async addPendingDomain(d) {
      await pool.query(
        'INSERT INTO admin_pending_domains (organization, domain, token, created_by_sub, created_by_name) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (organization, domain) DO NOTHING',
        [d.organization, d.domain, d.token, d.createdBySub, d.createdByName],
      );
      const { rows } = await pool.query<PendingRow>(`${PENDING_COLUMNS} WHERE organization = $1 AND domain = $2`, [d.organization, d.domain]);
      return fromPendingRow(rows[0]!);
    },
    async removePendingDomain(organization, domain) {
      const { rowCount } = await pool.query('DELETE FROM admin_pending_domains WHERE organization = $1 AND domain = $2', [organization, domain]);
      return rowCount === 1;
    },
    async saveSession(idHash, s) {
      await pool.query('DELETE FROM admin_sessions WHERE expires_at < now()');
      await pool.query(
        'INSERT INTO admin_sessions (id_hash, sub, name, organizations, member_of, csrf, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [idHash, s.sub, s.name, s.organizations, s.memberOf, s.csrf, s.expiresAt],
      );
    },
    async session(idHash) {
      const { rows } = await pool.query<{ sub: string; name: string; organizations: string[]; member_of: string[]; csrf: string; expires_at: Date }>(
        'SELECT sub, name, organizations, member_of, csrf, expires_at FROM admin_sessions WHERE id_hash = $1 AND expires_at > now()',
        [idHash],
      );
      const r = rows[0];
      return r ? { sub: r.sub, name: r.name, organizations: r.organizations, memberOf: r.member_of, csrf: r.csrf, expiresAt: r.expires_at } : null;
    },
    async endSession(idHash) {
      await pool.query('DELETE FROM admin_sessions WHERE id_hash = $1', [idHash]);
    },
    async record(e) {
      await pool.query(
        'INSERT INTO admin_events (organization, actor_sub, actor_name, kind, subject) VALUES ($1, $2, $3, $4, $5)',
        [e.organization, e.actorSub, e.actorName, e.kind, e.subject.slice(0, 300)],
      );
    },
    async createInvitation(tokenHash, i) {
      await pool.query(
        'INSERT INTO admin_invitations (id, token_hash, organization, roles, created_by_sub, created_by_name, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [i.id, tokenHash, i.organization, i.roles, i.createdBySub, i.createdByName, i.expiresAt],
      );
    },
    async invitations(organization) {
      const { rows } = await pool.query<InvitationRow>(`${INVITATION_COLUMNS} WHERE organization = $1 ORDER BY created_at DESC LIMIT 200`, [organization]);
      return rows.map(fromRow);
    },
    async invitationByHash(tokenHash) {
      const { rows } = await pool.query<InvitationRow>(`${INVITATION_COLUMNS} WHERE token_hash = $1`, [tokenHash]);
      return rows[0] ? fromRow(rows[0]) : null;
    },
    async useInvitation(id, sub, at) {
      const { rowCount } = await pool.query(
        'UPDATE admin_invitations SET used_at = $3, used_by_sub = $2 WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $3',
        [id, sub, at],
      );
      return rowCount === 1;
    },
    async revokeInvitation(organization, id, at) {
      const { rowCount } = await pool.query(
        'UPDATE admin_invitations SET revoked_at = $3 WHERE organization = $1 AND id = $2 AND used_at IS NULL AND revoked_at IS NULL',
        [organization, id, at],
      );
      return rowCount === 1;
    },
    async appsOff(organization) {
      const { rows } = await pool.query<{ client_id: string }>('SELECT client_id FROM admin_applications_off WHERE organization = $1 ORDER BY client_id', [organization]);
      return rows.map((r) => r.client_id);
    },
    async setAppOff(organization, clientId, off, by) {
      if (off) {
        await pool.query('INSERT INTO admin_applications_off (organization, client_id, turned_off_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [organization, clientId, by]);
      } else {
        await pool.query('DELETE FROM admin_applications_off WHERE organization = $1 AND client_id = $2', [organization, clientId]);
      }
    },
    async latest(organization, limit) {
      const { rows } = await pool.query<{ organization: string; actor_sub: string; actor_name: string; kind: string; subject: string; at: Date }>(
        'SELECT organization, actor_sub, actor_name, kind, subject, at FROM admin_events WHERE organization = $1 ORDER BY at DESC, id DESC LIMIT $2',
        [organization, limit],
      );
      return rows.map((r) => ({ organization: r.organization, actorSub: r.actor_sub, actorName: r.actor_name, kind: r.kind, subject: r.subject, at: r.at }));
    },
  };
}

/** For tests and for running without a database. */
export function memoryAdminStore(now: () => number = Date.now): AdminStore & {
  sessions: Map<string, AdminSession>; events: AdminEvent[]; invitationsByHash: Map<string, Invitation>; off: Set<string>; models: Map<string, ModelConnection>;
  pending: Map<string, PendingDomain>; permissions: Map<string, AgentPermissions>;
} {
  const off = new Set<string>();
  const sessions = new Map<string, AdminSession>();
  const events: AdminEvent[] = [];
  const invitations = new Map<string, Invitation>();
  const open = (i: Invitation, at: Date) => !i.usedAt && !i.revokedAt && i.expiresAt > at;
  const models = new Map<string, ModelConnection>();
  const pending = new Map<string, PendingDomain>();
  const permissions = new Map<string, AgentPermissions>();
  return {
    models,
    pending,
    permissions,
    async agentPermissions(organization) {
      const m = permissions.get(organization);
      return m ? structuredClone(m) : null;
    },
    async saveAgentPermissions(m, base) {
      if ((permissions.get(m.organization)?.updated_at ?? null) !== base) return false;
      permissions.set(m.organization, structuredClone(m));
      return true;
    },
    async removeAgentPermissions(organization, base) {
      if (permissions.get(organization)?.updated_at !== base) return false;
      return permissions.delete(organization);
    },
    async modelConnection(organization) {
      const c = models.get(organization);
      return c ? structuredClone(c) : null;
    },
    async saveModelConnection(c, base) {
      if ((models.get(c.organization)?.updated_at ?? null) !== base) return false;
      const checks = keptChecks(c, c.checks ?? []);
      const { checks: _all, ...rest } = structuredClone(c);
      models.set(c.organization, { ...rest, ...(checks.length ? { checks } : {}) });
      return true;
    },
    async setModelListing(organization, listing) {
      const c = models.get(organization);
      if (!c) return false;
      c.listing = structuredClone(listing);
      if (listing.outcome === 'listed') c.protocol = listing.protocol;
      return true;
    },
    async setModelCheck(organization, check) {
      const c = models.get(organization);
      if (!c) return false;
      const checks = keptChecks(c, [...(c.checks ?? []).filter((x) => x.model !== check.model), structuredClone(check)]);
      if (checks.length) c.checks = checks;
      else delete c.checks;
      return true;
    },
    async removeModelConnection(organization) {
      return models.delete(organization);
    },
    async pendingDomains(organization) {
      return [...pending.values()].filter((d) => d.organization === organization).map((d) => ({ ...d }));
    },
    async addPendingDomain(d) {
      const key = `${d.organization}\n${d.domain}`;
      if (!pending.has(key)) pending.set(key, { ...d, createdAt: new Date(now()) });
      return { ...pending.get(key)! };
    },
    async removePendingDomain(organization, domain) {
      return pending.delete(`${organization}\n${domain}`);
    },
    sessions,
    events,
    invitationsByHash: invitations,
    off,
    async appsOff(organization) {
      return [...off].filter((k) => k.startsWith(`${organization}\n`)).map((k) => k.slice(organization.length + 1)).sort();
    },
    async setAppOff(organization, clientId, turnOff) {
      if (turnOff) off.add(`${organization}\n${clientId}`);
      else off.delete(`${organization}\n${clientId}`);
    },
    async createInvitation(tokenHash, i) {
      invitations.set(tokenHash, { ...i, createdAt: new Date(now()), usedAt: null, usedBySub: null, revokedAt: null });
    },
    async invitations(organization) {
      return [...invitations.values()].filter((i) => i.organization === organization).reverse().map((i) => ({ ...i }));
    },
    async invitationByHash(tokenHash) {
      const i = invitations.get(tokenHash);
      return i ? { ...i } : null;
    },
    async useInvitation(id, sub, at) {
      const i = [...invitations.values()].find((x) => x.id === id);
      if (!i || !open(i, at)) return false;
      i.usedAt = at;
      i.usedBySub = sub;
      return true;
    },
    async revokeInvitation(organization, id, at) {
      const i = [...invitations.values()].find((x) => x.id === id && x.organization === organization);
      if (!i || i.usedAt || i.revokedAt) return false;
      i.revokedAt = at;
      return true;
    },
    async saveSession(idHash, s) { sessions.set(idHash, s); },
    async session(idHash) {
      const s = sessions.get(idHash);
      return s && s.expiresAt.getTime() > now() ? s : null;
    },
    async endSession(idHash) { sessions.delete(idHash); },
    async record(e) { events.push({ ...e, at: new Date(now()) }); },
    async latest(organization, limit) { return events.filter((e) => e.organization === organization).reverse().slice(0, limit); },
  };
}
