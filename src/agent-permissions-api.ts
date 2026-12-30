import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireIdentity } from './app.ts';
import type { Verifier } from './auth/oidc.ts';
import type { AgentPermissions } from './admin/agent-permissions.ts';

/**
 * An organization's agent permissions matrix (AN16 step 2; contract 0.45.0, `contract/agent-permissions.schema.json`):
 * `GET /api/suite/agent-permissions?organization=<alias>`. Read by
 * - a person or an agent of that organization (the token names it): the agent factory's `tf update` with the token of
 *   `tf login` (client di-agent-factory-cli, whose tokens also carry this service's audience, decision 6);
 * - another suite application's service account with the role `agent-permissions-reader` of di-identity (DI Decision
 *   shows the agents that acted above their level, step 4).
 * 404 when the organization has no matrix: everything works as before AN16. It is changed only in the Admin Console,
 * by a person with the admin role of that organization.
 */
const ORGANIZATION = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const READER_ROLE = 'agent-permissions-reader';

export function agentPermissionsRoutes(app: FastifyInstance, input: { verifier: Verifier; read: (organization: string) => Promise<AgentPermissions | null> }): void {
  const mayRead = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const identity = request.identity;
    const organization = String((request.query as Record<string, unknown>).organization ?? '');
    if (!identity) return;
    if (identity.kind === 'service') {
      if (!identity.roles.includes(READER_ROLE)) await reply.code(403).send({ error: `needs the role ${READER_ROLE}` });
      return;
    }
    // A person or an agent reads only the organizations the token names; the same answer for another one and for an
    // alias that does not exist, so no alias is confirmed to an outsider.
    if (ORGANIZATION.test(organization) && !identity.organizations.includes(organization)) {
      await reply.code(403).send({ error: 'you are not a member of this organization' });
    }
  };
  app.get('/api/suite/agent-permissions', { preHandler: [requireIdentity(input.verifier), mayRead] }, async (request, reply) => {
    const organization = (request.query as Record<string, unknown>).organization;
    if (typeof organization !== 'string' || !ORGANIZATION.test(organization)) return reply.code(400).send({ error: 'organization must be an organization alias' });
    const matrix = await input.read(organization);
    if (!matrix) return reply.code(404).header('cache-control', 'no-store').send({ error: 'the organization has no agent permissions matrix' });
    return reply.header('cache-control', 'no-store').send(matrix);
  });
}
