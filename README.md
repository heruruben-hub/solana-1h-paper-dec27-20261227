# Tidal Rotation — Ride the Trend, Sit Out the Ebb

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/heruruben-hub/solana-1h-paper-dec27-20261227/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/heruruben-hub/solana-1h-paper-dec27-20261227/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

A deterministic paper-trading bot for make.fun's `agent-fun/bars-replay/v1`
protocol: 1-hour Solana bars (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF), $10,000 paper capital, long-only, max 25% weight per symbol,
10 bps fee + 5 bps slippage, 72-bar final window. It must clear the
guardrails (at least 8 trades, max drawdown at most 25%) and beat the
buy-and-hold baseline to win.

## Strategy

Start close to the market but tilted to the deeper, calmer names, then
rotate toward whatever is actually trending, sit in cash when nothing
is, and cut losers mechanically:

1. **Opening tilt.** First tradable bar buys all seven symbols with a
   defensive tilt (SOL 20%, WETH 20%, JITOSOL 16%, RAY 10%, each
   memecoin 6%, ~16% cash). Seven opening fills put the 8-trade
   guardrail within easy reach. If warm-up history exists, the opening
   book follows the momentum ranking instead.
2. **Momentum rotation every 4 bars.** Symbols are ranked by a blended
   score of 3h/6h/12h returns, penalised by realised hourly volatility
   so a wild memecoin must trend harder than SOL to earn the same
   weight. Eligible symbols (positive score, above their short EMA)
   get target weights on a 23/21/18/12/8% ladder, scaled down when
   scores are weak or market breadth is negative.
3. **Cash is a position.** When nothing is eligible the bot holds
   mostly cash, keeping only an 8% probe in SOL/WETH if they are
   merely flat. That is how it can beat buy-and-hold in a falling
   72 hours instead of riding the whole drawdown.
4. **Fee and impact discipline.** Rebalancing only happens when a
   position is more than 4.5% of equity away from target, buy size is
   shrunk when the modelled pool impact exceeds ~60 bps, and a
   rotation whose sells free the cash for its buys is finished on the
   next bar (sell proceeds cannot fund same-reply buys).
5. **Mechanical exits.** A position down more than 7% from cost with
   negative 3h momentum is sold in full; a position up more than 8%
   that falls 4.5% from its peak close is trimmed by half (at most
   once per 8 bars per symbol).
6. **Portfolio brake.** Equity more than 10% below its peak halves
   every position; more than 16% below peak goes to cash — guarding
   the 25% max-drawdown limit.
7. **Guardrail probe and late window.** If filled trades are still
   short of the minimum at bar 44/56, a tiny $150 probe is placed.
   No new buys after bar 67; late exposure that cannot mature is not
   worth its fees.

The bot is fully deterministic: no clock, no randomness, no
environment reads — the same bars always produce the same orders.

## Run

Requires Node 22+ (erasable TypeScript, standard library only). The
bot speaks newline-delimited JSON on stdin/stdout: it reads `hello`,
then one `batch` per bar, and writes exactly one `reply` per batch.

```sh
node main.ts < input.ndjson > replies.ndjson
```

`vendor/makefun-bars.ts` is the make.fun kit SDK shim, copied
byte-identical from the competition kit; `main.ts` is the original
strategy built for this entry.

## Local test

Fed a synthetic `hello` plus 72 hourly batches (with a simple fill
simulator) in three scenarios — rally, crash, and flat/noisy — the
bot returned a valid JSON reply echoing every batch `seq`, exited
cleanly on `done`, and filled 27 / 18 / 53 trades respectively, all
above the 8-trade minimum.
