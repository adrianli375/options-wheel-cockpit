import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  collection,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  onSnapshot,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';
import {
  CORE_TICKERS,
  ETF_TICKERS,
  QQQ_TICKERS,
  SP200_QQQ_TICKERS,
  MS_PER_DAY,
  getEtNow,
  checkUsTradingDay,
  nextUsTradingDay,
} from '/market-data.js';

const DEFAULT_CONFIG = {
  tickers: [...SP200_QQQ_TICKERS],
  capital: 25000,
  cashBufferPct: 15,
  cspTargetDelta: -0.28,
  cspDte: 35,
  ccTargetDelta: 0.28,
  ccDte: 30,
  smaWindow: 200,
  rsiMax: 50,
  hvMedMult: 0.9,
  minCandleScore: 1,
  candleShadowRatio: 2.0,
  candleMaxBodyRatio: 0.35,
  candleLookback: 1,
  earningsPadDays: 2,
  minOpenInterest: 500,
  maxSpreadPct: 5,
  minDollarVolM: 50,
  vrpMult: 1.1,
  alertEnabled: true,
  alertEmail: '',
  alertPreOpen: true,
  alertPostOpen: true,
  alertTradingDaysOnly: true,
};

let auth = null;
let db = null;
let watchlist = [...DEFAULT_CONFIG.tickers];
let openPositions = [];
let lastScreenData = null;
let unsubPositions = null;
let breakdownsExpanded = false; // collapsed by default for clean 200+ row browsing
let activeFilter = 'ALL';
let screenerPage = 1;
let screenerPageSize = 25;
let lastAutoScanKey = '';

const $ = (id) => document.getElementById(id);

// --- Candlestick Visual SVG Renderers ---
function drawCandleSvg(candles, w = 64, h = 68) {
  const parts = candles.map((c) => {
    const color = c.bull ? '#10b981' : '#ef4444';
    return `
      <line x1="${c.x}" y1="${c.h}" x2="${c.x}" y2="${c.l}" stroke="${color}" stroke-width="2" stroke-linecap="round"/>
      <rect x="${c.x - 5.5}" y="${c.top}" width="11" height="${Math.max(3, c.bot - c.top)}" rx="1.5" fill="${color}"/>
    `;
  }).join('');
  return `<svg width="${w}" height="${h}" viewBox="0 0 64 68" xmlns="http://www.w3.org/2000/svg">${parts}</svg>`;
}

function drawActualBarsSvg(recentBars, w = 40, h = 40) {
  if (!Array.isArray(recentBars) || !recentBars.length) {
    return drawCandleSvg([{ x: 32, h: 16, top: 26, bot: 42, l: 52, bull: true }], w, h);
  }
  const hi = Math.max(...recentBars.map((b) => b.high));
  const lo = Math.min(...recentBars.map((b) => b.low));
  const span = Math.max(hi - lo, 1e-4);
  const mapY = (p) => 8 + ((hi - p) / span) * 52;
  const xs = recentBars.length === 1 ? [32] : recentBars.length === 2 ? [22, 42] : [14, 32, 50];
  const shapes = recentBars.map((b, idx) => {
    const bull = b.close >= b.open;
    const top = mapY(Math.max(b.open, b.close));
    const bot = mapY(Math.min(b.open, b.close));
    return { x: xs[idx], h: mapY(b.high), l: mapY(b.low), top, bot, bull };
  });
  return drawCandleSvg(shapes, w, h);
}

function getCandleGuideItems(R, Bpct) {
  const B = (Bpct / 100).toFixed(2);
  return [
    {
      name: 'Hammer', signal: '+1 Bullish', bull: true,
      layman: 'Sellers pushed price down intraday, but buyers drove it back near the top. Classic dip-bounce signal.',
      formula: `body/range <= ${B} && lower_wick >= ${R}x body && upper_wick <= body`,
      svg: drawCandleSvg([{ x: 32, h: 12, top: 14, bot: 24, l: 58, bull: true }]),
      miniSvg: drawCandleSvg([{ x: 32, h: 12, top: 14, bot: 24, l: 58, bull: true }], 40, 40),
    },
    {
      name: 'Inverted Hammer', signal: '+1 Bullish', bull: true,
      layman: 'Appears after a 3-day dip. Buyers tested higher intraday, hinting selling pressure is fading.',
      formula: `close < close[-3] && body/range <= ${B} && upper_wick >= ${R}x body`,
      svg: drawCandleSvg([{ x: 32, h: 10, top: 44, bot: 54, l: 58, bull: true }]),
      miniSvg: drawCandleSvg([{ x: 32, h: 10, top: 44, bot: 54, l: 58, bull: true }], 40, 40),
    },
    {
      name: 'Bullish Engulfing', signal: '+1 Bullish', bull: true,
      layman: 'A large green day completely swallows the previous red day — buyers overwhelmed sellers.',
      formula: 'prev_red && curr_green && open <= prev_close && close >= prev_open',
      svg: drawCandleSvg([{ x: 22, h: 22, top: 26, bot: 44, l: 48, bull: false }, { x: 42, h: 14, top: 18, bot: 50, l: 56, bull: true }]),
      miniSvg: drawCandleSvg([{ x: 22, h: 22, top: 26, bot: 44, l: 48, bull: false }, { x: 42, h: 14, top: 18, bot: 50, l: 56, bull: true }], 40, 40),
    },
    {
      name: 'Bullish Harami', signal: '+1 Bullish', bull: true,
      layman: 'A small green candle sits inside yesterday’s big red body — downward momentum is stalling.',
      formula: 'prev_red && curr_green && open > prev_close && close < prev_open',
      svg: drawCandleSvg([{ x: 22, h: 12, top: 16, bot: 54, l: 58, bull: false }, { x: 42, h: 26, top: 30, bot: 42, l: 46, bull: true }]),
      miniSvg: drawCandleSvg([{ x: 22, h: 12, top: 16, bot: 54, l: 58, bull: false }, { x: 42, h: 26, top: 30, bot: 42, l: 46, bull: true }], 40, 40),
    },
    {
      name: 'Piercing Line', signal: '+1 Bullish', bull: true,
      layman: 'Opens below yesterday’s low in panic, then rallies above the midpoint of yesterday’s red candle.',
      formula: 'prev_red && curr_green && open < prev_low && close > (prev_open+prev_close)/2',
      svg: drawCandleSvg([{ x: 22, h: 12, top: 16, bot: 46, l: 50, bull: false }, { x: 42, h: 22, top: 26, bot: 54, l: 58, bull: true }]),
      miniSvg: drawCandleSvg([{ x: 22, h: 12, top: 16, bot: 46, l: 50, bull: false }, { x: 42, h: 22, top: 26, bot: 54, l: 58, bull: true }], 40, 40),
    },
    {
      name: 'Morning Star', signal: '+1 Bullish', bull: true,
      layman: '3-day turnaround: big red day, tiny pause day, then a strong green day closing past halfway up day 1.',
      formula: `day1_red && |body2| < ${B}*|body1| && day3_green && close3 > mid(day1)`,
      svg: drawCandleSvg([{ x: 14, h: 12, top: 16, bot: 44, l: 48, bull: false }, { x: 32, h: 46, top: 50, bot: 54, l: 60, bull: true }, { x: 50, h: 18, top: 22, bot: 46, l: 50, bull: true }]),
      miniSvg: drawCandleSvg([{ x: 14, h: 12, top: 16, bot: 44, l: 48, bull: false }, { x: 32, h: 46, top: 50, bot: 54, l: 60, bull: true }, { x: 50, h: 18, top: 22, bot: 46, l: 50, bull: true }], 40, 40),
    },
    {
      name: 'Three White Soldiers', signal: '+1 Bullish', bull: true,
      layman: 'Three consecutive green days each closing higher than the last — steady buying.',
      formula: 'day1,2,3 all green && close1 < close2 < close3',
      svg: drawCandleSvg([{ x: 14, h: 40, top: 44, bot: 58, l: 62, bull: true }, { x: 32, h: 26, top: 30, bot: 46, l: 50, bull: true }, { x: 50, h: 10, top: 14, bot: 32, l: 36, bull: true }]),
      miniSvg: drawCandleSvg([{ x: 14, h: 40, top: 44, bot: 58, l: 62, bull: true }, { x: 32, h: 26, top: 30, bot: 46, l: 50, bull: true }, { x: 50, h: 10, top: 14, bot: 32, l: 36, bull: true }], 40, 40),
    },
    {
      name: 'Shooting Star', signal: '-1 Bearish', bull: false,
      layman: 'After a rally, buyers failed to hold intraday highs and closed near the bottom — caution.',
      formula: `close > close[-3] && body/range <= ${B} && upper_wick >= ${R}x body`,
      svg: drawCandleSvg([{ x: 32, h: 10, top: 44, bot: 54, l: 58, bull: false }]),
      miniSvg: drawCandleSvg([{ x: 32, h: 10, top: 44, bot: 54, l: 58, bull: false }], 40, 40),
    },
    {
      name: 'Bearish Engulfing', signal: '-1 Bearish', bull: false,
      layman: 'A large red day swallows yesterday’s green candle — sellers just took control.',
      formula: 'prev_green && curr_red && open >= prev_close && close <= prev_open',
      svg: drawCandleSvg([{ x: 22, h: 22, top: 26, bot: 44, l: 48, bull: true }, { x: 42, h: 14, top: 18, bot: 50, l: 56, bull: false }]),
      miniSvg: drawCandleSvg([{ x: 22, h: 22, top: 26, bot: 44, l: 48, bull: true }, { x: 42, h: 14, top: 18, bot: 50, l: 56, bull: false }], 40, 40),
    },
    {
      name: 'Bearish Harami', signal: '-1 Bearish', bull: false,
      layman: 'A small red candle forms inside yesterday’s large green body — rally momentum fading.',
      formula: 'prev_green && curr_red && open < prev_close && close > prev_open',
      svg: drawCandleSvg([{ x: 22, h: 12, top: 16, bot: 54, l: 58, bull: true }, { x: 42, h: 26, top: 30, bot: 42, l: 46, bull: false }]),
      miniSvg: drawCandleSvg([{ x: 22, h: 12, top: 16, bot: 54, l: 58, bull: true }, { x: 42, h: 26, top: 30, bot: 42, l: 46, bull: false }], 40, 40),
    },
    {
      name: 'Dark Cloud Cover', signal: '-1 Bearish', bull: false,
      layman: 'Opens above yesterday’s high then sells off below the midpoint of yesterday’s green candle.',
      formula: 'prev_green && curr_red && open > prev_high && close < (prev_open+prev_close)/2',
      svg: drawCandleSvg([{ x: 22, h: 22, top: 26, bot: 54, l: 58, bull: true }, { x: 42, h: 10, top: 14, bot: 44, l: 48, bull: false }]),
      miniSvg: drawCandleSvg([{ x: 22, h: 22, top: 26, bot: 54, l: 58, bull: true }, { x: 42, h: 10, top: 14, bot: 44, l: 48, bull: false }], 40, 40),
    },
    {
      name: 'Evening Star', signal: '-1 Bearish', bull: false,
      layman: '3-day topping pattern: big green day, tiny pause, then a sharp red breakdown.',
      formula: `day1_green && |body2| < ${B}*|body1| && day3_red && close3 < mid(day1)`,
      svg: drawCandleSvg([{ x: 14, h: 20, top: 24, bot: 52, l: 56, bull: true }, { x: 32, h: 10, top: 14, bot: 18, l: 22, bull: false }, { x: 50, h: 22, top: 26, bot: 50, l: 56, bull: false }]),
      miniSvg: drawCandleSvg([{ x: 14, h: 20, top: 24, bot: 52, l: 56, bull: true }, { x: 32, h: 10, top: 14, bot: 18, l: 22, bull: false }, { x: 50, h: 22, top: 26, bot: 50, l: 56, bull: false }], 40, 40),
    },
    {
      name: 'Three Black Crows', signal: '-1 Bearish', bull: false,
      layman: 'Three consecutive red days each closing lower — persistent selling pressure.',
      formula: 'day1,2,3 all red && close1 > close2 > close3',
      svg: drawCandleSvg([{ x: 14, h: 10, top: 14, bot: 32, l: 36, bull: false }, { x: 32, h: 24, top: 28, bot: 46, l: 50, bull: false }, { x: 50, h: 38, top: 42, bot: 58, l: 62, bull: false }]),
      miniSvg: drawCandleSvg([{ x: 14, h: 10, top: 14, bot: 32, l: 36, bull: false }, { x: 32, h: 24, top: 28, bot: 46, l: 50, bull: false }, { x: 50, h: 38, top: 42, bot: 58, l: 62, bull: false }], 40, 40),
    },
  ];
}

let candleGuideMap = new Map();

function updateFormulaDisplay() {
  const R = Number($('pShadowRatio').value).toFixed(1);
  const Bpct = Number($('pMaxBodyRatio').value);
  const L = Number($('pCandleLookback').value);
  const B = (Bpct / 100).toFixed(2);
  $('liveFormulaBox').innerHTML = `
    <strong>Active Candlestick Math:</strong><br/>
    • <code>body = |close - open|</code>, <code>range = high - low</code><br/>
    • <strong>Hammer (+1):</strong> <code>body/range &lt;= ${B}</code> &amp; <code>lower_wick &gt;= ${R} × body</code> &amp; <code>upper_wick &lt;= body</code><br/>
    • <strong>Engulfing (+1):</strong> <code>prev_red &amp; curr_green &amp; open &lt;= prev_close &amp; close &gt;= prev_open</code><br/>
    • <strong>Composite Score:</strong> Sum of bullish (+1) and bearish (-1) matches; takes best score over last <strong>${L}</strong> session(s).
  `;
  const items = getCandleGuideItems(R, Bpct);
  candleGuideMap = new Map(items.map((it) => [it.name, it]));
  const grid = $('candleLegendGrid');
  if (grid) {
    grid.innerHTML = items.map((item) => `
      <div class="candle-card">
        <div class="candle-svg-box">${item.svg}</div>
        <div class="candle-info">
          <h4>${item.name} <span class="pill ${item.bull ? 'pill-green' : 'pill-red'}">${item.signal}</span></h4>
          <p>${item.layman}</p>
          <span class="candle-formula">${item.formula}</span>
        </div>
      </div>
    `).join('');
  }
}

function syncSliderLabels() {
  $('valCapital').textContent = `$${Number($('pCapital').value).toLocaleString()}`;
  $('valCashBufferPct').textContent = `${Number($('pCashBufferPct').value)}%`;
  $('valCspDelta').textContent = Number($('pCspDelta').value).toFixed(2);
  $('valCspDte').textContent = `${Number($('pCspDte').value)} days`;
  $('valCcDelta').textContent = `+${Number($('pCcDelta').value).toFixed(2)}`;
  $('valCcDte').textContent = `${Number($('pCcDte').value)} days`;
  $('valSmaWindow').textContent = `${Number($('pSmaWindow').value)} days`;
  $('valRsiMax').textContent = `${Number($('pRsiMax').value)}`;
  $('valHvMedMult').textContent = `${Number($('pHvMedMult').value).toFixed(2)}x`;
  const cs = Number($('pMinCandleScore').value);
  $('valMinCandleScore').textContent = cs === 0 ? '0 (Off)' : `+${cs}`;
  $('valEarningsPadDays').textContent = `+${Number($('pEarningsPadDays').value)} days`;
  $('valVrpMult').textContent = `${Number($('pVrpMult').value).toFixed(2)}x`;
  $('valShadowRatio').textContent = `${Number($('pShadowRatio').value).toFixed(1)}x`;
  $('valMaxBodyRatio').textContent = `${Number($('pMaxBodyRatio').value)}%`;
  const lb = Number($('pCandleLookback').value);
  $('valCandleLookback').textContent = lb === 1 ? '1 day' : `${lb} days`;
  $('valMinOI').textContent = Number($('pMinOI').value).toLocaleString();
  $('valMaxSpreadPct').textContent = `${Number($('pMaxSpreadPct').value).toFixed(1)}%`;
  $('valMinDollarVolM').textContent = `$${Number($('pMinDollarVolM').value)}M/d`;
  updateFormulaDisplay();
  updateKpis();
}

function handleFirestoreError(error, operationType, path) {
  const u = auth?.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid,
      email: u?.email,
      emailVerified: u?.emailVerified,
      isAnonymous: u?.isAnonymous,
      tenantId: u?.tenantId,
      providerInfo: u?.providerData?.map((p) => ({ providerId: p.providerId, email: p.email })) || [],
    },
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  showBanner(`Database error (${operationType}): ${errInfo.error}`, 'error');
  throw new Error(JSON.stringify(errInfo));
}

function showBanner(html, type = 'info') {
  const el = $('statusBanner');
  el.className = `banner ${type}`;
  el.innerHTML = html;
}

function hideBanner() {
  $('statusBanner').className = 'banner hidden';
}

function readParamsFromUI() {
  const lockedCollateral = openPositions
    .filter((p) => p.status === 'OPEN')
    .reduce((sum, p) => sum + Number(p.collateral || 0), 0);
  const ownedTickers = openPositions
    .filter((p) => p.status === 'OPEN' && (p.legType === 'SHARES' || p.legType === 'CC'))
    .map((p) => p.ticker);

  return {
    capital: Number($('pCapital').value) || DEFAULT_CONFIG.capital,
    cashBufferPct: Number($('pCashBufferPct').value) ?? DEFAULT_CONFIG.cashBufferPct,
    cspTargetDelta: Number($('pCspDelta').value) || DEFAULT_CONFIG.cspTargetDelta,
    cspDte: Number($('pCspDte').value) || DEFAULT_CONFIG.cspDte,
    ccTargetDelta: Number($('pCcDelta').value) || DEFAULT_CONFIG.ccTargetDelta,
    ccDte: Number($('pCcDte').value) || DEFAULT_CONFIG.ccDte,
    smaWindow: Number($('pSmaWindow').value) || DEFAULT_CONFIG.smaWindow,
    rsiMax: Number($('pRsiMax').value) || DEFAULT_CONFIG.rsiMax,
    hvMedMult: Number($('pHvMedMult').value) || DEFAULT_CONFIG.hvMedMult,
    minCandleScore: Number($('pMinCandleScore').value) ?? DEFAULT_CONFIG.minCandleScore,
    candleShadowRatio: Number($('pShadowRatio').value) || DEFAULT_CONFIG.candleShadowRatio,
    candleMaxBodyRatio: (Number($('pMaxBodyRatio').value) || 35) / 100,
    candleLookback: Number($('pCandleLookback').value) || DEFAULT_CONFIG.candleLookback,
    earningsPadDays: Number($('pEarningsPadDays').value) ?? DEFAULT_CONFIG.earningsPadDays,
    minOpenInterest: Number($('pMinOI').value) ?? DEFAULT_CONFIG.minOpenInterest,
    maxSpreadPct: Number($('pMaxSpreadPct').value) ?? DEFAULT_CONFIG.maxSpreadPct,
    minDollarVolM: Number($('pMinDollarVolM').value) ?? DEFAULT_CONFIG.minDollarVolM,
    vrpMult: Number($('pVrpMult').value) || DEFAULT_CONFIG.vrpMult,
    alertEnabled: Boolean($('pAlertEnabled').checked),
    alertEmail: $('pAlertEmail').value.trim(),
    alertPreOpen: Boolean($('pAlertPreOpen').checked),
    alertPostOpen: Boolean($('pAlertPostOpen').checked),
    alertTradingDaysOnly: Boolean($('pAlertTradingDaysOnly').checked),
    lockedCollateral,
    ownedTickers,
  };
}

function applyConfigToUI(cfg) {
  $('pCapital').value = cfg.capital ?? DEFAULT_CONFIG.capital;
  $('pCashBufferPct').value = cfg.cashBufferPct ?? DEFAULT_CONFIG.cashBufferPct;
  $('pCspDelta').value = cfg.cspTargetDelta ?? DEFAULT_CONFIG.cspTargetDelta;
  $('pCspDte').value = cfg.cspDte ?? DEFAULT_CONFIG.cspDte;
  $('pCcDelta').value = cfg.ccTargetDelta ?? DEFAULT_CONFIG.ccTargetDelta;
  $('pCcDte').value = cfg.ccDte ?? DEFAULT_CONFIG.ccDte;
  $('pSmaWindow').value = cfg.smaWindow ?? DEFAULT_CONFIG.smaWindow;
  $('pRsiMax').value = cfg.rsiMax ?? DEFAULT_CONFIG.rsiMax;
  $('pHvMedMult').value = cfg.hvMedMult ?? DEFAULT_CONFIG.hvMedMult;
  $('pMinCandleScore').value = cfg.minCandleScore ?? DEFAULT_CONFIG.minCandleScore;
  $('pShadowRatio').value = cfg.candleShadowRatio ?? DEFAULT_CONFIG.candleShadowRatio;
  $('pMaxBodyRatio').value = Math.round((cfg.candleMaxBodyRatio ?? DEFAULT_CONFIG.candleMaxBodyRatio) * 100);
  $('pCandleLookback').value = cfg.candleLookback ?? DEFAULT_CONFIG.candleLookback;
  $('pEarningsPadDays').value = cfg.earningsPadDays ?? DEFAULT_CONFIG.earningsPadDays;
  $('pMinOI').value = cfg.minOpenInterest ?? DEFAULT_CONFIG.minOpenInterest;
  $('pMaxSpreadPct').value = cfg.maxSpreadPct ?? DEFAULT_CONFIG.maxSpreadPct;
  $('pMinDollarVolM').value = cfg.minDollarVolM ?? DEFAULT_CONFIG.minDollarVolM;
  $('pVrpMult').value = cfg.vrpMult ?? DEFAULT_CONFIG.vrpMult;
  $('pAlertEnabled').checked = cfg.alertEnabled ?? DEFAULT_CONFIG.alertEnabled;
  if (cfg.alertEmail) $('pAlertEmail').value = cfg.alertEmail;
  $('pAlertPreOpen').checked = cfg.alertPreOpen ?? DEFAULT_CONFIG.alertPreOpen;
  $('pAlertPostOpen').checked = cfg.alertPostOpen ?? DEFAULT_CONFIG.alertPostOpen;
  $('pAlertTradingDaysOnly').checked = cfg.alertTradingDaysOnly ?? DEFAULT_CONFIG.alertTradingDaysOnly;
  watchlist = Array.isArray(cfg.tickers) && cfg.tickers.length ? [...cfg.tickers] : [...DEFAULT_CONFIG.tickers];
  renderTickerChips();
  syncSliderLabels();
}

function renderTickerChips() {
  $('watchlistCount').textContent = String(watchlist.length);
  const container = $('tickerChips');
  container.innerHTML = '';
  for (const t of watchlist) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.innerHTML = `${t} <button title="Remove ${t}" data-remove="${t}">&times;</button>`;
    container.appendChild(chip);
  }
  container.querySelectorAll('button[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sym = btn.getAttribute('data-remove');
      watchlist = watchlist.filter((x) => x !== sym);
      renderTickerChips();
    });
  });
}

function updateKpis(openSignalsCount = null) {
  const p = readParamsFromUI();
  const maxDeployable = p.capital * (1 - p.cashBufferPct / 100);
  const deployableLeft = Math.max(0, Math.min(p.capital - p.lockedCollateral, maxDeployable - p.lockedCollateral));
  $('kpiCapital').textContent = `$${p.capital.toLocaleString()}`;
  $('kpiLocked').textContent = `$${p.lockedCollateral.toLocaleString()}`;
  $('kpiDeployable').textContent = `$${Math.round(deployableLeft).toLocaleString()}`;
  if (openSignalsCount !== null) $('kpiSignals').textContent = String(openSignalsCount);
}

// --- US Market Trading-Day Auto-Scan Scheduler ---
function checkMarketAutoScanTick() {
  const et = getEtNow(new Date());
  const dayCheck = checkUsTradingDay(et.dateIso);
  const nextTd = dayCheck.isTradingDay ? et.dateIso : nextUsTradingDay(et.dateIso);
  const preOn = $('pAlertPreOpen').checked;
  const postOn = $('pAlertPostOpen').checked;
  const enabled = $('pAlertEnabled').checked;
  const tdOnly = $('pAlertTradingDaysOnly').checked;
  const nowMin = et.hour * 60 + et.minute;

  const pill = $('marketDayPill');
  if (dayCheck.isTradingDay) {
    pill.className = 'pill pill-green';
    pill.textContent = `US Market Day (${et.dateIso})`;
  } else {
    pill.className = 'pill pill-red';
    pill.textContent = `Market Closed: ${dayCheck.reason}`;
  }

  const windows = [];
  if (preOn) windows.push({ name: 'Pre-Open (9:25 AM ET)', min: 9 * 60 + 25 });
  if (postOn) {
    windows.push({ name: 'Post-Open #1 (10:25 AM ET)', min: 10 * 60 + 25 });
    windows.push({ name: 'Post-Open #2 (11:25 AM ET)', min: 11 * 60 + 25 });
  }

  let nextLabel = 'No schedule selected';
  if (windows.length) {
    if (tdOnly && !dayCheck.isTradingDay) {
      nextLabel = `Today (${et.dateIso}) is ${dayCheck.reason} — feed paused. Next US trading day scan: ${nextTd} ${windows[0].name}.`;
    } else {
      const upcoming = windows.find((w) => w.min > nowMin);
      if (upcoming) {
        const diff = upcoming.min - nowMin;
        nextLabel = `US ET ${String(et.hour).padStart(2, '0')}:${String(et.minute).padStart(2, '0')} • Next scan: ${upcoming.name} in ${Math.floor(diff / 60)}h ${diff % 60}m`;
      } else {
        nextLabel = `US ET ${String(et.hour).padStart(2, '0')}:${String(et.minute).padStart(2, '0')} • Next scan: ${nextUsTradingDay(et.dateIso)} ${windows[0].name}`;
      }
    }
  }
  $('nextScanCountdown').textContent = enabled ? nextLabel : 'Auto-scan paused (toggle switch to resume).';

  const canRunToday = !tdOnly || dayCheck.isTradingDay;
  if (enabled && canRunToday) {
    for (const w of windows) {
      const scanKey = `${et.dateIso}-${w.min}`;
      if (nowMin === w.min && lastAutoScanKey !== scanKey) {
        lastAutoScanKey = scanKey;
        runLiveScreen({ triggeredBySchedule: w.name });
      }
    }
  }
}

async function dispatchAlertDigest(manual = false) {
  const email = $('pAlertEmail').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    if (manual) showBanner('Enter a valid alert email address (or sign in with Google to auto-fill).', 'error');
    return;
  }
  const btn = $('btnSendAlertNow');
  btn.disabled = true;
  btn.textContent = 'Sending...';
  try {
    const resp = await fetch('/api/alerts/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tickers: watchlist, params: readParamsFromUI(), email, manual }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    if (data.skipped) {
      showBanner(data.reason, 'info');
    } else if (data.delivery?.sent) {
      showBanner(`Alert digest emailed to <strong>${email}</strong> (${data.openSignalsCount} Open CSP signal(s)).`, 'success');
    } else {
      const openTickers = data.openTickers || [];
      const bodyLines = openTickers.length
        ? openTickers.map((r) => `${r.ticker}: Sell $${r.strike}P (${r.expiry}), Credit $${r.credit.toFixed(0)}, Collateral $${r.collateral.toLocaleString()}`).join('%0A')
        : 'No tickers passed all 5/5 gates on this scan.';
      const mailtoHref = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(data.previewSubject)}&body=${bodyLines}`;
      showBanner(
        `<strong>Email provider not connected yet:</strong> ${data.delivery?.reason || ''} <a href="${mailtoHref}">Open Ready-to-Send Email Draft</a>`,
        'info'
      );
    }
  } catch (err) {
    showBanner(`Alert dispatch error: ${err instanceof Error ? err.message : err}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Send Alert Digest Now';
  }
}

async function ensureSignedIn() {
  if (!auth) {
    showBanner('Sign-in is not yet configured for this environment.', 'error');
    return null;
  }
  if (auth.currentUser) return auth.currentUser;
  const standaloneUrl = new URL(window.location.href);
  if (standaloneUrl.hostname === '127.0.0.1') {
    standaloneUrl.hostname = 'localhost';
    window.location.replace(standaloneUrl.toString());
    return null;
  }
  try {
    const cred = await signInWithPopup(auth, new GoogleAuthProvider());
    return cred.user;
  } catch (err) {
    const code = err?.code || '';
    if (
      window.self !== window.top ||
      ['auth/popup-blocked', 'auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/unauthorized-domain'].includes(code)
    ) {
      showBanner(
        `Sign-in popup could not complete (${code || 'embedded preview'}). <a href="${standaloneUrl.toString()}" target="_blank" rel="noopener noreferrer">Open in Browser to Sign In</a>`,
        'error'
      );
    } else {
      showBanner(`Sign-in failed: ${err?.message || err}`, 'error');
    }
    return null;
  }
}

function renderAuthUI(user) {
  const area = $('authArea');
  if (user) {
    area.innerHTML = `<span class="user-pill">${user.email || user.displayName || 'Signed in'}</span><button id="btnSignOut" class="btn btn-outline btn-sm">Sign Out</button>`;
    $('btnSignOut').addEventListener('click', () => signOut(auth));
    if (user.email && !$('pAlertEmail').value) $('pAlertEmail').value = user.email;
  } else {
    area.innerHTML = `<button id="btnSignIn" class="btn btn-outline">Sign in with Google</button>`;
    $('btnSignIn').addEventListener('click', () => ensureSignedIn());
  }
}

async function loadUserConfig(user) {
  const ref = doc(db, 'wheelConfigs', user.uid);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) applyConfigToUI(snap.data());
  } catch (err) {
    handleFirestoreError(err, 'get', `wheelConfigs/${user.uid}`);
  }
}

async function saveUserConfig() {
  const user = await ensureSignedIn();
  if (!user) return;
  const p = readParamsFromUI();
  const payload = {
    ownerId: user.uid,
    tickers: watchlist.slice(0, 260),
    capital: p.capital,
    cashBufferPct: p.cashBufferPct,
    cspTargetDelta: p.cspTargetDelta,
    cspDte: p.cspDte,
    ccTargetDelta: p.ccTargetDelta,
    ccDte: p.ccDte,
    smaWindow: p.smaWindow,
    rsiMax: p.rsiMax,
    hvMedMult: p.hvMedMult,
    minCandleScore: p.minCandleScore,
    candleShadowRatio: p.candleShadowRatio,
    candleMaxBodyRatio: p.candleMaxBodyRatio,
    candleLookback: p.candleLookback,
    earningsPadDays: p.earningsPadDays,
    minOpenInterest: p.minOpenInterest,
    maxSpreadPct: p.maxSpreadPct,
    minDollarVolM: p.minDollarVolM,
    vrpMult: p.vrpMult,
    alertEnabled: p.alertEnabled,
    alertEmail: p.alertEmail || user.email || '',
    alertPreOpen: p.alertPreOpen,
    alertPostOpen: p.alertPostOpen,
    alertTradingDaysOnly: p.alertTradingDaysOnly,
    updatedAt: new Date().toISOString(),
  };
  try {
    await setDoc(doc(db, 'wheelConfigs', user.uid), payload);
    showBanner(`Saved ${payload.tickers.length} tickers, slider settings, candlestick formulas, and alert preferences.`, 'success');
  } catch (err) {
    handleFirestoreError(err, 'write', `wheelConfigs/${user.uid}`);
  }
}

// --- Trade Journal Helpers & Constants ---
let journalFilter = 'ALL';

const LEG_TYPE_LABELS = {
  CSP: 'Cash-secured short put',
  CC: 'Covered call',
  ROLL: 'Roll (short put)',
  SHARES: 'Assigned shares',
};

function daysDiff(d1, d2) {
  if (!d1 || !d2) return 0;
  const ms = new Date(`${d2}T00:00:00Z`).getTime() - new Date(`${d1}T00:00:00Z`).getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / MS_PER_DAY)) : 0;
}

function normalizeDateInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // Parse DD/M/YYYY or D/M/YYYY (from Hong Kong / UK Excel format in screenshot)
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) {
    const [, dd, mm, yyyy] = m;
    return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
  }
  return '';
}

function buildPositionPayload(ownerId, raw) {
  const ticker = String(raw.ticker || '').trim().toUpperCase().slice(0, 12);
  const legType = ['CSP', 'CC', 'SHARES', 'ROLL'].includes(String(raw.legType || '').toUpperCase())
    ? String(raw.legType).toUpperCase()
    : 'CSP';
  const openDate = normalizeDateInput(raw.openDate) || new Date().toISOString().slice(0, 10);
  const strike = Math.max(0.5, Number(raw.strike) || 1);
  const expiry = normalizeDateInput(raw.expiry) || String(raw.expiry || '').slice(0, 20);
  const contracts = Math.min(1000, Math.max(1, Math.round(Number(raw.contracts) || 1)));
  const netCredit = Math.max(0, Number(raw.netCredit ?? (Number(raw.creditPerShare || 0) * 100 * contracts)) || 0);
  const creditPerShare = Number((netCredit / (100 * contracts)).toFixed(4));
  const collateral = legType === 'CC' ? 0 : Number((strike * 100 * contracts).toFixed(2));
  const entryDelta = Math.min(1, Math.max(-1, Number(raw.entryDelta) || 0));
  const gatesPassed = Math.min(5, Math.max(0, Math.round(Number(raw.gatesPassed) || 0)));
  const status = ['OPEN', 'CLOSED', 'ROLLED', 'ASSIGNED', 'EXPIRED'].includes(String(raw.status || '').toUpperCase())
    ? String(raw.status).toUpperCase()
    : 'OPEN';
  const closeDate = status === 'OPEN' ? '' : (normalizeDateInput(raw.closeDate) || new Date().toISOString().slice(0, 10));
  const closePrice = status === 'OPEN' || status === 'EXPIRED' ? 0 : Math.max(0, Number(raw.closePrice) || 0);
  const profit = status === 'OPEN' ? 0 : Number((netCredit - closePrice).toFixed(2));
  const baseCap = collateral > 0 ? collateral : strike * 100 * contracts;
  const rawRet = status === 'OPEN' || baseCap <= 0 ? 0 : (profit / baseCap) * 100;
  const returnPct = Number(Math.min(10000, Math.max(-1000, rawRet)).toFixed(2));
  const endRef = closeDate || new Date().toISOString().slice(0, 10);
  const holdingDays = Math.min(3650, Math.max(0, daysDiff(openDate, endRef)));
  const rawRoc = status === 'OPEN' || baseCap <= 0 ? 0 : (profit / baseCap) * (365 / Math.max(1, holdingDays)) * 100;
  const annualizedRoc = Number(Math.min(100000, Math.max(-10000, rawRoc)).toFixed(1));

  return {
    ownerId,
    ticker,
    legType,
    openDate,
    strike,
    expiry,
    contracts,
    netCredit: Number(netCredit.toFixed(2)),
    creditPerShare,
    collateral,
    entryDelta,
    gatesPassed,
    status,
    closeDate,
    closePrice: Number(closePrice.toFixed(2)),
    profit,
    returnPct,
    holdingDays,
    annualizedRoc,
    aiSummary: String(raw.aiSummary || '').slice(0, 1500),
    rationale: String(raw.rationale || '').slice(0, 1500),
    openedAt: String(raw.openedAt || new Date().toISOString()).slice(0, 64),
  };
}

function hydratePos(d) {
  const netCredit = d.netCredit != null ? Number(d.netCredit) : Number((Number(d.creditPerShare || 0) * 100 * (Number(d.contracts) || 1)).toFixed(2));
  const openDate = d.openDate || (d.openedAt ? String(d.openedAt).slice(0, 10) : '');
  const closeDate = d.closeDate || '';
  const closePrice = Number(d.closePrice || 0);
  const status = d.status || 'OPEN';
  const collateral = Number(d.collateral ?? (Number(d.strike || 0) * 100 * (Number(d.contracts) || 1)));
  const profit = d.profit != null ? Number(d.profit) : (status === 'OPEN' ? 0 : Number((netCredit - closePrice).toFixed(2)));
  const returnPct = d.returnPct != null ? Number(d.returnPct) : (collateral > 0 && status !== 'OPEN' ? Number(((profit / collateral) * 100).toFixed(2)) : 0);
  const holdingDays = d.holdingDays != null ? Number(d.holdingDays) : daysDiff(openDate, closeDate || new Date().toISOString().slice(0, 10));
  const annualizedRoc = d.annualizedRoc != null ? Number(d.annualizedRoc) : (collateral > 0 && status !== 'OPEN' ? Number(((profit / collateral) * (365 / Math.max(1, holdingDays)) * 100).toFixed(1)) : 0);
  return {
    ...d,
    openDate,
    netCredit,
    closeDate,
    closePrice,
    collateral,
    profit,
    returnPct,
    holdingDays,
    annualizedRoc,
    entryDelta: Number(d.entryDelta || 0),
    gatesPassed: Number(d.gatesPassed || 0),
    aiSummary: d.aiSummary || '',
    rationale: d.rationale || '',
  };
}

function subscribeUserPositions(user) {
  if (unsubPositions) { unsubPositions(); unsubPositions = null; }
  if (!user || !db) {
    openPositions = [];
    renderPositions();
    renderTradeJournal();
    updateKpis();
    return;
  }
  const q = query(collection(db, 'wheelPositions'), where('ownerId', '==', user.uid));
  unsubPositions = onSnapshot(
    q,
    (snap) => {
      openPositions = snap.docs
        .map((d) => hydratePos({ id: d.id, ...d.data() }))
        .sort((a, b) => String(b.openDate || '').localeCompare(String(a.openDate || '')));
      renderPositions();
      renderTradeJournal();
      updateKpis();
    },
    (err) => handleFirestoreError(err, 'list', 'wheelPositions')
  );
}

async function fetchAiFiveSignalRemark(ticker, opts = {}) {
  const resp = await fetch('/api/journal/ai-remark', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticker,
      legType: opts.legType || 'CSP',
      strike: opts.strike,
      expiry: opts.expiry,
      netCredit: opts.netCredit,
      contracts: opts.contracts || 1,
      screenItem: opts.screenItem || null,
      params: readParamsFromUI(),
    }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

async function logPosition(item) {
  const user = await ensureSignedIn();
  if (!user) return;
  showBanner(`Generating AI 5-signal remark and logging ${item.ticker} $${item.recStrike}P...`, 'info');
  let aiSummary = '';
  try {
    const ai = await fetchAiFiveSignalRemark(item.ticker, {
      legType: 'CSP',
      strike: item.recStrike,
      expiry: item.recExpiry,
      netCredit: item.recCredit,
      contracts: 1,
      screenItem: item,
    });
    aiSummary = ai.summary || '';
  } catch {
    aiSummary = item.rationale || '';
  }

  const payload = buildPositionPayload(user.uid, {
    ticker: item.ticker,
    legType: 'CSP',
    openDate: getEtNow().dateIso,
    strike: Number(item.recStrike),
    expiry: String(item.recExpiry || ''),
    contracts: 1,
    netCredit: Number(item.recCredit.toFixed(2)),
    entryDelta: Number((item.estDelta || 0).toFixed(2)),
    gatesPassed: Number(item.gatesPassed || 0),
    status: 'OPEN',
    aiSummary,
    rationale: `Opened from Live Screener (${item.gatesPassed}/5 gates, ${item.verdict}).`,
  });

  try {
    await addDoc(collection(db, 'wheelPositions'), payload);
    showBanner(`Logged 1x ${item.ticker} $${item.recStrike}P to your Trade Journal with AI 5-signal remark ($${payload.collateral.toLocaleString()} collateral locked).`, 'success');
    runLiveScreen();
  } catch (err) {
    handleFirestoreError(err, 'create', 'wheelPositions');
  }
}

function renderPositions() {
  const el = $('positionsList');
  const active = openPositions.filter((p) => p.status === 'OPEN');
  $('journalCountBadge').textContent = String(openPositions.length);
  if (!active.length) {
    el.innerHTML = '<p class="muted">No active positions logged yet. Click "Log CSP" above or open the <strong>Trade Journal</strong> tab to log/import trades.</p>';
    return;
  }
  el.innerHTML = '';
  for (const pos of active) {
    const card = document.createElement('div');
    card.className = 'pos-card';
    card.innerHTML = `
      <div>
        <strong>${pos.ticker} — ${LEG_TYPE_LABELS[pos.legType] || pos.legType} $${Number(pos.strike).toFixed(2)}</strong>
        <span class="sub-line">Open: ${pos.openDate} • Expiry: ${pos.expiry || 'N/A'} • Credit: $${pos.netCredit.toFixed(2)} • Collateral: $${pos.collateral.toLocaleString()} • ${pos.gatesPassed ? `${pos.gatesPassed}/5 Gates` : 'Manual'}</span>
        ${pos.aiSummary ? `<span class="sub-line"><span class="ai-badge-inline">AI</span>${pos.aiSummary}</span>` : ''}
        ${pos.rationale ? `<span class="sub-line">${pos.rationale}</span>` : ''}
      </div>
      <div style="display:flex; gap:8px;">
        <button class="btn btn-secondary btn-sm" data-quick-close="${pos.id}">Close / Log Exit</button>
        <button class="btn btn-danger btn-sm" data-del="${pos.id}">Remove</button>
      </div>
    `;
    el.appendChild(card);
  }
  el.querySelectorAll('button[data-quick-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pos = openPositions.find((p) => p.id === btn.getAttribute('data-quick-close'));
      if (pos) openCloseTradeModal(pos);
    });
  });
  el.querySelectorAll('button[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-del');
      try {
        await deleteDoc(doc(db, 'wheelPositions', id));
        runLiveScreen();
      } catch (err) {
        handleFirestoreError(err, 'delete', `wheelPositions/${id}`);
      }
    });
  });
}

function renderTradeJournal() {
  const closed = openPositions.filter((p) => p.status !== 'OPEN');
  const openList = openPositions.filter((p) => p.status === 'OPEN');

  const totalProfit = closed.reduce((s, p) => s + Number(p.profit || 0), 0);
  const wins = closed.filter((p) => Number(p.profit || 0) > 0).length;
  const winRate = closed.length ? (wins / closed.length) * 100 : null;
  const avgRet = closed.length ? closed.reduce((s, p) => s + Number(p.returnPct || 0), 0) / closed.length : null;
  const avgRoc = closed.length ? closed.reduce((s, p) => s + Number(p.annualizedRoc || 0), 0) / closed.length : null;
  const avgDays = closed.length ? closed.reduce((s, p) => s + Number(p.holdingDays || 0), 0) / closed.length : null;

  const profitEl = $('jKpiProfit');
  profitEl.textContent = `${totalProfit >= 0 ? '+' : '-'}$${Math.abs(totalProfit).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  profitEl.className = totalProfit >= 0 ? 'text-green' : 'text-red';
  $('jKpiWinRate').textContent = winRate != null ? `${winRate.toFixed(1)}% (${wins}/${closed.length})` : '—';
  $('jKpiAvgRet').textContent = avgRet != null ? `${avgRet >= 0 ? '+' : ''}${avgRet.toFixed(2)}%` : '—';
  $('jKpiAnnRoc').textContent = avgRoc != null ? `${avgRoc >= 0 ? '+' : ''}${avgRoc.toFixed(1)}%` : '—';
  $('jKpiAvgDays').textContent = avgDays != null ? `${avgDays.toFixed(1)} d` : '—';
  $('jKpiOpenCount').textContent = String(openList.length);

  const tbody = $('journalBody');
  if (!auth?.currentUser) {
    tbody.innerHTML = '<tr><td colspan="14" class="empty-cell">Sign in with Google to view, import, or log trades in your personal Trade Journal.</td></tr>';
    $('journalFilterSummary').textContent = '';
    return;
  }

  const q = ($('journalSearch').value || '').trim().toUpperCase();
  const filtered = openPositions.filter((p) => {
    if (journalFilter === 'OPEN' && p.status !== 'OPEN') return false;
    if (journalFilter === 'CLOSED' && p.status === 'OPEN') return false;
    if (q) {
      const hay = `${p.ticker} ${p.rationale} ${p.aiSummary} ${p.status}`.toUpperCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $('journalFilterSummary').textContent = `Showing ${filtered.length} of ${openPositions.length} trades`;

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="14" class="empty-cell">No trades yet. Click <strong>+ Log Trade</strong> or <strong>Import CSV</strong> above.</td></tr>';
    return;
  }

  tbody.innerHTML = '';
  for (const pos of filtered) {
    const tr = document.createElement('tr');
    const isClosed = pos.status !== 'OPEN';
    const profitCls = !isClosed ? 'muted' : (pos.profit >= 0 ? 'text-green' : 'text-red');
    const profitText = !isClosed ? 'Open' : `${pos.profit >= 0 ? '+' : '-'}$${Math.abs(pos.profit).toFixed(2)}`;
    const retText = !isClosed ? '—' : `${pos.returnPct >= 0 ? '+' : ''}${pos.returnPct.toFixed(2)}%`;
    const rocText = !isClosed ? `${pos.holdingDays}d open` : `${pos.holdingDays}d • ${pos.annualizedRoc >= 0 ? '+' : ''}${pos.annualizedRoc.toFixed(1)}%`;
    const statusPill = pos.status === 'OPEN'
      ? '<span class="pill pill-blue">OPEN</span>'
      : pos.status === 'ROLLED'
        ? '<span class="pill pill-amber">ROLLED</span>'
        : `<span class="pill ${pos.profit >= 0 ? 'pill-green' : 'pill-red'}">${pos.status}</span>`;

    tr.innerHTML = `
      <td>${pos.openDate || '—'}</td>
      <td><strong>${pos.ticker}</strong><span class="sub-line">${statusPill}</span></td>
      <td>${LEG_TYPE_LABELS[pos.legType] || pos.legType}<span class="sub-line">${pos.contracts || 1}x • $${pos.collateral.toLocaleString()}</span></td>
      <td>$${Number(pos.strike).toFixed(2)}</td>
      <td>${pos.expiry || '—'}</td>
      <td>$${pos.netCredit.toFixed(2)}</td>
      <td>${pos.closeDate || '—'}</td>
      <td>${isClosed ? `$${pos.closePrice.toFixed(2)}` : '—'}</td>
      <td class="${profitCls}"><strong>${profitText}</strong></td>
      <td class="${profitCls}">${retText}</td>
      <td>${rocText}</td>
      <td>${pos.entryDelta ? `Δ ${Number(pos.entryDelta).toFixed(2)}` : '—'}<span class="sub-line">${pos.gatesPassed ? `${pos.gatesPassed}/5 Gates` : 'Manual'}</span></td>
      <td class="remarks-cell">
        ${pos.aiSummary ? `<div class="remark-ai"><span class="ai-badge-inline">AI 5-Signal</span>${pos.aiSummary}</div>` : ''}
        ${pos.rationale ? `<div class="remark-user">${pos.rationale}</div>` : (!pos.aiSummary ? '<span class="muted">—</span>' : '')}
      </td>
      <td style="display:flex; flex-direction:column; gap:4px;">
        ${pos.status === 'OPEN' ? `<button class="btn btn-primary btn-xs" data-jclose="${pos.id}">Close</button>` : ''}
        ${pos.status === 'OPEN' ? `<button class="btn btn-secondary btn-xs" data-jroll="${pos.id}">Roll</button>` : ''}
        <button class="btn btn-outline btn-xs" data-jedit="${pos.id}">Edit</button>
        <button class="btn btn-danger btn-xs" data-jdel="${pos.id}">Del</button>
      </td>
    `;
    tbody.appendChild(tr);

    tr.querySelector(`[data-jclose="${pos.id}"]`)?.addEventListener('click', () => openCloseTradeModal(pos));
    tr.querySelector(`[data-jroll="${pos.id}"]`)?.addEventListener('click', () => openRollWorkflow(pos));
    tr.querySelector(`[data-jedit="${pos.id}"]`)?.addEventListener('click', () => openTradeModal(pos));
    tr.querySelector(`[data-jdel="${pos.id}"]`)?.addEventListener('click', async () => {
      try {
        await deleteDoc(doc(db, 'wheelPositions', pos.id));
        runLiveScreen();
      } catch (err) {
        handleFirestoreError(err, 'delete', `wheelPositions/${pos.id}`);
      }
    });
  }
}

// --- Trade Modal (Add / Edit / Roll) ---
function updateTradeModalPreview() {
  const strike = Number($('tfStrike').value) || 0;
  const contracts = Math.max(1, Number($('tfContracts').value) || 1);
  const legType = $('tfLegType').value;
  const credit = Number($('tfNetCredit').value) || 0;
  const status = $('tfStatus').value;
  const closePrice = status === 'OPEN' || status === 'EXPIRED' ? 0 : (Number($('tfClosePrice').value) || 0);
  const openDate = $('tfOpenDate').value;
  const closeDate = $('tfCloseDate').value || new Date().toISOString().slice(0, 10);
  const collat = legType === 'CC' ? 0 : strike * 100 * contracts;
  const profit = status === 'OPEN' ? credit : credit - closePrice;
  const baseCap = collat || strike * 100 * contracts;
  const retPct = baseCap > 0 ? (profit / baseCap) * 100 : 0;
  const days = Math.max(1, daysDiff(openDate, closeDate));
  const annRoc = baseCap > 0 ? (profit / baseCap) * (365 / days) * 100 : 0;
  $('tfCalcPreview').innerHTML = `
    <span>Collateral: <strong>$${collat.toLocaleString()}</strong></span>
    <span>${status === 'OPEN' ? 'Max Credit' : 'Profit'}: <strong class="${profit >= 0 ? 'text-green' : 'text-red'}">${profit >= 0 ? '+' : '-'}$${Math.abs(profit).toFixed(2)}</strong></span>
    <span>Return: <strong>${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}%</strong></span>
    <span>Holding: <strong>${days}d</strong></span>
    <span>Ann. ROC: <strong>${annRoc >= 0 ? '+' : ''}${annRoc.toFixed(1)}%</strong></span>
  `;
}

function openTradeModal(pos = null, prefill = null) {
  const src = pos || prefill || {};
  $('tradeModalTitle').textContent = pos ? `Edit Trade — ${pos.ticker}` : 'Log New Trade';
  $('tfId').value = pos?.id || '';
  $('tfOpenDate').value = src.openDate || getEtNow().dateIso;
  $('tfTicker').value = src.ticker || '';
  $('tfTicker').disabled = Boolean(pos); // ticker is immutable on update per firestore.rules
  $('tfLegType').value = src.legType || 'CSP';
  $('tfLegType').disabled = Boolean(pos); // legType is immutable on update per firestore.rules
  $('tfStrike').value = src.strike || '';
  $('tfExpiry').value = src.expiry || '';
  $('tfContracts').value = src.contracts || 1;
  $('tfNetCredit').value = src.netCredit ?? 0;
  $('tfEntryDelta').value = src.entryDelta ?? -0.25;
  $('tfStatus').value = src.status || 'OPEN';
  $('tfCloseDate').value = src.closeDate || '';
  $('tfClosePrice').value = src.closePrice ?? 0;
  $('tfGatesPassed').value = src.gatesPassed ?? 0;
  $('tfAiSummary').value = src.aiSummary || '';
  $('tfRationale').value = src.rationale || '';
  updateTradeModalPreview();
  $('tradeModal').classList.remove('hidden');
}

function openCloseTradeModal(pos) {
  $('cfId').value = pos.id;
  $('closeTradeTitle').textContent = `Close ${pos.ticker} $${Number(pos.strike).toFixed(2)} ${pos.legType}`;
  $('closeTradeSubtitle').textContent = `Opened ${pos.openDate} • Net Credit $${pos.netCredit.toFixed(2)} • Collateral $${pos.collateral.toLocaleString()}`;
  $('cfCloseDate').value = getEtNow().dateIso;
  $('cfClosePrice').value = Number((pos.netCredit * 0.5).toFixed(2));
  $('cfStatus').value = 'CLOSED';
  $('cfNote').value = '';
  updateCloseModalPreview();
  $('closeTradeModal').classList.remove('hidden');
}

function updateCloseModalPreview() {
  const pos = openPositions.find((p) => p.id === $('cfId').value);
  if (!pos) return;
  const st = $('cfStatus').value;
  const cp = st === 'EXPIRED' ? 0 : (Number($('cfClosePrice').value) || 0);
  const profit = pos.netCredit - cp;
  const baseCap = pos.collateral || pos.strike * 100 * (pos.contracts || 1);
  const retPct = baseCap > 0 ? (profit / baseCap) * 100 : 0;
  const days = Math.max(1, daysDiff(pos.openDate, $('cfCloseDate').value));
  const annRoc = baseCap > 0 ? (profit / baseCap) * (365 / days) * 100 : 0;
  $('cfCalcPreview').innerHTML = `
    <span>Profit: <strong class="${profit >= 0 ? 'text-green' : 'text-red'}">${profit >= 0 ? '+' : '-'}$${Math.abs(profit).toFixed(2)}</strong></span>
    <span>Return: <strong>${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}%</strong></span>
    <span>Days: <strong>${days}d</strong></span>
    <span>Ann. ROC: <strong>${annRoc >= 0 ? '+' : ''}${annRoc.toFixed(1)}%</strong></span>
  `;
}

async function openRollWorkflow(pos) {
  openCloseTradeModal(pos);
  $('cfStatus').value = 'ROLLED';
  $('cfNote').value = 'Rolled to new expiration';
  updateCloseModalPreview();
}

function parseCsvLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { inQ = !inQ; continue; }
    if (ch === ',' && !inQ) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function parseAccountingNumber(s) {
  const cleaned = String(s || '').replace(/[$,%\s]/g, '');
  if (!cleaned) return 0;
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) return -Math.abs(Number(cleaned.slice(1, -1)) || 0);
  return Number(cleaned) || 0;
}

async function importTradesBatch(items, label) {
  const user = await ensureSignedIn();
  if (!user) return;
  const existingKeys = new Set(openPositions.map((p) => `${p.openDate}|${p.ticker}|${p.strike}|${p.expiry}`));
  let added = 0;
  for (const item of items) {
    const payload = buildPositionPayload(user.uid, item);
    const key = `${payload.openDate}|${payload.ticker}|${payload.strike}|${payload.expiry}`;
    if (existingKeys.has(key)) continue;
    await addDoc(collection(db, 'wheelPositions'), payload);
    existingKeys.add(key);
    added++;
  }
  showBanner(`Imported ${added} new trade(s) from ${label} (${items.length - added} duplicate(s) skipped).`, 'success');
}

function exportJournalCsv() {
  const headers = [
    'Date', 'Symbol', 'Type', 'Strike Price', 'Expiration Date', 'Contracts', 'Net Credit',
    'Close Date', 'Close Price', 'Profit', 'Return %', 'Holding Days', 'Annualized ROC %',
    'Entry Delta', 'Gates Passed', 'Status', 'AI 5-Signal Summary', 'Reason/Remarks',
  ];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [headers.join(',')];
  for (const p of openPositions) {
    lines.push([
      p.openDate, p.ticker, LEG_TYPE_LABELS[p.legType] || p.legType, p.strike, p.expiry,
      p.contracts || 1, p.netCredit.toFixed(2), p.closeDate, p.closePrice.toFixed(2),
      p.profit.toFixed(2), `${p.returnPct.toFixed(2)}%`, p.holdingDays, `${p.annualizedRoc.toFixed(1)}%`,
      p.entryDelta || '', p.gatesPassed ? `${p.gatesPassed}/5` : '', p.status, p.aiSummary, p.rationale,
    ].map(esc).join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `wheel-trade-journal-${getEtNow().dateIso}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function verdictPillClass(verdict) {
  if (verdict === 'OPEN CSP') return 'pill-green';
  if (verdict === 'HOLDING (SELL CC)') return 'pill-blue';
  if (verdict === 'WATCH') return 'pill-amber';
  return 'pill-red';
}

function formatStrike(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2).replace(/0$/, '')}`;
}

async function verifyLiveChainForRow(item, btnEl) {
  if (!item || !btnEl) return;
  const origText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = 'Checking...';
  try {
    const params = readParamsFromUI();
    const url = `/api/option-chain?ticker=${encodeURIComponent(item.ticker)}&dte=${encodeURIComponent(params.cspDte)}&strike=${encodeURIComponent(item.recStrike)}`;
    const resp = await fetch(url);
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);

    if (!data.found || !data.liveOpt) {
      showBanner(`${item.ticker}: ${data.message || 'Live Yahoo option chain unavailable right now.'}`, 'info');
      btnEl.textContent = 'Unavailable';
      return;
    }

    const lo = data.liveOpt;
    item.liveOpt = lo;
    item.contractSource = 'LIVE_CHAIN';
    item.recStrike = lo.strike;
    item.recExpiry = lo.expiryDate;
    item.recDte = lo.actualDte;
    if (lo.mid > 0) item.recCredit = lo.mid * 100;
    item.collateral = lo.strike * 100;
    item.annualizedRoc = item.collateral > 0 ? (item.recCredit / item.collateral) * (365 / item.recDte) * 100 : 0;
    if (lo.strikeStep) {
      item.strikeStep = lo.strikeStep;
      item.strikeStepSource = 'live-chain';
    }
    item.expiryMeta = {
      expiryDate: lo.expiryDate,
      actualDte: lo.actualDte,
      weekday: lo.weekday || 'Fri',
      isHolidayAdjusted: lo.weekday === 'Thu',
      holidayName: lo.weekday === 'Thu' ? 'Friday US Market Holiday' : null,
      isMonthly: Boolean(lo.isMonthly),
    };

    // Update Gate 4 (Option Chain) summary & pass status in-place
    const chainGate = (item.gateChecklist || []).find((g) => g.id === 'Chain');
    if (chainGate) {
      const oiOk = lo.oi >= params.minOpenInterest;
      const spOk = lo.spreadPct <= params.maxSpreadPct;
      chainGate.pass = oiOk && spOk;
      chainGate.summary = `${chainGate.pass ? 'Passed' : 'Failed'} — Live Listed ${lo.expiryDate} (${lo.weekday || 'Fri'}) ${formatStrike(lo.strike)}P ($${item.strikeStep} chain step): Bid/Ask $${lo.bid.toFixed(2)}/$${lo.ask.toFixed(2)} (Spread ${lo.spreadPct.toFixed(1)}% vs max ${params.maxSpreadPct}%), OI ${lo.oi.toLocaleString()} (min ${params.minOpenInterest}).`;
      item.gatesPassed = (item.gateChecklist || []).filter((g) => g.pass).length;
    }

    showBanner(`${item.ticker}: Verified live ${lo.expiryDate} ${formatStrike(lo.strike)}P (Bid $${lo.bid.toFixed(2)} / Ask $${lo.ask.toFixed(2)}, OI ${lo.oi.toLocaleString()}, $${item.strikeStep} strike step).`, 'success');
    renderScreenerTable();
  } catch (err) {
    showBanner(`Chain lookup failed for ${item.ticker}: ${err instanceof Error ? err.message : err}`, 'error');
    btnEl.disabled = false;
    btnEl.textContent = origText;
  }
}

function renderGateCardsHtml(item) {
  const cards = (item.gateChecklist || []).map((g) => {
    const subHtml = Array.isArray(g.subChecks)
      ? `<div class="subcheck-list">${g.subChecks.map((sc) => `
          <div class="subcheck-item">
            <strong class="${sc.pass ? 'text-green' : 'text-red'}">${sc.pass ? '✓' : '✗'} ${sc.label}</strong>
            <div class="muted">${sc.detail}</div>
          </div>
        `).join('')}</div>`
      : '';

    let nearbyHtml = '';
    if (g.id === 'Chain' && item.liveOpt?.nearbyStrikes?.length) {
      const chips = item.liveOpt.nearbyStrikes.map((ns) => {
        const isSel = Math.abs(ns.strike - item.recStrike) < 1e-6;
        return `<span class="strike-chip ${isSel ? 'selected' : ''}" title="Bid $${ns.bid.toFixed(2)} / Ask $${ns.ask.toFixed(2)} • OI ${ns.oi.toLocaleString()}">${formatStrike(ns.strike)}P</span>`;
      }).join('');
      nearbyHtml = `
        <div class="sub-line" style="margin-top:4px;">Listed chain strikes ($${item.strikeStep} step):</div>
        <div class="nearby-strikes-strip">${chips}</div>
      `;
    }

    return `
      <div class="gate-card ${g.pass ? 'pass' : 'fail'}">
        <div class="gate-card-head">
          <span>${g.name}</span>
          <span class="pill ${g.pass ? 'pill-green' : 'pill-red'}">${g.pass ? 'PASS' : 'FAIL'}</span>
        </div>
        <p>${g.summary}</p>
        ${subHtml}
        ${nearbyHtml}
      </div>
    `;
  }).join('');

  return `
    <div class="verdict-summary-bar">
      <div><strong>Why ${item.verdict}:</strong> ${item.verdictReason || ''}</div>
      <span class="pill ${item.gatesPassed === 5 ? 'pill-green' : (item.gatesPassed >= 4 ? 'pill-amber' : 'pill-red')}">${item.gatesPassed}/${item.totalGates} Gates Passed</span>
    </div>
    <div class="breakdown-grid">${cards}</div>
  `;
}

function renderScreenerTable() {
  const tbody = $('screenerBody');
  if (!lastScreenData || !Array.isArray(lastScreenData.results)) return;

  const q = ($('resultSearch').value || '').trim().toUpperCase();
  const filtered = lastScreenData.results.filter((item) => {
    if (q && !item.ticker.includes(q)) return false;
    if (activeFilter === 'OPEN CSP') return item.verdict === 'OPEN CSP';
    if (activeFilter === '4PLUS') return (item.gatesPassed || 0) >= 4;
    if (activeFilter === 'WATCH') return item.verdict === 'WATCH';
    if (activeFilter === 'AFFORDABLE') {
      const cashGate = (item.gateChecklist || []).find((g) => g.id === 'Cash');
      return Boolean(cashGate?.pass);
    }
    return true;
  });

  const totalFiltered = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / screenerPageSize));
  if (screenerPage > totalPages) screenerPage = totalPages;
  if (screenerPage < 1) screenerPage = 1;

  const startIdx = (screenerPage - 1) * screenerPageSize;
  const endIdx = Math.min(startIdx + screenerPageSize, totalFiltered);
  const pageItems = filtered.slice(startIdx, endIdx);

  $('filterSummary').textContent = `${totalFiltered} matched / ${lastScreenData.results.length} screened`;

  const pagBar = $('screenerPagination');
  if (!totalFiltered) {
    pagBar.classList.add('hidden');
    tbody.innerHTML = '<tr><td colspan="10" class="empty-cell">No tickers match this filter. Try "4+ Gates" or "All".</td></tr>';
    return;
  }

  pagBar.classList.remove('hidden');
  $('paginationInfo').textContent = `Showing ${startIdx + 1}–${endIdx} of ${totalFiltered} ticker(s)`;
  $('paginationPageLabel').textContent = `Page ${screenerPage} of ${totalPages}`;
  $('btnPageFirst').disabled = screenerPage <= 1;
  $('btnPagePrev').disabled = screenerPage <= 1;
  $('btnPageNext').disabled = screenerPage >= totalPages;
  $('btnPageLast').disabled = screenerPage >= totalPages;

  tbody.innerHTML = '';
  for (const item of pageItems) {
    if (item.error) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td><strong>${item.ticker}</strong></td><td><span class="pill pill-red">ERROR</span></td><td colspan="8" class="muted">${item.error}</td>`;
      tbody.appendChild(tr);
      continue;
    }

    const tr = document.createElement('tr');
    const etfBadge = item.isEtf ? '<span class="sub-line">ETF</span>' : '<span class="sub-line">Equity</span>';
    const earnText = item.isEtf
      ? '<span class="text-green">No Earnings</span>'
      : (item.blockingEarn ? `<span class="text-red">${item.blockingEarn}</span>` : '<span class="text-green">Clear</span>');

    const gateDots = (item.gateChecklist || []).map((g) =>
      `<span class="gate-dot ${g.pass ? 'pass' : 'fail'}" title="${g.name}: ${g.pass ? 'Passed' : 'Failed'}">${g.id} ${g.pass ? '✓' : '✗'}</span>`
    ).join('');
    const scoreClass = item.gatesPassed === 5 ? 'pill-green' : (item.gatesPassed >= 4 ? 'pill-amber' : 'pill-red');

    // Explicit 4-part Chart Signal checks (fallback safely if server returned legacy shape)
    const cc = item.chartChecks || {
      trend: { pass: item.spot > item.sma, smaWindow: Number($('pSmaWindow')?.value || 200) },
      rsi: { pass: item.rsi14 <= Number($('pRsiMax')?.value || 50), actual: item.rsi14, max: Number($('pRsiMax')?.value || 50) },
      vol: { pass: item.hv30 >= item.hvMed * Number($('pHvMult')?.value || 0.9), actualPct: item.hv30, floorPct: item.hvMed * Number($('pHvMult')?.value || 0.9) },
      candle: { pass: item.candleScore >= Number($('pMinCandle')?.value || 1), actual: item.candleScore, min: Number($('pMinCandle')?.value || 1) },
      failedList: [],
    };
    const chartSubStripHtml = `
      <div class="chart-sub-strip" title="Chart Gate requires ALL 4 sub-checks to pass">
        <span class="chart-sub-dot ${cc.trend.pass ? 'pass' : 'fail'}" title="Trend: Spot $${item.spot.toFixed(2)} vs SMA${cc.trend.smaWindow} $${item.sma.toFixed(2)}">SMA ${cc.trend.pass ? '✓' : '✗'}</span>
        <span class="chart-sub-dot ${cc.rsi.pass ? 'pass' : 'fail'}" title="Pullback: RSI ${item.rsi14.toFixed(1)} must be ≤ ${cc.rsi.max}">RSI ${cc.rsi.pass ? '✓' : '✗'}</span>
        <span class="chart-sub-dot ${cc.vol.pass ? 'pass' : 'fail'}" title="Volatility: HV30 ${item.hv30.toFixed(1)}% must be ≥ ${cc.vol.floorPct.toFixed(1)}%">HV ${cc.vol.pass ? '✓' : '✗'}</span>
        <span class="chart-sub-dot ${cc.candle.pass ? 'pass' : 'fail'}" title="Candlestick: Score ${item.candleScore >= 0 ? '+' : ''}${item.candleScore} must be ≥ +${cc.candle.min}">Cdl ${cc.candle.pass ? '✓' : '✗'}</span>
      </div>
      ${cc.failedList?.length ? `<div class="chart-fail-note">Blocked: ${cc.failedList.join(' • ')}</div>` : ''}
    `;

    // Inline pass/fail tags for Trend, RSI, HV, Candle
    const trendTagHtml = `<span class="metric-tag ${cc.trend.pass ? 'pass' : 'fail'}" title="Spot must be above SMA${cc.trend.smaWindow} ($${item.sma.toFixed(2)})">${cc.trend.pass ? '✓' : '✗'} ${cc.trend.pass ? '>' : '<'} SMA${cc.trend.smaWindow} (${item.smaDistPct >= 0 ? '+' : ''}${item.smaDistPct.toFixed(1)}%)</span>`;
    const rsiTagHtml = `<span class="metric-tag ${cc.rsi.pass ? 'pass' : 'fail'}" title="RSI(14) must be ≤ ${cc.rsi.max}">${cc.rsi.pass ? '✓' : '✗'} RSI ${item.rsi14.toFixed(1)} ${cc.rsi.pass ? '≤' : '>'} ${cc.rsi.max}</span>`;
    const hvTagHtml = `<span class="metric-tag ${cc.vol.pass ? 'pass' : 'fail'}" title="HV30 must be ≥ ${cc.vol.floorPct.toFixed(1)}% (${cc.vol.mult || 0.9}x median ${item.hvMed.toFixed(1)}%)">${cc.vol.pass ? '✓' : '✗'} HV ${item.hv30.toFixed(1)}% ${cc.vol.pass ? '≥' : '<'} ${cc.vol.floorPct.toFixed(1)}%</span>`;
    const candleTagHtml = `<span class="metric-tag ${cc.candle.pass ? 'pass' : 'fail'}" title="Candlestick composite score must be ≥ +${cc.candle.min}">${cc.candle.pass ? '✓' : '✗'} ${item.candleScore >= 0 ? '+' : ''}${item.candleScore} ${cc.candle.pass ? '≥' : '<'} +${cc.candle.min}</span>`;

    // Contract Expiry + Weekday + Strike Step + Live/Estimate Badge
    const expMeta = item.expiryMeta || { weekday: 'Fri', isHolidayAdjusted: false, isMonthly: false };
    const isLiveChain = Boolean(item.liveOpt);
    const stepLabel = item.strikeStep ? `$${item.strikeStep} step` : 'OCC step';
    const holidayBadge = expMeta.isHolidayAdjusted
      ? `<span class="contract-badge holiday" title="${expMeta.holidayName || 'Friday is a US market holiday — shifted to Thursday'}">Thu (Holiday Adj.)</span>`
      : '';
    const contractBadgeHtml = isLiveChain
      ? `<span class="contract-badge live" title="Real listed contract from Yahoo Finance option chain (${stepLabel})">Live Chain • ${stepLabel}</span>`
      : `<span class="contract-badge est" title="Black-Scholes estimate snapped to Friday/holiday-Thursday expiry & ${stepLabel}">Est. • ${stepLabel}</span>
         <button class="btn-inline-link" type="button" data-verify-chain="${item.ticker}">Verify Chain</button>`;
    const liqText = isLiveChain
      ? `Cr $${item.recCredit.toFixed(0)} • OI ${item.liveOpt.oi.toLocaleString()} • Spr ${item.liveOpt.spreadPct.toFixed(1)}%`
      : `Est. Cr $${item.recCredit.toFixed(0)} • Δ ${(item.estDelta ?? -0.28).toFixed(2)}`;

    // Inline candlestick SVG: matched pattern diagram OR actual last 3 bars mini-chart
    const primaryPat = (item.candlePatterns || [])[0];
    const matchedGuide = primaryPat ? candleGuideMap.get(primaryPat) : null;
    const inlineSvg = matchedGuide ? matchedGuide.miniSvg : drawActualBarsSvg(item.recentBars, 40, 40);
    const svgTitle = matchedGuide
      ? `${primaryPat}: ${matchedGuide.layman}`
      : 'Last 3 daily OHLC candles (click for full candlestick guide)';

    tr.innerHTML = `
      <td><strong>${item.ticker}</strong>${etfBadge}</td>
      <td><span class="pill ${verdictPillClass(item.verdict)}">${item.verdict}</span></td>
      <td>
        <div class="gate-score-wrap">
          <span class="pill ${scoreClass}">${item.gatesPassed}/${item.totalGates} Gates</span>
          <div class="gate-dots">${gateDots}</div>
          ${chartSubStripHtml}
        </div>
      </td>
      <td>
        <strong>$${item.spot.toFixed(2)}</strong>
        <div class="metric-stack">${trendTagHtml}</div>
      </td>
      <td>
        <div class="metric-stack">
          ${rsiTagHtml}
          ${hvTagHtml}
        </div>
      </td>
      <td>
        <div class="candle-cell">
          <div class="mini-candle-svg" title="${svgTitle}" data-open-guide="1">${inlineSvg}</div>
          <div>
            ${candleTagHtml}
            <button class="candle-link sub-line" data-open-guide="1">${item.candlePatterns.slice(0, 2).join(', ') || '3d Bars'} ⓘ</button>
          </div>
        </div>
      </td>
      <td>${earnText}</td>
      <td>
        <strong>${formatStrike(item.recStrike)}P</strong> <span class="muted">· ${item.recExpiry} (${expMeta.weekday}, ${item.recDte}d)</span>
        <span class="sub-line">${liqText}</span>
        <div class="contract-meta">${contractBadgeHtml}${holidayBadge}</div>
      </td>
      <td>$${item.collateral.toLocaleString()}<span class="sub-line">${item.annualizedRoc.toFixed(1)}% ann. ROC</span></td>
      <td style="display:flex; flex-direction:column; gap:5px;">
        ${item.verdict === 'OPEN CSP' ? `<button class="btn btn-primary btn-sm" data-log="${item.ticker}">Log CSP</button>` : ''}
        <button class="btn btn-outline btn-sm" data-toggle-row="${item.ticker}">${breakdownsExpanded ? 'Hide' : 'Details'}</button>
      </td>
    `;
    tbody.appendChild(tr);

    const rTr = document.createElement('tr');
    rTr.className = `rationale-row${breakdownsExpanded ? '' : ' collapsed'}`;
    rTr.dataset.detailFor = item.ticker;
    rTr.innerHTML = `<td colspan="10">${renderGateCardsHtml(item)}</td>`;
    tbody.appendChild(rTr);

    const logBtn = tr.querySelector(`button[data-log="${item.ticker}"]`);
    if (logBtn) logBtn.addEventListener('click', () => logPosition(item));

    const verifyBtn = tr.querySelector(`button[data-verify-chain="${item.ticker}"]`);
    if (verifyBtn) verifyBtn.addEventListener('click', () => verifyLiveChainForRow(item, verifyBtn));

    const toggleBtn = tr.querySelector(`button[data-toggle-row="${item.ticker}"]`);
    toggleBtn.addEventListener('click', () => {
      const isCollapsed = rTr.classList.toggle('collapsed');
      toggleBtn.textContent = isCollapsed ? 'Details' : 'Hide';
    });

    tr.querySelectorAll('[data-open-guide]').forEach((el) => {
      el.addEventListener('click', () => $('candleModal').classList.remove('hidden'));
    });
  }
}

async function runLiveScreen(opts = {}) {
  const btn = $('btnRunScreen');
  btn.disabled = true;
  btn.textContent = `Screening (${watchlist.length})...`;
  if (!opts.triggeredBySchedule) hideBanner();
  $('screenerBody').innerHTML = `<tr><td colspan="10" class="empty-cell">Screening ${watchlist.length} tickers in parallel batches (prices, earnings &amp; option chains)...</td></tr>`;

  try {
    const params = readParamsFromUI();
    const resp = await fetch('/api/screen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tickers: watchlist, params }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    lastScreenData = data;

    $('lastScreened').textContent = `Last screened ${data.summary?.totalScreened || 0} tickers at ${new Date(data.screenedAt).toLocaleString()}${opts.triggeredBySchedule ? ` (Auto: ${opts.triggeredBySchedule})` : ''}`;
    updateKpis(data.summary?.openSignals ?? 0);

    const configured = Boolean(data.summary?.emailDeliveryConfigured);
    const emailPill = $('emailProviderPill');
    emailPill.className = `pill ${configured ? 'pill-green' : 'pill-amber'}`;
    emailPill.textContent = configured ? 'Email Connected' : 'Email Setup Needed';
    $('alertStatusNote').textContent = configured
      ? 'Automated email alerts active on US trading days at 9:25, 10:25 & 11:25 AM ET.'
      : 'In-browser auto-scan runs on US trading days at 9:25, 10:25 & 11:25 AM ET. Connect an email provider to receive unattended background emails.';

    screenerPage = 1;
    renderScreenerTable();

    if (opts.triggeredBySchedule) {
      const openCount = data.summary?.openSignals ?? 0;
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(`Wheel Cockpit (${opts.triggeredBySchedule})`, {
          body: openCount > 0 ? `${openCount} ticker(s) passed 5/5 gates for OPEN CSP!` : 'Scan complete — 0 tickers passed all 5 gates.',
        });
      }
      if (openCount > 0 && $('pAlertEmail').value.trim()) {
        dispatchAlertDigest(false);
      }
    }
  } catch (err) {
    showBanner(`Live screen error: ${err instanceof Error ? err.message : err}`, 'error');
    $('screenerBody').innerHTML = '<tr><td colspan="10" class="empty-cell">Unable to load live screen. Try again.</td></tr>';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run Live Screen';
  }
}

async function initFirebase() {
  try {
    const resp = await fetch('/firebase-applet-config.json');
    if (!resp.ok) return;
    const cfg = await resp.json();
    if (!cfg?.apiKey || !cfg?.projectId) return;
    const app = initializeApp(cfg);
    auth = getAuth(app);
    db = getFirestore(app, cfg.firestoreDatabaseId);
    onAuthStateChanged(auth, (user) => {
      renderAuthUI(user);
      if (user) {
        loadUserConfig(user);
        subscribeUserPositions(user);
      } else {
        subscribeUserPositions(null);
      }
    });
  } catch (err) {
    console.warn('Firebase init skipped:', err);
  }
}

// --- Navigation Tabs ---
function switchView(view) {
  $('viewScreener').classList.toggle('hidden', view !== 'screener');
  $('viewJournal').classList.toggle('hidden', view !== 'journal');
  $('viewMethodology').classList.toggle('hidden', view !== 'methodology');
  $('tabScreener').classList.toggle('active', view === 'screener');
  $('tabJournal').classList.toggle('active', view === 'journal');
  $('tabMethodology').classList.toggle('active', view === 'methodology');
  if (view === 'journal') renderTradeJournal();
}

$('tabScreener').addEventListener('click', () => switchView('screener'));
$('tabJournal').addEventListener('click', () => switchView('journal'));
$('tabMethodology').addEventListener('click', () => switchView('methodology'));
$('btnBackToScreener').addEventListener('click', () => switchView('screener'));

// --- Trade Journal Event Wiring ---
$('btnNewTrade').addEventListener('click', () => openTradeModal());
$('btnCloseTradeModal').addEventListener('click', () => $('tradeModal').classList.add('hidden'));
$('btnCancelTradeModal').addEventListener('click', () => $('tradeModal').classList.add('hidden'));
$('tradeModal').addEventListener('click', (e) => {
  if (e.target === $('tradeModal')) $('tradeModal').classList.add('hidden');
});

['tfOpenDate', 'tfStrike', 'tfContracts', 'tfLegType', 'tfNetCredit', 'tfStatus', 'tfCloseDate', 'tfClosePrice'].forEach((id) => {
  $(id).addEventListener('input', updateTradeModalPreview);
  $(id).addEventListener('change', updateTradeModalPreview);
});

$('btnGenAiRemark').addEventListener('click', async () => {
  const ticker = $('tfTicker').value.trim().toUpperCase();
  if (!/^[A-Z0-9.-]{1,10}$/.test(ticker)) {
    showBanner('Enter a valid ticker symbol first before generating the AI 5-Signal remark.', 'error');
    return;
  }
  const btn = $('btnGenAiRemark');
  btn.disabled = true;
  btn.textContent = 'Analyzing 5 Signals...';
  try {
    const cachedSnap = (lastScreenData?.results || []).find((r) => r.ticker === ticker) || null;
    const ai = await fetchAiFiveSignalRemark(ticker, {
      legType: $('tfLegType').value,
      strike: Number($('tfStrike').value) || 0,
      expiry: $('tfExpiry').value,
      netCredit: Number($('tfNetCredit').value) || 0,
      contracts: Number($('tfContracts').value) || 1,
      screenItem: cachedSnap,
    });
    $('tfAiSummary').value = ai.summary || '';
    if (ai.gatesPassed != null) $('tfGatesPassed').value = ai.gatesPassed;
    if (ai.entryDelta && !$('tfEntryDelta').value) $('tfEntryDelta').value = ai.entryDelta;
    if (ai.recStrike && !$('tfStrike').value) $('tfStrike').value = ai.recStrike;
    if (ai.recExpiry && !$('tfExpiry').value) $('tfExpiry').value = ai.recExpiry;
    if (ai.recCredit && !Number($('tfNetCredit').value)) $('tfNetCredit').value = ai.recCredit;
    updateTradeModalPreview();
  } catch (err) {
    showBanner(`AI remark error: ${err instanceof Error ? err.message : err}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Generate AI 5-Signal Remark';
  }
});

$('tradeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const user = await ensureSignedIn();
  if (!user) return;
  const editId = $('tfId').value;
  const existing = editId ? openPositions.find((p) => p.id === editId) : null;
  const payload = buildPositionPayload(user.uid, {
    ticker: existing ? existing.ticker : $('tfTicker').value,
    legType: existing ? existing.legType : $('tfLegType').value,
    openDate: $('tfOpenDate').value,
    strike: $('tfStrike').value,
    expiry: $('tfExpiry').value,
    contracts: $('tfContracts').value,
    netCredit: $('tfNetCredit').value,
    entryDelta: $('tfEntryDelta').value,
    gatesPassed: $('tfGatesPassed').value,
    status: $('tfStatus').value,
    closeDate: $('tfCloseDate').value,
    closePrice: $('tfClosePrice').value,
    aiSummary: $('tfAiSummary').value,
    rationale: $('tfRationale').value,
    openedAt: existing ? existing.openedAt : new Date().toISOString(),
  });
  try {
    if (editId) {
      await setDoc(doc(db, 'wheelPositions', editId), payload);
      showBanner(`Updated ${payload.ticker} trade in your journal.`, 'success');
    } else {
      await addDoc(collection(db, 'wheelPositions'), payload);
      showBanner(`Logged ${payload.ticker} ($${payload.strike} ${payload.legType}) to your Trade Journal.`, 'success');
    }
    $('tradeModal').classList.add('hidden');
    runLiveScreen();
  } catch (err) {
    handleFirestoreError(err, editId ? 'update' : 'create', editId ? `wheelPositions/${editId}` : 'wheelPositions');
  }
});

// Close Trade Modal Wiring
$('btnCancelCloseModal').addEventListener('click', () => $('closeTradeModal').classList.add('hidden'));
$('btnCancelCloseBtn').addEventListener('click', () => $('closeTradeModal').classList.add('hidden'));
$('closeTradeModal').addEventListener('click', (e) => {
  if (e.target === $('closeTradeModal')) $('closeTradeModal').classList.add('hidden');
});
['cfCloseDate', 'cfClosePrice', 'cfStatus'].forEach((id) => {
  $(id).addEventListener('input', updateCloseModalPreview);
  $(id).addEventListener('change', updateCloseModalPreview);
});

$('closeTradeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const user = await ensureSignedIn();
  if (!user) return;
  const id = $('cfId').value;
  const pos = openPositions.find((p) => p.id === id);
  if (!pos) return;
  const newStatus = $('cfStatus').value;
  const note = $('cfNote').value.trim();
  const combinedRationale = note
    ? (pos.rationale ? `${pos.rationale} | Exit: ${note}` : `Exit: ${note}`)
    : pos.rationale;
  const payload = buildPositionPayload(user.uid, {
    ...pos,
    status: newStatus,
    closeDate: $('cfCloseDate').value,
    closePrice: newStatus === 'EXPIRED' ? 0 : $('cfClosePrice').value,
    rationale: combinedRationale,
  });
  try {
    await setDoc(doc(db, 'wheelPositions', id), payload);
    $('closeTradeModal').classList.add('hidden');
    showBanner(`Closed ${pos.ticker} (${newStatus}) — Profit: ${payload.profit >= 0 ? '+' : '-'}$${Math.abs(payload.profit).toFixed(2)} (${payload.returnPct >= 0 ? '+' : ''}${payload.returnPct.toFixed(2)}%).`, 'success');
    runLiveScreen();
    if (newStatus === 'ROLLED') {
      openTradeModal(null, {
        ticker: pos.ticker,
        legType: 'CSP',
        openDate: payload.closeDate,
        strike: pos.strike,
        netCredit: payload.closePrice,
        rationale: `Roll over previous ${pos.ticker} $${pos.strike} position`,
      });
    }
  } catch (err) {
    handleFirestoreError(err, 'update', `wheelPositions/${id}`);
  }
});

// Journal Filters & Import/Export
$('journalSearch').addEventListener('input', renderTradeJournal);
document.querySelectorAll('.j-filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.j-filter-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    journalFilter = btn.dataset.jfilter || 'ALL';
    renderTradeJournal();
  });
});

$('btnExportCsv').addEventListener('click', exportJournalCsv);

$('csvImportInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) {
      showBanner('CSV file must have a header row and at least one trade row.', 'error');
      return;
    }
    const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
    const col = (...names) => headers.findIndex((h) => names.some((n) => h.includes(n)));
    const iDate = col('open date', 'date');
    const iSym = col('symbol', 'ticker');
    const iType = col('type');
    const iStrike = col('strike');
    const iExp = col('expir');
    const iCredit = col('net credit', 'credit');
    const iCDate = col('close date');
    const iCPrice = col('close price', 'price');
    const iContracts = col('contract');
    const iDelta = col('delta');
    const iAi = col('ai 5-signal', 'ai summary');
    const iRem = col('reason', 'remark', 'note');

    const parsed = [];
    for (let r = 1; r < lines.length; r++) {
      const cells = parseCsvLine(lines[r]);
      const ticker = (cells[iSym] || '').trim().toUpperCase();
      if (!/^[A-Z0-9.-]{1,10}$/.test(ticker)) continue;
      const rawType = String(cells[iType] || '').toLowerCase();
      const legType = rawType.includes('call') ? 'CC' : rawType.includes('share') ? 'SHARES' : 'CSP';
      const closeDate = iCDate >= 0 ? normalizeDateInput(cells[iCDate]) : '';
      const rawRem = iRem >= 0 ? cells[iRem] || '' : '';
      const status = !closeDate ? 'OPEN' : (rawRem.toLowerCase().includes('roll') ? 'ROLLED' : 'CLOSED');
      parsed.push({
        openDate: iDate >= 0 ? normalizeDateInput(cells[iDate]) : getEtNow().dateIso,
        ticker,
        legType,
        strike: iStrike >= 0 ? parseAccountingNumber(cells[iStrike]) : 1,
        expiry: iExp >= 0 ? normalizeDateInput(cells[iExp]) : '',
        contracts: iContracts >= 0 ? Math.max(1, parseAccountingNumber(cells[iContracts])) : 1,
        netCredit: iCredit >= 0 ? Math.max(0, parseAccountingNumber(cells[iCredit])) : 0,
        closeDate,
        closePrice: iCPrice >= 0 ? Math.max(0, parseAccountingNumber(cells[iCPrice])) : 0,
        entryDelta: iDelta >= 0 ? parseAccountingNumber(cells[iDelta]) : 0,
        status,
        aiSummary: iAi >= 0 ? cells[iAi] || '' : '',
        rationale: rawRem,
      });
    }
    if (!parsed.length) {
      showBanner('No valid trade rows found in CSV.', 'error');
      return;
    }
    await importTradesBatch(parsed, file.name);
  } catch (err) {
    showBanner(`CSV import failed: ${err instanceof Error ? err.message : err}`, 'error');
  } finally {
    e.target.value = '';
  }
});

// --- Universe Presets ---
$('btnPresetSp200').addEventListener('click', () => { watchlist = [...SP200_QQQ_TICKERS]; renderTickerChips(); });
$('btnPresetQqq').addEventListener('click', () => { watchlist = [...QQQ_TICKERS]; renderTickerChips(); });
$('btnPresetCore').addEventListener('click', () => { watchlist = [...CORE_TICKERS]; renderTickerChips(); });
$('btnPresetEtf').addEventListener('click', () => { watchlist = [...ETF_TICKERS]; renderTickerChips(); });

// --- Filter Bar & Pagination ---
$('resultSearch').addEventListener('input', () => { screenerPage = 1; renderScreenerTable(); });
document.querySelectorAll('.filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    activeFilter = btn.dataset.filter || 'ALL';
    screenerPage = 1;
    renderScreenerTable();
  });
});

$('screenerPageSize').addEventListener('change', () => {
  screenerPageSize = Number($('screenerPageSize').value) || 25;
  screenerPage = 1;
  renderScreenerTable();
});
$('btnPageFirst').addEventListener('click', () => { screenerPage = 1; renderScreenerTable(); });
$('btnPagePrev').addEventListener('click', () => { screenerPage = Math.max(1, screenerPage - 1); renderScreenerTable(); });
$('btnPageNext').addEventListener('click', () => { screenerPage += 1; renderScreenerTable(); });
$('btnPageLast').addEventListener('click', () => { screenerPage = 9999; renderScreenerTable(); });

// --- Event Wiring ---
$('btnRunScreen').addEventListener('click', () => runLiveScreen());
$('btnSaveSettings').addEventListener('click', saveUserConfig);
$('btnResetDefaults').addEventListener('click', () => applyConfigToUI(DEFAULT_CONFIG));
$('btnSendAlertNow').addEventListener('click', () => dispatchAlertDigest(true));
$('btnEnableBrowserNotify').addEventListener('click', async () => {
  if (!('Notification' in window)) {
    showBanner('Your browser does not support desktop notifications.', 'error');
    return;
  }
  const perm = await Notification.requestPermission();
  showBanner(perm === 'granted' ? 'Browser notifications enabled for market-open auto-scans.' : `Notification permission: ${perm}`, perm === 'granted' ? 'success' : 'info');
});

$('btnCandleGuide').addEventListener('click', () => $('candleModal').classList.remove('hidden'));
$('btnCloseCandleModal').addEventListener('click', () => $('candleModal').classList.add('hidden'));
$('candleModal').addEventListener('click', (e) => {
  if (e.target === $('candleModal')) $('candleModal').classList.add('hidden');
});

$('btnToggleAllDetails').addEventListener('click', () => {
  breakdownsExpanded = !breakdownsExpanded;
  $('btnToggleAllDetails').textContent = breakdownsExpanded ? 'Collapse All Breakdowns' : 'Expand All Breakdowns';
  document.querySelectorAll('tr.rationale-row').forEach((r) => r.classList.toggle('collapsed', !breakdownsExpanded));
  document.querySelectorAll('button[data-toggle-row]').forEach((b) => { b.textContent = breakdownsExpanded ? 'Hide' : 'Details'; });
});

$('btnAddTicker').addEventListener('click', () => {
  const input = $('newTickerInput');
  const sym = input.value.trim().toUpperCase();
  if (/^[A-Z0-9.-]{1,10}$/.test(sym) && !watchlist.includes(sym) && watchlist.length < 260) {
    watchlist.unshift(sym);
    renderTickerChips();
    input.value = '';
  }
});
$('newTickerInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('btnAddTicker').click();
});

document.querySelectorAll('input[type="range"]').forEach((slider) => {
  slider.addEventListener('input', syncSliderLabels);
});
['pAlertEnabled', 'pAlertPreOpen', 'pAlertPostOpen', 'pAlertTradingDaysOnly'].forEach((id) => {
  $(id).addEventListener('change', checkMarketAutoScanTick);
});

renderAuthUI(null);
applyConfigToUI(DEFAULT_CONFIG);
initFirebase();
checkMarketAutoScanTick();
setInterval(checkMarketAutoScanTick, 30000);
runLiveScreen();
