---
name: options-wheel-strategy
description: Strict cash-secured Options Wheel trading strategy (Cash-Secured Put -> Assignment -> Covered Call) combining Vibe-Trading fundamental/valuation filters, earnings blackout, 13-pattern candlestick pullback triggers, volatility/skew screening, option-chain liquidity gates, and zero-margin collateral management. Use when screening underlyings, deciding whether to open a new short put or covered call, sizing collateral, or backtesting the Wheel strategy.
category: asset-class
---

# Strict Cash-Secured Options Wheel Strategy

## Overview

A systematic, **zero-margin** income strategy that improves upon blind OTM put selling by combining:
1. **Fundamental & Valuation Floor** (only write puts on durable large-caps or liquid ETFs you are willing to own at the strike).
2. **Earnings Blackout** (eliminate binary overnight gap risk by avoiding expiries that cross earnings announcements).
3. **Technical Pullback + Candlestick Confirmation** (enter on controlled dips in an uptrend so Delta rebound + Vega crush accelerate 50% profit capture).
4. **Liquidity & Tight-Spread Discipline** (enforce high Open Interest and tight bid-ask spreads).
5. **The Wheel Lifecycle** (on assignment, take delivery of 100 shares using reserved cash and sell Covered Calls at or above your adjusted cost basis rather than locking in asymmetric `-200%` stop-losses).

---

## Hard Capital & Risk Invariants (Non-Negotiable)

- **Zero Margin / 100% Cash-Secured:** Never open a short put unless `strike × 100 <= free_cash`.
- **Notional Cap:** Total short-put notional (`sum(strike × 100)`) plus owned-share cost basis must never exceed `(1 - cash_buffer_ratio) × total_capital` (default `cash_buffer_ratio = 15%`, max leverage `<= 1.00×`).
- **Idle Cash Yield:** Keep unencumbered and collateral cash in a liquid money-market / T-bill vehicle (e.g., ~4–4.5% APR) so idle capital compounds while waiting for A+ setups.
- **Correlation Regime Scaling (`correlation-regime`):** If cross-asset correlations fuse into a market-wide stress regime (`FUSED`), reduce active collateral deployment by 50% and step strikes down to `-0.15` to `-0.20` delta.

---

## Default Adjustable Parameters

| Parameter | Default | Recommended Range | Purpose |
| :--- | :---: | :---: | :--- |
| `initial_capital` | `$25,000` | Account-specific | Total cash + equity dedicated to the Wheel |
| `cash_buffer_ratio` | `15%` | `15% – 30%` | Unencumbered cash buffer (zero margin) |
| `csp_target_delta` | `-0.28` | `-0.20 to -0.35` | Short put delta (higher on A+ pullback setups) |
| `csp_dte` | `35 days` | `30 – 45 days` | Sweet spot on the Theta decay curve |
| `cc_target_delta` | `+0.28` | `+0.25 to +0.35` | Covered call delta on assigned shares |
| `cc_dte` | `30 days` | `21 – 35 days` | Covered call expiration window |
| `sma_trend_window` | `200 days` | `150 – 200 days` | Primary uptrend filter (`Close > SMA200`) |
| `rsi_max_entry` | `50` | `40 – 52` | Ensures entry on a pullback, not overbought |
| `hv_median_mult` | `0.90` | `0.85 – 1.05` | Avoids selling puts when volatility is compressed |
| `min_candle_score` | `>= 1` | `>= 1` | Bullish composite score from 13 candlestick patterns |
| `earnings_blackout_pad` | `+2 days` | `+2 to +5 days` | No new position if earnings falls before `expiry + pad` |
| `take_profit_pct` | `50%` | `45% – 65%` | Close option early when value drops by target % |
| `time_stop_dte` | `14 DTE` | `14 – 21 DTE` | Close profitable positions before expiry-week Gamma/pin risk |
| `min_open_interest` | `500` | `>= 500` | Minimum option-chain Open Interest at target strike |
| `max_spread_pct` | `5%` | `<= 5%` (or `$0.10`) | Maximum `(ask - bid) / mid` bid-ask spread |
| `min_avg_dollar_vol` | `$50M/day` | `>= $50M/day` | Minimum 20-day average daily underlying dollar volume |

---

## 5-Gate Pre-Trade Checklist (Leg 1: Cash-Secured Put)

Before opening any new short put, **all 5 gates** must pass:

### Gate 1: Universe & Fundamental Floor (`valuation-model` + `dividend-analysis`)
- Underlying is a liquid large-cap equity or broad/sector ETF (`XLF`, `EEM`, `TLT`, `VZ`, `BAC`, `KO`, `CSCO`, post-split `NFLX`, etc.) whose `strike × 100` fits comfortably inside available collateral.
- For single stocks: pass valuation-trap checks (no cyclical peak low-PE, no goodwill > 30% of net assets, no deteriorating receivables, FCF conversion > 0.8 where applicable). Flag upcoming ex-dividend dates.

### Gate 2: Earnings Blackout (`earnings-revision`)
- Check the next confirmed/estimated earnings date.
- **Rule:** If `open_date <= earnings_date <= expiry_date + 2 days`, **SKIP** (wait until after earnings, then sell into the first pullback if the report and guidance are clean to capture Post-Earnings Announcement Drift).
- ETFs automatically pass Gate 2 with zero earnings risk.

### Gate 3: Trend, Pullback & Candlestick Trigger (`candlestick`)
- **Primary Trend:** `Close > SMA(200)` (never sell puts into a structural downtrend).
- **Pullback:** `RSI(14) < rsi_max_entry` (default `< 50`).
- **Volatility:** `30-day HV >= hv_median_mult × 252-day median HV` (avoid selling cheap vol).
- **Reversal Confirmation:** 13-pattern directional candlestick composite score `>= 1`:
  - *Bullish (+1):* Hammer, Inverted Hammer (after dip), Bullish Engulfing, Bullish Harami, Piercing Line, Morning Star, Three White Soldiers.
  - *Bearish (-1):* Shooting Star, Bearish Engulfing, Bearish Harami, Dark Cloud Cover, Evening Star, Three Black Crows.

### Gate 4: Option-Chain Liquidity & Strike Selection (`options-strategy` + `options-advanced`)
- Select expiry closest to `csp_dte` (30–45 DTE) and strike near `csp_target_delta` (`-0.25` to `-0.30`).
- Verify live option chain: **Open Interest `>= 500`** and **Bid-Ask Spread `<= 5%` of mid** (prefer penny-wide ETFs or tight large-caps).
- Prefer contracts where 25D put skew is rich (put IV > call IV) and term structure is normal (near-month IV <= far-month IV).

### Gate 5: Strict Cash-Secured Collateral Check
- Confirm `strike × 100 <= free_cash` and total notional exposure stays below `(1 - cash_buffer_ratio) × total_capital`.
- Record the **explicit pre-trade rationale** (trend, RSI, HV vs. median, candlestick pattern, earnings clearance, liquidity, collateral used) before submitting the limit order at mid-price.

---

## Position Management & Wheel Lifecycle

### Managing Open Cash-Secured Puts (Leg 1)
1. **Take Profit:** Close at **50% of max credit** (buy-to-close limit order set immediately after entry).
2. **Time Stop:** At **14 DTE**, if profitable (current premium `<= 85%` of entry credit), close to avoid expiry-week Gamma/pin risk and recycle collateral.
3. **Assignment (Enter Leg 2):** If `Close < Strike` at expiry, accept delivery of 100 shares at strike `K` using the reserved cash. Set:
   - `cost_basis = K`
   - `adj_cost_basis = K - entry_put_premium`

### Managing Assigned Shares via Covered Calls (Leg 2)
1. **Earnings Blackout:** Do not sell a Covered Call across an earnings date if you wish to avoid capping upside or holding through binary risk (or adjust strike higher).
2. **Strike Selection:** Sell a **30 DTE** Covered Call at **`+0.28` delta**, enforcing `call_strike >= adj_cost_basis` (never lock in a realized loss below adjusted cost basis). Skip if premium `< $0.10/share`.
3. **Exit / Called Away:**
   - Close at **50% profit** (subtracting net call credit from `adj_cost_basis`) or at **14 DTE** if profitable.
   - If `Close > call_strike` at expiry, shares are called away at `call_strike`; cash returns to the pool and the ticker resets to Leg 1 (CSP).

---

## Standard Output Format (Pre-Trade Screening Report)

```markdown
## Wheel Entry Signal — [TICKER] ([YYYY-MM-DD])
- **Verdict:** [OPEN CSP / OPEN CC / WATCH / SKIP]
- **Gate 1 (Fundamentals / Type):** [Large-cap / ETF] | Dollar Vol: $XM/day
- **Gate 2 (Earnings Blackout):** [CLEAR through YYYY-MM-DD / BLOCKED — Earnings YYYY-MM-DD]
- **Gate 3 (Chart & Vol):** Close $X vs SMA200 $Y | RSI(14): Z | HV30: A% (252d med B%) | Candle: [Pattern] (score +N)
- **Gate 4 (Contract & Liquidity):** Sell [DTE]DTE $[Strike][P/C] | Delta: Δ | Est Credit: $C | OI: N | Spread: S%
- **Gate 5 (Collateral):** Required $[K×100] | Free Cash After Trade: $F | Leverage: <= 1.00x
```

---

## Caveats & Boundaries

- This skill is a systematic research and decision-support framework, not personalized financial advice.
- Historical OHLCV backtests approximate option prices via Black-Scholes and historical volatility; always verify live bid-ask spreads, Open Interest, ex-dividend dates, and confirmed earnings dates before placing orders.
