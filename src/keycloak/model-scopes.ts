import type { Admin } from './admin.ts';
import type { SuiteConfig } from './configure.ts';

/** The only audience a model client's token has without a scope (AN14); kept while gateways move (M2). */
export const MODEL_GATEWAY_AUDIENCE = 'di-model-gateway';

/**
 * A token for one organization's model gateway (step 8a of docs/plan-model-wielu-firm.md, M1, M5). Each organization
 * has a client scope `model-gateway-<alias>` with one mapper, the audience `di-model-gateway:<alias>`, optional for
 * every model client and for no other client. An application asks for the token of the organization whose gateway it
 * calls (`scope=model-gateway-<alias>`), so that gateway can refuse a token meant for another organization's. A scope
 * that does not exist is `invalid_scope`: no token, never one for another organization.
 */
export const modelScopeName = (alias: string): string => `model-gateway-${alias}`;
export const modelAudience = (alias: string): string => `${MODEL_GATEWAY_AUDIENCE}:${alias}`;

interface Named { id: string; name?: string; alias?: string }
const PAGE = 100;

/** The aliases of every organization of the realm. */
export async function organizationAliases(admin: Admin, realm: string): Promise<string[]> {
  const out: string[] = [];
  for (let first = 0; ; first += PAGE) {
    const page = await admin.call<Named[]>('GET', `/${realm}/organizations?briefRepresentation=true&first=${first}&max=${PAGE}`);
    out.push(...page.map((o) => o.alias ?? '').filter(Boolean));
    if (page.length < PAGE) return out;
  }
}

/** Makes the organization's scope as it should be and offers it to every model client of suite.json; idempotent. */
export async function ensureModelScope(admin: Admin, suite: SuiteConfig, alias: string): Promise<void> {
  const R = `/${suite.realm}`;
  const name = modelScopeName(alias);
  const body = {
    name,
    description: `A model client's token for the model gateway of ${alias} (audience ${modelAudience(alias)})`,
    protocol: 'openid-connect',
    attributes: { 'include.in.token.scope': 'false', 'display.on.consent.screen': 'false' },
  };
  const found = (await admin.call<Named[]>('GET', `${R}/client-scopes`)).find((s) => s.name === name);
  let id = found?.id;
  if (id) await admin.call('PUT', `${R}/client-scopes/${id}`, { ...body, id });
  else id = await admin.create(`${R}/client-scopes`, body);

  const audience = {
    name: 'audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
    config: { 'included.custom.audience': modelAudience(alias), 'access.token.claim': 'true', 'introspection.token.claim': 'true' },
  };
  const mappers = await admin.call<Named[]>('GET', `${R}/client-scopes/${id}/protocol-mappers/models`);
  for (const m of mappers) if (m.name !== 'audience') await admin.call('DELETE', `${R}/client-scopes/${id}/protocol-mappers/models/${m.id}`);
  const old = mappers.find((m) => m.name === 'audience');
  if (old) await admin.call('PUT', `${R}/client-scopes/${id}/protocol-mappers/models/${old.id}`, { ...audience, id: old.id });
  else await admin.call('POST', `${R}/client-scopes/${id}/protocol-mappers/models`, audience);

  for (const c of suite.modelClients ?? []) {
    const client = (await admin.call<Named[]>('GET', `${R}/clients?clientId=${encodeURIComponent(c.clientId)}`))[0];
    if (!client) continue; // configure makes it; org create before the first configure leaves it to that run
    const optional = await admin.call<Named[]>('GET', `${R}/clients/${client.id}/optional-client-scopes`);
    if (!optional.some((s) => s.name === name)) await admin.call('PUT', `${R}/clients/${client.id}/optional-client-scopes/${id}`);
  }
}
