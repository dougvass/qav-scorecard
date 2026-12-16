"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { Info } from "lucide-react";
import { ETFS, type EtfMeta } from "@/lib/etfs";
import { LICS } from "@/lib/lics";
import { loadMarket } from "@/lib/market-storage";
import type { MarketEtf } from "@/lib/market-index";
import { loadFundScores, type StoredFundScores } from "@/lib/fund-scores";
import { loadSdMarket, SD_MARKET_STORAGE_KEY, type StoredSdMarket } from "@/lib/sd-market-storage";
import { parseStockDoctorText } from "@/lib/csv-parser";
import {
  loadSdDistributions, saveSdDistributions, cleanData, yearlyYields,
  ExportDividends, EXPORT_DIVIDEND_COLUMNS, exportYears, yieldsFromCents,
  SD_DISTRIBUTIONS_KEY, type StoredSdDistributions, type DistRow,
} from "@/lib/sd-distributions";
import {
  pingBridge, requestDistributionsVia, isBridgeDistMessage, SD_ORIGIN, type BridgeDistResult,
} from "@/lib/sd-bridge";
import { DEFAULT_BORROWING_RATE } from "@/lib/qav-scoring";

// ── This page used to be its own site ────────────────────────────────────────
//
// The ETF ranker lived at qav-etf-ranker.vercel.app as a fork of the scorecard.
// Doug, 2026-11-14: "combine the ETF ranker as a separate page." It is now
// /etf here: one home-screen app, one sign-in, and ONE copy of the 3PTL engine
// (lib/trendline-v3.ts) where there were two that had to be kept identical by
// hand. Its ranking is unchanged.
//
// The one join with the scorecard: a fund the Stock Doctor list has and this
// page's bundled universe does not is ADDED to the run, so it gets a 3PTL, a
// yield and a Quality like any other, and the list can be used as a filter.
// (The scorecard no longer scores any of them: ETFs, funds, LICs and PMGOLD are
// set aside when the CSV is loaded and ranked only here.)
//
// There WAS a QAV column, showing the scorecard's own score for each fund in
// that list ("the ETFs from the QAV list do have scores, even though they're
// not businesses"). Measured across the 68 funds the two pages share, it had no
// relation to this page's rank (correlation 0.27, driven by near-zero
// price-to-cashflow), and Doug had it removed on 2026-11-15: "we've proven
// there is no correlation."

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * The scorecard's four sentiments, as the v3 engine returns them. The ranker
 * used to carry three — Bullish / Josephine / Bearish — because the v1 engine
 * could not express the fourth. v3 can: WATCH is a fund between its buy and
 * sell lines, which Doug describes as "not a sell nor a buy".
 *
 * Watch and Josephine both score 0 but are not the same reading: Watch is
 * between the lines, Josephine is above both lines but below last month's
 * close — the uptick dip. They stay separate so the filter can tell them apart.
 */
type Sentiment = "Bullish" | "Watch" | "Josephine" | "Bearish";

/**
 * The v3 engine (app/api/etf-trendline) answers Buy / Watch / Josephine / Sell.
 * This page showed those words until 2026-12-15, when Doug asked for the
 * scorecard's: "match the naming of sentiment on the ETF page to the QAV, ie
 * Buy = Bullish". So Buy becomes Bullish and Sell becomes Bearish where the
 * engine's answer comes in (and in a run restored from this browser), and the
 * page uses the scorecard's names throughout. The engine and its route keep
 * their own words — the trendline tools and Doug's rulings are written in them.
 */
type EngineSentiment = "Buy" | "Watch" | "Josephine" | "Sell";

function toQavSentiment(s: unknown): Sentiment | null {
  if (s === "Buy" || s === "Bullish") return "Bullish";
  if (s === "Sell" || s === "Bearish") return "Bearish";
  if (s === "Watch" || s === "Josephine") return s;
  return null;
}

// Trailing TOTAL return (%) over each horizon — distributions reinvested (Yahoo
// dividend-adjusted closes), the basis Market Index quotes. null when the ETF's
// history doesn't reach that far back (e.g. a fund younger than 5 years has no r5y).
interface Perf {
  r6m: number | null;
  r1y: number | null;
  r3y: number | null;
  r5y: number | null;
}

const EMPTY_PERF: Perf = { r6m: null, r1y: null, r3y: null, r5y: null };

// Shape-of-the-ride numbers from the same total-return series, for the Quality
// checks. posFrac = fraction of rolling 12-month windows that ended positive;
// maxDD = worst peak-to-trough fall on monthly closes over the last 5 years (%).
interface Risk {
  posFrac: number | null;
  maxDD: number | null;
}

const EMPTY_RISK: Risk = { posFrac: null, maxDD: null };

interface TrendResult {
  sentiment?: EngineSentiment;
  // Which series the 3PTL read. "totalReturn" is the shipped basis; "price" is
  // the fallback for a fund whose adjusted series couldn't be lined up.
  basis?: "totalReturn" | "price";
  // The raw-price reading, present ONLY when it differs from `sentiment`.
  priceSentiment?: EngineSentiment | null;
  price?: number | null;
  yieldPct?: number | null;
  perf?: Perf | null;
  risk?: Risk | null;
  avgDailyValue?: number | null;  // 3M average daily traded value ($)
  close12?: number | null;        // raw close 12 and 24 months back
  close24?: number | null;
  buyLine?: number | null;
  sellLine?: number | null;
  note?: string;
  error?: string;
  months?: number;
}

interface RankedEtf {
  code: string;
  name: string;
  mer: number | null;        // % p.a.
  sentiment: Sentiment | null;      // total-return basis — this is what ranks
  basis: "totalReturn" | "price";
  priceSentiment: Sentiment | null; // raw-price reading, only when it differs
  price: number | null;
  /** Trailing distribution yield %. As STORED by a run this is Yahoo's; as
   *  SHOWN it is Stock Doctor's wherever the whole-market export has the fund
   *  (`yieldSrc`), with Yahoo's kept in `yahooYield` for the tooltip. */
  yieldPct: number | null;
  netYield: number | null;   // yield − mer
  yieldSrc?: "sd" | "yahoo" | null;
  yahooYield?: number | null;
  close12: number | null;    // raw close 12 months back — the income check's yearly yields
  close24: number | null;    // and 24 months back
  perf: Perf;                // 6m / 1y / 3y / 5y total return
  risk: Risk;                // rolling-12m win rate + worst 5y drawdown
  sellLine: number | null;   // rising support extrapolated to today; null = falling knife
  avgDailyValue: number | null; // 3M average daily traded value ($)
  qavScore: number | null;   // composite rank score
  quality: number | null;    // ETF Quality pass rate, 0–1 (see below)
  qualityChecks: CheckResult[]; // the individual pass/fail/n-a, for the tooltip
  note: string;
  error?: string;
  /** Not in the bundled universe — it is here because the scorecard's Stock
   *  Doctor list has it. No fee on file, so its net yield is its gross yield. */
  fromQavList?: boolean;
}

// ── ETF "Quality" ─────────────────────────────────────────────────────────────
//
// The stock QAV score is Quality ÷ price-to-cashflow, where Quality is the
// unweighted mean of ~21 pass/fail checks. Neither half transplants whole:
//
//   * a fund has no cashflow per unit, so **there is no QAV score for an ETF**.
//     What this app calls `qavScore` is its own composite (sentiment tier then
//     net yield) and should not be read as a QAV number.
//   * of the 21 Quality columns, only THREE have a fund analogue —
//     S_sentiment_long (the 3PTL), S_div_yield (yield > borrowing rate) and
//     S_new_upturn (a buy-line breach, though its "since the last results
//     balance date" anchor has no meaning for a fund). S_sp_lt_neps and
//     S_sp_lt_1.3neps technically exist — NAV per unit is the exact analogue of
//     net equity per share — but market-maker arbitrage pins an open-ended ETF
//     to its NAV, so the test always reads "about equal" and carries no signal.
//     The remaining 16 are company fundamentals or analyst coverage: PCF, EPS,
//     PE, IV1–IV4, star stock, financial health, director ownership, buybacks.
//
// So Quality here is the same STRUCTURE — an unweighted mean over whatever
// checks are assessable, exactly as the stock side divides by its own `Count`
// rather than by 21 — over a checklist that suits a fund. Seven checks (and an eighth since 2026-12-15 — see THE EIGHTH CHECK below):
//
//   1. the 3PTL reads Bullish                            41.0% of the universe pass
//   2. a sell line is drawable at all                90.9%
//   3. MER at or below the universe median            50.4%
//   4. 1y total return beats the benchmark            28.6%
//   5. 5y (else 3y) total return beats the benchmark  45.0%  (105 not assessable)
//   6. ≥80% of rolling 12m windows positive           53.8%
//   7. 5y drawdown shallower than the benchmark's     36.7%
//
// Measured across 385 funds on 2026-11-07 with VAS as the benchmark. 17 score
// 1.00 (A200, AQLT, E200, G200, GLIN, IHD, ILC, INCM, IOZ, QOZ, SFY, STW, SYI,
// VAS, VHY, VLC, VVLU — cheap Australian large-cap and dividend funds, which is
// the answer you'd hope for); 8 score 0.00 (BEAR, FHCO, FIIN, GGAB, GGFD, IMPQ,
// LEND, URAN); the mode is 3 of 7 at 79 funds, with 68 at 4 of 7. Check 2 is
// weak on its own at 90.9% and largely tracks check 1, but it is the one that
// separates "Bearish because it is falling" from "Bearish because nothing can be
// drawn", which is a different problem with a fund.
//
// Doug chose this list on 2026-11-07, explicitly WITHOUT an eighth check for
// "distribution yield > borrowing rate". That is the one QAV column that
// transplants mechanically, and on funds it lies: 23 of 385 show trailing
// yields above 15% and six above 25% (LNAS 74%, FTPG 64%, MAET 40%, FHCO,
// MCCL, ASAO ~32%) because they are paying out return of capital and realised
// gains, not income. With it in, LNAS scored 0.43 on a fake 74% yield; without
// it, it scores 0.43 on its actual record. Net yield still orders funds within
// a sentiment tier, so income is not ignored — just not double-counted through
// a number that misrepresents some funds.
//
// THE EIGHTH CHECK, 2026-12-15. Doug asked to revisit it: "I think maybe we
// should." Measured across 475 funds at his 9.9% (on Yahoo's history with its
// duplicated payments taken out — see lib/sd-distributions.ts): the check
// as-is passed 69, most of them on gains or capital paid out; a 3-year average
// yield alone still passed 23, the Cordish Dixon wind-ups and LNAS among them;
// total return at least matching the yield over one year alone passed 9, and
// failed every income fund whose price had slipped. The two together, over
// three years, passed 7 (MAET, MCCL, QYLD, GLOB, MCGG, NNUK, AGX1) — none
// winding up, none paying out of capital. Doug: "add the combined check".
//
//   8. the 3-year average yield is above the borrowing cost, AND the 3-year
//      total return, per year, at least covered it.
//
// Each year's yield is that year's ordinary distributions over the unit price
// at the end of it. The distributions are STOCK DOCTOR'S, specials left out as
// its own yield leaves them out, read through the bookmark: Yahoo records many
// funds' June payments twice. Since 2026-12-16 they come first from four
// dividend columns on the whole-market export (DPS and its growth over one and
// two years rebuild all three years — lib/sd-distributions.ts, `exportYears`),
// and from each fund's distribution page only where those columns cannot
// rebuild them. A fund under three years old, or one neither source covers
// yet, is not assessable. The borrowing cost is the scorecard's
// default, DEFAULT_BORROWING_RATE: its Rates panel is not remembered between
// visits and this page has none, so a "what if" rate there never reaches here.
//
// Quality is a COLUMN, not part of the rank. It sits beside the existing
// composite so the two can be compared before either is trusted.

/**
 * The benchmark every "beats the index" check is measured against. Doug chose
 * VAS over A200 on 2026-11-07 — "better than what I own" rather than "better
 * than the cheapest alternative".
 *
 * Worth knowing what that implies: VAS tracks the ASX 300 and the ASX 200 has
 * beaten it on both horizons (1y +8.2% vs +7.3%, 5y +50.3% vs +47.0%) with a
 * shallower worst drawdown (−11.7% vs −12.0%), so every ASX-200 tracker sweeps
 * all three benchmark checks. A200, IOZ, STW and E200 scoring 1.00 is that
 * effect, not an accident — the small-cap tail of the 300 has been the drag.
 */
const BENCHMARK = "VAS";

/** A fund has never had a losing year below this rolling-12m win rate. */
const CONSISTENCY_BAR = 0.8;

interface CheckResult {
  label: string;
  pass: boolean | null;   // null = not assessable, excluded from the mean
  detail: string;
}

/** Median MER over the whole bundled universe — deterministic, so it does not
 *  drift with which funds happened to fetch successfully on a given run. */
const MEDIAN_MER = (() => {
  const m = ETFS.map((e) => e.mer).filter((v): v is number => v != null).sort((a, b) => a - b);
  return m.length ? m[Math.floor(m.length / 2)] : null;
})();

interface QualityInput {
  code: string;
  sentiment: Sentiment | null;
  sellLine: number | null;
  mer: number | null;
  perf: Perf;
  risk: Risk;
}

/**
 * The seven checks for one fund. `bench` is the benchmark fund's own row, or
 * null when it failed to load — in which case the three benchmark-relative
 * checks are not assessable rather than silently failing.
 *
 * The benchmark fund itself also gets null for those three: "does VAS beat VAS"
 * is not a question, and answering it `false` would dock the benchmark two
 * checks for being the benchmark, which is how the first draft put VAS at
 * 0.714 while every ASX-200 tracker swept to 1.0.
 */
function qualityChecks(f: QualityInput, bench: QualityInput | null): CheckResult[] {
  const isBench = f.code === BENCHMARK;
  const b = isBench ? null : bench;

  // Long-run horizon: 5 years where the fund has it, otherwise 3. The horizon
  // is chosen from the FUND and then read off the benchmark at that SAME
  // horizon — picking each side's own longest would compare a 3-year-old fund's
  // 3y return against the benchmark's 5y return, which is how the first draft
  // failed GLIN (3y +46.4%) against VAS's 5y +47.0%.
  const horizon: "r5y" | "r3y" | null =
    f.perf.r5y != null ? "r5y" : f.perf.r3y != null ? "r3y" : null;
  const fLong = horizon ? f.perf[horizon] : null;
  // Pulled out as plain locals rather than read through `b?.…` inline, so the
  // null checks below narrow without relying on optional-chain narrowing.
  const bLong = horizon && b ? b.perf[horizon] : null;
  const b1y = b?.perf.r1y ?? null;
  const bDD = b?.risk.maxDD ?? null;

  return [
    {
      label: "3PTL reads Bullish",
      pass: f.sentiment === null ? null : f.sentiment === "Bullish",
      detail: f.sentiment ?? "no reading",
    },
    {
      label: "sell line drawable",
      pass: f.sentiment === null ? null : f.sellLine !== null,
      detail: f.sellLine !== null ? `support at ${f.sellLine.toFixed(2)}` : "falling knife — none",
    },
    {
      label: `MER ≤ universe median (${MEDIAN_MER?.toFixed(2) ?? "—"}%)`,
      pass: f.mer == null || MEDIAN_MER == null ? null : f.mer <= MEDIAN_MER,
      detail: f.mer == null ? "no fee on file" : `${f.mer.toFixed(2)}%`,
    },
    {
      label: `1y total return beats ${BENCHMARK}`,
      pass: f.perf.r1y == null || b1y == null ? null : f.perf.r1y > b1y,
      detail: f.perf.r1y == null ? "no 1y history"
        : isBench ? "is the benchmark"
        : b1y == null ? "no benchmark"
        : `${fmtPct(f.perf.r1y)} vs ${fmtPct(b1y)}`,
    },
    {
      label: `long-run total return beats ${BENCHMARK}`,
      pass: fLong == null || bLong == null ? null : fLong > bLong,
      detail: fLong == null ? "under 3 years old"
        : isBench ? "is the benchmark"
        : bLong == null ? `${BENCHMARK} has no ${horizon?.slice(1)} history`
        : `${horizon?.slice(1)} ${fmtPct(fLong)} vs ${fmtPct(bLong)}`,
    },
    {
      label: `≥${Math.round(CONSISTENCY_BAR * 100)}% of rolling 12m windows positive`,
      pass: f.risk.posFrac == null ? null : f.risk.posFrac >= CONSISTENCY_BAR,
      detail: f.risk.posFrac == null ? "no history" : `${Math.round(f.risk.posFrac * 100)}%`,
    },
    {
      label: `5y drawdown shallower than ${BENCHMARK}`,
      pass: f.risk.maxDD == null || bDD == null ? null : f.risk.maxDD >= bDD,
      detail: f.risk.maxDD == null ? "no history"
        : isBench ? "is the benchmark"
        : bDD == null ? "no benchmark"
        : `${fmtPct(f.risk.maxDD)} vs ${fmtPct(bDD)}`,
    },
  ];
}

/** Where a fund's three years of distributions come from: rebuilt from the
 *  whole-market export, or read from its distribution page. */
type IncomeSource =
  | { kind: "export"; cents: [number, number, number] }
  | { kind: "pages"; rows: DistRow[] };

/** The eighth check — see THE EIGHTH CHECK above. `src` is undefined when
 *  neither source has the fund, for the reason `whyNone`; `asOf` is when the
 *  run's prices were taken. */
function incomeCheck(
  f: { perf: Perf; price: number | null; close12: number | null; close24: number | null },
  src: IncomeSource | undefined,
  whyNone: string,
  asOf: number | null,
  rate: number,
): CheckResult {
  const label = `3y average yield above the ${rate}% borrowing cost, covered by total return`;
  if (f.perf.r3y == null) return { label, pass: null, detail: "under 3 years old" };
  if (!src) return { label, pass: null, detail: whyNone };
  if (src.kind === "pages" && asOf == null) return { label, pass: null, detail: "re-run the ranking" };
  const prices: [number | null, number | null, number | null] = [f.price, f.close12, f.close24];
  const ys = src.kind === "export" ? yieldsFromCents(src.cents, prices) : yearlyYields(src.rows, asOf as number, prices);
  if (ys[0] === null || ys[1] === null || ys[2] === null) {
    return { label, pass: null, detail: "no unit price one or two years ago — re-run the ranking" };
  }
  const [y0, y1, y2] = [ys[0], ys[1], ys[2]];
  const avg = (y0 + y1 + y2) / 3;
  const trPa = (Math.pow(Math.max(0, 1 + f.perf.r3y / 100), 1 / 3) - 1) * 100;
  const pass = avg > rate && trPa >= avg;
  const why = avg <= rate ? `not above ${rate}%` : trPa < avg ? "paid out more than it returned" : "";
  return {
    label,
    pass,
    detail: `average ${avg.toFixed(1)}% (this year ${y0.toFixed(1)}, last year ${y1.toFixed(1)}, the year before ${y2.toFixed(1)}); ` +
      `total return ${trPa.toFixed(1)}% a year${why ? " — " + why : ""}` +
      (src.kind === "export" ? " · from Stock Doctor's export" : " · from Stock Doctor's distribution pages"),
  };
}

/** Mean of the assessable checks, 0–1. Null when nothing can be assessed. */
function qualityScore(checks: CheckResult[]): number | null {
  const scored = checks.filter((c) => c.pass !== null);
  if (!scored.length) return null;
  return Math.round((scored.filter((c) => c.pass).length / scored.length) * 1000) / 1000;
}

// ── Composite scoring ─────────────────────────────────────────────────────────
//
// ETFs have none of the company fundamentals the stock QAV score is built from,
// so the "QAV" rank for ETFs combines the three things that DO apply:
//   1. 3PTL trend  — the sentiment: Bullish (+2) / Watch (0) / Josephine (0) / Bearish (−1)
//      read off the TOTAL-RETURN series (distributions reinvested), not the raw
//      price: a fund that pays its return out has no rising price support to
//      draw, so on price alone half the universe read Bearish and sank below every
//      fund that happened to retain. See the BASIS note in app/api/trendline.
//   2. Distribution yield (higher is better)
//   3. Management fee / MER (lower is better)
//
// Sentiment is the dominant tier (×100 keeps Bullish strictly above the two
// zero-scoring states, which sit strictly above Bearish), and within a tier ETFs
// are ordered by NET yield (distribution yield minus fee) — the income you
// actually keep. Watch and Josephine deliberately share a tier, as they do in
// the scorecard: neither is a buy, and a fund is ranked on its income once the
// trend has stopped arguing for it.

const SENTIMENT_POINTS: Record<Sentiment, number> = {
  Bullish: 2,
  Watch: 0,
  Josephine: 0,
  Bearish: -1,
};

function compositeScore(sentiment: Sentiment | null, netYield: number | null): number | null {
  if (sentiment === null) return null;
  return SENTIMENT_POINTS[sentiment] * 100 + (netYield ?? 0);
}

// ── Batched fetch of the whole ETF universe ───────────────────────────────────

const BATCH_SIZE = 25;   // server caps POST at 25 codes
const CONCURRENCY = 3;   // parallel batches — gentle on Yahoo's rate limit
// Cache SCHEMA version, which is not the engine version — the "v3" here meant
// "added perf + 3M avg daily value" and predates the v3 engine entirely. Bumped
// to v4 on 2026-11-07 because the stored rows carry the retired Bullish /
// Bearish sentiments: left in place they would miss every badge and filter.
// Bumped again to v5 the same day for the total-return basis: 103 of 385 stored
// sentiments are from the raw-price series and would otherwise rank on. And to
// v6 for the Quality column, whose checks need `risk` and `sellLine` — fields a
// v5 row doesn't carry, so a restored run would show an empty column. And v7 on
// 2026-12-15 for the income check, which needs `close12` / `close24` and the
// run's own time (`atMs`); Quality is no longer stored, it is worked out on
// screen, because it now depends on Stock Doctor reads made after the run.
const CACHE_KEY = "qav-etf-rankings-v7";

async function fetchBatch(codes: string[]): Promise<Record<string, TrendResult>> {
  const res = await fetch("/api/etf-trendline", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ codes }),
  });
  if (!res.ok) throw new Error(`trendline ${res.status}`);
  return res.json();
}

// ── UI helpers ────────────────────────────────────────────────────────────────

function sentimentBadge(s: Sentiment | null): string {
  if (s === "Bullish") return "bg-emerald-100 text-emerald-800";
  if (s === "Bearish") return "bg-red-100 text-red-700";
  // Both score 0, so they share the amber family but not the same swatch —
  // Watch (between the lines) reads cooler than Josephine (the uptick dip).
  if (s === "Watch") return "bg-sky-100 text-sky-800";
  if (s === "Josephine") return "bg-amber-100 text-amber-800";
  return "bg-gray-100 text-gray-400";
}

function fmt(n: number | null | undefined, dp = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return n.toFixed(dp);
}

// Signed one-dp percentage for the performance columns (e.g. "+12.4", "−3.1").
// Stock Doctor's request limit — see STOCK DOCTOR'S LIMIT in the page.
const DIST_BATCH = 40;
const DIST_GAP_MS = 30 * 60_000;
/** After Stock Doctor refuses, nothing until an hour past the time it gives. */
const DIST_COOL_MS = 60 * 60_000;
const DIST_STALE_MS = 7 * 24 * 3600_000;
/** When the next batch may start (ms). This browser only, not synced: it is
 *  this Stock Doctor session's limit, and a reload must not reset it. */
const DIST_NOT_BEFORE_KEY = "qav_sd_dist_not_before";
function distNotBefore(): number {
  try { const v = Number(localStorage.getItem(DIST_NOT_BEFORE_KEY)); return isFinite(v) ? v : 0; } catch { return 0; }
}
function setDistNotBefore(ms: number): void {
  try { localStorage.setItem(DIST_NOT_BEFORE_KEY, String(Math.round(ms))); } catch { /* storage refused: the timer still waits */ }
}
/** Stock Doctor's "15/12/2026 5:50 pm", in this browser's time; null if not that. */
function parseSdTime(s?: string): number | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*([ap])m$/i.exec((s ?? "").trim());
  if (!m) return null;
  const h = (Number(m[4]) % 12) + (m[6].toLowerCase() === "p" ? 12 : 0);
  const t = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), h, Number(m[5])).getTime();
  return isNaN(t) ? null : t;
}
/** "5:50 pm" */
function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
}

/** "15 Dec" from an ISO time; the raw string if it does not parse. */
function fmtDay(iso: string): string {
  const t = Date.parse(iso);
  return isNaN(t) ? iso : new Date(t).toLocaleDateString("en-AU", { day: "numeric", month: "short" });
}

function fmtPct(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  const s = n.toFixed(1);
  return n > 0 ? `+${s}` : s.replace("-", "−");
}

// Quality shading. Thresholds are display only — they don't enter the score.
function qualityColor(q: number): string {
  if (q >= 0.8) return "text-emerald-700";
  if (q >= 0.5) return "text-gray-800";
  if (q >= 0.3) return "text-amber-700";
  return "text-red-600";
}

function perfColor(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "text-gray-300";
  if (n > 0) return "text-emerald-700";
  if (n < 0) return "text-red-600";
  return "text-gray-500";
}

// Compact dollar value, e.g. 1_234_567 -> "$1.2M", 45_000 -> "$45k".
function fmtMoney(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${Math.round(n / 1e3)}k`;
  return `$${Math.round(n)}`;
}

// External chart links for a given ASX code.
const yahooUrl = (code: string) => `https://finance.yahoo.com/quote/${code}.AX`;
// Monthly interval — the 3PTL is drawn off the monthly chart.
const tradingViewUrl = (code: string) =>
  `https://www.tradingview.com/chart/?symbol=ASX%3A${code}&interval=1M`;

type SortKey = "rank" | "code" | "qual" | "yield" | "mer" | "net" | "price" | "r6m" | "r1y" | "r3y" | "r5y" | "liq";

// ── Multi-level sort ─────────────────────────────────────────────────────────
//
// Doug, 2026-11-15: "First click is order 1 sort, second click is order 2 sort,
// etc. Only 3 levels needed." So a click on a column that is not yet in the
// sort ADDS it as the next level. A click on one that is reverses it, and a
// further click takes it out again (the levels below move up). With three
// levels already set, a click on a fourth column starts a new sort from it.
interface SortLevel { key: SortKey; dir: "asc" | "desc" }
const MAX_SORT_LEVELS = 3;

/** The direction a column starts in: best first. Lower is better for a rank, a
 *  fee and a code read alphabetically; higher is better for everything else. */
const firstDir = (k: SortKey): "asc" | "desc" =>
  k === "code" || k === "rank" || k === "mer" ? "asc" : "desc";

const SORT_LABEL: Record<SortKey, string> = {
  rank: "Rank", code: "Code", qual: "Quality", yield: "Yield", mer: "MER", net: "Net",
  price: "Price", r6m: "6M", r1y: "1Y", r3y: "3Y", r5y: "5Y", liq: "3M $/day",
};

function nextSortLevels(levels: SortLevel[], k: SortKey): SortLevel[] {
  const i = levels.findIndex((l) => l.key === k);
  if (i >= 0) {
    // Already sorting by it: first reverse, then remove.
    if (levels[i].dir === firstDir(k)) {
      return levels.map((l, j) => (j === i ? { key: k, dir: firstDir(k) === "asc" ? "desc" : "asc" } : l));
    }
    return levels.filter((_, j) => j !== i);
  }
  const added: SortLevel = { key: k, dir: firstDir(k) };
  return levels.length < MAX_SORT_LEVELS ? [...levels, added] : [added];
}

// ── Listed investment companies ──────────────────────────────────────────────
//
// Doug, 2026-11-15: "LICs should go to the ETF page as with funds. We can
// compare them all in terms of their MER (if any) and return metrics." So the
// 91 LICs and LITs of lib/lics.ts are part of this page's universe, ranked in
// the same table by the same rule. Four of them (DN1, MA1, MRE, WMX) were
// already on Market Index's ETF list and keep the fee recorded there; the rest
// have no fee on file, so their net yield is their gross yield and the fee
// check is not assessed. A LIC is tagged in the table and can be filtered.
const LIC_CODES = new Set(LICS.map((l) => l.code));
const ETF_CODES = new Set(ETFS.map((e) => e.code));
const LIC_ONLY: EtfMeta[] = LICS
  .filter((l) => !ETF_CODES.has(l.code))
  .map((l) => ({ code: l.code, name: l.name, mer: null }));
const BASE_UNIVERSE: EtfMeta[] = ETFS.concat(LIC_ONLY);
const BUNDLED = new Set(BASE_UNIVERSE.map((e) => e.code));

export default function Page() {
  const [rows, setRows] = useState<RankedEtf[]>([]);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(0);
  const [lastRun, setLastRun] = useState<string | null>(null);
  /** When the run's prices were taken (ms) — the "now" of the income check. */
  const [runAt, setRunAt] = useState<number | null>(null);

  const [sentimentFilter, setSentimentFilter] = useState<Sentiment | "All" | "NoData">("All");
  const [search, setSearch] = useState("");
  // Minimum 3-month average daily traded value, in $thousands; 0 = any. The
  // same steps as the scorecard's "Min ADT $" filter.
  const [minAdt, setMinAdt] = useState(0);
  // Up to three sort levels, in the order the columns were clicked. Empty means
  // the page's own order: by rank.
  const [sortLevels, setSortLevels] = useState<SortLevel[]>([]);
  const [qavListOnly, setQavListOnly] = useState(false);
  const [kindFilter, setKindFilter] = useState<"All" | "ETF" | "LIC">("All");

  // The scorecard's scores for the funds in the Stock Doctor list. Read on
  // mount and again whenever this tab comes back into view, since the usual
  // way to change them is to load a CSV on the scorecard in another tab.
  const [fundScores, setFundScores] = useState<StoredFundScores | null>(null);
  useEffect(() => {
    const read = () => setFundScores(loadFundScores());
    read();
    const onVisible = () => { if (document.visibilityState === "visible") read(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("storage", read);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("storage", read);
    };
  }, []);

  // The ETF list from the last Market Index workbook uploaded on the Phase 2
  // page (lib/market-index.ts). The bundled list is a snapshot: this is how a
  // fund listed since reaches the page without a code change. Read with the
  // fund scores, and for the same reason — the upload happens in another tab.
  const [marketEtfs, setMarketEtfs] = useState<Map<string, MarketEtf>>(new Map());
  useEffect(() => {
    const read = () => setMarketEtfs(new Map((loadMarket()?.etfs ?? []).map((e) => [e.code, e])));
    read();
    const onVisible = () => { if (document.visibilityState === "visible") read(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("storage", read);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("storage", read);
    };
  }, []);

  // Funds the bundled universe (ETFs and LICs) does not have: first the ones on
  // the uploaded Market Index list, which come with a fee, then any others the
  // scorecard set aside from the Stock Doctor list, which do not.
  const extras = useMemo<EtfMeta[]>(() => {
    const out = new Map<string, EtfMeta>();
    marketEtfs.forEach((e, code) => {
      if (!BUNDLED.has(code)) out.set(code, { code, name: e.name, mer: e.mer });
    });
    const data = fundScores?.data ?? {};
    for (const code of Object.keys(data)) {
      if (data[code].isFund && !BUNDLED.has(code) && !out.has(code)) out.set(code, { code, name: data[code].name, mer: null });
    }
    return Array.from(out.values()).sort((a, b) => a.code.localeCompare(b.code));
  }, [fundScores, marketEtfs]);
  // A bundled fund keeps its entry AND its fee. The uploaded list only fills
  // a fee the bundle does not have (most LICs): the workbook's ETF tab is not
  // the fresher source — in December 2026 it still printed VEU at 0.08%, where
  // the bundled 0.04% is the fund's current fee — so letting it overwrite
  // would swap a right figure for a stale one.
  const universe = useMemo(() => BASE_UNIVERSE.map((e) => {
    const m = marketEtfs.get(e.code);
    return m && m.mer !== null && e.mer === null ? { ...e, mer: m.mer } : e;
  }).concat(extras), [extras, marketEtfs]);

  // In the universe but not in the run on screen: the run predates them. That
  // is a fund newly in the Stock Doctor list — or, for a run remembered from
  // before 2026-11-15, every LIC.
  const notYetRun = useMemo(() => {
    const have = new Set(rows.map((r) => r.code));
    return universe.filter((e) => !have.has(e.code)).map((e) => e.code);
  }, [rows, universe]);

  const total = universe.length;

  // ── Stock Doctor's yields and distributions ────────────────────────────────
  //
  // The whole-market export the bookmark brings (lib/sd-market-storage.ts) has
  // Stock Doctor's own "Div Yield (%)" for 479 of 481 funds; a blank there is
  // a fund it shows no yield for — one that pays nothing, or only specials —
  // and counts as 0. The distribution history comes from a separate read
  // through the bookmark (lib/sd-distributions.ts). Both arrive in other tabs
  // or by sync, so they are read on mount, on return to the tab, and on any
  // storage change, like the fund scores above.
  const [sdMarket, setSdMarket] = useState<StoredSdMarket | null>(null);
  const [dist, setDist] = useState<StoredSdDistributions | null>(null);
  const [sdLoaded, setSdLoaded] = useState(false);
  useEffect(() => {
    const read = (e?: Event) => {
      const key = e instanceof StorageEvent ? e.key : null;
      if (key === null || key === SD_MARKET_STORAGE_KEY) setSdMarket(loadSdMarket());
      if (key === null || key === SD_DISTRIBUTIONS_KEY) setDist(loadSdDistributions());
      setSdLoaded(true);
    };
    read();
    const onVisible = () => { if (document.visibilityState === "visible") read(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("storage", read);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("storage", read);
    };
  }, []);

  /** Code -> Stock Doctor's yield (null: listed with no yield). Absent: not in
   *  the export, or no export on this device — then Yahoo's figure stands.
   *  With it, `sdDividends`: each fund's dividend columns, when the export has
   *  them — a bookmark dragged before 16 Dec 2026 brings an export without,
   *  and then every fund falls back to its distribution page. */
  const { sdYields, sdDividends } = useMemo(() => {
    const m = new Map<string, number | null>();
    const d = new Map<string, ExportDividends>();
    if (!sdMarket) return { sdYields: m, sdDividends: d };
    try {
      const num = (v: unknown): number | null => typeof v === "number" && isFinite(v) ? v : null;
      const parsed = parseStockDoctorText(sdMarket.text);
      const hasCols = parsed.length > 0 && EXPORT_DIVIDEND_COLUMNS.dps in parsed[0];
      for (const r of parsed) {
        const code = String(r.Code ?? "").trim().toUpperCase();
        if (!code) continue;
        m.set(code, num(r["Div Yield (%)"]));
        if (hasCols) {
          d.set(code, {
            dps: num(r[EXPORT_DIVIDEND_COLUMNS.dps]),
            special: num(r[EXPORT_DIVIDEND_COLUMNS.special]),
            g1: num(r[EXPORT_DIVIDEND_COLUMNS.g1]),
            g2: num(r[EXPORT_DIVIDEND_COLUMNS.g2]),
          });
        }
      }
    } catch { /* an unreadable export is the same as none */ }
    return { sdYields: m, sdDividends: d };
  }, [sdMarket]);

  /** A fund's three years for the income check: the export's rebuild where it
   *  can make one, else the fund's distribution page if it has been read. */
  const incomeSource = useCallback((code: string): IncomeSource | undefined => {
    const cents = exportYears(sdDividends.get(code));
    if (cents) return { kind: "export", cents };
    const rows = dist?.data[code];
    return rows ? { kind: "pages", rows } : undefined;
  }, [sdDividends, dist]);

  // What is on screen: the run's rows with Stock Doctor's yield where it has
  // the fund, the rank that follows from it, and all eight Quality checks.
  const shown = useMemo<RankedEtf[]>(() => {
    const bench = rows.find((r) => r.code === BENCHMARK && !r.error) ?? null;
    return rows.map((r) => {
      const inSd = sdYields.has(r.code);
      const yieldPct = inSd ? (sdYields.get(r.code) ?? 0) : r.yieldPct;
      const netYield = yieldPct === null ? null : Math.round((yieldPct - (r.mer ?? 0)) * 100) / 100;
      const yieldSrc: RankedEtf["yieldSrc"] = inSd ? "sd" : r.yieldPct !== null ? "yahoo" : null;
      const checks = r.error ? [] : [
        ...qualityChecks(r, bench),
        incomeCheck(
          r,
          incomeSource(r.code),
          sdDividends.size === 0
            ? (!dist ? "distributions not read from Stock Doctor yet — click your QAV bookmark on Stock Doctor"
              : dist.at[r.code] ? "Stock Doctor shows no distribution table for it"
              : "not read from Stock Doctor yet — read 40 funds at a time")
            : dist?.at[r.code] ? "Stock Doctor shows no distribution table for it"
            : "Stock Doctor's export cannot rebuild its last three years — its distribution page is still to be read",
          runAt,
          DEFAULT_BORROWING_RATE,
        ),
      ];
      return {
        ...r,
        yieldPct,
        netYield,
        yieldSrc,
        yahooYield: r.yieldPct,
        qavScore: r.error ? null : compositeScore(r.sentiment, netYield),
        qualityChecks: checks,
        quality: qualityScore(checks),
      };
    });
  }, [rows, sdYields, sdDividends, dist, runAt, incomeSource]);

  // Reading the distributions: the listening Stock Doctor tab (the one whose
  // bookmark opened this tab) fetches each fund's table and posts it back.
  //
  // STOCK DOCTOR'S LIMIT, found 15 Dec 2026 when a read of all 529 funds at
  // once stopped at 136. Its message says "the maximum number of requests per
  // 10 minutes", and it then refuses everything — his own browsing included.
  // It is stricter than that reads: a batch of 100 eleven minutes after the
  // block lifted got 9 through and a 19-minute block, so the limit looks to
  // tighten after a breach. Hence a small BATCH of 40, the next no sooner than
  // thirty minutes after the last one started, and after a refusal nothing at
  // all until an hour past the time Stock Doctor gives. Those times are kept
  // in this browser, so a reload cannot start a batch early. While this tab
  // and the Stock Doctor tab stay open the batches carry on by themselves —
  // never after a refusal. Never-read funds go first, highest Stock Doctor
  // yield first (the ones the 9.9% test can pass), then reads a week old.
  const [distBusy, setDistBusy] = useState(false);
  const [distMsg, setDistMsg] = useState<string | null>(null);
  const [nextAt, setNextAt] = useState<number | null>(null);
  const busyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runRef = useRef<(manual: boolean) => Promise<void>>(async () => {});
  const latest = useRef({ universe, sdYields, sdDividends, rows });
  latest.current = { universe, sdYields, sdDividends, rows };

  /** The funds to read pages for: the universe, less any Stock Doctor's
   *  export does not list (when the export is here to say). Since 16 Dec 2026
   *  also less every fund the export's dividend columns already rebuild, and
   *  any the last ranking run found under three years old or could not score
   *  (35 on 15 Dec 2026, all "insufficient data": Yahoo has too little history)
   *  — the income check cannot assess those, so reading them would spend Stock
   *  Doctor's limit for nothing, and again every week. Once a run scores one,
   *  it becomes readable. With an export from an older bookmark, which has no dividend
   *  columns, every listed fund is read as before. */
  const readable = useCallback((): string[] => {
    const { universe: u, sdYields: y, sdDividends: dv, rows: rs } = latest.current;
    const young = new Set(rs.filter((r) => !!r.error || r.perf?.r3y == null).map((r) => r.code));
    return u.map((e) => e.code).filter((c) =>
      (y.size === 0 || y.has(c)) &&
      (dv.size === 0 || (!exportYears(dv.get(c)) && !young.has(c))));
  }, []);

  /** The funds still to read, in order: never read (highest yield first), then
   *  read over a week ago (oldest first). `all` takes every read fund, oldest
   *  first, after the never-read ones — for a Refresh pressed by hand. */
  const pending = useCallback((d: StoredSdDistributions | null, all: boolean): string[] => {
    const y = latest.current.sdYields;
    const at = d?.at ?? {};
    const codes = readable();
    const never = codes.filter((c) => !at[c]).sort((a, b) => (y.get(b) ?? -1) - (y.get(a) ?? -1));
    const read = codes.filter((c) => at[c]).sort((a, b) => Date.parse(at[a]) - Date.parse(at[b]));
    const staleBefore = Date.now() - DIST_STALE_MS;
    return [...never, ...(all ? read : read.filter((c) => Date.parse(at[c]) < staleBefore))];
  }, [readable]);

  const scheduleNext = useCallback((ms: number) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    const when = Date.now() + Math.max(ms, 1000);
    setNextAt(when);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setNextAt(null);
      void runRef.current(false);
    }, Math.max(ms, 1000));
  }, []);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const readDistributions = useCallback(async (manual: boolean) => {
    if (busyRef.current) return;
    const prev = loadSdDistributions();
    const todo = pending(prev, manual);
    if (!todo.length) return;
    const bridge = await pingBridge();
    if (!bridge) {
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
      setNextAt(null);
      if (manual || prev) {
        setDistMsg(
          (manual ? "Stock Doctor is not connected to this tab. " : "") +
          "To read distributions, click your QAV bookmark on Stock Doctor’s Stock Filter page, come to this page from the scorecard tab it opens" +
          (manual ? ", then press Refresh again." : ", and leave both tabs open."),
        );
      }
      return;
    }
    const wait = distNotBefore() - Date.now();
    if (wait > 0) {
      setDistMsg(`Stock Doctor limits how often it can be asked, so distributions are read ${DIST_BATCH} funds at a time, at least half an hour apart. The next batch can start at ${fmtTime(Date.now() + wait)}${wait < 2 * DIST_GAP_MS ? " — keep this tab and the Stock Doctor tab open" : ""}.`);
      if (wait <= DIST_GAP_MS) scheduleNext(wait);
      return;
    }
    const batch = todo.slice(0, DIST_BATCH);
    const startedAt = Date.now();
    setDistNotBefore(startedAt + DIST_GAP_MS);
    busyRef.current = true;
    setDistBusy(true);
    setDistMsg(`Reading distributions from Stock Doctor… 0/${batch.length}`);
    const id = `${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
    const res = await new Promise<BridgeDistResult | "old" | "timeout">((resolve) => {
      let started = false;
      const finish = (v: BridgeDistResult | "old" | "timeout") => {
        window.removeEventListener("message", onMsg);
        clearTimeout(noStart);
        clearTimeout(giveUp);
        resolve(v);
      };
      const onMsg = (e: MessageEvent) => {
        const d: unknown = e.data;
        if (e.origin !== SD_ORIGIN || e.source !== bridge || !isBridgeDistMessage(d, id)) return;
        if (d.type === "qav-distributions-progress") {
          started = true;
          setDistMsg(`Reading distributions from Stock Doctor… ${d.done}/${d.total}`);
        } else {
          finish(d);
        }
      };
      window.addEventListener("message", onMsg);
      // The bookmark answers at once when it starts. A bookmark from before
      // 15 Dec still answers the ping but never this, so silence means an old
      // one (allowing for a history read already queued ahead of it).
      const noStart = setTimeout(() => { if (!started) finish("old"); }, 45_000);
      const giveUp = setTimeout(() => finish("timeout"), 4 * 60_000);
      if (!requestDistributionsVia(bridge, batch, id)) finish("timeout");
    });
    busyRef.current = false;
    setDistBusy(false);
    if (res === "old") {
      setDistMsg("Your Stock Doctor bookmark is from before 15 Dec 2026 and cannot read distributions. Drag the new one from the scorecard (“Stock Doctor bookmark”), click it on Stock Doctor’s Stock Filter page, then press Refresh.");
      return;
    }
    if (res === "timeout") { setDistMsg("Stock Doctor did not finish answering. Press Refresh to try again."); return; }
    if (res.signedOut) { setDistMsg("Stock Doctor has signed you out. Sign in there, click the bookmark again, then press Refresh."); return; }
    const strs = (v: unknown) => (Array.isArray(v) ? v.filter((c): c is string => typeof c === "string") : []);
    const got = cleanData(res.data);
    const missing = strs(res.missing);
    const failed = strs(res.failed);
    const retryAt = res.throttled ? parseSdTime(res.retryAfter) : null;
    if (res.throttled) setDistNotBefore(Math.max(retryAt ?? 0, Date.now()) + DIST_COOL_MS);
    const n = Object.keys(got).length + missing.length;
    if (n === 0 && !res.throttled) { setDistMsg("Stock Doctor returned no distributions; nothing was changed."); return; }
    // Merged into what is kept: a fund not read this time keeps its last read.
    const now = new Date().toISOString();
    const base = loadSdDistributions();
    const data = { ...(base?.data ?? {}), ...got };
    const at = { ...(base?.at ?? {}) };
    for (const c of [...Object.keys(got), ...missing]) at[c] = now;
    const next: StoredSdDistributions = { readAt: now, data, at };
    const kept = n > 0 ? saveSdDistributions(next) : true;
    if (n > 0) setDist(next);
    const all = readable();
    const done = all.filter((c) => at[c]).length;
    const left = pending(next, false).length;
    let msg = `Read ${n} funds from Stock Doctor — ${done} of ${all.length} now read.`;
    if (res.throttled) {
      msg += ` Stock Doctor’s request limit was reached${res.retryAfter ? ` (it answers again after ${res.retryAfter})` : ""}, so reading has stopped; it carries on from ${fmtTime(distNotBefore())} the next time you open this page from Stock Doctor.`;
    }
    if (failed.length) msg += ` ${failed.length} did not answer and will be tried again.`;
    if (left > 0 && !res.throttled) {
      const wait2 = distNotBefore() - Date.now();
      msg += ` ${left} to go: the next batch starts at ${fmtTime(Date.now() + Math.max(wait2, 0))} — keep this tab and the Stock Doctor tab open.`;
      scheduleNext(wait2);
    }
    if (!kept) msg += " This browser is full, so the read is not kept after this visit.";
    setDistMsg(msg);
  }, [pending, readable, scheduleNext]);
  runRef.current = readDistributions;

  // When this tab is connected to Stock Doctor and some funds were never read
  // or were read over a week ago, start reading without being asked. Once per
  // visit; when it is not connected, it stays quiet unless there has been a
  // read before (then it says how to connect).
  const autoTried = useRef(false);
  useEffect(() => {
    if (!sdLoaded || autoTried.current) return;
    autoTried.current = true;
    if (pending(dist, false).length === 0) return;
    // Not cleared on re-render: a tab coming back into view re-reads the
    // stores, and that must not cancel the one attempt this visit makes.
    setTimeout(() => { void runRef.current(false); }, 800);
  }, [sdLoaded, dist, pending]);

  // For the status line: where the income check's figures come from. Before
  // 16 Dec 2026 every fund was a page read; now the export covers most, and
  // pages are read only for funds it cannot rebuild (see `readable`).
  const { readCount, readableCount, exportCount, pageOnlyCount } = useMemo(() => {
    const listed = universe.map((e) => e.code).filter((c) => sdYields.size === 0 || sdYields.has(c));
    const at = dist?.at ?? {};
    const fromExport = listed.filter((c) => exportYears(sdDividends.get(c)));
    const young = new Set(rows.filter((r) => !!r.error || r.perf?.r3y == null).map((r) => r.code));
    const needPages = sdDividends.size === 0 ? listed
      : listed.filter((c) => !exportYears(sdDividends.get(c)) && !young.has(c));
    return {
      readCount: needPages.filter((c) => at[c]).length,
      readableCount: needPages.length,
      exportCount: fromExport.length,
      pageOnlyCount: needPages.filter((c) => dist?.data[c]).length,
    };
  }, [universe, sdYields, sdDividends, dist, rows]);

  // Restore the last run from localStorage on mount.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { at: string; atMs?: number; rows: RankedEtf[] };
        // Defensively default the fields added after a given cache version, so
        // an older row renders as "no reading" instead of throwing on access.
        setRows(parsed.rows.map((r) => ({
          ...r,
          // A run stored before 15 Dec 2026 carries the engine's Buy / Sell.
          sentiment: toQavSentiment(r.sentiment),
          priceSentiment: toQavSentiment(r.priceSentiment),
          perf: r.perf ?? EMPTY_PERF,
          risk: r.risk ?? EMPTY_RISK,
          close12: r.close12 ?? null,
          close24: r.close24 ?? null,
          qualityChecks: [],
          quality: null,
        })));
        setLastRun(parsed.at);
        setRunAt(typeof parsed.atMs === "number" ? parsed.atMs : null);
      }
    } catch { /* ignore */ }
  }, []);

  async function run() {
    setRunning(true);
    setDone(0);

    // Build all batches.
    const batches: string[][] = [];
    for (let i = 0; i < universe.length; i += BATCH_SIZE) {
      batches.push(universe.slice(i, i + BATCH_SIZE).map((e) => e.code));
    }

    const merByCode = new Map(universe.map((e) => [e.code, e]));
    const collected: Record<string, TrendResult> = {};
    let completedCodes = 0;

    // Run batches with bounded concurrency.
    let cursor = 0;
    async function worker() {
      while (cursor < batches.length) {
        const myIdx = cursor++;
        const batch = batches[myIdx];
        try {
          const result = await fetchBatch(batch);
          Object.assign(collected, result);
        } catch {
          // mark this batch as errored so the rows still render
          for (const c of batch) collected[c] = { error: "fetch failed" };
        }
        completedCodes += batch.length;
        setDone(completedCodes);
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));

    // Assemble rows. Quality needs the benchmark fund's own numbers, so it is a
    // second pass once every row exists.
    const base = universe.map((e) => {
      const r = collected[e.code] ?? {};
      const meta = merByCode.get(e.code)!;
      const sentiment = toQavSentiment(r.sentiment);
      const yieldPct = r.yieldPct ?? null;
      const mer = meta.mer;
      const netYield =
        yieldPct === null ? null : Math.round((yieldPct - (mer ?? 0)) * 100) / 100;
      return {
        code: e.code,
        name: e.name,
        mer,
        sentiment: r.error ? null : sentiment,
        basis: r.basis ?? "totalReturn",
        priceSentiment: r.error ? null : toQavSentiment(r.priceSentiment),
        price: r.price ?? null,
        yieldPct,
        netYield,
        perf: r.perf ?? EMPTY_PERF,
        risk: r.risk ?? EMPTY_RISK,
        sellLine: r.sellLine ?? null,
        close12: r.close12 ?? null,
        close24: r.close24 ?? null,
        avgDailyValue: r.avgDailyValue ?? null,
        qavScore: r.error ? null : compositeScore(sentiment, netYield),
        note: r.note ?? r.error ?? "",
        error: r.error,
        // Only a fund with no fee source at all: not bundled, and not on the
        // uploaded Market Index list either.
        fromQavList: !BUNDLED.has(e.code) && !marketEtfs.has(e.code),
      };
    });

    // Yield, rank and Quality are worked out on screen (`shown`), from these
    // rows plus Stock Doctor's figures, which can arrive after the run.
    const ranked: RankedEtf[] = base.map((row) => ({ ...row, qualityChecks: [], quality: null }));

    const atMs = Date.now();
    const at = new Date(atMs).toLocaleString("en-AU");
    setRows(ranked);
    setLastRun(at);
    setRunAt(atMs);
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ at, atMs, rows: ranked }));
    } catch { /* quota — ignore */ }
    setRunning(false);
  }

  // Rank position (1-based) by composite score, computed once over all rows.
  const rankByCode = useMemo(() => {
    const sorted = [...shown]
      .filter((r) => r.qavScore !== null)
      .sort((a, b) => (b.qavScore ?? 0) - (a.qavScore ?? 0));
    const m = new Map<string, number>();
    sorted.forEach((r, i) => m.set(r.code, i + 1));
    return m;
  }, [shown]);

  const view = useMemo(() => {
    let v = shown;
    // "No data" rows are those the engine couldn't classify (insufficient price
    // history, <12 monthly bars, or a failed fetch) — they carry an error and a
    // null sentiment, so they need their own filter branch.
    if (sentimentFilter === "NoData") v = v.filter((r) => !!r.error || r.sentiment === null);
    else if (sentimentFilter !== "All") v = v.filter((r) => r.sentiment === sentimentFilter);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      v = v.filter((r) => r.code.toLowerCase().includes(q) || r.name.toLowerCase().includes(q));
    }
    // Min ADT: in $thousands of 3M average daily traded value.
    if (minAdt > 0) {
      v = v.filter((r) => r.avgDailyValue !== null && r.avgDailyValue >= minAdt * 1000);
    }
    if (qavListOnly) v = v.filter((r) => !!fundScores?.data[r.code]);
    if (kindFilter !== "All") v = v.filter((r) => LIC_CODES.has(r.code) === (kindFilter === "LIC"));

    // A fund with no value in a column goes to the bottom whichever way that
    // column is sorted — "no 5-year return" is neither the best nor the worst.
    const valueOf = (r: RankedEtf, k: SortKey): number | string | null => {
      switch (k) {
        case "code": return r.code;
        case "qual": return r.quality;
        case "yield": return r.yieldPct;
        case "mer": return r.mer;
        case "net": return r.netYield;
        case "price": return r.price;
        case "r6m": return r.perf.r6m;
        case "r1y": return r.perf.r1y;
        case "r3y": return r.perf.r3y;
        case "r5y": return r.perf.r5y;
        case "liq": return r.avgDailyValue;
        case "rank":
        default: return rankByCode.get(r.code) ?? null;
      }
    };
    const compareBy = (a: RankedEtf, b: RankedEtf, level: SortLevel): number => {
      const av = valueOf(a, level.key), bv = valueOf(b, level.key);
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      const d = typeof av === "string" && typeof bv === "string"
        ? av.localeCompare(bv)
        : (av as number) - (bv as number);
      return level.dir === "asc" ? d : -d;
    };
    // The levels in the order they were clicked, then rank and code so that
    // equal rows always come out in the same order.
    const levels: SortLevel[] = sortLevels.concat([{ key: "rank", dir: "asc" }, { key: "code", dir: "asc" }]);
    return [...v].sort((a, b) => {
      for (const level of levels) {
        const d = compareBy(a, b, level);
        if (d !== 0) return d;
      }
      return 0;
    });
  }, [shown, sentimentFilter, search, minAdt, sortLevels, rankByCode, qavListOnly, fundScores, kindFilter]);

  const counts = useMemo(() => {
    const c = { Bullish: 0, Watch: 0, Josephine: 0, Bearish: 0, errored: 0 };
    for (const r of shown) {
      if (r.error) c.errored++;
      else if (r.sentiment) c[r.sentiment]++;
    }
    return c;
  }, [shown]);

  function toggleSort(k: SortKey) {
    setSortLevels((levels) => nextSortLevels(levels, k));
  }
  /** What a header shows: its place in the sort (1–3) and its direction. With
   *  no sort chosen the page is in rank order, and Rank says so. */
  function sortMark(k: SortKey): { level: number; dir: "asc" | "desc" } | null {
    const i = sortLevels.findIndex((l) => l.key === k);
    if (i >= 0) return { level: i + 1, dir: sortLevels[i].dir };
    return sortLevels.length === 0 && k === "rank" ? { level: 0, dir: "asc" } : null;
  }

  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  return (
    <main className="mx-auto max-w-7xl px-4 py-8">
      <header className="mb-6">
        <Link href="/" className="text-sm font-medium text-indigo-600 hover:underline">
          ← QAV scorecard
        </Link>
        <h1 className="mt-1 text-2xl font-bold text-gray-900">QAV ETF &amp; LIC Ranker</h1>
        <p className="mt-1 text-sm text-gray-600">
          {total} ASX funds — {total - LIC_CODES.size} ETFs and {LIC_CODES.size} listed investment
          companies — ranked by Tony Kynaston&rsquo;s 3-Point Trendline trend, then by net
          distribution yield (yield − management fee). Trend and returns are live from Yahoo
          Finance; yields and distributions are Stock Doctor&rsquo;s, brought by your bookmark
          (below); ETF fees are from marketindex.com.au. Most LICs have no fee on file, so their
          net yield is their gross yield.
        </p>
        <p className="mt-2 text-xs text-gray-500">
          The 3PTL reads <span className="font-semibold">total return</span> — distributions
          reinvested — not the raw price, because a fund that pays its return out has no rising
          price support to draw. A <span className="font-medium">px</span> chip next to a badge is
          the price-only reading where the two disagree, which is what the TradingView chart link
          will show.
        </p>
        <p className="mt-1 text-xs text-gray-500">
          <span className="font-semibold">Quality</span> is a separate pass rate over eight checks
          — 3PTL Bullish, a drawable sell line, MER at or below the universe median, 1y and long-run
          total return beating {BENCHMARK}, {Math.round(CONSISTENCY_BAR * 100)}% of rolling 12-month
          windows positive, a shallower 5-year drawdown than {BENCHMARK}, and a 3-year average yield
          above the {DEFAULT_BORROWING_RATE}% borrowing cost that the fund&rsquo;s 3-year total return
          covered (so it was not paid out of capital). It is <em>not</em> part of the rank.
          Hover or tap <Info className="inline h-3.5 w-3.5 align-text-bottom text-indigo-400" /> beside
          a code for that fund&rsquo;s breakdown, or beside a column heading for what the column means.
        </p>
        {/* Funds beyond the bundled universe, by where they came from: the two
            sources differ in what they bring — the Market Index list has a fee,
            the Stock Doctor list does not. */}
        {(() => {
          const fromMarket = extras.filter((e) => marketEtfs.has(e.code));
          const fromList = extras.filter((e) => !marketEtfs.has(e.code));
          const are = (n: number) => (n !== 1 ? "are" : "is");
          return (
            <>
              {fromMarket.length > 0 && (
                <p className="mt-1 text-xs text-gray-500">
                  {fromMarket.length} fund{fromMarket.length !== 1 ? "s" : ""} on the Market Index list you uploaded{" "}
                  {are(fromMarket.length)} newer than this page&rsquo;s bundled universe and {are(fromMarket.length)} added
                  to the run, with the fee from that list: {fromMarket.map((e) => e.code).join(", ")}.
                </p>
              )}
              {fromList.length > 0 && (
                <p className="mt-1 text-xs text-gray-500">
                  {fromList.length} fund{fromList.length !== 1 ? "s" : ""} from your Stock Doctor list {are(fromList.length)} not
                  in this page&rsquo;s bundled universe and {are(fromList.length)} added to the
                  run: {fromList.map((e) => e.code).join(", ")}.
                </p>
              )}
            </>
          );
        })()}
      </header>

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <button
          onClick={run}
          disabled={running}
          className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-50"
        >
          {running ? `Ranking… ${done}/${total}` : rows.length ? "Re-run ranking" : "Run ranking"}
        </button>
        {lastRun && !running && (
          <span className="text-xs text-gray-500">Last run: {lastRun}</span>
        )}
        {rows.length > 0 && notYetRun.length > 0 && !running && (
          <span className="text-xs text-amber-700">
            {notYetRun.length <= 8
              ? `${notYetRun.join(", ")} ${notYetRun.length !== 1 ? "are" : "is"}`
              : `${notYetRun.length} funds and LICs are`}{" "}
            not in this run — re-run to include {notYetRun.length !== 1 ? "them" : "it"}.
          </span>
        )}
        {running && (
          <div className="h-2 w-48 overflow-hidden rounded-full bg-gray-200">
            <div className="h-full bg-indigo-500 transition-all" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>

      {/* Where the yields come from, and the Stock Doctor distributions read
          the income check uses. */}
      <div className="-mt-3 mb-6 text-xs text-gray-500">
        <p>
          Yields:{" "}
          {sdYields.size > 0 && sdMarket ? (
            <>Stock Doctor&rsquo;s, from the whole-market export of {fmtDay(sdMarket.loadedAt)}.</>
          ) : (
            <span className="text-amber-700">
              Yahoo&rsquo;s — click your QAV bookmark on Stock Doctor to use Stock Doctor&rsquo;s.
              Yahoo double-counts some funds&rsquo; June distributions.
            </span>
          )}{" "}
          Income check:{" "}
          {sdDividends.size > 0 && sdMarket ? (
            <>
              {exportCount} funds from Stock Doctor&rsquo;s export of {fmtDay(sdMarket.loadedAt)}
              {readableCount > 0 ? (
                <>
                  ; {readableCount} it cannot rebuild need their distribution page read
                  ({readCount} done{pageOnlyCount < readCount ? `, ${readCount - pageOnlyCount} with no table` : ""}).
                </>
              ) : <>.</>}
              {nextAt && !distBusy && readCount < readableCount && <> Next batch of {DIST_BATCH} at {fmtTime(nextAt)}.</>}
            </>
          ) : (
            <>
              {sdMarket && (
                <span className="text-amber-700">
                  Your QAV bookmark is from before 16 Dec 2026, so its export has no dividend figures —
                  drag it again from the scorecard page, and one click covers most funds.{" "}
                </span>
              )}
              {dist ? (
                <>
                  {readCount} of {readableCount} funds&rsquo; distribution pages read (latest {fmtDay(dist.readAt)}).
                  {nextAt && !distBusy && <> Next batch of {DIST_BATCH} at {fmtTime(nextAt)}.</>}
                </>
              ) : (
                <>not read from Stock Doctor yet, so it is not assessed.</>
              )}
            </>
          )}{" "}
          {readableCount > 0 && (
          <button
            type="button"
            onClick={() => { void readDistributions(true); }}
            disabled={distBusy}
            className="text-indigo-600 underline hover:text-indigo-800 disabled:opacity-50"
            title="Read the next 40 funds' distributions from Stock Doctor through your QAV bookmark. Stock Doctor limits how often it can be asked, so batches run at least half an hour apart."
          >
            {distBusy ? "reading…" : "Refresh from Stock Doctor"}
          </button>
          )}
        </p>
        {distMsg && <p className="mt-1 text-gray-700">{distMsg}</p>}
      </div>

      {rows.length > 0 && (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-full bg-emerald-100 px-2 py-1 font-semibold text-emerald-800">
              Bullish {counts.Bullish}
            </span>
            <span className="rounded-full bg-sky-100 px-2 py-1 font-semibold text-sky-800">
              Watch {counts.Watch}
            </span>
            <span className="rounded-full bg-amber-100 px-2 py-1 font-semibold text-amber-800">
              Josephine {counts.Josephine}
            </span>
            <span className="rounded-full bg-red-100 px-2 py-1 font-semibold text-red-700">
              Bearish {counts.Bearish}
            </span>
            {counts.errored > 0 && (
              <span className="rounded-full bg-gray-100 px-2 py-1 font-semibold text-gray-500">
                No data {counts.errored}
              </span>
            )}
          </div>

          <div className="mb-4 flex flex-wrap items-center gap-3">
            <input
              type="text"
              placeholder="Search code or name…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-64 rounded-md border border-gray-300 px-3 py-1.5 text-sm"
            />
            <select
              value={sentimentFilter}
              onChange={(e) => setSentimentFilter(e.target.value as Sentiment | "All" | "NoData")}
              className="rounded-md border border-gray-300 px-3 py-1.5 text-sm"
            >
              <option value="All">All sentiments</option>
              <option value="Bullish">Bullish only</option>
              <option value="Watch">Watch only</option>
              <option value="Josephine">Josephine only</option>
              <option value="Bearish">Bearish only</option>
              <option value="NoData">No data only</option>
            </select>
            <select
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as "All" | "ETF" | "LIC")}
              className="rounded-md border border-gray-300 px-3 py-1.5 text-sm"
              title="Listed investment companies and trusts are ranked in the same table as the ETFs"
            >
              <option value="All">ETFs and LICs</option>
              <option value="ETF">ETFs only</option>
              <option value="LIC">LICs only</option>
            </select>
            <label className="flex items-center gap-1.5 text-sm text-gray-700" title="Minimum 3-month average daily traded value">
              Min ADT $
              <select
                value={minAdt}
                onChange={(e) => setMinAdt(Number(e.target.value))}
                className="rounded-md border border-gray-300 px-2.5 py-1.5 text-sm"
              >
                <option value={0}>Any</option>
                <option value={100}>≥ $100k</option>
                <option value={250}>≥ $250k</option>
                <option value={500}>≥ $500k</option>
                <option value={1000}>≥ $1M</option>
                <option value={2000}>≥ $2M</option>
                <option value={5000}>≥ $5M</option>
              </select>
            </label>
            {fundScores && (
              <label className="flex items-center gap-1.5 text-sm text-gray-700" title="Show only the funds that are in your Stock Doctor list">
                <input type="checkbox" checked={qavListOnly} onChange={(e) => setQavListOnly(e.target.checked)} />
                In QAV list only
              </label>
            )}
            <span className="text-xs text-gray-500">{view.length} shown</span>
            {sortLevels.length > 0 && (
              <span className="text-xs text-gray-500">
                Sorted by{" "}
                {sortLevels.map((l, i) => (
                  <span key={l.key}>
                    {i > 0 && ", then "}
                    <span className="font-medium text-gray-700">{SORT_LABEL[l.key]} {l.dir === "asc" ? "▲" : "▼"}</span>
                  </span>
                ))}
                {" · "}
                <button type="button" onClick={() => setSortLevels([])} className="text-indigo-600 underline">
                  clear
                </button>
              </span>
            )}
          </div>

          <div className="max-h-[70vh] overflow-auto rounded-lg border border-gray-200 bg-white shadow-sm">
            <table className="min-w-full divide-y divide-gray-200 text-sm">
              <thead className="bg-gray-50">
                <tr>
                  <Th onClick={() => toggleSort("rank")} mark={sortMark("rank")} help={COLUMN_HELP.rank}>Rank</Th>
                  <Th onClick={() => toggleSort("code")} mark={sortMark("code")} frozen help={COLUMN_HELP.code}>Code</Th>
                  <th className="sticky top-0 z-10 bg-gray-50 px-3 py-2 text-left font-semibold text-gray-700">Name</th>
                  <th className="sticky top-0 z-10 whitespace-nowrap bg-gray-50 px-3 py-2 text-left font-semibold text-gray-700">
                    3PTL<InfoPopover label="About the 3PTL column" width={340}>{COLUMN_HELP.sentiment}</InfoPopover>
                  </th>
                  <Th onClick={() => toggleSort("qual")} mark={sortMark("qual")} right help={COLUMN_HELP.quality}>Quality</Th>
                  <Th onClick={() => toggleSort("price")} mark={sortMark("price")} right help={COLUMN_HELP.price}>Price</Th>
                  <Th onClick={() => toggleSort("yield")} mark={sortMark("yield")} right help={COLUMN_HELP.yield}>Yield %</Th>
                  <Th onClick={() => toggleSort("mer")} mark={sortMark("mer")} right help={COLUMN_HELP.mer}>MER %</Th>
                  <Th onClick={() => toggleSort("net")} mark={sortMark("net")} right help={COLUMN_HELP.net}>Net %</Th>
                  <Th onClick={() => toggleSort("r6m")} mark={sortMark("r6m")} right help={COLUMN_HELP.returns}>6M %</Th>
                  <Th onClick={() => toggleSort("r1y")} mark={sortMark("r1y")} right help={COLUMN_HELP.returns}>1Y %</Th>
                  <Th onClick={() => toggleSort("r3y")} mark={sortMark("r3y")} right help={COLUMN_HELP.returns}>3Y %</Th>
                  <Th onClick={() => toggleSort("r5y")} mark={sortMark("r5y")} right help={COLUMN_HELP.returns}>5Y %</Th>
                  <Th onClick={() => toggleSort("liq")} mark={sortMark("liq")} right help={COLUMN_HELP.liq}>3M $/day</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {view.map((r) => (
                  <tr key={r.code} className="group hover:bg-gray-50" title={r.note}>
                    <td className="px-3 py-2 text-gray-500">{rankByCode.get(r.code) ?? "—"}</td>
                    {/* Code stays put while the table scrolls sideways (Doug,
                        2026-12-12): opaque, following the row's hover colour,
                        and under the header row (z-10) when scrolled down. */}
                    <td className="sticky left-0 z-[5] whitespace-nowrap bg-white px-3 py-2 font-semibold shadow-[inset_-1px_0_0_#e5e7eb] group-hover:bg-gray-50">
                      <a
                        href={yahooUrl(r.code)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-indigo-600 hover:underline"
                        title={`${r.code} on Yahoo Finance`}
                      >
                        {r.code}
                      </a>
                      <InfoPopover label={`${r.code} score breakdown`} width={420}>
                        <EtfBreakdown r={r} rank={rankByCode.get(r.code)} ranked={rankByCode.size} />
                      </InfoPopover>
                    </td>
                    <td className="max-w-md truncate px-3 py-2 text-gray-600">
                      {r.name}
                      {LIC_CODES.has(r.code) && (
                        <span
                          className="ml-2 rounded-full border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700"
                          title={r.mer == null
                            ? "A listed investment company or trust. No fee is on file, so its net yield is its gross yield and the fee check is not assessed."
                            : "A listed investment company or trust."}
                        >
                          LIC
                        </span>
                      )}
                      {r.fromQavList && (
                        <span
                          className="ml-2 rounded-full border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[10px] font-medium text-teal-700"
                          title="Not in this page's bundled ETF universe — added because your Stock Doctor list has it. No fee is on file, so its net yield is its gross yield and the fee check is not assessed."
                        >
                          from QAV list
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${sentimentBadge(r.sentiment)}`}>
                        {r.error ? "No data" : r.sentiment ?? "—"}
                      </span>
                      {/* The raw-price reading, shown only where it disagrees.
                          The badge is the total-return 3PTL and is what ranks;
                          this is what a plain TradingView price chart shows, so
                          it explains a verdict that won't match the chart link. */}
                      {r.priceSentiment && (
                        <span
                          className="ml-1 rounded-full border border-gray-200 px-1.5 py-0.5 text-[10px] font-medium text-gray-500"
                          title={`Price-only 3PTL reads ${r.priceSentiment}. The badge is the total-return reading, which includes distributions and is what the rank uses.`}
                        >
                          px {r.priceSentiment}
                        </span>
                      )}
                      <a
                        href={tradingViewUrl(r.code)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ml-2 text-xs text-gray-400 hover:text-indigo-600 hover:underline"
                        title={`Check ${r.code}'s 3PTL on the TradingView monthly chart`}
                      >
                        chart ↗
                      </a>
                    </td>
                    {/* Quality: the pass RATE as a percentage (it was shown as a
                        0–1 fraction until 2026-11-15), with the pass count
                        beside it and every check spelled out on
                        hover so a score is never a number you have to trust.
                        A check that can't be assessed (a fund under 3 years old,
                        a missing fee) is excluded from the denominator, which is
                        why the shown total varies between rows. */}
                    <td
                      className="whitespace-nowrap px-3 py-2 text-right tabular-nums"
                      title={
                        r.qualityChecks.length
                          ? r.qualityChecks
                              .map((c) => `${c.pass === null ? "–" : c.pass ? "✓" : "✗"} ${c.label} (${c.detail})`)
                              .join("\n")
                          : "no reading"
                      }
                    >
                      {r.quality === null ? (
                        <span className="text-gray-300">—</span>
                      ) : (
                        <>
                          <span className={`font-semibold ${qualityColor(r.quality)}`}>
                            {Math.round(r.quality * 100)}%
                          </span>
                          <span className="ml-1 text-xs text-gray-400">
                            {r.qualityChecks.filter((c) => c.pass).length}/
                            {r.qualityChecks.filter((c) => c.pass !== null).length}
                          </span>
                        </>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-700">{fmt(r.price)}</td>
                    <td
                      className={`px-3 py-2 text-right tabular-nums ${r.yieldSrc === "yahoo" ? "italic text-gray-400" : "text-gray-700"}`}
                      title={
                        r.yieldSrc === "sd"
                          ? (r.yieldPct ? "Stock Doctor’s yield" : "Stock Doctor shows no yield: the fund pays nothing, or only special distributions") +
                            (r.yahooYield != null ? ` (Yahoo: ${r.yahooYield.toFixed(1)}%)` : "")
                          : r.yieldSrc === "yahoo"
                            ? "Yahoo’s figure: not in your Stock Doctor export. Yahoo double-counts some funds’ June distributions."
                            : undefined
                      }
                    >
                      {fmt(r.yieldPct, 1)}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-500">{fmt(r.mer, 2)}</td>
                    <td className="px-3 py-2 text-right tabular-nums font-semibold text-gray-900">{fmt(r.netYield, 2)}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${perfColor(r.perf.r6m)}`}>{fmtPct(r.perf.r6m)}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${perfColor(r.perf.r1y)}`}>{fmtPct(r.perf.r1y)}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${perfColor(r.perf.r3y)}`}>{fmtPct(r.perf.r3y)}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${perfColor(r.perf.r5y)}`}>{fmtPct(r.perf.r5y)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-700">{fmtMoney(r.avgDailyValue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {rows.length === 0 && !running && (
        <div className="rounded-lg border border-dashed border-gray-300 bg-white p-10 text-center text-gray-500">
          Click <span className="font-semibold">Run ranking</span> to score all {total} ASX ETFs.
          This pulls 6 years of monthly price history per ETF from Yahoo Finance and takes a minute or two.
        </div>
      )}
    </main>
  );
}

function Th({
  children, onClick, mark, right, frozen, help,
}: {
  children: ReactNode;
  onClick: () => void;
  /** Its place in the sort and its direction, or null if it is not sorted by.
   *  Level 0 is the page's own rank order, shown without a number. */
  mark: { level: number; dir: "asc" | "desc" } | null;
  right?: boolean;
  /** Also held at the left edge: the corner cell, above both the header row
   *  and the frozen column. */
  frozen?: boolean;
  /** What the column is and is for, behind an ⓘ beside the heading. */
  help?: ReactNode;
}) {
  return (
    <th
      onClick={onClick}
      title="Click to sort. Click up to three columns to sort by each in turn; click a sorted column again to reverse it, and once more to take it out."
      className={`sticky top-0 ${frozen ? "left-0 z-20 shadow-[inset_-1px_0_0_#e5e7eb]" : "z-10"} cursor-pointer select-none whitespace-nowrap bg-gray-50 px-3 py-2 font-semibold hover:text-indigo-600 ${mark ? "text-indigo-700" : "text-gray-700"} ${right ? "text-right" : "text-left"}`}
    >
      {children}
      {mark ? (mark.dir === "asc" ? " ▲" : " ▼") : ""}
      {mark && mark.level > 0 && (
        <sup className="ml-0.5 rounded bg-indigo-100 px-1 text-[10px] font-bold text-indigo-700">{mark.level}</sup>
      )}
      {help && <InfoPopover label={`About the ${typeof children === "string" ? children : ""} column`} width={340}>{help}</InfoPopover>}
    </th>
  );
}

// ── Info popups ───────────────────────────────────────────────────────────────
//
// Doug, 2026-12-15: "give me a little info logo that shows the score breakdown
// as well as a pop up hover that explains each score and purpose". An ⓘ beside
// each fund's code opens that fund's breakdown; an ⓘ on each column heading
// says what the column is and what it is for.
//
// Hover opens it, moving off closes it; a click (a tap on the phone) pins it
// open until a click elsewhere, Escape, or a second click. It is drawn on
// document.body at a fixed position, not inside the table: the table scrolls
// in its own box and would clip anything that hung over its edge.

function InfoPopover({
  label, children, width = 400,
}: {
  /** What the button is, for screen readers ("MAET score breakdown"). */
  label: string;
  children: ReactNode;
  width?: number;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<null | "hover" | "pinned">(null);
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean; w: number } | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const place = useCallback(() => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const w = Math.min(width, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left - 8, window.innerWidth - 8 - w));
    const below = window.innerHeight - r.bottom;
    // Upward when there is more room above and not enough below.
    const up = below < 320 && r.top > below;
    setPos({ left, top: up ? r.top - 6 : r.bottom + 6, up, w });
  }, [width]);

  const cancelClose = () => {
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  };
  const openHover = () => {
    cancelClose();
    place();
    setMode((m) => m ?? "hover");
  };
  // A short grace period, so the pointer can cross from the ⓘ to the popup.
  const leave = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => setMode((m) => (m === "hover" ? null : m)), 150);
  };

  useEffect(() => {
    if (!mode) return;
    const inside = (t: EventTarget | null) =>
      t instanceof Node && (!!btnRef.current?.contains(t) || !!popRef.current?.contains(t));
    const onScroll = (e: Event) => {
      if (inside(e.target)) return;          // scrolling the popup itself
      if (mode === "pinned") place(); else setMode(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMode(null); };
    const onDown = (e: Event) => { if (!inside(e.target)) setMode(null); };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
    };
  }, [mode, place]);
  useEffect(() => () => { if (closeTimer.current) clearTimeout(closeTimer.current); }, []);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label={label}
        aria-expanded={!!mode}
        // An empty title keeps the row's or heading's own tooltip from
        // appearing on top of the popup.
        title=""
        onMouseEnter={openHover}
        onMouseLeave={leave}
        onFocus={openHover}
        onBlur={leave}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();              // a heading's click sorts the table
          cancelClose();
          place();
          setMode((m) => (m === "pinned" ? null : "pinned"));
        }}
        className="ml-1 inline-flex items-center rounded p-0.5 align-middle text-indigo-400 hover:bg-indigo-50 hover:text-indigo-600"
      >
        <Info className="h-3.5 w-3.5" />
      </button>
      {mode && pos && typeof document !== "undefined" && createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label={label}
          onMouseEnter={cancelClose}
          onMouseLeave={leave}
          style={{
            position: "fixed", left: pos.left, top: pos.top, width: pos.w, zIndex: 60,
            transform: pos.up ? "translateY(-100%)" : undefined,
          }}
          className="max-h-[70vh] overflow-auto rounded-lg border border-gray-200 bg-white p-3 text-left text-xs font-normal leading-relaxed text-gray-700 shadow-xl"
        >
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}

/** A "what it is for" line: smaller and quieter than the figures. */
function Why({ children }: { children: ReactNode }) {
  return <p className="mt-0.5 text-[11px] text-gray-500">{children}</p>;
}

function BreakdownSection({ title, value, children }: { title: string; value: ReactNode; children: ReactNode }) {
  return (
    <div className="border-t border-gray-100 pt-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-semibold text-gray-900">{title}</span>
        <span className="tabular-nums font-semibold text-gray-900">{value}</span>
      </div>
      {children}
    </div>
  );
}

/** What each Quality check is for, in the order qualityChecks + incomeCheck
 *  return them. */
const CHECK_PURPOSE: string[] = [
  "The trend is up: the price is above its 3PTL sell line.",
  "There is a support line to put a stop under. None means a falling knife — nothing to sell against.",
  "Fees come straight out of your return every year.",
  `Recent form, against simply holding ${BENCHMARK} (the ASX 200).`,
  `Over five years (three for a younger fund), did it beat simply holding ${BENCHMARK}?`,
  "Consistency: how often a year in it would have made money.",
  `How deep its worst fall in five years was, against ${BENCHMARK}.`,
  `An income above your ${DEFAULT_BORROWING_RATE}% borrowing cost that the fund earned, rather than paid out of your own capital.`,
];

/** One fund's breakdown: the rank score, the 3PTL, net yield and every Quality
 *  check, each with what it is for. */
function EtfBreakdown({ r, rank, ranked }: { r: RankedEtf; rank: number | undefined; ranked: number }) {
  if (r.error) {
    return (
      <div>
        <p className="font-semibold text-gray-900">{r.code} — no data</p>
        <p className="mt-1">{r.error}. A fund needs a year of monthly prices for a 3PTL reading; new listings show here until they have one.</p>
      </div>
    );
  }
  const pts = r.sentiment ? SENTIMENT_POINTS[r.sentiment] : null;
  const passed = r.qualityChecks.filter((c) => c.pass).length;
  const assessed = r.qualityChecks.filter((c) => c.pass !== null).length;
  const src = r.yieldSrc === "sd" ? "Stock Doctor" : r.yieldSrc === "yahoo" ? "Yahoo — not in your Stock Doctor export" : "";
  return (
    <div className="space-y-2">
      <div>
        <p className="font-semibold text-gray-900">{r.code} <span className="font-normal text-gray-500">{r.name}</span></p>
        <p className="text-gray-500">{rank ? `Rank ${rank} of ${ranked}` : "Not ranked"}</p>
      </div>

      <BreakdownSection title="Rank score" value={r.qavScore == null ? "—" : r.qavScore.toFixed(2)}>
        {pts !== null && (
          <p className="tabular-nums">
            3PTL {r.sentiment} {pts >= 0 ? "+" : "−"}{Math.abs(pts)} × 100 = {pts * 100}
            {" "}+ net yield {fmt(r.netYield, 2)} = {r.qavScore?.toFixed(2)}
          </p>
        )}
        <Why>What the table is ordered by: the trend first, then the income you keep.</Why>
      </BreakdownSection>

      <BreakdownSection title="3PTL" value={r.sentiment ?? "—"}>
        <p>
          Read from the monthly total-return chart (distributions reinvested).
          {r.priceSentiment ? ` The price-only chart reads ${r.priceSentiment}.` : ""}
          {r.note ? ` ${r.note.charAt(0).toUpperCase()}${r.note.slice(1)}.` : ""}
        </p>
        <Why>The trend gate and the biggest part of the rank: Bullish +2, Watch and Josephine 0, Bearish −1.</Why>
      </BreakdownSection>

      <BreakdownSection title="Net yield" value={r.netYield == null ? "—" : `${fmt(r.netYield, 2)}%`}>
        <p className="tabular-nums">
          Yield {fmt(r.yieldPct, 1)}%{src ? ` (${src})` : ""}
          {r.mer != null ? ` − MER ${fmt(r.mer, 2)}%` : " — no fee on file, so net is the gross yield"}
        </p>
        <Why>The income you keep after the fund&rsquo;s fee. It orders funds within a trend tier.</Why>
      </BreakdownSection>

      <BreakdownSection
        title="Quality"
        value={r.quality == null ? "—" : `${Math.round(r.quality * 100)}% · ${passed}/${assessed}`}
      >
        <ul className="mt-1 space-y-1.5">
          {r.qualityChecks.map((c, i) => (
            <li key={c.label} className="flex gap-2">
              <span
                className={`w-3 shrink-0 font-bold ${c.pass === null ? "text-gray-300" : c.pass ? "text-emerald-600" : "text-red-500"}`}
                aria-label={c.pass === null ? "not assessed" : c.pass ? "pass" : "fail"}
              >
                {c.pass === null ? "–" : c.pass ? "✓" : "✗"}
              </span>
              <span className="min-w-0">
                <span className="text-gray-900">{c.label}</span>
                <span className="text-gray-500"> — {c.detail}</span>
                {CHECK_PURPOSE[i] && <Why>{CHECK_PURPOSE[i]}</Why>}
              </span>
            </li>
          ))}
        </ul>
        <Why>
          A separate health check, not part of the rank: the share of the checks that could be
          assessed which pass. A dash is a check that can&rsquo;t be assessed (too young, no fee on
          file, not yet read from Stock Doctor) and is left out of the percentage.
        </Why>
      </BreakdownSection>
    </div>
  );
}

/** What each column is and what it is for — the ⓘ on its heading. */
const COLUMN_HELP: Record<string, ReactNode> = {
  rank: (
    <>
      <p className="font-semibold text-gray-900">Rank</p>
      <p>Position by the rank score: the 3PTL tier × 100 (Bullish +2, Watch and Josephine 0, Bearish −1) plus net yield.</p>
      <Why>The order to look at funds in — the trend first, then the income you keep. ⓘ beside a code shows a fund&rsquo;s own sum.</Why>
    </>
  ),
  code: (
    <>
      <p className="font-semibold text-gray-900">Code</p>
      <p>The ASX code; it links to the fund on Yahoo Finance. ⓘ beside it shows that fund&rsquo;s score breakdown.</p>
    </>
  ),
  sentiment: (
    <>
      <p className="font-semibold text-gray-900">3PTL</p>
      <p>
        The three-point trend line reading, on the monthly total-return chart (distributions reinvested).
        <strong> Bullish</strong>: above the sell line. <strong>Watch</strong>: between the buy and sell lines.
        <strong> Josephine</strong>: above both but below last month&rsquo;s close — the uptick dip.
        <strong> Bearish</strong>: below the sell line. &ldquo;px&rdquo; shows the price-only reading where it differs;
        &ldquo;chart ↗&rdquo; opens TradingView.
      </p>
      <Why>The trend gate — the biggest part of the rank, as in the scorecard.</Why>
    </>
  ),
  quality: (
    <>
      <p className="font-semibold text-gray-900">Quality</p>
      <p>
        The share of eight health checks a fund passes: 3PTL Bullish; a drawable sell line; MER at or below
        the median; 1-year and long-run total return beating {BENCHMARK}; {Math.round(CONSISTENCY_BAR * 100)}%
        of rolling 12-month windows positive; a shallower 5-year drawdown than {BENCHMARK}; and a 3-year
        average yield above the {DEFAULT_BORROWING_RATE}% borrowing cost that total return covered. The small
        figure is passes over checks assessed.
      </p>
      <Why>Separates a sound fund from one that only ranks well on its yield. It is not part of the rank.</Why>
    </>
  ),
  price: (
    <>
      <p className="font-semibold text-gray-900">Price</p>
      <p>The latest unit price, from Yahoo Finance at the last run.</p>
    </>
  ),
  yield: (
    <>
      <p className="font-semibold text-gray-900">Yield %</p>
      <p>
        Trailing 12-month distribution yield — Stock Doctor&rsquo;s, from your whole-market export, with special
        distributions left out. Grey italics: Yahoo&rsquo;s figure, for a fund Stock Doctor does not list.
      </p>
      <Why>The income the fund pays, before its fee.</Why>
    </>
  ),
  mer: (
    <>
      <p className="font-semibold text-gray-900">MER %</p>
      <p>The annual management fee, from Market Index. Blank for most LICs, which have no fee on file.</p>
      <Why>Taken off the yield to get net yield, and one of the Quality checks.</Why>
    </>
  ),
  net: (
    <>
      <p className="font-semibold text-gray-900">Net %</p>
      <p>Yield minus MER.</p>
      <Why>The income you keep. It orders funds within each trend tier of the rank.</Why>
    </>
  ),
  returns: (
    <>
      <p className="font-semibold text-gray-900">6M / 1Y / 3Y / 5Y %</p>
      <p>Total return over each period: the price change plus distributions reinvested. Cumulative, not per year. Blank when the fund is younger than the period.</p>
      <Why>What holding the fund actually returned — the basis of two Quality checks.</Why>
    </>
  ),
  liq: (
    <>
      <p className="font-semibold text-gray-900">3M $/day</p>
      <p>Average daily value traded over the last three months.</p>
      <Why>Liquidity: a thinly traded fund has wider spreads and is harder to get out of. The Min ADT filter hides them.</Why>
    </>
  ),
};
