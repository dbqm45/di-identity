import assert from 'node:assert/strict';
import type { AdminStore } from '../src/admin/store.ts';

/**
 * Two organizations with the same kinds of data (step 1 of docs/plan-administrator-firmy.md): each reads only its own,
 * and changing or removing one's leaves the other's. Run on the memory store and on Postgres (test/db.test.ts).
 */
export async function organizationStoreScenario(store: AdminStore): Promise<void> {
  const orgs = ['iso-a', 'iso-b'] as const;
  const invitationOf = { 'iso-a': '00000000-0000-4000-8000-0000000000a1', 'iso-b': '00000000-0000-4000-8000-0000000000b1' };
  const at = '2026-12-24T10:00:00Z';
  const by = { name: 'Adm', id: 's-1' };
  for (const organization of orgs) {
    await store.record({ organization, actorSub: 's-1', actorName: 'Adm', kind: 'person_added', subject: `person of ${organization}` });
    await store.createInvitation(`iso-hash-${organization}`, {
      id: invitationOf[organization], organization, roles: ['di-release:viewer'], createdBySub: 's-1', createdByName: 'Adm', expiresAt: new Date(Date.now() + 60_000),
    });
    await store.setAppOff(organization, 'sprintdeck', true, 's-1');
    assert.equal(await store.saveModelConnection({
      organization, base_url: `https://${organization}.example.com`, auth: 'suite_token', protocol: 'anthropic', default_model: 'big', fast_model: null, updated_at: at, updated_by: by,
    }, null), true);
  }
  const read = async (organization: string) => ({
    log: (await store.latest(organization, 100)).map((e) => [e.organization, e.subject]),
    invitations: (await store.invitations(organization)).map((i) => [i.organization, i.id, i.revokedAt]),
    off: await store.appsOff(organization),
    model: await store.modelConnection(organization),
  });
  for (const organization of orgs) {
    const own = await read(organization);
    assert.deepEqual(own.log, [[organization, `person of ${organization}`]]);
    assert.deepEqual(own.invitations, [[organization, invitationOf[organization], null]]);
    assert.deepEqual([own.off, own.model?.organization, own.model?.base_url], [['sprintdeck'], organization, `https://${organization}.example.com`]);
  }

  const before = await read('iso-b');
  assert.equal(await store.revokeInvitation('iso-a', invitationOf['iso-b'], new Date()), false, 'not through another organization');
  assert.equal(await store.revokeInvitation('iso-a', invitationOf['iso-a'], new Date()), true);
  await store.setAppOff('iso-a', 'sprintdeck', false, 's-1');
  await store.setAppOff('iso-a', 'di-quality', true, 's-1');
  await store.setModelListing('iso-a', { at, outcome: 'listed', protocol: 'openai', models: ['big'], via: 'di-definition' });
  await store.setModelCheck('iso-a', { model: 'big', at, outcome: 'passed', via: 'di-definition', by });
  assert.equal(await store.saveModelConnection({ ...(await store.modelConnection('iso-a'))!, base_url: 'https://new.example.com', updated_at: '2026-12-24T10:01:00Z' }, at), true);
  assert.equal(await store.removeModelConnection('iso-a'), true);
  await store.record({ organization: 'iso-a', actorSub: 's-1', actorName: 'Adm', kind: 'model_connection_removed', subject: 'x' });
  assert.deepEqual(await read('iso-b'), before);
}
