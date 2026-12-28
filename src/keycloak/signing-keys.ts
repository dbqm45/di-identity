import { X509Certificate } from 'node:crypto';
import type { Admin } from './admin.ts';

/**
 * Changing the suite realm's signing key without refused tokens (decision DO3, docs/plan-zmiana-klucza.md). Four
 * steps, each a command of its own because the change takes at least a day (K1):
 *
 *   add      a new RS256 key below the signing one: in the JWKS, not signing yet;
 *   promote  after PROMOTE_AFTER_MS the new key signs and the old one turns passive (still in the JWKS);
 *   retire   after RETIRE_AFTER_MS passive keys are deleted.
 *
 * Keycloak keeps no custom field in a key component's config and no creation date, so the times go into the
 * component's name (K2): `suite-rsa-<UTC>` when added, `<name>-passive-<UTC>` when it stopped signing. The rules are
 * pure functions of the keys and a clock (`planAdd`, `planPromote`, `planRetire`); the I/O reads the realm, plans and
 * applies. Only RS256 signing keys are touched: the HMAC key of refresh tokens and the encryption keys never (K5).
 * `configure` never calls this.
 */

/** Longest time an application keeps the JWKS (an hour, docs/plan-zmiana-klucza.md "Odbiorcy JWKS"). */
export const PROMOTE_AFTER_MS = 60 * 60_000;
/** An ID token signed by the old key is still an `id_token_hint` for logout during an SSO session (10 h by default). */
export const RETIRE_AFTER_MS = 24 * 60 * 60_000;
export const KEY_PREFIX = 'suite-rsa-';
const PASSIVE_MARK = '-passive-';
const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/;

export type KeyState = 'signing' | 'waiting' | 'passive' | 'disabled';

export interface SigningKey {
  /** The key provider component's id. */
  id: string;
  name: string;
  kid: string;
  priority: number;
  state: KeyState;
  /** From the name (`suite-rsa-<UTC>`), else from the certificate's start; null when neither says. */
  createdAt: Date | null;
  /** From the name (`…-passive-<UTC>`); null when the key was made passive by other means. */
  passiveSince: Date | null;
}

/** `20261228T1405Z`: minutes are enough, and the name stays short. */
export function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\d{2}\.\d{3}Z$/, 'Z');
}

export function parseStamp(s: string): Date | null {
  const m = STAMP.exec(s);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function timesInName(name: string): { createdAt: Date | null; passiveSince: Date | null } {
  const [base = '', passive] = name.split(PASSIVE_MARK);
  return {
    createdAt: base.startsWith(KEY_PREFIX) ? parseStamp(base.slice(KEY_PREFIX.length)) : null,
    passiveSince: passive === undefined ? null : parseStamp(passive),
  };
}

function certificateStart(certificate: string | undefined): Date | null {
  if (!certificate) return null;
  try {
    const d = new Date(new X509Certificate(Buffer.from(certificate, 'base64')).validFrom);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

/** What `GET /admin/realms/<realm>/keys` returns (the fields read here). */
export interface KeysResponse {
  active?: Record<string, string>;
  keys?: { providerId?: string; providerPriority?: number; kid?: string; status?: string; type?: string; algorithm?: string; use?: string; certificate?: string }[];
}
export interface KeyComponent { id: string; name?: string; providerId?: string; config?: Record<string, string[]> }

/** The realm's RS256 signing keys, signing one first, then by priority. */
export function readKeys(response: KeysResponse, components: KeyComponent[]): SigningKey[] {
  const signingKid = response.active?.RS256;
  const byId = new Map(components.map((c) => [c.id, c]));
  const out: SigningKey[] = [];
  for (const k of response.keys ?? []) {
    if (k.algorithm !== 'RS256' || k.use !== 'SIG' || !k.providerId || !k.kid) continue;
    const name = byId.get(k.providerId)?.name ?? k.providerId;
    const times = timesInName(name);
    const state: KeyState =
      k.status === 'DISABLED' ? 'disabled' : k.status === 'PASSIVE' ? 'passive' : k.kid === signingKid ? 'signing' : 'waiting';
    out.push({ id: k.providerId, name, kid: k.kid, priority: k.providerPriority ?? 0, state, createdAt: times.createdAt ?? certificateStart(k.certificate), passiveSince: times.passiveSince });
  }
  const order: Record<KeyState, number> = { signing: 0, waiting: 1, passive: 2, disabled: 3 };
  return out.sort((a, b) => order[a.state] - order[b.state] || b.priority - a.priority);
}

export type Refusal = { ok: false; reason: string; readyAt?: Date };

/** "1 h 5 min", "23 h", "4 min": the time left until a window opens. */
export function duration(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h && m ? `${h} h ${m} min` : h ? `${h} h` : `${m} min`;
}

const tooEarly = (what: string, readyAt: Date, now: Date): Refusal => ({
  ok: false,
  reason: `${what} after ${readyAt.toISOString()} (in ${duration(readyAt.getTime() - now.getTime())})`,
  readyAt,
});

function signingKey(keys: SigningKey[]): SigningKey | Refusal {
  const signing = keys.filter((k) => k.state === 'signing');
  if (signing.length !== 1) return { ok: false, reason: `the realm has ${signing.length} RS256 signing keys; expected one` };
  return signing[0]!;
}
const refused = (x: SigningKey | Refusal): x is Refusal => 'ok' in x;

export function planAdd(keys: SigningKey[], now: Date): { ok: true; name: string; priority: number } | Refusal {
  const signing = signingKey(keys);
  if (refused(signing)) return signing;
  const waiting = keys.find((k) => k.state === 'waiting');
  if (waiting) return { ok: false, reason: `${waiting.name} (${waiting.kid}) is already waiting; run keys promote` };
  return { ok: true, name: `${KEY_PREFIX}${stamp(now)}`, priority: signing.priority - 1 };
}

export function planPromote(
  keys: SigningKey[],
  now: Date,
  emergency = false,
): { ok: true; promote: SigningKey; demote: SigningKey; demoteName: string; priority: number } | Refusal {
  const signing = signingKey(keys);
  if (refused(signing)) return signing;
  const waiting = keys.filter((k) => k.state === 'waiting');
  if (waiting.length === 0) return { ok: false, reason: 'no key is waiting; run keys add first' };
  if (waiting.length > 1) return { ok: false, reason: `${waiting.length} keys are waiting (${waiting.map((k) => k.name).join(', ')}); expected one` };
  const next = waiting[0]!;
  if (!emergency) {
    if (!next.createdAt) return { ok: false, reason: `${next.name} has no time in its name; promote it with --emergency or add a new key` };
    const readyAt = new Date(next.createdAt.getTime() + PROMOTE_AFTER_MS);
    if (now < readyAt) return tooEarly('keys promote', readyAt, now);
  }
  const base = signing.name.split(PASSIVE_MARK)[0] ?? signing.name;
  return { ok: true, promote: next, demote: signing, demoteName: `${base}${PASSIVE_MARK}${stamp(now)}`, priority: signing.priority };
}

export function planRetire(
  keys: SigningKey[],
  now: Date,
  emergency = false,
): { ok: true; remove: SigningKey[]; keep: { key: SigningKey; reason: string }[] } | Refusal {
  const passive = keys.filter((k) => k.state === 'passive');
  if (passive.length === 0) return { ok: false, reason: 'no passive key; nothing to retire' };
  const remove: SigningKey[] = [];
  const keep: { key: SigningKey; reason: string }[] = [];
  for (const k of passive) {
    if (emergency) remove.push(k);
    else if (!k.passiveSince) keep.push({ key: k, reason: 'passive since an unknown time; only --emergency removes it' });
    else {
      const readyAt = new Date(k.passiveSince.getTime() + RETIRE_AFTER_MS);
      if (now < readyAt) keep.push({ key: k, reason: tooEarly('keys retire', readyAt, now).reason });
      else remove.push(k);
    }
  }
  if (remove.length === 0) {
    const first = keep[0]!;
    return { ok: false, reason: `${first.key.name}: ${first.reason}` };
  }
  return { ok: true, remove, keep };
}

/** The next command and when it may run, for `keys status` and after each step. */
export function nextStep(keys: SigningKey[], now: Date): string {
  const waiting = keys.find((k) => k.state === 'waiting');
  if (waiting) {
    const p = planPromote(keys, now);
    return p.ok ? 'next: keys promote (now)' : `next: ${p.reason}`;
  }
  if (keys.some((k) => k.state === 'passive')) {
    const r = planRetire(keys, now);
    return r.ok ? 'next: keys retire (now)' : `next: ${r.reason}`;
  }
  return 'next: keys add, when the key is to change (yearly, or at once after a suspected leak)';
}

export const EMERGENCY_PROMOTE =
  'emergency: the new key signs at once; for up to 5 minutes applications, and up to 10 minutes gateways on Envoy, ' +
  'may refuse tokens it signs until they read the JWKS again';
export const EMERGENCY_RETIRE =
  'emergency: tokens the passive keys signed stop being accepted at once, and logging out with an older ID token ' +
  'as hint fails; sessions stay, since refresh tokens are signed with the HMAC key';

// --- Keycloak ---

async function load(admin: Admin, realm: string): Promise<{ keys: SigningKey[]; realmId: string; components: KeyComponent[] }> {
  const R = `/${realm}`;
  const [response, components, rep] = await Promise.all([
    admin.call<KeysResponse>('GET', `${R}/keys`),
    admin.call<KeyComponent[]>('GET', `${R}/components?type=${encodeURIComponent('org.keycloak.keys.KeyProvider')}`),
    admin.call<{ id: string }>('GET', R),
  ]);
  return { keys: readKeys(response, components), realmId: rep.id, components };
}

export async function signingKeys(admin: Admin, realm: string): Promise<SigningKey[]> {
  return (await load(admin, realm)).keys;
}

function fail(r: Refusal): never {
  throw new Error(r.reason);
}

/** A new RS256 key (2048 bits) one below the signing key's priority. */
export async function addKey(admin: Admin, realm: string, now = new Date()): Promise<SigningKey> {
  const { keys, realmId } = await load(admin, realm);
  const plan = planAdd(keys, now);
  if (!plan.ok) fail(plan);
  await admin.create(`/${realm}/components`, {
    name: plan.name,
    providerId: 'rsa-generated',
    providerType: 'org.keycloak.keys.KeyProvider',
    parentId: realmId,
    config: { priority: [String(plan.priority)], algorithm: ['RS256'], keySize: ['2048'], active: ['true'], enabled: ['true'] },
  });
  const added = (await signingKeys(admin, realm)).find((k) => k.name === plan.name);
  if (!added) throw new Error(`${plan.name} was created but Keycloak does not list it`);
  return added;
}

async function updateComponent(admin: Admin, realm: string, id: string, change: (c: KeyComponent) => KeyComponent): Promise<void> {
  // GET by id gives the config without the private key, and a PUT without it keeps the key (kid unchanged).
  const current = await admin.call<KeyComponent>('GET', `/${realm}/components/${id}`);
  await admin.call('PUT', `/${realm}/components/${id}`, change(current));
}

/** The waiting key signs (the old signing key's priority); the old one turns passive and gets the time in its name. */
export async function promoteKey(admin: Admin, realm: string, options: { now?: Date; emergency?: boolean } = {}): Promise<{ promoted: SigningKey; demoted: SigningKey }> {
  const now = options.now ?? new Date();
  const plan = planPromote(await signingKeys(admin, realm), now, options.emergency);
  if (!plan.ok) fail(plan);
  // A passive key never signs, so once the old one is passive the waiting key (the only other active one) signs; it
  // then takes the old key's priority, so that the next `add` lands below it again.
  await updateComponent(admin, realm, plan.demote.id, (c) => ({ ...c, name: plan.demoteName, config: { ...c.config, active: ['false'] } }));
  await updateComponent(admin, realm, plan.promote.id, (c) => ({ ...c, config: { ...c.config, priority: [String(plan.priority)] } }));
  const keys = await signingKeys(admin, realm);
  const promoted = keys.find((k) => k.id === plan.promote.id);
  const demoted = keys.find((k) => k.id === plan.demote.id);
  if (promoted?.state !== 'signing' || demoted?.state !== 'passive') throw new Error('Keycloak did not take the change; run keys status');
  return { promoted, demoted };
}

/** Deletes the passive keys whose window has passed (all passive keys with `emergency`). */
export async function retireKeys(admin: Admin, realm: string, options: { now?: Date; emergency?: boolean } = {}): Promise<{ removed: SigningKey[]; kept: { key: SigningKey; reason: string }[] }> {
  const plan = planRetire(await signingKeys(admin, realm), options.now ?? new Date(), options.emergency);
  if (!plan.ok) fail(plan);
  for (const k of plan.remove) await admin.call('DELETE', `/${realm}/components/${k.id}`);
  return { removed: plan.remove, kept: plan.keep };
}

/** One line per key for `keys status`. */
export function describeKey(k: SigningKey, now: Date): string {
  const age = k.createdAt ? `, added ${duration(now.getTime() - k.createdAt.getTime())} ago` : '';
  const passive = k.passiveSince ? `, passive for ${duration(now.getTime() - k.passiveSince.getTime())}` : '';
  return `${k.state.padEnd(8)} ${k.name} kid=${k.kid} priority=${k.priority}${age}${passive}`;
}
