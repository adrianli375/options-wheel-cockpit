// US Stock Universes & NYSE/Nasdaq Trading-Day Holiday Calendar

export const CORE_TICKERS = [
  'NVDA', 'ANT', 'VZ', 'RBLX', 'NFLX', 'BAC', 'KO', 'CSCO', 'AAPL', 'MSFT', 'XLF', 'EEM', 'TLT',
];

export const ETF_TICKERS = [
  'XLF', 'EEM', 'TLT', 'IWM', 'GDX', 'SLV', 'KRE', 'EWZ', 'SPY', 'QQQ', 'XLK', 'XLE', 'XLV', 'XLI', 'XLP', 'XLU',
];

// Nasdaq-100 (QQQ) core constituents + ANT
export const QQQ_TICKERS = [
  'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'AVGO', 'GOOGL', 'GOOG', 'TSLA', 'COST',
  'NFLX', 'AMD', 'PEP', 'LIN', 'ADBE', 'CSCO', 'TMUS', 'TXN', 'QCOM', 'INTU',
  'AMGN', 'ISRG', 'CMCSA', 'AMAT', 'BKNG', 'HON', 'VRTX', 'GILD', 'ADP', 'PANW',
  'MU', 'ADI', 'SBUX', 'KLAC', 'LRCX', 'MELI', 'INTC', 'MDLZ', 'REGN', 'SNPS',
  'CDNS', 'CRWD', 'PYPL', 'MAR', 'ORLY', 'CTAS', 'ASML', 'CSX', 'ABNB', 'FTNT',
  'WDAY', 'PCAR', 'NXPI', 'MNST', 'ROP', 'CEG', 'CPRT', 'PAYX', 'AEP', 'KDP',
  'ROST', 'ODFL', 'DASH', 'FAST', 'FANG', 'DDOG', 'MRVL', 'EA', 'VRSK', 'BKR',
  'CTSH', 'KHC', 'EXC', 'XEL', 'GEHC', 'CCEP', 'TEAM', 'IDXX', 'ZS', 'TTD',
  'ON', 'CDW', 'ANSS', 'CSGP', 'DXCM', 'BIIB', 'GFS', 'ILMN', 'WBD', 'ARM',
  'PLTR', 'APP', 'MSTR', 'AXON', 'LULU', 'MRNA', 'MDB', 'PDD', 'AZN', 'ANT',
];

// Top ~200 S&P 500 constituents combined with QQQ + ANT + user staples
export const SP200_QQQ_TICKERS = Array.from(new Set([
  // Top S&P 500 Mega & Large Caps
  'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'BRK-B', 'AVGO', 'TSLA', 'LLY',
  'WMT', 'JPM', 'V', 'XOM', 'UNH', 'ORCL', 'MA', 'HD', 'PG', 'COST',
  'JNJ', 'ABBV', 'NFLX', 'BAC', 'CRM', 'CVX', 'KO', 'MRK', 'TMUS', 'AMD',
  'PEP', 'ACN', 'LIN', 'TMO', 'MCD', 'CSCO', 'ABT', 'WFC', 'ADBE', 'GE',
  'PM', 'IBM', 'DIS', 'TXN', 'QCOM', 'ISRG', 'VZ', 'INTU', 'NOW', 'CAT',
  'GS', 'AXP', 'RTX', 'AMGN', 'SPGI', 'PFE', 'BKNG', 'T', 'MS', 'LOW',
  'BLK', 'UBER', 'NEE', 'UNP', 'HON', 'AMAT', 'SYK', 'PGR', 'ETN', 'TJX',
  'C', 'SCHW', 'VRTX', 'DE', 'ADP', 'BA', 'COP', 'LMT', 'BSX', 'PANW',
  'FI', 'GILD', 'MMC', 'MDT', 'BMY', 'CB', 'SBUX', 'ADI', 'MU', 'ANET',
  'LRCX', 'KLAC', 'PLD', 'CI', 'CME', 'UPS', 'SO', 'AMT', 'ICE', 'DUK',
  'NKE', 'MO', 'ELV', 'SHW', 'KLAC', 'PH', 'EQIX', 'CRWD', 'CMCSA', 'INTC',
  'PYPL', 'MDLZ', 'REGN', 'SNPS', 'CDNS', 'WM', 'AON', 'PNC', 'USB', 'ITW',
  'EOG', 'CL', 'NOC', 'GD', 'EMR', 'MCO', 'TGT', 'CVS', 'ORLY', 'MAR',
  'SLB', 'CSX', 'APD', 'FCX', 'FDX', 'MSI', 'TT', 'TDG', 'CTAS', 'MMM',
  'WELL', 'CEG', 'AJG', 'MCK', 'ECL', 'HCA', 'WMB', 'CARR', 'NSC', 'PSA',
  'OKE', 'PCAR', 'NXPI', 'TRV', 'TFC', 'AFL', 'ROP', 'AEP', 'SRE', 'KMI',
  'COF', 'GWW', 'MET', 'F', 'GM', 'DLR', 'ALL', 'PRU', 'O', 'SPG',
  'BK', 'JCI', 'PSX', 'MPC', 'VLO', 'DHI', 'LEN', 'AMP', 'CPRT', 'PAYX',
  'AIG', 'TEL', 'CMG', 'KMB', 'CCI', 'BKR', 'HUM', 'EW', 'HLT', 'ROST',
  'MSCI', 'KR', 'D', 'EXC', 'VRSK', 'FAST', 'ODFL', 'EA', 'YUM', 'SYY',
  'FIS', 'GIS', 'HSY', 'KDP', 'XEL', 'CTSH', 'DD', 'PPG', 'ED', 'WEC',
  // User staples & explicitly requested tickers
  'ANT', 'RBLX', 'XLF', 'EEM', 'TLT',
  // Merge full QQQ list
  ...QQQ_TICKERS,
]));

// --- NYSE / Nasdaq US Market Holiday Calendar ---
function easterSunday(year) {
  // Anonymous Gregorian algorithm
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3=Mar, 4=Apr
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function nthWeekdayOfMonth(year, month1, weekday0Sun, n) {
  const first = new Date(Date.UTC(year, month1 - 1, 1));
  const offset = (weekday0Sun - first.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month1 - 1, 1 + offset + (n - 1) * 7));
}

function lastWeekdayOfMonth(year, month1, weekday0Sun) {
  const last = new Date(Date.UTC(year, month1, 0));
  const offset = (last.getUTCDay() - weekday0Sun + 7) % 7;
  return new Date(Date.UTC(year, month1 - 1, last.getUTCDate() - offset));
}

function observedFixedHoliday(year, month1, day) {
  const dt = new Date(Date.UTC(year, month1 - 1, day));
  const dow = dt.getUTCDay();
  if (dow === 6) return new Date(Date.UTC(year, month1 - 1, day - 1)); // Sat -> Fri
  if (dow === 0) return new Date(Date.UTC(year, month1 - 1, day + 1)); // Sun -> Mon
  return dt;
}

function fmtUtcIso(dt) {
  return dt.toISOString().slice(0, 10);
}

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function getUsMarketHolidays(year) {
  const holidays = new Map();
  // Fixed holidays (observed)
  holidays.set(fmtUtcIso(observedFixedHoliday(year, 1, 1)), "New Year's Day");
  // Next year's Jan 1 can be observed on Dec 31 of current year
  const nextNy = observedFixedHoliday(year + 1, 1, 1);
  if (nextNy.getUTCFullYear() === year) {
    holidays.set(fmtUtcIso(nextNy), "New Year's Day (Observed)");
  }
  holidays.set(fmtUtcIso(nthWeekdayOfMonth(year, 1, 1, 3)), 'Martin Luther King Jr. Day');
  holidays.set(fmtUtcIso(nthWeekdayOfMonth(year, 2, 1, 3)), "Presidents' Day");
  const goodFriday = new Date(easterSunday(year).getTime() - 2 * MS_PER_DAY);
  holidays.set(fmtUtcIso(goodFriday), 'Good Friday');
  holidays.set(fmtUtcIso(lastWeekdayOfMonth(year, 5, 1)), 'Memorial Day');
  holidays.set(fmtUtcIso(observedFixedHoliday(year, 6, 19)), 'Juneteenth National Independence Day');
  holidays.set(fmtUtcIso(observedFixedHoliday(year, 7, 4)), 'Independence Day');
  holidays.set(fmtUtcIso(nthWeekdayOfMonth(year, 9, 1, 1)), 'Labor Day');
  holidays.set(fmtUtcIso(nthWeekdayOfMonth(year, 11, 4, 4)), 'Thanksgiving Day');
  holidays.set(fmtUtcIso(observedFixedHoliday(year, 12, 25)), 'Christmas Day');
  return holidays;
}

export function getEtNow(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const dateIso = `${parts.year}-${parts.month}-${parts.day}`;
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return { weekday: parts.weekday, year: Number(parts.year), dateIso, hour, minute };
}

export function checkUsTradingDay(dateIso) {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  if (dow === 0 || dow === 6) {
    return { isTradingDay: false, reason: dow === 6 ? 'Saturday (Weekend)' : 'Sunday (Weekend)' };
  }
  const holidays = getUsMarketHolidays(y);
  if (holidays.has(dateIso)) {
    return { isTradingDay: false, reason: `${holidays.get(dateIso)} (US Market Holiday)` };
  }
  return { isTradingDay: true, reason: 'Regular US Trading Day' };
}

export function nextUsTradingDay(fromDateIso) {
  const [y, m, d] = fromDateIso.split('-').map(Number);
  let cur = new Date(Date.UTC(y, m - 1, d));
  for (let i = 1; i <= 10; i++) {
    cur = new Date(cur.getTime() + MS_PER_DAY);
    const iso = fmtUtcIso(cur);
    if (checkUsTradingDay(iso).isTradingDay) return iso;
  }
  return fromDateIso;
}

export function isThirdFridayOfMonth(dateIso) {
  const [y, m] = dateIso.split('-').map(Number);
  const thirdFri = nthWeekdayOfMonth(y, m, 5, 3);
  const thirdFriIso = fmtUtcIso(thirdFri);
  if (dateIso === thirdFriIso) return true;
  // If 3rd Friday is a US market holiday (e.g. Good Friday), OCC standard monthly expiry shifts to Thursday
  if (!checkUsTradingDay(thirdFriIso).isTradingDay) {
    const thuIso = fmtUtcIso(new Date(thirdFri.getTime() - MS_PER_DAY));
    if (dateIso === thuIso) return true;
  }
  return false;
}

/**
 * Snaps a target DTE from `fromDateIso` to the nearest valid US equity option expiration:
 * - Standard Fridays (weekly or monthly) while enforcing a minimum DTE of 14 days.
 * - If that Friday is a US market holiday (e.g. Good Friday, July 4th observed, Christmas),
 *   automatically shifts to the preceding trading day (Thursday) per OCC rules.
 */
export function snapToOptionExpiry(fromDateIso, targetDte, minDte = 14) {
  const [y, m, d] = fromDateIso.split('-').map(Number);
  const baseMs = Date.UTC(y, m - 1, d);
  const safeDte = Math.max(minDte, Math.round(Number(targetDte) || 35));
  const targetMs = baseMs + safeDte * MS_PER_DAY;
  const targetDt = new Date(targetMs);
  const dow = targetDt.getUTCDay(); // 0=Sun..5=Fri..6=Sat

  // Preceding Friday (0..6 days back) and following Friday (0..6 days ahead)
  const backToFri = (dow - 5 + 7) % 7;
  const fwdToFri = (5 - dow + 7) % 7;
  const prevFriMs = targetMs - backToFri * MS_PER_DAY;
  const nextFriMs = targetMs + fwdToFri * MS_PER_DAY;

  const prevDte = Math.round((prevFriMs - baseMs) / MS_PER_DAY);
  const nextDte = Math.round((nextFriMs - baseMs) / MS_PER_DAY);

  let chosenMs;
  if (prevDte < minDte) {
    chosenMs = nextFriMs;
  } else if (Math.abs(prevDte - safeDte) <= Math.abs(nextDte - safeDte)) {
    chosenMs = prevFriMs;
  } else {
    chosenMs = nextFriMs;
  }

  let expiryIso = fmtUtcIso(new Date(chosenMs));
  let isHolidayAdjusted = false;
  let holidayName = null;

  // If Friday is a US market holiday, shift back to Thursday (previous trading day)
  const friStatus = checkUsTradingDay(expiryIso);
  if (!friStatus.isTradingDay) {
    isHolidayAdjusted = true;
    holidayName = friStatus.reason;
    let shiftMs = chosenMs;
    for (let i = 0; i < 4; i++) {
      shiftMs -= MS_PER_DAY;
      const candIso = fmtUtcIso(new Date(shiftMs));
      if (checkUsTradingDay(candIso).isTradingDay) {
        expiryIso = candIso;
        chosenMs = shiftMs;
        break;
      }
    }
  }

  const actualDte = Math.max(1, Math.round((chosenMs - baseMs) / MS_PER_DAY));
  const finalDow = new Date(chosenMs).getUTCDay();
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return {
    expiryDate: expiryIso,
    actualDte,
    weekday: dayNames[finalDow] || 'Fri',
    isHolidayAdjusted,
    holidayName,
    isMonthly: isThirdFridayOfMonth(expiryIso),
  };
}

