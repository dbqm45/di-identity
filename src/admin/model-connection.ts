import { sign } from '../events/signature.ts';
import { appUrlVariable, safeBaseUrl } from './apps.ts';
import { MIN_SECRET_LENGTH } from './connection-states.ts';
import { readCapped } from './signed-state.ts';

/**
 * AN14 step 2, decision DS5 (dbqm45/pdi docs/decyzje.md): an organization's connection to its own model gateway or a
 * provider's API, in the shape of contract 0.40.0 (`contract/model-connection.schema.json`). DI Identity keeps it next to
 * the organization and gives it to the suite's applications; it never keeps a key (DS2). The protocol is detected from
 * the answer of `GET <base_url>/v1/models`, never chosen; the admin picks the default and the fast model from that list.
 * DI Identity never sends a request to the gateway itself: its own service account holds the realm's admin roles, and
 * its token must never leave the suite. The console asks an application (`modelAppClient`, a signed request) to list
 * and to check, with the application's own suite token (`auth: suite_token`) or its own key (`app_key`), the very way
 * the application reaches the model in its work; the application keeps the safe-fetch rules (no private address unless
 * its installation allows it).
 */
export type Protocol = 'openai' | 'anthropic';
export type Auth = 'suite_token' | 'app_key';
export const AUTHS: readonly Auth[] = ['suite_token', 'app_key'];
export const REASONS = [
  'unreachable', 'not_https', 'private_address', 'unauthorized', 'forbidden', 'not_found', 'unknown_protocol', 'model_not_listed',
  'no_structured_output', 'invalid_answer', 'refused', 'rate_limited', 'timeout', 'no_key', 'other',
] as const;
export type Reason = (typeof REASONS)[number];

export interface Person {
  name: string;
  id: string;
}
export interface Listing {
  at: string;
  outcome: 'listed' | 'failed';
  reason?: Reason;
  protocol: Protocol | null;
  models: string[];
  via?: string;
}
export interface Check {
  model: string;
  at: string;
  outcome: 'passed' | 'failed';
  reason?: Reason;
  latency_ms?: number;
  answered_by?: string;
  via?: string;
  by?: Person;
}
export interface ModelConnection {
  organization: string;
  base_url: string;
  auth: Auth;
  protocol: Protocol | null;
  default_model: string | null;
  fast_model: string | null;
  listing?: Listing;
  checks?: Check[];
  updated_at: string;
  updated_by: Person;
}
export interface AppStatus {
  app: string;
  source: 'suite' | 'env' | 'none';
  ai: 'on' | 'off';
  reason?: Reason;
  key: 'present' | 'missing' | 'not_needed';
  model?: string;
  updated_at?: string;
}

/** The contract's patterns (compared with the pinned schema by test/model-connection.test.ts). */
export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
export const BASE_URL = /^(?!.*\/v1$)(https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?)(\/[A-Za-z0-9._~-]+)*$/;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const ORG_ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;
const APP = /^[a-z][a-z0-9-]{1,40}$/;
const MAX_MODELS = 500;

export const stamp = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const extra = (o: Json, allowed: string[]) => Object.keys(o).find((k) => !allowed.includes(k));
const isText = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && [...v].length >= min && [...v].length <= max;
export const isModel = (v: unknown): v is string => isText(v, 1, 200) && MODEL.test(v);
const isReason = (v: unknown): v is Reason => (REASONS as readonly unknown[]).includes(v);
const isPerson = (v: unknown): v is Person => isObject(v) && extra(v, ['name', 'id']) === undefined && isText(v.name, 1, 120) && isText(v.id, 1, 255);
const isProtocol = (v: unknown): v is Protocol => v === 'openai' || v === 'anthropic';

/** What breaks `$defs.listing`: field names only, never a value. */
export function listingProblem(v: unknown): string | null {
  if (!isObject(v)) return 'listing';
  if (extra(v, ['at', 'outcome', 'reason', 'protocol', 'models', 'via']) !== undefined) return 'unexpected field in the listing';
  if (typeof v.at !== 'string' || !STAMP.test(v.at)) return 'listing.at';
  if (v.outcome !== 'listed' && v.outcome !== 'failed') return 'listing.outcome';
  if (v.outcome === 'failed' ? !isReason(v.reason) : v.reason !== undefined) return 'listing.reason';
  if (v.outcome === 'listed' ? !isProtocol(v.protocol) : !(v.protocol === null || isProtocol(v.protocol))) return 'listing.protocol';
  const models = v.models;
  if (!Array.isArray(models) || models.length > MAX_MODELS || new Set(models).size !== models.length || !models.every(isModel)) return 'listing.models';
  if (v.outcome === 'failed' && models.length) return 'listing.models';
  if (v.via !== undefined && !(typeof v.via === 'string' && APP.test(v.via))) return 'listing.via';
  return null;
}

/** What breaks `$defs.check`. */
export function checkProblem(v: unknown): string | null {
  if (!isObject(v)) return 'check';
  if (extra(v, ['model', 'at', 'outcome', 'reason', 'latency_ms', 'answered_by', 'via', 'by']) !== undefined) return 'unexpected field in the check';
  if (!isModel(v.model)) return 'check.model';
  if (typeof v.at !== 'string' || !STAMP.test(v.at)) return 'check.at';
  if (v.outcome !== 'passed' && v.outcome !== 'failed') return 'check.outcome';
  if (v.outcome === 'failed' ? !isReason(v.reason) : v.reason !== undefined) return 'check.reason';
  if (v.latency_ms !== undefined && !(Number.isInteger(v.latency_ms) && (v.latency_ms as number) >= 0 && (v.latency_ms as number) <= 600000)) return 'check.latency_ms';
  if (v.answered_by !== undefined && !isModel(v.answered_by)) return 'check.answered_by';
  if (v.via !== undefined && !(typeof v.via === 'string' && APP.test(v.via))) return 'check.via';
  if (v.by !== undefined && !isPerson(v.by)) return 'check.by';
  return null;
}

/** What breaks `$defs.status`. */
export function statusProblem(v: unknown): string | null {
  if (!isObject(v)) return 'status';
  if (extra(v, ['app', 'source', 'ai', 'reason', 'key', 'model', 'updated_at']) !== undefined) return 'unexpected field in the status';
  if (typeof v.app !== 'string' || !APP.test(v.app)) return 'status.app';
  if (!['suite', 'env', 'none'].includes(v.source as string)) return 'status.source';
  if (v.ai !== 'on' && v.ai !== 'off') return 'status.ai';
  if (v.reason !== undefined && !isReason(v.reason)) return 'status.reason';
  if (!['present', 'missing', 'not_needed'].includes(v.key as string)) return 'status.key';
  if (v.model !== undefined && !isModel(v.model)) return 'status.model';
  if (v.updated_at !== undefined && !(typeof v.updated_at === 'string' && STAMP.test(v.updated_at))) return 'status.updated_at';
  return null;
}

/** What breaks the connection (`$defs.connection`, the root): field names only. */
export function connectionProblems(v: unknown): string[] {
  if (!isObject(v)) return ['connection'];
  if (extra(v, ['organization', 'base_url', 'auth', 'protocol', 'default_model', 'fast_model', 'listing', 'checks', 'updated_at', 'updated_by']) !== undefined) {
    return ['unexpected field in the connection'];
  }
  const out: string[] = [];
  if (typeof v.organization !== 'string' || !ORG_ALIAS.test(v.organization)) out.push('organization');
  if (!(typeof v.base_url === 'string' && v.base_url.length <= 300 && BASE_URL.test(v.base_url))) out.push('base_url');
  if (!(AUTHS as readonly unknown[]).includes(v.auth)) out.push('auth');
  if (!(v.protocol === null || isProtocol(v.protocol))) out.push('protocol');
  if (!(v.default_model === null || isModel(v.default_model))) out.push('default_model');
  if (!(v.fast_model === null || isModel(v.fast_model))) out.push('fast_model');
  if (v.listing !== undefined) {
    const p = listingProblem(v.listing);
    if (p) out.push(p);
  }
  if (v.checks !== undefined) {
    if (!Array.isArray(v.checks) || v.checks.length > 2) out.push('checks');
    else for (const c of v.checks) {
      const p = checkProblem(c);
      if (p) out.push(p);
    }
  }
  if (typeof v.updated_at !== 'string' || !STAMP.test(v.updated_at)) out.push('updated_at');
  if (!isPerson(v.updated_by)) out.push('updated_by');
  return out;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The address an admin typed, as the contract keeps it (no trailing slash), or the reason it cannot be one. https only;
 * http only on localhost when the console itself runs there (local mode). `/v1` is added by the applications.
 */
export function checkBaseUrl(raw: string, allowLocal: boolean): { url: string } | { problem: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { problem: 'The address is not an address. Example: https://llm.example.com' };
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(allowLocal && local && url.protocol === 'http:')) return { problem: 'The address must start with https://' };
  if (url.username || url.password) return { problem: 'Leave the user name and password out of the address: the suite keeps no key.' };
  if (url.search || url.hash || raw.includes('?') || raw.includes('#')) return { problem: 'Leave any query (?…) or fragment (#…) out of the address.' };
  const path = url.pathname.replace(/\/+$/, '');
  if (/\/v1$/.test(path)) return { problem: 'Leave /v1 out of the address: the applications add /v1/models and the rest themselves.' };
  const value = `${url.protocol}//${url.host}${path}`;
  if (value.length > 300 || !BASE_URL.test(value)) return { problem: 'The address may hold only letters, digits, dots, hyphens and a path of plain segments.' };
  return { url: value };
}

// --- the applications that reach the gateway ---

export const MODEL_PATH = '/api/suite/model-connection';
export const modelSecretVariable = (clientId: string): string => `MODEL_SECRET_${clientId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

export interface ModelAppLink {
  app: string;
  base: string;
  secret: string;
}

/**
 * The applications the console may ask for a list, a check and their state: those with both APP_URL_<CLIENT_ID>
 * (https, http only on localhost) and MODEL_SECRET_<CLIENT_ID> (at least 32 characters, not another of the pair's
 * secrets). In the order of `clients`; `skipped` names what is wrong, by variable, never a value.
 */
export function modelAppLinks(env: NodeJS.ProcessEnv, clients: string[]): { links: ModelAppLink[]; skipped: string[] } {
  const links: ModelAppLink[] = [];
  const skipped: string[] = [];
  for (const app of clients) {
    const variable = modelSecretVariable(app);
    const secret = env[variable]?.trim();
    if (!secret) continue;
    const suffix = variable.slice('MODEL_SECRET_'.length);
    const others = ['CONNECTIONS_SECRET_', 'OPERATING_MODEL_SECRET_', 'CHANNELS_ADMIN_SECRET_'].map((p) => env[`${p}${suffix}`]?.trim());
    const base = safeBaseUrl(env[appUrlVariable(app)]);
    if (secret.length < MIN_SECRET_LENGTH) skipped.push(`${variable} is shorter than ${MIN_SECRET_LENGTH} characters`);
    else if (others.includes(secret)) skipped.push(`${variable} must differ from the application's other secrets for the console`);
    else if (!base) skipped.push(`${variable} is set but ${appUrlVariable(app)} is not an https address (http only on localhost)`);
    else links.push({ app, base, secret });
  }
  return { links, skipped };
}

export type AppAnswer<T> = { value: T } | { unavailable: string };

export interface ModelAppClient {
  readonly app: string;
  list(organization: string): Promise<AppAnswer<Listing>>;
  check(organization: string, request: { model: string; by: Person }): Promise<AppAnswer<Check>>;
  status(organization: string): Promise<AppAnswer<AppStatus>>;
}

/**
 * The console's client of one application's model routes (contract 0.40.0): `GET <base>/api/suite/model-connection/models`,
 * `POST …/check`, `GET …/status`, each with `?organization=<alias>`, signed like the other console requests over
 * "<timestamp>.<METHOD>.<path with query>.<body>" with MODEL_SECRET_<CLIENT_ID>. A check may take long: 60 s; the
 * others 5 s. No redirects, answers up to 256 KB, every answer checked against the contract before it is used.
 */
export function modelAppClient(link: ModelAppLink, options: { fetchImpl?: typeof fetch; now?: () => number } = {}): ModelAppClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  async function call<T>(method: 'GET' | 'POST', route: string, organization: string, body: string, timeoutMs: number, parse: (v: unknown) => string | null): Promise<AppAnswer<T>> {
    if (!ORG_ALIAS.test(organization)) return { unavailable: 'the organization alias does not fit the contract' };
    const path = `${MODEL_PATH}/${route}?organization=${encodeURIComponent(organization)}`;
    const timestamp = String(Math.floor(now() / 1000));
    const headers: Record<string, string> = { accept: 'application/json', 'x-di-timestamp': timestamp, 'x-di-signature': sign(link.secret, timestamp, `${method}.${path}.${body}`) };
    if (method === 'POST') headers['content-type'] = 'application/json';
    let res: Response;
    let text: string | null;
    try {
      res = await fetchImpl(`${link.base}${path}`, { method, redirect: 'manual', cache: 'no-store', headers, signal: AbortSignal.timeout(timeoutMs), ...(method === 'POST' ? { body } : {}) });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        return { unavailable: 'redirect refused' };
      }
      text = await readCapped(res);
    } catch (err) {
      return { unavailable: (err as Error).name === 'TimeoutError' ? 'no answer in time' : 'the application could not be reached' };
    }
    if (text === null) return { unavailable: 'the answer is too large' };
    if (res.status === 404) return { unavailable: 'the application does not offer its model routes to the console' };
    if (res.status === 401) return { unavailable: 'signature refused' };
    if (res.status !== 200) return { unavailable: `the application answered HTTP ${res.status}` };
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { unavailable: 'invalid answer (not JSON)' };
    }
    const problem = parse(value);
    return problem ? { unavailable: `invalid answer (${problem})` } : { value: value as T };
  }
  return {
    app: link.app,
    list: (organization) => call<Listing>('GET', 'models', organization, '', 10_000, listingProblem),
    check: (organization, request) => call<Check>('POST', 'check', organization, JSON.stringify(request), 60_000, checkProblem),
    status: (organization) =>
      call<AppStatus>('GET', 'status', organization, '', 5_000, (v) => statusProblem(v) ?? (isObject(v) && v.app !== link.app ? 'the answer is for another application' : null)),
  };
}

/** What each reason means, as the console page says it. */
export const REASON_TEXT: Record<Reason, string> = {
  unreachable: 'the gateway could not be reached',
  not_https: 'the address is not https',
  private_address: 'the address is in a private network, which this installation does not allow (MODEL_ALLOW_PRIVATE)',
  unauthorized: 'the gateway refused the credentials (HTTP 401)',
  forbidden: 'the gateway does not allow this (HTTP 403)',
  not_found: 'the address has no /v1/models (HTTP 404)',
  unknown_protocol: 'the list is neither in the OpenAI nor in the Anthropic shape',
  model_not_listed: 'the model is not on the gateway\'s list',
  no_structured_output: 'the model did not answer in the requested JSON shape (or the gateway refused that request)',
  invalid_answer: 'the answer did not match the requested shape',
  refused: 'the model declined to answer',
  rate_limited: 'the gateway asked to wait (HTTP 429)',
  timeout: 'no answer in time',
  no_key: 'no application holds a key for the gateway',
  other: 'the gateway answered with an error',
};
