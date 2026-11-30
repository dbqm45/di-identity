import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const caddyfile = readFileSync('Caddyfile', 'utf8')
  .split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .join('\n');

/** Path matchers by name, e.g. { app: ['/health', '/api/*', …] }. */
const matchers: Record<string, string[]> = Object.fromEntries(
  [...caddyfile.matchAll(/^\s*@(\w+)\s+path\s+(.+)$/gm)].map((m) => [m[1] ?? '', (m[2] ?? '').trim().split(/\s+/)]),
);

/** Handle blocks in file order: matcher name (null = catch-all) and the first directive line inside. */
const handles = [...caddyfile.matchAll(/^\s*handle(?:\s+@(\w+))?\s*\{\s*\n\s*([^\n]+)/gm)].map((m) => ({
  matcher: m[1] ?? null,
  directive: (m[2] ?? '').trim(),
}));

/** What Caddy does with a request path: the directive of the first handle block whose matcher takes it. */
function route(path: string): string {
  const takes = (pattern: string): boolean => (pattern.endsWith('/*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern);
  const hit = handles.find((h) => h.matcher === null || (matchers[h.matcher] ?? []).some(takes));
  return hit?.directive ?? '';
}

test('the Caddyfile answers only through handle blocks, with one catch-all last', () => {
  // Caddy runs `handle` before `respond`: a respond outside a handle never answers next to the catch-all.
  assert.doesNotMatch(caddyfile, /^\t(respond|reverse_proxy)\b/m);
  assert.equal(handles.filter((h) => h.matcher === null).length, 1);
  assert.equal(handles.at(-1)?.matcher, null);
});

test('the Keycloak admin console and the master realm never reach Keycloak', () => {
  for (const path of ['/admin/master/console/', '/admin/realms/suite/users', '/admin/serverinfo']) {
    assert.equal(route(path), 'reverse_proxy app:3000', path); // the service knows none of them: 404
  }
  for (const path of ['/realms/master', '/realms/master/protocol/openid-connect/token']) assert.equal(route(path), 'respond 404', path);
});

test('the suite realm, the API and the Admin Console stay public', () => {
  assert.equal(route('/realms/suite/protocol/openid-connect/token'), 'reverse_proxy keycloak:8080');
  assert.equal(route('/realms/suite/.well-known/openid-configuration'), 'reverse_proxy keycloak:8080');
  for (const path of ['/health', '/api/people', '/admin', '/admin/login', '/admin/o/acme/people']) assert.equal(route(path), 'reverse_proxy app:3000', path);
});
