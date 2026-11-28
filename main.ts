// Big-curve sniper for the pump.fun Bot Sprint: buys only big, clean launches
// in their first 3 slots, pyramids into strength, exits fast on a trailing stop.
// Run by the grader as `node /bot/main.ts`; the SDK shim is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
