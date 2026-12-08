import type { Application } from './apps.ts';
import { connectedSeveralTimes, needsAttention, stateKey, writeExceptions, type ConnectionState, type ReportedConnection, type ToolView } from './connections.ts';
import type { AgentView, OrgProvider, Person, RoleHolders } from './directory.ts';
import type { AdminEvent, AdminSession, Invitation } from './store.ts';
import type { ModelState, Person as ModelPerson, Rule } from './operating-model.ts';
import type { ChannelsState, Field as ChannelsField } from './channels-settings.ts';
import { ALWAYS_ON, OUTSIDE, REQUIREMENTS, packagesIn } from './packages.ts';

/**
 * Pages of the admin console: plain HTML from the server, no script (the CSP allows none), forms posting back with the
 * session's form token. Every value from Keycloak or the log is escaped.
 */
export const escape = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = `body{margin:0;font:15px/1.45 system-ui,sans-serif;background:#f4f6f9;color:#15202b}
header{display:flex;gap:18px;align-items:baseline;padding:12px 24px;background:#fff;border-bottom:1px solid #dde3ea}
header nav a{margin-right:14px;color:#444;text-decoration:none}header nav a.on{color:#2846b5;font-weight:600}
main{max-width:1100px;margin:0 auto;padding:16px 24px}table{border-collapse:collapse;width:100%;background:#fff}
td,th{border-bottom:1px solid #e5e9ef;padding:8px;text-align:left;vertical-align:top}form.inline{display:inline}
.role{display:inline-block;margin:2px 4px 2px 0;padding:1px 6px;border-radius:4px;background:#eef2ff}
.muted{color:#5b6573}.error{color:#a3261b}button{cursor:pointer}
section.app{background:#fff;border:1px solid #dde3ea;border-radius:6px;padding:4px 16px 12px;margin:14px 0}
section.app h2{margin:12px 0 4px}section.app h3{margin:12px 0 4px;font-size:15px}section.app table{width:auto;min-width:320px}
section.tool table{width:100%}.cards{display:flex;flex-wrap:wrap;gap:12px;margin:14px 0}
.card{flex:1 1 280px;background:#fff;border:1px solid #dde3ea;border-radius:6px;padding:4px 16px 8px}.card h2{margin:10px 0 4px;font-size:16px}
.state{font-weight:600}.toggle{margin:8px 0}.state-ok{color:#1d7a3a}.state-warn{color:#9a5b00}.state-bad{color:#a3261b}.state-off{color:#5b6573}`;

interface PageContext {
  session: AdminSession;
  org: string;
  section: 'people' | 'invitations' | 'sign-in' | 'agents' | 'apps' | 'connections' | 'operating-model' | 'channels' | 'log';
}

const csrfField = (csrf: string) => `<input type="hidden" name="csrf" value="${escape(csrf)}">`;

export function page(ctx: PageContext, body: string): string {
  const link = (section: PageContext['section'], label: string) =>
    `<a href="/admin/o/${escape(ctx.org)}/${section}"${section === ctx.section ? ' class="on"' : ''}>${label}</a>`;
  const orgs = ctx.session.organizations.length > 1
    ? ` · ${ctx.session.organizations.map((o) => (o === ctx.org ? `<strong>${escape(o)}</strong>` : `<a href="/admin/o/${escape(o)}/${ctx.section}">${escape(o)}</a>`)).join(' ')}`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin Console · ${escape(ctx.org)}</title><style>${STYLE}</style></head><body>
<header><strong>DI Admin Console</strong><span>${escape(ctx.org)}${orgs}</span>
<nav>${link('people', 'People')}${link('invitations', 'Invitations')}${link('sign-in', 'Sign-in')}${link('agents', 'Agents')}${link('apps', 'Applications')}${link('connections', 'Connections')}${link('operating-model', 'Operating model')}${link('channels', 'Channels')}${link('log', 'Change log')}</nav>
<span class="muted">${escape(ctx.session.name)}</span>
<form class="inline" method="post" action="/admin/logout">${csrfField(ctx.session.csrf)}<button type="submit">Sign out</button></form></header>
<main>${body}</main></body></html>`;
}

export function peopleBody(org: string, people: Person[], products: Record<string, string[]>, csrf: string): string {
  const base = `/admin/o/${escape(org)}/people`;
  const options = Object.entries(products).flatMap(([client, roles]) => roles.map((r) => `${client}:${r}`));
  const rows = people.map((p) => {
    const roles = p.roles.map((r) =>
      `<span class="role">${escape(r)} <form class="inline" method="post" action="${base}/${escape(p.id)}/revoke">${csrfField(csrf)}<input type="hidden" name="role" value="${escape(r)}"><button type="submit" title="Take this role away">×</button></form></span>`).join('');
    const legacy = p.legacyRoles.filter((r) => !p.roles.includes(r)).map((r) =>
      `<span class="role" title="Granted realm-wide before roles per organization: it gives nothing here; move it with identity roles migrate apply">${escape(r)} <span class="muted">(suite-wide, not in effect)</span></span>`).join('');
    const grant = `<form class="inline" method="post" action="${base}/${escape(p.id)}/grant">${csrfField(csrf)}<select name="role">${
      options.filter((o) => !p.roles.includes(o)).map((o) => `<option>${escape(o)}</option>`).join('')}</select> <button type="submit">Grant</button></form>`;
    const remove = `<form class="inline" method="post" action="${base}/${escape(p.id)}/remove">${csrfField(csrf)}<button type="submit">Remove from ${escape(org)}</button></form>`;
    return `<tr><td>${escape(p.name)}<br><span class="muted">${escape(p.email)}</span></td><td>${roles + legacy || '<span class="muted">no role</span>'}<br>${grant}</td><td>${remove}</td></tr>`;
  });
  return `<h1>People</h1>
<form method="post" action="${base}/add">${csrfField(csrf)}<label>Add a person by e-mail <input type="email" name="email" required></label> <button type="submit">Add</button>
<span class="muted">They must have signed in to the suite once.</span></form>
<table><thead><tr><th>Person</th><th>Product roles</th><th></th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="3" class="muted">No people yet.</td></tr>'}</tbody></table>`;
}

export function agentsBody(org: string, agents: AgentView[], csrf: string): string {
  const base = `/admin/o/${escape(org)}/agents`;
  const rows = agents.map((a) => {
    const action = a.enabled ? 'disable' : 'enable';
    return `<tr><td>${escape(a.clientId)}</td><td>${a.enabled ? 'on' : '<span class="error">off</span>'}</td><td>${escape(a.owner)}</td><td>${escape(a.reviewBy)}</td>
<td><form class="inline" method="post" action="${base}/${escape(a.clientId)}/${action}">${csrfField(csrf)}<button type="submit">${a.enabled ? 'Turn off' : 'Turn on'}</button></form></td></tr>`;
  });
  return `<h1>Agents</h1>
<form method="post" action="${base}/disable-all">${csrfField(csrf)}<button type="submit">Turn off every agent of ${escape(org)}</button>
<span class="muted">New tokens stop at once; issued ones expire within minutes.</span></form>
<table><thead><tr><th>Agent</th><th>State</th><th>Owner</th><th>Review by</th><th></th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="5" class="muted">No agents.</td></tr>'}</tbody></table>`;
}

const day = (d: Date | null) => (d ? escape(d.toISOString().slice(0, 10)) : '');

/** Invitations by link (docs/plan-admin-console-ac1b.md): a new one with product roles, the list, revoking. */
export function invitationsBody(org: string, invitations: Invitation[], products: Record<string, string[]>, csrf: string, now: Date, created?: string): string {
  const base = `/admin/o/${escape(org)}/invitations`;
  const options = Object.entries(products).flatMap(([client, roles]) => roles.map((r) => `${client}:${r}`));
  const shown = created
    ? `<p><strong>Send this link to the person you invite.</strong> It is shown only now, works once and for 7 days:</p>
<p><input type="text" readonly size="90" value="${escape(created)}"></p>`
    : '';
  const stateOf = (i: Invitation) => (i.usedAt ? `used ${day(i.usedAt)}` : i.revokedAt ? `revoked ${day(i.revokedAt)}` : i.expiresAt <= now ? 'expired' : 'open');
  const rows = invitations.map((i) => {
    const state = stateOf(i);
    const revoke = state === 'open'
      ? `<form class="inline" method="post" action="${base}/${escape(i.id)}/revoke" data-invitation="${escape(i.id)}">${csrfField(csrf)}<button type="submit">Revoke</button></form>`
      : '';
    return `<tr><td>${escape(i.roles.join(', '))}</td><td>${escape(i.createdByName)}<br><span class="muted">${day(i.createdAt)}, until ${day(i.expiresAt)}</span></td><td>${escape(state)}</td><td>${revoke}</td></tr>`;
  });
  return `<h1>Invitations</h1>${shown}
<form method="post" action="${base}">${csrfField(csrf)}<fieldset><legend>Product roles for the person you invite</legend>${
    options.map((o) => `<label class="role"><input type="checkbox" name="role" value="${escape(o)}"> ${escape(o)}</label>`).join(' ')}</fieldset>
<button type="submit">Create an invitation link</button> <span class="muted">They sign in with the suite (Google or your organization's sign-in), never with a password.</span></form>
<table><thead><tr><th>Roles</th><th>Created by</th><th>State</th><th></th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="4" class="muted">No invitations yet.</td></tr>'}</tbody></table>`;
}

/** The organization's own OIDC provider (AC1b.2): its settings without the secret, the form, removing it. */
export function signInBody(org: string, provider: OrgProvider | null, domains: string[], csrf: string, redirect: string): string {
  const base = `/admin/o/${escape(org)}/sign-in`;
  const where =
    provider?.kind === 'saml'
      ? `sign in through SAML at <code>${escape(provider.issuer)}</code> (metadata <code>${escape(provider.metadataUrl)}</code>)`
      : `sign in at <code>${escape(provider?.issuer ?? '')}</code> (client <code>${escape(provider?.clientId ?? '')}</code>)`;
  const now = provider
    ? `<p>People with an address at <strong>${escape(provider.domain)}</strong> ${where}.</p>
<form method="post" action="${base}/remove">${csrfField(csrf)}<button type="submit">Remove this sign-in</button>
<span class="muted">People it created stay in the organization but cannot sign in until another one is set.</span></form>`
    : '<p class="muted">No sign-in of your own yet: people sign in with Google.</p>';
  const field = (name: string, label: string, value = '', type = 'text', extra = '') =>
    `<p><label>${label}<br><input type="${type}" name="${name}" value="${escape(value)}" size="60" ${extra}></label></p>`;
  const choices = domains.map((d) => `<option${provider?.domain === d ? ' selected' : ''}>${escape(d)}</option>`).join('');
  const domain = `<p><label>Your domain<br><select name="domain" required>${choices}</select></label></p>`;
  const oidc = provider?.kind === 'oidc' ? provider : null;
  return `<h1>Sign-in</h1>${now}
<p class="muted">One sign-in per organization, OpenID Connect or SAML 2.0; saving the other kind replaces it. The suite never trusts the provider's e-mail and never joins its accounts to existing ones: each person gets a new account, made a member of ${escape(org)}; roles still come from this console.</p>
<h2>OpenID Connect provider</h2>
<p>At your provider, register a confidential client with the redirect address <code>${escape(redirect)}</code>.</p>
<form method="post" action="${base}">${csrfField(csrf)}
${field('issuer', 'Issuer (https)', oidc?.issuer ?? '', 'url', 'required')}
${field('clientId', 'Client id', oidc?.clientId ?? '', 'text', 'required')}
${field('clientSecret', oidc ? 'Client secret (leave empty to keep the stored one)' : 'Client secret', '', 'password', 'autocomplete="off"')}
${domain}
<button type="submit">Save</button></form>
<h2>SAML 2.0 provider</h2>
<p>At your provider, add the suite as a service provider from its metadata <code>${escape(redirect)}/descriptor</code> (assertion consumer address <code>${escape(redirect)}</code>, HTTP-POST). Send a persistent NameID and sign the assertions.</p>
<form method="post" action="${base}">${csrfField(csrf)}<input type="hidden" name="kind" value="saml">
${field('metadataUrl', 'Your provider\'s metadata address (https)', provider?.kind === 'saml' ? provider.metadataUrl : '', 'url', 'required')}
${domain}
<button type="submit">Save</button></form>`;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The suite's applications (AC2 step 1, docs/plan-admin-console-ac2.md): one card per product client with its roles,
 * how many people and agents of the organization hold each, the service connections through DI Identity and a link to
 * the application's own settings (only an address from configuration). Packages (docs/plan-admin-console-packages.md):
 * whether each application is on in the organization, a button to turn it on or off, and the suite's packages.
 */
export function appsBody(
  org: string, apps: Application[], holders: { roles: Record<string, RoleHolders>; complete: boolean }, use: { on: Set<string>; csrf: string },
): string {
  const none: RoleHolders = { people: [], agents: [] };
  const base = `/admin/o/${escape(org)}/apps`;
  const nameOf = (id: string) => apps.find((a) => a.clientId === id)?.name ?? OUTSIDE[id]?.name ?? id;
  const cards = apps.map((a) => {
    const isOn = use.on.has(a.clientId);
    const req = REQUIREMENTS.find((r) => r.app === a.clientId);
    const needs = req ? `<p class="muted">Needs ${escape(req.anyOf.map(nameOf).join(' or '))} on. ${escape(req.why)}</p>` : '';
    const toggle = ALWAYS_ON.has(a.clientId)
      ? '<span class="state state-ok">On</span> <span class="muted">always</span>'
      : `<span class="state ${isOn ? 'state-ok' : 'state-off'}">${isOn ? 'On' : 'Off'}</span> <form class="inline" method="post" action="${base}/${escape(a.clientId)}/${isOn ? 'turn-off' : 'turn-on'}">${csrfField(use.csrf)}<button type="submit">${isOn ? 'Turn off' : 'Turn on'}</button></form>`;
    const of = (role: string) => holders.roles[`${a.clientId}:${role}`] ?? none;
    const people = new Set(a.roles.flatMap((r) => of(r).people));
    const agents = new Set(a.roles.flatMap((r) => of(r).agents));
    const s = a.settings;
    const note = (s.kind === 'link' || s.kind === 'unset') && s.note ? ` <span class="muted">${escape(s.note)}</span>` : '';
    const settings =
      s.kind === 'link'
        ? `<a href="${escape(s.url)}" rel="noopener noreferrer">Open settings</a> <span class="muted">${escape(s.url)}</span>${note}`
        : s.kind === 'unset'
          ? `<span class="muted">Address not configured (${escape(s.variable)}).</span>${note}`
          : s.kind === 'none'
            ? `<span class="muted">${escape(s.note)}</span>`
            : '<span class="muted">This console.</span>';
    const rows = a.roles.map((r) => `<tr><td><span class="role">${escape(r)}</span></td><td>${of(r).people.length}</td><td>${of(r).agents.length}</td></tr>`).join('');
    const via = a.alsoVia.length
      ? `<h3>Also signs in through</h3><ul>${a.alsoVia.map((p) => `<li>${escape(p.name)} <span class="muted">${escape(p.clientId)}</span>${p.description ? ` — ${escape(p.description)}` : ''}</li>`).join('')}</ul>`
      : '';
    const connections = [
      ...a.reads.map((c) => `<li>${escape(c.clientName)} can read from ${escape(c.targetName)} (role <code>${escape(c.role)}</code>)${c.why ? `: ${escape(c.why)}` : ''}.</li>`),
      ...a.readBy.map((c) => `<li>${escape(c.clientName)} can read from ${escape(c.targetName)} (role <code>${escape(c.role)}</code>)${c.why ? `: ${escape(c.why)}` : ''}.</li>`),
    ];
    return `<section class="app" data-app="${escape(a.clientId)}" data-on="${isOn}"><h2>${escape(a.name)} <span class="muted">${escape(a.clientId)}</span></h2>
<div class="toggle">${toggle}</div>${needs}
${a.description ? `<p>${escape(a.description)}</p>` : ''}<p>${settings}</p>
<table><thead><tr><th>Role</th><th>People</th><th>Agents</th></tr></thead><tbody>${rows}</tbody></table>
<p class="muted">${count(people.size, 'person', 'people')} and ${count(agents.size, 'agent', 'agents')} of ${escape(org)} have a role here.</p>${via}
<h3>Connections through DI Identity</h3>${connections.length ? `<ul>${connections.join('')}</ul>` : '<p class="muted">None.</p>'}</section>`;
  });
  const partial = holders.complete ? '' : '<p class="error">Some roles have more holders in the suite than the console reads; their counts may be too low.</p>';
  const known = new Set(apps.map((a) => a.clientId));
  const packages = packagesIn(use.on, known).map(({ pkg, on, off, outside }) => {
    const members = [
      ...on.map((id) => `${escape(nameOf(id))} <span class="state state-ok">on</span>`),
      ...off.map((id) => `${escape(nameOf(id))} <span class="state state-off">off</span>`),
      ...outside.map((id) => `${escape(nameOf(id))} <span class="muted">(${escape(OUTSIDE[id]?.note ?? 'outside this console')})</span>`),
    ];
    const state = off.length ? `<span class="state state-warn">${off.length} off</span>` : '<span class="state state-ok">complete</span>';
    return `<section class="card" data-package="${escape(pkg.name)}"><h2>${escape(pkg.name)} ${state}</h2><p>${members.join(', ')}</p><p class="muted">${escape(pkg.why)}</p></section>`;
  });
  return `<h1>Applications</h1>
<p>The suite's applications that sign people in through DI Identity, whether each is on in ${escape(org)}, the roles people and agents of ${escape(org)} hold in each, and the connections between applications that go through DI Identity. People get roles on the <a href="/admin/o/${escape(org)}/people">People</a> page.</p>
<p class="muted">Each application works on its own, like one application of a suite bought alone. Turning one off here only stops this console from offering its roles; it needs nobody of ${escape(org)} to hold a role in it, and an application another one needs cannot be turned off while that one is on. Signing secrets, tokens and the state of each application's connections (GitHub, Jira, Slack, pdi and others) are managed in the application itself: open its settings.</p>
<h2>Packages</h2><div class="cards">${packages.join('')}</div>
${partial}${cards.join('\n') || '<p class="muted">No applications.</p>'}`;
}

const times = (n: number) => (n === 2 ? 'twice' : `${n} times`);
const names = (list: string[]) => (list.length < 3 ? list.join(' and ') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

/** The "Manage in …" cell of a Connections row: only a link from configuration, else plain text where to change it. */
function manageCell(use: ToolView['uses'][number]): string {
  const m = use.manage;
  const where = use.where ? ` <span class="muted">${escape(use.where)}</span>` : '';
  // The row's own place wins over the application's general note (ShipScope: open the workspace, then Settings).
  const note = !use.where && (m.kind === 'link' || m.kind === 'unset') && m.note ? ` <span class="muted">${escape(m.note)}</span>` : '';
  if (m.kind === 'link') return `<a href="${escape(m.url)}" rel="noopener noreferrer">Manage in ${escape(use.appName)}</a>${where}${note}`;
  if (m.kind === 'unset') return `<span class="muted">Address not configured (${escape(m.variable)}).</span>${where}${note}`;
  if (m.kind === 'none') return `<span class="muted">${escape(m.note)}</span>`;
  return '<span class="muted">This console.</span>';
}

const UNIT_ONE: Record<string, string> = {
  repositories: 'repository', boards: 'board', projects: 'project', spaces: 'space', files: 'file', apis: 'API', workspaces: 'workspace', channels: 'channel',
};
const UNIT_MANY: Record<string, string> = { apis: 'APIs' };

/** "4 min ago" for a recent time, else the date and time in UTC; the exact time stays in `datetime`. */
function when(iso: string, now: number): string {
  const at = Date.parse(iso);
  const ago = Math.round((now - at) / 1000);
  const label =
    ago < 0 || ago >= 7 * 86400 ? `${iso.slice(0, 16).replace('T', ' ')} UTC`
      : ago < 60 ? 'just now'
        : ago < 3600 ? `${Math.floor(ago / 60)} min ago`
          : ago < 86400 ? `${Math.floor(ago / 3600)} h ago`
            : `${count(Math.floor(ago / 86400), 'day', 'days')} ago`;
  return `<time datetime="${escape(iso)}">${escape(label)}</time>`;
}

/** Scope, who connected and the last fetch of a reported connection, e.g. "12 repositories · connected by Marek · last fetch 4 min ago". */
function details(state: ReportedConnection, now: number): string {
  const parts = [
    ...(state.scope ? [escape(`${state.scope.count} ${state.scope.count === 1 ? UNIT_ONE[state.scope.unit] : (UNIT_MANY[state.scope.unit] ?? state.scope.unit)}`)] : []),
    ...(state.connectedBy ? [`connected by ${escape(state.connectedBy)}`] : []),
    ...(state.lastFetchAt ? [`last fetch ${when(state.lastFetchAt, now)}`] : []),
    ...(state.places !== undefined && state.places > 1 ? [`set up in ${state.places} places`] : []),
  ];
  return parts.length ? `<br><span class="muted">${parts.join(' · ')}</span>` : '';
}

/** The State cell: what the application reported, or why the state is not known; every text from the application escaped. */
function stateCell(state: ConnectionState = { kind: 'unknown' }, now: number): string {
  switch (state.kind) {
    case 'unknown':
      return '<span class="muted">State not reported yet</span>';
    case 'unavailable':
      return `<span class="state state-off">State unknown: ${escape(state.reason)}</span>`;
    case 'not_reported':
      return '<span class="muted">Not reported by the application</span>';
    case 'connected':
      return `<span class="state state-ok" data-state="connected">✓ Connected</span>${details(state, now)}`;
    case 'not_connected':
      return `<span class="state state-off" data-state="not_connected">Not connected</span>${details(state, now)}`;
    case 'error':
      return `<span class="state state-warn" data-state="error">⚠ Error${state.error ? `: ${escape(state.error)}` : ''}</span>${details(state, now)}`;
    case 'expired':
      return `<span class="state state-bad" data-state="expired">⚠ Expired: the consent expired or was revoked${state.error ? ` (${escape(state.error)})` : ''}</span>${details(state, now)}`;
  }
}

/**
 * The external tools the suite's applications connect to (docs/plan-admin-console-connections.md, step 1): one section
 * per tool with the applications that use it, what for, the access, the state each application reports (step 1b) and
 * where to change it in the application. The summary is derived from the catalogue and the reported states. Read only;
 * nothing is stored.
 */
export function connectionsBody(org: string, tools: ToolView[], states: Record<string, ConnectionState>, now = Date.now()): string {
  const several = connectedSeveralTimes(tools);
  const exceptions = writeExceptions(tools);
  const uses = tools.reduce((n, t) => n + t.uses.length, 0);
  const unavailable = tools.filter((t) => !t.uses.length);
  // The example: a tool several applications only read (Jira today), the connection an admin most expects to be shared.
  const example = several.find((t) => t.uses.every((u) => u.access === 'read')) ?? several[0];
  const exampleApps = example ? [...new Set(example.uses.map((u) => u.appName))] : [];
  const exampleText = example && exampleApps.length > 1
    ? ` Connecting ${escape(example.name)} in ${escape(exampleApps[0])} does not connect it in ${escape(exampleApps[1])}.`
    : '';
  const attention = tools.flatMap((t) => t.uses.filter((u) => needsAttention(states[stateKey(u.app, t.id)])).map((u) => ({ tool: t, use: u })));
  const cards = [
    ...(attention.length
      ? [`<section class="card" data-summary="attention"><h2>${count(attention.length, 'connection needs', 'connections need')} attention</h2><ul>${attention
        .map(({ tool, use }) => `<li>${escape(use.appName)} on ${escape(tool.name)}: ${states[stateKey(use.app, tool.id)]?.kind === 'expired' ? 'expired' : 'error'}.</li>`)
        .join('')}</ul></section>`]
      : []),
    ...several.map((t) => {
      const apps = [...new Set(t.uses.map((u) => u.appName))];
      return `<section class="card" data-summary="several:${escape(t.id)}"><h2>${escape(t.name)} connected ${times(apps.length)}</h2>
<p>${escape(names(apps))} each hold their own connection: ${apps.length} consents to renew and ${apps.length} places to revoke.</p></section>`;
    }),
    `<section class="card" data-summary="access"><h2>Access: read-only, ${count(exceptions.length, 'exception', 'exceptions')}</h2>${
      exceptions.length
        ? `<ul>${exceptions.map(({ tool, use }) => `<li>${escape(use.appName)} on ${escape(tool.name)}: ${escape(use.writes ?? 'writes')}.</li>`).join('')}</ul>`
        : `<p>Every one of the ${count(uses, 'connection', 'connections')} only reads.</p>`
    }</section>`,
    ...(unavailable.length
      ? [`<section class="card" data-summary="unavailable"><h2>Not available: ${escape(names(unavailable.map((t) => t.name)))}</h2><p>No application of the suite reads ${unavailable.length === 1 ? 'it' : 'them'} yet.</p></section>`]
      : []),
  ];
  const sections = tools.map((t) => {
    if (!t.uses.length) {
      return `<section class="app tool" data-tool="${escape(t.id)}"><h2>${escape(t.name)} <span class="muted">Not available</span></h2>
<p class="muted">No application of the suite reads ${escape(t.name)} yet.</p></section>`;
    }
    const rows = t.uses.map((u) => {
      const access = u.access === 'write' ? `<strong class="error">Read and write</strong><br><span class="muted">${escape(u.writes ?? '')}</span>` : 'Read-only';
      return `<tr data-use="${escape(stateKey(u.app, t.id))}"><td>${escape(u.appName)}</td><td>${escape(u.purpose)}<br><span class="muted">${escape(u.how)}</span></td><td>${access}</td><td>${stateCell(states[stateKey(u.app, t.id)], now)}</td><td>${manageCell(u)}</td></tr>`;
    }).join('');
    return `<section class="app tool" data-tool="${escape(t.id)}"><h2>${escape(t.name)}</h2>
<table><thead><tr><th>Application</th><th>Used for</th><th>Access</th><th>State</th><th>Where to change it</th></tr></thead><tbody>${rows}</tbody></table></section>`;
  });
  return `<h1>Connections</h1>
<p>Each application owns its connections to external tools and works on its own, also outside the suite.${exampleText} This page shows where each tool is connected for ${escape(org)} and opens the place in the application to change it. Access is read-only except where a row says otherwise.</p>
<p class="muted">The console stores no token or connection of any application. The state, who connected, the last fetch and the scope come from each application that reports them in a summary signed for this console; a row says when its application does not answer or is not asked. The suite's applications themselves are on the <a href="/admin/o/${escape(org)}/apps">Applications</a> page.</p>
<div class="cards">${cards.join('\n')}</div>
${sections.join('\n')}`;
}

/** What the Operating model page shows: DI Decision not set up for the console, turned off, not answering, or the model. */
export type OperatingModelView =
  | { kind: 'not_connected' }
  | { kind: 'off' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'state'; state: ModelState; canEdit: boolean; candidates: ModelPerson[]; csrf: string };

const yesNo = (v: boolean | undefined) => (v === undefined ? '' : v ? 'yes' : 'no');

/**
 * The operating model of DI Decision (AC3, docs/plan-admin-console-ac3.md): who decides each type of decision and who
 * stands in, read from pdi each time (the console keeps no copy). Editable only by an admin of DI Decision in the
 * organization, with people who hold a DI Decision role; one form per rule.
 */
export function operatingModelBody(org: string, view: OperatingModelView): string {
  const intro = `<h1>Operating model</h1>
<p>Who decides each type of decision in DI Decision for ${escape(org)}, and who stands in. DI Decision keeps the model and checks every decision against it; this page reads it from there and sends changes there.</p>`;
  if (view.kind === 'not_connected') {
    return `${intro}<p class="muted">DI Decision is not connected to the console: set APP_URL_DI_DECISION and OPERATING_MODEL_SECRET_DI_DECISION (the same secret as PDI_SUITE_ADMIN_SECRET in DI Decision).</p>`;
  }
  if (view.kind === 'off') return `${intro}<p class="muted">DI Decision is off in this organization (<a href="/admin/o/${escape(org)}/apps">Applications</a>).</p>`;
  if (view.kind === 'unavailable') return `${intro}<p class="error">The operating model could not be read: ${escape(view.reason)}.</p>`;
  const { state, canEdit, candidates, csrf } = view;
  const model = state.model;
  const shown = (p: ModelPerson | null | undefined, inherit: boolean) => (p === undefined ? (inherit ? '<span class="muted">as default</span>' : '<span class="muted">nobody</span>') : p === null ? 'nobody' : escape(p.name));
  const plain = (v: string, inherit: boolean) => (v === '' ? `<span class="muted">${inherit ? 'as default' : 'not set'}</span>` : escape(v));
  const row = (label: string, r: Rule, inherit: boolean, type?: string) =>
    `<tr${type ? ` data-type="${escape(type)}"` : ''}><td>${label}</td><td>${shown(r.decider, inherit)}</td><td>${shown(r.deputy, inherit)}</td><td>${plain(yesNo(r.deputy_protected), inherit)}</td><td>${plain(r.service_owner ?? '', inherit)}</td><td>${plain(String(r.business_days ?? ''), inherit)}</td></tr>`;
  const types = Object.entries(model?.types ?? {});
  const table = model
    ? `<table><thead><tr><th>Decision type</th><th>Decider</th><th>Deputy</th><th>Deputy at protected types</th><th>Service owner</th><th>Deadline (business days)</th></tr></thead><tbody>
${row('<strong>Default</strong>', model, false)}${types.map(([t, r]) => row(`<code>${escape(t)}</code>`, r, true, t)).join('')}</tbody></table>
<p class="muted">Deputy decides after the deadline: ${model.deputy_after_deadline === false ? 'no' : 'yes'}.${model.updated_at ? ` Last changed ${escape(model.updated_at.replace('T', ' ').slice(0, 16))} UTC.` : ''}</p>`
    : '<p class="muted">No operating model yet: anyone with the editor or admin role of DI Decision decides.</p>';
  const history = state.history.length
    ? `<h2>Recent changes</h2><table><thead><tr><th>When (UTC)</th><th>Who</th><th>What</th></tr></thead><tbody>${state.history
      .map((h) => `<tr><td>${escape(h.at.replace('T', ' ').slice(0, 16))}</td><td>${escape(h.by)}</td><td>${escape(h.what)}</td></tr>`).join('')}</tbody></table>`
    : '';
  if (!state.editable) return `${intro}${table}<p class="error">It cannot be changed here: ${escape(state.reason ?? 'DI Decision does not allow it')}.</p>${history}`;
  if (!canEdit) return `${intro}${table}<p class="muted">Only a person with the admin role of DI Decision (di-decision:admin) in ${escape(org)} changes it here.</p>${history}`;

  const base = `/admin/o/${escape(org)}/operating-model`;
  const hidden = `${csrfField(csrf)}<input type="hidden" name="base" value="${escape(model?.updated_at ?? '')}">`;
  // A person already in the rule who lost their DI Decision role stays choosable, so saving another field keeps them.
  const people = (current: ModelPerson | null | undefined) =>
    current && !candidates.some((c) => c.id === current.id) ? [...candidates, { ...current, name: `${current.name} (no DI Decision role)` }] : candidates;
  const personSelect = (name: string, current: ModelPerson | null | undefined, first: [string, string][]) => {
    const chosen = current === undefined ? '' : current === null ? 'none' : current.id;
    const options = [...first, ...people(current).map((p) => [p.id, p.name] as [string, string])];
    return `<select name="${name}">${options.map(([v, l]) => `<option value="${escape(v)}"${v === chosen ? ' selected' : ''}>${escape(l)}</option>`).join('')}</select>`;
  };
  const choice = (name: string, current: string, options: [string, string][]) =>
    `<select name="${name}">${options.map(([v, l]) => `<option value="${escape(v)}"${v === current ? ' selected' : ''}>${escape(l)}</option>`).join('')}</select>`;
  const fields = (r: Rule, isType: boolean) => {
    const unset: [string, string] = ['', isType ? 'as default' : 'not set'];
    return `<p><label>Decider<br>${personSelect('decider', r.decider, isType ? [['', 'as default']] : [])}</label></p>
<p><label>Deputy<br>${personSelect('deputy', r.deputy, isType ? [['', 'as default'], ['none', 'nobody']] : [['none', 'nobody']])}</label></p>
<p><label>Deputy at protected types<br>${choice('deputy_protected', yesNo(r.deputy_protected), [unset, ['yes', 'yes'], ['no', 'no']])}</label></p>
<p><label>Service owner<br>${choice('service_owner', r.service_owner ?? '', [unset, ['inform', 'only informed'], ['may', 'may approve (never at protected types)']])}</label></p>
<p><label>Deadline in business days (empty: ${isType ? 'as default' : 'the recipient\'s default'})<br><input type="number" name="business_days" min="1" max="20" value="${escape(r.business_days ?? '')}"></label></p>`;
  };
  if (!candidates.length) {
    return `${intro}${table}<p class="error">Nobody in ${escape(org)} has a role of DI Decision: grant di-decision:editor or di-decision:admin on the <a href="/admin/o/${escape(org)}/people">People</a> page first.</p>${history}`;
  }
  const defaultCard = `<section class="card" data-rule="default"><h2>Default rule</h2><form method="post" action="${base}/rule">${hidden}
${fields(model ?? ({} as Rule), false)}
<p><label>Deputy decides after the deadline<br>${choice('deputy_after_deadline', yesNo(model?.deputy_after_deadline), [['', 'yes (default)'], ['yes', 'yes'], ['no', 'no']])}</label></p>
<button type="submit">${model ? 'Save the default rule' : 'Create the operating model'}</button></form></section>`;
  const typeCards = model
    ? types.map(([t, r]) => `<section class="card" data-rule="${escape(t)}"><h2><code>${escape(t)}</code></h2><form method="post" action="${base}/rule">${hidden}<input type="hidden" name="type" value="${escape(t)}">
${fields(r, true)}<button type="submit">Save</button></form>
<form method="post" action="${base}/remove">${hidden}<input type="hidden" name="type" value="${escape(t)}"><button type="submit">Remove this rule</button> <span class="muted">The type follows the default rule again.</span></form></section>`)
    : [];
  const suggestions = state.types.filter((t) => !model?.types?.[t]);
  const addCard = model
    ? `<section class="card" data-rule="new"><h2>A rule for one type</h2><form method="post" action="${base}/rule">${hidden}
<p><label>Decision type<br><input type="text" name="type" required maxlength="80" pattern="[a-z][a-z0-9_]*(\\.[a-z0-9_]+)*" list="decision-types"></label>
<datalist id="decision-types">${suggestions.map((t) => `<option value="${escape(t)}">`).join('')}</datalist></p>
${fields({}, true)}<button type="submit">Add</button></form></section>`
    : '';
  return `${intro}${table}
<p class="muted">Choices are the people of ${escape(org)} with the editor or admin role of DI Decision. A deputy is never the decider of the same rule. DI Decision checks the model again and notes each change with your name.</p>
<div class="cards">${defaultCard}${typeCards.join('')}${addCard}</div>${history}`;
}

/** What the Channels page shows: DI Channels not set up for the console, turned off, not answering, or its settings. */
export type ChannelsView =
  | { kind: 'not_connected' }
  | { kind: 'off' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'state'; state: ChannelsState; canEdit: boolean; candidates: ModelPerson[]; csrf: string; timeZones: string[] };

/** Slack's page where the app is reinstalled (a fixed address: the console does not know the app's id). */
export const SLACK_APPS_URL = 'https://api.slack.com/apps';
const LABELS: Record<ChannelsField, string> = { quiet_hours: 'Quiet hours', approver: 'Fallback approver', watch: 'Watched channels', suggestions: 'Suggestions' };
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;

/**
 * DI Channels' notification rules (AC4, docs/plan-admin-console-ac4.md), read from DI Channels each time (the console
 * keeps no copy): the Slack installation on top, then the rules. A rule set in DI Channels' environment is shown read
 * only. Editable only by an admin of DI Channels in the organization; the approver is chosen among DI Decision's people.
 */
export function channelsBody(org: string, view: ChannelsView): string {
  const intro = `<h1>Channels</h1>
<p>How DI Channels notifies people of ${escape(org)} in Slack. DI Channels keeps these rules and reads them for every message; this page reads them from there and sends changes there.</p>`;
  if (view.kind === 'not_connected') {
    return `${intro}<p class="muted">DI Channels is not connected to the console: set APP_URL_DI_CHANNELS and CHANNELS_ADMIN_SECRET_DI_CHANNELS (the same secret as SUITE_ADMIN_SECRET in DI Channels).</p>`;
  }
  if (view.kind === 'off') return `${intro}<p class="muted">DI Channels is off in this organization (<a href="/admin/o/${escape(org)}/apps">Applications</a>).</p>`;
  if (view.kind === 'unavailable') return `${intro}<p class="error">The settings could not be read: ${escape(view.reason)}.</p>`;
  const { state, canEdit, candidates, csrf } = view;
  const s = state.settings;
  const slack = state.slack;
  const reinstall = `<a href="${SLACK_APPS_URL}" rel="noopener noreferrer">reinstall the app in Slack</a> (Your apps → the app → Install App → Reinstall to Workspace)`;
  const install = slack.state === 'connected'
    ? `<p class="state state-ok">Installed${slack.team ? ` in ${escape(slack.team)}` : ''}.</p>${slack.missing_scopes.length
      ? `<p class="state state-warn">The token lacks ${slack.missing_scopes.map((x) => `<code>${escape(x)}</code>`).join(', ')}: paste the current manifest of DI Channels in the app's settings and ${reinstall}.</p>`
      : '<p class="muted">The token has every permission DI Channels asks for.</p>'}`
    : slack.state === 'expired'
      ? `<p class="state state-bad">Slack no longer accepts the bot token: ${reinstall} and put the new token in SLACK_BOT_TOKEN of DI Channels.</p>`
      : slack.state === 'error'
        ? '<p class="state state-bad">Slack answered with an error when DI Channels checked the token.</p>'
        : '<p class="state state-off">Slack did not answer DI Channels just now.</p>';
  const managed = (f: ChannelsField) => state.managed.includes(f);
  const env = '<span class="muted">(set in the environment)</span>';
  const q = s.quiet_hours;
  const value: Record<ChannelsField, string> = {
    quiet_hours: q ? `${q.from === q.until ? 'none on working days' : `${hh(q.from)}–${hh(q.until)}`}${q.weekends ? ', weekends' : ''} · ${escape(q.time_zone)}` : '',
    approver: s.approver ? escape(s.approver.name) : managed('approver') ? 'a Slack user' : '<span class="muted">nobody</span>',
    watch: s.watch?.length ? s.watch.map((c) => `<code>${escape(c)}</code>`).join(' ') : '<span class="muted">none</span>',
    suggestions: s.suggestions ? `problems ${s.suggestions.problems ? 'on' : 'off'}, decisions ${s.suggestions.decisions ? 'on' : 'off'}` : '',
  };
  const table = `<table><tbody>${(Object.keys(LABELS) as ChannelsField[]).map((f) => `<tr data-field="${f}"><td>${LABELS[f]}</td><td>${value[f]} ${managed(f) ? env : ''}</td></tr>`).join('')}</tbody></table>
<p class="muted">${s.updated_at ? `Last changed ${escape(s.updated_at.replace('T', ' ').slice(0, 16))} UTC.` : 'Not changed yet: the defaults apply.'}</p>`;
  const history = state.history.length
    ? `<h2>Recent changes</h2><table><thead><tr><th>When (UTC)</th><th>Who</th><th>What</th></tr></thead><tbody>${state.history
      .map((h) => `<tr><td>${escape(h.at.replace('T', ' ').slice(0, 16))}</td><td>${escape(h.by)}</td><td>${escape(h.what)}</td></tr>`).join('')}</tbody></table>`
    : '';
  const head = `${intro}<section class="card" data-section="slack"><h2>Slack</h2>${install}</section><h2>Notification rules</h2>${table}`;
  if (!state.editable) return `${head}<p class="error">They cannot be changed here: ${escape(state.reason ?? 'DI Channels does not allow it')}.</p>${history}`;
  if (!canEdit) return `${head}<p class="muted">Only a person with the admin role of DI Channels (di-channels:admin) in ${escape(org)} changes them here.</p>${history}`;
  if (state.managed.length === 4) return `${head}<p class="muted">Every rule is set in DI Channels' environment.</p>${history}`;

  const hours = (name: string, current: number) =>
    `<select name="${name}">${Array.from({ length: 24 }, (_, h) => `<option value="${h}"${h === current ? ' selected' : ''}>${hh(h)}</option>`).join('')}</select>`;
  const check = (name: string, on: boolean, label: string) => `<label><input type="checkbox" name="${name}" value="yes"${on ? ' checked' : ''}> ${label}</label>`;
  const fields: string[] = [];
  if (!managed('quiet_hours') && q) {
    fields.push(`<fieldset><legend>Quiet hours</legend><p>From ${hours('quiet_from', q.from)} until ${hours('quiet_until', q.until)} <span class="muted">(the same hour: no quiet on working days)</span></p>
<p>${check('weekends', q.weekends, 'Saturday and Sunday are quiet')}</p>
<p><label>Time zone<br><input type="text" name="time_zone" required maxlength="64" value="${escape(q.time_zone)}" list="time-zones"></label>
<datalist id="time-zones">${view.timeZones.map((z) => `<option value="${escape(z)}">`).join('')}</datalist></p>
<p class="muted">A message inside quiet hours waits in Slack until they end.</p></fieldset>`);
  }
  if (!managed('approver')) {
    const current = s.approver ?? null;
    const people = current && !candidates.some((c) => c.id === current.id) ? [...candidates, { ...current, name: `${current.name} (no DI Decision role)` }] : candidates;
    const options = [['none', 'nobody'], ...people.map((p) => [p.id, p.name])] as [string, string][];
    fields.push(`<fieldset><legend>Fallback approver</legend><p><select name="approver">${options.map(([v, l]) => `<option value="${escape(v)}"${v === (current?.id ?? 'none') ? ' selected' : ''}>${escape(l)}</option>`).join('')}</select></p>
<p class="muted">Gets "waiting for you" when DI Decision names nobody for an item, and the approver's daily digest. Choices are the people of ${escape(org)} with the editor or admin role of DI Decision; they are found in Slack by their e-mail in the suite.</p></fieldset>`);
  }
  if (!managed('watch')) {
    fields.push(`<fieldset><legend>Watched channels</legend><p><input type="text" name="watch" size="60" maxlength="500" value="${escape((s.watch ?? []).join(', '))}" placeholder="C0123ABCD, C0456EFGH"></p>
<p class="muted">Public channel ids, at most 20 (in Slack: the channel → its details → Channel ID at the bottom). The app must be invited to each channel.</p></fieldset>`);
  }
  const sg = s.suggestions ?? { problems: true, decisions: true };
  fields.push(`<fieldset><legend>Suggestions in watched channels</legend><p>${check('suggest_problems', sg.problems, '"Report it?" for a message about a problem')}</p>
<p>${check('suggest_decisions', sg.decisions, '"Save decision" for a message stating a decision')}</p></fieldset>`);
  const form = `<section class="card" data-section="form"><h2>Change the rules</h2><form method="post" action="/admin/o/${escape(org)}/channels/settings">${csrfField(csrf)}<input type="hidden" name="base" value="${escape(s.updated_at ?? '')}">
${fields.join('\n')}<button type="submit">Save</button></form></section>`;
  return `${head}${form}<p class="muted">DI Channels checks the rules again and notes each change with your name.</p>${history}`;
}

/** What the invited person sees after joining. */
export function joinedPage(org: string, roles: string[]): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Joined ${escape(org)}</title><style>${STYLE}</style></head>
<body><main><h1>You joined ${escape(org)}</h1><p>Your roles: ${roles.map((r) => `<span class="role">${escape(r)}</span>`).join('') || '<span class="muted">none new</span>'}.</p>
<p class="muted">Open the suite's applications as usual; they see the new roles at your next sign-in.</p></main></body></html>`;
}

export function logBody(events: AdminEvent[]): string {
  const rows = events.map((e) => `<tr><td>${escape(e.at?.toISOString().replace('T', ' ').slice(0, 19))}</td><td>${escape(e.actorName)}</td><td>${escape(e.kind)}</td><td>${escape(e.subject)}</td></tr>`);
  return `<h1>Change log</h1><table><thead><tr><th>When (UTC)</th><th>Who</th><th>What</th><th>About</th></tr></thead><tbody>${
    rows.join('') || '<tr><td colspan="4" class="muted">No changes yet.</td></tr>'}</tbody></table>`;
}

/** A refusal page; `trustedHtml` only for fixed messages written here (never for values from outside). */
export function refusal(message: string, trustedHtml = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Admin Console</title><style>${STYLE}</style></head>
<body><main><h1>DI Admin Console</h1><p class="error">${trustedHtml ? message : escape(message)}</p></main></body></html>`;
}
