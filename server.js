import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  ETF_TICKERS,
  SP200_QQQ_TICKERS,
  MS_PER_DAY,
  getEtNow,
  checkUsTradingDay,
  nextUsTradingDay,
  snapToOptionExpiry,
  isThirdFridayOfMonth,
} from './public/market-data.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const ETF_SET = new Set(ETF_TICKERS);
const RISK_FREE_RATE = 0.045;
const CONTRACT_MULTIPLIER = 100;

// 5-minute in-memory Yahoo OHLCV cache & 10-minute option-chain / strike-step cache
const CHART_CACHE = new Map();
const CHART_CACHE_TTL_MS = 5 * 60 * 1000;
const CHAIN_CACHE = new Map();
const CHAIN_CACHE_TTL_MS = 10 * 60 * 1000;
const STRIKE_STEP_CACHE = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/svg+xml',
  '.png': 'image/png',
};

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#2563eb"/>
      <stop offset="100%" stop-color="#10b981"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="url(#g)"/>
  <circle cx="32" cy="32" r="22" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="3"/>
  <path d="M17 21 L24 44 L32 27 L40 44 L47 21" fill="none" stroke="#ffffff" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

// --- Black-Scholes helpers ---
function erf(x) {
  const sign = x >= 0 ? 1 : -1;
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1.0 / (1.0 + p * Math.abs(x));
  const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return sign * y;
}

function normCdf(x) {
  return 0.5 * (1.0 + erf(x / Math.SQRT2));
}

function bsOption(S, K, T, r, sigma, optType) {
  if (T <= 1e-6) {
    return optType === 'put'
      ? { price: Math.max(K - S, 0), delta: S < K ? -1 : 0 }
      : { price: Math.max(S - K, 0), delta: S > K ? 1 : 0 };
  }
  const vol = Math.max(sigma, 0.05);
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * vol * vol) * T) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  if (optType === 'put') {
    const price = K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
    return { price: Math.max(price, 0.01), delta: normCdf(d1) - 1.0 };
  }
  const price = S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2);
  return { price: Math.max(price, 0.01), delta: normCdf(d1) };
}

/**
 * Infers the most realistic option-chain strike increment for a ticker:
 * 1. Observed live-chain strike increment (cached whenever a live chain is fetched)
 * 2. OCC Penny-Interval / $1 / $2.50 / $5 / $10 standard price & liquidity tiers
 */
function inferOccStrikeStep(ticker, spot, dollarVolM, isEtf) {
  const cachedStep = STRIKE_STEP_CACHE.get(ticker);
  if (cachedStep && cachedStep > 0) {
    return { step: cachedStep, source: 'live-chain' };
  }
  const highLiquidity = Boolean(isEtf) || Number(dollarVolM || 0) >= 250;
  let step;
  if (highLiquidity) {
    if (spot < 25) step = 0.5;
    else if (spot < 200) step = 1.0;
    else if (spot < 500) step = 2.5;
    else step = 5.0;
  } else {
    if (spot < 50) step = 1.0;
    else if (spot < 200) step = 2.5;
    else if (spot < 500) step = 5.0;
    else step = 10.0;
  }
  return { step, source: 'occ-tier' };
}

function solveStrikeForDelta(S, targetDelta, T, r, sigma, optType, strikeStep = null) {
  let lo = optType === 'put' ? S * 0.55 : S * 0.95;
  let hi = optType === 'put' ? S * 1.05 : S * 1.55;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (lo + hi);
    const { delta } = bsOption(S, mid, T, r, sigma, optType);
    if (delta > targetDelta) lo = mid;
    else hi = mid;
  }
  const step = strikeStep && strikeStep > 0 ? strikeStep : (S >= 50 ? 1.0 : 0.5);
  const snapped = Math.max(step, Math.round((0.5 * (lo + hi)) / step) * step);
  return Number(snapped.toFixed(2));
}

// --- 13-pattern Candlestick Scorer with Configurable Formula Parameters ---
function scoreSingleBar(bars, i, shadowRatio = 2.0, maxBodyRatio = 0.35) {
  const b = bars[i];
  const body = Math.abs(b.close - b.open);
  const rng = Math.max(b.high - b.low, 1e-6);
  const bodyRatio = body / rng;
  const upperSh = b.high - Math.max(b.open, b.close);
  const lowerSh = Math.min(b.open, b.close) - b.low;
  const bull = b.close > b.open;
  const bear = b.close < b.open;
  let score = 0;
  const patterns = [];

  if (body > 0 && bodyRatio <= maxBodyRatio) {
    if (lowerSh >= shadowRatio * body && upperSh <= body) {
      score += 1; patterns.push('Hammer');
    } else if (upperSh >= shadowRatio * body && lowerSh <= body) {
      if (i >= 3 && bars[i].close < bars[i - 3].close) {
        score += 1; patterns.push('Inverted Hammer');
      } else if (i >= 3 && bars[i].close > bars[i - 3].close) {
        score -= 1; patterns.push('Shooting Star');
      }
    }
  }

  if (i >= 1) {
    const p = bars[i - 1];
    const pBull = p.close > p.open, pBear = p.close < p.open;
    if (pBear && bull && b.open <= p.close && b.close >= p.open) { score += 1; patterns.push('Bullish Engulfing'); }
    if (pBull && bear && b.open >= p.close && b.close <= p.open) { score -= 1; patterns.push('Bearish Engulfing'); }
    if (pBear && bull && b.open > p.close && b.close < p.open) { score += 1; patterns.push('Bullish Harami'); }
    if (pBull && bear && b.open < p.close && b.close > p.open) { score -= 1; patterns.push('Bearish Harami'); }
    const pMid = 0.5 * (p.open + p.close);
    if (pBear && bull && b.open < p.low && b.close > pMid && b.close < p.open) { score += 1; patterns.push('Piercing Line'); }
    if (pBull && bear && b.open > p.high && b.close < pMid && b.close > p.open) { score -= 1; patterns.push('Dark Cloud Cover'); }
  }

  if (i >= 2) {
    const b2 = bars[i - 2], b1 = bars[i - 1];
    if (b2.close < b2.open && Math.abs(b1.close - b1.open) < maxBodyRatio * Math.abs(b2.close - b2.open) && bull && b.close > 0.5 * (b2.open + b2.close)) {
      score += 1; patterns.push('Morning Star');
    }
    if (b2.close > b2.open && Math.abs(b1.close - b1.open) < maxBodyRatio * Math.abs(b2.close - b2.open) && bear && b.close < 0.5 * (b2.open + b2.close)) {
      score -= 1; patterns.push('Evening Star');
    }
    if (b2.close > b2.open && b1.close > b1.open && bull && b2.close < b1.close && b1.close < b.close) {
      score += 1; patterns.push('Three White Soldiers');
    }
    if (b2.close < b2.open && b1.close < b1.open && bear && b2.close > b1.close && b1.close > b.close) {
      score -= 1; patterns.push('Three Black Crows');
    }
  }
  return {
    score,
    patterns,
    date: b.date,
    metrics: {
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      bodyPct: Number((bodyRatio * 100).toFixed(1)),
      lowerShadowRatio: body > 0 ? Number((lowerSh / body).toFixed(2)) : 0,
      upperShadowRatio: body > 0 ? Number((upperSh / body).toFixed(2)) : 0,
    },
  };
}

function evaluateCandlestickWindow(bars, lookback, shadowRatio, maxBodyRatio) {
  const n = bars.length;
  const win = Math.min(Math.max(1, Math.round(lookback)), 5, n);
  let best = scoreSingleBar(bars, n - 1, shadowRatio, maxBodyRatio);
  for (let offset = 1; offset < win; offset++) {
    const cand = scoreSingleBar(bars, n - 1 - offset, shadowRatio, maxBodyRatio);
    if (cand.score > best.score) best = cand;
  }
  return best;
}

function addDaysIso(dateObj, days) {
  return new Date(dateObj.getTime() + days * MS_PER_DAY).toISOString().slice(0, 10);
}

async function fetchYahooChart(ticker) {
  const cached = CHART_CACHE.get(ticker);
  if (cached && Date.now() - cached.ts < CHART_CACHE_TTL_MS) {
    return cached.data;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = nowSec - 430 * 86400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?period1=${startSec}&period2=${nowSec}&interval=1d&events=div,split,earn`;
  const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!resp.ok) throw new Error(`Yahoo chart HTTP ${resp.status}`);
  const json = await resp.json();
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error('No chart data returned');

  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i] ?? 0;
    if (o == null || h == null || l == null || c == null) continue;
    bars.push({
      date: new Date(ts[i] * 1000).toISOString().slice(0, 10),
      open: Number(o), high: Number(h), low: Number(l), close: Number(c), volume: Number(v),
    });
  }

  const earnDates = [];
  const earnObj = result.events?.earnings || {};
  for (const ev of Object.values(earnObj)) {
    if (ev?.date) earnDates.push(new Date(ev.date * 1000).toISOString().slice(0, 10));
  }
  const payload = { bars, earnDates };
  CHART_CACHE.set(ticker, { ts: Date.now(), data: payload });
  return payload;
}

async function fetchYahooOptionChain(ticker, targetDte, targetStrike) {
  try {
    const cacheKey = `${ticker}:${Math.round(targetDte)}`;
    let chainEntry = CHAIN_CACHE.get(cacheKey);
    const nowMs = Date.now();

    if (!chainEntry || nowMs - chainEntry.ts >= CHAIN_CACHE_TTL_MS) {
      const baseUrl = `https://query1.finance.yahoo.com/v7/finance/options/${encodeURIComponent(ticker)}`;
      const r1 = await fetch(baseUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r1.ok) return null;
      const j1 = await r1.json();
      const expiries = j1?.optionChain?.result?.[0]?.expirationDates || [];
      if (!expiries.length) return null;

      let bestExp = expiries[0];
      let bestDiff = Infinity;
      for (const expSec of expiries) {
        const dte = Math.round((expSec * 1000 - nowMs) / MS_PER_DAY);
        const diff = Math.abs(dte - targetDte);
        if (dte >= 14 && diff < bestDiff) {
          bestDiff = diff;
          bestExp = expSec;
        }
      }

      const r2 = await fetch(`${baseUrl}?date=${bestExp}`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r2.ok) return null;
      const j2 = await r2.json();
      const puts = j2?.optionChain?.result?.[0]?.options?.[0]?.puts || [];
      if (!puts.length) return null;

      const sortedPuts = [...puts]
        .filter((p) => Number(p.strike) > 0)
        .sort((a, b) => Number(a.strike) - Number(b.strike));
      if (!sortedPuts.length) return null;

      const availableExpiries = expiries
        .map((expSec) => {
          const dte = Math.round((expSec * 1000 - nowMs) / MS_PER_DAY);
          return { date: new Date(expSec * 1000).toISOString().slice(0, 10), dte };
        })
        .filter((e) => e.dte >= 7)
        .slice(0, 8);

      chainEntry = { ts: nowMs, bestExp, sortedPuts, availableExpiries };
      CHAIN_CACHE.set(cacheKey, chainEntry);
    }

    const { bestExp, sortedPuts, availableExpiries } = chainEntry;
    let closestIdx = 0;
    let minKDiff = Infinity;
    for (let i = 0; i < sortedPuts.length; i++) {
      const diff = Math.abs(Number(sortedPuts[i].strike) - targetStrike);
      if (diff < minKDiff) {
        minKDiff = diff;
        closestIdx = i;
      }
    }
    const closest = sortedPuts[closestIdx];

    // Infer the real observed strike increment around the matched strike
    const localDiffs = [];
    for (let i = Math.max(1, closestIdx - 2); i <= Math.min(sortedPuts.length - 1, closestIdx + 2); i++) {
      const d = Number((Number(sortedPuts[i].strike) - Number(sortedPuts[i - 1].strike)).toFixed(2));
      if (d > 0) localDiffs.push(d);
    }
    let observedStep = null;
    if (localDiffs.length) {
      observedStep = Math.min(...localDiffs);
      STRIKE_STEP_CACHE.set(ticker, observedStep);
    }

    const nearbyStrikes = sortedPuts
      .slice(Math.max(0, closestIdx - 2), Math.min(sortedPuts.length, closestIdx + 3))
      .map((p) => ({
        strike: Number(p.strike),
        bid: Number(p.bid || 0),
        ask: Number(p.ask || 0),
        oi: Number(p.openInterest || 0),
      }));

    const bid = Number(closest.bid || 0);
    const ask = Number(closest.ask || 0);
    const mid = bid > 0 && ask > 0 ? 0.5 * (bid + ask) : Number(closest.lastPrice || 0);
    const spreadPct = mid > 0 && ask >= bid ? ((ask - bid) / mid) * 100 : 100;
    const oi = Number(closest.openInterest || 0);
    const iv = Number(closest.impliedVolatility || 0);
    const actualDte = Math.max(1, Math.round((bestExp * 1000 - nowMs) / MS_PER_DAY));
    const expiryDate = new Date(bestExp * 1000).toISOString().slice(0, 10);
    const expDow = new Date(expiryDate + 'T00:00:00Z').getUTCDay();
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    return {
      strike: Number(closest.strike),
      expiryDate,
      actualDte,
      weekday: dayNames[expDow] || 'Fri',
      isMonthly: isThirdFridayOfMonth(expiryDate),
      strikeStep: observedStep,
      nearbyStrikes,
      availableExpiries,
      bid,
      ask,
      mid,
      spreadPct,
      oi,
      iv,
    };
  } catch {
    return null;
  }
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function screenTicker(ticker, params, freeCash, maxDeployableLeft, fetchChainAlways) {
  const isEtf = ETF_SET.has(ticker);
  const { bars, earnDates } = await fetchYahooChart(ticker);
  if (bars.length < 60) {
    return { ticker, isEtf, verdict: 'ERROR', gatesPassed: 0, totalGates: 5, gateChecklist: [], error: 'Insufficient price history' };
  }

  const n = bars.length;
  const last = bars[n - 1];
  const recentBars = bars.slice(Math.max(0, n - 3)).map((b) => ({
    date: b.date, open: b.open, high: b.high, low: b.low, close: b.close,
  }));
  const spot = last.close;
  const smaWin = Math.min(Math.max(20, Math.round(params.smaWindow)), n);
  const sma = bars.slice(n - smaWin).reduce((s, b) => s + b.close, 0) / smaWin;
  const smaDistPct = ((spot - sma) / sma) * 100;
  const avgDollarVol = bars.slice(Math.max(0, n - 20)).reduce((s, b) => s + b.close * b.volume, 0) / Math.min(20, n);

  let gains = 0, losses = 0;
  for (let i = n - 14; i < n; i++) {
    const diff = bars[i].close - bars[i - 1].close;
    if (diff > 0) gains += diff; else losses += -diff;
  }
  const avgG = gains / 14, avgL = losses / 14;
  const rsi14 = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);

  const logRets = [];
  for (let i = 1; i < n; i++) logRets.push(Math.log(bars[i].close / bars[i - 1].close));
  const hvSeries = [];
  for (let i = 29; i < logRets.length; i++) {
    const w = logRets.slice(i - 29, i + 1);
    const mean = w.reduce((a, b) => a + b, 0) / w.length;
    const variance = w.reduce((a, b) => a + (b - mean) ** 2, 0) / (w.length - 1);
    hvSeries.push(Math.sqrt(variance * 252));
  }
  const hv30 = hvSeries[hvSeries.length - 1] || 0.25;
  const histHv = hvSeries.slice(Math.max(0, hvSeries.length - 252)).sort((a, b) => a - b);
  const hvMed = histHv[Math.floor(histHv.length / 2)] || hv30;

  const candle = evaluateCandlestickWindow(bars, params.candleLookback, params.candleShadowRatio, params.candleMaxBodyRatio);

  const dte = Math.max(14, Math.round(params.cspDte));
  const todayIso = getEtNow().dateIso;
  const snappedExp = snapToOptionExpiry(todayIso, dte);
  const T = snappedExp.actualDte / 365;
  const effIv = hv30 * params.vrpMult;

  const dollarVolM = avgDollarVol / 1e6;
  const gateLiqPass = dollarVolM >= params.minDollarVolM;

  const stepInfo = inferOccStrikeStep(ticker, spot, dollarVolM, isEtf);
  const bsStrike = solveStrikeForDelta(spot, params.cspTargetDelta, T, RISK_FREE_RATE, effIv, 'put', stepInfo.step);
  const bsRes = bsOption(spot, bsStrike, T, RISK_FREE_RATE, effIv, 'put');

  const approxExpiry = snappedExp.expiryDate;
  const padApproxIso = addDaysIso(new Date(approxExpiry + 'T00:00:00Z'), Math.round(params.earningsPadDays));
  const preBlockingEarn = isEtf ? null : earnDates.find((d) => d >= todayIso && d <= padApproxIso) || null;

  const gateChartTrend = spot > sma;
  const gateChartRsi = rsi14 <= params.rsiMax;
  const hvFloor = hvMed * params.hvMedMult;
  const gateChartVol = hv30 >= hvFloor;
  const gateChartCandle = candle.score >= params.minCandleScore;
  const gateChartPass = gateChartTrend && gateChartRsi && gateChartVol && gateChartCandle;
  const gateChartSubPassed = [gateChartTrend, gateChartRsi, gateChartVol, gateChartCandle].filter(Boolean).length;

  const chartFailedList = [
    !gateChartTrend ? `Trend (< SMA${smaWin})` : null,
    !gateChartRsi ? `RSI ${rsi14.toFixed(1)} > ${params.rsiMax}` : null,
    !gateChartVol ? `HV ${(hv30 * 100).toFixed(1)}% < ${(hvFloor * 100).toFixed(1)}%` : null,
    !gateChartCandle ? `Candle ${candle.score >= 0 ? '+' : ''}${candle.score} < +${params.minCandleScore}` : null,
  ].filter(Boolean);

  const chartChecks = {
    passedCount: gateChartSubPassed,
    totalCount: 4,
    allPass: gateChartPass,
    failedList: chartFailedList,
    trend: { pass: gateChartTrend, smaWindow: smaWin, spot, sma, distPct: smaDistPct },
    rsi: { pass: gateChartRsi, actual: rsi14, max: params.rsiMax },
    vol: { pass: gateChartVol, actualPct: hv30 * 100, floorPct: hvFloor * 100, mult: params.hvMedMult },
    candle: { pass: gateChartCandle, actual: candle.score, min: params.minCandleScore },
  };

  const estCollateral = bsStrike * CONTRACT_MULTIPLIER;
  const preCollateralOk = estCollateral <= freeCash && estCollateral <= maxDeployableLeft;

  // For large universes (>25 tickers), fetch live option chain on promising candidates to stay fast & avoid Yahoo throttling
  const shouldFetchLiveChain = fetchChainAlways || (gateLiqPass && !preBlockingEarn && gateChartPass && preCollateralOk);
  const liveOpt = shouldFetchLiveChain ? await fetchYahooOptionChain(ticker, dte, bsStrike) : null;

  const recStrike = liveOpt ? liveOpt.strike : bsStrike;
  const recDte = liveOpt ? liveOpt.actualDte : snappedExp.actualDte;
  const recExpiry = liveOpt ? liveOpt.expiryDate : approxExpiry;
  const recCredit = liveOpt && liveOpt.mid > 0 ? liveOpt.mid * CONTRACT_MULTIPLIER : bsRes.price * CONTRACT_MULTIPLIER;
  const collateral = recStrike * CONTRACT_MULTIPLIER;
  const contractSource = liveOpt ? 'LIVE_CHAIN' : 'ESTIMATE';
  const strikeStep = liveOpt?.strikeStep || stepInfo.step;
  const strikeStepSource = liveOpt?.strikeStep ? 'live-chain' : stepInfo.source;
  const expiryMeta = liveOpt
    ? {
        expiryDate: liveOpt.expiryDate,
        actualDte: liveOpt.actualDte,
        weekday: liveOpt.weekday,
        isHolidayAdjusted: liveOpt.weekday === 'Thu',
        holidayName: liveOpt.weekday === 'Thu' ? 'Friday US Market Holiday' : null,
        isMonthly: liveOpt.isMonthly,
      }
    : snappedExp;

  const padExpiryIso = addDaysIso(new Date(recExpiry + 'T00:00:00Z'), Math.round(params.earningsPadDays));
  const blockingEarn = isEtf ? null : earnDates.find((d) => d >= todayIso && d <= padExpiryIso) || null;
  const gateEarnPass = !blockingEarn;

  const expDayNote = expiryMeta.isHolidayAdjusted
    ? `${recExpiry} (${expiryMeta.weekday} — Friday holiday adjusted)`
    : `${recExpiry} (${expiryMeta.weekday}${expiryMeta.isMonthly ? ' Monthly' : ' Weekly'})`;

  let gateChainPass = true;
  let gateChainSummary = shouldFetchLiveChain
    ? `Estimated ${expDayNote} $${recStrike.toFixed(2).replace(/\.00$/, '')}P (${recDte}d, $${strikeStep} OCC step — live option chain unavailable). Est. credit $${recCredit.toFixed(0)}.`
    : `Estimated ${expDayNote} $${recStrike.toFixed(2).replace(/\.00$/, '')}P (${recDte}d, $${strikeStep} OCC step — click "Verify Chain" to check live listed strikes). Est. credit $${recCredit.toFixed(0)}.`;
  if (liveOpt) {
    const oiOk = liveOpt.oi >= params.minOpenInterest;
    const spOk = liveOpt.spreadPct <= params.maxSpreadPct;
    gateChainPass = oiOk && spOk;
    gateChainSummary = `Live Listed ${expDayNote} $${recStrike.toFixed(2).replace(/\.00$/, '')}P ($${strikeStep} chain step): Bid/Ask $${liveOpt.bid.toFixed(2)}/$${liveOpt.ask.toFixed(2)} (Spread ${liveOpt.spreadPct.toFixed(1)}% vs max ${params.maxSpreadPct}%), OI ${liveOpt.oi.toLocaleString()} (min ${params.minOpenInterest}).`;
  }

  const availBudget = Math.max(0, Math.min(freeCash, maxDeployableLeft));
  const gateCashPass = collateral <= freeCash && collateral <= maxDeployableLeft;

  const gateChecklist = [
    {
      id: 'Liq',
      name: 'Liquidity',
      skill: 'valuation-model / execution-model',
      pass: gateLiqPass,
      summary: gateLiqPass
        ? `Passed — 20-day avg dollar volume is $${dollarVolM.toFixed(0)}M/day (above $${params.minDollarVolM}M floor). ${isEtf ? 'Liquid broad/sector ETF.' : 'Liquid large-cap equity.'}`
        : `Failed — 20-day avg dollar volume is $${dollarVolM.toFixed(1)}M/day, below your $${params.minDollarVolM}M/day minimum.`,
    },
    {
      id: 'Earn',
      name: 'Earnings',
      skill: 'earnings-revision',
      pass: gateEarnPass,
      summary: isEtf
        ? `Passed — ${ticker} is an ETF, so there is zero single-company earnings gap risk through ${padExpiryIso}.`
        : (gateEarnPass
          ? `Passed — No earnings announcement between ${todayIso} and ${padExpiryIso} (expiry + ${params.earningsPadDays}d buffer).`
          : `Blocked — Earnings on ${blockingEarn} falls inside ${recExpiry} (+${params.earningsPadDays}d). Wait until post-earnings to avoid overnight gap risk.`),
    },
    {
      id: 'Chart',
      name: `Chart & Vol (${gateChartSubPassed}/4)`,
      skill: 'candlestick / options-advanced',
      pass: gateChartPass,
      subChecks: [
        { label: `Trend (> SMA${smaWin})`, pass: gateChartTrend, detail: `$${spot.toFixed(2)} vs $${sma.toFixed(2)} (${smaDistPct >= 0 ? '+' : ''}${smaDistPct.toFixed(1)}%)` },
        { label: `Pullback (RSI <= ${params.rsiMax})`, pass: gateChartRsi, detail: `RSI(14) = ${rsi14.toFixed(1)} ${gateChartRsi ? '≤' : '>'} ${params.rsiMax}` },
        { label: `Vol (>= ${params.hvMedMult}x med)`, pass: gateChartVol, detail: `HV30 ${(hv30 * 100).toFixed(1)}% vs ${(hvFloor * 100).toFixed(1)}% floor` },
        { label: `Candle (>= +${params.minCandleScore})`, pass: gateChartCandle, detail: `Score ${candle.score >= 0 ? '+' : ''}${candle.score} (${candle.patterns.join(', ') || 'No reversal pattern'}) on ${candle.date}; body ${candle.metrics.bodyPct}%, lower wick ${candle.metrics.lowerShadowRatio}x` },
      ],
      summary: gateChartPass
        ? `Passed all 4/4 sub-checks — Spot > SMA${smaWin}, RSI ${rsi14.toFixed(1)} ≤ ${params.rsiMax}, HV ${(hv30 * 100).toFixed(1)}% ≥ ${(hvFloor * 100).toFixed(1)}%, and Candle ${candle.score >= 0 ? '+' : ''}${candle.score} ≥ +${params.minCandleScore}.`
        : `Failed (${gateChartSubPassed}/4 passed) — Missing: ${chartFailedList.join('; ')}.`,
    },
    {
      id: 'Chain',
      name: 'Option Chain',
      skill: 'options-strategy / options-advanced',
      pass: gateChainPass,
      summary: `${gateChainPass ? 'Passed' : 'Failed'} — ${gateChainSummary}`,
    },
    {
      id: 'Cash',
      name: 'Collateral',
      skill: 'options-advanced / correlation-regime',
      pass: gateCashPass,
      summary: gateCashPass
        ? `Passed — Required collateral $${collateral.toLocaleString()} (100 × $${recStrike.toFixed(2).replace(/\.00$/, '')}) fits within your $${Math.round(availBudget).toLocaleString()} zero-margin budget.`
        : `Failed — Required collateral $${collateral.toLocaleString()} exceeds your $${Math.round(availBudget).toLocaleString()} zero-margin budget (no margin allowed).`,
    },
  ];

  const gatesPassed = gateChecklist.filter((g) => g.pass).length;
  const isOwned = (params.ownedTickers || []).includes(ticker);

  let verdict = 'WATCH';
  let verdictReason = chartFailedList.length
    ? `Passed ${gatesPassed}/5 gates — Chart blocked by: ${chartFailedList.join(', ')}.`
    : `Passed ${gatesPassed}/5 gates — waiting for remaining trigger(s).`;
  if (isOwned) {
    verdict = 'HOLDING (SELL CC)';
    verdictReason = 'You hold assigned shares — manage via Covered Call above adjusted cost basis.';
  } else if (!gateCashPass) {
    verdict = 'EXCEEDS COLLATERAL';
    verdictReason = `Strike notional ($${collateral.toLocaleString()}) exceeds available zero-margin budget ($${Math.round(availBudget).toLocaleString()}).`;
  } else if (!gateEarnPass) {
    verdict = 'EARNINGS BLOCKED';
    verdictReason = `Earnings on ${blockingEarn} falls inside the option expiration window.`;
  } else if (!gateChartTrend) {
    verdict = 'DOWNTREND';
    verdictReason = `Price ($${spot.toFixed(2)}) is below SMA${smaWin} ($${sma.toFixed(2)}) — avoid catching falling knives.`;
  } else if (!gateLiqPass || !gateChainPass) {
    verdict = 'LOW LIQUIDITY';
    verdictReason = 'Underlying dollar volume, Open Interest, or bid-ask spread missed your liquidity thresholds.';
  } else if (gatesPassed === 5) {
    verdict = 'OPEN CSP';
    verdictReason = `All 5/5 gates passed! Trend > SMA${smaWin}, RSI ${rsi14.toFixed(1)} ≤ ${params.rsiMax}, HV ${(hv30 * 100).toFixed(1)}% ≥ ${(hvFloor * 100).toFixed(1)}%, Candle +${candle.score}.`;
  }

  const annualizedRoc = collateral > 0 ? (recCredit / collateral) * (365 / recDte) * 100 : 0;

  return {
    ticker, isEtf, asOf: last.date, spot, sma, smaDistPct, rsi14,
    hv30: hv30 * 100, hvMed: hvMed * 100, dollarVolM,
    candleScore: candle.score, candlePatterns: candle.patterns, candleDate: candle.date, candleMetrics: candle.metrics,
    recentBars,
    chartChecks,
    blockingEarn, recStrike, recDte, recExpiry, expiryMeta,
    contractSource, strikeStep, strikeStepSource,
    estDelta: bsRes.delta, recCredit, collateral, annualizedRoc, liveOpt,
    gatesPassed,
    totalGates: 5,
    gateChecklist,
    verdict,
    verdictReason,
    rationale: gateChecklist.map((g) => `${g.name}: ${g.summary}`).join(' | '),
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 524288) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

async function sendResendEmail(toEmail, subject, htmlBody) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    return {
      sent: false,
      needsConfig: true,
      reason: 'Outbound email delivery is not connected yet. Connect a free Resend API key (stored securely in Cloud Secret Manager) to send real emails directly to your inbox.',
    };
  }
  const fromAddr = process.env.ALERT_FROM_EMAIL || 'Wheel Cockpit <onboarding@resend.dev>';
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: fromAddr, to: [toEmail], subject, html: htmlBody }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    return { sent: false, needsConfig: false, reason: data?.message || `Email API HTTP ${resp.status}` };
  }
  return { sent: true, id: data?.id };
}

function buildAlertEmailHtml(summary, openSignals, watchSignals) {
  const rows = openSignals.map((r) => `
    <tr>
      <td style="padding:8px;border:1px solid #ddd;"><strong>${r.ticker}</strong></td>
      <td style="padding:8px;border:1px solid #ddd;color:#059669;"><strong>OPEN CSP (${r.gatesPassed}/5)</strong></td>
      <td style="padding:8px;border:1px solid #ddd;">$${r.spot.toFixed(2)}</td>
      <td style="padding:8px;border:1px solid #ddd;">$${r.recStrike.toFixed(1)}P (${r.recExpiry})</td>
      <td style="padding:8px;border:1px solid #ddd;">$${r.recCredit.toFixed(0)} (${r.annualizedRoc.toFixed(1)}% ann.)</td>
      <td style="padding:8px;border:1px solid #ddd;">$${r.collateral.toLocaleString()}</td>
    </tr>
  `).join('');

  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:720px;">
      <h2>Wheel Cockpit — Entry Signal Digest</h2>
      <p>Deployable Zero-Margin Budget: <strong>$${Math.round(summary.maxDeployableLeft).toLocaleString()}</strong> | Open CSP Signals: <strong>${openSignals.length}</strong></p>
      ${openSignals.length
        ? `<table style="border-collapse:collapse;width:100%;font-size:13px;">
            <thead><tr style="background:#f3f4f6;">
              <th style="padding:8px;border:1px solid #ddd;">Ticker</th>
              <th style="padding:8px;border:1px solid #ddd;">Verdict</th>
              <th style="padding:8px;border:1px solid #ddd;">Spot</th>
              <th style="padding:8px;border:1px solid #ddd;">Contract</th>
              <th style="padding:8px;border:1px solid #ddd;">Credit / ROC</th>
              <th style="padding:8px;border:1px solid #ddd;">Collateral</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table>`
        : `<p>No tickers passed all 5/5 gates right now (${watchSignals.length} on Watchlist). Keep idle cash earning yield and wait for clean pullback entries.</p>`
      }
      <p style="font-size:12px;color:#666;margin-top:16px;">Verify live bid-ask spreads and confirmed earnings dates before placing limit orders at mid-price.</p>
    </div>
  `;
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && (urlPath === '/favicon.ico' || urlPath === '/favicon.svg')) {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
    return res.end(FAVICON_SVG);
  }

  if (req.method === 'GET' && urlPath === '/api/health') {
    const et = getEtNow();
    const tradingStatus = checkUsTradingDay(et.dateIso);
    return sendJson(res, 200, {
      ok: true,
      emailDeliveryConfigured: Boolean(process.env.RESEND_API_KEY),
      etDate: et.dateIso,
      isTradingDay: tradingStatus.isTradingDay,
      tradingDayReason: tradingStatus.reason,
      nextTradingDay: tradingStatus.isTradingDay ? et.dateIso : nextUsTradingDay(et.dateIso),
      timestamp: new Date().toISOString(),
    });
  }

  if (req.method === 'GET' && urlPath === '/api/option-chain') {
    try {
      const qs = new URL(req.url, 'http://localhost').searchParams;
      const ticker = String(qs.get('ticker') || '').trim().toUpperCase();
      if (!/^[A-Z0-9.-]{1,10}$/.test(ticker)) {
        return sendJson(res, 400, { error: 'Invalid ticker symbol.' });
      }
      const dte = Math.min(90, Math.max(14, Number(qs.get('dte')) || 35));
      const strike = Math.max(0.5, Number(qs.get('strike')) || 50);
      const liveOpt = await fetchYahooOptionChain(ticker, dte, strike);
      if (!liveOpt) {
        const et = getEtNow();
        return sendJson(res, 200, {
          ok: true,
          found: false,
          ticker,
          fallbackExpiry: snapToOptionExpiry(et.dateIso, dte),
          message: 'Live Yahoo Finance option chain unavailable right now — using Friday/holiday-adjusted OCC estimate.',
        });
      }
      return sendJson(res, 200, { ok: true, found: true, ticker, liveOpt });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : 'Option chain lookup failed' });
    }
  }

  if (req.method === 'GET' && urlPath === '/firebase-applet-config.json') {
    const cfgPath = path.join(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return fs.createReadStream(cfgPath).pipe(res);
    }
    if (process.env.FIREBASE_APPLET_CONFIG_JSON) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(process.env.FIREBASE_APPLET_CONFIG_JSON);
    }
    return sendJson(res, 404, { error: 'Firebase config not yet provisioned' });
  }

  if (req.method === 'POST' && (urlPath === '/api/screen' || urlPath === '/api/alerts/dispatch')) {
    try {
      const body = await readJsonBody(req);
      const et = getEtNow();
      const tradingStatus = checkUsTradingDay(et.dateIso);
      const tradingDaysOnly = body?.params?.alertTradingDaysOnly !== false;
      const isManual = Boolean(body?.manual);

      // On scheduled alert dispatches, enforce US Trading-Day filter
      if (urlPath === '/api/alerts/dispatch' && tradingDaysOnly && !isManual && !tradingStatus.isTradingDay) {
        return sendJson(res, 200, {
          skipped: true,
          reason: `Skipped scheduled feed: ${et.dateIso} is not a US trading day (${tradingStatus.reason}). Next trading day: ${nextUsTradingDay(et.dateIso)}.`,
          etDate: et.dateIso,
          isTradingDay: false,
        });
      }

      const rawTickers = Array.isArray(body?.tickers) ? body.tickers : [];
      const tickers = [...new Set(rawTickers.map((t) => String(t).trim().toUpperCase()).filter((t) => /^[A-Z0-9.-]{1,10}$/.test(t)))].slice(0, 260);
      if (!tickers.length) return sendJson(res, 400, { error: 'Provide at least one valid ticker symbol.' });

      const p = body?.params || {};
      const params = {
        capital: Math.max(1000, Number(p.capital) || 25000),
        cashBufferPct: Math.min(80, Math.max(0, Number(p.cashBufferPct) ?? 15)),
        cspTargetDelta: Math.min(-0.05, Math.max(-0.45, Number(p.cspTargetDelta) || -0.28)),
        cspDte: Math.min(90, Math.max(14, Number(p.cspDte) || 35)),
        ccTargetDelta: Math.min(0.45, Math.max(0.10, Number(p.ccTargetDelta) || 0.28)),
        ccDte: Math.min(60, Math.max(14, Number(p.ccDte) || 30)),
        smaWindow: Math.min(250, Math.max(20, Number(p.smaWindow) || 200)),
        rsiMax: Math.min(80, Math.max(15, Number(p.rsiMax) || 50)),
        hvMedMult: Math.min(2.0, Math.max(0.5, Number(p.hvMedMult) || 0.90)),
        minCandleScore: Math.min(3, Math.max(0, Number(p.minCandleScore) ?? 1)),
        candleShadowRatio: Math.min(4.0, Math.max(1.0, Number(p.candleShadowRatio) || 2.0)),
        candleMaxBodyRatio: Math.min(0.60, Math.max(0.10, Number(p.candleMaxBodyRatio) || 0.35)),
        candleLookback: Math.min(5, Math.max(1, Number(p.candleLookback) || 1)),
        earningsPadDays: Math.min(14, Math.max(0, Number(p.earningsPadDays) ?? 2)),
        minOpenInterest: Math.max(0, Number(p.minOpenInterest) ?? 500),
        maxSpreadPct: Math.max(0.5, Number(p.maxSpreadPct) ?? 5),
        minDollarVolM: Math.max(1, Number(p.minDollarVolM) ?? 50),
        vrpMult: Math.min(1.5, Math.max(0.8, Number(p.vrpMult) || 1.10)),
        lockedCollateral: Math.max(0, Number(p.lockedCollateral) || 0),
        ownedTickers: Array.isArray(p.ownedTickers) ? p.ownedTickers.map((t) => String(t).toUpperCase()) : [],
      };

      const maxDeployable = params.capital * (1 - params.cashBufferPct / 100);
      const freeCash = Math.max(0, params.capital - params.lockedCollateral);
      const maxDeployableLeft = Math.max(0, maxDeployable - params.lockedCollateral);
      const fetchChainAlways = tickers.length <= 25;

      const results = await mapWithConcurrency(tickers, 12, (t) =>
        screenTicker(t, params, freeCash, maxDeployableLeft, fetchChainAlways).catch((err) => ({
          ticker: t, isEtf: ETF_SET.has(t), verdict: 'ERROR', gatesPassed: 0, totalGates: 5, gateChecklist: [],
          error: err instanceof Error ? err.message : String(err),
        }))
      );

      const rank = { 'OPEN CSP': 0, 'HOLDING (SELL CC)': 1, 'WATCH': 2, 'LOW LIQUIDITY': 3, 'EARNINGS BLOCKED': 4, 'DOWNTREND': 5, 'EXCEEDS COLLATERAL': 6, 'ERROR': 7 };
      results.sort((a, b) => {
        const rd = (rank[a.verdict] ?? 9) - (rank[b.verdict] ?? 9);
        if (rd !== 0) return rd;
        return (b.gatesPassed || 0) - (a.gatesPassed || 0);
      });

      const summary = {
        capital: params.capital,
        lockedCollateral: params.lockedCollateral,
        freeCash,
        maxDeployable,
        maxDeployableLeft,
        totalScreened: results.length,
        openSignals: results.filter((r) => r.verdict === 'OPEN CSP').length,
        watchSignals: results.filter((r) => r.verdict === 'WATCH').length,
        emailDeliveryConfigured: Boolean(process.env.RESEND_API_KEY),
        etDate: et.dateIso,
        isTradingDay: tradingStatus.isTradingDay,
        tradingDayReason: tradingStatus.reason,
        nextTradingDay: tradingStatus.isTradingDay ? et.dateIso : nextUsTradingDay(et.dateIso),
      };

      if (urlPath === '/api/alerts/dispatch') {
        const toEmail = String(body?.email || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
          return sendJson(res, 400, { error: 'Valid recipient email is required.' });
        }
        const openSignals = results.filter((r) => r.verdict === 'OPEN CSP');
        const watchSignals = results.filter((r) => r.verdict === 'WATCH');
        const subject = openSignals.length
          ? `[Wheel Cockpit] ${openSignals.length} OPEN CSP Signal(s): ${openSignals.slice(0, 6).map((x) => x.ticker).join(', ')}`
          : `[Wheel Cockpit] Scan Complete (${et.dateIso}) — 0 Open Signals`;
        const html = buildAlertEmailHtml(summary, openSignals, watchSignals);
        const delivery = await sendResendEmail(toEmail, subject, html);
        return sendJson(res, 200, {
          screenedAt: new Date().toISOString(),
          summary,
          delivery,
          previewSubject: subject,
          openSignalsCount: openSignals.length,
          openTickers: openSignals.map((r) => ({
            ticker: r.ticker, strike: r.recStrike, expiry: r.recExpiry, credit: r.recCredit, collateral: r.collateral,
          })),
        });
      }

      return sendJson(res, 200, { screenedAt: new Date().toISOString(), summary, results });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : 'Screening failed' });
    }
  }

  if (req.method === 'POST' && urlPath === '/api/cron/scan') {
    try {
      // Verify Google OIDC Bearer token sent by Cloud Scheduler
      const authHeader = String(req.headers.authorization || '');
      if (!authHeader.startsWith('Bearer ')) {
        return sendJson(res, 401, { error: 'Missing OIDC bearer token' });
      }
      const idToken = authHeader.slice(7).trim();
      const tiResp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
      if (!tiResp.ok) return sendJson(res, 401, { error: 'Invalid OIDC token' });
      const claims = await tiResp.json();
      const expectedSa = process.env.SCHEDULER_SA_EMAIL || '';
      if (!expectedSa) {
        return sendJson(res, 500, { error: 'SCHEDULER_SA_EMAIL environment variable is not configured' });
      }
      if (claims.email !== expectedSa || String(claims.email_verified) !== 'true') {
        return sendJson(res, 403, { error: 'Unauthorized scheduler caller' });
      }

      const et = getEtNow();
      const tradingStatus = checkUsTradingDay(et.dateIso);
      if (!tradingStatus.isTradingDay) {
        return sendJson(res, 200, {
          skipped: true,
          reason: `US Market Closed (${tradingStatus.reason}) on ${et.dateIso}. Next trading day: ${nextUsTradingDay(et.dateIso)}.`,
        });
      }

      // Read user configs & open positions from Firestore via Cloud Run Metadata OAuth token
      const configs = [];
      const positionsByOwner = new Map();
      const projectId = process.env.GCP_PROJECT_ID || '';
      const dbId = process.env.FIRESTORE_DB_ID || 'wheel-cockpit-db';
      try {
        const metaResp = projectId
          ? await fetch(
              'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
              { headers: { 'Metadata-Flavor': 'Google' } }
            )
          : null;
        if (metaResp && metaResp.ok) {
          const { access_token: token } = await metaResp.json();
          const fsBase = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents`;

          const parseFsVal = (v) => {
            if (!v) return undefined;
            if ('stringValue' in v) return v.stringValue;
            if ('booleanValue' in v) return Boolean(v.booleanValue);
            if ('integerValue' in v) return Number(v.integerValue);
            if ('doubleValue' in v) return Number(v.doubleValue);
            if ('arrayValue' in v) return (v.arrayValue.values || []).map(parseFsVal);
            return undefined;
          };
          const parseDoc = (d) => {
            const out = {};
            for (const [k, v] of Object.entries(d.fields || {})) out[k] = parseFsVal(v);
            return out;
          };

          const [cfgR, posR] = await Promise.all([
            fetch(`${fsBase}/wheelConfigs?pageSize=50`, { headers: { Authorization: `Bearer ${token}` } }),
            fetch(`${fsBase}/wheelPositions?pageSize=200`, { headers: { Authorization: `Bearer ${token}` } }),
          ]);
          if (posR.ok) {
            const pj = await posR.json();
            for (const d of pj.documents || []) {
              const p = parseDoc(d);
              if (p.status === 'OPEN' && p.ownerId) {
                if (!positionsByOwner.has(p.ownerId)) positionsByOwner.set(p.ownerId, []);
                positionsByOwner.get(p.ownerId).push(p);
              }
            }
          }
          if (cfgR.ok) {
            const cj = await cfgR.json();
            for (const d of cj.documents || []) configs.push(parseDoc(d));
          }
        }
      } catch (e) {
        console.warn('Firestore config fetch fallback:', e);
      }

      // Fallback to default universe + owner email if no saved config exists yet
      if (!configs.length && process.env.DEFAULT_ALERT_EMAIL) {
        configs.push({
          ownerId: 'default',
          tickers: SP200_QQQ_TICKERS,
          capital: 25000,
          cashBufferPct: 15,
          cspTargetDelta: -0.28,
          cspDte: 35,
          smaWindow: 200,
          rsiMax: 50,
          hvMedMult: 0.90,
          minCandleScore: 1,
          candleShadowRatio: 2.0,
          candleMaxBodyRatio: 0.35,
          candleLookback: 1,
          earningsPadDays: 2,
          minOpenInterest: 500,
          maxSpreadPct: 5,
          minDollarVolM: 50,
          vrpMult: 1.10,
          alertEnabled: true,
          alertEmail: process.env.DEFAULT_ALERT_EMAIL,
          alertTradingDaysOnly: true,
        });
      }

      const reports = [];
      for (const cfg of configs) {
        if (cfg.alertEnabled === false) continue;
        const toEmail = String(cfg.alertEmail || process.env.DEFAULT_ALERT_EMAIL || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) continue;

        const openPos = positionsByOwner.get(cfg.ownerId) || [];
        const lockedCollateral = openPos.reduce((s, x) => s + Number(x.collateral || 0), 0);
        const ownedTickers = openPos.filter((x) => x.legType === 'SHARES' || x.legType === 'CC').map((x) => x.ticker);

        const tickers = (Array.isArray(cfg.tickers) && cfg.tickers.length ? cfg.tickers : SP200_QQQ_TICKERS).slice(0, 260);
        const params = {
          capital: Number(cfg.capital) || 25000,
          cashBufferPct: Number(cfg.cashBufferPct) ?? 15,
          cspTargetDelta: Number(cfg.cspTargetDelta) || -0.28,
          cspDte: Number(cfg.cspDte) || 35,
          smaWindow: Number(cfg.smaWindow) || 200,
          rsiMax: Number(cfg.rsiMax) || 50,
          hvMedMult: Number(cfg.hvMedMult) || 0.90,
          minCandleScore: Number(cfg.minCandleScore) ?? 1,
          candleShadowRatio: Number(cfg.candleShadowRatio) || 2.0,
          candleMaxBodyRatio: Number(cfg.candleMaxBodyRatio) || 0.35,
          candleLookback: Number(cfg.candleLookback) || 1,
          earningsPadDays: Number(cfg.earningsPadDays) ?? 2,
          minOpenInterest: Number(cfg.minOpenInterest) ?? 500,
          maxSpreadPct: Number(cfg.maxSpreadPct) ?? 5,
          minDollarVolM: Number(cfg.minDollarVolM) ?? 50,
          vrpMult: Number(cfg.vrpMult) || 1.10,
          lockedCollateral,
          ownedTickers,
        };

        const maxDeployable = params.capital * (1 - params.cashBufferPct / 100);
        const freeCash = Math.max(0, params.capital - lockedCollateral);
        const maxDeployableLeft = Math.max(0, maxDeployable - lockedCollateral);
        const results = await mapWithConcurrency(tickers, 12, (t) =>
          screenTicker(t, params, freeCash, maxDeployableLeft, tickers.length <= 25).catch((err) => ({
            ticker: t, verdict: 'ERROR', gatesPassed: 0, totalGates: 5, error: String(err),
          }))
        );
        const openSignals = results.filter((r) => r.verdict === 'OPEN CSP');
        const watchSignals = results.filter((r) => r.verdict === 'WATCH');
        const summary = { maxDeployableLeft, openSignals: openSignals.length };
        const subject = openSignals.length
          ? `[Wheel Cockpit ${et.hour}:${String(et.minute).padStart(2, '0')} ET] ${openSignals.length} OPEN CSP Signal(s): ${openSignals.slice(0, 6).map((x) => x.ticker).join(', ')}`
          : `[Wheel Cockpit ${et.hour}:${String(et.minute).padStart(2, '0')} ET] Scan Complete (${et.dateIso}) — 0 Open Signals`;
        const delivery = await sendResendEmail(toEmail, subject, buildAlertEmailHtml(summary, openSignals, watchSignals));
        reports.push({ email: toEmail, screened: results.length, openSignals: openSignals.length, delivery });
      }

      return sendJson(res, 200, { ok: true, etDate: et.dateIso, etTime: `${et.hour}:${String(et.minute).padStart(2, '0')}`, reports });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : 'Cron scan failed' });
    }
  }

  if (req.method === 'POST' && urlPath === '/api/journal/ai-remark') {
    try {
      const body = await readJsonBody(req);
      const ticker = String(body?.ticker || '').trim().toUpperCase();
      if (!/^[A-Z0-9.-]{1,10}$/.test(ticker)) {
        return sendJson(res, 400, { error: 'Valid ticker symbol is required.' });
      }
      const legType = String(body?.legType || 'CSP').toUpperCase();
      const strike = Number(body?.strike || 0);
      const expiry = String(body?.expiry || '');
      const netCredit = Number(body?.netCredit || 0);
      const contracts = Math.max(1, Number(body?.contracts || 1));

      // Reuse passed screen snapshot or fetch fresh 5-gate evaluation live
      let snap = body?.screenItem && body.screenItem.ticker === ticker ? body.screenItem : null;
      if (!snap) {
        const p = body?.params || {};
        const params = {
          capital: Math.max(1000, Number(p.capital) || 25000),
          cashBufferPct: Math.min(80, Math.max(0, Number(p.cashBufferPct) ?? 15)),
          cspTargetDelta: Math.min(-0.05, Math.max(-0.45, Number(p.cspTargetDelta) || -0.28)),
          cspDte: Math.min(90, Math.max(14, Number(p.cspDte) || 35)),
          smaWindow: Math.min(250, Math.max(20, Number(p.smaWindow) || 200)),
          rsiMax: Math.min(80, Math.max(15, Number(p.rsiMax) || 50)),
          hvMedMult: Math.min(2.0, Math.max(0.5, Number(p.hvMedMult) || 0.90)),
          minCandleScore: Math.min(3, Math.max(0, Number(p.minCandleScore) ?? 1)),
          candleShadowRatio: Math.min(4.0, Math.max(1.0, Number(p.candleShadowRatio) || 2.0)),
          candleMaxBodyRatio: Math.min(0.60, Math.max(0.10, Number(p.candleMaxBodyRatio) || 0.35)),
          candleLookback: Math.min(5, Math.max(1, Number(p.candleLookback) || 1)),
          earningsPadDays: Math.min(14, Math.max(0, Number(p.earningsPadDays) ?? 2)),
          minOpenInterest: Math.max(0, Number(p.minOpenInterest) ?? 500),
          maxSpreadPct: Math.max(0.5, Number(p.maxSpreadPct) ?? 5),
          minDollarVolM: Math.max(1, Number(p.minDollarVolM) ?? 50),
          vrpMult: Math.min(1.5, Math.max(0.8, Number(p.vrpMult) || 1.10)),
          lockedCollateral: Math.max(0, Number(p.lockedCollateral) || 0),
          ownedTickers: [],
        };
        const maxDeployable = params.capital * (1 - params.cashBufferPct / 100);
        const freeCash = Math.max(0, params.capital - params.lockedCollateral);
        const maxDeployableLeft = Math.max(0, maxDeployable - params.lockedCollateral);
        snap = await screenTicker(ticker, params, freeCash, maxDeployableLeft, true);
      }

      if (snap?.error) {
        return sendJson(res, 200, {
          ticker,
          gatesPassed: 0,
          entryDelta: 0,
          summary: `[${legType} ${ticker}] Live 5-signal lookup unavailable (${snap.error}). Strike $${strike || '?'} exp ${expiry || '?'}, credit $${netCredit.toFixed(2)}.`,
        });
      }

      const byId = Object.fromEntries((snap.gateChecklist || []).map((g) => [g.id, g]));
      const effStrike = strike || snap.recStrike;
      const effCredit = netCredit || snap.recCredit * contracts;
      const effCollat = legType === 'CC' ? 0 : effStrike * 100 * contracts;
      const effRoc = effCollat > 0 ? ((effCredit / effCollat) * 100).toFixed(2) : 'N/A';
      const patLabel = (snap.candlePatterns || []).length ? snap.candlePatterns.join(', ') : 'no reversal pattern';
      const liqFlag = byId.Liq?.pass ? 'PASS' : 'WATCH';
      const earnFlag = byId.Earn?.pass ? 'CLEAR' : `BLOCKED (${snap.blockingEarn})`;
      const chartFlag = byId.Chart?.pass ? 'ALIGNED' : 'PARTIAL';
      const chainDetail = snap.liveOpt
        ? `OI ${snap.liveOpt.oi.toLocaleString()}, spread ${snap.liveOpt.spreadPct.toFixed(1)}%`
        : 'BS theoretical pricing';
      const cashFlag = byId.Cash?.pass ? 'Zero-margin OK' : 'Exceeds buffer';

      const summary = [
        `[AI 5-Signal Brief • ${snap.gatesPassed}/5 Gates • ${snap.verdict}]`,
        `${ticker} @ $${snap.spot.toFixed(2)} (${snap.smaDistPct >= 0 ? '+' : ''}${snap.smaDistPct.toFixed(1)}% vs SMA).`,
        `1) Liq (${liqFlag}): $${snap.dollarVolM.toFixed(0)}M/d ${snap.isEtf ? 'ETF' : 'equity'}.`,
        `2) Earn (${earnFlag}): ${snap.isEtf ? 'ETF has no earnings risk' : (byId.Earn?.pass ? `clear through ${expiry || snap.recExpiry}` : `earnings ${snap.blockingEarn}`)}.`,
        `3) Chart (${chartFlag}): RSI ${snap.rsi14.toFixed(1)}, HV30 ${snap.hv30.toFixed(1)}% (med ${snap.hvMed.toFixed(1)}%), candle ${snap.candleScore >= 0 ? '+' : ''}${snap.candleScore} (${patLabel}).`,
        `4) Chain: $${effStrike} ${legType} (${expiry || snap.recExpiry}, Δ ${snap.estDelta.toFixed(2)}, ${chainDetail}).`,
        `5) Cash (${cashFlag}): $${effCredit.toFixed(0)} credit on $${effCollat.toLocaleString()} collateral (${effRoc}% raw return).`,
      ].join(' ');

      return sendJson(res, 200, {
        ticker,
        gatesPassed: snap.gatesPassed,
        entryDelta: Number(snap.estDelta.toFixed(2)),
        recStrike: snap.recStrike,
        recExpiry: snap.recExpiry,
        recCredit: Number(snap.recCredit.toFixed(2)),
        summary: summary.slice(0, 1450),
      });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : 'Failed to generate AI remark' });
    }
  }

  // Static files from public/
  const relPath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
  const targetFile = safePath.startsWith(PUBLIC_DIR) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()
    ? safePath
    : path.join(PUBLIC_DIR, 'index.html');
  const ext = path.extname(targetFile);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(targetFile).pipe(res);
});

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
server.listen(port, host, () => {
  console.log(`Wheel Cockpit running at http://localhost:${port}`);
});
