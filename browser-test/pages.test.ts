import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { ADMIN_SUB, fakeChannels, fakeDecision, fakeModelApp, setup, signIn } from '../test/admin-fixtures.ts';
import { token } from '../test/helpers.ts';
import type { ConnectionStateSource } from '../src/admin/connections.ts';

/**
 * The Admin Console's pages in Chromium (docs/plan-admin-console-wyglad.md, step 5): the real routes on 127.0.0.1 with
 * the fakes of the unit tests, every page at a desktop and a phone width. Each page must pass axe-core's WCAG 2.2 A
 * and AA rules (contrast included), scroll only vertically and log no console error (a CSP refusal is one). A
 * screenshot of each lands in browser-test/screenshots/, which CI keeps as an artifact.
 */

const SHOTS = new URL('./screenshots/', import.meta.url);
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const VIEWPORTS = { desktop: { width: 1360, height: 900 }, phone: { width: 390, height: 844 } } as const;

const connectionStates: ConnectionStateSource = async () => ({
  'di-release:github': { kind: 'connected', scope: { count: 12, unit: 'repositories' }, connectedBy: 'Adm Test', lastFetchAt: '2026-12-09T11:56:00Z' },
  'di-release:jira': { kind: 'expired', error: 'refresh token revoked' },
  'di-definition:jira': { kind: 'connected', scope: { count: 3, unit: 'projects' } },
  'di-definition:confluence': { kind: 'not_connected' },
  'di-definition:figma': { kind: 'unavailable', reason: 'no answer in time' },
});

let browser: Browser;
let base = '';
let admin = '';
let member = '';
const stop: (() => Promise<unknown>)[] = [];

before(async () => {
  mkdirSync(SHOTS, { recursive: true });
  const decision = fakeDecision({ updated_at: '2026-12-08T09:00:00Z', decider: { name: 'Ola Test', id: 'p-ola' }, deputy: { name: 'Adm Test', id: ADMIN_SUB }, types: { 'gate.b3': { deputy: null, business_days: 5 } } });
  const channels = fakeChannels();
  // The AI model page (AN14 step 2): a connection with a list, the chosen models and one check, and two applications.
  const modelApps = [fakeModelApp('di-definition').client, fakeModelApp('di-channels', { noKey: true }).client];
  const t = setup({ now: () => Date.parse('2026-12-09T12:00:00Z'), connectionStates, operatingModel: decision.client, channelsSettings: channels.client, modelApps });
  const by = { name: 'Adm Test', id: ADMIN_SUB };
  await t.store.saveModelConnection({
    organization: 'acme', base_url: 'https://llm.acme.example.com', auth: 'suite_token', protocol: 'anthropic', default_model: 'delivery-default', fast_model: 'delivery-fast',
    listing: { at: '2026-12-09T11:50:00Z', outcome: 'listed', protocol: 'anthropic', models: ['delivery-default', 'delivery-fast', 'delivery-large'], via: 'di-definition' },
    checks: [{ model: 'delivery-default', at: '2026-12-09T11:51:00Z', outcome: 'passed', latency_ms: 840, via: 'di-definition', by }, { model: 'delivery-fast', at: '2026-12-09T11:52:00Z', outcome: 'failed', reason: 'no_structured_output', via: 'di-definition', by }],
    updated_at: '2026-12-09T11:50:30Z', updated_by: by,
  }, null);
  const acme = t.people.get('acme')!;
  acme.find((p) => p.id === ADMIN_SUB)!.roles = ['di-admin:admin', 'di-decision:admin', 'di-channels:admin', 'di-release:editor'];
  acme.find((p) => p.id === 'p-ola')!.roles.push('di-decision:editor');
  admin = (await signIn(t.app, t.issuer)).session!;
  t.issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: 'p-ola', name: 'Ola Test', resource_access: {}, organization: { acme: { groups: [] } } });
  member = (await signIn(t.app, t.issuer)).session!;
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
  stop.push(() => t.app.close());
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  stop.push(() => browser.close());
});

after(async () => {
  for (const s of stop.reverse()) await s();
});

/** Opens a page with a session, collecting console errors and the requests that failed. */
async function open(path: string, session: string, viewport: (typeof VIEWPORTS)[keyof typeof VIEWPORTS]): Promise<{ page: Page; errors: string[]; status: number }> {
  const context = await browser.newContext({ viewport, extraHTTPHeaders: { cookie: session } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('requestfailed', (r) => errors.push(`${r.url()}: ${r.failure()?.errorText}`));
  const res = await page.goto(base + path, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  return { page, errors, status: res?.status() ?? 0 };
}

interface Violation { id: string; impact: string | null; help: string; nodes: { target: string[]; failureSummary?: string }[] }

/** axe-core runs through the DevTools protocol, so the page's CSP (no script at all) stays as it is. */
async function axe(page: Page): Promise<Violation[]> {
  await page.evaluate(AXE);
  return page.evaluate(async () => {
    const run = (globalThis as unknown as { axe: { run: (ctx: Document, opts: unknown) => Promise<{ violations: Violation[] }> } }).axe.run;
    const r = await run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }, resultTypes: ['violations'] });
    return r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => ({ target: n.target, failureSummary: n.failureSummary })) }));
  });
}

const PAGES: { name: string; path: string; who: 'admin' | 'member'; status?: number }[] = [
  { name: 'home', path: '/admin/o/acme', who: 'admin' },
  { name: 'people', path: '/admin/o/acme/people', who: 'admin' },
  { name: 'invitations', path: '/admin/o/acme/invitations', who: 'admin' },
  { name: 'sign-in', path: '/admin/o/acme/sign-in', who: 'admin' },
  { name: 'agents', path: '/admin/o/acme/agents', who: 'admin' },
  { name: 'apps', path: '/admin/o/acme/apps', who: 'admin' },
  { name: 'connections', path: '/admin/o/acme/connections', who: 'admin' },
  { name: 'operating-model', path: '/admin/o/acme/operating-model', who: 'admin' },
  { name: 'channels', path: '/admin/o/acme/channels', who: 'admin' },
  { name: 'model', path: '/admin/o/acme/model', who: 'admin' },
  { name: 'log', path: '/admin/o/acme/log', who: 'admin' },
  { name: 'confirm-remove', path: '/admin/o/acme/people/p-ola/remove', who: 'admin' },
  { name: 'member-home', path: '/admin/o/acme', who: 'member' },
  { name: 'member-refused', path: '/admin/o/acme/people', who: 'member', status: 403 },
];

for (const p of PAGES) {
  for (const [size, viewport] of Object.entries(VIEWPORTS)) {
    test(`${p.name} (${size}): WCAG 2.2 AA, no horizontal scrolling, no console error`, async () => {
      const { page, errors, status } = await open(p.path, p.who === 'admin' ? admin : member, viewport);
      try {
        assert.equal(status, p.status ?? 200);
        await page.screenshot({ path: new URL(`${p.name}-${size}.png`, SHOTS).pathname, fullPage: true });
        // A refusal's own status is logged by Chromium as a failed load; anything else is an error.
        assert.deepEqual(errors.filter((e) => !(p.status && e === `Failed to load resource: the server responded with a status of ${p.status} ()`) && !(p.status && e.includes(`status of ${p.status}`))), []);
        const width = await page.evaluate(() => {
          const client = document.documentElement.clientWidth;
          // The outermost elements past the right edge, to say what to fix.
          const past = [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > client + 1 && !(e.parentElement && e.parentElement.getBoundingClientRect().right > client + 1));
          return { scroll: document.documentElement.scrollWidth, client, past: past.slice(0, 5).map((e) => `${e.tagName.toLowerCase()}${e.className ? `.${String(e.className).split(' ').join('.')}` : ''}`) };
        });
        assert.ok(width.scroll <= width.client, `the page scrolls sideways: ${width.scroll}px in ${width.client}px (${width.past.join(', ')})`);
        const violations = await axe(page);
        assert.deepEqual(violations.map((v) => `${v.id} (${v.impact}): ${v.help} — ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')}`), []);
      } finally {
        await page.context().close();
      }
    });
  }
}

test('phone: the menu folds under the Menu button and opens with a click or the keyboard; on a wide screen it is always open', async () => {
  const phone = await open('/admin/o/acme/people', admin, VIEWPORTS.phone);
  try {
    const people = phone.page.locator('.dis-sidebar a.dis-snav', { hasText: 'People' });
    const button = phone.page.locator('label.dis-menu-button');
    assert.equal(await people.isVisible(), false, 'folded at first');
    assert.equal(await button.isVisible(), true);
    const height = (await phone.page.locator('.dis-sidebar').boundingBox())!.height;
    assert.ok(height < 80, `the folded sidebar is one row, not ${height}px`);
    await button.click();
    assert.equal(await people.isVisible(), true, 'open after a click');
    await phone.page.screenshot({ path: new URL('menu-open-phone.png', SHOTS).pathname, fullPage: true });
    assert.deepEqual((await axe(phone.page)).map((v) => v.id), []);
    await button.click();
    assert.equal(await people.isVisible(), false, 'folded again');
    assert.deepEqual(phone.errors, []);
  } finally {
    await phone.page.context().close();
  }
  const keys = await open('/admin/o/acme/people', admin, VIEWPORTS.phone);
  try {
    await keys.page.keyboard.press('Tab');
    assert.equal(await keys.page.evaluate(() => document.activeElement?.id), 'ac-menu', 'the first stop is the menu');
    await keys.page.keyboard.press('Space');
    assert.equal(await keys.page.locator('.dis-sidebar a.dis-snav', { hasText: 'People' }).isVisible(), true, 'open from the keyboard');
  } finally {
    await keys.page.context().close();
  }
  const desk = await open('/admin/o/acme/people', admin, VIEWPORTS.desktop);
  try {
    assert.equal(await desk.page.locator('label.dis-menu-button').isVisible(), false);
    assert.equal(await desk.page.locator('.dis-sidebar a.dis-snav', { hasText: 'People' }).isVisible(), true);
  } finally {
    await desk.page.context().close();
  }
});
