import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { modelProblems, operatingModelClient, operatingModelLink, parseState, type Model } from '../src/admin/operating-model.ts';
import { signatureProblem } from '../src/events/signature.ts';

// AC3, console side (docs/plan-admin-console-ac3.md): the client of pdi's operating model API (contract 0.36.0).

const SECRET = 'operating-model-secret-0123456789abcdef';
const MODEL: Model = { updated_at: '2026-12-08T09:00:00Z', decider: { name: 'Ola', id: 'p-ola' }, deputy: { name: 'Marek', id: 'p-marek' }, types: { 'gate.b3': { deputy: null, business_days: 5 } } };
const state = (organization = 'acme', over: Record<string, unknown> = {}) => ({ organization, model: MODEL, editable: true, types: ['gate.b3'], history: [], ...over });

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
const servers: { close: () => void }[] = [];
after(() => servers.forEach((s) => s.close()));

/** pdi as it checks the console: HMAC over "<ts>.<METHOD>.<path with query>.<body>", 5-minute window. */
async function fakePdi(handle: Handler) {
  const seen: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body });
      const problem = signatureProblem({
        secret: SECRET, timestamp: req.headers['x-di-timestamp'] as string, signature: req.headers['x-di-signature'] as string, body: `${req.method}.${req.url}.${body}`,
      });
      if (problem) return void res.writeHead(401).end('{"error":"signature"}');
      handle(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push({ close: () => { server.closeAllConnections(); server.close(); } });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, seen };
}
const json = (res: ServerResponse, status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));

test('the checks in code follow the pinned contract 0.36.0, and its example passes', () => {
  const schema = JSON.parse(readFileSync('contract/operating-model.schema.json', 'utf8'));
  const d = schema.$defs;
  assert.deepEqual(Object.keys(d.model.properties).sort(), ['business_days', 'decider', 'deputy', 'deputy_after_deadline', 'deputy_protected', 'service_owner', 'types', 'updated_at']);
  assert.deepEqual(Object.keys(d.rule.properties).sort(), ['business_days', 'decider', 'deputy', 'deputy_protected', 'service_owner']);
  assert.deepEqual(Object.keys(d.person.properties).sort(), ['id', 'name']);
  assert.deepEqual(d.rule.properties.service_owner.enum, ['inform', 'may']);
  assert.deepEqual([d.rule.properties.business_days.minimum, d.rule.properties.business_days.maximum], [1, 20]);
  assert.deepEqual(Object.keys(d.state.properties).sort(), ['editable', 'history', 'model', 'organization', 'reason', 'types']);
  assert.deepEqual(Object.keys(d.update.properties).sort(), ['base', 'by', 'model', 'what']);
  assert.equal(d.model.properties.types.propertyNames.pattern, '^[a-z][a-z0-9_]*(\\.[a-z0-9_]+)*$');
  assert.deepEqual(modelProblems(JSON.parse(readFileSync('contract/examples/operating-model.json', 'utf8'))), []);
});

test('the console asks pdi only with an address and its own long enough secret', () => {
  assert.equal(operatingModelLink({}), null);
  assert.deepEqual(operatingModelLink({ APP_URL_DI_DECISION: 'https://pdi.example.com/', OPERATING_MODEL_SECRET_DI_DECISION: SECRET }), { base: 'https://pdi.example.com', secret: SECRET });
  assert.match(JSON.stringify(operatingModelLink({ APP_URL_DI_DECISION: 'https://pdi.example.com', OPERATING_MODEL_SECRET_DI_DECISION: 'short' })), /shorter than 32/);
  assert.match(JSON.stringify(operatingModelLink({ APP_URL_DI_DECISION: 'http://pdi.example.com', OPERATING_MODEL_SECRET_DI_DECISION: SECRET })), /not an https address/);
  assert.match(JSON.stringify(operatingModelLink({ APP_URL_DI_DECISION: 'https://pdi.example.com', OPERATING_MODEL_SECRET_DI_DECISION: SECRET, CONNECTIONS_SECRET_DI_DECISION: SECRET })), /must differ/);
  assert.doesNotMatch(JSON.stringify(operatingModelLink({ OPERATING_MODEL_SECRET_DI_DECISION: SECRET })), new RegExp(SECRET));
});

test('the model rules: the schema\'s fields and a deputy never the decider of the same rule', () => {
  assert.deepEqual(modelProblems(MODEL), []);
  assert.deepEqual(modelProblems({ ...MODEL, deputy: MODEL.decider }), ['the default deputy is its decider']);
  assert.deepEqual(modelProblems({ ...MODEL, types: { 'gate.b5': { decider: { name: 'M', id: 'p-marek' } } } }), ['the deputy of gate.b5 is its decider']);
  assert.deepEqual(modelProblems({ ...MODEL, types: { 'gate.b5': { decider: { name: 'M', id: 'p-marek' }, deputy: null } } }), []);
  assert.deepEqual(modelProblems({ deputy: null }), ['decider is required']);
  assert.deepEqual(modelProblems({ ...MODEL, decider: { name: 'Ola', id: 'p-ola', email: 'o@x' } }), ['model.decider']);
  assert.deepEqual(modelProblems({ ...MODEL, business_days: 21 }), ['model.business_days']);
  assert.deepEqual(modelProblems({ ...MODEL, types: { 'Gate B3': {} } }), ['a type name']);
  assert.deepEqual(modelProblems({ ...MODEL, owner: 'x' }), ['unexpected field in the model']);
});

test('pdi\'s answer must fit $defs.state and name the organization asked', () => {
  assert.ok('state' in parseState(state(), 'acme'));
  assert.ok('state' in parseState(state('acme', { model: null, reason: 'x' }), 'acme'));
  const bad: [unknown, string][] = [
    [state('globex'), 'the answer is for another organization'],
    [{ ...state(), yaml: 'decider: x' }, 'unexpected field'],
    [state('acme', { model: { ...MODEL, deputy: MODEL.decider } }), 'model'],
    [state('acme', { editable: 'yes' }), 'editable'],
    [state('acme', { types: ['Gate'] }), 'types'],
    [state('acme', { history: [{ at: 'yesterday', by: 'x', what: 'y' }] }), 'history'],
    [state('acme', { reason: 'x'.repeat(301) }), 'reason'],
  ];
  for (const [value, problem] of bad) assert.deepEqual(parseState(value, 'acme'), { problem }, problem);
});

test('GET and PUT are signed over method, path and body; pdi\'s refusals come back with its status and field problems', async () => {
  let next: (res: ServerResponse, body: string) => void = (res) => json(res, 200, state());
  const pdi = await fakePdi((_req, body, res) => next(res, body));
  const client = operatingModelClient({ base: pdi.base, secret: SECRET });
  assert.deepEqual(await client.read('acme'), { state: state() });
  assert.deepEqual(pdi.seen[0], { method: 'GET', url: '/api/suite/operating-model?organization=acme', body: '' });
  const update = { model: MODEL, base: '2026-12-08T09:00:00Z', by: { name: 'Adm', id: 'p-adm' }, what: 'default rule changed' };
  assert.ok('state' in (await client.write('acme', update)));
  assert.equal(pdi.seen[1]!.method, 'PUT');
  assert.deepEqual(JSON.parse(pdi.seen[1]!.body), update);
  next = (res) => json(res, 422, { error: 'invalid', problems: ['decider: unknown', '<script>', 42] });
  assert.deepEqual(await client.write('acme', update), { refused: 422, problems: ['decider: unknown'] });
  next = (res) => json(res, 409, { error: 'changed' });
  assert.deepEqual(await client.write('acme', update), { refused: 409, problems: [] });
  // Another secret: pdi refuses the signature.
  const other = operatingModelClient({ base: pdi.base, secret: `${SECRET}x` });
  assert.deepEqual(await other.read('acme'), { unavailable: 'signature refused' });
});

test('a redirect, a slow or too large answer, an answer outside the schema, or no route: a short reason, never the body', async () => {
  let next: (res: ServerResponse) => void = () => {};
  const pdi = await fakePdi((_req, _body, res) => next(res));
  const client = operatingModelClient({ base: pdi.base, secret: SECRET, timeoutMs: 200 });
  const cases: [(res: ServerResponse) => void, string][] = [
    [(res) => res.writeHead(302, { location: 'https://evil.example' }).end(), 'redirect refused'],
    [(res) => void setTimeout(() => json(res, 200, state()), 400).unref(), 'no answer in time'],
    [(res) => json(res, 200, { ...state(), history: [{ at: '2026-12-08T09:00:00Z', by: 'x', what: 'a'.repeat(300 * 1024) }] }), 'the answer is too large'],
    [(res) => json(res, 200, { ...state(), secret: 'leak' }), 'invalid answer (unexpected field)'],
    [(res) => res.writeHead(200).end('not json'), 'invalid answer (not JSON)'],
    [(res) => res.writeHead(404).end(), 'DI Decision does not offer its operating model to the console'],
  ];
  for (const [answer, reason] of cases) {
    next = answer;
    assert.deepEqual(await client.read('acme'), { unavailable: reason }, reason);
  }
  assert.deepEqual(await client.read('Acme.Corp'), { unavailable: 'the organization alias does not fit the contract' });
  const down = operatingModelClient({ base: 'http://127.0.0.1:9', secret: SECRET });
  assert.deepEqual(await down.read('acme'), { unavailable: 'DI Decision could not be reached' });
});
