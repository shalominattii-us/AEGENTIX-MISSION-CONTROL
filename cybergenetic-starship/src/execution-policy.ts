/**
 * Live venue execution is off. Paper proposals are accepted only while this
 * stays false. Flipping it does not enable a broker: the runtime has no
 * exchange client, so execution fails closed instead.
 */
export const LIVE_EXECUTION_ENABLED = false as const;

export type TradingMode = 'SIMULATION' | 'PAPER';
export type TradeSide = 'BUY' | 'SELL';

export interface PaperExecutionPayload {
  mode: TradingMode;
  symbol: string;
  side: TradeSide;
  size: number;
  price: number;
  notional: number;
  strength: number;
  strategy: string;
  venue: 'NONE';
  liveExecution: false;
  capitalMode: 'PAPER_NOTIONAL';
}

export function assertLiveExecutionDisabled(): void {
  if (LIVE_EXECUTION_ENABLED !== false) {
    throw new Error('live_execution_disabled');
  }
}

const PAPER_FIELDS = new Set([
  'capitalMode',
  'liveExecution',
  'mode',
  'notional',
  'price',
  'side',
  'size',
  'strategy',
  'strength',
  'symbol',
  'venue',
]);

function own(payload: object, key: string): unknown {
  return Object.hasOwn(payload, key) ? (payload as Record<string, unknown>)[key] : undefined;
}

export function isPaperExecution(payload: Record<string, unknown>): payload is PaperExecutionPayload & Record<string, unknown> {
  for (const key of Object.keys(payload)) {
    if (!PAPER_FIELDS.has(key)) return false;
  }
  const mode = own(payload, 'mode');
  const side = own(payload, 'side');
  const symbol = own(payload, 'symbol');
  const strategy = own(payload, 'strategy');
  const size = own(payload, 'size');
  const price = own(payload, 'price');
  const notional = own(payload, 'notional');
  const strength = own(payload, 'strength');
  if (mode !== 'SIMULATION' && mode !== 'PAPER') return false;
  if (side !== 'BUY' && side !== 'SELL') return false;
  if (typeof symbol !== 'string' || typeof strategy !== 'string') return false;
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return false;
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return false;
  if (typeof notional !== 'number' || !Number.isFinite(notional) || notional <= 0) return false;
  if (typeof strength !== 'number' || !Number.isFinite(strength)) return false;
  if (own(payload, 'venue') !== 'NONE') return false;
  if (own(payload, 'liveExecution') !== false) return false;
  if (own(payload, 'capitalMode') !== 'PAPER_NOTIONAL') return false;
  return true;
}

/** Approving a queued item never hands it to a venue. */
export function approvalEffect(): {routedToExchange: false; liveExecutionEnabled: false} {
  assertLiveExecutionDisabled();
  return {routedToExchange: false, liveExecutionEnabled: false};
}
