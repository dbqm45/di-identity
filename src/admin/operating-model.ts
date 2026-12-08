import { sign } from '../events/signature.ts';
import { appUrlVariable, safeBaseUrl } from './apps.ts';
import { MIN_SECRET_LENGTH } from './connection-states.ts';

/**
 * AC3 (docs/plan-admin-console-ac3.md): the operating model of DI Decision, read and changed from the console through
 * pdi's API (contract 0.36.0, `contract/operating-model.schema.json`). pdi owns the model; the console keeps no copy.
 * The console asks only with both `APP_URL_DI_DECISION` (https, http only on localhost) and
 * `OPERATING_MODEL_SECRET_DI_DECISION` (at least 32 characters, not the connections secret). Requests:
 * `GET|PUT <base>/api/suite/operating-model?organization=<alias>` with `X-DI-Timestamp` and
 * `X-DI-Signature: v1=HMAC-SHA256(secret, "<timestamp>.<METHOD>.<path with query>.<body>")`; 3 s, no redirects,
 * answers up to 256 KB, each checked against `$defs.state` before it is shown. Who may change it is decided here
 * (di-admin:admin and di-decision:admin in the organization); pdi trusts the signature and the author it names.
 */
export const OPERATING_MODEL_PATH = '/api/suite/operating-model';
export const DECISION_APP = 'di-decision';
export const SECRET_VARIABLE = 'OPERATING_MODEL_SECRET_DI_DECISION';
const TIMEOUT_MS = 3000;
const MAX_BYTES = 256 * 1024;

export interface Person {
  name: string;
  id: string;
}
export interface Rule {
  decider?: Person;
  deputy?: Person | null;
  deputy_protected?: boolean;
  service_owner?: 'inform' | 'may';
  business_days?: number;
}
export interface Model extends Rule {
  decider: Person;
  updated_at?: string;
  deputy_after_deadline?: boolean;
  types?: Record<string, Rule>;
}
export interface ModelState {
  organization: string;
  model: Model | null;
  editable: boolean;
  reason?: string;
  types: string[];
  history: { at: string; by: string; what: string }[];
}

/** Where pdi is and the secret the console shares with it, or why not (by variable name, never the value). */
export function operatingModelLink(env: NodeJS.ProcessEnv): { base: string; secret: string } | { skipped: string } | null {
  const secret = env[SECRET_VARIABLE]?.trim();
  if (!secret) return null;
  const urlVar = appUrlVariable(DECISION_APP);
  const base = safeBaseUrl(env[urlVar]);
  if (secret.length < MIN_SECRET_LENGTH) return { skipped: `${SECRET_VARIABLE} is shorter than ${MIN_SECRET_LENGTH} characters` };
  if (secret === env.CONNECTIONS_SECRET_DI_DECISION?.trim()) return { skipped: `${SECRET_VARIABLE} must differ from CONNECTIONS_SECRET_DI_DECISION` };
  if (!base) return { skipped: `${SECRET_VARIABLE} is set but ${urlVar} is not an https address (http only on localhost)` };
  return { base, secret };
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const extra = (o: Json, allowed: string[]) => Object.keys(o).find((k) => !allowed.includes(k));
const isText = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && [...v].length >= min && [...v].length <= max;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
export const TYPE_NAME = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;
const ORG_ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;
const RULE_FIELDS = ['decider', 'deputy', 'deputy_protected', 'service_owner', 'business_days'];

const isPerson = (v: unknown): boolean => isObject(v) && extra(v, ['name', 'id']) === undefined && isText(v.name, 1, 120) && isText(v.id, 1, 255);

function ruleProblem(r: Json, where: string): string | null {
  if (r.decider !== undefined && !isPerson(r.decider)) return `${where}.decider`;
  if (r.deputy !== undefined && r.deputy !== null && !isPerson(r.deputy)) return `${where}.deputy`;
  if (r.deputy_protected !== undefined && typeof r.deputy_protected !== 'boolean') return `${where}.deputy_protected`;
  if (r.service_owner !== undefined && r.service_owner !== 'inform' && r.service_owner !== 'may') return `${where}.service_owner`;
  const d = r.business_days;
  if (d !== undefined && !(typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 20)) return `${where}.business_days`;
  return null;
}

/**
 * What breaks `$defs.model` (structurally, the pinned schema's keywords) and the rule outside it: a deputy is never
 * the decider of the same rule, a type's rule taking the default's missing fields. Field names only, never a value.
 */
export function modelProblems(value: unknown): string[] {
  if (!isObject(value)) return ['model'];
  if (extra(value, ['updated_at', 'deputy_after_deadline', ...RULE_FIELDS, 'types']) !== undefined) return ['unexpected field in the model'];
  const problems: string[] = [];
  if (value.decider === undefined) problems.push('decider is required');
  const own = ruleProblem(value, 'model');
  if (own) problems.push(own);
  if (value.updated_at !== undefined && !(typeof value.updated_at === 'string' && STAMP.test(value.updated_at))) problems.push('model.updated_at');
  if (value.deputy_after_deadline !== undefined && typeof value.deputy_after_deadline !== 'boolean') problems.push('model.deputy_after_deadline');
  const types = value.types ?? {};
  if (!isObject(types) || Object.keys(types).length > 100) return [...problems, 'model.types'];
  for (const [name, rule] of Object.entries(types)) {
    if (!TYPE_NAME.test(name) || name.length > 80) problems.push('a type name');
    else if (!isObject(rule) || extra(rule, RULE_FIELDS) !== undefined) problems.push(`types.${name}`);
    else {
      const p = ruleProblem(rule, `types.${name}`);
      if (p) problems.push(p);
    }
  }
  if (problems.length) return problems;
  const idOf = (p: unknown) => (isObject(p) ? p.id : undefined);
  if (value.deputy && idOf(value.deputy) === idOf(value.decider)) problems.push('the default deputy is its decider');
  for (const [name, rule] of Object.entries(types as Record<string, Json>)) {
    const decider = rule.decider ?? value.decider;
    const deputy = 'deputy' in rule ? rule.deputy : value.deputy;
    if (deputy && idOf(deputy) === idOf(decider)) problems.push(`the deputy of ${name} is its decider`);
  }
  return problems;
}

/** Checks pdi's answer against `$defs.state` and the organization asked. */
export function parseState(value: unknown, organization: string): { state: ModelState } | { problem: string } {
  if (!isObject(value)) return { problem: 'not an object' };
  if (extra(value, ['organization', 'model', 'editable', 'reason', 'types', 'history']) !== undefined) return { problem: 'unexpected field' };
  if (typeof value.organization !== 'string' || !ORG_ALIAS.test(value.organization)) return { problem: 'organization' };
  if (value.organization !== organization) return { problem: 'the answer is for another organization' };
  if (value.model !== null && modelProblems(value.model).length) return { problem: 'model' };
  if (typeof value.editable !== 'boolean') return { problem: 'editable' };
  if (value.reason !== undefined && !isText(value.reason, 0, 300)) return { problem: 'reason' };
  const types = value.types;
  if (!Array.isArray(types) || types.length > 200 || !types.every((t) => typeof t === 'string' && t.length <= 80 && TYPE_NAME.test(t))) return { problem: 'types' };
  const history = value.history;
  if (!Array.isArray(history) || history.length > 20) return { problem: 'history' };
  for (const h of history) {
    if (!isObject(h) || extra(h, ['at', 'by', 'what']) !== undefined || typeof h.at !== 'string' || !STAMP.test(h.at) || !isText(h.by, 1, 120) || !isText(h.what, 1, 300)) {
      return { problem: 'history' };
    }
  }
  return { state: value as unknown as ModelState };
}

/** pdi's answer when it did not take the request: its status, and only the problems that are field names it wrote. */
export type Refused = { refused: number; problems: string[] };
export type Answer = { state: ModelState } | Refused | { unavailable: string };

export interface OperatingModelClient {
  read(organization: string): Promise<Answer>;
  write(organization: string, update: { model: Model; base: string | null; by: Person; what: string }): Promise<Answer>;
}

async function readCapped(res: Response): Promise<string | null> {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
    await res.body?.cancel();
    return null;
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
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function operatingModelClient(options: { base: string; secret: string; fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number }): OperatingModelClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  async function call(method: 'GET' | 'PUT', organization: string, body: string): Promise<Answer> {
    if (!ORG_ALIAS.test(organization)) return { unavailable: 'the organization alias does not fit the contract' };
    const path = `${OPERATING_MODEL_PATH}?organization=${encodeURIComponent(organization)}`;
    const timestamp = String(Math.floor(now() / 1000));
    const headers: Record<string, string> = {
      accept: 'application/json', 'x-di-timestamp': timestamp, 'x-di-signature': sign(options.secret, timestamp, `${method}.${path}.${body}`),
    };
    if (method === 'PUT') headers['content-type'] = 'application/json';
    let res: Response;
    let text: string | null;
    try {
      res = await fetchImpl(`${options.base}${path}`, {
        method, redirect: 'manual', cache: 'no-store', headers, signal: AbortSignal.timeout(timeoutMs), ...(method === 'PUT' ? { body } : {}),
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        return { unavailable: 'redirect refused' };
      }
      text = await readCapped(res);
    } catch (err) {
      return { unavailable: (err as Error).name === 'TimeoutError' ? 'no answer in time' : 'DI Decision could not be reached' };
    }
    if (text === null) return { unavailable: 'the answer is too large' };
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    if (res.status === 200) {
      if (value === undefined) return { unavailable: 'invalid answer (not JSON)' };
      const parsed = parseState(value, organization);
      return 'problem' in parsed ? { unavailable: `invalid answer (${parsed.problem})` } : parsed;
    }
    if (res.status === 404 && method === 'GET') return { unavailable: 'DI Decision does not offer its operating model to the console' };
    if (res.status === 401) return { unavailable: 'signature refused' };
    // pdi's problems are its own short texts about fields; kept only when they look like that, and capped.
    const given = isObject(value) && Array.isArray(value.problems) ? value.problems : [];
    const problems = given.filter((p): p is string => typeof p === 'string' && p.length <= 200 && !/[<>]/.test(p)).slice(0, 10);
    return { refused: res.status, problems };
  }

  return {
    read: (organization) => call('GET', organization, ''),
    write: (organization, update) => call('PUT', organization, JSON.stringify(update)),
  };
}
