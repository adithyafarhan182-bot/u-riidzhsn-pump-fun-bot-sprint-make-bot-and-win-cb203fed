// strategy.ts — one-shot sniper for the pump.fun replay sprint, v2.
//
// Entry (the filter that matters): a coin earns ONE buy only after it has
// proven itself — at least 30 trades printed, at least 5 SOL of real reserves
// (so the 1%-of-reserve buy cap allows a meaningful size), and a price at
// least 1.2x its creation price (the early pop is real, not noise). Buying
// the very first trade was tested and fails: the 1% cap then allows only
// ~0.01 SOL, the fee drag eats the trade, and slow coins clog all five
// position slots. Waiting for proof costs the earliest pennies and buys
// size, flow and a live coin instead.
//
// Exit (grid-winning config for this bounty, simulator-only, NOT evidence):
//   TP 2.0x entry / SL 0.7x entry / trailing stop at 0.4x the peak since
//   entry / max-hold 500 trades. The grade-local run is the only evidence
//   that counts.
//
// One buy per coin per run, no scale-in, no averaging down. Size is
// min(0.4 SOL, 1% of real reserves, half of free cash), at least 0.01 SOL
// so a round trip counts toward the 20-mint guardrail.
//
// Determinism: every decision comes from the harness state only. No clock,
// no Math.random, no environment, no network. The only randomness source the
// protocol allows (hello.seed) is not used at all.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface SnipeConfig {
  /** Sell when the mark price reaches this multiple of the entry price. */
  takeProfitMult: number;
  /** Sell when the mark price falls to this multiple of the entry price. */
  stopLossMult: number;
  /** Sell when the mark price falls to this multiple of the peak since entry. */
  trailingPeakMult: number;
  /** Sell once this many trades have printed on the coin since the buy. */
  maxHoldTrades: number;
  /** Largest single buy, in lamports (before the 1% reserve cap). */
  buyMaxLamports: bigint;
  /** Smallest buy worth sending (the guardrail needs >= 0.01 SOL round trips). */
  buyMinLamports: bigint;
  /** A coin must have printed at least this many trades before it can be bought. */
  entryMinTrades: number;
  /** A coin must hold at least this much real SOL reserve before it can be bought. */
  entryMinRealLamports: bigint;
  /** A coin's price must be at least this multiple of its creation price. */
  entryMinMult: number;
  /** Slippage allowance on buys and sells, in basis points. */
  slippageBps: number;
}

export const CONFIG: SnipeConfig = {
  takeProfitMult: 2.0,
  stopLossMult: 0.7,
  trailingPeakMult: 0.4,
  maxHoldTrades: 500,
  buyMaxLamports: 400_000_000n, // 0.4 SOL
  buyMinLamports: 10_000_000n, // 0.01 SOL
  entryMinTrades: 30,
  entryMinRealLamports: 5_000_000_000n, // 5 SOL
  entryMinMult: 1.2,
  slippageBps: 1000, // 10%
};

interface CoinWatch {
  createPrice: number; // virtual SOL per virtual token at creation
  trades: number;
  bought: boolean; // a buy of this coin was already sent this run
}

interface OpenTrade {
  mint: string;
  entryPrice: number; // SOL per token actually paid (fill quote / fill tokens)
  entrySlot: number;
  peakPrice: number;
  heldTrades: number;
}

/** Price of a curve as SOL per token, from virtual reserves. */
export function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export class SnipeStrategy {
  readonly config: SnipeConfig;
  private readonly watch = new Map<string, CoinWatch>();
  private readonly open = new Map<string, OpenTrade>();

  constructor(config: SnipeConfig = CONFIG) {
    this.config = config;
  }

  /** Fold this batch's fills into the open-trade book. */
  private applyFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const tokens = BigInt(fill.token_amount);
        const quote = BigInt(fill.quote_lamports);
        if (tokens === 0n || quote === 0n) continue;
        const entryPrice = Number(quote) / Number(tokens);
        this.open.set(fill.mint, {
          mint: fill.mint,
          entryPrice,
          entrySlot: fill.slot,
          peakPrice: entryPrice,
          heldTrades: 0,
        });
      } else {
        this.open.delete(fill.mint);
      }
    }
  }

  /** Reconcile with the harness account: drop closes we missed, adopt orphans. */
  private reconcile(state: BotState): void {
    for (const mint of [...this.open.keys()]) {
      if (!state.positions.has(mint)) this.open.delete(mint);
    }
    for (const [mint, holding] of state.positions) {
      if (this.open.has(mint)) continue;
      const tokens = holding.token_amount;
      const cost = holding.cost_lamports;
      if (tokens === 0n || cost === 0n) continue;
      const entryPrice = Number(cost) / Number(tokens);
      this.open.set(mint, {
        mint,
        entryPrice,
        entrySlot: state.slot,
        peakPrice: entryPrice,
        heldTrades: 0,
      });
    }
  }

  private priceOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    return curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const cfg = this.config;
    const orders: OrderInput[] = [];
    this.applyFills(batch);
    this.reconcile(state);

    // Fold this batch's events into the watchlist, in chain order. Entry is
    // only evaluated for coins that traded in this batch: their trades,
    // reserves and price cannot change otherwise.
    const traded = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!this.watch.has(event.mint)) {
          this.watch.set(event.mint, {
            createPrice: curvePrice(
              BigInt(event.virtual_quote_reserves),
              BigInt(event.virtual_token_reserves),
            ),
            trades: 0,
            bought: false,
          });
        }
      } else if (event.event === 'TradeEvent') {
        const w = this.watch.get(event.mint);
        if (w !== undefined) {
          w.trades += 1;
          const trade = this.open.get(event.mint);
          if (trade !== undefined) trade.heldTrades += 1;
        }
        traded.add(event.mint);
      } else {
        // CompleteEvent: the curve migrated; the harness force-closes any
        // position. Drop the watch entry so nothing else is decided on it.
        this.watch.delete(event.mint);
        this.open.delete(event.mint);
      }
    }

    // Entries: one buy per coin, only once it has proven itself.
    for (const mint of traded) {
      const w = this.watch.get(mint);
      if (w === undefined || w.bought) continue;
      if (w.trades < cfg.entryMinTrades) continue;
      if (w.createPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < cfg.entryMinRealLamports) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price < w.createPrice * cfg.entryMinMult) continue;
      const size = this.buySize(state, mint);
      if (size === null) continue;
      w.bought = true;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: cfg.slippageBps,
      });
    }

    // Exits for every open position, from the latest mark price.
    for (const [mint, trade] of [...this.open.entries()]) {
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount === 0n) {
        this.open.delete(mint);
        continue;
      }
      const price = this.priceOf(state, mint);
      if (price <= 0) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      const tp = price >= trade.entryPrice * cfg.takeProfitMult;
      const sl = price <= trade.entryPrice * cfg.stopLossMult;
      const trail = price <= trade.peakPrice * cfg.trailingPeakMult;
      const stale = trade.heldTrades >= cfg.maxHoldTrades;
      if (tp || sl || trail || stale) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: cfg.slippageBps,
        });
        this.open.delete(mint);
      }
    }

    // Prune the watchlist: a coin with far more trades than the entry window
    // that never qualified will not qualify later (its pop already passed).
    if (this.watch.size > 4000) {
      for (const [mint, w] of this.watch) {
        if (!this.open.has(mint) && w.trades > 2000) this.watch.delete(mint);
        if (this.watch.size <= 2000) break;
      }
    }

    return orders;
  }

  /** Buy size for a mint: min(0.4 SOL, 1% of real reserves, half free cash). */
  private buySize(state: BotState, mint: string): bigint | null {
    const cfg = this.config;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return null;
    let size = cfg.buyMaxLamports;
    const cap = state.maxBuyLamports(mint);
    if (cap < size) size = cap;
    const free = state.freeCashLamports() / 2n;
    if (free < size) size = free;
    if (size < cfg.buyMinLamports) return null;
    return size;
  }
}
