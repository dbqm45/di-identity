import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appsOn, cannotTurnOff, cannotTurnOn, packagesIn, PACKAGES, REQUIREMENTS, roleOfOffApp } from '../src/admin/packages.ts';
import { loadSuite } from '../src/keycloak/configure.ts';

// The packages' rules (docs/plan-admin-console-packages.md; docs/pakiety-suity.md in dbqm45/pdi), pure.

const names = (id: string) => ({ 'di-channels': 'DI Channels', 'di-definition': 'DI Definition', 'di-decision': 'DI Decision', 'di-admin': 'DI Admin Console' })[id] ?? id;
const ALL = loadSuite().clients.map((c) => c.clientId).filter((c) => c !== 'di-identity');
const none = { people: 0, agents: 0 };

test('every application is on unless turned off; the console never is', () => {
  assert.deepEqual([...appsOn(ALL, [])], ALL);
  assert.deepEqual([...appsOn(ALL, ['sprintdeck', 'di-admin'])], ALL.filter((a) => a !== 'sprintdeck'));
});

test('the rules name only clients of suite.json, so none is silently out of reach', () => {
  for (const r of REQUIREMENTS) for (const id of [r.app, ...r.anyOf]) assert.ok(ALL.includes(id), id);
  assert.ok(PACKAGES.every((p) => p.apps.length >= 2));
});

test('DI Channels needs DI Definition or DI Decision on', () => {
  assert.equal(cannotTurnOn('di-channels', new Set(['di-decision']), names), null);
  assert.equal(cannotTurnOn('di-channels', new Set(['di-release']), names), 'DI Channels needs DI Definition or DI Decision to be on first. DI Channels is a window to DI Definition or DI Decision in Slack.');
  assert.equal(cannotTurnOn('sprintdeck', new Set(), names), null);
});

test('an application is not turned off while another needs it alone, while anyone holds its roles, or when it is the console', () => {
  const on = new Set(['di-channels', 'di-definition', 'di-decision']);
  assert.equal(cannotTurnOff('di-definition', on, none, names), null);
  assert.match(cannotTurnOff('di-definition', new Set(['di-channels', 'di-definition']), none, names) ?? '', /DI Channels would be left without DI Definition/);
  assert.equal(cannotTurnOff('di-definition', new Set(['di-definition']), none, names), null, 'DI Channels is off');
  assert.match(cannotTurnOff('sprintdeck', on, { people: 2, agents: 0 }, names) ?? '', /^2 people of this organization still hold a role in sprintdeck/);
  assert.match(cannotTurnOff('di-admin', on, none, names) ?? '', /cannot be turned off/);
});

test('roles of an application that is off; packages split into on, off and outside the console', () => {
  assert.equal(roleOfOffApp('di-release:viewer', new Set(['di-decision'])), true);
  assert.equal(roleOfOffApp('di-decision:viewer', new Set(['di-decision'])), false);
  const view = packagesIn(new Set(['di-release', 'di-decision']), new Set(ALL));
  assert.deepEqual(view.find((v) => v.pkg.name === 'Release'), { pkg: PACKAGES[0], on: ['di-release'], off: ['di-release-control'], outside: [] });
  assert.deepEqual(view.find((v) => v.pkg.name === 'Quality gate')?.outside, [], 'DI Quality is a client since di-quality-cli (qa login)');
});
