import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import type {Socket} from 'node:net';
import {createStarship} from './starship.js';
import {approvalEffect} from './execution-policy.js';
import {listPendingPaperTrades, PaperProposalEngine, parsePrices, parseStrategy, resolveTradingMode} from './paper-proposals.js';

export const MAX_BODY = 262144;

function json(res: ServerResponse, code: number, data: unknown) {
  if (res.writableEnded || res.destroyed || res.socket?.destroyed) return;
  res.writeHead(code, {'content-type': 'application/json', 'access-control-allow-origin': '*'});
  res.end(JSON.stringify(data));
}

const BODY_TOO_LARGE = JSON.stringify({
  error: 'body_too_large',
  simulationOnly: true,
  liveExecutionEnabled: false,
  routedToExchange: false,
});

const oversizedSockets = new WeakSet<Socket>();
const armedSockets = new WeakSet<Socket>();
const flushPending = new WeakSet<Socket>();
const inflight = new WeakMap<Socket, number>();

function arm(req: IncomingMessage, res: ServerResponse): void {
  res.on('error', () => {});
  req.on('error', () => {});
  const socket = req.socket;
  if (socket && !armedSockets.has(socket)) {
    armedSockets.add(socket);
    socket.on('error', () => {});
  }
}

function track(socket: Socket): void {
  inflight.set(socket, (inflight.get(socket) ?? 0) + 1);
}

function maybeDestroy(socket: Socket | null): void {
  if (!socket || socket.destroyed || flushPending.has(socket)) return;
  if ((inflight.get(socket) ?? 0) > 0) return;
  if (oversizedSockets.has(socket)) socket.destroy();
}

function release(socket: Socket | null): void {
  if (!socket) return;
  const left = (inflight.get(socket) ?? 1) - 1;
  if (left > 0) {
    inflight.set(socket, left);
    return;
  }
  inflight.delete(socket);
  maybeDestroy(socket);
}

function closeOversized(req: IncomingMessage, res: ServerResponse): void {
  const socket = req.socket;
  if (socket) oversizedSockets.add(socket);
  if (socket && !res.writableEnded && !socket.destroyed && !flushPending.has(socket)) {
    flushPending.add(socket);
    res.writeHead(413, {
      'content-type': 'application/json',
      connection: 'close',
      'content-length': Buffer.byteLength(BODY_TOO_LARGE),
      'access-control-allow-origin': '*',
    });
    res.end(BODY_TOO_LARGE, () => {
      if (socket) flushPending.delete(socket);
      maybeDestroy(socket);
    });
    return;
  }
  maybeDestroy(socket);
}

function readJson(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown>> {
  const declared = req.headers['content-length'];
  if (Array.isArray(declared) || (declared !== undefined && !/^\d+$/.test(declared))) return Promise.reject(new Error('invalid_json'));
  if (declared !== undefined && Number(declared) > MAX_BODY) {
    closeOversized(req, res);
    return Promise.reject(new Error('body_too_large'));
  }
  // Do not use for-await here. Leaving that loop destroys the request before
  // the caller can write a 413, so a chunked oversize body becomes a reset.
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      req.pause();
      reject(error);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > MAX_BODY) {
        settled = true;
        closeOversized(req, res);
        reject(new Error('body_too_large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('invalid_json'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', error => fail(error instanceof Error ? error : new Error('bad_request')));
    req.on('aborted', () => fail(new Error('bad_request')));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function createOperatorApi(starship = createStarship()) {
  const engine = new PaperProposalEngine(starship.runtime);
  const server = createServer(async (req, res) => {
    arm(req, res);
    const socket = req.socket;
    if (socket && oversizedSockets.has(socket)) return;
    if (socket) track(socket);
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, {
          ok: true,
          system: 'CYBERGENETIC-STARSHIP',
          dna: 'CG-DNA-0.1',
          simulationOnly: true,
          liveExecutionEnabled: false,
        });
      }
      if (req.method === 'GET' && url.pathname === '/snapshot') return json(res, 200, starship.runtime.snapshot());
      if (req.method === 'GET' && url.pathname === '/approvals') {
        const pendingTrades = listPendingPaperTrades(starship.runtime);
        return json(res, 200, {
          simulationOnly: true,
          liveExecutionEnabled: false,
          pendingTrades,
          pendingApprovals: starship.runtime.snapshot().pendingApprovals,
          ...(pendingTrades.length === 0 ? {message: 'no trades to approve'} : {}),
        });
      }
      if (req.method === 'GET' && url.pathname === '/recorder') return json(res, 200, starship.recorder.export());
      if (req.method === 'POST' && url.pathname === '/paper/evaluate') {
        const body = await readJson(req, res);
        const mode = resolveTradingMode(body.mode);
        const result = engine.evaluate(parseStrategy(body.strategy), parsePrices(body.prices), mode);
        return json(res, result.queued ? 201 : 200, {
          simulationOnly: true,
          liveExecutionEnabled: false,
          routedToExchange: false,
          ...result,
          pendingTrades: listPendingPaperTrades(starship.runtime),
        });
      }
      if (req.method === 'POST' && url.pathname === '/event') {
        const body = await readJson(req, res);
        const payload = isRecord(body.payload) ? body.payload : {};
        const intent = body.intent ?? 'OBSERVE';
        const authority = body.authority ?? 2;
        if (
          intent !== 'OBSERVE' && intent !== 'LEARN' && intent !== 'COMMUNICATE'
          && intent !== 'CREATE' && intent !== 'CONTROL' && intent !== 'EXECUTE'
        ) {
          throw new Error('invalid_intent');
        }
        if (authority !== 1 && authority !== 2 && authority !== 3 && authority !== 4 && authority !== 5) {
          throw new Error('invalid_authority');
        }
        const capabilities = Array.isArray(body.capabilities)
          ? body.capabilities.filter((item): item is string => typeof item === 'string')
          : [];
        const event = starship.runtime.ingest(
          typeof body.source === 'string' ? body.source : 'API',
          typeof body.subject === 'string' ? body.subject : 'STARSHIP',
          intent,
          typeof body.action === 'string' ? body.action : 'EVENT',
          payload,
          authority,
          capabilities,
          typeof body.policyDomain === 'string' ? body.policyDomain : 'GENERAL',
        );
        return json(res, 201, {simulationOnly: true, liveExecutionEnabled: false, event});
      }
      if (req.method === 'POST' && url.pathname.startsWith('/approval/')) {
        const body = await readJson(req, res);
        const status = body.status;
        if (status !== 'APPROVED' && status !== 'DENIED' && status !== 'ESCALATED') throw new Error('invalid_status');
        const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        const approval = starship.runtime.decide(id, status, typeof body.operator === 'string' ? body.operator : 'OPERATOR');
        return json(res, 200, {approval, ...approvalEffect(), simulationOnly: true});
      }
      json(res, 404, {error: 'not_found'});
    } catch (error) {
      const message = error instanceof Error ? error.message : 'bad_request';
      if (message === 'body_too_large') {
        closeOversized(req, res);
        return;
      }
      const code = message === 'live_execution_disabled' ? 403 : 400;
      json(res, code, {error: message, simulationOnly: true, liveExecutionEnabled: false, routedToExchange: false});
    } finally {
      release(socket);
    }
  });
  return {server, starship, engine};
}

const entry = process.argv[1]?.replace(/\\/g, '/');
if (entry && (entry.endsWith('/src/server.ts') || entry.endsWith('/dist/server.js'))) {
  const port = Number(process.env.PORT ?? 8787);
  const {server} = createOperatorApi();
  server.listen(port, () => console.log(`CYBERGENETIC STARSHIP listening on ${port}`));
}
