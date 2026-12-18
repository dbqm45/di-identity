import assert from 'node:assert/strict';
import type { ModelConnection } from '../src/admin/model-connection.ts';
import type { AdminStore } from '../src/admin/store.ts';

/** The model connection's store rules (AN14 step 2), run on the memory store and on Postgres (test/db.test.ts). */
export async function modelStoreScenario(store: AdminStore): Promise<void> {
  const by = { name: 'Adm', id: 's-1' };
  const first: ModelConnection = {
    organization: 'acme', base_url: 'https://llm.acme.example.com', auth: 'suite_token', protocol: null, default_model: null, fast_model: null,
    updated_at: '2026-12-18T10:00:00Z', updated_by: by,
  };
  assert.equal(await store.modelConnection('acme'), null);
  assert.equal(await store.setModelListing('acme', { at: '2026-12-18T10:00:00Z', outcome: 'failed', reason: 'unreachable', protocol: null, models: [] }), false, 'no connection yet');
  assert.equal(await store.saveModelConnection(first, '2026-12-18T09:00:00Z'), false, 'a base for a connection that does not exist');
  assert.equal(await store.saveModelConnection(first, null), true);
  assert.equal(await store.saveModelConnection({ ...first, updated_at: '2026-12-18T10:00:01Z' }, null), false, 'only one may create it');
  assert.deepEqual(await store.modelConnection('acme'), first);
  assert.equal(await store.modelConnection('globex'), null);

  // A listing keeps updated_at and sets the protocol it found.
  const listing = { at: '2026-12-18T10:01:00Z', outcome: 'listed' as const, protocol: 'anthropic' as const, models: ['big', 'small', 'tiny'], via: 'di-definition' };
  assert.equal(await store.setModelListing('acme', listing), true);
  let read = await store.modelConnection('acme');
  assert.deepEqual([read?.protocol, read?.listing, read?.updated_at], ['anthropic', listing, first.updated_at]);

  // A save only on the base it read; the checks kept are those of the chosen models, one each, the latest.
  const chosen: ModelConnection = { ...read!, default_model: 'big', fast_model: 'small', updated_at: '2026-12-18T10:02:00Z' };
  assert.equal(await store.saveModelConnection(chosen, '2026-12-18T09:59:00Z'), false, 'someone changed it meanwhile');
  assert.equal(await store.saveModelConnection(chosen, first.updated_at), true);
  const check = (model: string, outcome: 'passed' | 'failed', at: string) => ({ model, at, outcome, ...(outcome === 'failed' ? { reason: 'timeout' as const } : {}), via: 'di-definition', by });
  assert.equal(await store.setModelCheck('acme', check('big', 'failed', '2026-12-18T10:03:00Z')), true);
  assert.equal(await store.setModelCheck('acme', check('big', 'passed', '2026-12-18T10:04:00Z')), true);
  assert.equal(await store.setModelCheck('acme', check('tiny', 'passed', '2026-12-18T10:04:00Z')), true, 'a model not chosen is not kept');
  assert.equal(await store.setModelCheck('acme', check('small', 'passed', '2026-12-18T10:05:00Z')), true);
  read = await store.modelConnection('acme');
  assert.deepEqual(read?.checks?.map((c) => [c.model, c.outcome]), [['big', 'passed'], ['small', 'passed']]);
  assert.equal(read?.updated_at, '2026-12-18T10:02:00Z', 'a check keeps updated_at');

  // Choosing another fast model drops the check of the one no longer chosen.
  assert.equal(await store.saveModelConnection({ ...read!, fast_model: null, updated_at: '2026-12-18T10:06:00Z' }, '2026-12-18T10:02:00Z'), true);
  assert.deepEqual((await store.modelConnection('acme'))?.checks?.map((c) => c.model), ['big']);

  assert.equal(await store.removeModelConnection('globex'), false);
  assert.equal(await store.removeModelConnection('acme'), true);
  assert.equal(await store.modelConnection('acme'), null);
}
