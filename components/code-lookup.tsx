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
 *   2. A fund or LIC. These are set aside when the CSV is loaded and never
 *      scored on the checklist; they are ranked on /etf.
 *   3. Anything else gets NO QAV score. Eight checklist items need figures only
 *      Stock Doctor supplies: forecast EPS feeds three (growth/PE, IV2, and IV2
 *      at half the price — IV1 is on REPORTED EPS), and Star Stock, Financial
 *      Health rating, its trend, the consensus target and directors' holdings
 *      one each. A score
 *      without them would be a different number from the one the table shows,
 *      so the popup gives what can be had without Stock Doctor — the Market
 *      Index listing, any Phase 2 workbook row, and a live 3PTL read — and
 *      says the score waits on Stock Doctor.
 *
 * Agreed with Doug the same day, for when Stock Doctor is back up: a whole-
 * market export, scored as a lookup-only source between 1 and 2 (it must not
 * change the scorecard or its list), and a "Read history" button that fills
 * PE Hi/Lo and equity for a company the Phase 2 workbook does not hold.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Search, X } from "lucide-react";
import { ScoredStock, StockRow } from "@/lib/types";
import { qavColor, isFundCode } from "@/lib/qav-scoring";
import { ScoreBreakdown, SentimentBadge, CodeMarkers } from "@/components/stock-table";
import { StoredSentiments, SentimentOverride } from "@/lib/sentiment-storage";
import { RedFlagEntry } from "@/lib/redflags";
import { ReportingStatus } from "@/lib/reporting";
import { MarketCompany } from "@/lib/market-index";
import {
  StoredTrendlines, TrendlineSentiment, toStoredSentiment,
} from "@/lib/trendline-storage";
import { formatLoadedAt } from "@/lib/csv-storage";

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
}

/** "bhp", "ASX:BHP" and "BHP.AX" all mean BHP. */
function normalise(q: string): string {
  return q.trim().toUpperCase().replace(/^ASX:\s*/, "").replace(/\.AX$/, "").trim();
}

/** ASX codes are three to six letters and digits (PMGOLD and SGLLV are six and five). */
const CODE_SHAPE = /^[A-Z0-9]{3,6}$/;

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
    return out.sort((a, b) => a.code.localeCompare(b.code));
  }, [props.stocks, props.funds]);
  const known = useMemo(() => new Set(options.map((o) => o.code)), [options]);

  function open(q: string) {
    const n = q.trim();
    if (n) setQuery(n);
  }

  return (
    <>
      <form
        role="search"
        onSubmit={(e) => { e.preventDefault(); open(text); }}
        className="flex items-center rounded-lg border border-gray-300 bg-white focus-within:ring-2 focus-within:ring-indigo-400"
        title="Type any ASX code and press Enter for its QAV score"
      >
        <input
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
          className="w-full sm:w-36 min-w-0 bg-transparent px-3 py-1.5 text-sm uppercase placeholder:normal-case placeholder-gray-400 focus:outline-none"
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
      {query !== null && (
        <LookupDialog
          {...props}
          query={query}
          onPick={(code) => { setText(code); setQuery(code); }}
          onClose={() => setQuery(null)}
        />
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
  const fund = stock ? null : ctx.funds.find((r) => String(r.Code).trim().toUpperCase() === code) ?? null;
  const listed = ctx.companies?.[code] ?? null;
  const title = stock?.Name || (fund ? String(fund.Name ?? "") : "") || listed?.n || "";

  // Nothing by that code: offer what it might have meant — a code starting
  // with it, or a company whose name contains it.
  const suggestions = useMemo(() => {
    if (stock || fund || listed) return [];
    const q = query.trim().toUpperCase();
    if (q.length < 2) return [];
    const out: { code: string; name: string; scored: boolean }[] = [];
    const seen = new Set<string>();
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
    for (const [c, m] of Object.entries(ctx.companies ?? {})) consider(c, m.n, false);
    return out.sort((a, b) => Number(b.scored) - Number(a.scored) || a.code.localeCompare(b.code)).slice(0, 12);
  }, [stock, fund, listed, query, code, ctx.stocks, ctx.funds, ctx.companies]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-gray-900/40 p-3 sm:p-6"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="qav-lookup-title"
        className="bg-white rounded-xl shadow-xl w-full max-w-4xl max-h-[92vh] overflow-y-auto"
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
            {(stock?.["Industry Group"] || listed?.s) && (
              <p className="text-xs text-gray-500 mt-0.5">{stock?.["Industry Group"] || listed?.s}</p>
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
          ) : fund ? (
            <FundView code={code} />
          ) : CODE_SHAPE.test(code) ? (
            // Shaped like a code: read it as one, and offer the near matches
            // under it — "GOLD" is a code and also part of many names.
            <>
              <UnscoredView code={code} listed={listed} {...ctx} />
              {suggestions.length > 0 && (
                <Suggestions query={query.trim()} items={suggestions} onPick={onPick} also />
              )}
            </>
          ) : (
            <Suggestions query={query.trim()} items={suggestions} onPick={onPick} />
          )}

          {(stock || fund || CODE_SHAPE.test(code)) && <ExternalLinks code={code} />}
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
          : <>Not on the buy list: a QAV of {qav.toFixed(1)} is under 10.</>}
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
  | { state: "none"; why: string }
  | {
      state: "ok"; sentiment: TrendlineSentiment; knife: boolean; price: number | null;
      perf: { r1y: number | null; r3y: number | null; r5y: number | null } | null; stored: boolean;
    };

/** Not in the list: no QAV, and what can be shown without Stock Doctor. */
function UnscoredView({
  code, listed, ...ctx
}: CodeLookupProps & { code: string; listed: MarketCompany | null }) {
  const p2 = ctx.phase2?.[code] ?? null;
  const fundCode = isFundCode(code);
  const storedEntry = ctx.trendlines?.data[code];
  const [read, setRead] = useState<Read3ptl>({ state: "loading" });

  // The 3PTL: the stored run's reading when it already covers this code (a
  // holding outside the list does), otherwise one live read of the chart. It
  // is kept here only — a lookup never writes into the stored run.
  useEffect(() => {
    if (storedEntry) {
      setRead(storedEntry.unreadable || storedEntry.sentiment === null
        ? { state: "none", why: storedEntry.note || "Under a year of price history, so no 3PTL yet." }
        : { state: "ok", sentiment: storedEntry.sentiment, knife: !!storedEntry.knife, price: null, perf: storedEntry.perf ?? null, stored: true });
      return;
    }
    const ctl = new AbortController();
    setRead({ state: "loading" });
    fetch(`/api/trendline-v3?code=${encodeURIComponent(code)}`, { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`error ${r.status}`))))
      .then((j: {
        sentiment?: string; error?: string; months?: number; price?: number; knife?: boolean;
        perf?: { r1y: number | null; r3y: number | null; r5y: number | null };
      }) => {
        if (j.error || !j.sentiment) {
          setRead({
            state: "none",
            why: !j.months
              ? `Yahoo has no prices for ${code}.AX — check the code.`
              : `Only ${j.months} month${j.months === 1 ? "" : "s"} of price history, so no 3PTL yet.`,
          });
          return;
        }
        setRead({
          state: "ok", sentiment: toStoredSentiment(j.sentiment), knife: j.knife === true,
          price: typeof j.price === "number" ? j.price : null, perf: j.perf ?? null, stored: false,
        });
      })
      .catch((e: unknown) => {
        if ((e as { name?: string })?.name === "AbortError") return;
        setRead({ state: "none", why: "The chart could not be read just now." });
      });
    return () => ctl.abort();
  }, [code, storedEntry]);

  const notListed = !listed && !!ctx.companies && Object.keys(ctx.companies).length > 0;

  return (
    <>
      {fundCode ? (
        // A fund never gets a QAV, export or no export — say only that.
        <div className="rounded-lg px-3 py-3 text-sm bg-gray-50 text-gray-700 border border-gray-200 space-y-1">
          <p>
            <strong>{code}</strong> is on the fund and LIC list, so it isn&apos;t scored on the QAV
            checklist. It is ranked on the{" "}
            <Link href="/etf" className="text-indigo-600 underline hover:text-indigo-800">ETFs &amp; LICs page</Link>.
          </p>
        </div>
      ) : (
        <div className="rounded-lg px-3 py-3 text-sm bg-amber-50 text-amber-900 border border-amber-200 space-y-1.5">
          <p className="font-semibold">
            {ctx.stocks ? `${code} isn't in your Stock Doctor list, so there's no QAV score yet.` : "No Stock Doctor list is loaded, so there's no QAV score yet."}
          </p>
          <p>
            Eight checklist items need figures only Stock Doctor supplies: forecast EPS (growth/PE, IV2
            and half IV2), Star Stock, Financial Health rating and trend, the consensus target and
            directors&apos; holdings. Once Stock Doctor is back up, a whole-market export will let this
            popup score any listed company.
          </p>
        </div>
      )}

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
          {read.state === "loading" ? (
            <span className="text-gray-400">Reading the chart…</span>
          ) : read.state === "none" ? (
            <span className="text-gray-500">{read.why}</span>
          ) : (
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
          )}
        </Fact>
      </dl>
    </>
  );
}

function Suggestions({
  query, items, onPick, also,
}: {
  query: string;
  items: { code: string; name: string; scored: boolean }[];
  onPick: (code: string) => void;
  /** Shown under a code's own reading rather than instead of it. */
  also?: boolean;
}) {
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
