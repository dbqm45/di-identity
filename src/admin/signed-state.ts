import { sign } from '../events/signature.ts';

/**
 * A console client for an application's settings API (AC3 operating model, AC4 channels settings): `GET|PUT
 * <base><path>?organization=<alias>` with `X-DI-Timestamp` and `X-DI-Signature: v1=HMAC-SHA256(secret,
 * "<timestamp>.<METHOD>.<path with query>.<body>")`; 3 s, no redirects, answers up to 256 KB, each 200 checked by
 * `parse` before it is shown. The application owns the settings; the console keeps no copy.
 */
const TIMEOUT_MS = 3000;
const MAX_BYTES = 256 * 1024;
const ORG_ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The application's answer when it did not take the request: its status, and only the problems that are short texts. */
export type Refused = { refused: number; problems: string[] };
export type Answer<S> = { state: S } | Refused | { unavailable: string };

export interface StateClient<S, U> {
  read(organization: string): Promise<Answer<S>>;
  write(organization: string, update: U): Promise<Answer<S>>;
}

export interface StateClientSpec<S> {
  path: string;
  /** The application's name in the reasons shown, e.g. "DI Decision". */
  app: string;
  /** Why a GET answered 404, as the page says it. */
  notOffered: string;
  parse(value: unknown, organization: string): { state: S } | { problem: string };
}

export async function readCapped(res: Response): Promise<string | null> {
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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type SignedOptions = { base: string; secret: string; fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number };

/**
 * One signed request to an application's console API, with the same limits as the settings client: the alias checked,
 * no redirects, 3 s, 256 KB. Gives the status and the parsed JSON (undefined when the body is not JSON).
 */
export async function signedRequest(
  options: SignedOptions, app: string, method: 'GET' | 'PUT' | 'POST' | 'DELETE', basePath: string, organization: string, body = '',
): Promise<{ status: number; value: unknown } | { unavailable: string }> {
  if (!ORG_ALIAS.test(organization)) return { unavailable: 'the organization alias does not fit the contract' };
  const path = `${basePath}?organization=${encodeURIComponent(organization)}`;
  const timestamp = String(Math.floor((options.now ?? Date.now)() / 1000));
  const headers: Record<string, string> = {
    accept: 'application/json', 'x-di-timestamp': timestamp, 'x-di-signature': sign(options.secret, timestamp, `${method}.${path}.${body}`),
  };
  const sends = method === 'PUT' || method === 'POST';
  if (sends) headers['content-type'] = 'application/json';
  let res: Response;
  let text: string | null;
  try {
    res = await (options.fetchImpl ?? fetch)(`${options.base}${path}`, {
      method, redirect: 'manual', cache: 'no-store', headers, signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS), ...(sends ? { body } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return { unavailable: 'redirect refused' };
    }
    text = await readCapped(res);
  } catch (err) {
    return { unavailable: (err as Error).name === 'TimeoutError' ? 'no answer in time' : `${app} could not be reached` };
  }
  if (text === null) return { unavailable: 'the answer is too large' };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  return { status: res.status, value };
}

export function signedStateClient<S, U>(spec: StateClientSpec<S>, options: SignedOptions): StateClient<S, U> {
  async function call(method: 'GET' | 'PUT', organization: string, body: string): Promise<Answer<S>> {
    const got = await signedRequest(options, spec.app, method, spec.path, organization, body);
    if ('unavailable' in got) return got;
    const { status, value } = got;
    if (status === 200) {
      if (value === undefined) return { unavailable: 'invalid answer (not JSON)' };
      const parsed = spec.parse(value, organization);
      return 'problem' in parsed ? { unavailable: `invalid answer (${parsed.problem})` } : parsed;
    }
    if (status === 404 && method === 'GET') return { unavailable: spec.notOffered };
    if (status === 401) return { unavailable: 'signature refused' };
    // The application's problems are its own short texts about fields; kept only when they look like that, and capped.
    const given = isObject(value) && Array.isArray(value.problems) ? value.problems : [];
    const problems = given.filter((p): p is string => typeof p === 'string' && p.length <= 200 && !/[<>]/.test(p)).slice(0, 10);
    return { refused: status, problems };
  }

  return {
    read: (organization) => call('GET', organization, ''),
    write: (organization, update) => call('PUT', organization, JSON.stringify(update)),
  };
}
