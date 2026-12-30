import type { Application } from './apps.ts';
import type { FirstStep } from './first-steps.ts';
import { connectedSeveralTimes, needsAttention, stateKey, writeExceptions, type ConnectedTool, type ConnectionState, type ReportedConnection, type ToolView } from './connections.ts';
import type { AgentView, OrgProvider, Person, RoleHolders } from './directory.ts';
import type { AdminEvent, AdminSession, Invitation, PendingDomain } from './store.ts';
import { TXT_NAME, txtValue } from './domains.ts';
import type { ModelState, Person as ModelPerson, Rule } from './operating-model.ts';
import type { ChannelsState, Field as ChannelsField } from './channels-settings.ts';
import { REASON_TEXT, type AppStatus, type Check, type ModelConnection } from './model-connection.ts';
import { ALWAYS_ON, OUTSIDE, REQUIREMENTS, packagesIn } from './packages.ts';
import { ICON_SHAPES, STYLESHEET, logoOf, markOf } from './assets.ts';
import { LEVELS, columnsOf, executeGrants, type AgentPermissions } from './agent-permissions.ts';

/**
 * Pages of the admin console: plain HTML from the server in the suite's design (one stylesheet, docs/plan-admin-console-wyglad.md), no script (the CSP allows none), forms posting back with the
 * session's form token. Every value from Keycloak or the log is escaped. The shell, the states and the tiles use the
 * suite's shared dis-* classes (the pinned components.css); ac-* and the pages' plain markup are this console's own.
 */
export const escape = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

interface PageContext {
  session: AdminSession;
  org: string;
  section: 'home' | 'people' | 'invitations' | 'sign-in' | 'agents' | 'apps' | 'connections' | 'operating-model' | 'channels' | 'model' | 'log';
  /** The suite's applications for the app switcher (their address only from configuration). */
  apps?: Pick<Application, 'clientId' | 'name' | 'url'>[];
  /** The sidebar's Connected section, for an admin of the organization (step 4); left out when absent. */
  connected?: ConnectedTool[];
}

const csrfField = (csrf: string) => `<input type="hidden" name="csrf" value="${escape(csrf)}">`;

/**
 * Icons drawn inline (no image requests): 24×24 strokes in the current colour. The root is the one of the suite's
 * shared icons (design/icons/ in dbqm45/di-contract) with a size, hidden from a screen reader: a word stands beside it.
 */
const svg = (paths: string, size = 20) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  home: '<path d="M3.5 10.5 12 3.5l8.5 7"/><path d="M5.5 9v11h13V9"/><path d="M10 20v-6h4v6"/>',
  people: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7"/><path d="M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>',
  invitations: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
  'sign-in': '<circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.7-8.7"/><path d="m16 7 3 3"/><path d="m14 9 2 2"/>',
  agents: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4"/><circle cx="9" cy="14" r="1"/><circle cx="15" cy="14" r="1"/>',
  apps: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  connections: '<path d="M9 7V3"/><path d="M15 7V3"/><path d="M6 7h12v4a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>',
  'operating-model': '<rect x="9" y="3" width="6" height="5" rx="1"/><rect x="3" y="16" width="6" height="5" rx="1"/><rect x="15" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M6 16v-2h12v2"/>',
  channels: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.9A8 8 0 1 1 21 12z"/>',
  model: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  log: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  // The icons every application of the suite shares come from the pinned design (the states, menu, chevron, grid).
  ...ICON_SHAPES,
} as const;

export type PillKind = 'ok' | 'progress' | 'waiting' | 'problem' | 'neutral';

/** A state as the suite shows it: an icon and a word, never colour alone. `label` is escaped; `attrs` only fixed text. */
export const pill = (kind: PillKind, label: string, attrs = '') =>
  `<span class="dis-pill dis-pill--${kind}"${attrs}>${svg(ICONS[kind], 14)}<span>${escape(label)}</span></span>`;

/** Initials for a tile: "DI Release Control" → "RC", "Sprintdeck" → "S", "acme-corp" → "AC". */
export const initials = (name: string) =>
  name.replace(/^DI\s+/, '').split(/[\s_-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

/**
 * The tile of an application: its mark from the suite's design (design/marks/<client id>.svg), or its initials when
 * the design has no mark for it. `size` is a class of dis-mark-tile ('' is 38 px, `--lg` 48 px). The name stands
 * beside the tile, so the image has no text of its own.
 */
const appTile = (clientId: string, name: string, size: '' | ' dis-mark-tile--lg' = '') => {
  const mark = markOf(clientId);
  return `<span class="dis-mark-tile${size}" aria-hidden="true"${mark ? ` data-mark="${escape(clientId)}"><img src="${mark}" alt="">` : `>${escape(initials(name))}`}</span>`;
};

const NAV: { group: string; items: [PageContext['section'], string][] }[] = [
  { group: 'Organization', items: [['people', 'People'], ['invitations', 'Invitations'], ['sign-in', 'Sign-in'], ['agents', 'Agents']] },
  { group: 'Suite', items: [['apps', 'Applications'], ['connections', 'Connections'], ['operating-model', 'Operating model'], ['channels', 'Channels'], ['model', 'AI model']] },
  { group: '', items: [['log', 'Change log']] },
];

const head = (title: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><link rel="stylesheet" href="${STYLESHEET}"></head>`;

function appSwitcher(apps: NonNullable<PageContext['apps']>): string {
  const tiles = [{ clientId: 'di-admin', name: 'Admin Console', url: '/admin' }, ...apps.filter((a) => a.clientId !== 'di-admin')].map((a) => {
    const glyph = `${appTile(a.clientId, a.name, ' dis-mark-tile--lg')}<span class="dis-swtile__label">${escape(a.name)}</span>`;
    if (a.clientId === 'di-admin') return `<span class="dis-swtile is-current" aria-current="page">${glyph}</span>`;
    return a.url
      ? `<a class="dis-swtile" href="${escape(a.url)}" rel="noopener noreferrer">${glyph}</a>`
      : `<span class="dis-swtile is-locked">${glyph}<span class="dis-swtile__note">no page here</span></span>`;
  });
  return `<details class="dis-menu-pop"><summary class="dis-iconbtn" aria-label="DI Suite applications" title="DI Suite applications">${svg(ICONS.grid)}</summary>
<div class="dis-switcher"><div class="dis-switcher__head"><span class="dis-switcher__title">DI Suite</span></div>
<div class="dis-switcher__card"><div class="dis-switcher__label">Applications</div><div class="dis-switcher__grid">${tiles.join('')}</div></div>
<div class="dis-switcher__foot">An address shows once its APP_URL_… is configured.</div></div></details>`;
}

const CONNECTED_STATE: Record<ConnectedTool['state'], { kind: PillKind; label: string }> = {
  attention: { kind: 'problem', label: 'Attention' },
  connected: { kind: 'ok', label: 'Connected' },
  not_connected: { kind: 'neutral', label: 'Connect' },
  unknown: { kind: 'neutral', label: 'Unknown' },
};

/**
 * The tools the applications use, each with its state from the last reading (docs/plan-admin-console-wyglad.md, step 4):
 * a row links to the tool's section on the Connections page; a tool not connected is dimmed and says "Connect".
 * `org` is already escaped.
 */
function connectedSection(org: string, tools: ConnectedTool[]): string {
  const rows = tools.map((t) => {
    const logo = logoOf(t.id);
    const mark = logo ? `<img class="dis-snav__logo" src="${logo}" alt="" width="18" height="18">` : `<span class="dis-mark-tile dis-snav__logo ac-tile-18" aria-hidden="true">${escape(initials(t.name))}</span>`;
    const { kind, label } = CONNECTED_STATE[t.state];
    // "Connect" is what to do, not a state: plain text on a dimmed row; every state is a pill.
    const state = t.state === 'not_connected'
      ? `<span class="dis-snav__state" data-state="${t.state}">${escape(label)}</span>`
      : pill(kind, label, ` data-state="${t.state}"`);
    return `<a class="dis-snav dis-snav--tool ac-conn${t.state === 'not_connected' ? ' is-off' : ''}" data-connected="${escape(t.id)}" href="/admin/o/${org}/connections#tool-${escape(t.id)}">${mark}<span class="dis-snav__label">${escape(t.name)}</span>${state}</a>`;
  });
  return `<div class="dis-sidebar__rule"></div><nav class="dis-sidebar__group" aria-label="Connected" data-section="connected"><div class="dis-sidebar__label">Connected</div>${rows.join('')}</nav>`;
}

/** Each table in its own box that scrolls sideways on a phone (dis-scroll), so the page itself never does;
 * focusable, so a keyboard scrolls it too. */
const scrollTables = (body: string) => body.replaceAll('<table>', '<div class="dis-scroll" tabindex="0"><table>').replaceAll('</table>', '</table></div>');

export function page(ctx: PageContext, body: string): string {
  const org = escape(ctx.org);
  const link = ([section, label]: [PageContext['section'], string]) =>
    `<a class="dis-snav${section === ctx.section ? ' is-active" aria-current="page' : ''}" href="/admin/o/${org}${section === 'home' ? '' : `/${section}`}">${svg(ICONS[section])}<span class="dis-snav__label">${label}</span></a>`;
  // The console's pages only for an admin of this organization; every member has the start page.
  const isAdmin = ctx.session.organizations.includes(ctx.org);
  const groups = [
    `<nav class="dis-sidebar__group" aria-label="Start">${link(['home', 'Home'])}</nav>`,
    ...(isAdmin ? NAV.map(({ group, items }) =>
      `<nav class="dis-sidebar__group" aria-label="${group || 'Log'}">${group ? `<div class="dis-sidebar__label">${group}</div>` : ''}${items.map(link).join('')}</nav>`) : []),
  ].join('<div class="dis-sidebar__rule"></div>');
  const wsInner = `<span class="dis-mark-tile dis-mark-tile--sm" aria-hidden="true">${escape(initials(ctx.org))}</span><span class="dis-ws__text"><span class="dis-ws__name">${org}</span><span class="dis-ws__org">Organization</span></span>`;
  const others = [...new Set([...(ctx.session.memberOf ?? []), ...ctx.session.organizations])].filter((o) => o !== ctx.org);
  // Another organization opens on the same console page where this person administers it, else on its start page.
  const there = (o: string) => (ctx.section !== 'home' && ctx.session.organizations.includes(o) ? `/${ctx.section}` : '');
  const ws = others.length
    ? `<details class="dis-menu-pop"><summary class="dis-ws">${wsInner}${svg(ICONS.chevron, 16)}</summary><div class="dis-pop"><div class="dis-pop__card">${
      others.map((o) => `<a class="dis-snav" href="/admin/o/${escape(o)}${there(o)}"><span class="dis-mark-tile dis-mark-tile--sm" aria-hidden="true">${escape(initials(o))}</span><span class="dis-snav__label">${escape(o)}</span></a>`).join('')}</div></div></details>`
    : `<div class="dis-ws">${wsInner}</div>`;
  const here = ctx.section === 'home' ? 'Home' : (NAV.flatMap((g) => g.items).find(([s]) => s === ctx.section)?.[1] ?? '');
  const product = ctx.section === 'home' ? 'DI Suite' : 'Admin Console';
  // On a phone the menu folds under a Menu button: a checkbox and its label, no script (dis-menu in components.css).
  return `${head(`${here} · ${ctx.org} · ${product}`)}<body class="dis-app"><div class="dis-shell">
<aside class="dis-sidebar">
<input type="checkbox" id="ac-menu" class="dis-menu-toggle">
<div class="dis-sidebar__app">${appTile(ctx.section === 'home' ? 'suite' : 'di-admin', product)}<span class="dis-sidebar__app-text"><span class="dis-sidebar__app-name">${product}</span><span class="dis-sidebar__app-code">${ctx.section === 'home' ? 'Start' : 'DI Suite'}</span></span><label for="ac-menu" class="dis-iconbtn dis-menu-button" title="Menu">${svg(ICONS.menu)}<span class="dis-sr">Menu</span></label></div>
<div class="dis-menu">
${ws}
${groups}
${isAdmin && ctx.connected?.length ? connectedSection(org, ctx.connected) : ''}
<div class="dis-sidebar__spacer"></div>
<div class="dis-sidebar__user"><span class="dis-avatar dis-avatar--me" aria-hidden="true">${escape(initials(ctx.session.name))}</span><span class="dis-sidebar__user-text"><span class="dis-sidebar__user-name">${escape(ctx.session.name)}</span><span class="dis-sidebar__user-role">${isAdmin ? 'Admin' : 'Member'}</span></span>
<form class="inline" method="post" action="/admin/logout">${csrfField(ctx.session.csrf)}<button type="submit" class="dis-btn--ghost">Sign out</button></form></div>
</div>
</aside>
<main class="dis-main"><div class="dis-page">
<header class="dis-topbar"><nav class="dis-crumbs" aria-label="Breadcrumb">${product}<span class="dis-crumbs__sep">/</span>${org}<span class="dis-crumbs__sep">/</span><span class="dis-crumbs__here" aria-current="page">${here}</span></nav>
<div class="dis-topbar__right">${appSwitcher(ctx.apps ?? [])}</div></header>
<div class="dis-content ac-content">${scrollTables(body)}</div></div></main></div></body></html>`;
}

/** An application on the start page: the person's roles in it (empty = no access) and its address, if any. */
export interface HomeApp {
  clientId: string;
  name: string;
  description: string;
  roles: string[];
  url: string | null;
}

/**
 * The suite's start page (docs/plan-admin-console-wyglad.md, decision 6): "Your apps" where the person holds a role in
 * the organization, "More in the suite" for the rest turned on there. A link only to an address from configuration.
 */
/**
 * The administrator's first steps (step 5 of docs/plan-administrator-firmy.md) above the applications; nothing when
 * every step is done.
 */
export function firstStepsBody(steps: FirstStep[]): string {
  if (!steps.length || steps.every((s) => s.done)) return '';
  const left = steps.filter((s) => !s.done).length;
  const items = steps.map((s) => `<li data-step="${escape(s.id)}" data-done="${s.done}">${s.done ? pill('ok', 'Done') : pill('waiting', 'To do')} <a href="${escape(s.href)}">${escape(s.title)}</a><br><span class="muted">${escape(s.text)}</span></li>`);
  return `<section class="card ac-first-steps"><h2>First steps <span class="muted">${left} of ${steps.length} left</span></h2>
<p class="muted">What your organization needs before your team works in the suite. The list goes once everything is done.</p><ol>${items.join('')}</ol></section>
`;
}

export function homeBody(org: string, name: string, apps: HomeApp[], steps: FirstStep[] = []): string {
  const tile = (a: HomeApp) => {
    const inner = `${appTile(a.clientId, a.name, ' dis-mark-tile--lg')}<span class="ac-app__text"><span class="ac-app__name">${escape(a.name)}</span>${
      a.description ? `<span class="ac-app__desc">${escape(a.description)}</span>` : ''}${
      a.roles.length ? `<span class="ac-app__roles">${a.roles.map((r) => `<span class="dis-tag">${escape(r)}</span>`).join('')}</span>` : '<span class="ac-app__note">No access</span>'}${
      a.roles.length && !a.url ? '<span class="ac-app__note">No page to open here</span>' : ''}</span>`;
    if (!a.roles.length) return `<div class="ac-app is-locked" data-app="${escape(a.clientId)}">${inner}</div>`;
    return a.url
      ? `<a class="ac-app" data-app="${escape(a.clientId)}" href="${escape(a.url)}"${a.url.startsWith('/') ? '' : ' rel="noopener noreferrer"'}>${inner}</a>`
      : `<div class="ac-app" data-app="${escape(a.clientId)}">${inner}</div>`;
  };
  const yours = apps.filter((a) => a.roles.length);
  const more = apps.filter((a) => !a.roles.length);
  const first = name.split(/\s+/)[0] ?? name;
  return `<h1>Welcome, ${escape(first)}</h1>
<p class="muted">The applications of the suite in ${escape(org)}. Each one signs you in with your suite account.</p>
${firstStepsBody(steps)}<h2>Your apps</h2>${yours.length ? `<div class="ac-apps" data-section="yours">${yours.map(tile).join('')}</div>` : `<p class="muted">You hold no role in ${escape(org)} yet: ask an administrator of ${escape(org)} for one.</p>`}
${more.length ? `<h2>More in the suite</h2><p class="muted">Turned on in ${escape(org)}; an administrator gives roles in them.</p><div class="ac-apps" data-section="more">${more.map(tile).join('')}</div>\n` : ''}`;
}

/**
 * A destructive action asked first (docs/plan-admin-console-wyglad.md, step 2): the danger button on a page is a link
 * here; this page names what goes and what follows, and its red button posts the same form the page used to post.
 * Every text is escaped; `fields` become hidden inputs.
 */
export interface Confirmation {
  question: string;
  effects: string[];
  action: string;
  fields?: Record<string, string>;
  button: string;
  /** The page to go back to. */
  cancel: string;
}

export function confirmBody(c: Confirmation, csrf: string): string {
  const hidden = Object.entries(c.fields ?? {}).map(([k, v]) => `<input type="hidden" name="${escape(k)}" value="${escape(v)}">`).join('');
  return `<section class="ac-confirm dis-pop" data-confirm="${escape(c.action)}"><div class="dis-pop__card ac-confirm__card">
<h1>${escape(c.question)}</h1>${c.effects.length ? `<ul>${c.effects.map((e) => `<li>${escape(e)}</li>`).join('')}</ul>` : ''}
<form method="post" action="${escape(c.action)}">${csrfField(csrf)}${hidden}<div class="ac-confirm__actions"><a class="dis-btn" href="${escape(c.cancel)}">Cancel</a><button type="submit" class="dis-btn--danger-solid">${escape(c.button)}</button></div></form>
</div></section>`;
}

/** The danger button of a page: a link to its confirmation (a GET of the same address the form posts to). */
const dangerLink = (href: string, label: string, extra = '') => `<a class="dis-btn dis-btn--danger" href="${href}"${extra}>${label}</a>`;

/** A page outside the console's shell (a refusal, the invitation's end): one card in the middle. */
function solo(title: string, inner: string): string {
  return `${head(title)}<body class="dis-app"><main class="dis-solo ac-solo"><div class="dis-pop"><div class="dis-card dis-card--pad-lg">${inner}</div></div></main></body></html>`;
}

export function peopleBody(org: string, people: Person[], products: Record<string, string[]>, csrf: string): string {
  const base = `/admin/o/${escape(org)}/people`;
  const options = Object.entries(products).flatMap(([client, roles]) => roles.map((r) => `${client}:${r}`));
  const rows = people.map((p) => {
    const roles = p.roles.map((r) =>
      `<span class="role">${escape(r)} <a class="ac-role-x" href="${base}/${escape(p.id)}/revoke?role=${escape(encodeURIComponent(r))}" title="Take this role away" aria-label="Take ${escape(r)} away">×</a></span>`).join('');
    const legacy = p.legacyRoles.filter((r) => !p.roles.includes(r)).map((r) =>
      `<span class="role" title="Granted realm-wide before roles per organization: it gives nothing here; move it with identity roles migrate apply">${escape(r)} <span class="muted">(suite-wide, not in effect)</span></span>`).join('');
    const grant = `<form class="inline" method="post" action="${base}/${escape(p.id)}/grant">${csrfField(csrf)}<select name="role" aria-label="Role to grant to ${escape(p.name)}">${
      options.filter((o) => !p.roles.includes(o)).map((o) => `<option>${escape(o)}</option>`).join('')}</select> <button type="submit">Grant</button></form>`;
    const remove = dangerLink(`${base}/${escape(p.id)}/remove`, `Remove from ${escape(org)}`);
    return `<tr><td>${escape(p.name)}<br><span class="muted">${escape(p.email)}</span></td><td>${roles + legacy || '<span class="muted">no role</span>'}<br>${grant}</td><td>${remove}</td></tr>`;
  });
  return `<h1>People</h1>
<form method="post" action="${base}/add">${csrfField(csrf)}<label>Add a person by e-mail <input type="email" name="email" required></label> <button type="submit" class="dis-btn--primary">Add</button>
<span class="muted">For someone who has signed in to the suite once. Anyone else joins by an <a href="/admin/o/${escape(org)}/invitations">invitation link</a>.</span></form>
<table><thead><tr><th>Person</th><th>Product roles</th><th></th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="3" class="muted">No people yet.</td></tr>'}</tbody></table>`;
}

const LEVEL_TEXT: Record<string, string> = {
  '': '—', none: 'none', read: 'read', propose: 'propose', execute: 'execute',
};

/**
 * The agent permissions matrix (AN16 step 2, contract 0.45.0): one row per agent and `*`, one column per system, each
 * cell a level or — (no entry: the `*` row decides, else read). One form saves the whole matrix; `base` guards against a
 * change made meanwhile. `execute` lets an agent act without anyone's consent, so the page names every such cell.
 */
export function permissionsSection(org: string, matrix: AgentPermissions | null, agentNames: string[], csrf: string): string {
  const base = `/admin/o/${escape(org)}/agents/permissions`;
  const columns = columnsOf(matrix);
  const rows = matrix ? [...matrix.agents] : [{ agent: '*', systems: {} as Record<string, string> }];
  const blank = { agent: '', systems: {} as Record<string, string> };
  const all = [...rows, blank];
  const select = (i: number, key: string, value: string, label: string) =>
    `<select name="lvl_${i}_${key}" aria-label="${escape(label)}">${['', ...LEVELS].map((l) => `<option value="${l}"${l === value ? ' selected' : ''}>${LEVEL_TEXT[l]}</option>`).join('')}</select>`;
  const body = all.map((r, i) => {
    const name = r.agent;
    const who = name === '*' ? 'every other agent' : name || 'a new agent';
    const nameCell = name === '*'
      ? `<input type="hidden" name="agent_${i}" value="*"><strong>*</strong><br><span class="muted">every other agent</span>`
      : `<input type="text" name="agent_${i}" value="${escape(name)}" size="18" maxlength="120" aria-label="Agent name${name ? ` (${escape(name)})` : ' of a new row'}"${name ? '' : ' placeholder="add an agent"'}>`;
    const cells = columns.map((c, ci) => `<td>${select(i, String(ci), r.systems[c] ?? '', `${c} for ${who}`)}</td>`).join('');
    const note = 'note' in r && typeof r.note === 'string' ? r.note : '';
    const remove = name && name !== '*' ? `<label><input type="checkbox" name="remove_${i}" value="1"> remove</label>` : '';
    return `<tr><td>${nameCell}</td>${cells}<td>${select(i, 'new', '', `the new system for ${who}`)}</td><td><input type="text" name="note_${i}" value="${escape(note)}" size="20" maxlength="300" aria-label="Note for ${escape(who)}"> ${remove}</td></tr>`;
  });
  const grants = executeGrants(matrix);
  const warning = grants.length
    ? `<p>${pill('waiting', 'execute')} These agents act without anyone's consent in: ${grants.map(escape).join(', ')}.</p>`
    : '';
  const state = matrix
    ? `<p class="muted">Changed ${escape(matrix.updated_at)} by ${escape(matrix.updated_by.name)}. ${dangerLink(`${base}/remove`, 'Remove the matrix')}</p>`
    : `<p class="muted">${escape(org)} has no matrix yet: agents work as before, by each repository's own policy. Saving the form creates it.</p>`;
  const known = agentNames.length ? `<p class="muted">Agents with an account in ${escape(org)}: ${agentNames.map(escape).join(', ')}. A row may also name an agent of the agent factory that has no account.</p>` : '';
  return `<h2 id="permissions">Permissions</h2>
<p class="muted">What each agent may do in each system: <strong>read</strong>; <strong>propose</strong> (a draft, branch or pull request that acts only after a person agrees); <strong>execute</strong> (acts without further consent); <strong>none</strong>. — means no entry: the * row decides, else read. Names as the agent audit log has them. The matrix only tightens each repository's own policy.</p>
${state}${warning}${known}
<form method="post" action="${base}">${csrfField(csrf)}<input type="hidden" name="base" value="${escape(matrix?.updated_at ?? '')}"><input type="hidden" name="rows" value="${all.length}">
<div class="ac-scroll" role="region" aria-label="Agent permissions matrix" tabindex="0"><table><thead><tr><th>Agent</th>${columns.map((c) => `<th>${escape(c)}</th>`).join('')}<th><input type="text" name="new_system" size="10" maxlength="64" placeholder="other system" aria-label="Another system"></th><th>Note</th></tr></thead><tbody>${body.join('')}</tbody></table></div>
<p><button type="submit" class="dis-btn--primary">Save permissions</button></p></form>`;
}

export function agentsBody(org: string, agents: AgentView[], csrf: string, permissions = ''): string {
  const base = `/admin/o/${escape(org)}/agents`;
  const rows = agents.map((a) => {
    const action = a.enabled ? 'disable' : 'enable';
    return `<tr><td>${escape(a.clientId)}</td><td>${a.enabled ? pill('ok', 'On') : pill('problem', 'Off')}</td><td>${escape(a.owner)}</td><td>${escape(a.reviewBy)}</td>
<td><form class="inline" method="post" action="${base}/${escape(a.clientId)}/${action}">${csrfField(csrf)}<button type="submit">${a.enabled ? 'Turn off' : 'Turn on'}</button></form></td></tr>`;
  });
  return `<h1>Agents</h1>
<p>${dangerLink(`${base}/disable-all`, `Turn off every agent of ${escape(org)}`)}
<span class="muted">New tokens stop at once; issued ones expire within minutes.</span></p>
<table><thead><tr><th>Agent</th><th>State</th><th>Owner</th><th>Review by</th><th></th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="5" class="muted">No agents.</td></tr>'}</tbody></table>
${permissions}`;
}

const day = (d: Date | null) => (d ? escape(d.toISOString().slice(0, 10)) : '');

/**
 * Invitations by link (docs/plan-admin-console-ac1b.md): a new one with product roles, the list, revoking. `former`: the
 * authors who are no longer administrators; their open links do not work.
 */
export function invitationsBody(org: string, invitations: Invitation[], products: Record<string, string[]>, csrf: string, now: Date, former: Set<string>, created?: string): string {
  const base = `/admin/o/${escape(org)}/invitations`;
  const options = Object.entries(products).flatMap(([client, roles]) => roles.map((r) => `${client}:${r}`));
  const shown = created
    ? `<p><strong>Send this link to the person you invite.</strong> It is shown only now, works once and for 7 days:</p>
<p><input type="text" readonly size="90" value="${escape(created)}"></p>`
    : '';
  const stateOf = (i: Invitation) => (i.usedAt ? `used ${day(i.usedAt)}` : i.revokedAt ? `revoked ${day(i.revokedAt)}` : i.expiresAt <= now ? 'expired' : 'open');
  const NOT_VALID = 'not valid: its author is no longer an administrator';
  const rows = invitations.map((i) => {
    const state = stateOf(i);
    const revoke = state === 'open'
      ? dangerLink(`${base}/${escape(i.id)}/revoke`, 'Revoke', ` data-invitation="${escape(i.id)}"`)
      : '';
    return `<tr><td>${escape(i.roles.join(', '))}</td><td>${escape(i.createdByName)}<br><span class="muted">${day(i.createdAt)}, until ${day(i.expiresAt)}</span></td><td>${escape(state === 'open' && former.has(i.createdBySub) ? NOT_VALID : state)}</td><td>${revoke}</td></tr>`;
  });
  return `<h1>Invitations</h1>${shown}
<form method="post" action="${base}">${csrfField(csrf)}<fieldset><legend>Product roles for the person you invite</legend>${
    options.map((o) => `<label class="role"><input type="checkbox" name="role" value="${escape(o)}"> ${escape(o)}</label>`).join(' ')}</fieldset>
<button type="submit" class="dis-btn--primary">Create an invitation link</button> <span class="muted">They sign in with the suite (Google or your organization's sign-in), never with a password.</span></form>
<table><thead><tr><th>Roles</th><th>Created by</th><th>State</th><th></th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="4" class="muted">No invitations yet.</td></tr>'}</tbody></table>`;
}

/** The organization's own OIDC provider (AC1b.2): its settings without the secret, the form, removing it. */
export function signInBody(org: string, provider: OrgProvider | null, domains: string[], csrf: string, redirect: string, pending: PendingDomain[] = []): string {
  const base = `/admin/o/${escape(org)}/sign-in`;
  // Domains (step 6 of docs/plan-administrator-firmy.md, D4): confirmed ones in Keycloak, others waiting for their TXT record.
  const confirmed = domains.map((d) => `<li data-domain="${escape(d)}">${pill('ok', 'Confirmed')} <strong>${escape(d)}</strong> ${
    provider?.domain === d ? '<span class="muted">used by your sign-in</span>' : dangerLink(`${base}/domains/remove?domain=${escape(encodeURIComponent(d))}`, 'Remove')}</li>`);
  const waiting = pending.map((d) => `<li data-pending="${escape(d.domain)}">${pill('waiting', 'Waiting for DNS')} <strong>${escape(d.domain)}</strong>
<br>Add a TXT record named <code>${escape(TXT_NAME(d.domain))}</code> with the value <code>${escape(txtValue(d.token))}</code>, then:
<form class="inline" method="post" action="${base}/domains/check">${csrfField(csrf)}<input type="hidden" name="domain" value="${escape(d.domain)}"><button type="submit">Check</button></form>
${dangerLink(`${base}/domains/remove?domain=${escape(encodeURIComponent(d.domain))}`, 'Remove')}</li>`);
  const domainsSection = `<h2>Domains</h2>
<p class="muted">People with an address at a domain of ${escape(org)} sign in through its own sign-in once it is set. A domain counts only after a TXT record in its DNS proves it is yours; the record can go once the domain is confirmed.</p>
${confirmed.length || waiting.length ? `<ul class="ac-domains">${[...confirmed, ...waiting].join('')}</ul>` : '<p class="muted">No domain yet.</p>'}
<form method="post" action="${base}/domains">${csrfField(csrf)}<label>Add a domain <input type="text" name="domain" placeholder="example.com" required size="40"></label> <button type="submit">Add</button></form>`;
  const where =
    provider?.kind === 'saml'
      ? `sign in through SAML at <code>${escape(provider.issuer)}</code> (metadata <code>${escape(provider.metadataUrl)}</code>)`
      : `sign in at <code>${escape(provider?.issuer ?? '')}</code> (client <code>${escape(provider?.clientId ?? '')}</code>)`;
  const now = provider
    ? `<p>People with an address at <strong>${escape(provider.domain)}</strong> ${where}.</p>
<p>${dangerLink(`${base}/remove`, 'Remove this sign-in')}
<span class="muted">People it created stay in the organization but cannot sign in until another one is set.</span></p>`
    : '<p class="muted">No sign-in of your own yet: people sign in with Google.</p>';
  const field = (name: string, label: string, value = '', type = 'text', extra = '') =>
    `<p><label>${label}<br><input type="${type}" name="${name}" value="${escape(value)}" size="60" ${extra}></label></p>`;
  const choices = domains.map((d) => `<option${provider?.domain === d ? ' selected' : ''}>${escape(d)}</option>`).join('');
  const domain = domains.length
    ? `<p><label>Your domain<br><select name="domain" required>${choices}</select></label></p>`
    : '<p class="muted">Add your domain and confirm it first (Domains, above): the sign-in needs one.</p>';
  const oidc = provider?.kind === 'oidc' ? provider : null;
  return `<h1>Sign-in</h1>${now}
${domainsSection}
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
  org: string, apps: Application[], holders: { roles: Record<string, RoleHolders>; complete: boolean },
  use: { on: Set<string>; csrf: string; unavailable?: Map<string, string> },
): string {
  const unavailable = use.unavailable ?? new Map<string, string>();
  const none: RoleHolders = { people: [], agents: [] };
  const base = `/admin/o/${escape(org)}/apps`;
  const nameOf = (id: string) => apps.find((a) => a.clientId === id)?.name ?? OUTSIDE[id]?.name ?? id;
  const cards = apps.map((a) => {
    const isOn = use.on.has(a.clientId);
    const req = REQUIREMENTS.find((r) => r.app === a.clientId);
    const needs = req ? `<p class="muted">Needs ${escape(req.anyOf.map(nameOf).join(' or '))} on. ${escape(req.why)}</p>` : '';
    const why = unavailable.get(a.clientId);
    const toggle = ALWAYS_ON.has(a.clientId)
      ? `${pill('ok', 'On')} <span class="muted">always</span>`
      : why
        ? `${pill('neutral', 'Not available')} <span class="muted">${escape(why)}</span>`
        : `${isOn ? pill('ok', 'On') : pill('neutral', 'Off')} <form class="inline" method="post" action="${base}/${escape(a.clientId)}/${isOn ? 'turn-off' : 'turn-on'}">${csrfField(use.csrf)}<button type="submit">${isOn ? 'Turn off' : 'Turn on'}</button></form>`;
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
      ...(a.modelClient ? [`<li>${escape(a.name)} shows the organization's model gateway a token of <code>${escape(a.modelClient)}</code>, which has no role in the suite (AI model page).</li>`] : []),
    ];
    return `<section class="app" data-app="${escape(a.clientId)}" data-on="${isOn}"${why ? ' data-available="false"' : ''}><h2>${escape(a.name)} <span class="muted">${escape(a.clientId)}</span></h2>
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
      ...on.map((id) => `${escape(nameOf(id))} ${pill('ok', 'on')}`),
      ...off.filter((id) => !unavailable.has(id)).map((id) => `${escape(nameOf(id))} ${pill('neutral', 'off')}`),
      ...off.filter((id) => unavailable.has(id)).map((id) => `${escape(nameOf(id))} ${pill('neutral', 'not available')}`),
      ...outside.map((id) => `${escape(nameOf(id))} <span class="muted">(${escape(OUTSIDE[id]?.note ?? 'outside this console')})</span>`),
    ];
    const offHere = off.filter((id) => !unavailable.has(id)).length;
    const state = offHere ? pill('waiting', `${offHere} off`) : off.length ? pill('neutral', 'not available') : pill('ok', 'complete');
    return `<section class="card" data-package="${escape(pkg.name)}"><h2>${escape(pkg.name)} ${state}</h2><p>${members.join(', ')}</p><p class="muted">${escape(pkg.why)}</p></section>`;
  });
  return `<h1>Applications</h1>
<p>The suite's applications that sign people in through DI Identity, whether each is on in ${escape(org)}, the roles people and agents of ${escape(org)} hold in each, and the connections between applications that go through DI Identity. People get roles on the <a href="/admin/o/${escape(org)}/people">People</a> page.</p>
<p class="muted">Each application works on its own, like one application of a suite bought alone. Turning one off here only stops this console from offering its roles; it needs nobody of ${escape(org)} to hold a role in it, and an application another one needs cannot be turned off while that one is on. An application that serves one organization of this suite for now is not available to the others until it serves many. Signing secrets, tokens and the state of each application's connections (GitHub, Jira, Slack, pdi and others) are managed in the application itself: open its settings.</p>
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
      return `${pill('neutral', 'State unknown')} <span class="muted">${escape(state.reason)}</span>`;
    case 'not_reported':
      return '<span class="muted">Not reported by the application</span>';
    case 'connected':
      return `${pill('ok', 'Connected', ' data-state="connected"')}${details(state, now)}`;
    case 'not_connected':
      return `${pill('neutral', 'Not connected', ' data-state="not_connected"')}${details(state, now)}`;
    case 'error':
      return `${pill('problem', 'Error', ' data-state="error"')}${state.error ? ` <span class="error">${escape(state.error)}</span>` : ''}${details(state, now)}`;
    case 'expired':
      return `${pill('problem', 'Expired', ' data-state="expired"')} <span class="error">The consent expired or was revoked${state.error ? ` (${escape(state.error)})` : ''}.</span>${details(state, now)}`;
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
      return `<section class="app tool" id="tool-${escape(t.id)}" data-tool="${escape(t.id)}"><h2>${escape(t.name)} <span class="muted">Not available</span></h2>
<p class="muted">No application of the suite reads ${escape(t.name)} yet.</p></section>`;
    }
    const rows = t.uses.map((u) => {
      const access = u.access === 'write' ? `<strong class="error">Read and write</strong><br><span class="muted">${escape(u.writes ?? '')}</span>` : 'Read-only';
      return `<tr data-use="${escape(stateKey(u.app, t.id))}"><td>${escape(u.appName)}</td><td>${escape(u.purpose)}<br><span class="muted">${escape(u.how)}</span></td><td>${access}</td><td>${stateCell(states[stateKey(u.app, t.id)], now)}</td><td>${manageCell(u)}</td></tr>`;
    }).join('');
    return `<section class="app tool" id="tool-${escape(t.id)}" data-tool="${escape(t.id)}"><h2>${escape(t.name)}</h2>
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
<button type="submit" class="dis-btn--primary">${model ? 'Save the default rule' : 'Create the operating model'}</button></form></section>`;
  const typeCards = model
    ? types.map(([t, r]) => `<section class="card" data-rule="${escape(t)}"><h2><code>${escape(t)}</code></h2><form method="post" action="${base}/rule">${hidden}<input type="hidden" name="type" value="${escape(t)}">
${fields(r, true)}<button type="submit">Save</button></form>
<p>${dangerLink(`${base}/remove?type=${escape(encodeURIComponent(t))}`, 'Remove this rule')} <span class="muted">The type follows the default rule again.</span></p></section>`)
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
  /** DI Channels serves no Slack workspace for the organization yet: the page offers to connect one. */
  | { kind: 'not_served'; canEdit: boolean; csrf: string }
  | { kind: 'state'; state: ChannelsState; canEdit: boolean; candidates: ModelPerson[]; csrf: string; timeZones: string[] };

/** Slack's page where the app is reinstalled (a fixed address: the console does not know the app's id). */
export const SLACK_APPS_URL = 'https://api.slack.com/apps';
const LABELS: Record<ChannelsField, string> = { quiet_hours: 'Quiet hours', approver: 'Fallback approver', watch: 'Watched channels', suggestions: 'Suggestions' };
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
const CHANNELS_ADMIN_ONLY = (org: string) => `Only a person with the admin role of DI Channels (di-channels:admin) in ${escape(org)} connects or disconnects Slack.`;
/** The button that asks DI Channels for an install address (step 4 of dbqm45/di-channels docs/plan-wielodostepnosc.md). */
const connectSlack = (org: string, csrf: string, label: string) =>
  `<form class="inline" method="post" action="/admin/o/${escape(org)}/channels/slack/connect">${csrfField(csrf)}<button type="submit" class="dis-btn--primary">${label}</button></form>`;

/**
 * After "Connect Slack": the console's policy lets a form go only to the console itself, so the admin goes on to Slack
 * by a link. The address carries DI Channels' one-time state, valid ten minutes; Slack sends them back to DI Channels.
 */
export function slackHandoffBody(org: string, installUrl: string, expiresAt: string): string {
  return `<h1>Continue in Slack</h1>
<p>Slack asks you to allow DI Suite in a workspace. Choose the workspace of ${escape(org)}: one workspace belongs to one organization of the suite.</p>
<p><a class="dis-btn dis-btn--primary" href="${escape(installUrl)}" rel="noopener noreferrer">Continue in Slack</a> <a class="dis-btn" href="/admin/o/${escape(org)}/channels">Cancel</a></p>
<p class="muted">The link works once, until ${utc(expiresAt)}. Slack then brings you back to the Channels page with the result.</p>`;
}

/**
 * What DI Channels says when it sends the admin back from Slack (`?slack=<code>` on the Channels page; the codes are
 * DI Channels' `CONSOLE_RESULTS` in src/slack-oauth.ts). Only a known code shows, always with its own fixed text: nothing
 * from the address reaches the page.
 */
export const SLACK_RESULTS = {
  connected: ['ok', 'Slack connected', 'DI Channels now uses this Slack workspace for your organization.'],
  cancelled: ['neutral', 'Slack not connected', 'The installation was cancelled in Slack.'],
  failed: ['problem', 'Slack not connected', 'Slack did not complete the installation. Try again; if it fails again, the operator of DI Channels finds the reason in its log.'],
  other_organization: ['problem', 'Slack not connected', 'This Slack workspace is already connected to another organization in the suite.'],
  taken: ['waiting', 'Slack not connected', 'Your organization already has another Slack workspace connected: disconnect it here first.'],
} as const satisfies Record<string, readonly ['ok' | 'neutral' | 'problem' | 'waiting', string, string]>;
export type SlackResult = keyof typeof SLACK_RESULTS;
export const slackResultOf = (value: unknown): SlackResult | undefined =>
  typeof value === 'string' && Object.hasOwn(SLACK_RESULTS, value) ? (value as SlackResult) : undefined;

/**
 * DI Channels' notification rules (AC4, docs/plan-admin-console-ac4.md), read from DI Channels each time (the console
 * keeps no copy): the Slack installation on top, then the rules. A rule set in DI Channels' environment is shown read
 * only. Editable only by an admin of DI Channels in the organization; the approver is chosen among DI Decision's people.
 */
export function channelsBody(org: string, view: ChannelsView, result?: SlackResult): string {
  const notice = result ? (([tone, label, text]) => `<p data-notice="slack" role="status">${pill(tone, label)} ${text}</p>`)(SLACK_RESULTS[result]) : '';
  const intro = `<h1>Channels</h1>
<p>How DI Channels notifies people of ${escape(org)} in Slack. DI Channels keeps these rules and reads them for every message; this page reads them from there and sends changes there.</p>${notice}`;
  if (view.kind === 'not_connected') {
    return `${intro}<p class="muted">DI Channels is not connected to the console: set APP_URL_DI_CHANNELS and CHANNELS_ADMIN_SECRET_DI_CHANNELS (the same secret as SUITE_ADMIN_SECRET in DI Channels).</p>`;
  }
  if (view.kind === 'off') return `${intro}<p class="muted">DI Channels is off in this organization (<a href="/admin/o/${escape(org)}/apps">Applications</a>).</p>`;
  if (view.kind === 'unavailable') return `${intro}<p class="error">The settings could not be read: ${escape(view.reason)}.</p>`;
  if (view.kind === 'not_served') {
    return `${intro}<section class="card" data-section="slack"><h2>Slack</h2><p>${pill('neutral', 'Not connected')} No Slack workspace is connected for ${escape(org)}.</p>
${view.canEdit ? `<p>${connectSlack(org, view.csrf, 'Connect Slack')}</p><p class="muted">You install the suite's Slack app in your workspace; Slack asks you to allow it. You need to be allowed to install apps in that workspace.</p>` : `<p class="muted">${CHANNELS_ADMIN_ONLY(org)}</p>`}</section>
<p class="muted">The notification rules appear here once a workspace is connected.</p>`;
  }
  const { state, canEdit, candidates, csrf } = view;
  const s = state.settings;
  const slack = state.slack;
  const fromConsole = slack.source === 'console';
  const reinstall = fromConsole
    ? 'connect Slack again'
    : `<a href="${SLACK_APPS_URL}" rel="noopener noreferrer">reinstall the app in Slack</a> (Your apps → the app → Install App → Reinstall to Workspace)`;
  const again = fromConsole && canEdit ? `<p>${connectSlack(org, csrf, 'Connect Slack again')}</p>` : '';
  const install = slack.state === 'connected'
    ? `<p>${pill('ok', `Installed${slack.team ? ` in ${slack.team}` : ''}`)}</p>${slack.missing_scopes.length
      ? `<p>${pill('waiting', 'Permissions missing')} The token lacks ${slack.missing_scopes.map((x) => `<code>${escape(x)}</code>`).join(', ')}: ${fromConsole ? '' : 'paste the current manifest of DI Channels in the app\'s settings and '}${reinstall}.</p>${again}`
      : '<p class="muted">The token has every permission DI Channels asks for.</p>'}`
    : slack.state === 'expired'
      ? `<p>${pill('problem', 'Expired')} Slack no longer accepts the bot token: ${fromConsole ? reinstall : `${reinstall} and put the new token in SLACK_BOT_TOKEN of DI Channels`}.</p>${again}`
      : slack.state === 'error'
        ? `<p>${pill('problem', 'Error')} Slack answered with an error when DI Channels checked the token.</p>`
        : `<p>${pill('neutral', 'No answer')} Slack did not answer DI Channels just now.</p>`;
  const by = slack.connected_by ? ` by ${escape(slack.connected_by.name)}` : '';
  const origin = fromConsole
    ? `<p class="muted">Connected from this console${by}${slack.connected_at ? ` on ${utc(slack.connected_at)}` : ''}.</p>${canEdit
      ? `<p>${dangerLink(`/admin/o/${escape(org)}/channels/slack/disconnect`, 'Disconnect Slack')}</p>` : `<p class="muted">${CHANNELS_ADMIN_ONLY(org)}</p>`}`
    : slack.source === 'env'
      ? `<p class="muted">The workspace is set in DI Channels' environment (SLACK_BOT_TOKEN): its operator changes it there.</p>${canEdit
        ? `<p>${connectSlack(org, csrf, 'Move it to the console')}</p><p class="muted">Install the app again in the same workspace: DI Channels then keeps its token, and the workspace can be disconnected here.</p>` : ''}`
      : '';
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
  const head = `${intro}<section class="card" data-section="slack"><h2>Slack</h2>${install}${origin}</section><h2>Notification rules</h2>${table}`;
  if (!state.editable) return `${head}<p class="error">They cannot be changed here: ${escape(state.reason ?? 'DI Channels does not allow it')}.</p>${history}`;
  if (!canEdit) return `${head}<p class="muted">Only a person with the admin role of DI Channels (di-channels:admin) in ${escape(org)} changes them here.</p>${history}`;
  if (state.managed.length === 4) return `${head}<p class="muted">Every rule is set in DI Channels' environment.</p>${history}`;

  const hours = (name: string, current: number, label: string) =>
    `<select name="${name}" aria-label="${label}">${Array.from({ length: 24 }, (_, h) => `<option value="${h}"${h === current ? ' selected' : ''}>${hh(h)}</option>`).join('')}</select>`;
  const check = (name: string, on: boolean, label: string) => `<label><input type="checkbox" name="${name}" value="yes"${on ? ' checked' : ''}> ${label}</label>`;
  const fields: string[] = [];
  if (!managed('quiet_hours') && q) {
    fields.push(`<fieldset><legend>Quiet hours</legend><p>From ${hours('quiet_from', q.from, 'Quiet from')} until ${hours('quiet_until', q.until, 'Quiet until')} <span class="muted">(the same hour: no quiet on working days)</span></p>
<p>${check('weekends', q.weekends, 'Saturday and Sunday are quiet')}</p>
<p><label>Time zone<br><input type="text" name="time_zone" required maxlength="64" value="${escape(q.time_zone)}" list="time-zones"></label>
<datalist id="time-zones">${view.timeZones.map((z) => `<option value="${escape(z)}">`).join('')}</datalist></p>
<p class="muted">A message inside quiet hours waits in Slack until they end.</p></fieldset>`);
  }
  if (!managed('approver')) {
    const current = s.approver ?? null;
    const people = current && !candidates.some((c) => c.id === current.id) ? [...candidates, { ...current, name: `${current.name} (no DI Decision role)` }] : candidates;
    const options = [['none', 'nobody'], ...people.map((p) => [p.id, p.name])] as [string, string][];
    fields.push(`<fieldset><legend>Fallback approver</legend><p><select name="approver" aria-label="Fallback approver">${options.map(([v, l]) => `<option value="${escape(v)}"${v === (current?.id ?? 'none') ? ' selected' : ''}>${escape(l)}</option>`).join('')}</select></p>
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
${fields.join('\n')}<button type="submit" class="dis-btn--primary">Save</button></form></section>`;
  return `${head}${form}<p class="muted">DI Channels checks the rules again and notes each change with your name.</p>${history}`;
}

/** The AI model page (AN14 step 2): the connection DI Identity keeps and what each connected application says. */
export interface ModelView {
  connection: ModelConnection | null;
  apps: ({ app: string; status: AppStatus } | { app: string; unavailable: string })[];
  csrf: string;
  /** The console runs on localhost: an http address on localhost is allowed too. */
  allowLocal: boolean;
  /**
   * SUITE_ORGANIZATION, only when this is another organization: the keys the applications hold in their own
   * configuration are for that organization's gateway alone (step 8a of docs/plan-model-wielu-firm.md, M3).
   */
  keysFor?: string;
}

const utc = (at: string) => `${escape(at.replace('T', ' ').slice(0, 16))} UTC`;
const AUTH_TEXT = {
  suite_token: 'Suite token: each application sends its own service token from DI Identity; the gateway checks it with the suite\'s keys (JWKS). No key anywhere in the suite.',
  app_key: 'Key in each application: the gateway takes only a key, which each application holds in its own configuration.',
} as const;

export function modelBody(org: string, view: ModelView): string {
  const { connection: c, csrf } = view;
  const base = `/admin/o/${escape(org)}/model`;
  const hidden = `${csrfField(csrf)}<input type="hidden" name="base" value="${escape(c?.updated_at ?? '')}">`;
  const intro = `<h1>AI model</h1>
<p>The model the suite's applications use for ${escape(org)}: your own gateway or a provider's API. You give the address and how the applications authenticate; an application reads the list of models there, which also tells the protocol (OpenAI or Anthropic), and you choose the models from it. The suite keeps no key.</p>`;
  const address = `<form method="post" action="${base}/address">${hidden}
<p><label>Address<br><input type="url" name="base_url" required maxlength="300" size="50" value="${escape(c?.base_url ?? '')}" placeholder="https://llm.example.com"></label><br><span class="muted">Without /v1: the applications add /v1/models and the rest. https${view.allowLocal ? ', or http on localhost' : ''}.</span></p>
<fieldset><legend>How the applications authenticate</legend>${(['suite_token', 'app_key'] as const).map((a) => `<p><label><input type="radio" name="auth" value="${a}"${(c?.auth ?? 'suite_token') === a ? ' checked' : ''}> ${escape(AUTH_TEXT[a])}</label></p>`).join('')}${
  view.keysFor ? `<p class="muted">The keys the applications hold in their own configuration are for ${escape(view.keysFor)} only: with a key, only <code>qa --assist</code> uses this gateway for ${escape(org)}, with the person's own key (QA_AI_GATEWAY_KEY).</p>` : ''}</fieldset>
<button type="submit"${c ? '' : ' class="dis-btn--primary"'}>${c ? 'Save the address' : 'Connect'}</button></form>`;
  const appsCard = `<section class="card" data-section="apps"><h2>Applications</h2>${view.apps.length
    ? `<table><thead><tr><th>Application</th><th>Model from</th><th>Key</th><th>AI</th></tr></thead><tbody>${view.apps.map((a) => 'status' in a
      ? `<tr data-app="${escape(a.app)}"><td>${escape(a.app)}</td><td>${a.status.source === 'suite' ? 'this page' : a.status.source === 'env' ? 'its environment' : '<span class="muted">nowhere</span>'}${a.status.model ? ` · <code>${escape(a.status.model)}</code>` : ''}</td><td>${a.status.key === 'present' ? 'present' : a.status.key === 'missing' ? pill('waiting', 'Missing') : '<span class="muted">not needed</span>'}</td><td>${a.status.ai === 'on' ? pill('ok', 'On') : `${pill('neutral', 'Off')}${a.status.reason ? ` <span class="muted">${escape(REASON_TEXT[a.status.reason])}</span>` : ''}`}</td></tr>`
      : `<tr data-app="${escape(a.app)}"><td>${escape(a.app)}</td><td colspan="3">${pill('neutral', 'No answer')} <span class="muted">${escape(a.unavailable)}</span></td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">No application is connected to this page yet. An application reads the list and checks a model for this page once APP_URL_&lt;CLIENT_ID&gt; and MODEL_SECRET_&lt;CLIENT_ID&gt; are set for it in DI Identity (DI Definition first).</p>'}</section>`;
  if (!c) return `${intro}<section class="card" data-section="connect"><h2>Connect a model</h2>${address}</section>${appsCard}`;

  const listing = c.listing;
  const listed = listing?.outcome === 'listed' ? listing : null;
  const missing = listed ? [c.default_model, c.fast_model].filter((m): m is string => m !== null && !listed.models.includes(m)) : [];
  const connectionCard = `<section class="card" data-section="connection"><h2>Connection</h2><table><tbody>
<tr><td>Address</td><td><code>${escape(c.base_url)}</code></td></tr>
<tr><td>Authentication</td><td>${escape(AUTH_TEXT[c.auth])}</td></tr>
<tr><td>Protocol</td><td>${c.protocol ? escape(c.protocol === 'openai' ? 'OpenAI' : 'Anthropic') : '<span class="muted">not known until the list is read</span>'}</td></tr>
<tr><td>Changed</td><td>${utc(c.updated_at)} by ${escape(c.updated_by.name)}</td></tr></tbody></table>
<h3>Change the address or the authentication</h3>${address}<p class="muted">Another address clears the protocol, the list and the chosen models.</p>
<p>${dangerLink(`${base}/remove`, 'Remove the connection')} <span class="muted">The applications take their own settings again.</span></p></section>`;

  const listLine = !listing
    ? '<p class="muted">The list has not been read yet.</p>'
    : listing.outcome === 'listed'
      ? `<p>${pill('ok', 'Read')} ${listing.models.length} models, ${utc(listing.at)}${listing.via ? ` by ${escape(listing.via)}` : ''}.</p>`
      : `<p>${pill('problem', 'Not read')} ${escape(REASON_TEXT[listing.reason ?? 'other'])}, ${utc(listing.at)}${listing.via ? ` by ${escape(listing.via)}` : ''}.</p>`;
  const warn = missing.length ? `<p class="error" data-warning="not-listed">${pill('waiting', 'Not on the list')} The gateway no longer lists ${missing.map((m) => `<code>${escape(m)}</code>`).join(' and ')}: choose again.</p>` : '';
  const options = (current: string | null, none: boolean) =>
    `${none ? `<option value=""${current ? '' : ' selected'}>none: the default model for everything</option>` : ''}${listed!.models.map((m) => `<option value="${escape(m)}"${m === current ? ' selected' : ''}>${escape(m)}</option>`).join('')}`;
  const choose = listed && listed.models.length
    ? `<form method="post" action="${base}/models">${hidden}
<p><label>Default model<br><select name="default_model" required>${c.default_model && !listed.models.includes(c.default_model) ? '<option value="" selected disabled>choose</option>' : ''}${options(c.default_model ?? listed.models[0]!, false)}</select></label></p>
<p><label>Fast model <span class="muted">(optional, for short and frequent tasks)</span><br><select name="fast_model">${options(c.fast_model, true)}</select></label></p>
<button type="submit" class="dis-btn--primary">Save the models</button></form>`
    : '';
  const modelsCard = `<section class="card" data-section="models"><h2>Models</h2>
<p>Default: ${c.default_model ? `<code>${escape(c.default_model)}</code>` : '<span class="muted">not chosen</span>'} · Fast: ${c.fast_model ? `<code>${escape(c.fast_model)}</code>` : '<span class="muted">none</span>'}</p>
${listLine}${warn}<form method="post" action="${base}/list">${hidden}<button type="submit">Read the model list</button></form>${choose}</section>`;

  const lastCheck = (model: string): Check | undefined => (c.checks ?? []).find((k) => k.model === model);
  const checkRow = (which: 'default' | 'fast', model: string | null) => {
    if (!model) return '';
    const k = lastCheck(model);
    const result = !k ? '<span class="muted">not checked</span>'
      : k.outcome === 'passed'
        ? `${pill('ok', 'Passed')} ${utc(k.at)}${k.latency_ms !== undefined ? `, ${k.latency_ms} ms` : ''}${k.answered_by ? `, answered by <code>${escape(k.answered_by)}</code>` : ''}${k.via ? ` · ${escape(k.via)}` : ''}`
        : `${pill('problem', 'Failed')} ${escape(REASON_TEXT[k.reason ?? 'other'])}, ${utc(k.at)}${k.via ? ` · ${escape(k.via)}` : ''}`;
    return `<tr data-check="${which}"><td>${which === 'default' ? 'Default' : 'Fast'} <code>${escape(model)}</code></td><td>${result}</td><td><form method="post" action="${base}/check">${hidden}<input type="hidden" name="which" value="${which}"><button type="submit">Check the model</button></form></td></tr>`;
  };
  const checkCard = c.default_model
    ? `<section class="card" data-section="check"><h2>Check</h2><table><tbody>${checkRow('default', c.default_model)}${checkRow('fast', c.fast_model)}</tbody></table>
<p class="muted">A check sends one short request to the model that must answer in a fixed JSON shape. Your organization pays for it at the gateway; the suite keeps neither the request nor the answer.</p></section>`
    : '';
  // M3 (step 8a): with a key here, the applications that hold the installation's key give this organization no AI.
  const keyNote = view.keysFor && c.auth === 'app_key'
    ? `<p class="error" data-note="app-key">DI Channels, DI Definition and DI Decision give ${escape(org)} no AI with a key: theirs is for ${escape(view.keysFor)}'s gateway only. Choose the suite token for them; <code>qa --assist</code> works with a person's own key.</p>`
    : '';
  return `${intro}${keyNote}${connectionCard}${modelsCard}${checkCard}${appsCard}`;
}

/** What the invited person sees after joining. */
export function joinedPage(org: string, roles: string[]): string {
  return solo(`Joined ${org}`, `<h1>You joined ${escape(org)}</h1><p>Your roles: ${roles.map((r) => `<span class="role">${escape(r)}</span>`).join('') || '<span class="muted">none new</span>'}.</p>
<p class="muted">Open the suite's applications as usual; they see the new roles at your next sign-in.</p>
<p><a class="dis-btn dis-btn--primary" href="/admin">Open your start page</a></p>`);
}

export function logBody(events: AdminEvent[]): string {
  const rows = events.map((e) => `<tr><td>${escape(e.at?.toISOString().replace('T', ' ').slice(0, 19))}</td><td>${escape(e.actorName)}</td><td>${escape(e.kind)}</td><td>${escape(e.subject)}</td></tr>`);
  return `<h1>Change log</h1><table><thead><tr><th>When (UTC)</th><th>Who</th><th>What</th><th>About</th></tr></thead><tbody>${
    rows.join('') || '<tr><td colspan="4" class="muted">No changes yet.</td></tr>'}</tbody></table>`;
}

/** A refusal page; `trustedHtml` only for fixed messages written here (never for values from outside). */
export function refusal(message: string, trustedHtml = false): string {
  return solo('Admin Console', `<h1>DI Admin Console</h1><p>${pill('problem', 'Refused')}</p><p class="error">${trustedHtml ? message : escape(message)}</p>`);
}
