import { settingsOf, type SettingsLink } from './apps.ts';

/**
 * The external tools the suite's applications read from, for the Connections page (step 1,
 * docs/plan-admin-console-connections.md). Each application owns its connections and works on its own (DS2 in
 * dbqm45/pdi docs/decyzje.md): the console stores nothing for an application, it only says which application uses
 * which tool, with what access, and links to the place in that application where the connection is changed. The
 * catalogue is static; links come only from APP_URL_<CLIENT_ID> (src/admin/apps.ts), never from a request.
 */
export interface ToolUse {
  /** The application's client id in keycloak/suite.json, or an id of its own for one without a client (DI Agent Factory). */
  app: string;
  appName: string;
  /** What the application uses the tool for. */
  purpose: string;
  /** How the application connects (its own account and token). */
  how: string;
  /** `write` only for the exceptions; everything else reads. */
  access: 'read' | 'write';
  /** For a write exception: what it writes. */
  writes?: string;
  /** Where in the application the connection is changed, e.g. "Open the workspace, then Settings → GitHub". */
  where?: string;
}

export interface Tool {
  id: string;
  name: string;
  /** Empty: no application of the suite reads it yet ("Not available"). */
  uses: ToolUse[];
}

/** A use of a tool with the link to the application's settings, built once at start. */
export interface ToolConnection extends ToolUse {
  manage: SettingsLink;
}

export interface ToolView {
  id: string;
  name: string;
  uses: ToolConnection[];
}

const RELEASE = { app: 'di-release', appName: 'DI Release' } as const;
const DEFINITION = { app: 'di-definition', appName: 'DI Definition' } as const;
const DEFINITION_ATLASSIAN = 'API token or Atlassian OAuth per installation (CI_CONNECT_MODE)';
const DEFINITION_ATLASSIAN_WHERE = 'Settings → Connect Atlassian (OAuth), else JIRA_API_TOKEN in its configuration';

/** Who uses which tool today (the table "Jak jest dziś" of the plan). */
export const TOOLS: Tool[] = [
  {
    id: 'github',
    name: 'GitHub',
    uses: [
      { ...RELEASE, purpose: 'Reads deployments, tags, releases and commits of the tracked repositories.', how: 'GitHub App installed per workspace, read-only tokens', access: 'read', where: 'Open the workspace, then Settings → GitHub' },
      {
        app: 'di-decision', appName: 'DI Decision', purpose: 'Runs the agent phases (tf) in GitHub Actions.', how: "A token in pdi's configuration (PDI_GITHUB_TOKEN)",
        access: 'write', writes: 'starts GitHub Actions runs',
      },
      { app: 'di-agent-factory', appName: 'DI Agent Factory', purpose: "Runs agent phases in each repository's CI.", how: "GitHub Actions of each repository", access: 'write', writes: 'pushes branches and opens pull requests' },
    ],
  },
  {
    id: 'jira',
    name: 'Jira',
    uses: [
      { ...RELEASE, purpose: 'Reads the issues of the chosen boards: status, sprint, release line.', how: 'Atlassian OAuth 2.0 (3LO) per workspace, sealed refresh token', access: 'read', where: 'Open the workspace, then Settings → Jira' },
      { ...DEFINITION, purpose: 'Reads the issues behind the stories it defines.', how: DEFINITION_ATLASSIAN, access: 'read', where: DEFINITION_ATLASSIAN_WHERE },
    ],
  },
  { id: 'confluence', name: 'Confluence', uses: [{ ...DEFINITION, purpose: 'Reads pages as context for the stories.', how: DEFINITION_ATLASSIAN, access: 'read', where: DEFINITION_ATLASSIAN_WHERE }] },
  { id: 'figma', name: 'Figma', uses: [{ ...DEFINITION, purpose: 'Reads designs linked to the stories.', how: 'A token per workspace', access: 'read', where: 'Settings of the workspace' }] },
  { id: 'openapi', name: 'OpenAPI (SwaggerHub)', uses: [{ ...DEFINITION, purpose: 'Reads OpenAPI files.', how: 'OpenAPI files from the repository', access: 'read' }] },
  {
    id: 'slack',
    name: 'Slack',
    uses: [{ app: 'di-channels', appName: 'DI Channels', purpose: 'Answers questions in Slack: reads commands and posts messages.', how: 'One Slack app of the suite, installed in each organization\'s workspace (Channels page of this console)', access: 'write', writes: 'posts messages' }],
  },
  { id: 'miro', name: 'Miro', uses: [] },
];

/** Where applications without a client in suite.json are set up. */
const NO_CLIENT: Record<string, SettingsLink> = {
  'di-agent-factory': { kind: 'none', note: "DI Agent Factory has no web app: it is set up in each repository's CI (workflow and its secrets)." },
};

/** The catalogue with each use's "Manage in …" link, only from APP_URL_<CLIENT_ID> (read once at start). */
export function suiteConnections(env: NodeJS.ProcessEnv, tools: Tool[] = TOOLS): ToolView[] {
  return tools.map((t) => ({ id: t.id, name: t.name, uses: t.uses.map((u) => ({ ...u, manage: NO_CLIENT[u.app] ?? settingsOf(u.app, env) })) }));
}

/** Tools used by more than one application, each with its own connection (Jira today): one consent to renew per application. */
export const connectedSeveralTimes = (tools: ToolView[]): ToolView[] => tools.filter((t) => new Set(t.uses.map((u) => u.app)).size > 1);

/** The uses that write to the tool; every other one only reads. */
export const writeExceptions = (tools: ToolView[]): { tool: ToolView; use: ToolConnection }[] =>
  tools.flatMap((tool) => tool.uses.filter((u) => u.access === 'write').map((use) => ({ tool, use })));

/** What a scope counts, as the suite contract names it (contract/connections-summary.schema.json). */
export type ScopeUnit = 'repositories' | 'boards' | 'projects' | 'spaces' | 'files' | 'apis' | 'workspaces' | 'channels';

/**
 * One connection as its application reports it in its signed summary (step 1b, `GET /api/suite/connections`, contract
 * 0.29.0 `connections-summary`): the state, the scope as counts (e.g. 12 repositories), who connected (a name), when,
 * the last fetch and a short error. Never a token.
 */
export interface ReportedConnection {
  kind: 'connected' | 'not_connected' | 'error' | 'expired';
  scope?: { count: number; unit: ScopeUnit };
  connectedBy?: string;
  connectedAt?: string;
  lastFetchAt?: string;
  error?: string;
  /** In how many places of the application (e.g. ShipScope workspaces) the connection exists for the organization. */
  places?: number;
}

/**
 * The live state of one application's connection to one tool:
 * - `unknown`: the console does not ask this application (no address or no connections secret configured);
 * - `unavailable`: it asked, and the answer failed or was not valid (`reason` is the console's own short text, never
 *   the application's body);
 * - `not_reported`: the application answered but does not report this tool;
 * - otherwise what the application reported.
 */
export type ConnectionState = { kind: 'unknown' } | { kind: 'unavailable'; reason: string } | { kind: 'not_reported' } | ReportedConnection;

/** A state the admin should look at: the last fetch failed, or the consent expired. */
export const needsAttention = (state: ConnectionState | undefined): boolean => state?.kind === 'error' || state?.kind === 'expired';

/** The seam step 1b fills: the states of an organization's connections, by `stateKey(app, tool)`. */
export type ConnectionStateSource = (organization: string) => Promise<Record<string, ConnectionState>>;

export const stateKey = (app: string, tool: string): string => `${app}:${tool}`;

/** No application reports its state, and the console asks none (no application configured, and the tests' default). */
export const statesNotReported: ConnectionStateSource = async () => ({});

/** A tool in the sidebar's Connected section: its state over every application that uses it. */
export interface ConnectedTool {
  id: string;
  name: string;
  /**
   * - `attention`: some application reports an error or an expired consent;
   * - `connected`: some application reports it connected, none needs attention;
   * - `not_connected`: none reports it connected and at least one says not connected;
   * - `unknown`: no application reports a state for it (not asked, not answering, or not reporting).
   */
  state: 'attention' | 'connected' | 'not_connected' | 'unknown';
}

/**
 * The sidebar's Connected section (docs/plan-admin-console-wyglad.md, step 4): every tool some application uses, with
 * one state over its applications' reported states. A tool no application uses is left out (the Connections page
 * says it is not available).
 */
export function connectedTools(tools: ToolView[], states: Record<string, ConnectionState>): ConnectedTool[] {
  return tools.filter((t) => t.uses.length).map((t) => {
    const kinds = t.uses.map((u) => states[stateKey(u.app, t.id)]?.kind ?? 'unknown');
    const state: ConnectedTool['state'] = kinds.some((k) => k === 'error' || k === 'expired') ? 'attention'
      : kinds.includes('connected') ? 'connected'
        : kinds.includes('not_connected') ? 'not_connected'
          : 'unknown';
    return { id: t.id, name: t.name, state };
  });
}
