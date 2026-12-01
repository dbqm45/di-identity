import { sign } from '../events/signature.ts';
import { appUrlVariable, safeBaseUrl } from './apps.ts';
import { stateKey, type ConnectionState, type ConnectionStateSource, type ReportedConnection, type ScopeUnit, type ToolView } from './connections.ts';

/**
 * Connections step 1b, the console side (docs/plan-admin-console-connections.md): the state of each application's
 * connections, from the summary the application signs for the console (contract 0.29.0,
 * `contract/connections-summary.schema.json`). The console asks an application only when it has both its base address
 * (`APP_URL_<CLIENT_ID>`, https or http on localhost) and the secret it shares with that application
 * (`CONNECTIONS_SECRET_<CLIENT_ID>`, at least 32 characters); the address is never taken from a request. Request:
 * `GET <base>/api/suite/connections?organization=<alias>` with `X-DI-Timestamp` and
 * `X-DI-Signature: v1=HMAC-SHA256(secret, "<timestamp>.<path with query>")`. Each answer is checked against the pinned
 * schema and must name the application and organization asked; anything else makes that application's rows
 * "State unknown" with the console's own short reason, never the body. Answers are kept 60 s per organization.
 */
export const SUMMARY_PATH = '/api/suite/connections';
export const MIN_SECRET_LENGTH = 32;
const TIMEOUT_MS = 3000;
const MAX_BYTES = 256 * 1024;
const CACHE_MS = 60_000;
const MAX_CACHED = 500;

/** The variable with the secret the console shares with an application, e.g. CONNECTIONS_SECRET_DI_RELEASE. */
export const connectionsSecretVariable = (clientId: string): string => appUrlVariable(clientId).replace(/^APP_URL_/, 'CONNECTIONS_SECRET_');

/** An application the console asks: its client id, base address and shared secret (all from configuration). */
export interface ReportingApp {
  app: string;
  base: string;
  secret: string;
}

/**
 * The applications of the catalogue the console may ask, from the environment at start. `skipped` names the ones with
 * a secret but no usable address, or a secret too short, so the start can say so (by variable name, never the value).
 */
export function reportingApps(tools: ToolView[], env: NodeJS.ProcessEnv): { apps: ReportingApp[]; skipped: string[] } {
  const apps: ReportingApp[] = [];
  const skipped: string[] = [];
  for (const app of new Set(tools.flatMap((t) => t.uses.map((u) => u.app)))) {
    const secretVar = connectionsSecretVariable(app);
    const secret = env[secretVar]?.trim();
    if (!secret) continue;
    const base = safeBaseUrl(env[appUrlVariable(app)]);
    if (secret.length < MIN_SECRET_LENGTH) skipped.push(`${secretVar} is shorter than ${MIN_SECRET_LENGTH} characters`);
    else if (!base) skipped.push(`${secretVar} is set but ${appUrlVariable(app)} is not an https address (http only on localhost)`);
    else apps.push({ app, base, secret });
  }
  return { apps, skipped };
}

const TOOL_IDS = ['github', 'jira', 'confluence', 'figma', 'openapi', 'slack', 'miro'];
const STATES = ['connected', 'not_connected', 'error', 'expired'];
const UNITS: ScopeUnit[] = ['repositories', 'boards', 'projects', 'spaces', 'files', 'apis', 'workspaces', 'channels'];
const APP_ID = /^[a-z][a-z0-9-]{1,40}$/;
const ORG_ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
/** The enumerations of the schema, exported so a test can hold them equal to the pinned copy. */
export const SUMMARY_ENUMS = { tools: TOOL_IDS, states: STATES, units: UNITS };

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && [...v].length <= max;
const extra = (o: Json, allowed: string[]) => Object.keys(o).find((k) => !allowed.includes(k));

export interface ReportedTool extends ReportedConnection {
  tool: string;
}

/**
 * Checks an answer against `connections-summary` (the pinned schema, structurally) and against what was asked.
 * Returns the connections, or a short problem written here (field names only, never a value from the answer).
 */
export function parseSummary(value: unknown, asked: { app: string; organization: string }): { connections: ReportedTool[] } | { problem: string } {
  if (!isObject(value)) return { problem: 'not an object' };
  const unknownField = extra(value, ['app', 'organization', 'generated_at', 'connections']);
  if (unknownField !== undefined) return { problem: 'unexpected field' };
  if (typeof value.app !== 'string' || !APP_ID.test(value.app)) return { problem: 'app' };
  if (typeof value.organization !== 'string' || !ORG_ALIAS.test(value.organization)) return { problem: 'organization' };
  if (typeof value.generated_at !== 'string' || !STAMP.test(value.generated_at)) return { problem: 'generated_at' };
  if (!Array.isArray(value.connections) || value.connections.length > 50) return { problem: 'connections' };
  if (value.app !== asked.app) return { problem: 'the answer is for another application' };
  if (value.organization !== asked.organization) return { problem: 'the answer is for another organization' };
  const connections: ReportedTool[] = [];
  for (const c of value.connections as unknown[]) {
    if (!isObject(c)) return { problem: 'connection' };
    if (extra(c, ['tool', 'state', 'scope', 'connected_by', 'connected_at', 'last_fetch_at', 'error', 'places']) !== undefined) return { problem: 'unexpected field in a connection' };
    if (typeof c.tool !== 'string' || !TOOL_IDS.includes(c.tool)) return { problem: 'tool' };
    if (typeof c.state !== 'string' || !STATES.includes(c.state)) return { problem: 'state' };
    const out: ReportedTool = { tool: c.tool, kind: c.state as ReportedConnection['kind'] };
    if (c.scope !== undefined) {
      const s = c.scope;
      if (!isObject(s) || extra(s, ['count', 'unit']) !== undefined || !isCount(s.count) || !UNITS.includes(s.unit as ScopeUnit)) return { problem: 'scope' };
      out.scope = { count: s.count, unit: s.unit as ScopeUnit };
    }
    if (c.connected_by !== undefined) {
      if (!isText(c.connected_by, 120)) return { problem: 'connected_by' };
      out.connectedBy = c.connected_by;
    }
    for (const [field, key] of [['connected_at', 'connectedAt'], ['last_fetch_at', 'lastFetchAt']] as const) {
      const v = c[field];
      if (v === undefined) continue;
      if (typeof v !== 'string' || !STAMP.test(v)) return { problem: field };
      out[key] = v;
    }
    if (c.error !== undefined) {
      if (!isText(c.error, 200)) return { problem: 'error' };
      out.error = c.error;
    }
    if (c.places !== undefined) {
      if (!isCount(c.places)) return { problem: 'places' };
      out.places = c.places;
    }
    connections.push(out);
  }
  return { connections };
}

/** A failed request, with the reason shown in the row. */
class Unavailable extends Error {}

async function readCapped(res: Response): Promise<string> {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
    await res.body?.cancel();
    throw new Unavailable('the answer is too large');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Unavailable('the answer is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const statusReason = (status: number): string => {
  if (status === 404) return 'the application does not report it';
  if (status === 401) return 'signature refused';
  if (status >= 300 && status < 400) return 'redirect refused';
  return `HTTP ${status}`;
};

export interface StateSourceOptions {
  tools: ToolView[];
  apps: ReportingApp[];
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Where a failed request is noted: application, organization and the short reason; never a secret or signature. */
  log?: (message: string, fields: { app: string; organization: string; reason: string }) => void;
}

/**
 * The state source for the Connections page: asks each configured application in parallel, maps its answer onto the
 * catalogue's rows (a row it does not report: `not_reported`) and keeps the result 60 s per organization, failures
 * included, so reloading the page does not hammer the applications. Never throws.
 */
export function applicationConnectionStates(options: StateSourceOptions): ConnectionStateSource {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const toolsOf = (app: string) => options.tools.filter((t) => t.uses.some((u) => u.app === app)).map((t) => t.id);
  const cache = new Map<string, { at: number; states: Promise<Record<string, ConnectionState>> }>();

  async function ask(target: ReportingApp, organization: string): Promise<ReportedTool[]> {
    const path = `${SUMMARY_PATH}?organization=${encodeURIComponent(organization)}`;
    const timestamp = String(Math.floor(now() / 1000));
    let res: Response;
    try {
      res = await fetchImpl(`${target.base}${path}`, {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        headers: { accept: 'application/json', 'x-di-timestamp': timestamp, 'x-di-signature': sign(target.secret, timestamp, path) },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Unavailable((err as Error).name === 'TimeoutError' ? 'no answer in time' : 'the application could not be reached');
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new Unavailable(statusReason(res.status));
    }
    let text: string;
    try {
      text = await readCapped(res);
    } catch (err) {
      if (err instanceof Unavailable) throw err;
      throw new Unavailable((err as Error).name === 'TimeoutError' ? 'no answer in time' : 'the answer was cut off');
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Unavailable('invalid answer (not JSON)');
    }
    const parsed = parseSummary(value, { app: target.app, organization });
    if ('problem' in parsed) throw new Unavailable(`invalid answer (${parsed.problem})`);
    return parsed.connections;
  }

  async function load(organization: string): Promise<Record<string, ConnectionState>> {
    const states: Record<string, ConnectionState> = {};
    // An alias the contract cannot carry (the console's own allows dots and underscores): ask nobody.
    const askable = ORG_ALIAS.test(organization);
    await Promise.all(
      options.apps.map(async (target) => {
        const tools = toolsOf(target.app);
        if (!tools.length) return;
        try {
          if (!askable) throw new Unavailable('the organization alias does not fit the contract');
          const reported = await ask(target, organization);
          for (const tool of tools) {
            const found = reported.find((r) => r.tool === tool);
            if (!found) {
              states[stateKey(target.app, tool)] = { kind: 'not_reported' };
              continue;
            }
            const { tool: _tool, ...state } = found;
            states[stateKey(target.app, tool)] = state;
          }
        } catch (err) {
          const reason = err instanceof Unavailable ? err.message : 'the answer could not be read';
          options.log?.('connections summary unavailable', { app: target.app, organization, reason });
          for (const tool of tools) states[stateKey(target.app, tool)] = { kind: 'unavailable', reason };
        }
      }),
    );
    return states;
  }

  return async (organization) => {
    if (!options.apps.length) return {};
    const at = now();
    const hit = cache.get(organization);
    if (hit && at - hit.at < CACHE_MS) return hit.states;
    for (const [k, v] of cache) if (at - v.at >= CACHE_MS) cache.delete(k);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    const states = load(organization);
    cache.set(organization, { at, states });
    return states;
  };
}
