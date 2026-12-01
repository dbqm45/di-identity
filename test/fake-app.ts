import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signatureProblem } from '../src/events/signature.ts';

/**
 * A suite application answering the console's connections summary (step 1b) on 127.0.0.1: it checks the signature
 * exactly as the contract says (HMAC over "<timestamp>.<path with query>", 5-minute window) and answers what the test
 * sets for the organization asked.
 */
export type FakeAnswer =
  | { kind: 'json'; body: unknown; status?: number; delay?: number }
  | { kind: 'raw'; body: string; status?: number }
  | { kind: 'slow'; ms: number }
  | { kind: 'redirect'; location: string }
  | { kind: 'large'; bytes: number };

export interface FakeApp {
  base: string;
  requests: { url: string; headers: IncomingMessage['headers'] }[];
  answer: (organization: string) => FakeAnswer;
  close: () => Promise<void>;
}

export async function fakeApp(secret: string, answer: (organization: string) => FakeAnswer): Promise<FakeApp> {
  const state: FakeApp = { base: '', requests: [], answer, close: async () => {} };
  const server: Server = createServer((req, res) => {
    state.requests.push({ url: req.url ?? '', headers: req.headers });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/api/suite/connections') return void res.writeHead(404).end();
    const problem = signatureProblem({
      secret,
      timestamp: req.headers['x-di-timestamp'] as string | undefined,
      signature: req.headers['x-di-signature'] as string | undefined,
      body: req.url ?? '',
    });
    if (problem) return void res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: problem }));
    const a = state.answer(url.searchParams.get('organization') ?? '');
    if (a.kind === 'slow') return void setTimeout(() => res.writeHead(200).end('{}'), a.ms).unref();
    if (a.kind === 'redirect') return void res.writeHead(302, { location: a.location }).end();
    if (a.kind === 'large') return void res.writeHead(200, { 'content-type': 'application/json' }).end(`{"x":"${'a'.repeat(a.bytes)}"}`);
    const body = a.kind === 'json' ? JSON.stringify(a.body) : a.body;
    const send = () => res.writeHead(a.status ?? 200, { 'content-type': 'application/json' }).end(body);
    if (a.kind === 'json' && a.delay) setTimeout(send, a.delay).unref();
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}

/** A valid summary for `app` and `organization`, with the given connections. */
export const summary = (app: string, organization: string, connections: unknown[]) => ({ app, organization, generated_at: '2026-12-01T10:00:00Z', connections });
