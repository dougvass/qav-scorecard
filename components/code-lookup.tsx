"use client";

/**
 * Look up one code — any ASX code — and see its QAV score in a popup.
 *
 * Doug, 2026-12-12: "a little field where i could type in a stock code, even
 * one that isn't in the Phase 0 or Phase 2 workbooks, it would then provide a
 * pop up window with a QAV score."
 *
 * Where the answer comes from, in order:
 *
 *   1. The loaded Stock Doctor list. The popup shows the stock the table holds
 *      — the same object, so the same score, breakdown and markers, and a
 *      sentiment override made here is the one the table uses.
 *   2. Stock Doctor's WHOLE-MARKET export (lib/sd-market-storage.ts), for a
 *      company his checklist filter leaves out. Its row is scored by the page's
 *      own chain (`scoreLookupRow`, app/page.tsx), so the rules are the
 *      table's; what the stored runs lack for a code outside the list is
 *      supplied here for that code only — a live 3PTL read, and PE / equity
 *      history read from Stock Doctor on request ("Read history"). Nothing it
 *      shows is written into the scorecard, its list, the buy list or the
 *      history. A fund in the export goes to 3.
 *   3. A fund or LIC — set aside when the CSV is loaded, or on the bundled
 *      ETF / LIC lists. Never scored on the checklist; ranked on /etf.
 *   4. Anything else gets NO QAV score. Eight checklist items need figures only
 *      Stock Doctor supplies: forecast EPS feeds three (growth/PE, IV2, and IV2
 *      at half the price — IV1 is on REPORTED EPS), and Star Stock, Financial
 *      Health rating, its trend, the consensus target and directors' holdings
 *      one each. A score without them would be a different number from the
 *      one the table shows, so the popup gives what can be had without Stock
 *      Doctor — the Market Index listing, any Phase 2 workbook row, and a live
 *      3PTL read — and says what is missing.
 *
 * 2 was agreed with Doug the same day — "Yes, go with both once SD is back" —
 * and built when it was, 2026-12-12.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Search, X } from "lucide-react";
import { ScoredStock, StockRow } from "@/lib/types";
import { qavColor, isFundCode, isSetAsideFund } from "@/lib/qav-scoring";
import { ScoreBreakdown, SentimentBadge, CodeMarkers } from "@/components/stock-table";
import { StoredSentiments, SentimentOverride } from "@/lib/sentiment-storage";
import { RedFlagEntry } from "@/lib/redflags";
import { ReportingStatus } from "@/lib/reporting";
import { MarketCompany } from "@/lib/market-index";
import {
  StoredTrendlines, TrendlineEntry, TrendlineSentiment, toStoredSentiment,
} from "@/lib/trendline-storage";
import { formatLoadedAt } from "@/lib/csv-storage";
import type { Phase2Entry } from "@/lib/phase2-storage";
import { StoredLookupHistory, HistoryRead, toPhase2Entry } from "@/lib/lookup-history-storage";

/** The fields of a Phase 2 workbook row this popup reads. */
type Phase2Row = {
  S_equity_inc: number | null;
  S_pe_hi_lo: number | null;
  lastPeriod?: string | null;
};

export interface CodeLookupProps {
  /** Every company scored from the loaded Stock Doctor list; null before one is loaded. */
  stocks: ScoredStock[] | null;
  /** The buy list, best first — for the "#3 of 48" line. */
  buyList: ScoredStock[];
  /** Rows of the list set aside as ETFs, funds and LICs. */
  funds: StockRow[];
  /** When the list on screen was loaded (ISO), for the popup's footer. */
  listLoadedAt: string | null;
  /** Market Index: every listed company, when that list has been uploaded. */
  companies?: Record<string, MarketCompany>;
  /** The Market Index list's own date. */
  companiesAsOf?: string | null;
  phase2?: Record<string, Phase2Row> | null;
  trendlines?: StoredTrendlines | null;
  borrowingRate: number;
  phase2Loaded: boolean;
  ownedCodes?: Set<string>;
  redFlags?: Record<string, RedFlagEntry>;
  reporting?: Record<string, ReportingStatus>;
  sentimentOverrides?: StoredSentiments;
  onSentimentOverride?: (code: string, value: SentimentOverride | null) => void;
  /** Stock Doctor's whole-market export, parsed — lookups only. */
  market?: { rows: StockRow[]; loadedAt: string } | null;
  /** Score one row of it through the table's own chain (app/page.tsx). */
  scoreLookupRow?: (row: StockRow, phase2: Phase2Entry | null, trend: TrendlineEntry | null) => ScoredStock;
  /** PE / equity history read from Stock Doctor for codes outside the workbook. */
  lookupHistory?: StoredLookupHistory | null;
  /** The last failed history read per code, with when it failed. */
  historyErrors?: Record<string, { error: string; at: string }>;
  /** Ask for one company's history: through the listening Stock Doctor tab, or
   *  by opening its financials page for the bookmark. */
  onRequestHistory?: (code: string, opts?: { viaWindow?: boolean }) => Promise<"bridge" | "window" | "blocked">;
}

/** "bhp", "ASX:BHP" and "BHP.AX" all mean BHP. */
function normalise(q: string): string {
  return q.trim().toUpperCase().replace(/^ASX:\s*/, "").replace(/\.AX$/, "").trim();
}

/** ASX codes are three to six letters and digits (PMGOLD and SGLLV are six and five). */
const CODE_SHAPE = /^[A-Z0-9]{3,6}$/;

/** Typed in code form ("BHP.AX", "ASX:BHP") rather than as a word that might be a name. */
function typedAsCode(q: string): boolean {
  return /^\s*ASX:/i.test(q) || /\.AX\s*$/i.test(q);
}

/**
 * Read a 3PTL reading for the popup.
 *
 *  - Josephine means the dip only when the note says the price is below last
 *    month's close; any other Josephine is between the lines, i.e. Watch —
 *    the table's rule (enrichWithTrendlines in app/page.tsx).
 *  - The engine's empty result is `sentiment "Josephine", note "insufficient
 *    data"`: twelve monthly bars reach the engine, but fewer than twelve sit
 *    inside its five-year window. That is NO chart (Doug, 2026-11-14: under a
 *    year of history is left unscored). The table's 3PTL run still stores it
 *    as a Josephine and so shows Watch — a known gap, raised 2026-12-12.
 *
 * Returns null when there is no reading to show.
 */
function readSentiment(raw: string | null | undefined, note: string | null | undefined): TrendlineSentiment | null {
  const n = (note ?? "").toLowerCase();
  if (!raw || n === "insufficient data") return null;
  const s = toStoredSentiment(raw);
  if (s !== "Josephine") return s;
  const dip = n.includes("↗") || /below last month(?:'s)? close/.test(n) ||
    n.includes("josephine: positive") || n.includes("positive 3ptl");
  return dip ? "Josephine" : "Watch";
}

const CHIP: Record<TrendlineSentiment, string> = {
  Bullish: "bg-green-100 text-green-800",
  Watch: "bg-sky-100 text-sky-800",
  Josephine: "bg-teal-100 text-teal-800 border border-teal-300",
  Bearish: "bg-red-100 text-red-700",
};

export function CodeLookup(props: CodeLookupProps) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState<string | null>(null);

  // Suggestions as he types: the list's companies and funds by code, with the
  // name beside it. A native datalist — no menu to build, and it works on a phone.
  const options = useMemo(() => {
    const seen = new Set<string>();
    const out: { code: string; name: string }[] = [];
    const add = (code: string, name: string) => {
      const c = code.trim().toUpperCase();
      if (!c || seen.has(c)) return;
      seen.add(c);
      out.push({ code: c, name });
    };
    for (const s of props.stocks ?? []) add(s.Code, s.Name);
    for (const r of props.funds) add(String(r.Code), String(r.Name ?? ""));
    // Then every other company Stock Doctor covers, once the whole market is in.
    for (const r of props.market?.rows ?? []) add(String(r.Code), String(r.Name ?? ""));
    return out.sort((a, b) => a.code.localeCompare(b.code));
  }, [props.stocks, props.funds, props.market]);
  const known = useMemo(() => new Set(options.map((o) => o.code)), [options]);
  const inputRef = useRef<HTMLInputElement>(null);

  function open(q: string) {
    // "ASX:" or ".AX" on its own is nothing typed.
    if (normalise(q)) setQuery(q.trim());
  }

  function close() {
    setQuery(null);
    // Back to the field for the next code — on a desktop. On a phone that
    // would bring the keyboard straight back up over the page.
    if (typeof window !== "undefined" && window.matchMedia?.("(pointer: fine)").matches) {
      inputRef.current?.focus();
    }
  }

  return (
    <>
      <form
        role="search"
        onSubmit={(e) => { e.preventDefault(); open(text); }}
        className="flex items-center rounded-lg border border-gray-300 bg-white focus-within:ring-2 focus-within:ring-indigo-400"
        title="Look up any ASX code: its QAV score, or why it has none"
      >
        <input
          ref={inputRef}
          type="text"
          value={text}
          onChange={(e) => {
            const v = e.target.value;
            setText(v);
            // Picking a suggestion from the list opens it straight away. Typing
            // does not: "WA" on the way to "WAF" must not open WA.
            const kind = (e.nativeEvent as Partial<InputEvent>).inputType;
            if ((kind === undefined || kind === "insertReplacementText") && known.has(normalise(v))) open(v);
          }}
          onFocus={(e) => e.currentTarget.select()}
          placeholder="Look up a code"
          aria-label="Look up a stock code"
          list="qav-lookup-codes"
          maxLength={60}
          autoCapitalize="characters"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          // 16px on a phone: iOS Safari zooms the page in on any smaller field
          // it focuses, and the popup then opened wider than the screen.
          className="w-full sm:w-36 min-w-0 bg-transparent px-3 py-1.5 text-base sm:text-sm uppercase placeholder:normal-case placeholder-gray-400 focus:outline-none"
        />
        <datalist id="qav-lookup-codes">
          {options.map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
        </datalist>
        <button
          type="submit"
          aria-label="Look up"
          className="px-2.5 py-1.5 text-gray-500 hover:text-indigo-600"
        >
          <Search className="w-4 h-4" />
        </button>
      </form>
      {/* Into <body>, not the header: the header is sticky with its own
          stacking order from tablet width up, which kept the popup beneath
          the account panel and any table dropdown left open. It only exists
          after he has typed something, so `document` is always there. */}
      {query !== null && typeof document !== "undefined" && createPortal(
        <LookupDialog
          {...props}
          query={query}
          onPick={(code) => { setText(code); setQuery(code); }}
          onClose={close}
        />,
        document.body,
      )}
    </>
  );
}

function LookupDialog({
  query, onPick, onClose, ...ctx
}: CodeLookupProps & { query: string; onPick: (code: string) => void; onClose: () => void }) {
  const code = normalise(query);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Held in a ref so the effect below runs once per opening. The page
  // re-renders constantly (sync status, the 3PTL run), and re-running it would
  // pull focus back to the close button each time.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Escape closes; the page behind does not scroll while the popup is up.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCloseRef.current(); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, []);

  const stock = ctx.stocks?.find((s) => s.Code.toUpperCase() === code) ?? null;
  const fundRow = stock ? null : ctx.funds.find((r) => String(r.Code).trim().toUpperCase() === code) ?? null;
  // Not in his list: Stock Doctor's whole-market export, if it has the code.
  const marketRow = stock || fundRow
    ? null
    : ctx.market?.rows.find((r) => String(r.Code).trim().toUpperCase() === code) ?? null;
  // A fund either way: set aside from this list, in the whole market as one,
  // or on the bundled ETF / LIC lists (which decide it before any list is loaded).
  const isFund = !stock && (!!fundRow || (marketRow ? isSetAsideFund(marketRow) : isFundCode(code)));
  const marketStock = marketRow && !isFund ? marketRow : null;
  const listed = ctx.companies?.[code] ?? null;
  const title = stock?.Name || (fundRow ? String(fundRow.Name ?? "") : "") ||
    (marketRow ? String(marketRow.Name ?? "") : "") || listed?.n || "";

  // What it might have meant: a code starting with it, or a company whose
  // name contains it. Not for a code typed as a code ("WGX.AX"), and not
  // the code itself — "gold" is the GOLD fund AND part of many names.
  const q = query.trim().toUpperCase();
  const asCode = typedAsCode(query);
  const suggestions = useMemo(() => {
    if (stock || asCode || q.length < 2) return [];
    const out: { code: string; name: string; scored: boolean }[] = [];
    const seen = new Set<string>([code]);
    const consider = (c: string, n: string, scored: boolean) => {
      const cu = c.toUpperCase();
      if (seen.has(cu)) return;
      if (cu.startsWith(code) || n.toUpperCase().includes(q)) {
        seen.add(cu);
        out.push({ code: cu, name: n, scored });
      }
    };
    for (const s of ctx.stocks ?? []) consider(s.Code, s.Name, true);
    for (const r of ctx.funds) consider(String(r.Code), String(r.Name ?? ""), false);
    for (const r of ctx.market?.rows ?? []) consider(String(r.Code), String(r.Name ?? ""), false);
    for (const [c, m] of Object.entries(ctx.companies ?? {})) consider(c, m.n, false);
    return out.sort((a, b) => Number(b.scored) - Number(a.scored) || a.code.localeCompare(b.code)).slice(0, 12);
  }, [stock, asCode, q, code, ctx.stocks, ctx.funds, ctx.market, ctx.companies]);
  // Under a code's own reading, near matches only when the word could well be
  // a name: four letters or more, or a code the ASX list does not know.
  const showAlso = suggestions.length > 0 && (q.length >= 4 || !listed);

  // Close on a tap of the backdrop — a CLICK, which iOS delivers, where a bare
  // mousedown on a plain div it does not. But only when the press also began
  // on the backdrop: a text selection dragged out of the dialog ends in a
  // click on the backdrop too, and must not close it.
  const downOnBackdrop = useRef<boolean | null>(null);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-gray-900/40 p-3 sm:p-6"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        const ok = e.target === e.currentTarget && downOnBackdrop.current !== false;
        downOnBackdrop.current = null;
        if (ok) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="qav-lookup-title"
        // dvh, not vh: on a phone vh is the height with the browser's toolbar
        // hidden, so the bottom of a long popup sat under the toolbar.
        className="bg-white rounded-xl shadow-xl w-full max-w-4xl max-h-[calc(100dvh-1.5rem)] sm:max-h-[calc(100dvh-3rem)] overflow-y-auto"
      >
        <div className="sticky top-0 z-10 bg-white border-b border-gray-100 px-4 sm:px-6 py-3 flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 id="qav-lookup-title" className="text-lg font-bold text-gray-900 leading-tight">
              {CODE_SHAPE.test(code) ? code : query.trim()}
              {title && <span className="ml-2 font-medium text-gray-600">{title}</span>}
              {stock && (
                <CodeMarkers stock={stock} redFlags={ctx.redFlags} ownedCodes={ctx.ownedCodes} reporting={ctx.reporting} />
              )}
            </h2>
            {(stock?.["Industry Group"] || marketRow?.["Industry Group"] || listed?.s) && (
              <p className="text-xs text-gray-500 mt-0.5">{stock?.["Industry Group"] || marketRow?.["Industry Group"] || listed?.s}</p>
            )}
          </div>
          <button
            ref={closeRef}
            onClick={onClose}
            aria-label="Close"
            className="p-1.5 -mr-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-4 sm:px-6 py-4 space-y-4">
          {stock ? (
            <ScoredView stock={stock} {...ctx} />
          ) : marketStock && ctx.scoreLookupRow ? (
            <MarketScoredView row={marketStock} {...ctx} />
          ) : isFund || CODE_SHAPE.test(code) ? (
            // Read it as a code, and offer the near matches under it.
            <>
              {isFund ? <FundView code={code} /> : <UnscoredView code={code} listed={listed} {...ctx} />}
              {showAlso && (
                <Suggestions query={query.trim()} items={suggestions} onPick={onPick} also />
              )}
            </>
          ) : (
            <Suggestions query={query.trim()} items={suggestions} onPick={onPick} tooShort={q.length < 2} />
          )}

          {(stock || marketRow || isFund || CODE_SHAPE.test(code)) && <ExternalLinks code={code} />}
        </div>
      </div>
    </div>
  );
}

/** A company in the loaded list: the score exactly as the table has it. */
function ScoredView({ stock, ...ctx }: CodeLookupProps & { stock: ScoredStock }) {
  const rank = ctx.buyList.findIndex((s) => s.Code === stock.Code);
  const qav = stock.QAV;
  return (
    <>
      <div className={`rounded-lg px-3 py-2 text-sm ${
        rank >= 0 ? "bg-emerald-50 text-emerald-800 border border-emerald-200" : "bg-gray-50 text-gray-600 border border-gray-200"
      }`}>
        {rank >= 0
          ? <>On the buy list — <strong>#{rank + 1}</strong> of {ctx.buyList.length}.</>
          : qav === null
          ? <>Not on the buy list: there is no QAV, because {stock.PCF === null || stock.PCF === 0 ? "price to cash flow can't be worked out (no operating cash flow figure)" : "no checklist item could be scored"}.</>
          // Two decimals: QAV is kept to two, and 9.97 to one place reads
          // "a QAV of 10.0 is under 10".
          : <>Not on the buy list: a QAV of {qav.toFixed(2)} is under 10.</>}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Tile label="QAV">
          <span className={`inline-flex items-center justify-center min-w-[64px] rounded-full px-3 py-1 text-lg font-bold ${qavColor(qav)}`}>
            {qav !== null ? qav.toFixed(1) : "—"}
          </span>
        </Tile>
        <Tile label="Quality">
          <span className="text-lg font-bold text-gray-800">
            {stock.Quality !== null ? `${(stock.Quality * 100).toFixed(1)}%` : "—"}
          </span>
        </Tile>
        <Tile label="PCF">
          <span className="text-lg font-bold text-gray-800 font-mono">
            {stock.PCF !== null ? stock.PCF.toFixed(1) : "—"}
          </span>
        </Tile>
        <Tile label="Sentiment">
          <SentimentBadge
            stock={stock}
            override={ctx.sentimentOverrides?.[stock.Code]}
            onOverride={ctx.onSentimentOverride}
          />
        </Tile>
      </div>

      <ScoreBreakdown stock={stock} borrowingRate={ctx.borrowingRate} phase2Loaded={ctx.phase2Loaded} />

      <p className="text-xs text-gray-400">
        Scored from your Stock Doctor list
        {ctx.listLoadedAt ? `, loaded ${formatLoadedAt(ctx.listLoadedAt)}` : ""} — the same score the table shows.
      </p>
    </>
  );
}

function FundView({ code }: { code: string }) {
  return (
    <div className="rounded-lg px-3 py-3 text-sm bg-gray-50 text-gray-700 border border-gray-200 space-y-1">
      <p>
        <strong>{code}</strong> is a fund or listed investment company, not a business, so it is set
        aside from the QAV checklist and not scored here.
      </p>
      <p>
        It is ranked on the{" "}
        <Link href="/etf" className="text-indigo-600 underline hover:text-indigo-800">ETFs &amp; LICs page</Link>.
      </p>
    </div>
  );
}

type Read3ptl =
  | { state: "loading" }
  | { state: "none"; why: string; retry: boolean }
  | {
      state: "ok"; sentiment: TrendlineSentiment; knife: boolean; price: number | null;
      perf: { r1y: number | null; r3y: number | null; r5y: number | null } | null; stored: boolean;
    };

/** One chart read, for showing (`read`) and for scoring (`entry`). */
interface Chart {
  read: Read3ptl;
  /**
   * The 3PTL entry to score a whole-market row with, built exactly as the
   * page's 3PTL run builds one (runTrendlines in app/page.tsx): the engine's
   * sentiment and note, the month of the latest BUY event, the knife and the
   * returns. null = the stored run already covers the code, so the page's own
   * copy is used. "pending" = still reading. "failed" = the read itself did not
   * come back (network, or the route erred): NOT scored, because the 3PTL run
   * never turns a failed request into "no chart" either — a failed batch fails
   * the run and nothing is stored.
   *
   * One difference from the run, on purpose: the engine's "insufficient data"
   * Josephine (fewer than twelve bars inside its five-year window) is scored
   * as NO chart, per Doug's 2026-11-14 rule that under a year of history is
   * left unscored. The run still stores it as a Josephine, which the table
   * shows as Watch — the gap noted on readSentiment above.
   */
  entry: TrendlineEntry | null | "pending" | "failed";
  retry: () => void;
}

/**
 * The 3PTL for a code: the stored run's reading when it already covers this
 * code (a holding outside the list does), otherwise a live read of the chart.
 * Kept in the popup only — a lookup never writes into the stored run.
 */
function useChart(code: string, storedEntry: TrendlineEntry | undefined, listed: boolean): Chart {
  const [read, setRead] = useState<Read3ptl>({ state: "loading" });
  const [entry, setEntry] = useState<TrendlineEntry | null | "pending" | "failed">("pending");
  /** Bumped by "Try again": always a live read, never the stored one. */
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (storedEntry && attempt === 0) {
      const s = storedEntry.unreadable ? null : readSentiment(storedEntry.sentiment, storedEntry.note);
      setRead(s === null
        ? { state: "none", why: "Under a year of price history, so no 3PTL yet.", retry: false }
        : { state: "ok", sentiment: s, knife: !!storedEntry.knife, price: null, perf: storedEntry.perf ?? null, stored: true });
      setEntry(s === null && !storedEntry.unreadable
        ? { sentiment: null, unreadable: true, note: storedEntry.note }
        : null);
      return;
    }
    type Resp = {
      sentiment?: string; note?: string; error?: string; months?: number; price?: number; knife?: boolean;
      perf?: { r1y: number | null; r3y: number | null; r5y: number | null };
      events?: { kind?: string; date?: string }[];
    };
    const ctl = new AbortController();
    const once = (): Promise<Resp> =>
      fetch(`/api/trendline-v3?code=${encodeURIComponent(code)}`, { signal: ctl.signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`error ${r.status}`))));
    setRead({ state: "loading" });
    setEntry("pending");
    (async () => {
      try {
        let j = await once();
        // A Yahoo hiccup and a code with no prices both come back with no
        // bars. One more try before saying anything — the full 3PTL run
        // gives every unread code the same second chance.
        if (j.error && !j.months) j = await once();
        if (ctl.signal.aborted) return;
        if (j.error && !j.months) {
          setRead({
            state: "none", retry: true,
            why: listed
              ? `Yahoo didn't return prices for ${code}.AX just now.`
              : `No prices came back from Yahoo for ${code}.AX — the code may be wrong, or Yahoo may be busy.`,
          });
          setEntry({ sentiment: null, unreadable: true, note: "No 3PTL — no price history could be read" });
          return;
        }
        const s = j.error ? null : readSentiment(j.sentiment, j.note);
        if (s === null) {
          const m = typeof j.months === "number" && j.months > 0 && j.error ? j.months : null;
          setRead({
            state: "none", retry: false,
            why: m !== null
              ? `Only ${m} month${m === 1 ? "" : "s"} of price history, so no 3PTL yet.`
              : "Under a year of price history, so no 3PTL yet.",
          });
          setEntry({
            sentiment: null, unreadable: true,
            note: m !== null ? `No 3PTL yet — only ${m} month${m === 1 ? "" : "s"} of price history` : "No 3PTL yet — under a year of price history",
          });
          return;
        }
        let lastBuyBreach: string | null = null;
        for (const e of j.events ?? []) {
          if (e.kind === "BUY" && typeof e.date === "string" && (!lastBuyBreach || e.date > lastBuyBreach)) lastBuyBreach = e.date;
        }
        setRead({
          state: "ok", sentiment: s, knife: j.knife === true,
          price: typeof j.price === "number" ? j.price : null, perf: j.perf ?? null, stored: false,
        });
        setEntry({
          sentiment: toStoredSentiment(j.sentiment),
          note: j.note,
          lastBuyBreach,
          ...(j.knife === true ? { knife: true } : {}),
          ...(j.perf ? { perf: j.perf } : {}),
        });
      } catch (e: unknown) {
        if (ctl.signal.aborted || (e as { name?: string })?.name === "AbortError") return;
        setRead({ state: "none", why: "The chart could not be read just now.", retry: true });
        setEntry("failed");
      }
    })();
    return () => ctl.abort();
    // `listed` only words the failure message; it must not trigger a re-read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, storedEntry, attempt]);

  return { read, entry, retry: () => setAttempt((n) => n + 1) };
}

/** The 3PTL reading as a line of text, with "Try again" when a retry might help. */
function ChartLine({ read, onRetry }: { read: Read3ptl; onRetry: () => void }) {
  if (read.state === "loading") return <span className="text-gray-400">Reading the chart…</span>;
  if (read.state === "none") {
    return (
      <span className="text-gray-500">
        {read.why}
        {read.retry && (
          <button onClick={onRetry} className="ml-1.5 text-indigo-600 underline hover:text-indigo-800">
            Try again
          </button>
        )}
      </span>
    );
  }
  return (
    <>
      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${CHIP[read.sentiment]}`}>
        {read.sentiment}{read.knife ? " 🔪" : ""}
      </span>
      {read.price !== null && <span className="text-gray-600"> · ${read.price.toFixed(read.price < 1 ? 3 : 2)}</span>}
      {read.perf && (read.perf.r1y !== null || read.perf.r3y !== null) && (
        <span className="block text-xs text-gray-500 mt-1">
          Total return {read.perf.r1y !== null && `1Y ${pct(read.perf.r1y)}`}
          {read.perf.r3y !== null && ` · 3Y ${pct(read.perf.r3y)}`}
          {read.perf.r5y !== null && ` · 5Y ${pct(read.perf.r5y)}`}
        </span>
      )}
      {read.stored && <span className="block text-xs text-gray-400 mt-1">from the last 3PTL run</span>}
    </>
  );
}

/**
 * A company his checklist filter leaves out, scored from Stock Doctor's
 * whole-market export by the table's own chain. Lookup only.
 */
function MarketScoredView({ row, ...ctx }: CodeLookupProps & { row: StockRow }) {
  const code = String(row.Code).trim().toUpperCase();
  const chart = useChart(code, ctx.trendlines?.data[code], true);

  // PE / equity history: the workbook's row, unless a read made here is newer.
  const p2Row = ctx.phase2?.[code] ?? null;
  const read = ctx.lookupHistory?.data[code] ?? null;
  const readEntry = useMemo(() => (read ? toPhase2Entry(read) : null), [read]);
  const useRead = !!readEntry && (!p2Row || (readEntry.lastPeriod ?? "") > String(p2Row.lastPeriod ?? ""));

  // Scored only once the chart is in: without it the sentiment would fall
  // back to the export's SDMAX reading, which the table never uses for it.
  const stock = chart.entry === "pending" || chart.entry === "failed" || !ctx.scoreLookupRow
    ? null
    : ctx.scoreLookupRow(row, useRead ? readEntry : null, chart.entry);

  const loaded = ctx.market?.loadedAt ? formatLoadedAt(ctx.market.loadedAt) : null;
  const qav = stock?.QAV ?? null;
  const rank = qav !== null && qav >= 10 ? ctx.buyList.filter((s) => (s.QAV ?? 0) > qav).length + 1 : null;

  return (
    <>
      <div className="rounded-lg px-3 py-2 text-sm bg-indigo-50 text-indigo-900 border border-indigo-200 space-y-1">
        <p>
          <strong>Not in your Stock Doctor list</strong> — your checklist filter leaves it out. Scored here
          from Stock Doctor&apos;s whole-market export by the table&apos;s own rules; nothing is added to the
          table or the buy list.
        </p>
        {stock && (
          <p>
            {qav === null
              ? <>There is no QAV, because {stock.PCF === null || stock.PCF === 0 ? "price to cash flow can't be worked out (no operating cash flow figure)" : "no checklist item could be scored"}.</>
              : rank !== null
              ? <>A QAV of {qav.toFixed(2)} would rank <strong>#{rank}</strong> of {ctx.buyList.length + 1} on the buy list.</>
              : <>A QAV of {qav.toFixed(2)} is under 10.</>}
          </p>
        )}
      </div>

      {!stock ? (
        chart.entry === "failed" ? (
          <p className="text-sm text-gray-600">
            Not scored: the 3PTL chart could not be read just now, and a score without it would leave the
            sentiment out.
            <button onClick={chart.retry} className="ml-1.5 text-indigo-600 underline hover:text-indigo-800">
              Try again
            </button>
          </p>
        ) : (
          <p className="text-sm text-gray-500">Reading the 3PTL chart before scoring…</p>
        )
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Tile label="QAV">
              <span className={`inline-flex items-center justify-center min-w-[64px] rounded-full px-3 py-1 text-lg font-bold ${qavColor(qav)}`}>
                {qav !== null ? qav.toFixed(1) : "—"}
              </span>
            </Tile>
            <Tile label="Quality">
              <span className="text-lg font-bold text-gray-800">
                {stock.Quality !== null ? `${(stock.Quality * 100).toFixed(1)}%` : "—"}
              </span>
            </Tile>
            <Tile label="PCF">
              <span className="text-lg font-bold text-gray-800 font-mono">
                {stock.PCF !== null ? stock.PCF.toFixed(1) : "—"}
              </span>
            </Tile>
            <Tile label="Sentiment">
              <SentimentBadge
                stock={stock}
                override={ctx.sentimentOverrides?.[stock.Code]}
                onOverride={ctx.onSentimentOverride}
              />
            </Tile>
          </div>

          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
            <Fact label="3PTL">
              <ChartLine read={chart.read} onRetry={chart.retry} />
            </Fact>
            <Fact label="PE and equity history">
              <HistoryPanel code={code} stock={stock} row={row} p2Row={p2Row} read={read} useRead={useRead} {...ctx} />
            </Fact>
          </dl>

          <ScoreBreakdown stock={stock} borrowingRate={ctx.borrowingRate} phase2Loaded={ctx.phase2Loaded || !!readEntry} />
        </>
      )}

      <p className="text-xs text-gray-400">
        From Stock Doctor&apos;s whole-market export{loaded ? `, loaded ${loaded}` : ""}.
      </p>
    </>
  );
}

type HistoryAsk =
  | { state: "idle" }
  | { state: "asking"; since: number }
  | { state: "bridge"; since: number }
  | { state: "window"; since: number }
  | { state: "blocked" };

/**
 * Where PE Hi/Lo and Equity Increasing came from, and the "Read history"
 * button. The read lands in the page's store (qav_lookup_history_v1), which
 * re-renders this with it; nothing here writes the workbook.
 */
function HistoryPanel({
  code, stock, row, p2Row, read, useRead, ...ctx
}: CodeLookupProps & {
  code: string; stock: ScoredStock; row: StockRow;
  p2Row: Phase2Row | null; read: HistoryRead | null; useRead: boolean;
}) {
  const [ask, setAsk] = useState<HistoryAsk>({ state: "idle" });
  const [now, setNow] = useState(() => Date.now());
  const failed = ctx.historyErrors?.[code] ?? null;
  const rec = stock as Record<string, unknown>;
  const stale = rec._phase2Stale === 1;
  const missing = !p2Row && !read;

  // A read or a failure that arrives after the ask ends it.
  const since = ask.state === "asking" || ask.state === "bridge" || ask.state === "window" ? ask.since : null;
  const answered = since !== null && (
    (read !== null && Date.parse(read.readAt) >= since) ||
    (failed !== null && Date.parse(failed.at) >= since)
  );
  useEffect(() => { if (answered) setAsk({ state: "idle" }); }, [answered]);

  // The live bridge answers in 15–30 seconds; after 45 say so.
  useEffect(() => {
    if (ask.state !== "bridge") return;
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [ask.state]);
  const bridgeSlow = ask.state === "bridge" && now - ask.since > 45_000;

  async function start(viaWindow?: boolean) {
    if (!ctx.onRequestHistory) return;
    const t = Date.now();
    setAsk({ state: "asking", since: t });
    const how = await ctx.onRequestHistory(code, { viaWindow });
    setNow(Date.now());
    setAsk(how === "blocked" ? { state: "blocked" } : { state: how, since: t });
  }

  const pe = typeof row.PE === "number" ? row.PE : null;
  const peMismatch = useRead && read && read.peCurrent !== null && pe !== null &&
    Math.abs(read.peCurrent - pe) > Math.max(0.01, Math.abs(pe) * 0.01);
  const label = (iso: string | null | undefined) => (iso ? String(iso).slice(0, 7) : "?");

  return (
    <div className="space-y-1.5">
      <p>
        {useRead && read ? (
          <>Read from Stock Doctor {formatLoadedAt(read.readAt)} — to {label(toPhase2Entry(read).lastPeriod)}.</>
        ) : p2Row ? (
          <>From your Phase 2 workbook — to {label(p2Row.lastPeriod)}.</>
        ) : (
          <span className="text-gray-500">Not in your Phase 2 workbook, so PE Hi/Lo and Equity Increasing are left unscored.</span>
        )}
      </p>
      {stale && (
        <p className="text-xs text-amber-700">
          Stock Doctor has results to {label(rec._phase2Now as string)}; this history stops at {label(rec._phase2Has as string)}.
        </p>
      )}
      {peMismatch && (
        <p className="text-xs text-amber-700">
          The page read showed a current PE of {read!.peCurrent} against the export&apos;s {pe} — the export may be older than the read.
        </p>
      )}
      {failed && ask.state === "idle" && (
        <p className="text-xs text-red-600">
          Last read failed: {failed.error}
          {ctx.onRequestHistory && (
            <>
              {" "}
              <button onClick={() => void start(true)} className="text-indigo-600 underline hover:text-indigo-800">
                Open the page in Stock Doctor instead
              </button>
            </>
          )}
        </p>
      )}

      {ctx.onRequestHistory && (
        ask.state === "asking" ? (
          <p className="text-xs text-gray-500">Asking Stock Doctor…</p>
        ) : ask.state === "bridge" ? (
          <p className="text-xs text-gray-500">
            {bridgeSlow ? (
              <>
                No answer from your Stock Doctor tab yet.{" "}
                <button onClick={() => start(true)} className="text-indigo-600 underline hover:text-indigo-800">Open the page instead</button>
              </>
            ) : <>Reading {code} in your Stock Doctor tab — 15 to 30 seconds…</>}
          </p>
        ) : ask.state === "window" ? (
          <p className="text-xs text-gray-600">
            Stock Doctor&apos;s financials page for {code} is open in a new tab. Click your{" "}
            <strong>QAV ← Stock Doctor</strong> bookmark there and the history comes back here.{" "}
            <button onClick={() => void start(true)} className="text-indigo-600 underline hover:text-indigo-800">Open it again</button>
            {" · "}
            <button onClick={() => setAsk({ state: "idle" })} className="text-indigo-600 underline hover:text-indigo-800">Cancel</button>
          </p>
        ) : ask.state === "blocked" ? (
          <p className="text-xs text-red-600">
            The browser blocked the new tab. Allow pop-ups for this site, then{" "}
            <button onClick={() => void start(true)} className="text-indigo-600 underline hover:text-indigo-800">try again</button>.
          </p>
        ) : (
          <button
            onClick={() => void start()}
            className={missing || stale
              ? "text-xs font-medium rounded-md bg-indigo-600 text-white px-2.5 py-1 hover:bg-indigo-700"
              : "text-xs text-indigo-600 underline hover:text-indigo-800"}
            title="Reads this company's PE and Equity rows from Stock Doctor's financials page, the way the Phase 2 scrape does. Kept for this lookup only — the workbook is not changed."
          >
            {missing || stale ? "Read history from Stock Doctor" : "Read again"}
          </button>
        )
      )}
    </div>
  );
}

/** Not in the list or the whole market: no QAV, and what can be shown without Stock Doctor. */
function UnscoredView({
  code, listed, ...ctx
}: CodeLookupProps & { code: string; listed: MarketCompany | null }) {
  const p2 = ctx.phase2?.[code] ?? null;
  const chart = useChart(code, ctx.trendlines?.data[code], !!listed);
  const notListed = !listed && !!ctx.companies && Object.keys(ctx.companies).length > 0;
  const marketAt = ctx.market?.loadedAt ? formatLoadedAt(ctx.market.loadedAt) : null;

  return (
    <>
      <div className="rounded-lg px-3 py-3 text-sm bg-amber-50 text-amber-900 border border-amber-200 space-y-1.5">
        {ctx.stocks && marketAt ? (
          <>
            <p className="font-semibold">
              {code} isn&apos;t in your Stock Doctor list or in Stock Doctor&apos;s whole-market export, so
              there&apos;s no QAV score.
            </p>
            <p>
              The whole market was loaded {marketAt}. A company that listed since then, or one Stock Doctor
              does not cover, can&apos;t be scored: eight checklist items need figures only Stock Doctor
              supplies.
            </p>
          </>
        ) : ctx.stocks ? (
          <>
            <p className="font-semibold">{code} isn&apos;t in your Stock Doctor list, so there&apos;s no QAV score.</p>
            <p>
              Eight checklist items need figures only Stock Doctor supplies: forecast EPS (growth/PE,
              IV2 and half IV2), Star Stock, Financial Health rating and trend, the consensus target
              and directors&apos; holdings. To score any listed company here, load Stock Doctor&apos;s
              whole market: drag the new <strong>QAV ← Stock Doctor</strong> bookmark from this page and
              click it on Stock Doctor&apos;s Stock Filter page.
            </p>
          </>
        ) : (
          // No list at all: the fix is to load one, not to wait for anything.
          <p className="font-semibold">
            No Stock Doctor list is loaded. Load your CSV, or sign in to sync it, to see QAV scores.
          </p>
        )}
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
        <Fact label="ASX listing">
          {listed ? (
            <>
              {listed.n}
              {typeof listed.m === "number" && <span className="text-gray-500"> · market cap {formatCap(listed.m)}</span>}
            </>
          ) : notListed ? (
            <span className="text-gray-500">
              Not on your Market Index list{ctx.companiesAsOf ? ` of ${ctx.companiesAsOf}` : ""}.
            </span>
          ) : (
            <span className="text-gray-400">No Market Index list uploaded.</span>
          )}
        </Fact>
        <Fact label="Phase 2 workbook">
          {p2 ? (
            <>
              PE Hi/Lo <Score v={p2.S_pe_hi_lo} /> · Equity <Score v={p2.S_equity_inc} />
              {p2.lastPeriod && <span className="text-gray-500"> · to {String(p2.lastPeriod).slice(0, 7)}</span>}
            </>
          ) : (
            <span className="text-gray-400">{ctx.phase2Loaded ? "Not in the workbook." : "Workbook not loaded."}</span>
          )}
        </Fact>
        <Fact label="3PTL">
          <ChartLine read={chart.read} onRetry={chart.retry} />
        </Fact>
      </dl>
    </>
  );
}

function Suggestions({
  query, items, onPick, also, tooShort,
}: {
  query: string;
  items: { code: string; name: string; scored: boolean }[];
  onPick: (code: string) => void;
  /** Shown under a code's own reading rather than instead of it. */
  also?: boolean;
  /** One character: too little to search names with. */
  tooShort?: boolean;
}) {
  if (tooShort) {
    return <p className="text-sm text-gray-600">Type a code, or at least two letters of a name.</p>;
  }
  if (!items.length) {
    return (
      <p className="text-sm text-gray-600">
        No ASX code or company name matches <strong>{query}</strong>.
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <p className="text-sm text-gray-600">
        {also ? <>Or did you mean:</> : <>No code <strong>{query}</strong>. Did you mean:</>}
      </p>
      <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
        {items.map((it) => (
          <li key={it.code}>
            <button
              onClick={() => onPick(it.code)}
              className="w-full text-left px-3 py-2 text-sm hover:bg-indigo-50 flex items-baseline gap-2"
            >
              <strong className="text-indigo-700 w-14 shrink-0">{it.code}</strong>
              <span className="text-gray-700 truncate">{it.name}</span>
              {it.scored && <span className="ml-auto text-[10px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-1.5 shrink-0">scored</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ExternalLinks({ code }: { code: string }) {
  const link = "text-indigo-600 hover:text-indigo-800 hover:underline";
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs pt-1 border-t border-gray-100">
      <a className={link} href={`https://www.stockdoctor.com.au/Company/${code}?page=financials`} target="_blank" rel="noopener noreferrer">Stock Doctor ↗</a>
      <a className={link} href={`https://www.tradingview.com/chart/?symbol=ASX:${code}&interval=1M`} target="_blank" rel="noopener noreferrer">TradingView ↗</a>
      <a className={link} href={`https://finance.yahoo.com/quote/${code}.AX/`} target="_blank" rel="noopener noreferrer">Yahoo Finance ↗</a>
      <a className={link} href={`https://www.asx.com.au/markets/trade-our-cash-market/announcements.${code.toLowerCase()}`} target="_blank" rel="noopener noreferrer">ASX announcements ↗</a>
    </div>
  );
}

function Tile({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-gray-200 px-3 py-2 flex flex-col items-start gap-1">
      <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{label}</span>
      {children}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-gray-200 px-3 py-2">
      <dt className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{label}</dt>
      <dd className="mt-1 text-gray-800">{children}</dd>
    </div>
  );
}

function Score({ v }: { v: number | null }) {
  if (v === null) return <span className="text-gray-400">—</span>;
  return <strong className={v > 0 ? "text-emerald-700" : v < 0 ? "text-red-600" : "text-amber-700"}>{v > 0 ? `+${v}` : v}</strong>;
}

function pct(v: number): string {
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
}

function formatCap(m: number): string {
  if (m >= 1e9) return `$${(m / 1e9).toFixed(1)}B`;
  if (m >= 1e6) return `$${(m / 1e6).toFixed(0)}M`;
  return `$${Math.round(m / 1e3)}k`;
}
