/**
 * An organization's agent permissions matrix (AN16 step 2; contract 0.45.0, `contract/agent-permissions.schema.json`;
 * plan dbqm45/pdi docs/plan-an16-uprawnienia-agentow.md, decisions 1–8): agent → system → level. This service owns it;
 * an admin of the organization changes it in the Admin Console, and the agent factory and the suite's applications read
 * it. The checks here follow the pinned schema, so nothing outside the contract is stored or served.
 */

export const LEVELS = ['none', 'read', 'propose', 'execute'] as const;
export type Level = (typeof LEVELS)[number];

export interface Person {
  name: string;
  id?: string;
}

export interface AgentRow {
  agent: string;
  owner?: Person;
  systems: Record<string, Level>;
  note?: string;
}

export interface AgentPermissions {
  contract_version: string;
  organization: string;
  updated_at: string;
  updated_by: Person;
  agents: AgentRow[];
}

/** The contract version this service writes. */
export const CONTRACT_VERSION = '0.47.0';
/** Patterns of the pinned schema (a test compares them). */
export const AGENT_NAME = /^(\*|[a-z0-9][a-z0-9._:-]{0,119})$/;
export const SYSTEM = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_AGENTS = 500;
export const MAX_SYSTEMS = 100;
const ORG_ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const VERSION = /^\d+\.\d+\.\d+$/;

/** Systems the Admin Console shows as columns even before a row names them (decision 3 of the plan). */
export const KNOWN_SYSTEMS = ['repo', 'github', 'jira', 'slack', 'di-decision', 'di-release', 'di-definition', 'di-quality', 'prod'] as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length >= 1 && v.length <= max;
const isPerson = (v: unknown): v is Person =>
  isObject(v) && Object.keys(v).every((k) => k === 'name' || k === 'id') && isText(v.name, 120) && (v.id === undefined || isText(v.id, 255));
export const isLevel = (v: unknown): v is Level => (LEVELS as readonly unknown[]).includes(v);

/** What breaks the matrix against the contract (field names only, never a value), plus one row per agent. */
export function permissionsProblems(v: unknown): string[] {
  if (!isObject(v)) return ['matrix'];
  const known = ['contract_version', 'organization', 'updated_at', 'updated_by', 'agents'];
  if (Object.keys(v).some((k) => !known.includes(k))) return ['unexpected field in the matrix'];
  const out: string[] = [];
  if (typeof v.contract_version !== 'string' || !VERSION.test(v.contract_version)) out.push('contract_version');
  if (typeof v.organization !== 'string' || !ORG_ALIAS.test(v.organization)) out.push('organization');
  if (typeof v.updated_at !== 'string' || !STAMP.test(v.updated_at)) out.push('updated_at');
  if (!isPerson(v.updated_by)) out.push('updated_by');
  if (!Array.isArray(v.agents) || v.agents.length > MAX_AGENTS) return [...out, 'agents'];
  const seen = new Set<string>();
  v.agents.forEach((row: unknown, i) => {
    const at = `agents.${i}`;
    if (!isObject(row) || Object.keys(row).some((k) => !['agent', 'owner', 'systems', 'note'].includes(k))) {
      out.push(at);
      return;
    }
    if (typeof row.agent !== 'string' || !AGENT_NAME.test(row.agent)) out.push(`${at}.agent`);
    else {
      if (seen.has(row.agent.toLowerCase())) out.push(`${at}.agent (twice)`);
      seen.add(row.agent.toLowerCase());
    }
    if (row.owner !== undefined && (!isPerson(row.owner) || row.agent === '*')) out.push(`${at}.owner`);
    if (row.note !== undefined && !(typeof row.note === 'string' && row.note.length <= 300)) out.push(`${at}.note`);
    const systems = row.systems;
    if (!isObject(systems) || Object.keys(systems).length > MAX_SYSTEMS) out.push(`${at}.systems`);
    else for (const [system, level] of Object.entries(systems)) {
      if (!SYSTEM.test(system) || !isLevel(level)) out.push(`${at}.systems`);
    }
  });
  return [...new Set(out)];
}

/**
 * The level of `agent` in `system` (decision 4): its own row's entry, else the `*` row's, else `read`. Names compare
 * without case. Without a matrix there is no answer here: the organization works as before AN16.
 */
export function levelFor(matrix: Pick<AgentPermissions, 'agents'>, agent: string, system: string): Level {
  const name = agent.toLowerCase();
  const own = matrix.agents.find((r) => r.agent.toLowerCase() === name && r.agent !== '*');
  const star = matrix.agents.find((r) => r.agent === '*');
  return own?.systems[system.toLowerCase()] ?? star?.systems[system.toLowerCase()] ?? 'read';
}

/** The systems to show as columns: the known ones first, then those the rows name, in order of appearance. */
export function columnsOf(matrix: Pick<AgentPermissions, 'agents'> | null): string[] {
  const out: string[] = [...KNOWN_SYSTEMS];
  for (const row of matrix?.agents ?? []) for (const s of Object.keys(row.systems)) if (!out.includes(s)) out.push(s);
  return out;
}

/** Each (agent, system) given `execute`: the console warns about them and the change log names them. */
export function executeGrants(matrix: Pick<AgentPermissions, 'agents'> | null): string[] {
  return (matrix?.agents ?? []).flatMap((r) => Object.entries(r.systems).filter(([, l]) => l === 'execute').map(([s]) => `${r.agent}@${s}`));
}

/**
 * The matrix from the Admin Console's form: `rows` row slots, each with `agent_<i>`, `note_<i>`, `remove_<i>` and a
 * level per column `lvl_<i>_<column index>` ('' = no entry, the `*` row or `read` decides); `new_system` names one
 * more column, `lvl_<i>_new`. A row keeps the owner it had (`previous`); the console sets none itself. Returns the rows or
 * the first problem in words for the person.
 */
export function rowsFromForm(body: Record<string, unknown>, columns: string[], previous: AgentRow[] = []): { rows: AgentRow[] } | { problem: string } {
  const count = Number(body.rows ?? 0);
  if (!Number.isInteger(count) || count < 0 || count > MAX_AGENTS + 1) return { problem: 'The form is broken. Open the page again.' };
  const extra = String(body.new_system ?? '').trim().toLowerCase();
  if (extra && !SYSTEM.test(extra)) return { problem: 'A system name is lowercase letters, digits, dots, dashes and underscores, as in the agent audit log (e.g. github, jira, prod).' };
  const cols = extra && !columns.includes(extra) ? [...columns, extra] : columns;
  const rows: AgentRow[] = [];
  for (let i = 0; i < count; i++) {
    const agent = String(body[`agent_${i}`] ?? '').trim().toLowerCase();
    if (!agent || body[`remove_${i}`] !== undefined) continue;
    if (!AGENT_NAME.test(agent)) return { problem: `“${agent.slice(0, 60)}” is not an agent name: lowercase letters, digits and . _ : -, as the agent audit log names it, or * for every other agent.` };
    if (rows.some((r) => r.agent === agent)) return { problem: `${agent} has two rows. Keep one.` };
    const systems: Record<string, Level> = {};
    cols.forEach((system, c) => {
      const value = String(body[system === extra && !columns.includes(extra) ? `lvl_${i}_new` : `lvl_${i}_${c}`] ?? '');
      if (isLevel(value)) systems[system] = value;
    });
    const note = String(body[`note_${i}`] ?? '').trim().slice(0, 300);
    const owner = agent === '*' ? undefined : previous.find((r) => r.agent === agent)?.owner;
    rows.push({ agent, ...(owner ? { owner } : {}), systems, ...(note ? { note } : {}) });
  }
  return { rows };
}
