// Pump.fun 6H Paper Sprint (Dec 15) entrypoint. The grader runs
// `node /bot/main.ts`; the strategy lives in strategy.ts and the wire
// protocol (hello / batch / orders / slot timing) in the vendored
// makefun-bot shim, copied byte for byte from the competition kit's SDK.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
