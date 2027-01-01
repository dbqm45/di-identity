/**
 * Administration of the suite realm until Admin Console (AC1) exists. Runs on the host next to Keycloak, against its
 * internal address; the admin API is not public.
 *
 *   npm run identity -- configure
 *   npm run identity -- secrets --env-file <path>                 # client secrets into an env file (never printed)
 *   npm run identity -- org create <alias> "<name>" [<domain>]
 *   npm run identity -- org add-member <alias> <e-mail | user name | sub>
 *   npm run identity -- org invite-admin <alias>                 # one-time link for the first administrator (7 days)
 *   npm run identity -- org freeze <alias> --dry-run | --confirm <alias> [--operator <name>]   # deleting an organization, 1/2
 *   npm run identity -- org delete <alias> --dry-run | --confirm <alias> [--operator <name>] [--counts <json>]   # 2/2, after the apps
 *   npm run identity -- org unblock <alias> --dry-run | --confirm <alias> [--operator <name>]  # a deleted organization's alias freed
 *   npm run identity -- role grant <client>:<role> <e-mail | user name | sub> --org <alias>   # e.g. di-release-control:admin
 *   npm run identity -- role revoke <client>:<role> <e-mail | user name | sub> --org <alias>  # in that organization only
 *   npm run identity -- roles migrate [apply]        # realm-wide roles → each organization's role groups (dry run without apply)
 *   npm run identity -- agent create <persona> --org <alias> --owner <sub> --purpose "<text>" --key <public.jwk.json> [--role di-decision:viewer ...]
 *   npm run identity -- agent list --org <alias>
 *   npm run identity -- agent disable <client-id> | agent enable <client-id>
 *   npm run identity -- agent disable-all --org <alias>          # kill switch of the organization (AN6)
 *   npm run identity -- keys status                              # the realm's RS256 signing keys and the next step
 *   npm run identity -- keys add                                 # a new key in the JWKS, not signing yet
 *   npm run identity -- keys promote [--emergency]               # ≥ 60 min after add: the new key signs
 *   npm run identity -- keys retire [--emergency]                # ≥ 24 h after promote: passive keys deleted
 *
 * Environment: KEYCLOAK_URL (internal, e.g. http://keycloak:8080), KEYCLOAK_ADMIN_USERNAME, KEYCLOAK_ADMIN_PASSWORD;
 * for configure also GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and REDIRECT_<CLIENT_ID> (see .env.example); for
 * org invite-admin also DATABASE_URL, DATABASE_SSL (the service's database) and ADMIN_PUBLIC_URL (the console's address);
 * for org create, freeze, delete and unblock also DATABASE_URL and DATABASE_SSL (the blocked aliases), and for freeze,
 * delete and unblock SUITE_ORGANIZATION (the default organization, which they refuse). Deleting an organization:
 * dbqm45/pdi docs/plan-usuwanie-organizacji.md.
 */
import { readFileSync } from 'node:fs';
import { keycloakAdmin } from './keycloak/admin.ts';
import { createAgent, createOrganization, disableOrganizationAgents, listAgents, organizationByAlias, setAgentEnabled } from './keycloak/agents.ts';
import {
  assertAgentOrganizationOn, assertNotBlocked, assertOrganizationOn, deleteOrganization, freezeOrganization, parseAppCounts, unblockOrganization, type Outcome, type RemovalMode,
} from './keycloak/organization-removal.ts';
import { postgresRemovalStore } from './admin/removals.ts';
import { suiteOrganizationOf } from './admin/packages.ts';
import { inviteFirstAdmin } from './admin/owner-invitation.ts';
import { postgresAdminStore } from './admin/store.ts';
import { createPool } from './db/pool.ts';
import { configure, loadSuite } from './keycloak/configure.ts';
import { ensureModelScope, modelScopeName } from './keycloak/model-scopes.ts';
import { addMember } from './keycloak/people.ts';
import { grantOrgRole, revokeOrgRole } from './keycloak/org-roles.ts';
import { migrateRoles } from './keycloak/migrate-roles.ts';
import { clientSecrets, writeEnvFile } from './keycloak/secrets.ts';
import { addKey, describeKey, EMERGENCY_PROMOTE, EMERGENCY_RETIRE, nextStep, promoteKey, retireKeys, signingKeys } from './keycloak/signing-keys.ts';

const need = (name: string): string => {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

/** Switches: options without a value. */
const SWITCHES = new Set(['--dry-run']);

function options(args: string[]): { positional: string[]; flags: Map<string, string[]> } {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (SWITCHES.has(a)) flags.set(a.slice(2), ['']);
    else if (a.startsWith('--')) {
      const value = args[++i];
      if (value === undefined) throw new Error(`${a} needs a value`);
      flags.set(a.slice(2), [...(flags.get(a.slice(2)) ?? []), value]);
    } else positional.push(a);
  }
  return { positional, flags };
}

async function main(argv: string[]): Promise<void> {
  const suite = loadSuite();
  const admin = keycloakAdmin({ url: need('KEYCLOAK_URL'), username: need('KEYCLOAK_ADMIN_USERNAME'), password: need('KEYCLOAK_ADMIN_PASSWORD') });
  const [area, action, ...rest] = argv;
  if (area === 'keys') {
    // Changing the signing key (docs/plan-zmiana-klucza.md): `--emergency` is a switch, not an option with a value.
    const emergency = rest.includes('--emergency');
    const unknown = rest.filter((a) => a !== '--emergency');
    if (unknown.length || (emergency && action !== 'promote' && action !== 'retire')) throw new Error('usage: keys status | add | promote [--emergency] | retire [--emergency]');
    const show = async () => {
      const now = new Date();
      const keys = await signingKeys(admin, suite.realm);
      for (const k of keys) console.log(`  ${describeKey(k, now)}`);
      console.log(`  ${nextStep(keys, now)}`);
    };
    if (action === 'status') return show();
    if (action === 'add') {
      const k = await addKey(admin, suite.realm);
      console.log(`✓ added ${k.name} (kid ${k.kid}): in the JWKS, not signing yet`);
      return show();
    }
    if (action === 'promote') {
      if (emergency) console.log(`! ${EMERGENCY_PROMOTE}`);
      const { promoted, demoted } = await promoteKey(admin, suite.realm, { emergency });
      console.log(`✓ ${promoted.name} (kid ${promoted.kid}) signs; ${demoted.name} is passive and stays in the JWKS`);
      return show();
    }
    if (action === 'retire') {
      if (emergency) console.log(`! ${EMERGENCY_RETIRE}`);
      const { removed, kept } = await retireKeys(admin, suite.realm, { emergency });
      for (const k of removed) console.log(`✓ removed ${k.name} (kid ${k.kid})`);
      for (const { key, reason } of kept) console.log(`  kept ${key.name}: ${reason}`);
      return show();
    }
    throw new Error('usage: keys status | add | promote [--emergency] | retire [--emergency]');
  }
  const { positional, flags } = options(rest);
  const flag = (name: string): string => {
    const v = flags.get(name)?.[0];
    if (!v) throw new Error(`--${name} is required`);
    return v;
  };

  if (area === 'configure') {
    await configure(admin, suite, process.env, (line) => console.log(`✓ ${line}`));
    return;
  }
  if (area === 'secrets') {
    const file = options(argv.slice(1)).flags.get('env-file')?.[0];
    if (!file) throw new Error('usage: secrets --env-file <path>');
    const secrets = await clientSecrets(admin, suite);
    writeEnvFile(file, secrets);
    console.log(`✓ ${secrets.size} client secrets written to ${file} (${[...secrets.keys()].join(', ')})`);
    return;
  }
  const database = () => createPool({ databaseUrl: need('DATABASE_URL'), databaseSsl: process.env.DATABASE_SSL !== 'false' });

  if (area === 'org' && (action === 'freeze' || action === 'delete' || action === 'unblock')) {
    // Deleting an organization (dbqm45/pdi docs/plan-usuwanie-organizacji.md): only here, never through a route.
    const [alias] = positional;
    const usage = `usage: org ${action} <alias> --dry-run | --confirm <alias> [--operator <name>]${action === 'delete' ? ' [--counts <json>]' : ''}`;
    const dryRun = flags.has('dry-run');
    const confirm = flags.get('confirm')?.[0];
    if (!alias || dryRun === Boolean(confirm)) throw new Error(usage);
    const mode: RemovalMode = dryRun
      ? { dryRun: true }
      : { confirm: confirm!, operator: flags.get('operator')?.[0] ?? (process.env.SUDO_USER || process.env.USER || 'operator') };
    const counts = action === 'delete' && flags.has('counts') ? parseAppCounts(flags.get('counts')![0]!) : {};
    const pool = database();
    try {
      const deps = { admin, suite, store: postgresRemovalStore(pool), defaultOrganization: suiteOrganizationOf(process.env) ?? '' };
      const outcome: Outcome<object> = action === 'freeze'
        ? await freezeOrganization(deps, alias, mode)
        : action === 'delete' ? await deleteOrganization(deps, alias, mode, counts) : await unblockOrganization(deps, alias, mode);
      if (outcome.nothingToDo) console.log(`✓ organization ${alias} is already deleted; nothing to do`);
      else console.log(`${outcome.dryRun ? '· dry run, nothing changed:' : '✓'} org ${action} ${alias} ${JSON.stringify(outcome.counts)}`);
      if (!outcome.dryRun && action === 'freeze') console.log(`  Next: each application's deletion, then org delete ${alias} --confirm ${alias}.`);
      if (!outcome.dryRun && action === 'unblock') console.log(`  org create ${alias} … makes it from nothing; nothing of the deleted one comes back.`);
    } finally {
      await pool.end();
    }
    return;
  }
  if (area === 'org' && action === 'create') {
    const [alias, name, domain] = positional;
    if (!alias || !name) throw new Error('usage: org create <alias> "<name>" [<domain>]');
    const pool = database();
    try {
      await assertNotBlocked(postgresRemovalStore(pool), alias);
    } finally {
      await pool.end();
    }
    await createOrganization(admin, { realm: suite.realm, alias, name, ...(domain ? { domain } : {}) });
    // Its scope for tokens to its model gateway (step 8a of docs/plan-model-wielu-firm.md); configure makes it too.
    await ensureModelScope(admin, suite, alias);
    console.log(`✓ organization ${alias} created (model gateway scope ${modelScopeName(alias)})`);
    return;
  }
  if (area === 'org' && action === 'add-member') {
    const [alias, who] = positional;
    if (!alias || !who) throw new Error('usage: org add-member <alias> <e-mail | user name | sub>');
    await assertOrganizationOn(admin, suite.realm, alias);
    const added = await addMember(admin, { realm: suite.realm, organization: alias, who });
    console.log(added ? `✓ ${who} added to ${alias}` : `✓ ${who} already is a member of ${alias}`);
    return;
  }
  if (area === 'org' && action === 'invite-admin') {
    // Step 7 of docs/plan-administrator-firmy.md: the person signs in once and is the organization's administrator.
    const [alias] = positional;
    if (!alias) throw new Error('usage: org invite-admin <alias>');
    const pool = database();
    try {
      await assertNotBlocked(postgresRemovalStore(pool), alias);
      const made = await inviteFirstAdmin({
        store: postgresAdminStore(pool),
        organization: alias,
        publicUrl: process.env.ADMIN_PUBLIC_URL,
        organizationExists: (a) => organizationByAlias(admin, suite.realm, a),
      });
      // The link is shown only here, once, like the console's own invitation links; it is not kept anywhere.
      console.log(`✓ invitation for the first administrator of ${alias} (di-admin:admin), one use, until ${made.expiresAt.toISOString()}:`);
      console.log(made.link);
      console.log('  Send it to that person. Anyone else signing in with it becomes the administrator; an administrator of the organization can revoke it under Invitations.');
    } finally {
      await pool.end();
    }
    return;
  }
  if (area === 'role' && (action === 'grant' || action === 'revoke')) {
    const [role, who] = positional;
    if (!role || !who) throw new Error(`usage: role ${action} <client>:<role> <e-mail | user name | sub> --org <alias>`);
    // Roles per organization (docs/plan-role-per-organizacja.md): a role holds in one organization only.
    const organization = flag('org');
    if (action === 'grant') await assertOrganizationOn(admin, suite.realm, organization);
    await (action === 'grant' ? grantOrgRole : revokeOrgRole)(admin, { realm: suite.realm, organization, role, who });
    console.log(action === 'grant' ? `✓ ${role} granted to ${who} in ${organization}` : `✓ ${role} revoked from ${who} in ${organization}`);
    return;
  }
  if (area === 'roles' && action === 'migrate') {
    // Step 5 of docs/plan-role-per-organizacja.md; a dry run unless `apply` is given.
    const apply = positional[0] === 'apply';
    const products = Object.fromEntries(suite.clients.filter((c) => c.clientId !== 'di-identity').map((c) => [c.clientId, c.roles]));
    const report = await migrateRoles(admin, { realm: suite.realm, products, apply });
    for (const m of report.moves) console.log(`${apply ? '✓' : '·'} ${m.username}: ${m.role} → ${m.organizations.join(', ')}`);
    for (const m of report.orphans) console.log(`! ${m.username}: ${m.role} kept realm-wide (in no organization)`);
    if (report.review.length) console.log(`Review (roles now in several organizations): ${report.review.join(', ')}`);
    console.log(report.moves.length ? (apply ? `✓ ${report.moves.length} role(s) moved` : `${report.moves.length} role(s) to move; run again with apply`) : '✓ nothing to move');
    return;
  }
  if (area === 'agent' && action === 'create') {
    const [persona] = positional;
    if (!persona) throw new Error('usage: agent create <persona> --org … --owner … --purpose … --key …');
    await assertOrganizationOn(admin, suite.realm, flag('org'));
    const agent = await createAgent(admin, {
      realm: suite.realm,
      persona,
      organization: flag('org'),
      owner: flag('owner'),
      purpose: flag('purpose'),
      publicJwk: JSON.parse(readFileSync(flag('key'), 'utf8')),
      roles: flags.get('role') ?? [],
      tokenSeconds: suite.agentTokenSeconds,
    });
    console.log(`✓ agent ${agent.clientId} created (sub ${agent.sub}, review by ${agent.reviewBy})`);
    return;
  }
  if (area === 'agent' && action === 'list') {
    for (const a of await listAgents(admin, suite.realm, flag('org'))) {
      console.log(`${a.enabled ? 'on ' : 'off'}  ${a.clientId}  owner ${a.owner}  review by ${a.reviewBy}`);
    }
    return;
  }
  if (area === 'agent' && (action === 'disable' || action === 'enable')) {
    const [clientId] = positional;
    if (!clientId) throw new Error(`usage: agent ${action} <client-id>`);
    if (action === 'enable') await assertAgentOrganizationOn(admin, suite.realm, clientId);
    await setAgentEnabled(admin, suite.realm, clientId, action === 'enable');
    console.log(`✓ agent ${clientId} ${action}d`);
    return;
  }
  if (area === 'agent' && action === 'disable-all') {
    const off = await disableOrganizationAgents(admin, suite.realm, flag('org'));
    console.log(off.length ? `✓ turned off: ${off.join(', ')}` : '✓ no agent was on');
    return;
  }
  throw new Error('unknown command; see the top of src/cli.ts');
}

main(process.argv.slice(2)).catch((err: unknown) => {
  console.error(`✗ ${(err as Error).message}`);
  process.exitCode = 1;
});
