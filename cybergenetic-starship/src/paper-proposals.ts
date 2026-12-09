import type {CyberEvent} from './types.js';
import type {StarshipRuntime} from './runtime.js';
import {
  assertLiveExecutionDisabled,
  isPaperExecution,
  type PaperExecutionPayload,
  type TradeSide,
  type TradingMode,
} from './execution-policy.js';

export interface StrategySpec {
  id: string;
  symbol: string;
  /** Fractional move required before a proposal is queued. 0.02 means 2%. */
  threshold: number;
  /** Paper currency units. Zero is ZERO_CAP and does not create an EXECUTE intent. */
  paperNotional: number;
}

export type HoldReason = 'insufficient_data' | 'threshold_not_crossed';

export type Signal =
  | {kind: 'HOLD'; reason: HoldReason}
  | {kind: 'CROSS'; side: TradeSide; strength: number; price: number};

export type PaperEvaluation =
  | {queued: false; reason: HoldReason | 'non_positive_paper_size'}
  | {queued: true; reason: 'queued_for_human_approval'; event: CyberEvent};

export interface PendingTrade {
  approvalId: string;
  eventId: string;
  status: 'PENDING';
  symbol: string;
  side: TradeSide;
  size: number;
  price: number;
  notional: number;
  strength: number;
  strategy: string;
  mode: TradingMode;
  venue: 'NONE';
  liveExecution: false;
  capitalMode: 'PAPER_NOTIONAL';
  reason: string;
  createdAt: string;
}

const STRATEGY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SYMBOL = /^[A-Z0-9._:-]{1,32}$/;

export function resolveTradingMode(mode: unknown): TradingMode {
  switch (mode) {
    case undefined:
    case 'PAPER':
      return 'PAPER';
    case 'SIMULATION':
      return 'SIMULATION';
    case 'LIVE':
      throw new Error('live_execution_disabled');
    default:
      throw new Error('invalid_mode');
  }
}

export function parseStrategy(value: unknown): StrategySpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_strategy');
  const spec = value as Record<string, unknown>;
  if (typeof spec.id !== 'string' || !STRATEGY_ID.test(spec.id)) throw new Error('invalid_strategy');
  if (typeof spec.symbol !== 'string' || !SYMBOL.test(spec.symbol)) throw new Error('invalid_strategy');
  if (typeof spec.threshold !== 'number' || !Number.isFinite(spec.threshold) || spec.threshold <= 0) {
    throw new Error('invalid_threshold');
  }
  if (typeof spec.paperNotional !== 'number' || !Number.isFinite(spec.paperNotional)) {
    throw new Error('invalid_notional');
  }
  return {id: spec.id, symbol: spec.symbol, threshold: spec.threshold, paperNotional: spec.paperNotional};
}

export function parsePrices(value: unknown): number[] {
  if (!Array.isArray(value) || value.length > 10_000) throw new Error('invalid_prices');
  const prices: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item <= 0) throw new Error('invalid_prices');
    prices.push(item);
  }
  return prices;
}

/**
 * Threshold cross on a price window. Strength is the fractional move from the
 * first print to the last print. A flat or sub-threshold window does not propose.
 */
export function readSignal(prices: number[], threshold: number): Signal {
  if (!Number.isFinite(threshold) || threshold <= 0) throw new Error('invalid_threshold');
  if (prices.some(price => !Number.isFinite(price) || price <= 0)) throw new Error('invalid_prices');
  if (prices.length < 2) return {kind: 'HOLD', reason: 'insufficient_data'};
  const first = prices[0];
  const last = prices[prices.length - 1];
  const change = (last - first) / first;
  if (change >= threshold) return {kind: 'CROSS', side: 'BUY', strength: change, price: last};
  if (change <= -threshold) return {kind: 'CROSS', side: 'SELL', strength: change, price: last};
  return {kind: 'HOLD', reason: 'threshold_not_crossed'};
}

export function paperSize(notional: number, price: number): number {
  if (!(notional > 0) || !(price > 0) || !Number.isFinite(notional) || !Number.isFinite(price)) return 0;
  return notional / price;
}

export class PaperProposalEngine {
  constructor(private readonly runtime: StarshipRuntime) {}

  evaluate(spec: StrategySpec, prices: number[], mode: TradingMode = 'PAPER'): PaperEvaluation {
    assertLiveExecutionDisabled();
    if (!STRATEGY_ID.test(spec.id) || !SYMBOL.test(spec.symbol)) throw new Error('invalid_strategy');
    const signal = readSignal(prices, spec.threshold);
    switch (signal.kind) {
      case 'HOLD':
        return {queued: false, reason: signal.reason};
      case 'CROSS':
        return this.queueCross(spec, signal, mode);
      default: {
        const exhaustive: never = signal;
        return exhaustive;
      }
    }
  }

  private queueCross(
    spec: StrategySpec,
    signal: {kind: 'CROSS'; side: TradeSide; strength: number; price: number},
    mode: TradingMode,
  ): PaperEvaluation {
    const size = paperSize(spec.paperNotional, signal.price);
    if (!(size > 0)) {
      this.runtime.ingest('PAPER-RISK', spec.symbol, 'OBSERVE', 'PAPER_SIZE_REJECTED', {
        symbol: spec.symbol,
        strategy: spec.id,
        side: signal.side,
        strength: signal.strength,
        price: signal.price,
        capitalMode: 'ZERO_CAP',
        venue: 'NONE',
        liveExecution: false,
        reason: 'non_positive_paper_size',
      }, 2, ['PAPER_PROPOSE'], 'PAPER_TRADING');
      return {queued: false, reason: 'non_positive_paper_size'};
    }
    const payload: PaperExecutionPayload = {
      mode,
      symbol: spec.symbol,
      side: signal.side,
      size,
      price: signal.price,
      notional: spec.paperNotional,
      strength: signal.strength,
      strategy: spec.id,
      venue: 'NONE',
      liveExecution: false,
      capitalMode: 'PAPER_NOTIONAL',
    };
    const reason = `Paper ${mode} ${signal.side} ${spec.symbol} size ${size} @ ${signal.price} (${spec.id}) requires human approval`;
    const event = this.runtime.ingest(
      `PAPER-${spec.id}`,
      spec.symbol,
      'EXECUTE',
      'PAPER_PROPOSE',
      payload,
      2,
      ['PAPER_PROPOSE'],
      'PAPER_TRADING',
      reason,
    );
    return {queued: true, reason: 'queued_for_human_approval', event};
  }
}

export function listPendingPaperTrades(runtime: StarshipRuntime): PendingTrade[] {
  const trades: PendingTrade[] = [];
  for (const approval of runtime.snapshot().pendingApprovals) {
    const event = runtime.events.find(item => item.id === approval.eventId);
    if (!event || event.intent !== 'EXECUTE' || event.action !== 'PAPER_PROPOSE') continue;
    if (!isPaperExecution(event.payload)) continue;
    const payload = event.payload;
    trades.push({
      approvalId: approval.id,
      eventId: event.id,
      status: 'PENDING',
      symbol: payload.symbol,
      side: payload.side,
      size: payload.size,
      price: payload.price,
      notional: payload.notional,
      strength: payload.strength,
      strategy: payload.strategy,
      mode: payload.mode,
      venue: 'NONE',
      liveExecution: false,
      capitalMode: 'PAPER_NOTIONAL',
      reason: approval.reason,
      createdAt: approval.createdAt,
    });
  }
  return trades;
}
