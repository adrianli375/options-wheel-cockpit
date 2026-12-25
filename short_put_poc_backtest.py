#!/usr/bin/env python3
"""
Vibe-Trading Inspired Wheel Strategy POC Backtester (Zero External Dependencies)
================================================================================
Compares on $25,000 strict cash-secured (ZERO margin) capital:
  - Strategy A (Baseline): Blind -0.22 delta Cash-Secured Put (35 DTE), close at 50% TP or expiry.
  - Strategy B (Refined Wheel):
      * Universe: Large-cap stocks + liquid ETFs (VZ, RBLX, NFLX, BAC, KO, CSCO, XLF, EEM, TLT)
      * Strict No-Margin / 100% Cash-Secured Invariant:
          - Total put notional (sum of K * 100) + owned stock cost NEVER exceeds available cash/capital.
          - Runtime assertion verifies leverage <= 1.00x and free_cash >= 0 on every trading day.
      * Liquidity Filter (Backtest Proxy + Live Option Chain Checker):
          - Backtest: requires 20-day avg daily dollar volume >= $50M + models bid-ask slippage.
          - Live check (`--check-live-chain`): verifies Open Interest >= 500 & Bid-Ask spread <= 5% of mid.
      * Earnings Blackout:
          - Skips opening any short put whose expiry window crosses an earnings date (+2d buffer).
          - ETFs (XLF, EEM, TLT) have zero earnings risk.
      * 4-Gate Entry (Short Put leg):
          - Close > SMA200, RSI(14) < 50, HV30 >= 0.90 * 252d median HV, Bullish Candlestick score > 0.
          - Sells 35-38 DTE Put at -0.28 delta; closes at 50% TP or 14 DTE (if profitable/near-even).
      * Wheel Covered-Call Leg (Instead of realizing -200% stop-loss):
          - If assigned at expiry, takes delivery of 100 shares at strike K (paying K * 100 cash).
          - Sells 30 DTE Covered Call at +0.28 delta with strike >= adjusted cost basis (never locks in loss).
          - Closes CC at 50% TP or gets called away at expiry, returning capital to the CSP pool.
      * Realistic Accounting:
          - Reports Option/Stock Trading PnL and Idle Cash T-Bill Yield (4.5% APR) separately.
          - Configurable `--vrp-mult` (default 1.10 = 10% OTM put IV skew/VRP over 30d HV; set 1.0 for raw HV).

Usage:
  # Run on real Yahoo Finance daily bars (Oct 2024 - Oct 2026) with $25,000 capital:
  python3 short_put_poc_backtest.py

  # Run with raw HV (no VRP/skew uplift) to test conservative floor:
  python3 short_put_poc_backtest.py --vrp-mult 1.0

  # Customize tickers:
  python3 short_put_poc_backtest.py --tickers VZ,RBLX,NFLX,XLF,EEM,TLT,BAC,KO

  # Check live option-chain Open Interest & Bid-Ask spreads before trading:
  python3 short_put_poc_backtest.py --check-live-chain

  # Offline self-test with synthetic bars:
  python3 short_put_poc_backtest.py --demo
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import math
import os
import random
import urllib.request
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set, Tuple


# ---------------------------------------------------------------------------
# Default Configuration
# ---------------------------------------------------------------------------
DEFAULT_TICKERS = ["VZ", "RBLX", "NFLX", "BAC", "KO", "CSCO", "XLF", "EEM", "TLT"]
ETF_SET = {"XLF", "EEM", "TLT", "IWM", "GDX", "SLV", "KRE", "EWZ", "SPY", "QQQ"}

INITIAL_CASH = 25_000.0
WARMUP_START = "2023-09-01"
BACKTEST_START = "2024-10-01"
BACKTEST_END = "2026-10-31"
CONTRACT_MULTIPLIER = 100.0
RISK_FREE_RATE = 0.045
COMMISSION_PER_CONTRACT = 0.65
HALF_SPREAD_SLIPPAGE_STOCK = 0.025  # $0.025/share ($2.50/contract) per leg for liquid stocks
HALF_SPREAD_SLIPPAGE_ETF = 0.010    # $0.010/share ($1.00/contract) per leg for penny-wide ETFs
MIN_AVG_DOLLAR_VOL = 50_000_000.0   # $50M/day underlying liquidity floor
CASH_BUFFER_RATIO = 0.15            # Keep >= 15% free cash buffer (strictly zero margin)


# ---------------------------------------------------------------------------
# Data Structures
# ---------------------------------------------------------------------------
@dataclass
class Bar:
    date: str
    open: float
    high: float
    low: float
    close: float
    volume: float


@dataclass
class OptionPosition:
    ticker: str
    opt_type: str              # "put" (CSP) or "call" (CC)
    open_date: str
    expiry_date: str
    dte_at_open: int
    strike: float
    entry_spot: float
    entry_iv: float
    entry_delta: float
    entry_premium: float       # per share (mid)
    collateral: float          # K*100 for CSP, 0 for CC (covered by shares)
    rationale: str
    holding_days: int = 0
    close_date: Optional[str] = None
    close_premium: Optional[float] = None
    close_reason: Optional[str] = None
    realized_pnl: float = 0.0


@dataclass
class StockLot:
    ticker: str
    shares: int
    cost_basis: float          # original assignment strike
    adj_cost_basis: float      # reduced by collected call premiums
    acquired_date: str


# ---------------------------------------------------------------------------
# Black-Scholes Pricing & Greeks (stdlib only)
# ---------------------------------------------------------------------------
def norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def bs_option_price_and_delta(
    S: float, K: float, T: float, r: float, sigma: float, opt_type: str
) -> Tuple[float, float]:
    """Return (price, delta) for European put or call."""
    if T <= 1e-6:
        if opt_type == "put":
            return max(K - S, 0.0), (-1.0 if S < K else 0.0)
        return max(S - K, 0.0), (1.0 if S > K else 0.0)
    sigma = max(sigma, 0.05)
    sqrt_T = math.sqrt(T)
    d1 = (math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T
    if opt_type == "put":
        price = K * math.exp(-r * T) * norm_cdf(-d2) - S * norm_cdf(-d1)
        delta = norm_cdf(d1) - 1.0
    else:
        price = S * norm_cdf(d1) - K * math.exp(-r * T) * norm_cdf(d2)
        delta = norm_cdf(d1)
    return max(price, 0.01), delta


def solve_strike_for_delta(
    S: float, target_delta: float, T: float, r: float, sigma: float, opt_type: str, min_strike: Optional[float] = None
) -> float:
    lo, hi = (S * 0.50, S * 1.05) if opt_type == "put" else (S * 0.95, S * 1.60)
    for _ in range(40):
        mid = 0.5 * (lo + hi)
        _, d = bs_option_price_and_delta(S, mid, T, r, sigma, opt_type)
        if opt_type == "put":
            if d > target_delta:
                lo = mid
            else:
                hi = mid
        else:
            if d > target_delta:
                lo = mid
            else:
                hi = mid
    raw_k = 0.5 * (lo + hi)
    step = 1.0 if S >= 50.0 else 0.5
    k = round(raw_k / step) * step
    if min_strike is not None:
        k = max(k, math.ceil(min_strike / step) * step)
    return k


# ---------------------------------------------------------------------------
# Technical Indicators & Vibe-Trading 13-Pattern Candlestick Scorer
# ---------------------------------------------------------------------------
def compute_indicators(bars: List[Bar]) -> List[dict]:
    n = len(bars)
    out = []
    log_rets: List[Optional[float]] = [None] * n
    for i in range(1, n):
        if bars[i - 1].close > 0 and bars[i].close > 0:
            log_rets[i] = math.log(bars[i].close / bars[i - 1].close)

    hv30_series: List[Optional[float]] = [None] * n

    for i in range(n):
        c = bars[i].close
        sma50 = sum(b.close for b in bars[i - 49 : i + 1]) / 50.0 if i >= 49 else None
        sma200 = sum(b.close for b in bars[i - 199 : i + 1]) / 200.0 if i >= 199 else None
        avg_dvol = (
            sum(b.close * b.volume for b in bars[i - 19 : i + 1]) / 20.0
            if i >= 19
            else c * bars[i].volume
        )

        rsi14 = None
        if i >= 14:
            gains, losses = [], []
            for j in range(i - 13, i + 1):
                diff = bars[j].close - bars[j - 1].close
                gains.append(max(diff, 0.0))
                losses.append(max(-diff, 0.0))
            avg_g = sum(gains) / 14.0
            avg_l = sum(losses) / 14.0
            rsi14 = 100.0 if avg_l == 0 else 100.0 - (100.0 / (1.0 + avg_g / avg_l))

        hv30 = None
        if i >= 30:
            window = [r for r in log_rets[i - 29 : i + 1] if r is not None]
            if len(window) >= 20:
                mean_r = sum(window) / len(window)
                var_r = sum((r - mean_r) ** 2 for r in window) / max(len(window) - 1, 1)
                hv30 = math.sqrt(var_r * 252.0)
                hv30_series[i] = hv30

        hv_med = None
        if i >= 120:
            hist = sorted(v for v in hv30_series[max(0, i - 251) : i + 1] if v is not None)
            if len(hist) >= 60:
                hv_med = hist[len(hist) // 2]

        c_score, patterns = score_candlestick(bars, i)

        out.append({
            "date": bars[i].date,
            "close": c,
            "sma50": sma50,
            "sma200": sma200,
            "rsi14": rsi14,
            "hv30": hv30 if hv30 is not None else 0.25,
            "hv_med": hv_med,
            "avg_dvol": avg_dvol,
            "candle_score": c_score,
            "patterns": patterns,
        })
    return out


def score_candlestick(bars: List[Bar], i: int, shadow_ratio: float = 2.0) -> Tuple[int, List[str]]:
    b = bars[i]
    body = abs(b.close - b.open)
    rng = max(b.high - b.low, 1e-6)
    upper_sh = b.high - max(b.open, b.close)
    lower_sh = min(b.open, b.close) - b.low
    bull = b.close > b.open
    bear = b.close < b.open
    score = 0
    hits: List[str] = []

    if body > 0 and body / rng <= 0.35:
        if lower_sh >= shadow_ratio * body and upper_sh <= body:
            score += 1
            hits.append("Hammer")
        elif upper_sh >= shadow_ratio * body and lower_sh <= body:
            if i >= 3 and bars[i].close < bars[i - 3].close:
                score += 1
                hits.append("Inverted Hammer")
            elif i >= 3 and bars[i].close > bars[i - 3].close:
                score -= 1
                hits.append("Shooting Star")

    if i >= 1:
        p = bars[i - 1]
        p_bull, p_bear = p.close > p.open, p.close < p.open
        if p_bear and bull and b.open <= p.close and b.close >= p.open:
            score += 1
            hits.append("Bullish Engulfing")
        if p_bull and bear and b.open >= p.close and b.close <= p.open:
            score -= 1
            hits.append("Bearish Engulfing")
        if p_bear and bull and b.open > p.close and b.close < p.open:
            score += 1
            hits.append("Bullish Harami")
        if p_bull and bear and b.open < p.close and b.close > p.open:
            score -= 1
            hits.append("Bearish Harami")
        p_mid = 0.5 * (p.open + p.close)
        if p_bear and bull and b.open < p.low and b.close > p_mid and b.close < p.open:
            score += 1
            hits.append("Piercing Line")
        if p_bull and bear and b.open > p.high and b.close < p_mid and b.close > p.open:
            score -= 1
            hits.append("Dark Cloud Cover")

    if i >= 2:
        b2, b1 = bars[i - 2], bars[i - 1]
        if (b2.close < b2.open) and (abs(b1.close - b1.open) < 0.35 * abs(b2.close - b2.open)) and bull and (b.close > 0.5 * (b2.open + b2.close)):
            score += 1
            hits.append("Morning Star")
        if (b2.close > b2.open) and (abs(b1.close - b1.open) < 0.35 * abs(b2.close - b2.open)) and bear and (b.close < 0.5 * (b2.open + b2.close)):
            score -= 1
            hits.append("Evening Star")
        if all(x.close > x.open for x in (b2, b1, b)) and b2.close < b1.close < b.close:
            score += 1
            hits.append("Three White Soldiers")
        if all(x.close < x.open for x in (b2, b1, b)) and b2.close > b1.close > b.close:
            score -= 1
            hits.append("Three Black Crows")

    return score, hits


# ---------------------------------------------------------------------------
# Data Loaders & Live Option Chain Liquidity Checker
# ---------------------------------------------------------------------------
def fetch_yahoo_bars_and_earnings(ticker: str, start: str, end: str) -> Tuple[List[Bar], Set[str]]:
    """Fetch daily OHLCV bars + earnings dates from Yahoo Finance chart API."""
    t1 = int(dt.datetime.strptime(start, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc).timestamp())
    t2 = int((dt.datetime.strptime(end, "%Y-%m-%d") + dt.timedelta(days=2)).replace(tzinfo=dt.timezone.utc).timestamp())
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}?period1={t1}&period2={t2}&interval=1d&events=div,split,earn"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    result = data["chart"]["result"][0]
    timestamps = result["timestamp"]
    q = result["indicators"]["quote"][0]
    bars: List[Bar] = []
    for ts, o, h, l, c, v in zip(timestamps, q["open"], q["high"], q["low"], q["close"], q["volume"]):
        if None in (o, h, l, c):
            continue
        d_str = dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc).strftime("%Y-%m-%d")
        bars.append(Bar(d_str, float(o), float(h), float(l), float(c), float(v or 0.0)))

    earnings_dates: Set[str] = set()
    events = result.get("events", {}) or {}
    for _, ev in (events.get("earnings", {}) or {}).items():
        ets = ev.get("date")
        if ets:
            earnings_dates.add(dt.datetime.fromtimestamp(ets, tz=dt.timezone.utc).strftime("%Y-%m-%d"))

    # Fallback quarterly earnings blackout heuristic for single stocks if Yahoo omits historical earn events
    if not earnings_dates and ticker not in ETF_SET:
        earnings_dates = estimate_quarterly_earnings_windows(start, end)
    return bars, earnings_dates


def estimate_quarterly_earnings_windows(start: str, end: str) -> Set[str]:
    """Conservative US large-cap quarterly earnings anchor dates (late Jan/Apr/Jul/Oct) if feed omits them."""
    y1 = int(start[:4])
    y2 = int(end[:4])
    anchors: Set[str] = set()
    for y in range(y1, y2 + 1):
        for m, d in [(1, 25), (4, 25), (7, 25), (10, 25)]:
            anchors.add(f"{y:04d}-{m:02d}-{d:02d}")
    return anchors


def check_live_option_liquidity(tickers: List[str], min_oi: int = 500, max_spread_pct: float = 0.05) -> None:
    """Inspect live Yahoo Finance option chains for 30-45 DTE puts: Open Interest & Bid-Ask Spread."""
    print(f"=== LIVE OPTION CHAIN LIQUIDITY CHECK (Min OI >= {min_oi}, Max Spread <= {max_spread_pct*100:.0f}% of mid) ===")
    now = dt.datetime.now(dt.timezone.utc).date()
    for ticker in tickers:
        try:
            url = f"https://query1.finance.yahoo.com/v7/finance/options/{ticker}"
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            res = data["optionChain"]["result"][0]
            spot = float(res["quote"]["regularMarketPrice"])
            expiries = res.get("expirationDates", [])
            # Pick expiry closest to 35 DTE
            target_exp = min(expiries, key=lambda ts: abs((dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc).date() - now).days - 35))
            dte = (dt.datetime.fromtimestamp(target_exp, tz=dt.timezone.utc).date() - now).days
            req2 = urllib.request.Request(f"{url}?date={target_exp}", headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req2, timeout=15) as resp2:
                chain = json.loads(resp2.read().decode("utf-8"))["optionChain"]["result"][0]["options"][0]["puts"]
            # Check ~5-10% OTM puts
            candidates = [p for p in chain if 0.88 * spot <= p.get("strike", 0) <= 0.96 * spot]
            passing = []
            for p in candidates:
                bid, ask = float(p.get("bid", 0)), float(p.get("ask", 0))
                oi = int(p.get("openInterest", 0))
                mid = 0.5 * (bid + ask)
                spread_pct = ((ask - bid) / mid) if mid > 0 else 1.0
                if oi >= min_oi and spread_pct <= max_spread_pct and bid > 0:
                    passing.append((p["strike"], bid, ask, spread_pct * 100, oi))
            status = f"PASS ({len(passing)} strikes)" if passing else "FAIL (low OI or wide spread)"
            sample = f"e.g. ${passing[-1][0]:.1f}P bid/ask ${passing[-1][1]:.2f}/${passing[-1][2]:.2f} ({passing[-1][3]:.1f}%), OI={passing[-1][4]}" if passing else ""
            print(f"  {ticker:4s} | Spot=${spot:6.2f} | {dte:2d} DTE | {status:<28s} | {sample}")
        except Exception as exc:
            print(f"  {ticker:4s} | ERROR fetching live chain: {exc}")


def load_csv_bars(csv_dir: str, ticker: str) -> Tuple[List[Bar], Set[str]]:
    path = os.path.join(csv_dir, f"{ticker}.csv")
    bars: List[Bar] = []
    with open(path, "r", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            d = row.get("Date") or row.get("date")
            bars.append(Bar(
                date=d[:10],
                open=float(row.get("Open") or row["open"]),
                high=float(row.get("High") or row["high"]),
                low=float(row.get("Low") or row["low"]),
                close=float(row.get("Close") or row["close"]),
                volume=float(row.get("Volume") or row.get("volume") or 2_000_000.0),
            ))
    bars.sort(key=lambda b: b.date)
    earn = set() if ticker in ETF_SET else estimate_quarterly_earnings_windows(WARMUP_START, BACKTEST_END)
    return bars, earn


def generate_demo_bars(tickers: List[str], start: str, end: str) -> Tuple[Dict[str, List[Bar]], Dict[str, Set[str]]]:
    rng = random.Random(42)
    d = dt.datetime.strptime(start, "%Y-%m-%d").date()
    end_d = dt.datetime.strptime(end, "%Y-%m-%d").date()
    dates = []
    while d <= end_d:
        if d.weekday() < 5:
            dates.append(d.strftime("%Y-%m-%d"))
        d += dt.timedelta(days=1)

    profiles = {
        "VZ":   (42.0, 0.0002, 0.012),
        "RBLX": (45.0, 0.0004, 0.032),
        "NFLX": (75.0, 0.0001, 0.024),
        "BAC":  (38.0, 0.0003, 0.016),
        "KO":   (62.0, 0.0002, 0.010),
        "CSCO": (52.0, 0.0002, 0.013),
        "XLF":  (45.0, 0.0003, 0.011),
        "EEM":  (43.0, 0.0002, 0.012),
        "TLT":  (92.0, 0.0000, 0.011),
    }
    data_map: Dict[str, List[Bar]] = {}
    earn_map: Dict[str, Set[str]] = {}
    for ticker in tickers:
        p0, drift, vol = profiles.get(ticker, (50.0, 0.0002, 0.018))
        price = p0
        bars = []
        for ds in dates:
            local_drift = drift
            if ticker == "NFLX" and ds >= "2026-04-01":
                local_drift = -0.0020
            if ticker == "RBLX" and "2026-01-15" <= ds <= "2026-07-31":
                local_drift = -0.0028
            ret = rng.gauss(local_drift, vol)
            o = price
            c = max(5.0, price * math.exp(ret))
            h = max(o, c) * (1.0 + abs(rng.gauss(0, vol * 0.6)))
            l = max(1.0, min(o, c) * (1.0 - abs(rng.gauss(0, vol * 0.6))))
            bars.append(Bar(ds, o, h, l, c, 5_000_000.0))
            price = c
        data_map[ticker] = bars
        earn_map[ticker] = set() if ticker in ETF_SET else estimate_quarterly_earnings_windows(start, end)
    return data_map, earn_map


# ---------------------------------------------------------------------------
# Date & Helper Utilities
# ---------------------------------------------------------------------------
def add_calendar_days(date_str: str, days: int) -> str:
    return (dt.datetime.strptime(date_str, "%Y-%m-%d").date() + dt.timedelta(days=days)).strftime("%Y-%m-%d")


def days_between(d1: str, d2: str) -> int:
    return (dt.datetime.strptime(d2, "%Y-%m-%d").date() - dt.datetime.strptime(d1, "%Y-%m-%d").date()).days


def has_earnings_in_window(earn_dates: Set[str], start_date: str, end_date: str) -> Optional[str]:
    """Return the first earnings date falling within [start_date, end_date + 2d], else None."""
    end_pad = add_calendar_days(end_date, 2)
    for ed in sorted(earn_dates):
        if start_date <= ed <= end_pad:
            return ed
    return None


def leg_cost(ticker: str) -> float:
    slip = HALF_SPREAD_SLIPPAGE_ETF if ticker in ETF_SET else HALF_SPREAD_SLIPPAGE_STOCK
    return COMMISSION_PER_CONTRACT + slip * CONTRACT_MULTIPLIER


# ---------------------------------------------------------------------------
# Strict Cash-Secured Wheel Backtest Engine
# ---------------------------------------------------------------------------
def run_backtest(
    tickers: List[str],
    data_map: Dict[str, List[Bar]],
    earn_map: Dict[str, Set[str]],
    mode: str,
    vrp_mult: float = 1.10,
    verbose: bool = False,
) -> dict:
    """
    mode = 'baseline' (Strategy A: blind -0.22D CSP, 50% TP, cash-settled at expiry)
    mode = 'wheel'    (Strategy B: 4-Gate CSP + Earnings Blackout + Wheel Covered Calls on assignment)
    """
    ind_map = {t: {row["date"]: row for row in compute_indicators(bars)} for t, bars in data_map.items()}
    all_dates = sorted({b.date for bars in data_map.values() for b in bars if BACKTEST_START <= b.date <= BACKTEST_END})

    cash = INITIAL_CASH               # Uninvested cash (includes cash securing open puts)
    interest_earned = 0.0             # Daily T-bill interest earned on cash
    open_opts: Dict[str, OptionPosition] = {}   # 1 active option per ticker
    stock_lots: Dict[str, StockLot] = {}        # Assigned shares held in Wheel
    pending_opens: Dict[str, dict] = {}
    closed_opts: List[OptionPosition] = []
    stock_realized_pnl = 0.0
    earnings_skips = 0
    assignments = 0
    called_aways = 0
    equity_curve: List[Tuple[str, float]] = []

    for date in all_dates:
        # 0. Accrue daily T-bill / money-market yield on actual cash balance (collateral earns interest)
        daily_int = cash * (RISK_FREE_RATE / 252.0)
        cash += daily_int
        interest_earned += daily_int

        # 1. Execute pending next-bar fills (strictly no look-ahead, strictly zero margin)
        for ticker in list(pending_opens.keys()):
            if ticker not in ind_map or date not in ind_map[ticker]:
                continue
            order = pending_opens.pop(ticker)
            if ticker in open_opts:
                continue
            row = ind_map[ticker][date]
            S = row["close"]
            opt_type = order["opt_type"]
            iv = row["hv30"] * (vrp_mult if opt_type == "put" else 1.0)
            dte = order["dte"]
            T = dte / 365.0

            if opt_type == "put":
                if ticker in stock_lots:
                    continue
                K = solve_strike_for_delta(S, order["target_delta"], T, RISK_FREE_RATE, iv, "put")
                collateral = K * CONTRACT_MULTIPLIER
                locked_puts = sum(p.collateral for p in open_opts.values() if p.opt_type == "put")
                stock_cost = sum(lot.cost_basis * lot.shares for lot in stock_lots.values())
                free_cash = cash - locked_puts
                total_cap = cash + stock_cost
                # HARD NO-MARGIN & NOTIONAL GUARDRAILS:
                # 1) Never exceed actual free cash (100% cash-secured, zero margin)
                # 2) Never let total notional (open puts + owned shares) exceed (1 - buffer) * total_cap
                if collateral > free_cash:
                    continue
                if locked_puts + collateral + stock_cost > total_cap * (1.0 - CASH_BUFFER_RATIO):
                    continue
                prem, delta = bs_option_price_and_delta(S, K, T, RISK_FREE_RATE, iv, "put")
            else:
                # Covered Call leg on assigned shares
                if ticker not in stock_lots:
                    continue
                lot = stock_lots[ticker]
                K = solve_strike_for_delta(
                    S, order["target_delta"], T, RISK_FREE_RATE, iv, "call", min_strike=lot.adj_cost_basis
                )
                collateral = 0.0
                prem, delta = bs_option_price_and_delta(S, K, T, RISK_FREE_RATE, iv, "call")
                if prem < 0.10:  # skip tiny crumbs if deep underwater
                    continue

            net_credit = prem * CONTRACT_MULTIPLIER - leg_cost(ticker)
            if net_credit <= 5.0:
                continue
            cash += net_credit
            pos = OptionPosition(
                ticker=ticker,
                opt_type=opt_type,
                open_date=date,
                expiry_date=add_calendar_days(date, dte),
                dte_at_open=dte,
                strike=K,
                entry_spot=S,
                entry_iv=iv,
                entry_delta=delta,
                entry_premium=prem,
                collateral=collateral,
                rationale=order["rationale"],
            )
            open_opts[ticker] = pos
            if verbose:
                tag = "CSP" if opt_type == "put" else "CC "
                col_str = f"Collat=${collateral:,.0f}" if opt_type == "put" else "Covered(100sh)"
                print(
                    f"[OPEN  {date}] {tag} {ticker:4s} | Spot=${S:6.2f} | Sell {dte}DTE ${K:6.2f}{'P' if opt_type=='put' else 'C'} "
                    f"(Δ={delta:+.2f}, IV={iv*100:4.1f}%, NetCr=${net_credit:6.2f}, {col_str})\n"
                    f"             Rationale: {pos.rationale}"
                )

        # 2. Mark-to-market & evaluate exits / expiry assignments
        mtm_opt_liab = 0.0
        for ticker in list(open_opts.keys()):
            pos = open_opts[ticker]
            if date not in ind_map[ticker]:
                continue
            row = ind_map[ticker][date]
            S = row["close"]
            iv = row["hv30"] * (vrp_mult if pos.opt_type == "put" else 1.0)
            rem_dte = days_between(date, pos.expiry_date)
            pos.holding_days += 1
            cur_prem, _ = bs_option_price_and_delta(S, pos.strike, max(rem_dte, 0) / 365.0, RISK_FREE_RATE, iv, pos.opt_type)

            exit_reason = None
            if rem_dte <= 0:
                if pos.opt_type == "put" and S < pos.strike:
                    exit_reason = "ASSIGNED_WHEEL" if mode == "wheel" else "ASSIGNED_CASH_SETTLE"
                elif pos.opt_type == "call" and S > pos.strike:
                    exit_reason = "CALLED_AWAY"
                else:
                    exit_reason = "EXPIRED_WORTHLESS"
            elif cur_prem <= pos.entry_premium * 0.50:
                exit_reason = "TP_50PCT"
            elif mode == "wheel" and rem_dte <= 14 and cur_prem <= pos.entry_premium * 0.85:
                exit_reason = "TIME_STOP_14DTE"

            if exit_reason:
                pos.close_date = date
                pos.close_reason = exit_reason
                if exit_reason == "EXPIRED_WORTHLESS":
                    pos.close_premium = 0.0
                    pos.realized_pnl = pos.entry_premium * CONTRACT_MULTIPLIER - leg_cost(ticker)
                    if pos.opt_type == "call" and ticker in stock_lots:
                        stock_lots[ticker].adj_cost_basis = max(1.0, stock_lots[ticker].adj_cost_basis - pos.entry_premium)
                elif exit_reason == "ASSIGNED_WHEEL":
                    # Buy 100 shares at strike K using reserved cash (strictly cash-secured!)
                    assignments += 1
                    cash -= pos.strike * CONTRACT_MULTIPLIER
                    stock_lots[ticker] = StockLot(
                        ticker=ticker,
                        shares=100,
                        cost_basis=pos.strike,
                        adj_cost_basis=pos.strike - pos.entry_premium,
                        acquired_date=date,
                    )
                    pos.close_premium = 0.0
                    pos.realized_pnl = pos.entry_premium * CONTRACT_MULTIPLIER - leg_cost(ticker)
                elif exit_reason == "CALLED_AWAY":
                    # Deliver 100 shares at strike K
                    called_aways += 1
                    lot = stock_lots.pop(ticker)
                    cash += pos.strike * CONTRACT_MULTIPLIER
                    stock_realized_pnl += (pos.strike - lot.cost_basis) * lot.shares
                    pos.close_premium = 0.0
                    pos.realized_pnl = pos.entry_premium * CONTRACT_MULTIPLIER - leg_cost(ticker)
                elif exit_reason == "ASSIGNED_CASH_SETTLE":
                    assignments += 1
                    intrinsic = max(pos.strike - S, 0.0)
                    debit = intrinsic * CONTRACT_MULTIPLIER + leg_cost(ticker)
                    cash -= debit
                    pos.close_premium = intrinsic
                    pos.realized_pnl = (pos.entry_premium - intrinsic) * CONTRACT_MULTIPLIER - 2.0 * leg_cost(ticker)
                else:
                    # Bought back early (TP_50PCT or TIME_STOP_14DTE)
                    debit = cur_prem * CONTRACT_MULTIPLIER + leg_cost(ticker)
                    cash -= debit
                    pos.close_premium = cur_prem
                    pos.realized_pnl = (pos.entry_premium - cur_prem) * CONTRACT_MULTIPLIER - 2.0 * leg_cost(ticker)
                    if pos.opt_type == "call" and ticker in stock_lots:
                        net_sh = max(0.0, pos.entry_premium - cur_prem)
                        stock_lots[ticker].adj_cost_basis = max(1.0, stock_lots[ticker].adj_cost_basis - net_sh)

                closed_opts.append(pos)
                del open_opts[ticker]
                if verbose:
                    tag = "CSP" if pos.opt_type == "put" else "CC "
                    print(
                        f"[CLOSE {date}] {tag} {ticker:4s} | Reason={exit_reason:<18s} | Days={pos.holding_days:2d} | "
                        f"Spot=${S:6.2f} | OptPnL=${pos.realized_pnl:+7.2f}"
                    )
            else:
                mtm_opt_liab += cur_prem * CONTRACT_MULTIPLIER

        # Strict runtime no-margin invariant check
        locked_puts = sum(p.collateral for p in open_opts.values() if p.opt_type == "put")
        assert cash >= locked_puts - 1e-4, f"MARGIN VIOLATION on {date}: cash={cash:.2f} < locked={locked_puts:.2f}"

        stock_mtm = sum(
            lot.shares * ind_map[t][date]["close"]
            for t, lot in stock_lots.items()
            if date in ind_map[t]
        )
        equity_curve.append((date, cash + stock_mtm - mtm_opt_liab))

        # 3. Generate new entry signals (next-bar fill)
        for ticker in tickers:
            if ticker in open_opts or ticker in pending_opens or date not in ind_map[ticker]:
                continue
            row = ind_map[ticker][date]
            S = row["close"]

            # Wheel Leg 2: If we own assigned shares, sell Covered Call above adjusted cost basis
            if mode == "wheel" and ticker in stock_lots:
                lot = stock_lots[ticker]
                dte = 30
                exp = add_calendar_days(date, dte)
                earn_hit = has_earnings_in_window(earn_map.get(ticker, set()), date, exp)
                if earn_hit:
                    earnings_skips += 1
                    continue
                pending_opens[ticker] = {
                    "opt_type": "call",
                    "dte": dte,
                    "target_delta": 0.28,
                    "rationale": (
                        f"Wheel CC leg: holding 100sh {ticker} (cost ${lot.cost_basis:.2f}, adj ${lot.adj_cost_basis:.2f}); "
                        f"no earnings through {exp}; selling +0.28Δ call >= adj cost."
                    ),
                }
                continue

            # Leg 1: Cash-Secured Put
            if mode == "baseline":
                pending_opens[ticker] = {
                    "opt_type": "put",
                    "dte": 35,
                    "target_delta": -0.22,
                    "rationale": f"Baseline: blind -0.22Δ 35-DTE CSP on {ticker} (Spot=${S:.2f}).",
                }
            else:
                sma200, rsi, hv30, hv_med = row["sma200"], row["rsi14"], row["hv30"], row["hv_med"]
                c_score, patterns, avg_dvol = row["candle_score"], row["patterns"], row["avg_dvol"]
                if None in (sma200, rsi, hv_med):
                    continue
                if avg_dvol < MIN_AVG_DOLLAR_VOL:
                    continue
                dte = 35
                exp = add_calendar_days(date, dte)
                # Earnings Blackout Gate
                earn_hit = has_earnings_in_window(earn_map.get(ticker, set()), date, exp)
                if earn_hit:
                    earnings_skips += 1
                    continue
                # 4-Gate Technical & Volatility Entry
                if (S > sma200) and (rsi < 50.0) and (hv30 >= hv_med * 0.90) and (c_score > 0):
                    pat_str = ", ".join(patterns) if patterns else "Bullish composite"
                    etf_note = "ETF (no earnings risk)" if ticker in ETF_SET else f"Earnings clear through {exp}"
                    rationale = (
                        f"Trend OK (${S:.2f} > SMA200 ${sma200:.2f}); Pullback (RSI={rsi:.1f} < 50); "
                        f"Vol OK (HV30={hv30*100:.1f}% vs med {hv_med*100:.1f}%); "
                        f"Candle ({pat_str}, score={c_score:+d}); Liq=${avg_dvol/1e6:.0f}M/d; {etf_note}."
                    )
                    pending_opens[ticker] = {
                        "opt_type": "put",
                        "dte": dte,
                        "target_delta": -0.28,
                        "rationale": rationale,
                    }

    # Metrics
    end_eq = equity_curve[-1][1] if equity_curve else INITIAL_CASH
    tot_ret = (end_eq - INITIAL_CASH) / INITIAL_CASH
    trading_pnl = (end_eq - INITIAL_CASH) - interest_earned
    years = max(days_between(BACKTEST_START, BACKTEST_END) / 365.25, 0.1)
    cagr = (end_eq / INITIAL_CASH) ** (1.0 / years) - 1.0

    peak = INITIAL_CASH
    max_dd = 0.0
    for _, eq in equity_curve:
        peak = max(peak, eq)
        max_dd = max(max_dd, (peak - eq) / peak)

    n_trades = len(closed_opts)
    wins = sum(1 for t in closed_opts if t.realized_pnl > 0)
    win_rate = (wins / n_trades) if n_trades else 0.0
    avg_days = (sum(t.holding_days for t in closed_opts) / n_trades) if n_trades else 0.0

    return {
        "mode": mode,
        "end_equity": end_eq,
        "total_return": tot_ret,
        "cagr": cagr,
        "trading_pnl": trading_pnl,
        "interest_earned": interest_earned,
        "max_dd": max_dd,
        "trades": n_trades,
        "win_rate": win_rate,
        "avg_holding_days": avg_days,
        "assignments": assignments,
        "called_aways": called_aways,
        "earnings_skips": earnings_skips,
        "open_stock_lots": list(stock_lots.keys()),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Strict Cash-Secured Wheel A/B POC Backtester ($25k)")
    parser.add_argument("--tickers", type=str, default=",".join(DEFAULT_TICKERS), help="Comma-separated tickers")
    parser.add_argument("--vrp-mult", type=float, default=1.10, help="OTM put IV/HV skew multiplier (1.0=raw HV, 1.10=10% VRP)")
    parser.add_argument("--csv-dir", type=str, default=None, help="Directory with <TICKER>.csv files")
    parser.add_argument("--check-live-chain", action="store_true", help="Check live Yahoo option chain OI & bid-ask spreads")
    parser.add_argument("--demo", action="store_true", help="Offline self-test with synthetic bars")
    args = parser.parse_args()

    tickers = [t.strip().upper() for t in args.tickers.split(",") if t.strip()]

    if args.check_live_chain:
        check_live_option_liquidity(tickers)
        return

    if args.demo:
        print("=== DEMO SELF-TEST MODE (SYNTHETIC DATA — NOT REAL MARKET PRICES) ===\n")
        data_map, earn_map = generate_demo_bars(tickers, WARMUP_START, BACKTEST_END)
    elif args.csv_dir:
        print(f"=== LOADING LOCAL CSV DATA FROM {args.csv_dir} ===\n")
        data_map, earn_map = {}, {}
        for t in tickers:
            data_map[t], earn_map[t] = load_csv_bars(args.csv_dir, t)
    else:
        print(f"=== FETCHING REAL YAHOO FINANCE DATA ({', '.join(tickers)}) | VRP Mult={args.vrp_mult:.2f} ===\n")
        data_map, earn_map = {}, {}
        for t in tickers:
            data_map[t], earn_map[t] = fetch_yahoo_bars_and_earnings(t, WARMUP_START, BACKTEST_END)

    res_a = run_backtest(tickers, data_map, earn_map, mode="baseline", vrp_mult=args.vrp_mult, verbose=False)
    print("--- STRATEGY B (REFINED WHEEL + EARNINGS BLACKOUT) TRADE RATIONALE LOG ---")
    res_b = run_backtest(tickers, data_map, earn_map, mode="wheel", vrp_mult=args.vrp_mult, verbose=True)

    print(f"\n========== A/B WHEEL BACKTEST SUMMARY ($25,000 Strict Cash-Secured | VRP={args.vrp_mult:.2f}x) ==========")
    header = f"{'Metric':<26} | {'Strategy A (Baseline)':>22} | {'Strategy B (Wheel)':>22}"
    print(header)
    print("-" * len(header))
    rows = [
        ("Ending Equity",          f"${res_a['end_equity']:,.2f}",       f"${res_b['end_equity']:,.2f}"),
        ("Total Return",           f"{res_a['total_return']*100:+.2f}%", f"{res_b['total_return']*100:+.2f}%"),
        ("Annualized (CAGR)",      f"{res_a['cagr']*100:+.2f}%",         f"{res_b['cagr']*100:+.2f}%"),
        ("  Option/Stock PnL",     f"${res_a['trading_pnl']:+,.2f}",     f"${res_b['trading_pnl']:+,.2f}"),
        ("  Idle Cash Yield (4.5%)",f"${res_a['interest_earned']:+,.2f}",f"${res_b['interest_earned']:+,.2f}"),
        ("Max Drawdown",           f"{res_a['max_dd']*100:.2f}%",        f"{res_b['max_dd']*100:.2f}%"),
        ("Closed Option Trades",   f"{res_a['trades']}",                 f"{res_b['trades']}"),
        ("Option Win Rate",        f"{res_a['win_rate']*100:.1f}%",      f"{res_b['win_rate']*100:.1f}%"),
        ("Avg Holding Days",       f"{res_a['avg_holding_days']:.1f} d", f"{res_b['avg_holding_days']:.1f} d"),
        ("Put Assignments",        f"{res_a['assignments']}",            f"{res_b['assignments']}"),
        ("CC Called Away",         f"{res_a['called_aways']}",           f"{res_b['called_aways']}"),
        ("Earnings Blackout Skips",f"{res_a['earnings_skips']}",         f"{res_b['earnings_skips']}"),
        ("Shares Held at End",     f"{','.join(res_a['open_stock_lots']) or 'None'}", f"{','.join(res_b['open_stock_lots']) or 'None'}"),
    ]
    for label, va, vb in rows:
        print(f"{label:<26} | {va:>22} | {vb:>22}")


if __name__ == "__main__":
    main()
