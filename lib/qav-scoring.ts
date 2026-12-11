/**
 * QAV Phase 0 scoring — TypeScript port of qav_pipeline.py
 *
 * Exactly replicates the 15 Phase 0 score columns (validated 100% against
 * QAV_analysis_sheet_v14pcf12.xlsx).
 */

import { StockRow, ScoredStock, ScoreColumns } from "./types";
import { ETFS } from "./etfs";
import { LICS } from "./lics";

// ─── Defaults (match row 35 of QAV_updated) ────────────────────────────────

export const DEFAULT_RRR = 0.195;           // Tony's hurdle rate (AV35)
export const DEFAULT_MARKET_HURDLE = 0.1085; // 6% + RBA cash rate 4.85% (AW35)
// RBA cash rate target. This is only the compiled-in FALLBACK: the app asks
// /api/cash-rate on load, which reads the rate in force from the RBA's own
// published daily series (table F1, FIRMMCRTD). Keep it current anyway so a
// first paint, or a failed fetch, is not wrong by a whole cycle.
// 4.85% took effect 03-Nov-2026 (4.60% from 30-Sep-2026 before that).
//
// The F1 daily series publishes AFTER the day closes, so on the morning a new
// rate takes effect the live fetch still returns the old one — it is correct,
// just a day behind. This constant is what covers that gap.
export const DEFAULT_CASH_RATE = 4.85;          // RBA cash rate %
// 9.9% since 2026-11-15 (Doug: "update the borrowing cost default rate to
// 9.9%"); it was 6.5%. The rate is not remembered between visits, so this is
// what every load starts from; the Rates panel still overrides it for a session.
export const DEFAULT_BORROWING_RATE = 9.9;      // Borrowing cost % — Bible Col Q: "Yield > mortgage rate"

export interface ScoringRates {
  rrr: number;           // IV1 hurdle (e.g. 0.195 or personal mortgage rate)
  marketHurdle: number;  // IV2 hurdle = 6% + cash rate
  borrowingRate: number; // Mortgage/borrowing rate % for dividend yield comparison (Col Q)
}

const STAR_STOCK_SCORES: Record<string, number> = {
  "non star stock": 0,
  "star growth stock": 1,
  "borderline star stock": 0.5,
  "star income stock": 0.5,
  "star growth stock and star income stock": 1.5,
  "borderline star stock and star income stock": 1,
};

const FH_TREND_SCORES: Record<string, number> = {
  recovering: 2,
  steady: 1,
  deteriorating: -1,
};

// ─── Helpers ────────────────────────────────────────────────────────────────

function isBlank(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "number" && isNaN(v)) return true;
  if (typeof v === "string" && v.trim() === "") return true;
  return false;
}

function num(v: unknown): number | null {
  if (isBlank(v)) return null;
  if (typeof v === "number") return isNaN(v) ? null : v;
  const n = parseFloat(String(v).replace(/,/g, ""));
  return isNaN(n) ? null : n;
}

// ─── ETF / fund detection ──────────────────────────────────────────────────

/**
 * Identifies ETFs and managed funds by name keywords rather than empty GICS,
 * so real companies that happen to lack a sector code (e.g. DPM, GGP, CCL)
 * are not incorrectly hidden.
 */
export const ETF_FUND_RE = /\b(ETF|Fund|Managed Fund|Hedge Fund|Quoted Managed)\b/i;

export function isEtfOrFund(stock: { Name: string; "Industry Group": string | number | null }): boolean {
  const ig = stock["Industry Group"];
  if (ig && String(ig).trim() !== "" && String(ig) !== "nan") return false;
  return ETF_FUND_RE.test(String(stock.Name));
}

const ETF_UNIVERSE: Set<string> = new Set(ETFS.map((e) => e.code));
const LIC_CODES: Set<string> = new Set(LICS.map((l) => l.code));

/**
 * ETFs the bundled list does not have yet, from the last Market Index workbook
 * uploaded (lib/market-index.ts). The bundled list is a snapshot; new funds
 * list every month, and until one is known here a fund whose name does not say
 * "ETF" or "Fund" would be scored as if it were a company.
 */
const UPLOADED_ETF_CODES: Set<string> = new Set();

export function setUploadedEtfCodes(codes: Iterable<string>): void {
  UPLOADED_ETF_CODES.clear();
  for (const c of Array.from(codes)) {
    const code = String(c).trim().toUpperCase();
    // Never a three-character code. Those are what companies trade under, the
    // ASX re-issues them, and Market Index keeps delisted funds on its ETF tab
    // — so a dead fund's ticker handed to a new company would set that company
    // aside before it was ever scored. For a code a company can hold, only the
    // bundled list, which was checked against the ASX, may do that. Every fund
    // the December 2026 upload added has four characters or more.
    if (code.length !== 3) UPLOADED_ETF_CODES.add(code);
  }
}

function isEtfCode(code: string): boolean {
  return ETF_UNIVERSE.has(code) || UPLOADED_ETF_CODES.has(code);
}

type Classifiable = { Code: string; Name: string; "Industry Group": string | number | null };

function industryGroup(row: Classifiable): string {
  const ig = row["Industry Group"];
  const t = ig == null ? "" : String(ig).trim();
  return t === "nan" ? "" : t;
}

/**
 * Why a row is pulled out of the data set before anything is scored, or null
 * if it stays.
 *
 * Doug, 2026-11-15: "Bond funds like these should be captured not in QAV but in
 * the ETF under total return ... ETFs should be pulled from the data set
 * automatically. I have to export them from SD as some new unclassified stocks
 * still need to be scored when they're new to market. They don't get GICS codes
 * for a while and I could miss them otherwise." And the same evening: "lets
 * also remove the LICs and WAM stocks/funds."
 *
 * The test must never take a new company with it, so each kind is identified
 * POSITIVELY:
 *   "etf"  no industry group, and the code is in the ETF page's own universe or
 *          the name says ETF or Fund.
 *   "lic"  the code is in the bundled list of listed investment companies and
 *          trusts (lib/lics.ts). Stock Doctor leaves most of them unclassified
 *          and files a few under Financial Services (SNC, TEK, WHI); any OTHER
 *          industry group means the code now belongs to something else, and
 *          the row stays.
 * Everything else Stock Doctor leaves unclassified stays and is scored. On the
 * 14 Nov 2026 export: 90 unclassified rows — 69 ETFs and funds (PMGOLD among
 * them since it was added to lib/etfs.ts: "PMGOLD should move to the ETF/LIC
 * ranker as well") and 21 LICs, plus three more LICs with an industry group.
 * None is left over. Both kinds are ranked on the ETF & LIC page.
 */
export function setAsideKind(row: Classifiable): "etf" | "lic" | null {
  const group = industryGroup(row);
  const code = String(row.Code).trim().toUpperCase();
  if (group === "" && (isEtfCode(code) || ETF_FUND_RE.test(String(row.Name)))) return "etf";
  if (LIC_CODES.has(code) && (group === "" || /financ/i.test(group))) return "lic";
  return null;
}

/** A code that is on the ETF list or the LIC list. For places that have only
 *  a code to go on — the score history still holds funds from before they were
 *  set aside. */
export function isFundCode(code: string): boolean {
  const c = code.trim().toUpperCase();
  return isEtfCode(c) || LIC_CODES.has(c);
}

/** A row that is a fund or a LIC, not a business — see setAsideKind. */
export function isSetAsideFund(row: Classifiable): boolean {
  return setAsideKind(row) !== null;
}

// ─── Individual scoring functions ──────────────────────────────────────────

/**
 * Sentiment score — +2 / 0 / −1, matching Tony Kynaston's spreadsheet scale.
 *
 * Uses Stock Doctor's SDMAX Status directly, because SDMAX is SD's own
 * calculation of whether the stock is above the sell line, between the lines,
 * or below the buy line — exactly what Tony checks manually on the chart.
 *
 *  +2  SDMAX = "Bullish"  → price is above the 3PTL sell line
 *   0  SDMAX = "Neither"  → price is between buy and sell lines (Josephine)
 *  −1  SDMAX = "Bearish"  → price is below the 3PTL buy line
 *
 * Previous approach also scored +2 when both 5yr AND 6mth price changes were
 * positive — this caused false positives for stocks that have risen over those
 * periods but are currently trading below the sell line (e.g. NWS, BOL, MSV).
 * Tony's manual review correctly marks these as Bearish; SDMAX agrees.
 */
function scoreSentimentLong(row: StockRow): number {
  const sdmax = row["SDMAX Status"];
  if (sdmax === "Bullish") return  2;
  if (sdmax === "Bearish") return -1;
  return 0; // "Neither" = Josephine (between the lines)
}

function scorePriceToCashflow(row: StockRow): number | null {
  const sp = num(row["Share Price ($)"]);
  const cf = num(row["CF: Net Operating ($)"]);
  const shares = num(row["Shares Outstanding (M)"]);
  if (sp === null || cf === null || shares === null || shares === 0 || cf === 0)
    return null;
  const pcf = Math.round((sp / (cf / (shares * 1_000_000))) * 100) / 100;
  if (pcf < 0) return 0;
  return pcf <= 7 ? 2 : 0;
}

function scoreDivYield(row: StockRow, borrowingRate: number): number {
  // Always scored 0 or 1 (Bible Col Q: "Yield > mortgage rate?" — positive=1, negative=0).
  // No dividend data = fails the test = 0.
  // Threshold = user's configured mortgage/borrowing rate (default 9.9%).
  const y = num(row["Div Yield (%)"]);
  if (y === null) return 0;
  return y > borrowingRate ? 1 : 0;
}

function scorePeLtDy(row: StockRow): number | null {
  const pe = num(row["PE"]);
  const dy = num(row["Div Yield (%)"]);
  if (dy === null || dy === 0 || pe === null || pe === 0) return null;
  return pe <= dy ? 1 : null;
}

// Book value per share is compared EXACTLY, and "at or below" counts — the
// published checklist (v26.3): Prc<Book = IF(price <= equity/shares, 1, ""),
// Book+30% = IF(price <= equity/shares*1.3, 1, 0).
//
// Until 2026-12-11 both tests rounded book value to one decimal place (10c)
// and used a strict "<". On a 10c stock that rounding is the whole answer:
// AGD at 10.0c against a book of 11.0c failed both tests, because 11.0c
// rounded to 10c; MEK at 8.9c against 6.8c passed both, because 6.8c rounded
// to 10c. Nineteen stocks of the 10-Dec-2026 export scored differently.
function bookPerShare(row: StockRow): number | null {
  const eq = num(row["Equity ($)"]);
  const shares = num(row["Shares Outstanding (M)"]);
  if (eq === null || shares === null || shares === 0) return null;
  return eq / (shares * 1_000_000);
}

function scoreSpLtNeps(row: StockRow): number | null {
  const sp = num(row["Share Price ($)"]);
  const book = bookPerShare(row);
  if (sp === null || book === null) return null;
  return sp <= book ? 1 : null;
}

function scoreSpLt13Neps(row: StockRow): number {
  // Always scored 0 or 1 — Tony's "Is Price≤Book+30%?" returns 0 when condition
  // is not met, not blank. Missing equity data also = 0.
  const sp = num(row["Share Price ($)"]);
  const book = bookPerShare(row);
  if (sp === null || book === null) return 0;
  return sp <= 1.3 * book ? 1 : 0;
}

function scoreGepsOverPe(row: StockRow): number | null {
  const pe = num(row["PE"]);
  const eps = num(row["EPS Bef Abnormals (c)"]);
  const feps = num(row["EPS (¢) Fcst yr1"]);
  if (pe === null || pe === 0) return null;
  if (feps === null || feps <= 0) return null;
  if (eps === null || eps === 0) return null;
  const val = ((feps - eps) / Math.abs(eps) / pe) * 100;
  if (val > 1.5) return 2;
  if (val < 0) return -1;
  return 0;
}

function calcIv1(row: StockRow, rrr: number): number | null {
  const eps = num(row["EPS Bef Abnormals (c)"]);
  if (eps === null) return null;
  return Math.round((eps / 100 / rrr) * 100) / 100;
}

function calcIv2(row: StockRow, marketHurdle: number): number | null {
  const feps = num(row["EPS (¢) Fcst yr1"]);
  if (feps === null) return null;
  return Math.round((feps / 100 / marketHurdle) * 100) / 100;
}

function scoreSpLtIv1(row: StockRow, rrr: number): number | null {
  const sp = num(row["Share Price ($)"]);
  const iv = calcIv1(row, rrr);
  if (sp === null || iv === null) return null;
  return sp < iv ? 1 : 0;
}

function scoreSpLtIv2(row: StockRow, marketHurdle: number): number | null {
  if (isBlank(row["EPS (¢) Fcst yr1"])) return null;
  const sp = num(row["Share Price ($)"]);
  const iv = calcIv2(row, marketHurdle);
  if (sp === null || iv === null) return null;
  return sp < iv ? 1 : 0;
}

function scoreSpLtHalfIv2(row: StockRow, marketHurdle: number): number | null {
  if (isBlank(row["EPS (¢) Fcst yr1"])) return null;
  const sp = num(row["Share Price ($)"]);
  const iv = calcIv2(row, marketHurdle);
  if (sp === null || iv === null) return null;
  return sp < 0.5 * iv ? 1 : 0;
}

function scoreStarStock(row: StockRow): number {
  const s = row["Star Stock Status"];
  if (isBlank(s)) return 0;
  return STAR_STOCK_SCORES[String(s).trim().toLowerCase()] ?? 0;
}

function scoreSpLtIv4Consensus(row: StockRow): number | null {
  const consensus = num(row["Consensus Tgt ($)"]);
  const sp = num(row["Share Price ($)"]);
  if (consensus === null || sp === null) return null;
  return sp < consensus ? 1 : 0;
}

function scoreFhRating(row: StockRow): number {
  const r = row["Financial Health Rating"];
  if (isBlank(r)) return 0;
  return r === "Strong" || r === "Satisfactory" ? 1 : 0;
}

function scoreFhTrend(row: StockRow): number | null {
  const t = row["Financial Health Trend"];
  if (isBlank(t)) return null;
  const key = String(t).trim().toLowerCase();
  return key in FH_TREND_SCORES ? FH_TREND_SCORES[key] : null;
}

function scoreOwnership(row: StockRow): number {
  const holdings = num(row["All Directors' Holdings ($)"]);
  const shares = num(row["Shares Outstanding (M)"]);
  const sp = num(row["Share Price ($)"]);
  if (holdings === null || shares === null || sp === null || shares === 0 || sp === 0)
    return 0;
  const mktCap = shares * 1_000_000 * sp;
  return holdings / mktCap >= 0.1 ? 2 : 0;
}

// ─── Main scoring pipeline ─────────────────────────────────────────────────

/** Compute Phase 0 QAV scores for a list of StockRow objects.
 *  rates overrides the default hurdle rates (RRR for IV1, marketHurdle for IV2). */
export function scoreStocks(
  rows: StockRow[],
  rates: Partial<ScoringRates> = {}
): ScoredStock[] {
  const rrr = rates.rrr ?? DEFAULT_RRR;
  const mh = rates.marketHurdle ?? DEFAULT_MARKET_HURDLE;
  const br = rates.borrowingRate ?? DEFAULT_BORROWING_RATE;

  return rows.map((row) => {
    const scores: ScoreColumns = {
      S_sentiment_long: scoreSentimentLong(row),
      S_sentiment_short: null,        // Phase 1 — not available client-side
      S_pcf: scorePriceToCashflow(row),
      S_div_yield: scoreDivYield(row, br),
      S_pe_lt_dy: scorePeLtDy(row),
      S_pe_hi_lo: null,               // Phase 2 — needs history DB
      S_equity_inc: null,             // Phase 2 — needs history DB
      S_sp_lt_neps: scoreSpLtNeps(row),
      "S_sp_lt_1.3neps": scoreSpLt13Neps(row),
      S_geps_pe: scoreGepsOverPe(row),
      S_sp_lt_iv1: scoreSpLtIv1(row, rrr),
      S_sp_lt_iv2: scoreSpLtIv2(row, mh),
      "S_sp_lt_0.5iv2": scoreSpLtHalfIv2(row, mh),
      S_sp_lt_iv4: scoreSpLtIv4Consensus(row),
      S_star: scoreStarStock(row),
      S_fh_rating: scoreFhRating(row),
      S_fh_trend: scoreFhTrend(row),
      S_ownership: scoreOwnership(row),
      S_buyback: null,               // Phase 3 — applied separately via ASX lookup / manual
      S_new_upturn: null,           // Phase 3 — recent new 3PT uptrend (Bible Col R/I)
    };

    const scoreVals = Object.values(scores).filter((v) => v !== null) as number[];
    const count = scoreVals.length;
    const totalScore = scoreVals.reduce((a, b) => a + b, 0);
    const quality = count > 0 ? totalScore / count : null;

    const sp = num(row["Share Price ($)"]);
    const cf = num(row["CF: Net Operating ($)"]);
    const shares = num(row["Shares Outstanding (M)"]);
    let pcf: number | null = null;
    if (sp !== null && cf !== null && shares !== null && shares !== 0 && cf !== 0) {
      pcf = Math.round((sp / (cf / (shares * 1_000_000))) * 100) / 100;
    }

    const iv1 = calcIv1(row, rrr);
    const iv2 = calcIv2(row, mh);

    let qav: number | null = null;
    if (quality !== null && pcf !== null && pcf !== 0) {
      qav = Math.round((quality / pcf) * 100 * 100) / 100;
    }

    return {
      ...row,
      ...scores,
      IV1: iv1,
      IV2: iv2,
      PCF: pcf,
      Count: count,
      TotalScore: totalScore,
      Quality: quality,
      QAV: qav,
    } as ScoredStock;
  });
}

/** Filter and sort: keep stocks with QAV >= minQav, sorted descending by QAV. */
export function makeBuyList(
  scored: ScoredStock[],
  minQav: number = 10
): ScoredStock[] {
  return scored
    .filter((s) => s.QAV !== null && s.QAV >= minQav)
    .sort((a, b) => (b.QAV ?? 0) - (a.QAV ?? 0));
}

/** Colour coding for QAV score badge. */
export function qavColor(qav: number | null): string {
  if (qav === null) return "bg-gray-100 text-gray-400";
  if (qav >= 20) return "bg-emerald-100 text-emerald-800";
  if (qav >= 10) return "bg-amber-100 text-amber-800";
  return "bg-red-100 text-red-700";
}

/** Colour for individual score cells. */
export function scoreColor(val: number | null): string {
  if (val === null) return "text-gray-300";
  if (val > 0) return "text-emerald-700 font-semibold";
  if (val < 0) return "text-red-600 font-semibold";
  return "text-gray-400";
}
