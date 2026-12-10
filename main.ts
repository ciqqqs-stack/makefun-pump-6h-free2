// Entrypoint: run the honest-launch sniper on agent-fun/replay/v2.
//
// Reads harness messages (hello / batch / done) from stdin, answers each
// batch with the sniper's orders on stdout, and exits when the replay ends.
// Runs as-is on Node 22.18+ (TypeScript stripped by the runtime, no build
// step, no dependencies). Diagnostics go to stderr; stdout carries replies
// only. Fully deterministic: no clock, no randomness, no network.

import { runBot } from './vendor/makefun-bot.ts';
import { createSniper } from './strategy.ts';

const sniper = createSniper();

await runBot({
  onHello(state) {
    console.error(
      `hello: capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} open positions, seed ${state.hello.seed}`,
    );
  },
  onBatch(state, batch) {
    return sniper.onBatch(state, batch);
  },
  onDone(state, done) {
    console.error(
      `done: ${done.reason} after ${state.seq} batches, ` +
        `cash ${state.cash} lamports, open positions ${state.positions.size}`,
    );
  },
});
