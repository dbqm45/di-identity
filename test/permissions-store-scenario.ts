import assert from 'node:assert/strict';
import { CONTRACT_VERSION, type AgentPermissions } from '../src/admin/agent-permissions.ts';
import type { AdminStore } from '../src/admin/store.ts';

/** The agent permissions matrix's store rules (AN16 step 2), run on the memory store and on Postgres (test/db.test.ts). */
export async function permissionsStoreScenario(store: AdminStore): Promise<void> {
  const first: AgentPermissions = {
    contract_version: CONTRACT_VERSION, organization: 'acme', updated_at: '2026-12-30T10:00:00Z', updated_by: { name: 'Adm', id: 's-1' },
    agents: [{ agent: '*', systems: { repo: 'propose', prod: 'none' } }, { agent: 'jan', owner: { name: 'Jan' }, systems: { github: 'execute' }, note: 'release' }],
  };
  assert.equal(await store.agentPermissions('acme'), null);
  assert.equal(await store.saveAgentPermissions(first, '2026-12-30T09:00:00Z'), false, 'a base for a matrix that does not exist');
  assert.equal(await store.saveAgentPermissions(first, null), true);
  assert.equal(await store.saveAgentPermissions({ ...first, updated_at: '2026-12-30T10:00:01Z' }, null), false, 'only one may create it');
  assert.deepEqual(await store.agentPermissions('acme'), first);
  assert.equal(await store.agentPermissions('globex'), null);

  const second: AgentPermissions = { ...first, updated_at: '2026-12-30T10:05:00Z', agents: [{ agent: '*', systems: {} }] };
  assert.equal(await store.saveAgentPermissions(second, '2026-12-30T09:59:00Z'), false, 'someone changed it meanwhile');
  assert.equal(await store.saveAgentPermissions(second, first.updated_at), true);
  assert.deepEqual(await store.agentPermissions('acme'), second);

  assert.equal(await store.removeAgentPermissions('acme', first.updated_at), false, 'a stale base removes nothing');
  assert.equal(await store.removeAgentPermissions('acme', second.updated_at), true);
  assert.equal(await store.agentPermissions('acme'), null);
  assert.equal(await store.removeAgentPermissions('acme', second.updated_at), false);
}
