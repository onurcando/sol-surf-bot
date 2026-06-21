# sol-surf-bot

Solana new-token detection and early-entry trading bot. Listens for new launches on
pump.fun (PumpSwap graduates) and Raydium, runs them through a multi-stage safety
filter pipeline, then buys via Jupiter and exits at TP/SL/timeout.

## How It Works

```
New pool event (WebSocket)
        │
        ▼
  Token mint extraction
  (getParsedTransaction + balance heuristic)
        │
        ▼
  Safety filter pipeline
  ├─ Mint authority revoked?
  ├─ Freeze authority revoked?
  ├─ Liquidity ≥ MIN_LIQUIDITY_SOL?
  ├─ Liquidity still there N seconds later? (rug check)
  ├─ Holder count ≥ MIN_HOLDERS?
  ├─ Top-10 holders ≤ MAX_TOP10_HOLDER_PCT?
  ├─ Round-trip quote retained ≥ MIN_ROUNDTRIP_RETAINED_PCT? (honeypot check)
  └─ Price impact ≤ MAX_PRICE_IMPACT_PCT?
        │
        ▼
  Jupiter v6 buy (quote → swap)
        │
        ▼
  Position monitor loop
  ├─ Take profit at +TP%
  ├─ Stop loss at -SL%
  └─ Time exit after MAX_HOLD_SECONDS
```

## Architecture

```
src/
  core/
    config.ts     env-driven config, all parameters tunable from .env
    wallet.ts     keypair loader (burner wallet from env only)
    risk.ts       position limit + daily loss circuit breaker
    types.ts      shared interfaces (TokenCandidate, Position, etc.)
  sources/
    index.ts      pump.fun Create + Raydium initialize2 log listeners via WebSocket
  filters/
    safety.ts     mint/freeze authority, holder distribution, liquidity, honeypot checks
  trade/
    jupiter.ts    Jupiter v6 quote/swap with DRY_RUN simulation
  index.ts        main event loop + position lifecycle (TP/SL/time exit)
```

## Tech Stack

- **Language:** TypeScript (Node.js)
- **Chain:** Solana mainnet
- **Signal source:** logsSubscribe WebSocket (pump.fun, Raydium, PumpSwap)
- **Execution:** Jupiter v6 aggregator
- **Risk management:** in-process RiskManager (position limits, daily loss breaker)

## Safety Features

- `DRY_RUN=true` by default — zero on-chain transactions in simulation mode
- Burner wallet design — never use your main wallet
- Daily loss circuit breaker: bot halts new entries after daily loss limit is reached
- Liquidity re-check delay: waits N seconds and re-validates liquidity before buying (rug mitigation)
- Honeypot detection: round-trip buy/sell quote must retain ≥ X% of value

## Setup

```bash
npm install
node generate-burner.mjs   # generates a fresh burner wallet
cp .env.example .env       # fill in RPC URLs (WebSocket required) + burner key
npm run typecheck
npm run dev                # starts in DRY_RUN mode
```

> **WebSocket RPC required.** Public RPC endpoints do not support `logsSubscribe`.
> Use [Helius](https://helius.dev), QuickNode, or Triton for a free WebSocket URL.

## Key Parameters (.env)

| Variable | Default | Description |
|---|---|---|
| `DRY_RUN` | `true` | Simulate only — no on-chain transactions |
| `MAX_SOL_PER_TRADE` | `0.02` | Max SOL spent per buy |
| `MAX_OPEN_POSITIONS` | `3` | Concurrent position limit |
| `DAILY_LOSS_LIMIT_SOL` | `0.1` | Bot halts for the day at this loss |
| `TAKE_PROFIT_PCT` | `40` | Exit at +40% |
| `STOP_LOSS_PCT` | `20` | Exit at -20% |
| `MAX_HOLD_SECONDS` | `180` | Force exit after 3 minutes |
| `MIN_LIQUIDITY_SOL` | `5` | Minimum pool liquidity |
| `LIQUIDITY_RECHECK_DELAY_S` | `20` | Seconds to wait before re-validating liquidity |
| `MIN_HOLDERS` | `15` | Minimum unique holders |
| `MAX_TOP10_HOLDER_PCT` | `70` | Reject if top 10 hold more than this |

Full parameter list in `.env.example`.

## Signal Sources

| Source | Description | Status |
|---|---|---|
| `ENABLE_RAYDIUM_SOURCE` | New Raydium AMM pools (initialize2) | Enabled |
| `ENABLE_PUMPSWAP_SOURCE` | pump.fun graduates on PumpSwap AMM | Enabled |
| `ENABLE_PUMPFUN_SOURCE` | Bonding curve launches | Disabled (high exit-at-0x1788 risk) |

## Known Limitations

- Liquidity SOL calculation from pool reserves is approximate
- Holder count uses largest-accounts heuristic; full on-chain count needs getProgramAccounts
- Honeypot check is quote-only, not a real round-trip on-chain
- New token markets are inherently high-risk; most tokens lose value quickly

## Disclaimer

This is experimental software for personal research. Not financial advice.
Use only funds you can afford to lose, and only with a dedicated burner wallet.
