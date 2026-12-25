# Wheel Cockpit — Strict Cash-Secured Options Wheel Screener & Trade Journal

A zero-dependency full-stack web application, Python backtester, and reusable AI skill for running a **zero-margin Options Wheel strategy** (Cash-Secured Put → Assignment → Covered Call), adapted from the open-source [HKUDS/Vibe-Trading](https://github.com/HKUDS/Vibe-Trading) ([vibetrading.wiki](https://vibetrading.wiki/home/)) quantitative skill framework.

## Key Features

- **5-Gate Live Screener (251+ Tickers):** Screens the S&P 200 + QQQ universe (and customizable watchlists) in parallel batches against live Yahoo Finance OHLCV bars, earnings dates, and option chains with `10 / 25 / 50 / 100` rows-per-page pagination.
- **Interactive Strategy Sliders:** Tune capital, cash reserve buffer, target delta, DTE, SMA trend window, RSI ceiling, HV ratio, 13-pattern candlestick formula thresholds (shadow/body ratios & lookback), open interest floor, and max bid-ask spread in real time.
- **Visual Candlestick Guide:** Renders inline 40×40 candlestick pattern SVGs on every screener row alongside an interactive pattern & formula legend.
- **Cloud-Synced Trade Journal:** Full replacement for spreadsheet trade trackers—log, close, roll, edit, and filter trades per user in Cloud Firestore, generate **AI 5-Signal Remarks** from live market snapshots, and import/export CSV files.
- **Automated US Trading-Day Email Alerts:** Cloud Scheduler OIDC-authenticated endpoint (`/api/cron/scan`) skips US weekends and NYSE/Nasdaq market holidays automatically and emails `OPEN CSP` digests via Resend.
- **Standalone Python Backtester & Agent Skill:** Includes an A/B zero-dependency Python backtester (`short_put_poc_backtest.py`) and a portable `SKILL.md` strategy specification.

---

## Repository Structure

```text
.
├── server.js                              # Zero-dependency Node.js 22 HTTP server, screener engine, OIDC cron & email alerts
├── package.json                           # Node ESM entry point (no external npm dependencies)
├── public/
│   ├── index.html                         # Single-page UI (Live Screener, Trade Journal, Methodology & 5 Gates)
│   ├── styles.css                         # Dark trading-desk theme & responsive layout
│   ├── client.js                          # Frontend state, Firebase Auth/Firestore sync, pagination & Trade Journal
│   └── market-data.js                     # Shared ticker universes (S&P 200 + QQQ, QQQ, Core, ETFs) & US market holidays
├── firestore.rules                        # Per-user Firestore security rules (owner-scoped CRUD + schema validation)
├── firebase-blueprint.json                # Firestore collections & document schema documentation
├── firebase-applet-config.example.json    # Template for local Firebase Web SDK config (copy & fill before running)
├── .firebaserc.example                    # Template for Firebase project alias
├── short_put_poc_backtest.py              # Zero-dependency Python 3 A/B Options Wheel backtester
└── skills/
    └── options-wheel-strategy/
        └── SKILL.md                       # Portable strategy skill specification
```

---

## The 5 Screening Gates

Every candidate ticker must pass all five gates before earning a green **`OPEN CSP`** verdict:

| Gate | Name | What It Checks |
| :--- | :--- | :--- |
| **1** | **Liq** (Liquidity) | Minimum 20-day average dollar volume to avoid illiquid underlyings. |
| **2** | **Earn** (Earnings Blackout) | Blocks puts whose expiration window crosses an upcoming earnings release (plus configurable buffer days). Broad/sector ETFs pass automatically. |
| **3** | **Chart** (Trend, Pullback & Vol) | Spot above SMA trend filter, RSI below pullback ceiling, 20-day HV elevated vs. median HV, and 13-pattern bullish candlestick score meeting threshold. |
| **4** | **Chain** (Option Liquidity) | Live target-delta / target-DTE put contract meets minimum Open Interest and maximum Bid-Ask spread %. |
| **5** | **Cash** (Zero-Margin Budget) | Contract collateral (`Strike × 100`) fits inside remaining deployable cash (`Capital × (1 - Reserve%) - Open Collateral`) with zero margin. |

See [`skills/options-wheel-strategy/SKILL.md`](skills/options-wheel-strategy/SKILL.md) for the full rulebook, assignment handling, and Covered Call exit rules.

---

## Trade Journal KPI Formulas

Computed across all **closed trades** (`CLOSED`, `EXPIRED`, `ASSIGNED`, `ROLLED`):

- **Profit:** `Net Credit - Close Price` (`Close Price = 0` when expired worthless)
- **Collateral:** `Strike × 100 × Contracts`
- **Holding Days:** `max(1, Close Date - Open Date)` (calendar days)
- **Return / Trade (%):** `(Profit / Collateral) × 100%`
- **Annualized ROC (%):** `(Profit / Collateral) × (365 / Holding Days) × 100%`
- **Avg Return / Trade** & **Avg Annualized ROC:** Simple arithmetic mean across all closed trades.

---

## Setup & Configuration

### Prerequisites
- **Node.js 22+** (no `npm install` required—uses built-in `http`, `fs`, and `fetch`)
- **Python 3.10+** (optional, for running `short_put_poc_backtest.py`)
- **Firebase / Google Cloud Project** (optional, required for Google Sign-In, Firestore persistence, and scheduled email alerts)

### 1. Create Local Firebase Config Files
Copy the example templates and populate them with your own Firebase Web App values (both real files are git-ignored):

```bash
cp firebase-applet-config.example.json firebase-applet-config.json
cp .firebaserc.example .firebaserc
```

### 2. Environment Variables

| Variable | Required | Description |
| :--- | :--- | :--- |
| `PORT` | No | HTTP port (default: `8080`). |
| `RESEND_API_KEY` | For email alerts | Resend API key for outbound signal digests (store in Secret Manager in production). |
| `ALERT_FROM_EMAIL` | No | Sender address for Resend (default: `Wheel Cockpit <onboarding@resend.dev>`). |
| `DEFAULT_ALERT_EMAIL` | No | Fallback recipient email for `/api/cron/scan` if no user config exists in Firestore yet. |
| `GCP_PROJECT_ID` | For `/api/cron/scan` | Google Cloud project ID used by the cron endpoint to read saved configs from Firestore. |
| `FIRESTORE_DB_ID` | No | Named Firestore database ID (default: `wheel-cockpit-db`). |
| `SCHEDULER_SA_EMAIL` | For `/api/cron/scan` | Service account email expected in the Cloud Scheduler OIDC Bearer token. |

### 3. Run Locally

```bash
npm start
# Serves on http://localhost:8080
```

### 4. Run the Python Backtester

```bash
# Offline synthetic demo
python3 short_put_poc_backtest.py --demo

# Live Yahoo Finance backtest on custom tickers
python3 short_put_poc_backtest.py --capital 25000 --tickers VZ,RBLX,NFLX,XLF,EEM,TLT,BAC,KO --check-live-chain
```

---

## Production Deployment (Google Cloud Run)

1. **Deploy Firestore Security Rules:**
   ```bash
   gcloud firestore databases rules release firestore.rules \
     --project="<PROJECT_ID>" \
     --database="wheel-cockpit-db"
   ```

2. **Store Resend API Key in Secret Manager:**
   ```bash
   printf '%s' "<YOUR_RESEND_API_KEY>" | gcloud secrets create resend-api-key \
     --project="<PROJECT_ID>" --data-file=-
   ```
   Grant `roles/secretmanager.secretAccessor` on `resend-api-key` to your Cloud Run runtime service account.

3. **Deploy to Cloud Run (source upload, no build needed):**
   ```bash
   gcloud alpha run deploy wheel-cockpit \
     --project="<PROJECT_ID>" \
     --source . \
     --no-build \
     --base-image=nodejs22 \
     --run-upload \
     --region="us-east1" \
     --allow-unauthenticated \
     --set-secrets="RESEND_API_KEY=resend-api-key:latest" \
     --set-env-vars="DEFAULT_ALERT_EMAIL=<YOUR_EMAIL>,GCP_PROJECT_ID=<PROJECT_ID>,FIRESTORE_DB_ID=wheel-cockpit-db,SCHEDULER_SA_EMAIL=<SCHEDULER_SA_EMAIL>"
   ```

4. **Schedule Market-Hours Scans (Optional):**
   Create a Cloud Scheduler HTTP job targeting `POST https://<SERVICE_URL>/api/cron/scan` with OIDC authentication using `<SCHEDULER_SA_EMAIL>`, schedule `25 9,10,11 * * 1-5` (`America/New_York`). Non-trading US holidays are skipped automatically.

---

## Security & Privacy Hygiene

- **No Secrets in Git:** API keys, `.env*`, `firebase-applet-config.json`, `.firebaserc`, and private keys are excluded via `.gitignore`. Production secrets are mounted from Google Cloud Secret Manager.
- **No Trade Data in Git:** Personal trade logs are stored strictly in Firestore under owner-enforced security rules (`firestore.rules`), and `*.csv` / `*.xlsx` exports are git-ignored.
- **Disclaimer:** This software is for personal research and educational purposes only and does not constitute financial or investment advice.
