"use client";

import React, { useState, useMemo, useRef, useEffect } from "react";
import { ScoredStock, SCORE_COL_META, ScoreColumns } from "@/lib/types";
import { qavColor, scoreColor } from "@/lib/qav-scoring";
import { ChevronDown, ChevronUp, ChevronsUpDown, Info } from "lucide-react";
import {
  StoredSentiments, SentimentOverride, SentimentKey, SENTIMENT_KEYS,
  sentimentKeyOf, isJosephineDip,
} from "@/lib/sentiment-storage";
import { RedFlagEntry, hasRedFlag, redFlagSummary } from "@/lib/redflags";
import { ReportingStatus } from "@/lib/reporting";
import { HistorySeries } from "@/lib/history-storage";
import { QavSparkline } from "@/components/qav-sparkline";
import {
  IndexMembership, IndexTier, INDEX_TIERS, tierOf, pendingFor, pendingText, tierRank, shortDate,
} from "@/lib/index-membership";

interface StockTableProps {
  stocks: ScoredStock[];
  showAll: boolean;
  /** Selected sentiment states. EMPTY means no filter, i.e. show everything. */
  filterSentiment: SentimentKey[];
  onChangeFilterSentiment: (v: SentimentKey[]) => void;
  borrowingRate: number;
  phase2Loaded?: boolean;
  sentimentOverrides?: StoredSentiments;
  onSentimentOverride?: (code: string, value: SentimentOverride | null) => void;
  /** QAV-over-time series per code; drives the Trend sparkline column. */
  history?: HistorySeries;
  /** Codes the user holds — marked so an owned stock is obvious while reading
   *  the buy list. See lib/holdings-storage.ts. */
  ownedCodes?: Set<string>;
  /** Qualified-audit and corporate-governance findings, by code. A MARKER, not
   *  a gate — Doug's call, and the Bible treats both as things a human weighs
   *  at the buy step. See lib/redflags.ts. */
  redFlags?: Record<string, RedFlagEntry>;
  /** Where each stock on the reporting-season hold is in its reporting cycle. */
  reporting?: Record<string, ReportingStatus>;
  /** S&P/ASX index membership (lib/index-membership.ts); null until loaded. */
  indexMembership?: IndexMembership | null;
}

type SortKey = "QAV" | "Quality" | "PCF" | "Code" | keyof ScoreColumns | "adt" | "yield" | "tr1y" | "tr3y" | "tr5y" | "index";

/** The Code column, held at the left edge when the table scrolls sideways. The
 *  edge line is an inset shadow, not a border: the table collapses its borders,
 *  and a collapsed border stays behind when the cell sticks. Each use adds an
 *  opaque background matching its row, and a z-index. */
const FROZEN = "sticky left-0 shadow-[inset_-1px_0_0_#e5e7eb]";

/** Total return over a horizon, percent, as the 3PTL run recorded it. */
const TR_FIELD = { tr1y: "_tr1y", tr3y: "_tr3y", tr5y: "_tr5y" } as const;
function totalReturnOf(stock: ScoredStock, key: keyof typeof TR_FIELD): number | null {
  const v = (stock as Record<string, unknown>)[TR_FIELD[key]];
  return typeof v === "number" ? v : null;
}
function TotalReturnCell({ value }: { value: number | null }) {
  if (value === null) return <span className="text-xs text-gray-300">—</span>;
  return (
    <span className={`font-mono text-xs ${value > 0 ? "text-emerald-700" : value < 0 ? "text-red-600" : "text-gray-500"}`}>
      {value > 0 ? "+" : ""}{value.toFixed(1)}%
    </span>
  );
}
type SortDir = "asc" | "desc";

/** Index filter: any, IN a given index (an ASX 20 stock is in the ASX 200),
 *  outside all five, or in the latest rebalance. */
type IndexFilter = "any" | IndexTier | "none" | "changing";

const TIER_STYLE: Record<IndexTier, string> = {
  20: "bg-indigo-100 text-indigo-800",
  50: "bg-indigo-50 text-indigo-700",
  100: "bg-sky-50 text-sky-700",
  200: "bg-slate-100 text-slate-700",
  300: "bg-gray-50 text-gray-500",
};

/** The narrowest S&P/ASX index a stock is in, plus any announced change. */
function IndexCell({ m, code }: { m: IndexMembership | null | undefined; code: string }) {
  if (!m) return <span className="text-xs text-gray-300">…</span>;
  const t = tierOf(m, code);
  const pend = pendingFor(m, code);
  return (
    <span className="inline-flex flex-col items-center gap-0.5 whitespace-nowrap">
      {t === null
        ? <span className="text-xs text-gray-300" title={`Not in the S&P/ASX 300 (holdings of ${shortDate(m.asOf)})`}>—</span>
        : <span className={`text-[11px] font-semibold px-1.5 py-0.5 rounded ${TIER_STYLE[t]}`} title={`S&P/ASX ${t}, and every wider index (holdings of ${shortDate(m.asOf)})`}>ASX {t}</span>}
      {pend.map((p) => (
        <span
          key={`${p.index}${p.action}`}
          className={`text-[10px] font-medium px-1 rounded border ${p.action === "ADD" ? "bg-emerald-50 text-emerald-700 border-emerald-200" : "bg-red-50 text-red-700 border-red-200"}`}
          title={`Announced by S&P on ${shortDate(p.announced)}, effective ${shortDate(p.effective)}. The study: ASX 200 additions lag the index by ~2% over the three months after; removals lag by ~5% from announcement to three months on.`}
        >
          {p.action === "ADD" ? "→ " : "← "}{pendingText(p)}
        </span>
      ))}
    </span>
  );
}

const SENTIMENT_COLORS: Record<string, string> = {
  positive: "bg-emerald-100 text-emerald-800",
  watch: "bg-sky-100 text-sky-800",                                       // between the lines
  positive_josephine: "bg-teal-100 text-teal-800 border border-teal-300", // Josephine: above the lines, dipped on the month
  schrodinger: "bg-orange-100 text-orange-800",
  negative: "bg-red-100 text-red-700",
  insufficient_data: "bg-gray-100 text-gray-500",
  bullish_proxy: "bg-green-100 text-green-800",
  "—": "bg-gray-100 text-gray-400",
};

/**
 * Dividend yield for display and filtering.
 *
 * Prefers the FORWARD yield captured from the Stock Doctor financials page
 * (ratios block, the column after "Current") because that is the forward-
 * looking number worth filtering on; falls back to the Phase 1 CSV's trailing
 * "Div Yield (%)" when no forward figure has been scraped for that stock.
 */
export function effYield(s: ScoredStock): number | null {
  const fwd = (s as unknown as Record<string, unknown>)._fwdDivYield;
  if (typeof fwd === "number" && isFinite(fwd)) return fwd;
  const t = s["Div Yield (%)"];
  return typeof t === "number" && isFinite(t) ? t : null;
}

/** true when the forward figure was used (drives the subtle "f" marker). */
function isFwdYield(s: ScoredStock): boolean {
  const fwd = (s as unknown as Record<string, unknown>)._fwdDivYield;
  return typeof fwd === "number" && isFinite(fwd);
}

function ScorePill({ val }: { val: number | null }) {
  // null  = no data at all (not scored)            → dash
  // 0     = scored but did not pass the test       → amber "0" so it's clearly different from null
  // > 0   = scored and passed (or bonus points)    → green
  // < 0   = scored but negative (deteriorating)    → red
  if (val === null)
    return <span className="text-xs text-gray-300 select-none">—</span>;
  const color =
    val > 0
      ? "bg-emerald-100 text-emerald-800"
      : val < 0
      ? "bg-red-100 text-red-700"
      : "bg-amber-50 text-amber-700 border border-amber-200"; // 0 = data present, test failed
  return (
    <span className={`inline-flex items-center justify-center min-w-[28px] rounded px-1.5 py-0.5 text-xs font-semibold ${color}`}>
      {val > 0 ? `+${val}` : val}
    </span>
  );
}

function SortIcon({ col, sortKey, sortDir }: { col: string; sortKey: string; sortDir: SortDir }) {
  if (col !== sortKey) return <ChevronsUpDown className="w-3 h-3 text-gray-300" />;
  return sortDir === "asc"
    ? <ChevronUp className="w-3 h-3 text-indigo-500" />
    : <ChevronDown className="w-3 h-3 text-indigo-500" />;
}

const SENTIMENT_OPTIONS: { label: SentimentOverride | "Auto"; value: SentimentOverride | null }[] = [
  { label: "Auto", value: null },
  { label: "Bullish", value: "Bullish" },
  { label: "Watch", value: "Watch" },
  { label: "Josephine", value: "Josephine" },
  { label: "Bearish", value: "Bearish" },
];

export function SentimentBadge({
  stock,
  override,
  onOverride,
}: {
  stock: ScoredStock;
  override?: SentimentOverride;
  onOverride?: (code: string, value: SentimentOverride | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function close(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const v = stock.S_sentiment_long;
  const isOverridden = override !== undefined;
  const isPositiveJosephine = v === 0 && isJosephineDip(stock);
  // Commodity gate: underlying commodity is in Sell status (QAV rule) —
  // sentiment was forced Bearish by enrichWithCommodityGate unless overridden
  const commodity = (stock as Record<string, unknown>)._commodity as string | undefined;
  const commoditySell = !isOverridden &&
    (stock as Record<string, unknown>)._commoditySell === 1;

  // A score of 0 is the between-the-lines state, which is WATCH. Josephine is
  // now only the dip: above both lines, but below last month's close.
  let label = "Watch";
  let colorCls = SENTIMENT_COLORS["watch"];
  // No 3PTL could be drawn (under a year of history) and nothing has been set
  // by hand: say so, rather than showing a Watch the stock has not earned.
  if (v === null || v === undefined) { label = "No chart"; colorCls = SENTIMENT_COLORS["insufficient_data"]; }
  if (v === 2)  { label = "Bullish";   colorCls = SENTIMENT_COLORS["bullish_proxy"]; }
  if (v === -1) { label = "Bearish";   colorCls = SENTIMENT_COLORS["negative"]; }
  if (v === 0 && isPositiveJosephine) {
    // No arrow any more: it only existed to tell this apart from the other,
    // between-the-lines Josephine, and that one is now called Watch.
    label = "Josephine";     // teal — above the lines, dipped on the month
    colorCls = SENTIMENT_COLORS["positive_josephine"];
  }
  if (commoditySell) label = `Bearish ⛏`;
  // Falling-knife gate (set by the 3PTL engine, see lib/trendline-v3.ts): the
  // highs are still falling, so it reads Bearish whatever the lines say.
  const knife = !isOverridden && !commoditySell && v === -1 &&
    (stock as Record<string, unknown>)._fallingKnife === 1;
  const knifeNote = (stock as Record<string, unknown>)._knifeNote as string | null | undefined;
  if (knife) label = `Bearish 🔪`;

  return (
    <div ref={ref} className="relative inline-block">
      <button
        onClick={() => setOpen((x) => !x)}
        className={`text-xs px-2 py-0.5 rounded-full font-medium transition-opacity hover:opacity-80 ${colorCls}`}
        title={
          commoditySell
            ? `Commodity gate: ${commodity} is in Sell status — stock forced Bearish (QAV rule). Manual override still available.`
            : knife
            ? `Falling knife gate: ${(knifeNote ?? "its highs are still falling").replace(/^falling knife — /, "")}. It reads Bearish whatever the buy and sell lines say. Manual override still available.`
            : isOverridden ? `Manual override: ${override}. Click to change.`
            : (v === null || v === undefined) ? "Too little price history for a 3PTL yet, so sentiment is left unscored. Click to set it by hand."
            : "Click to manually set 3PTL sentiment"
        }
      >
        {label}{isOverridden && " ✎"}
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1 left-1/2 -translate-x-1/2 bg-white border border-gray-200 rounded-lg shadow-lg p-1.5 min-w-[140px]">
          <p className="text-xs text-gray-400 px-2 pb-1 border-b border-gray-100 mb-1">3PTL override</p>
          {SENTIMENT_OPTIONS.map(({ label: l, value }) => (
            <button
              key={l}
              onClick={() => { onOverride?.(stock.Code, value); setOpen(false); }}
              className={`w-full text-left text-xs px-2 py-1.5 rounded hover:bg-gray-50 flex items-center justify-between ${
                (value === null && !isOverridden) || (value === override) ? "font-semibold text-indigo-600" : "text-gray-700"
              }`}
            >
              {l}
              {((value === null && !isOverridden) || (value === override)) && <span>✓</span>}
            </button>
          ))}
          <a
            href={`https://www.tradingview.com/chart/?symbol=ASX:${stock.Code}&interval=1M`}
            target="_blank"
            rel="noopener noreferrer"
            className="block text-xs text-indigo-500 hover:text-indigo-700 px-2 py-1.5 border-t border-gray-100 mt-1"
            onClick={() => setOpen(false)}
          >
            Open {stock.Code} on TradingView ↗
          </a>
        </div>
      )}
    </div>
  );
}

/**
 * The small tags beside a code: red flag, held, Phase 2 missing or out of date,
 * scored from an ASX report, and the reporting-season hold. One component so
 * the table row and the code-lookup popup (components/code-lookup.tsx) can
 * never disagree about what a stock is carrying.
 */
export function CodeMarkers({
  stock, redFlags, ownedCodes, reporting,
}: {
  stock: ScoredStock;
  redFlags?: Record<string, RedFlagEntry>;
  ownedCodes?: Set<string>;
  reporting?: Record<string, ReportingStatus>;
}) {
  return (
    <>
      {(() => {
        const rf = redFlags?.[stock.Code];
        if (!hasRedFlag(rf)) return null;
        return (
          <span
            className="ml-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-red-100 text-red-700 border border-red-300 align-middle cursor-help"
            title={redFlagSummary(rf)}
          >
            ⚑ RED FLAG
          </span>
        );
      })()}
      {ownedCodes?.has(stock.Code) && (
        <span
          className="ml-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-700 border border-violet-300 align-middle"
          title="You hold this — see the My Holdings tab"
        >
          held
        </span>
      )}
      {(stock as Record<string, unknown>)._missingPhase2 === 1 && (
        <a
          href={`https://www.stockdoctor.com.au/Company/${stock.Code}?page=financials`}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="ml-1.5 text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-700 border border-sky-300 align-middle hover:bg-sky-200"
          title={`No Phase 2 score yet for ${(stock as Record<string, unknown>)._missingWhich}. Open Stock Doctor financials to collect it, then add to the Phase 2 sheet.`}
        >
          🔎 P2
        </a>
      )}
      {/* Phase 2 history is behind Stock Doctor: the company has
          reported a newer period than the history holds. Set by
          enrichWithPhase2 on every scoring run. */}
      {(stock as Record<string, unknown>)._phase2Stale === 1 && (
        <a
          href={`https://www.stockdoctor.com.au/Company/${stock.Code}?page=financials`}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="ml-1.5 text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 border border-indigo-300 align-middle hover:bg-indigo-200"
          title={`Phase 2 out of date — PE / Equity history stops at ${String((stock as Record<string, unknown>)._phase2Has ?? "").slice(0, 7)}, Stock Doctor now has ${String((stock as Record<string, unknown>)._phase2Now ?? "").slice(0, 7)}. PE Hi/Lo and Equity Increasing are scored on the older history until it is re-collected.`}
        >
          ♻️ P2
        </a>
      )}
      {/* Scored from the company's own ASX report because Stock
          Doctor is a period behind — lib/asx-financials.ts. */}
      {!!(stock as Record<string, unknown>)._asxPeriod && (
        <span
          className="ml-1.5 text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-teal-100 text-teal-800 border border-teal-300 align-middle cursor-help"
          title={String((stock as Record<string, unknown>)._asxNote ?? "")}
        >
          📄 ASX {String((stock as Record<string, unknown>)._asxPeriod).slice(0, 7)}
        </span>
      )}
      {(stock as Record<string, unknown>)._staleData === 1 && (() => {
        // What the ASX says about it, when the reporting check
        // has an answer for the period this stock is still on.
        const period = String((stock as Record<string, unknown>)._lastPeriod ?? "").slice(0, 10);
        const rep = reporting?.[stock.Code];
        const known = rep && rep.balanceDate === period && rep.state !== "unknown" ? rep : null;
        const tone = known?.state === "overdue"
          ? "bg-red-100 text-red-700 border-red-300"
          : "bg-amber-100 text-amber-700 border-amber-300";
        return (
          <span
            className={`ml-1.5 text-[10px] font-medium px-1.5 py-0.5 rounded-full border align-middle cursor-help ${tone}`}
            title={`HOLD — last reported numbers are ${((stock as Record<string, unknown>)._dataMonthsOld as number)?.toFixed(1)} months old (period ${period}). Reporting-season rule: don't buy on data older than 6 months.${known ? `\n${known.detail}` : " Check Stock Doctor for fresh numbers."}`}
          >
            📅 {((stock as Record<string, unknown>)._dataMonthsOld as number)?.toFixed(1)}mo
            {known?.state === "reported" && " · on ASX"}
            {known?.state === "overdue" && " · overdue"}
          </span>
        );
      })()}
    </>
  );
}

export function StockTable({ stocks, showAll, filterSentiment, onChangeFilterSentiment, borrowingRate, phase2Loaded, sentimentOverrides, onSentimentOverride, history, ownedCodes, redFlags, reporting, indexMembership }: StockTableProps) {
  const [sortKey, setSortKey] = useState<SortKey>("QAV");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [expandedCode, setExpandedCode] = useState<string | null>(null);
  const [minAdt, setMinAdt] = useState(0);
  /** Dividend filter: any / pays a dividend at all / yield above a floor. */
  const [minYield, setMinYield] = useState<number | "any">("any");
  const [search, setSearch] = useState("");
  const [indexFilter, setIndexFilter] = useState<IndexFilter>("any");

  function toggleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("desc");
    }
  }

  const filtered = useMemo(() => {
    let result = [...stocks];
    if (minAdt > 0) {
      result = result.filter(
        (s) => (s["Avg Trade 3M ($000)"] ?? 0) >= minAdt
      );
    }
    if (minYield !== "any") {
      // Forward yield when the Phase 2 scrape has supplied it, else the CSV's
      // trailing yield. ">0" is the "actually pays a dividend" filter.
      result = result.filter((s) => (effYield(s) ?? 0) > minYield - 1e-9);
    }
    // Any combination can be selected, so Bullish + Watch is one list. Nothing
    // ticked means no filter rather than no rows.
    if (filterSentiment.length > 0) {
      result = result.filter((s) => {
        const k = sentimentKeyOf(s.S_sentiment_long, isJosephineDip(s));
        return k !== null && filterSentiment.indexOf(k) >= 0;
      });
    }
    if (indexFilter !== "any" && indexMembership) {
      result = result.filter((s) => {
        const t = tierOf(indexMembership, s.Code);
        if (indexFilter === "none") return t === null;
        if (indexFilter === "changing") return pendingFor(indexMembership, s.Code).length > 0;
        return t !== null && t <= indexFilter; // in the ASX 200 includes the ASX 20
      });
    }
    if (search.trim()) {
      const q = search.trim().toUpperCase();
      result = result.filter(
        (s) => s.Code.toUpperCase().includes(q) || s.Name.toUpperCase().includes(q)
      );
    }
    return result;
  }, [stocks, minAdt, minYield, filterSentiment, search, indexFilter, indexMembership]);

  const sorted = useMemo(() => {
    return [...filtered].sort((a, b) => {
      let av: number | string | null = null;
      let bv: number | string | null = null;
      if (sortKey === "Code") {
        av = a.Code; bv = b.Code;
      } else if (sortKey === "yield") {
        av = effYield(a) ?? -Infinity;
        bv = effYield(b) ?? -Infinity;
      } else if (sortKey === "adt") {
        av = a["Avg Trade 3M ($000)"] ?? -Infinity;
        bv = b["Avg Trade 3M ($000)"] ?? -Infinity;
      } else if (sortKey === "index") {
        // ASX 20 first when descending; ties by market cap, biggest first.
        av = tierRank(tierOf(indexMembership ?? null, a.Code)) * 1e9 + Math.min(a["Market Cap ($M)"] ?? 0, 9e8);
        bv = tierRank(tierOf(indexMembership ?? null, b.Code)) * 1e9 + Math.min(b["Market Cap ($M)"] ?? 0, 9e8);
      } else if (sortKey === "tr1y" || sortKey === "tr3y" || sortKey === "tr5y") {
        av = totalReturnOf(a, sortKey) ?? -Infinity;
        bv = totalReturnOf(b, sortKey) ?? -Infinity;
      } else {
        av = (a as Record<string, unknown>)[sortKey] as number | null;
        bv = (b as Record<string, unknown>)[sortKey] as number | null;
        av = av ?? -Infinity;
        bv = bv ?? -Infinity;
      }
      if (typeof av === "string" && typeof bv === "string") {
        return sortDir === "asc" ? av.localeCompare(bv) : bv.localeCompare(av);
      }
      return sortDir === "asc"
        ? (av as number) - (bv as number)
        : (bv as number) - (av as number);
    });
  }, [filtered, sortKey, sortDir, indexMembership]);

  const Th = ({
    label,
    col,
    title,
    className = "",
  }: {
    label: string;
    col: SortKey;
    title?: string;
    className?: string;
  }) => (
    <th
      className={`px-2 md:px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide cursor-pointer select-none whitespace-nowrap hover:text-gray-800 ${className}`}
      onClick={() => toggleSort(col)}
      title={title}
    >
      <div className="flex items-center gap-1">
        {label}
        {/* The sort arrows cost ~16px a column — the difference between the
            breakdown button being on a phone screen and just off it. Tapping
            the heading still sorts. */}
        <span className="hidden md:inline-flex"><SortIcon col={col} sortKey={sortKey} sortDir={sortDir} /></span>
      </div>
    </th>
  );

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="flex flex-wrap items-center gap-4 p-4 bg-gray-50 rounded-xl border border-gray-200">
        <div className="flex items-center gap-2">
          <label className="text-sm font-medium text-gray-600">Min ADT $</label>
          <select
            value={minAdt}
            onChange={(e) => setMinAdt(Number(e.target.value))}
            className="text-sm border border-gray-300 rounded-lg px-2.5 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-400"
          >
            <option value={0}>Any</option>
            <option value={100}>≥ $100k</option>
            <option value={250}>≥ $250k</option>
            <option value={500}>≥ $500k</option>
            <option value={1000}>≥ $1M</option>
            <option value={2000}>≥ $2M</option>
            <option value={5000}>≥ $5M</option>
          </select>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-sm font-medium text-gray-600">Dividend</label>
          <select
            value={String(minYield)}
            onChange={(e) => setMinYield(e.target.value === "any" ? "any" : Number(e.target.value))}
            className="text-sm border border-gray-300 rounded-lg px-2.5 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-400"
          >
            <option value="any">Any</option>
            <option value="0">Pays a dividend</option>
            <option value="2">Yield ≥ 2%</option>
            <option value="4">Yield ≥ 4%</option>
            <option value="6">Yield ≥ 6%</option>
          </select>
        </div>
        <div className="flex items-center gap-2">
          <label
            className="text-sm font-medium text-gray-600"
            title={indexMembership ? `S&P/ASX index, from index-fund holdings of ${shortDate(indexMembership.asOf)}${indexMembership.mode === "snapshot" ? " (saved copy)" : ""}` : "S&P/ASX index membership is loading"}
          >
            Index
          </label>
          <select
            value={String(indexFilter)}
            onChange={(e) => {
              const v = e.target.value;
              setIndexFilter(v === "any" || v === "none" || v === "changing" ? v : (Number(v) as IndexTier));
            }}
            disabled={!indexMembership}
            className="text-sm border border-gray-300 rounded-lg px-2.5 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-400 disabled:opacity-50"
          >
            <option value="any">Any</option>
            {INDEX_TIERS.map((t) => <option key={t} value={t}>In ASX {t}</option>)}
            <option value="none">Outside ASX 300</option>
            <option value="changing">Joining / leaving</option>
          </select>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <label
            className="text-sm font-medium text-gray-600"
            title="Tick any combination. Nothing ticked shows every sentiment."
          >
            Sentiment
          </label>
          {SENTIMENT_KEYS.map(({ key, label }) => {
            const on = filterSentiment.indexOf(key) >= 0;
            return (
              <label
                key={key}
                className="flex items-center gap-1.5 text-sm text-gray-700 cursor-pointer select-none px-1.5 py-1 rounded hover:bg-gray-50"
              >
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() =>
                    onChangeFilterSentiment(
                      on ? filterSentiment.filter((k) => k !== key)
                         : filterSentiment.concat(key))
                  }
                  className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-400"
                />
                {label}
              </label>
            );
          })}
          {filterSentiment.length > 0 ? (
            <button
              onClick={() => onChangeFilterSentiment([])}
              className="text-xs text-indigo-500 hover:text-indigo-700 underline"
            >
              clear
            </button>
          ) : (
            <span className="text-xs text-gray-400">all</span>
          )}
        </div>
        <div className="flex items-center gap-1.5 ml-auto">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search code or name…"
            className="text-sm border border-gray-300 rounded-lg px-3 py-1.5 bg-white w-48 focus:outline-none focus:ring-2 focus:ring-indigo-400 placeholder-gray-400"
          />
          {search && (
            <button onClick={() => setSearch("")} className="text-gray-400 hover:text-gray-600 text-lg leading-none">✕</button>
          )}
          <span className="text-sm text-gray-400 whitespace-nowrap">
            {sorted.length} stock{sorted.length !== 1 ? "s" : ""}
            {!showAll && " in buy list"}
          </span>
        </div>
      </div>

      {/* Table */}
      <div className="overflow-x-auto rounded-xl border border-gray-200 shadow-sm">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr>
              {/* PHONE WIDTH: sixteen columns do not fit in 375px, and sideways
                  scrolling hides the QAV and the sentiment — the two things
                  the list is opened for. Below tablet width the table keeps
                  Code, Price, QAV, Quality, Sentiment and the breakdown
                  button; everything else is one tap away in the breakdown. */}
              <th className="hidden md:table-cell px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide w-8">#</th>
              {/* Code stays put while the table scrolls sideways (Doug,
                  2026-12-12). Opaque, with a hairline on its right edge, so
                  the columns slide under it. */}
              <Th label="Code" col="Code" className={`min-w-[80px] ${FROZEN} bg-gray-50 z-10`} />
              <th className="hidden md:table-cell px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide min-w-[160px]">Company</th>
              <th className="hidden md:table-cell px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Sector</th>
              <th className="hidden sm:table-cell px-3 py-3 text-right text-xs font-semibold text-gray-500 uppercase tracking-wide">Price</th>
              <th className="hidden md:table-cell px-3 py-3 text-right text-xs font-semibold text-gray-500 uppercase tracking-wide" title="Intrinsic Value 1 — EPS ÷ 19.5% (Tony's hurdle)">IV1</th>
              <th className="hidden md:table-cell px-3 py-3 text-right text-xs font-semibold text-gray-500 uppercase tracking-wide" title="Intrinsic Value 2 — Forecast EPS ÷ 10.1% (market hurdle)">IV2</th>
              <Th label="ADT $k" col="adt" title="Average Daily Traded (3 month, $000)" className="hidden md:table-cell text-right" />
              <Th label="DIV YLD" col="yield" title="Forward dividend yield from Stock Doctor where scraped (marked f), otherwise the CSV trailing yield" className="hidden md:table-cell text-right" />
              <Th label="QAV" col="QAV" title="Quality / PCF × 100 — the main ranking score" className="text-center" />
              <Th label="Quality" col="Quality" title="Average score per column (TotalScore ÷ Count) — green ≥ 75%" className="text-center" />
              <Th label="PCF" col="PCF" title="Price to Cash Flow — lower is cheaper" className="hidden md:table-cell text-center" />
              <th className="px-1.5 md:px-3 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wide">Sentiment</th>
              <th className="hidden md:table-cell px-3 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wide" title="Active on-market buyback detected via ASX announcements">BB</th>
              <th className="px-1.5 md:px-3 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wide"><span className="hidden md:inline">Breakdown</span></th>
              {/* QAV over time. Doug, 2026-11-15: "the historic trend aspect I
                  don't feel is providing much value here. Can we move it to the
                  far right of the columns, so off screen, even better track it
                  on the phase 2 records sheet." It is the last column here and
                  also sits on the Phase 2 page. */}
              {/* Total return — price plus dividends reinvested — over 1, 3 and
                  5 years. Out at the far right with Trend: reference, not part
                  of the score. */}
              <Th label="1Y TR" col="tr1y" title="Total return over 1 year: price change plus dividends reinvested (franking credits not included)" className="hidden md:table-cell text-right" />
              <Th label="3Y TR" col="tr3y" title="Total return over 3 years: price change plus dividends reinvested (franking credits not included)" className="hidden md:table-cell text-right" />
              <Th label="5Y TR" col="tr5y" title="Total return over 5 years: price change plus dividends reinvested (franking credits not included)" className="hidden md:table-cell text-right" />
              <th className="hidden md:table-cell px-3 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wide" title="QAV over time — click for the full history">Trend</th>
              {/* S&P/ASX index, narrowest only (Doug's index rebalance study,
                  2026-12-19). Reference, like Trend: not part of the score. */}
              <Th label="Index" col="index" title="Narrowest S&P/ASX index the stock is in (ASX 20 is also in the 50, 100, 200 and 300), from the index funds' holdings. Arrows mark announced rebalance changes." className="hidden md:table-cell text-center" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {sorted.map((stock, idx) => {
              const isExpanded = expandedCode === stock.Code;
              const adt = stock["Avg Trade 3M ($000)"];
              const adtStr =
                adt === null
                  ? "—"
                  : adt >= 1000
                  ? `$${(adt / 1000).toFixed(1)}M`
                  : `$${adt.toFixed(0)}k`;

              return (
                <React.Fragment key={stock.Code}>
                  <tr
                    className={`transition-colors ${
                      isExpanded ? "bg-indigo-50" : "hover:bg-gray-50"
                    }`}
                  >
                    <td className="hidden md:table-cell px-3 py-3 text-xs text-gray-400">{idx + 1}</td>
                    <td className={`px-2 md:px-3 py-3 font-bold md:whitespace-nowrap ${FROZEN} z-[1] ${isExpanded ? "bg-indigo-50" : "bg-gray-50"}`}>
                      <a
                        href={`https://finance.yahoo.com/quote/${stock.Code}.AX/`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-indigo-700 hover:text-indigo-900 hover:underline"
                        title={`Open ${stock.Code}.AX on Yahoo Finance`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {stock.Code}
                      </a>
                      <CodeMarkers stock={stock} redFlags={redFlags} ownedCodes={ownedCodes} reporting={reporting} />
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-gray-700 max-w-[220px] truncate" title={stock.Name}>
                      {stock.Name}
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-xs text-gray-500 max-w-[130px] truncate" title={stock["Industry Group"]}>
                      {stock["Industry Group"]}
                    </td>
                    <td className="hidden sm:table-cell px-3 py-3 text-right font-mono text-gray-700">
                      {stock["Share Price ($)"] !== null
                        ? `$${stock["Share Price ($)"]?.toFixed(2)}`
                        : "—"}
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-right font-mono text-xs text-indigo-600">
                      {stock.IV1 !== null ? `$${stock.IV1.toFixed(2)}` : "—"}
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-right font-mono text-xs text-violet-600">
                      {stock.IV2 !== null ? `$${stock.IV2.toFixed(2)}` : "—"}
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-right text-gray-600">{adtStr}</td>
                    <td className="hidden md:table-cell px-3 py-3 text-right font-mono text-xs">
                      {effYield(stock) !== null ? (
                        <span className={effYield(stock)! > 0 ? "text-emerald-700" : "text-gray-400"}>
                          {effYield(stock)!.toFixed(1)}%
                          {isFwdYield(stock) && <span className="text-gray-400 ml-0.5" title="forward yield">f</span>}
                        </span>
                      ) : (
                        <span className="text-gray-300">—</span>
                      )}
                    </td>
                    <td className="px-1.5 md:px-3 py-3 text-center">
                      <span className={`inline-flex items-center justify-center min-w-[52px] rounded-full px-2.5 py-1 text-sm font-bold ${qavColor(stock.QAV)}`}>
                        {stock.QAV !== null ? stock.QAV.toFixed(1) : "—"}
                      </span>
                    </td>
                    <td className="px-1.5 md:px-3 py-3 text-center">
                      {stock.Quality !== null ? (
                        <span className={`inline-flex items-center justify-center min-w-[52px] rounded-full px-2 py-0.5 text-xs font-bold ${
                          stock.Quality >= 0.75
                            ? "bg-emerald-100 text-emerald-800"
                            : stock.Quality > 0
                            ? "bg-amber-100 text-amber-800"
                            : "bg-gray-100 text-gray-500"
                        }`}>
                          {(stock.Quality * 100).toFixed(1)}%
                        </span>
                      ) : (
                        <span className="text-xs text-gray-300">—</span>
                      )}
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-center font-mono text-xs text-gray-600">
                      {stock.PCF !== null ? stock.PCF.toFixed(1) : "—"}
                    </td>
                    <td className="px-1.5 md:px-3 py-3 text-center">
                      <SentimentBadge
                        stock={stock}
                        override={sentimentOverrides?.[stock.Code]}
                        onOverride={onSentimentOverride}
                      />
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-center">
                      {stock.S_buyback === 1 ? (
                        <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-orange-100 text-orange-700 text-xs font-bold" title="Active buyback detected">↑</span>
                      ) : (
                        <span className="text-xs text-gray-300">—</span>
                      )}
                    </td>
                    <td className="px-1.5 md:px-3 py-3 text-center">
                      <button
                        onClick={() => setExpandedCode(isExpanded ? null : stock.Code)}
                        className="p-1 rounded hover:bg-indigo-100 transition-colors"
                        title="Show score breakdown"
                      >
                        <Info className="w-4 h-4 text-indigo-400 hover:text-indigo-600" />
                      </button>
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-right"><TotalReturnCell value={totalReturnOf(stock, "tr1y")} /></td>
                    <td className="hidden md:table-cell px-3 py-3 text-right"><TotalReturnCell value={totalReturnOf(stock, "tr3y")} /></td>
                    <td className="hidden md:table-cell px-3 py-3 text-right"><TotalReturnCell value={totalReturnOf(stock, "tr5y")} /></td>
                    <td className="hidden md:table-cell px-3 py-3 text-center">
                      <QavSparkline code={stock.Code} points={history?.[stock.Code]} />
                    </td>
                    <td className="hidden md:table-cell px-3 py-3 text-center">
                      <IndexCell m={indexMembership} code={stock.Code} />
                    </td>
                  </tr>
                  {isExpanded && (
                    <tr key={`${stock.Code}-expand`} className="bg-indigo-50 border-b border-indigo-100">
                      <td colSpan={20} className="px-6 py-4">
                        <ScoreBreakdown stock={stock} borrowingRate={borrowingRate} phase2Loaded={phase2Loaded} />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>

        {sorted.length === 0 && (
          <div className="text-center py-16 text-gray-400">
            No stocks match the current filters.
          </div>
        )}
      </div>
    </div>
  );
}

export function ScoreBreakdown({ stock, borrowingRate, phase2Loaded }: { stock: ScoredStock; borrowingRate: number; phase2Loaded?: boolean }) {
  const adt = stock["Avg Trade 3M ($000)"];
  const price = stock["Share Price ($)"];
  const divYield = stock["Div Yield (%)"];
  const divCoversDebt = divYield !== null && divYield > borrowingRate;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-6 text-sm text-gray-600">
        <span><strong className="text-gray-800">Price:</strong> {price !== null ? `$${price.toFixed(2)}` : "—"}</span>
        <span><strong className="text-gray-800">ADT:</strong> {adt !== null ? `$${adt.toFixed(0)}k` : "—"}</span>
        <span><strong className="text-gray-800">PCF:</strong> {stock.PCF !== null ? stock.PCF.toFixed(1) : "—"}</span>
        <span><strong className="text-gray-800">IV1:</strong> {stock.IV1 !== null ? `$${stock.IV1.toFixed(2)}` : "—"}</span>
        <span><strong className="text-gray-800">IV2:</strong> {stock.IV2 !== null ? `$${stock.IV2.toFixed(2)}` : "—"}</span>
        <span><strong className="text-gray-800">PE:</strong> {stock.PE !== null ? stock.PE.toFixed(1) : "—"}</span>
        <span>
          <strong className="text-gray-800">Div Yield:</strong>{" "}
          {divYield !== null ? (
            <span className={divCoversDebt ? "text-emerald-700 font-semibold" : ""}>
              {divYield.toFixed(1)}%
              {divCoversDebt ? (
                <span className="ml-1.5 text-xs bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded-full">
                  &gt; {borrowingRate}% ✓
                </span>
              ) : (
                <span className="ml-1.5 text-xs text-gray-400">
                  &lt; {borrowingRate}% borrow cost
                </span>
              )}
            </span>
          ) : "—"}
        </span>
        <span><strong className="text-gray-800">FH Rating:</strong> {stock["Financial Health Rating"] || "—"}</span>
        <span><strong className="text-gray-800">FH Trend:</strong> {stock["Financial Health Trend"] || "—"}</span>
        <span><strong className="text-gray-800">Star Status:</strong> {stock["Star Stock Status"] || "—"}</span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-2">
        {SCORE_COL_META.map((meta) => {
          const val = (stock as Record<string, unknown>)[meta.key] as number | null;

          // Sub-label under the score name — phase-specific context
          let subLabel: React.ReactNode = null;
          if (meta.key === "S_sentiment_long") {
            // Source label: manual override > 3PTL calc > SDMAX
            const src = " · auto 3PTL";
            if (val === null) subLabel = <span className="text-xs text-gray-400">No chart yet · unscored</span>;
            else if (val === 2)  subLabel = <span className="text-xs font-medium text-emerald-600">↑ Bullish{src}</span>;
            else if (val === -1) subLabel = <span className="text-xs font-medium text-red-500">↓ Bearish{src}</span>;
            // The 0 state is Watch unless it carries the dip marker — this
            // label still called every 0 "Josephine", a leftover from before
            // the 2026-10-06 rename, so a Watch stock's badge and its
            // breakdown disagreed.
            else subLabel = <span className="text-xs text-sky-600">⇔ {isJosephineDip(stock) ? "Josephine" : "Watch"}{src}</span>;
          } else if (meta.key === "S_buyback") {
            if (val === 1)  subLabel = <span className="text-xs font-medium text-emerald-600">✓ Active · ASX</span>;
            else subLabel = <span className="text-xs text-gray-400">Not detected · ASX</span>;
          } else if (meta.phase === 2) {
            if (val !== null && val > 0) {
              subLabel = <span className="text-xs font-medium text-emerald-600">✓ Pass · Spreadsheet</span>;
            } else if (val === 0) {
              subLabel = <span className="text-xs font-medium text-amber-600">✗ Fail · Spreadsheet</span>;
            } else if (val !== null && val < 0) {
              subLabel = <span className="text-xs font-medium text-red-500">✗ Worst · Spreadsheet</span>;
            } else if (meta.key === "S_pe_hi_lo" && phase2Loaded && !(Number(stock.PE) > 0)) {
              // Blank by rule, not missing: no current PE leaves PE Hi/Lo blank
              // (enrichWithPhase2), even when the workbook still holds a score.
              subLabel = <span className="text-xs text-gray-400">No current PE · blank</span>;
            } else if (phase2Loaded) {
              subLabel = <span className="text-xs text-gray-400">Not in spreadsheet</span>;
            } else {
              subLabel = <span className="text-xs text-teal-600">↑ Load Phase 2 Spreadsheet</span>;
            }
          } else if (meta.phase === 1) {
            subLabel = <span className="text-xs text-indigo-400">3PTL (manual)</span>;
          } else if (meta.key === "S_new_upturn") {
            // This card used to be labelled "MorningStar" — every phase-3
            // column fell through to that label, including this one.
            subLabel = <span className="text-xs text-indigo-400">buy-line breach · auto 3PTL</span>;
          }

          return (
            <div
              key={meta.key}
              className="bg-white rounded-lg border border-gray-200 px-3 py-2 flex items-center justify-between gap-2"
              title={meta.description}
            >
              <div className="min-w-0">
                <p className="text-xs font-semibold text-gray-700 truncate">{meta.label}</p>
                {subLabel}
              </div>
              <ScorePill val={val} />
            </div>
          );
        })}
      </div>

      <div className="text-xs text-gray-400">
        Total: <strong className="text-gray-600">{stock.TotalScore.toFixed(1)}</strong> across{" "}
        <strong className="text-gray-600">{stock.Count}</strong> scored columns ·{" "}
        Quality (avg): <strong className="text-gray-600">{stock.Quality?.toFixed(3) ?? "—"}</strong> ·{" "}
        QAV: <strong className="text-gray-700">{stock.QAV?.toFixed(2) ?? "—"}</strong>
      </div>
    </div>
  );
}
