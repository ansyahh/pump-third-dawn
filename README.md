# Third Dawn — ride the confirmed burst

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper Sprint
(Dec 15), built for [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ansyahh/pump-third-dawn/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ansyahh/pump-third-dawn/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

## Strategy

Most new bonding curves die quietly, and the first vertical candle is usually
one wallet painting the tape. Third Dawn only trades *confirmed* bursts:
coins with at least 18 distinct buyers, 50+ trades, 10+ SOL of real reserve,
and 5+ SOL of net buy flow in the last ~5 minutes with buys dominating volume,
whose price has lifted 10–90% off its recent low without already going
vertical. Tickets are 0.1 SOL (capped by the 1%-of-reserve rule). Exits bank
+22%, trail after +10%, cut at −13%, and leave stalled or 20-minute-old
positions. At most two round trips per coin, favouring breadth across coins.

Paper money only; no real funds are traded. The bot is deterministic: it
reads no clock and no randomness, so repeated executions match byte for byte.

## Run

`node main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout via
the vendored make.fun SDK shim in `vendor/makefun-bot.ts`.
