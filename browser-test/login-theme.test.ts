import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { keycloakAdmin } from '../src/keycloak/admin.ts';
import { organizationByAlias } from '../src/keycloak/agents.ts';
import { configure, loadSuite } from '../src/keycloak/configure.ts';

/**
 * The suite's sign-in theme on a real Keycloak (redesign step 8, docs/plan-motyw-logowania.md): CI runs the image of
 * keycloak/Dockerfile and sets KEYCLOAK_URL; without it the test is skipped. A realm of its own for each run gets the
 * suite's definition, a fake Google and one organization with its own provider, so the e-mail-first page shows. Every
 * page a person can meet is opened at a desktop and a phone width and must use the theme, pass axe-core's WCAG 2.2 A
 * and AA rules, scroll only vertically and log no console error. Screenshots land in browser-test/screenshots/.
 */

const url = process.env.KEYCLOAK_URL;
const skip = !url && 'KEYCLOAK_URL is not set (a Keycloak built from keycloak/Dockerfile)';
const SHOTS = new URL('./screenshots/', import.meta.url);
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const VIEWPORTS = { desktop: { width: 1360, height: 900 }, phone: { width: 390, height: 844 } } as const;
const suite = { ...loadSuite(), realm: `suite-theme-${Date.now().toString(36)}` };
const realmUrl = `${url}/realms/${suite.realm}`;
const admin = keycloakAdmin({ url: url ?? 'http://localhost', username: process.env.KEYCLOAK_ADMIN_USERNAME ?? 'admin', password: process.env.KEYCLOAK_ADMIN_PASSWORD ?? 'admin' });
const R = `/${suite.realm}`;
// The public client of DI Decision's MCP server: its redirect address is fixed in suite.json, so no setup is needed.
const signIn = () => {
  const auth = new URL(`${realmUrl}/protocol/openid-connect/auth`);
  auth.search = new URLSearchParams({
    client_id: 'di-decision-mcp', response_type: 'code', scope: 'openid', redirect_uri: 'http://127.0.0.1:33418/callback',
    code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  }).toString();
  return auth.toString();
};

let browser: Browser;

before(async () => {
  if (skip) return;
  mkdirSync(SHOTS, { recursive: true });
  await configure(admin, suite, { GOOGLE_CLIENT_ID: 'dummy-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'dummy-secret' });
  // Keycloak shows the e-mail page only when some organization has a provider of its own (else it goes to Google).
  await admin.call('POST', `${R}/organizations`, { name: 'Acme', alias: 'acme', enabled: true, domains: [{ name: 'acme.example' }] });
  const org = await organizationByAlias(admin, suite.realm, 'acme');
  await admin.call('POST', `${R}/identity-provider/instances`, {
    alias: 'org-acme', providerId: 'oidc', enabled: true, hideOnLogin: true,
    config: { authorizationUrl: 'https://login.acme.example/auth', tokenUrl: 'https://login.acme.example/token', clientId: 'suite', clientSecret: 'test-only', clientAuthMethod: 'client_secret_post', 'kc.org.domain': 'acme.example', 'kc.org.broker.redirect.mode.email-matches': 'true' },
  });
  await admin.call('POST', `${R}/organizations/${org.id}/identity-providers`, 'org-acme');
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});

after(async () => {
  if (skip) return;
  await browser?.close();
  await admin.call('DELETE', R);
});

interface Violation { id: string; impact: string | null; help: string; nodes: { target: string[] }[] }

async function axe(page: Page): Promise<Violation[]> {
  await page.evaluate(AXE);
  return page.evaluate(async () => {
    const run = (globalThis as unknown as { axe: { run: (ctx: Document, opts: unknown) => Promise<{ violations: Violation[] }> } }).axe.run;
    const r = await run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }, resultTypes: ['violations'] });
    return r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => ({ target: n.target })) }));
  });
}

/** What every page of the theme must hold: the suite's layout, the font, no sideways scrolling, axe, no error. */
async function check(page: Page, errors: string[], name: string, allow?: RegExp): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: new URL(`${name}.png`, SHOTS).pathname, fullPage: true });
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.equal(await page.locator('main.auth > .auth-card').count(), 1, "the suite's layout (template.ftl), not Keycloak's own");
  assert.equal(await page.evaluate(() => document.fonts.check('16px Inter')), true, 'Inter from the theme');
  const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  assert.ok(width.scroll <= width.client, `the page scrolls sideways: ${width.scroll}px in ${width.client}px`);
  assert.deepEqual((await axe(page)).map((v) => `${v.id} (${v.impact}): ${v.help} — ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')}`), []);
  // Chromium logs a page's own error status (Keycloak's error page answers 400) as a failed load.
  const unexpected = errors.filter((e) => !allow?.test(e));
  errors.length = 0;
  assert.deepEqual(unexpected, []);
}

/** A fresh page that records console errors, script errors and failed requests. */
async function open(viewport: (typeof VIEWPORTS)[keyof typeof VIEWPORTS]): Promise<{ page: Page; errors: string[] }> {
  const page = await (await browser.newContext({ viewport })).newPage();
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${m.text()} ${m.location().url}`); });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('requestfailed', (r) => errors.push(`${r.url()}: ${r.failure()?.errorText}`));
  return { page, errors };
}

for (const [size, viewport] of Object.entries(VIEWPORTS)) {
  test(`sign-in pages in the suite's look (${size})`, { skip }, async (t) => {
    const { page, errors } = await open(viewport);
    try {
      await t.test('the e-mail page: the canvas layout, the app asking, Google under "or", the row of apps', async () => {
        await page.goto(signIn());
        assert.equal(await page.title(), 'Sign in to Delivery Intelligence');
        assert.equal(await page.getByRole('heading', { level: 1 }).textContent().then((s) => s?.trim()), 'Sign in to Delivery Intelligence');
        assert.match((await page.locator('.auth-lead').textContent()) ?? '', /Continue to\s+DI Decision MCP/);
        assert.equal(await page.getByLabel('Work email').count(), 1);
        assert.equal(await page.locator('input[type="password"]').count(), 0, 'no password (DI1)');
        assert.equal(await page.getByRole('button', { name: 'Continue' }).count(), 1);
        assert.deepEqual(await page.locator('#kc-social-providers a').allTextContents(), ['Google'], "the realm's providers only; the organization's stays hidden");
        assert.equal(await page.locator('.auth-app--current img').getAttribute('src').then((s) => s?.endsWith('/design/marks/di-decision.svg')), true, 'the app asking is marked');
        await check(page, errors, `sign-in-${size}`);
      });

      await t.test('a missing e-mail: the field says so', async () => {
        await page.getByRole('button', { name: 'Continue' }).click();
        await page.waitForLoadState();
        assert.ok((await page.locator('.auth-field-error, .auth-msg--problem').count()) > 0, 'an error next to the field or above the form');
        await check(page, errors, `sign-in-missing-email-${size}`);
      });

      await t.test("Keycloak's error page", async () => {
        await page.goto(signIn().replace('33418', '1'));
        assert.equal(await page.getByRole('heading', { level: 1 }).textContent().then((s) => s?.trim()), 'We could not sign you in');
        assert.match((await page.locator('.auth-foot').textContent()) ?? '', /Ask your organization admin/);
        await check(page, errors, `error-${size}`, /^Failed to load resource: the server responded with a status of 400 .*\/protocol\/openid-connect\/auth\?/);
      });

      await t.test('signing out: the question, then the answer', async () => {
        await page.goto(`${realmUrl}/protocol/openid-connect/logout`);
        assert.equal(await page.getByRole('button', { name: 'Sign out' }).count(), 1);
        await check(page, errors, `sign-out-${size}`);
        await page.getByRole('button', { name: 'Sign out' }).click();
        await page.waitForLoadState();
        await check(page, errors, `signed-out-${size}`);
      });

      await t.test('the device code page of `qa login` and `tf login`', async () => {
        const device = await fetch(`${realmUrl}/protocol/openid-connect/auth/device`, { method: 'POST', body: new URLSearchParams({ client_id: 'di-quality-cli', code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }) });
        const { verification_uri: verify } = (await device.json()) as { verification_uri: string };
        await page.goto(verify);
        assert.equal(await page.getByLabel('Code shown on your device').count(), 1);
        await check(page, errors, `device-code-${size}`);
      });
    } finally {
      await page.context().close();
    }
  });
}
