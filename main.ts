// main.ts — entrypoint for the pump.fun bot sprint entry.
//
// One-shot sniper: buys a coin once it has proven itself (30+ trades, 5+ SOL
// real reserves, 1.2x its creation price), then exits on TP 2.0x / SL 0.7x /
// a trailing stop at 0.4x the peak since entry / 500 trades held. See
// strategy.ts for the full rules. Runs under `node main.ts` (Node 22 strips
// no install). All protocol I/O lives in vendor/makefun-bot.ts, the kit's own
// SDK shim, copied unchanged.

import { runBot } from './vendor/makefun-bot.ts';
import { SnipeStrategy } from './strategy.ts';

const strategy = new SnipeStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
  onDone(state, done) {
    // Diagnostics only: stdout carries replies, so anything printed here
    // must go to stderr. Final cash after the harness flattened positions.
    console.error(`done: reason=${done.reason} cash=${state.cash} lamports`);
  },
});
