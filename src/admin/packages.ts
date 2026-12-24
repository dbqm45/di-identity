/**
 * The suite's packages and the applications that make no sense alone (decision DS2 and `docs/pakiety-suity.md` in
 * dbqm45/pdi; docs/plan-admin-console-packages.md). Pure rules: which applications an organization may turn on or
 * off in the admin console, given what is on. Every application keeps working on its own; this only stops the console
 * from offering an application whose purpose is another one that is off.
 */

/** An application that needs at least one of `anyOf` to be on in the organization. */
export interface Requirement {
  app: string;
  anyOf: string[];
  why: string;
}

export interface SuitePackage {
  name: string;
  apps: string[];
  why: string;
}

/**
 * Only applications that are clients of keycloak/suite.json today. DI Team (needs DI Agent Factory and DI Decision)
 * and DI Assistant (needs two applications with data) join here when they become clients.
 */
export const REQUIREMENTS: Requirement[] = [
  { app: 'di-channels', anyOf: ['di-definition', 'di-decision'], why: 'DI Channels is a window to DI Definition or DI Decision in Slack.' },
];

/**
 * The packages as offered (docs/pakiety-suity.md). Some members are not clients of DI Identity (yet): DI Agent Factory
 * runs in each repository's CI, DI Team and DI Assistant are planned. The console cannot
 * turn those on or off and shows them as such (`OUTSIDE`).
 */
export const PACKAGES: SuitePackage[] = [
  { name: 'Release', apps: ['di-release', 'di-release-control'], why: 'Deployments and flags: "deployed, hidden" told apart from "released to users".' },
  { name: 'Definition', apps: ['di-definition', 'di-channels'], why: 'Questions about stories from Slack; DI Channels makes no sense without DI Definition.' },
  { name: 'Agentic delivery', apps: ['di-agent-factory', 'di-decision', 'di-team'], why: 'Agents work, people approve the gates, the board shows the state.' },
  { name: 'Quality gate', apps: ['di-quality', 'di-decision'], why: 'Test results as evidence at a gate.' },
];

/** Package members that are not clients of DI Identity, with a note on why the console cannot turn them on or off. */
export const OUTSIDE: Record<string, { name: string; note: string }> = {
  'di-agent-factory': { name: 'DI Agent Factory', note: 'runs in each repository\'s CI' },
  'di-team': { name: 'DI Team', note: 'planned' },
};

/** The console itself: never turned off, or nobody could turn anything back on. */
export const ALWAYS_ON = new Set(['di-admin']);

/**
 * What an organization has on: every application unless turned off (an organization with no choice yet has all), and
 * never one `unavailable` to it (`unavailableIn`).
 */
export function appsOn(all: string[], off: Iterable<string>, unavailable: Iterable<string> = []): Set<string> {
  const o = new Set([...off, ...unavailable]);
  return new Set(all.filter((a) => ALWAYS_ON.has(a) || !o.has(a)));
}

const ALIAS = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/**
 * SUITE_ORGANIZATION: the one organization the applications marked `singleOrganization` serve (step 4 of
 * docs/plan-administrator-firmy.md, D2). Unset or empty: none is marked off anywhere, as before the step.
 */
export function suiteOrganizationOf(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.SUITE_ORGANIZATION?.trim();
  if (!value) return undefined;
  if (!ALIAS.test(value)) throw new Error('SUITE_ORGANIZATION must be an organization alias (lowercase letters, digits, dot, dash, underscore)');
  return value;
}

/**
 * The applications an organization cannot use yet, each with why (D2, D3). An application marked `singleOrganization`
 * in keycloak/suite.json serves only `suiteOrganization`; one that needs some of them (REQUIREMENTS) is unavailable
 * with them when none of what it needs is left. Without `suiteOrganization`, and in it, nothing is unavailable. The
 * console (ALWAYS_ON) never is.
 */
export function unavailableIn(
  org: string, apps: { clientId: string; singleOrganization?: boolean }[], suiteOrganization: string | undefined, names: (id: string) => string,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!suiteOrganization || org === suiteOrganization) return out;
  for (const a of apps) {
    if (a.singleOrganization && !ALWAYS_ON.has(a.clientId)) out.set(a.clientId, `${names(a.clientId)} serves one organization of this suite for now; it is not available to ${org} yet.`);
  }
  const known = new Set(apps.map((a) => a.clientId));
  for (let changed = true; changed;) {
    changed = false;
    for (const r of REQUIREMENTS) {
      if (!known.has(r.app) || out.has(r.app) || ALWAYS_ON.has(r.app) || !r.anyOf.every((a) => out.has(a) || !known.has(a))) continue;
      const neither = r.anyOf.length === 2 ? 'neither is' : 'none of them is';
      out.set(r.app, `${names(r.app)} needs ${r.anyOf.map(names).join(' or ')}, and ${neither} available to ${org} yet. ${r.why}`);
      changed = true;
    }
  }
  return out;
}

const requirementOf = (app: string) => REQUIREMENTS.find((r) => r.app === app);

/**
 * Why `app` cannot be turned on, or null. `names` turns client ids into names for the message.
 * @param on what the organization has on now
 */
export function cannotTurnOn(app: string, on: Set<string>, names: (id: string) => string): string | null {
  const req = requirementOf(app);
  if (!req || req.anyOf.some((a) => on.has(a))) return null;
  return `${names(app)} needs ${req.anyOf.map(names).join(' or ')} to be on first. ${req.why}`;
}

/**
 * Why `app` cannot be turned off, or null.
 * @param holders people and agents of the organization holding any of its roles (realm roles: they would still sign in)
 */
export function cannotTurnOff(app: string, on: Set<string>, holders: { people: number; agents: number }, names: (id: string) => string): string | null {
  if (ALWAYS_ON.has(app)) return `${names(app)} is this console; it cannot be turned off.`;
  const stranded = REQUIREMENTS.filter((r) => on.has(r.app) && r.anyOf.includes(app) && !r.anyOf.some((a) => a !== app && on.has(a)));
  if (stranded.length) return `${stranded.map((r) => names(r.app)).join(' and ')} would be left without ${names(app)}: turn ${stranded.length > 1 ? 'them' : 'it'} off first.`;
  if (holders.people || holders.agents) {
    const parts = [holders.people && `${holders.people} ${holders.people === 1 ? 'person' : 'people'}`, holders.agents && `${holders.agents} ${holders.agents === 1 ? 'agent' : 'agents'}`].filter(Boolean);
    return `${parts.join(' and ')} of this organization still hold a role in ${names(app)}; take those roles away first, or they could still sign in to it.`;
  }
  return null;
}

/** A role `<client>:<role>` of an application that is off in the organization. */
export const roleOfOffApp = (role: string, on: Set<string>): boolean => !on.has(role.split(':')[0] ?? '');

/** The packages, each with its members on and off in the organization, and those outside the console. */
export function packagesIn(on: Set<string>, known: Set<string>): { pkg: SuitePackage; on: string[]; off: string[]; outside: string[] }[] {
  return PACKAGES.map((pkg) => {
    const apps = pkg.apps.filter((a) => known.has(a));
    return { pkg, on: apps.filter((a) => on.has(a)), off: apps.filter((a) => !on.has(a)), outside: pkg.apps.filter((a) => !known.has(a)) };
  });
}
