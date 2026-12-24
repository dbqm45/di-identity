import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DirectoryError, NOT_ADDABLE, keycloakDirectory } from '../src/admin/directory.ts';
import { AdminError, type Admin } from '../src/keycloak/admin.ts';

// Step 3 of docs/plan-administrator-firmy.md (gap I2), without a Keycloak; on a real one in test/keycloak.test.ts.

/** Answers of Keycloak by a part of the path; everything that is not a read is noted. */
function keycloak(users: unknown[], organizations: { alias: string }[], fail?: string) {
  const writes: string[] = [];
  const admin = {
    async call(method: string, path: string) {
      if (fail && path.includes(fail)) throw new AdminError(500, 'boom');
      if (method !== 'GET') writes.push(`${method} ${path}`);
      if (path.includes('/users?email=')) return users;
      if (/\/organizations\/members\/[^/]+\/organizations/.test(path)) return organizations;
      return [];
    },
  } as unknown as Admin;
  return { writes, directory: keycloakDirectory(admin, 'suite', {}) };
}
const USER = { id: '44444444-4444-4444-8444-444444444444', username: 'x', email: 'x@globex.test' };

test('DA-01: no account, another organization, an agent and an ambiguous address give one refusal and change nothing', async () => {
  const cases: [string, unknown[], { alias: string }[]][] = [
    ['no account', [], []],
    ['another organization', [USER], [{ alias: 'globex' }]],
    ['an agent', [{ ...USER, attributes: { kind: ['agent'] } }], []],
    ['a service account', [{ ...USER, username: 'service-account-x' }], []],
    ['two accounts', [USER, { ...USER, id: 'other' }], []],
  ];
  for (const [name, users, organizations] of cases) {
    const { directory, writes } = keycloak(users, organizations);
    await assert.rejects(directory.add('acme', 'x@globex.test'), (e: Error) => e instanceof DirectoryError && e.message === NOT_ADDABLE, name);
    assert.deepEqual(writes, [], name);
  }
});

test('DA-02: an error of Keycloak is an error, not a statement about the person', async () => {
  for (const at of ['/users?email=', '/organizations/members/']) {
    const { directory, writes } = keycloak([USER], [], at);
    await assert.rejects(directory.add('acme', 'x@globex.test'), (e: Error) => !(e instanceof DirectoryError), at);
    assert.deepEqual(writes, []);
  }
});
