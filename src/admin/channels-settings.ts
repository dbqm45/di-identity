import { appUrlVariable, safeBaseUrl } from './apps.ts';
import { MIN_SECRET_LENGTH } from './connection-states.ts';
import { signedRequest, signedStateClient, type SignedOptions, type StateClient } from './signed-state.ts';

/**
 * AC4 (docs/plan-admin-console-ac4.md): DI Channels' notification rules, read and changed from the console through
 * DI Channels' API (contract 0.37.0, `contract/channels-settings.schema.json`). DI Channels owns them; the console
 * keeps no copy. The console asks only with both `APP_URL_DI_CHANNELS` (https, http only on localhost) and
 * `CHANNELS_ADMIN_SECRET_DI_CHANNELS` (at least 32 characters, not the connections secret; the same value as
 * `SUITE_ADMIN_SECRET` in DI Channels). Who may change them is decided here (di-admin:admin and di-channels:admin in
 * the organization); DI Channels trusts the signature and the author it names.
 */
export const CHANNELS_SETTINGS_PATH = '/api/suite/channels-settings';
export const CHANNELS_APP = 'di-channels';
export const CHANNELS_SECRET_VARIABLE = 'CHANNELS_ADMIN_SECRET_DI_CHANNELS';
export const FIELDS = ['quiet_hours', 'approver', 'watch', 'suggestions'] as const;
export type Field = (typeof FIELDS)[number];

export interface Person {
  name: string;
  id: string;
}
export interface QuietHours {
  from: number;
  until: number;
  weekends: boolean;
  time_zone: string;
}
export interface ChannelsSettings {
  updated_at?: string;
  quiet_hours?: QuietHours;
  approver?: Person | null;
  watch?: string[];
  suggestions?: { problems: boolean; decisions: boolean };
}
export interface ChannelsState {
  organization: string;
  settings: ChannelsSettings;
  managed: Field[];
  editable: boolean;
  reason?: string;
  slack: {
    state: 'connected' | 'expired' | 'error' | 'unknown';
    team?: string;
    missing_scopes: string[];
    /** Contract 0.43.0: the workspace comes from DI Channels' environment or was connected from this console. */
    source?: 'env' | 'console';
    connected_at?: string;
    connected_by?: Person;
  };
  history: { at: string; by: string; what: string }[];
}
export type ChannelsUpdate = { settings: Omit<ChannelsSettings, 'updated_at'>; base: string | null; by: Person; what: string };

/** Where DI Channels is and the secret the console shares with it, or why not (by variable name, never the value). */
export function channelsSettingsLink(env: NodeJS.ProcessEnv): { base: string; secret: string } | { skipped: string } | null {
  const secret = env[CHANNELS_SECRET_VARIABLE]?.trim();
  if (!secret) return null;
  const urlVar = appUrlVariable(CHANNELS_APP);
  const base = safeBaseUrl(env[urlVar]);
  if (secret.length < MIN_SECRET_LENGTH) return { skipped: `${CHANNELS_SECRET_VARIABLE} is shorter than ${MIN_SECRET_LENGTH} characters` };
  if (secret === env.CONNECTIONS_SECRET_DI_CHANNELS?.trim()) return { skipped: `${CHANNELS_SECRET_VARIABLE} must differ from CONNECTIONS_SECRET_DI_CHANNELS` };
  if (!base) return { skipped: `${CHANNELS_SECRET_VARIABLE} is set but ${urlVar} is not an https address (http only on localhost)` };
  return { base, secret };
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const extra = (o: Json, allowed: string[]) => Object.keys(o).find((k) => !allowed.includes(k));
const isText = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && [...v].length >= min && [...v].length <= max;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const ORG_ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const CHANNEL = /^C[A-Z0-9]{2,20}$/;
export const ZONE = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/;
const SCOPE = /^[a-z][a-z:.]{1,40}$/;
const hour = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 23;
const isPerson = (v: unknown): boolean => isObject(v) && extra(v, ['name', 'id']) === undefined && isText(v.name, 1, 120) && isText(v.id, 1, 255);

/** What breaks `$defs.settings` (the pinned schema's keywords): field names only, never a value. */
export function settingsProblems(value: unknown): string[] {
  if (!isObject(value)) return ['settings'];
  if (extra(value, ['updated_at', ...FIELDS]) !== undefined) return ['unexpected field in the settings'];
  const problems: string[] = [];
  if (value.updated_at !== undefined && !(typeof value.updated_at === 'string' && STAMP.test(value.updated_at))) problems.push('updated_at');
  const q = value.quiet_hours;
  if (q !== undefined) {
    const ok = isObject(q) && extra(q, ['from', 'until', 'weekends', 'time_zone']) === undefined && hour(q.from) && hour(q.until)
      && typeof q.weekends === 'boolean' && isText(q.time_zone, 1, 64) && ZONE.test(q.time_zone as string);
    if (!ok) problems.push('quiet_hours');
  }
  if (value.approver !== undefined && value.approver !== null && !isPerson(value.approver)) problems.push('approver');
  const w = value.watch;
  if (w !== undefined && !(Array.isArray(w) && w.length <= 20 && new Set(w).size === w.length && w.every((c) => typeof c === 'string' && CHANNEL.test(c)))) problems.push('watch');
  const s = value.suggestions;
  if (s !== undefined && !(isObject(s) && extra(s, ['problems', 'decisions']) === undefined && typeof s.problems === 'boolean' && typeof s.decisions === 'boolean')) problems.push('suggestions');
  return problems;
}

/** Checks DI Channels' answer against `$defs.state` and the organization asked. */
export function parseChannelsState(value: unknown, organization: string): { state: ChannelsState } | { problem: string } {
  if (!isObject(value)) return { problem: 'not an object' };
  if (extra(value, ['organization', 'settings', 'managed', 'editable', 'reason', 'slack', 'history']) !== undefined) return { problem: 'unexpected field' };
  if (typeof value.organization !== 'string' || !ORG_ALIAS.test(value.organization)) return { problem: 'organization' };
  if (value.organization !== organization) return { problem: 'the answer is for another organization' };
  if (settingsProblems(value.settings).length) return { problem: 'settings' };
  const managed = value.managed;
  if (!Array.isArray(managed) || new Set(managed).size !== managed.length || !managed.every((f) => (FIELDS as readonly unknown[]).includes(f))) return { problem: 'managed' };
  if (typeof value.editable !== 'boolean') return { problem: 'editable' };
  if (value.reason !== undefined && !isText(value.reason, 0, 300)) return { problem: 'reason' };
  const slack = value.slack;
  if (
    !isObject(slack) || extra(slack, ['state', 'team', 'missing_scopes', 'source', 'connected_at', 'connected_by']) !== undefined
    || !['connected', 'expired', 'error', 'unknown'].includes(slack.state as string)
    || (slack.team !== undefined && !isText(slack.team, 1, 120))
    || (slack.source !== undefined && slack.source !== 'env' && slack.source !== 'console')
    || (slack.connected_at !== undefined && !(typeof slack.connected_at === 'string' && STAMP.test(slack.connected_at)))
    || (slack.connected_by !== undefined && !isPerson(slack.connected_by))
    || !Array.isArray(slack.missing_scopes) || slack.missing_scopes.length > 30 || !slack.missing_scopes.every((s) => typeof s === 'string' && SCOPE.test(s))
  ) return { problem: 'slack' };
  const history = value.history;
  if (!Array.isArray(history) || history.length > 20) return { problem: 'history' };
  for (const h of history) {
    if (!isObject(h) || extra(h, ['at', 'by', 'what']) !== undefined || typeof h.at !== 'string' || !STAMP.test(h.at) || !isText(h.by, 1, 120) || !isText(h.what, 1, 300)) {
      return { problem: 'history' };
    }
  }
  return { state: value as unknown as ChannelsState };
}

/**
 * DI Channels answers 404 for an organization it does not serve: one with no Slack workspace connected (step 1 of
 * dbqm45/di-channels docs/plan-wielodostepnosc.md). The page then offers to connect one.
 */
export const NOT_SERVED = 'DI Channels has no Slack workspace for this organization';
export const SLACK_INSTALL_PATH = '/api/suite/slack-install';
const INSTALL_URL = /^https:\/\/slack\.com\/oauth\/v2\/authorize\?/;

/** Where the console sends the admin to install the app in Slack (`$defs.install`), valid until `expires_at`. */
export interface SlackInstall {
  organization: string;
  install_url: string;
  expires_at: string;
}
/** DI Channels' answer to connecting or disconnecting Slack: done, refused with its own short reason, or no usable answer. */
export type SlackAnswer<T> = { ok: T } | { refused: number; reason: string } | { unavailable: string };

export function parseInstall(value: unknown, organization: string): SlackInstall | null {
  if (!isObject(value) || extra(value, ['organization', 'install_url', 'expires_at']) !== undefined) return null;
  if (value.organization !== organization) return null;
  if (typeof value.install_url !== 'string' || value.install_url.length > 2000 || !INSTALL_URL.test(value.install_url)) return null;
  if (typeof value.expires_at !== 'string' || !STAMP.test(value.expires_at)) return null;
  return value as unknown as SlackInstall;
}

export interface ChannelsClient extends StateClient<ChannelsState, ChannelsUpdate> {
  /** POST: an install address for this organization, signed for the person (contract 0.43.0). */
  connectSlack(organization: string, by: Person): Promise<SlackAnswer<SlackInstall>>;
  /** DELETE: the workspace connected from the console is disconnected and its token revoked. */
  disconnectSlack(organization: string): Promise<SlackAnswer<true>>;
}

/** DI Channels' reason in a refusal (`{ error }`), kept only when it is a short plain text. */
const reasonOf = (value: unknown) => {
  const e = isObject(value) ? value.error : undefined;
  return typeof e === 'string' && e.length <= 300 && !/[<>]/.test(e) ? e : '';
};

export function channelsSettingsClient(options: SignedOptions): ChannelsClient {
  const state = signedStateClient<ChannelsState, ChannelsUpdate>(
    { path: CHANNELS_SETTINGS_PATH, app: 'DI Channels', notOffered: NOT_SERVED, parse: parseChannelsState },
    options,
  );
  const install = async <T>(method: 'POST' | 'DELETE', organization: string, body: string, done: (status: number, value: unknown) => T | null): Promise<SlackAnswer<T>> => {
    const got = await signedRequest(options, 'DI Channels', method, SLACK_INSTALL_PATH, organization, body);
    if ('unavailable' in got) return got;
    const ok = done(got.status, got.value);
    if (ok !== null) return { ok };
    if (got.status === 200 || got.status === 204) return { unavailable: 'invalid answer (install)' };
    if (got.status === 401) return { unavailable: 'signature refused' };
    return { refused: got.status, reason: reasonOf(got.value) };
  };
  return {
    ...state,
    connectSlack: (organization, by) =>
      install('POST', organization, JSON.stringify({ by }), (status, value) => (status === 200 ? parseInstall(value, organization) : null)),
    disconnectSlack: (organization) => install('DELETE', organization, '', (status) => (status === 204 ? true : null)),
  };
}

/** The time zones offered in the form (the browser's own list is not available without script); others typed by hand. */
export function timeZones(): string[] {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return ['Europe/Warsaw', 'Europe/London', 'UTC'];
  }
}

export function validTimeZone(zone: string): boolean {
  if (!ZONE.test(zone) || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
