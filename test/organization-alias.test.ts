import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Admin } from '../src/keycloak/admin.ts';
import { organizationByAlias } from '../src/keycloak/agents.ts';

/** A Keycloak that lists organizations in pages, as its admin API does with `first` and `max`. */
function keycloakWith(organizations: { id: string; name: string; alias: string }[]): { admin: Admin; paths: string[] } {
  const paths: string[] = [];
  const admin = {
    async call(method: string, path: string) {
      paths.push(`${method} ${path}`);
      const url = new URL(path, 'http://keycloak');
      assert.equal(url.searchParams.get('search'), null, 'no search: it matches names, not aliases');
      const first = Number(url.searchParams.get('first'));
      const max = Number(url.searchParams.get('max'));
      return organizations.slice(first, first + max);
    },
    async create() {
      throw new Error('not used');
    },
  } as unknown as Admin;
  return { admin, paths };
}

test('OA-01: an organization whose name does not contain its alias is found', async () => {
  const { admin } = keycloakWith([{ id: 'o-1', name: 'Delivery Intelligence', alias: 'di' }]);
  assert.equal((await organizationByAlias(admin, 'suite', 'di')).id, 'o-1');
});

test('OA-02: the alias is matched exactly, not as part of another alias or name', async () => {
  const { admin } = keycloakWith([
    { id: 'o-1', name: 'di', alias: 'di-labs' },
    { id: 'o-2', name: 'Acme', alias: 'acme' },
  ]);
  await assert.rejects(organizationByAlias(admin, 'suite', 'di'), /organization di does not exist/);
});

test('OA-03: organizations beyond the first page are found, and the reading stops at the last page', async () => {
  const many = Array.from({ length: 250 }, (_, i) => ({ id: `o-${i}`, name: `Org ${i}`, alias: `org-${i}` }));
  const { admin, paths } = keycloakWith(many);
  assert.equal((await organizationByAlias(admin, 'suite', 'org-249')).id, 'o-249');
  assert.equal(paths.length, 3);
  assert.match(paths[2]!, /first=200&max=100/);
  const missing = keycloakWith(many);
  await assert.rejects(organizationByAlias(missing.admin, 'suite', 'nope'), /does not exist/);
  assert.equal(missing.paths.length, 3);
});
