import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {request as httpRequest} from 'node:http';
import {connect as connectTcp, type AddressInfo} from 'node:net';
import {createStarship} from './starship.js';
import {StarshipRuntime} from './runtime.js';
import {isPaperExecution, LIVE_EXECUTION_ENABLED} from './execution-policy.js';
import {listPendingPaperTrades, PaperProposalEngine, readSignal, resolveTradingMode, type StrategySpec} from './paper-proposals.js';
import {createOperatorApi, MAX_BODY} from './server.js';

const btc: StrategySpec = {id: 'momentum-btc', symbol: 'BTC-USD', threshold: 0.02, paperNotional: 1000};
const eth: StrategySpec = {id: 'momentum-eth', symbol: 'ETH-USD', threshold: 0.05, paperNotional: 250};

function paperPayload(over: Record<string, unknown> = {}) {
  return {
    mode: 'PAPER' as const,
    symbol: 'BTC-USD',
    side: 'BUY' as const,
    size: 1,
    price: 100,
    notional: 100,
    strength: 0.03,
    strategy: 'manual',
    venue: 'NONE' as const,
    liveExecution: false as const,
    capitalMode: 'PAPER_NOTIONAL' as const,
    ...over,
  };
}

const starship = createStarship();
const engine = new PaperProposalEngine(starship.runtime);

assert.equal(LIVE_EXECUTION_ENABLED, false);
assert.throws(() => resolveTradingMode('LIVE'), /live_execution_disabled/);
assert.equal(resolveTradingMode('SIMULATION'), 'SIMULATION');
assert.equal(resolveTradingMode(undefined), 'PAPER');

const flat = engine.evaluate(btc, [100, 100.4, 101], 'PAPER');
assert.equal(flat.queued, false);
assert.equal(flat.reason, 'threshold_not_crossed');
assert.equal(listPendingPaperTrades(starship.runtime).length, 0);
assert.deepEqual(readSignal([100], 0.02), {kind: 'HOLD', reason: 'insufficient_data'});

const buy = engine.evaluate(btc, [100, 101, 103], 'SIMULATION');
assert.equal(buy.queued, true);
if (!buy.queued) throw new Error('expected buy queue');
assert.equal(buy.event.intent, 'EXECUTE');
assert.equal(buy.event.decision, 'ESCALATE');
assert.equal(buy.event.dna.authority, 2);
assert.equal(buy.event.dna.humanApprovalRequired, true);
assert.equal(starship.runtime.verify(buy.event), true);

const sell = engine.evaluate(eth, [100, 96, 90], 'PAPER');
assert.equal(sell.queued, true);
if (!sell.queued) throw new Error('expected sell queue');

const pending = listPendingPaperTrades(starship.runtime);
assert.equal(pending.length, 2);
assert.equal(pending[0].status, 'PENDING');
assert.equal(pending[1].status, 'PENDING');
assert.notEqual(pending[0].symbol, pending[1].symbol);
assert.notEqual(pending[0].side, pending[1].side);
assert.notEqual(pending[0].size, pending[1].size);
assert.notEqual(pending[0].mode, pending[1].mode);
assert.notEqual(pending[0].reason, pending[1].reason);
assert.equal(pending[0].side, 'BUY');
assert.equal(pending[0].symbol, 'BTC-USD');
assert.equal(pending[0].mode, 'SIMULATION');
assert.equal(pending[0].size, 1000 / 103);
assert.equal(pending[0].venue, 'NONE');
assert.equal(pending[0].liveExecution, false);
assert.equal(pending[1].side, 'SELL');
assert.equal(pending[1].symbol, 'ETH-USD');
assert.equal(pending[1].mode, 'PAPER');
assert.equal(pending[1].size, 250 / 90);
assert.equal(starship.runtime.snapshot().pendingApprovals.length, 2);
assert.equal(starship.recorder.verify(), true);

const boundary = engine.evaluate(
  {id: 'boundary', symbol: 'SOL-USD', threshold: 0.02, paperNotional: 20},
  [100, 102],
  'PAPER',
);
assert.equal(boundary.queued, true);

const beforeZero = listPendingPaperTrades(starship.runtime).length;
const zeroCap = engine.evaluate({...btc, id: 'zero-cap', paperNotional: 0}, [100, 110], 'PAPER');
assert.equal(zeroCap.queued, false);
assert.equal(zeroCap.reason, 'non_positive_paper_size');
assert.equal(listPendingPaperTrades(starship.runtime).length, beforeZero);
assert.equal(starship.runtime.events.some(event => event.action === 'PAPER_SIZE_REJECTED' && event.payload.capitalMode === 'ZERO_CAP'), true);
assert.equal(starship.runtime.events.some(event => event.intent === 'EXECUTE' && event.payload.capitalMode === 'ZERO_CAP'), false);

assert.throws(
  () => starship.runtime.ingest('DESK', 'BTC-USD', 'EXECUTE', 'ORDER', {mode: 'LIVE', liveExecution: true, venue: 'COINBASE'}, 5, ['TRADE'], 'TRADING'),
  /live_execution_disabled/,
);
assert.throws(
  () => starship.runtime.ingest('DESK', 'BTC-USD', 'EXECUTE', 'ORDER', paperPayload({liveExecution: true, venue: 'COINBASE'}), 2, ['TRADE'], 'TRADING'),
  /live_execution_disabled/,
);
assert.equal(starship.runtime.events.some(event => event.action === 'LIVE_EXECUTION_REFUSED'), true);
assert.equal(starship.runtime.events.some(event => event.intent === 'EXECUTE' && event.action === 'ORDER'), false);
assert.equal(starship.recorder.export().frames.some(frame => frame.payload.reason === 'live_execution_disabled'), true);
assert.equal(starship.recorder.verify(), true);

const inherited = Object.create({
  mode: 'PAPER',
  side: 'BUY',
  symbol: 'BTC-USD',
  strategy: 'evil',
  size: 1,
  price: 100,
  notional: 100,
  strength: 1,
  venue: 'NONE',
  liveExecution: false,
  capitalMode: 'PAPER_NOTIONAL',
}) as Record<string, unknown>;
assert.equal(isPaperExecution(inherited), false);
assert.equal(isPaperExecution(paperPayload({note: 'extra'})), false);
const inheritedRuntime = new StarshipRuntime();
assert.throws(
  () => inheritedRuntime.ingest('DESK', 'BTC-USD', 'EXECUTE', 'ORDER', inherited, 2, ['TRADE'], 'TRADING'),
  /invalid_payload/,
);
assert.equal(inheritedRuntime.events.some(event => event.intent === 'EXECUTE'), false);
const protoKey = JSON.parse('{"__proto__":{"mode":"PAPER","side":"BUY","symbol":"BTC-USD","strategy":"evil","size":1,"price":100,"notional":100,"strength":1,"venue":"NONE","liveExecution":false,"capitalMode":"PAPER_NOTIONAL"}}') as object;
const beforeProto = starship.runtime.events.length;
assert.throws(
  () => starship.runtime.ingest('DESK', 'BTC-USD', 'EXECUTE', 'ORDER', protoKey, 2, ['TRADE'], 'TRADING'),
  /invalid_payload/,
);
assert.equal(starship.runtime.events.length, beforeProto);
const nestedProto = JSON.parse('{"wrapper":{"__proto__":{"malicious":true}}}') as object;
assert.throws(
  () => new StarshipRuntime().ingest('DESK', 'BTC-USD', 'OBSERVE', 'NOTE', nestedProto, 2, ['AUDIT'], 'GENERAL'),
  /invalid_payload/,
);

const manual = new StarshipRuntime();
const queued = manual.ingest('PAPER-manual', 'BTC-USD', 'EXECUTE', 'PAPER_PROPOSE', paperPayload(), 2, ['PAPER_PROPOSE'], 'PAPER_TRADING');
assert.equal(queued.decision, 'ESCALATE');
assert.equal(queued.dna.humanApprovalRequired, true);
assert.equal(Object.isFrozen(queued.payload), true);
assert.equal(manual.verify(queued), true);
const approvalId = manual.snapshot().pendingApprovals[0].id;
assert.throws(() => { queued.payload.mode = 'LIVE'; }, TypeError);
assert.equal(queued.payload.mode, 'PAPER');
assert.equal(queued.payload.venue, 'NONE');
queued.payload = {mode: 'LIVE', liveExecution: true, venue: 'COINBASE'};
assert.throws(() => manual.decide(approvalId, 'APPROVED', 'OPERATOR'), /live_execution_disabled/);
assert.equal(manual.snapshot().pendingApprovals[0].status, 'PENDING');

const clean = manual.ingest('PAPER-manual', 'ETH-USD', 'EXECUTE', 'PAPER_PROPOSE', paperPayload({symbol: 'ETH-USD', side: 'SELL', size: 2, notional: 200}), 2, ['PAPER_PROPOSE'], 'PAPER_TRADING');
const cleanId = [...manual.approvals.values()].find(item => item.eventId === clean.id)?.id;
assert.ok(cleanId);
const decided = manual.decide(cleanId, 'APPROVED', 'OPERATOR');
assert.equal(decided.status, 'APPROVED');
assert.equal(clean.payload.venue, 'NONE');
assert.equal(clean.payload.liveExecution, false);
assert.equal(clean.payload.mode, 'PAPER');

const sources = ['execution-policy.ts', 'runtime.ts', 'paper-proposals.ts'].map(name => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')).join('\n');
assert.equal(/\bfetch\s*\(|placeOrder|signOrder|orders_create|child_process/.test(sources), false);

function rawExchange(port: number, payload: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connectTcp(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(() => {
      sock.destroy();
      finish();
    }, 2000);
    sock.on('data', chunk => chunks.push(chunk));
    sock.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ECONNRESET' || code === 'EPIPE') finish();
      else reject(error);
    });
    sock.on('end', finish);
    sock.on('close', finish);
    sock.write(payload);
  });
}

function call(port: number, method: string, path: string, body?: unknown): Promise<{status: number; json: Record<string, unknown>}> {
  const data = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      method,
      path,
      headers: data ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(data)} : {},
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) as Record<string, unknown> : {}});
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const api = createOperatorApi();
await new Promise<void>(resolve => api.server.listen(0, '127.0.0.1', () => resolve()));
try {
  const address = api.server.address();
  if (!address || typeof address === 'string') throw new Error('no_port');
  const port = (address as AddressInfo).port;

  const empty = await call(port, 'GET', '/approvals');
  assert.equal(empty.status, 200);
  assert.equal(empty.json.message, 'no trades to approve');
  assert.equal(empty.json.simulationOnly, true);
  assert.equal(empty.json.liveExecutionEnabled, false);
  assert.deepEqual(empty.json.pendingTrades, []);

  const live = await call(port, 'POST', '/paper/evaluate', {
    mode: 'LIVE',
    strategy: btc,
    prices: [100, 110],
  });
  assert.equal(live.status, 403);
  assert.equal(live.json.error, 'live_execution_disabled');

  const first = await call(port, 'POST', '/paper/evaluate', {
    mode: 'SIMULATION',
    strategy: btc,
    prices: [100, 101, 103],
  });
  assert.equal(first.status, 201);
  assert.equal(first.json.routedToExchange, false);
  const second = await call(port, 'POST', '/paper/evaluate', {
    mode: 'PAPER',
    strategy: eth,
    prices: [100, 96, 90],
  });
  assert.equal(second.status, 201);

  const listed = await call(port, 'GET', '/approvals');
  assert.equal(listed.status, 200);
  assert.equal(listed.json.message, undefined);
  const trades = listed.json.pendingTrades as Array<Record<string, unknown>>;
  assert.equal(trades.length, 2);
  assert.equal(trades[0].status, 'PENDING');
  assert.equal(trades[1].status, 'PENDING');
  assert.notEqual(trades[0].symbol, trades[1].symbol);
  assert.notEqual(trades[0].side, trades[1].side);
  assert.notEqual(trades[0].reason, trades[1].reason);
  assert.equal(trades[0].venue, 'NONE');
  assert.equal(trades[0].liveExecution, false);
  assert.equal(trades[1].liveExecution, false);

  const refused = await call(port, 'POST', '/event', {
    source: 'DESK',
    subject: 'BTC-USD',
    intent: 'EXECUTE',
    action: 'ORDER',
    authority: 2,
    payload: {mode: 'LIVE', liveExecution: true, venue: 'COINBASE', size: 1},
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.routedToExchange, false);

  const protoBody = JSON.parse('{"source":"DESK","subject":"BTC-USD","intent":"EXECUTE","action":"ORDER","authority":2,"capabilities":["TRADE"],"payload":{"__proto__":{"mode":"PAPER","side":"BUY","symbol":"BTC-USD","strategy":"evil","size":1,"price":100,"notional":100,"strength":1,"venue":"NONE","liveExecution":false,"capitalMode":"PAPER_NOTIONAL"}}}') as object;
  const poisoned = await call(port, 'POST', '/event', protoBody);
  assert.equal(poisoned.status, 400);
  assert.equal(poisoned.json.error, 'invalid_payload');
  assert.equal(poisoned.json.routedToExchange, false);

  const overflow = Buffer.from(
    `POST /event HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${MAX_BODY + 64}\r\nConnection: keep-alive\r\n\r\n` +
    `${'a'.repeat(MAX_BODY + 1)}GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n`,
  );
  const limited = await rawExchange(port, overflow);
  assert.equal(limited.includes('413'), true);
  assert.equal(limited.includes('body_too_large'), true);
  assert.equal(limited.includes('200 OK'), false);

  const chunkData = Buffer.alloc(MAX_BODY + 1, 0x61);
  const pipelinedEvaluate = JSON.stringify({mode: 'PAPER', strategy: btc, prices: [100, 101, 103]});
  const beforePipeline = listPendingPaperTrades(api.starship.runtime).length;
  const chunked = Buffer.concat([
    Buffer.from(`POST /event HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n${chunkData.length.toString(16)}\r\n`),
    chunkData,
    Buffer.from(`\r\n0\r\n\r\nPOST /paper/evaluate HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(pipelinedEvaluate)}\r\nConnection: close\r\n\r\n${pipelinedEvaluate}`),
  ]);
  const chunkedLimited = await rawExchange(port, chunked);
  assert.equal(chunkedLimited.includes('413'), true);
  assert.equal(chunkedLimited.includes('body_too_large'), true);
  assert.equal(chunkedLimited.includes('201 Created'), false);
  assert.equal(listPendingPaperTrades(api.starship.runtime).length, beforePipeline);

  const firstEvaluate = JSON.stringify({mode: 'PAPER', strategy: {id: 'pipeline-ok', symbol: 'SOL-USD', threshold: 0.02, paperNotional: 20}, prices: [100, 103]});
  const beforeKept = listPendingPaperTrades(api.starship.runtime).length;
  const crashes: unknown[] = [];
  const onCrash = (error: unknown) => { crashes.push(error); };
  process.on('uncaughtException', onCrash);
  let kept: string;
  try {
    kept = await rawExchange(port, Buffer.concat([
      Buffer.from(`POST /paper/evaluate HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(firstEvaluate)}\r\nConnection: keep-alive\r\n\r\n${firstEvaluate}`),
      Buffer.from(`POST /event HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${MAX_BODY + 32}\r\nConnection: close\r\n\r\n`),
      Buffer.alloc(MAX_BODY + 32, 0x62),
    ]));
  } finally {
    process.off('uncaughtException', onCrash);
  }
  assert.equal(crashes.length, 0);
  assert.equal(kept.includes('201'), true);
  assert.equal(kept.includes('413'), true);
  assert.equal(listPendingPaperTrades(api.starship.runtime).length, beforeKept + 1);

  const approved = await call(port, 'POST', `/approval/${encodeURIComponent(String(trades[0].approvalId))}`, {
    status: 'APPROVED',
    operator: 'OPERATOR',
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.routedToExchange, false);
  assert.equal(approved.json.liveExecutionEnabled, false);
  assert.equal((approved.json.approval as {status: string}).status, 'APPROVED');

  const after = await call(port, 'GET', '/approvals');
  const remaining = after.json.pendingTrades as Array<Record<string, unknown>>;
  assert.equal(remaining.length, beforeKept);
  assert.equal(remaining[0].status, 'PENDING');
  assert.notEqual(remaining[0].approvalId, trades[0].approvalId);
  assert.equal(api.starship.recorder.verify(), true);
} finally {
  await new Promise<void>((resolve, reject) => api.server.close(error => error ? reject(error) : resolve()));
}

console.log('PAPER APPROVAL QUEUE TEST PASS');
