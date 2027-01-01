import type pg from 'pg';

/**
 * The state of deleting organizations (dbqm45/pdi docs/plan-usuwanie-organizacji.md, step 1, decisions 2 and 5): the
 * blocked aliases (migration 009) and the trail, plus this service's own rows of an organization. Only the CLI
 * (`org freeze`, `org delete`, `org unblock`, `org create`) uses it; no HTTP route does.
 */
export type BlockedState = 'frozen' | 'deleted';

export interface Blocked {
  state: BlockedState;
  /** Ids of the people `org freeze` removed; empty once deleted. */
  members: string[];
}

export type RemovalAction = 'freeze' | 'delete' | 'unblock';

export interface RemovalEntry {
  alias: string;
  action: RemovalAction;
  operator: string;
  counts: Record<string, unknown>;
  at: Date;
}

/** This service's rows of an organization, by table (what `org delete` removes). */
export type OwnRows = Record<string, number>;

export interface RemovalStore {
  blocked(alias: string): Promise<Blocked | null>;
  /** Blocks the alias as frozen, adding `members` to those kept; refuses an alias already deleted. */
  freeze(alias: string, members: string[]): Promise<void>;
  /** Frozen → deleted, the member ids forgotten. */
  markDeleted(alias: string): Promise<void>;
  /** Takes a deleted alias's block away; false when it is not deleted (frozen or not blocked). */
  unblock(alias: string): Promise<boolean>;
  record(entry: Omit<RemovalEntry, 'at'>): Promise<void>;
  trail(alias: string): Promise<RemovalEntry[]>;
  /** At freeze: open invitations revoked, the organization taken out of console sessions. Returns the invitations revoked. */
  closeAccess(alias: string): Promise<number>;
  /** This service's rows of the organization, and the console sessions of `people`, counted. */
  countRows(alias: string, people: string[]): Promise<OwnRows>;
  /** The same rows deleted; returns what was deleted. */
  deleteRows(alias: string, people: string[]): Promise<OwnRows>;
}

/** The tables keyed by the organization's alias, and the column that holds it. */
const OWN_TABLES = [
  'admin_events', 'admin_invitations', 'admin_applications_off', 'model_connections', 'admin_pending_domains', 'agent_permissions',
] as const;

export function postgresRemovalStore(pool: pg.Pool): RemovalStore {
  return {
    async blocked(alias) {
      const { rows } = await pool.query<{ state: BlockedState; members: string[] }>('SELECT state, members FROM blocked_organizations WHERE alias = $1', [alias]);
      return rows[0] ? { state: rows[0].state, members: rows[0].members } : null;
    },
    async freeze(alias, members) {
      const { rows } = await pool.query<{ state: BlockedState }>(
        `INSERT INTO blocked_organizations (alias, state, members) VALUES ($1, 'frozen', $2)
         ON CONFLICT (alias) DO UPDATE SET members = ARRAY(SELECT DISTINCT unnest(blocked_organizations.members || EXCLUDED.members))
         WHERE blocked_organizations.state = 'frozen'
         RETURNING state`,
        [alias, members],
      );
      if (!rows[0]) throw new Error(`organization ${alias} is already deleted`);
    },
    async markDeleted(alias) {
      await pool.query(`UPDATE blocked_organizations SET state = 'deleted', members = '{}', deleted_at = now() WHERE alias = $1 AND state = 'frozen'`, [alias]);
    },
    async unblock(alias) {
      const { rowCount } = await pool.query(`DELETE FROM blocked_organizations WHERE alias = $1 AND state = 'deleted'`, [alias]);
      return rowCount === 1;
    },
    async record(e) {
      await pool.query('INSERT INTO organization_removals (alias, action, operator, counts) VALUES ($1, $2, $3, $4)', [e.alias, e.action, e.operator, JSON.stringify(e.counts)]);
    },
    async trail(alias) {
      const { rows } = await pool.query<{ alias: string; action: RemovalAction; operator: string; counts: Record<string, unknown>; at: Date }>(
        'SELECT alias, action, operator, counts, at FROM organization_removals WHERE alias = $1 ORDER BY at, id', [alias],
      );
      return rows;
    },
    async closeAccess(alias) {
      const { rowCount } = await pool.query(
        'UPDATE admin_invitations SET revoked_at = now() WHERE organization = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()', [alias],
      );
      await pool.query(
        'UPDATE admin_sessions SET organizations = array_remove(organizations, $1), member_of = array_remove(member_of, $1) WHERE $1 = ANY(organizations) OR $1 = ANY(member_of)',
        [alias],
      );
      return rowCount ?? 0;
    },
    async countRows(alias, people) {
      const out: OwnRows = {};
      for (const table of OWN_TABLES) {
        const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE organization = $1`, [alias]);
        out[table] = Number(rows[0]?.n ?? 0);
      }
      const { rows } = await pool.query<{ n: string }>(
        'SELECT count(*) AS n FROM admin_sessions WHERE $1 = ANY(organizations) OR $1 = ANY(member_of) OR sub = ANY($2)', [alias, people],
      );
      out.admin_sessions = Number(rows[0]?.n ?? 0);
      return out;
    },
    async deleteRows(alias, people) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out: OwnRows = {};
        for (const table of OWN_TABLES) out[table] = (await client.query(`DELETE FROM ${table} WHERE organization = $1`, [alias])).rowCount ?? 0;
        // A deleted person's sessions go; anyone else's stay, without this organization.
        const gone = (await client.query('DELETE FROM admin_sessions WHERE sub = ANY($1)', [people])).rowCount ?? 0;
        const kept = (await client.query(
          'UPDATE admin_sessions SET organizations = array_remove(organizations, $1), member_of = array_remove(member_of, $1) WHERE $1 = ANY(organizations) OR $1 = ANY(member_of)',
          [alias],
        )).rowCount ?? 0;
        out.admin_sessions = gone + kept;
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

/** For tests: the block and the trail in memory; this service's own rows are none. */
export function memoryRemovalStore(): RemovalStore & { entries: RemovalEntry[] } {
  const blocked = new Map<string, Blocked>();
  const entries: RemovalEntry[] = [];
  const none = (): OwnRows => Object.fromEntries([...OWN_TABLES, 'admin_sessions'].map((t) => [t, 0]));
  return {
    entries,
    async blocked(alias) {
      const b = blocked.get(alias);
      return b ? { state: b.state, members: [...b.members] } : null;
    },
    async freeze(alias, members) {
      const b = blocked.get(alias);
      if (b?.state === 'deleted') throw new Error(`organization ${alias} is already deleted`);
      blocked.set(alias, { state: 'frozen', members: [...new Set([...(b?.members ?? []), ...members])] });
    },
    async markDeleted(alias) {
      if (blocked.get(alias)?.state === 'frozen') blocked.set(alias, { state: 'deleted', members: [] });
    },
    async unblock(alias) {
      return blocked.get(alias)?.state === 'deleted' ? blocked.delete(alias) : false;
    },
    async record(e) {
      entries.push({ ...e, at: new Date() });
    },
    async trail(alias) {
      return entries.filter((e) => e.alias === alias);
    },
    async closeAccess() {
      return 0;
    },
    async countRows() {
      return none();
    },
    async deleteRows() {
      return none();
    },
  };
}
