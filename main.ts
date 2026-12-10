// Replay runner for the two-tier honest-launch sniper (agent-fun/replay/v2).
//
// The harness drives everything: it feeds hello / batch / done lines on
// stdin and expects exactly one reply per batch on stdout. This file only
// wires the strategy in strategy.ts to that wire protocol, which lives in
// the vendored shim under vendor/. Nothing here reads the clock, the
// network or the environment, so a replay is bit-for-bit repeatable.
// Node 22.18+ runs this file directly — the runtime strips the types, so
// there is no build step and no third-party code. Anything written to
// stderr is a human note; stdout is reserved for replies.

import { runBot } from './vendor/makefun-bot.ts';
import { createSniper } from './strategy.ts';

const engine = createSniper();

await runBot({
  onHello(snapshot) {
    const hello = snapshot.hello;
    console.error(
      `[start] bankroll ${hello.capital.lamports} lamports | ` +
        `room for ${hello.caps.max_open_positions} positions | seed ${hello.seed}`,
    );
  },
  onBatch(snapshot, batch) {
    return engine.onBatch(snapshot, batch);
  },
  onDone(snapshot, done) {
    console.error(
      `[finish] ${done.reason} | ${snapshot.seq} batches answered | ` +
        `${snapshot.cash} lamports left | ${snapshot.positions.size} positions still open`,
    );
  },
});
