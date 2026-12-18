import type { FastifyInstance } from 'fastify';
import { requireIdentity, requireRole, requireService } from './app.ts';
import type { Verifier } from './auth/oidc.ts';
import type { ModelConnection } from './admin/model-connection.ts';

/**
 * An organization's connection to its model (AN14 step 2, decision DS5; contract 0.40.0,
 * `contract/model-connection.schema.json`): `GET /api/suite/model-connection?organization=<alias>` with a service token
 * holding the role `model-connection-reader` of di-identity. The address, how to authenticate, the detected protocol
 * and the chosen models, as an admin set them in the Admin Console; never a key (DS2). 404 when the organization has
 * set none: the application then takes its own environment variables.
 */
const ORGANIZATION = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function modelConnectionRoutes(app: FastifyInstance, input: { verifier: Verifier; read: (organization: string) => Promise<ModelConnection | null> }): void {
  const guard = [requireIdentity(input.verifier), requireService(), requireRole('model-connection-reader')];
  app.get('/api/suite/model-connection', { preHandler: guard }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const organization = typeof query.organization === 'string' ? query.organization : '';
    if (!ORGANIZATION.test(organization)) return reply.code(400).send({ error: 'organization must be an organization alias' });
    const connection = await input.read(organization);
    if (!connection) return reply.code(404).send({ error: 'the organization has no model connection' });
    return reply.header('cache-control', 'no-store').send(connection);
  });
}
