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

export function isPaperExecution(payload: Record<string, unknown>): payload is PaperExecutionPayload & Record<string, unknown> {
  if (payload.mode !== 'SIMULATION' && payload.mode !== 'PAPER') return false;
  if (payload.side !== 'BUY' && payload.side !== 'SELL') return false;
  if (typeof payload.symbol !== 'string' || typeof payload.strategy !== 'string') return false;
  if (typeof payload.size !== 'number' || !Number.isFinite(payload.size) || payload.size <= 0) return false;
  if (typeof payload.price !== 'number' || !Number.isFinite(payload.price) || payload.price <= 0) return false;
  if (typeof payload.notional !== 'number' || !Number.isFinite(payload.notional) || payload.notional <= 0) return false;
  if (typeof payload.strength !== 'number' || !Number.isFinite(payload.strength)) return false;
  if (payload.venue !== 'NONE') return false;
  if (payload.liveExecution !== false) return false;
  if (payload.capitalMode !== 'PAPER_NOTIONAL') return false;
  return true;
}

/** Approving a queued item never hands it to a venue. */
export function approvalEffect(): {routedToExchange: false; liveExecutionEnabled: false} {
  assertLiveExecutionDisabled();
  return {routedToExchange: false, liveExecutionEnabled: false};
}
