import type { SuiteConfig } from '../keycloak/configure.ts';

/**
 * The suite's applications as the admin console shows them (AC2 step 1, docs/plan-admin-console-ac2.md): what
 * di-identity knows about each product client of keycloak/suite.json, and where its own settings are. Built once at
 * start from the file and the environment; never from a request. The console holds no secret or connection state of
 * another application: signing secrets, tokens and connections stay in each application.
 */
export type SettingsLink =
  | { kind: 'link'; url: string; note?: string }
  /** The address is not configured (or not https): `variable` names the setting. */
  | { kind: 'unset'; variable: string; note?: string }
  /** The application has no settings page to link to; `note` says where its settings are. */
  | { kind: 'none'; note: string }
  /** The admin console itself. */
  | { kind: 'self' };

export interface ServiceConnection {
  /** The application whose service account holds the role. */
  client: string;
  clientName: string;
  /** The application the role belongs to. */
  target: string;
  targetName: string;
  role: string;
  why: string;
}

export interface Application {
  clientId: string;
  name: string;
  description: string;
  roles: string[];
  /** Serves only SUITE_ORGANIZATION for now (`singleOrganization` in suite.json, D2). */
  singleOrganization: boolean;
  /** Public clients that sign people in for this application (their tokens carry only its roles). */
  alsoVia: { clientId: string; name: string; description: string }[];
  /** The client whose token the application shows an organization's model gateway (AN14), if it has one. */
  modelClient?: string;
  settings: SettingsLink;
  /** The application's own address for the console's app switcher: its APP_URL_… when it has a web page there, else null. */
  url: string | null;
  /** Service connections through DI Identity: what this application may read elsewhere, and who reads from it. */
  reads: ServiceConnection[];
  readBy: ServiceConnection[];
}

/** Where each application keeps its settings, relative to its base address (APP_URL_<CLIENT_ID>). */
const SETTINGS: Record<string, { path: string; note?: string } | { none: string } | { self: true }> = {
  'di-release': { path: '/', note: 'Settings belong to a ShipScope workspace: open the workspace, then Settings.' },
  'di-release-control': { path: '/settings' },
  'di-definition': { path: '/#/settings' },
  'di-decision': { none: "DI Decision's console has its own address (DECIDE_DOMAIN in di-deploy) or runs on a person's own computer; its settings are in its configuration." },
  'di-channels': { none: 'DI Channels has no settings page: it is set up in the Slack app and in its own configuration.' },
  'di-admin': { self: true },
};

/** The variable with an application's base address, e.g. APP_URL_DI_RELEASE (the same naming as REDIRECT_…). */
export const appUrlVariable = (clientId: string): string => `APP_URL_${clientId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A base address that may become a link: https, or http only on localhost; no user or password, query or fragment. */
export function safeBaseUrl(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const https = url.protocol === 'https:';
  if (!https && !(url.protocol === 'http:' && LOCAL.has(url.hostname))) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Where an application's own settings are: a link only from APP_URL_<CLIENT_ID> (never from a request). */
export function settingsOf(clientId: string, env: NodeJS.ProcessEnv): SettingsLink {
  const known = SETTINGS[clientId] ?? { path: '/' };
  if ('self' in known) return { kind: 'self' };
  if ('none' in known) return { kind: 'none', note: known.none };
  const variable = appUrlVariable(clientId);
  const base = safeBaseUrl(env[variable]);
  const note = known.note ? { note: known.note } : {};
  return base ? { kind: 'link', url: `${base}${known.path}`, ...note } : { kind: 'unset', variable, ...note };
}

/**
 * Applications whose APP_URL_… is not a web page: DI Decision's is its event receiver (the signed routes the console
 * asks), DI Channels lives in Slack. A page of theirs comes only from PAGE_URL_<CLIENT_ID>.
 */
const NOT_A_PAGE = new Set(['di-decision', 'di-channels']);

/** The variable with an application's page address when it differs from APP_URL_…, e.g. PAGE_URL_DI_DECISION (its console). */
export const pageUrlVariable = (clientId: string): string => `PAGE_URL_${clientId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

/** An application's web address for the app switcher: PAGE_URL_… when set, else APP_URL_… where that is a page. */
export function appUrlOf(clientId: string, env: NodeJS.ProcessEnv): string | null {
  const known = SETTINGS[clientId] ?? { path: '/' };
  if ('self' in known) return '/admin';
  const page = safeBaseUrl(env[pageUrlVariable(clientId)]);
  if (page) return `${page}/`;
  if (NOT_A_PAGE.has(clientId)) return null;
  const base = safeBaseUrl(env[appUrlVariable(clientId)]);
  return base ? `${base}/` : null;
}

/** The product clients of the suite (never di-identity itself), with their service connections and settings links. */
export function suiteApplications(suite: SuiteConfig, env: NodeJS.ProcessEnv, self = 'di-identity'): Application[] {
  const nameOf = (clientId: string) => suite.clients.find((c) => c.clientId === clientId)?.name ?? clientId;
  const connections: ServiceConnection[] = (suite.serviceRoles ?? []).flatMap((s) =>
    s.roles.map((spec) => {
      const [target = '', role = ''] = spec.split(':');
      return { client: s.client, clientName: nameOf(s.client), target, targetName: nameOf(target), role, why: s.why ?? '' };
    }),
  );
  return suite.clients
    .filter((c) => c.clientId !== self)
    .map((c) => ({
      clientId: c.clientId,
      name: c.name,
      description: c.description ?? '',
      roles: [...c.roles],
      singleOrganization: c.singleOrganization === true,
      alsoVia: (suite.publicClients ?? []).filter((p) => p.audience === c.clientId).map((p) => ({ clientId: p.clientId, name: p.name, description: p.description ?? '' })),
      ...((suite.modelClients ?? []).find((m) => m.app === c.clientId) && { modelClient: suite.modelClients!.find((m) => m.app === c.clientId)!.clientId }),
      settings: settingsOf(c.clientId, env),
      url: appUrlOf(c.clientId, env),
      reads: connections.filter((x) => x.client === c.clientId),
      readBy: connections.filter((x) => x.target === c.clientId),
    }));
}
