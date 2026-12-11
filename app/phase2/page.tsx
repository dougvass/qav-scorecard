"use client";

import { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { BarChart2, FileSpreadsheet, Trash2, ArrowLeft, CheckCircle, Globe } from "lucide-react";
import { PHASE2_STORAGE_KEY, Phase2Entry, StoredPhase2 } from "@/lib/phase2-storage";
import { MARKET_STORAGE_KEY, MarketData, StoredMarket, isOrdinaryCode, isOlderList, listingCodes } from "@/lib/market-index";
import { loadMarket, saveMarket } from "@/lib/market-storage";
import { setSynced, removeSynced, authStatus, pushKey } from "@/lib/server-store";
import { loadLocalHistory, fetchServerHistory, mergeSeries, type HistorySeries } from "@/lib/history-storage";
import { QavSparkline } from "@/components/qav-sparkline";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 2)   return "just now";
  if (mins < 60)  return `${mins} minutes ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24)   return `${hrs} hour${hrs === 1 ? "" : "s"} ago`;
  const days = Math.floor(hrs / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function longDate(iso: string | null | undefined): string {
  if (!iso) return "an unknown date";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
}

function capLabel(dollars: number | undefined): string {
  if (!dollars) return "—";
  if (dollars >= 1e9) return `$${(dollars / 1e9).toFixed(1)}b`;
  if (dollars >= 1e6) return `$${Math.round(dollars / 1e6)}m`;
  return `$${Math.round(dollars / 1e3)}k`;
}

/** The codes in a stored list, whatever shape the store has. */
function storedCodes(key: string): Set<string> {
  const out = new Set<string>();
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return out;
    const v = JSON.parse(raw) as { codes?: unknown; text?: unknown };
    if (Array.isArray(v.codes)) for (const c of v.codes) out.add(String(c).toUpperCase());
    // The Stock Doctor CSV: the code is the first field of each row.
    if (typeof v.text === "string") {
      for (const line of v.text.split(/\r?\n/)) {
        const code = line.replace(/"/g, "").split(",")[0].trim().toUpperCase();
        if (/^[A-Z0-9]{2,6}$/.test(code) && code !== "CODE") out.add(code);
      }
    }
  } catch { /* an unreadable store just means nothing is tagged */ }
  return out;
}

function peLabel(v: number | null): { text: string; cls: string } {
  if (v === null)  return { text: "—",       cls: "text-gray-300" };
  if (v > 0)       return { text: `+${v} ✓`, cls: "text-emerald-600 font-semibold" };
  if (v === 0)     return { text: "0",        cls: "text-amber-600" };
  return              { text: `${v} ✗`,       cls: "text-red-500 font-semibold" };
}

function eqLabel(v: number | null): { text: string; cls: string } {
  if (v === null) return { text: "—",    cls: "text-gray-300" };
  if (v > 0)      return { text: "+1 ✓", cls: "text-emerald-600 font-semibold" };
  return               { text: "0",      cls: "text-amber-600" };
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function Phase2Page() {
  const [stored, setStored]       = useState<StoredPhase2 | null>(null);
  const [uploading, setUploading] = useState(false);
  const [justSaved, setJustSaved] = useState<string | null>(null);
  // The company and ETF lists from the last Market Index workbook uploaded,
  // and two lists to tag its changes against.
  const [market, setMarket] = useState<StoredMarket | null>(null);
  const [inStockDoctor, setInStockDoctor] = useState<Set<string>>(new Set());
  const [held, setHeld] = useState<Set<string>>(new Set());
  const [error, setError]         = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // QAV over time, per code — the scorecard's own record, read from this
  // browser's copy of it. Doug, 2026-11-15: the trend "I don't feel is
  // providing much value" on the stock list — "even better track it on the
  // phase 2 records sheet". It is drawn here beside each Phase 2 record.
  const [history, setHistory] = useState<HistorySeries>({});

  // Load from localStorage on mount
  useEffect(() => {
    try {
      const raw = localStorage.getItem(PHASE2_STORAGE_KEY);
      if (raw) setStored(JSON.parse(raw) as StoredPhase2);
    } catch { /* ignore corrupt storage */ }
    const local = loadLocalHistory()?.data ?? {};
    setHistory(local);
    // The browser keeps only the last month (lib/history-storage LOCAL_DAYS);
    // the trend beside each record is drawn from the server's full history.
    void fetchServerHistory().then((server) => {
      if (server?.configured) setHistory(mergeSeries(local, server.data));
    });
    setMarket(loadMarket());
    setInStockDoctor(storedCodes("qav_csv_v1"));
    setHeld(storedCodes("qav_holdings_v1"));
    // This page is its own page load, so find out here whether this browser is
    // signed in — otherwise an upload made here would stay local.
    void authStatus();
  }, []);

  async function handleFile(file: File) {
    setUploading(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      // One button takes either workbook: the Phase 2 master, or a raw Market
      // Index download. The route says which it was by what it could read.
      const res = await fetch("/api/phase2-xlsx?market=1", { method: "POST", body: fd });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error ?? `Server error ${res.status}`);
      const { phase2, market: read } = json as {
        phase2: Record<string, Phase2Entry> | null;
        market: MarketData | null;
      };

      const FULL = "This browser could not store it — its storage is full or switched off. Nothing was changed.";
      const said: string[] = [];
      if (phase2) {
        const record: StoredPhase2 = { timestamp: new Date().toISOString(), source: file.name, data: phase2 };
        if (!setSynced(PHASE2_STORAGE_KEY, JSON.stringify(record))) throw new Error(FULL);
        setStored(record);
        const scored = Object.values(phase2).filter((v) => v.S_pe_hi_lo !== null || v.S_equity_inc !== null).length;
        said.push(`${scored} stocks with Phase 2 scores stored`);
      }
      let marketSaved = false;
      if (read) {
        const onFile = loadMarket();
        if (isOlderList(read, onFile)) {
          // The master sits on the Market Index download it was built on, so
          // its list is usually older than the last download uploaded. Its
          // Phase 2 scores are taken; the newer list stays.
          said.push(`the Market Index list of ${longDate(onFile?.asOf)} was kept, as this workbook's list (${longDate(read.asOf)}) is older`);
        } else {
          const saved = saveMarket(read, file.name);
          if (!saved) throw new Error(FULL);
          setMarket(saved);
          marketSaved = true;
          said.push(`Market Index list of ${longDate(saved.asOf)} stored (${Object.keys(saved.companies).length.toLocaleString()} listed lines, ${saved.etfs.length} ETFs)`);
        }
      }
      // A raw download carries no Phase 2 columns. Say so, or it looks as if
      // the scores had been replaced by nothing.
      if (!phase2 && read) said.push("your Phase 2 scores are unchanged");
      // Send it up straight away rather than on the usual short delay: this
      // tab is often closed the moment the upload is done.
      await authStatus();
      if (phase2) void pushKey(PHASE2_STORAGE_KEY);
      if (marketSaved) void pushKey(MARKET_STORAGE_KEY);
      setJustSaved(said.join(" · "));
      setTimeout(() => setJustSaved(null), 8000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to parse spreadsheet.");
    } finally {
      setUploading(false);
    }
  }

  function clearData() {
    removeSynced(PHASE2_STORAGE_KEY);
    setStored(null);
  }

  // Entries with at least one non-null score, sorted A→Z
  const entries = stored
    ? Object.entries(stored.data)
        .filter(([, v]) => v.S_pe_hi_lo !== null || v.S_equity_inc !== null)
        .sort(([a], [b]) => a.localeCompare(b))
    : [];

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <header className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-screen-xl mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-4">
            <Link
              href="/"
              className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-indigo-600 transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              Back to scorecard
            </Link>
            <div className="w-px h-5 bg-gray-200" />
            <div className="flex items-center gap-2.5">
              <div className="bg-teal-600 rounded-lg p-1.5">
                <BarChart2 className="w-4 h-4 text-white" />
              </div>
              <span className="font-semibold text-gray-800">Phase 2 Data</span>
              <span className="text-xs text-gray-400">PE Hi/Lo · Equity Inc</span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {stored && (
              <button
                onClick={clearData}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-600 border border-red-200 rounded-lg hover:bg-red-50 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Clear stored data
              </button>
            )}
            <button
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              title="Upload the Phase 2 workbook, or a Market Index download (asx-workbook-….xlsx) to refresh the company and ETF lists"
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-60 transition-colors"
            >
              <FileSpreadsheet className={`w-4 h-4 ${uploading ? "animate-pulse" : ""}`} />
              {uploading ? "Reading…" : stored ? "Upload workbook" : "Upload QAV spreadsheet"}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xlsm"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleFile(f);
                e.target.value = "";
              }}
            />
          </div>
        </div>
      </header>

      <main className="max-w-screen-xl mx-auto px-6 py-8 space-y-6">
        {/* Error */}
        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 px-5 py-3 rounded-xl text-sm">
            {error}
          </div>
        )}

        {/* Success flash */}
        {justSaved && (
          <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 text-emerald-700 px-5 py-3 rounded-xl text-sm">
            <CheckCircle className="w-4 h-4" />
            Saved — {justSaved}. The scorecard picks this up automatically.
          </div>
        )}

        {market && <MarketCard market={market} phase2={stored} inStockDoctor={inStockDoctor} held={held} />}

        {/* Empty state */}
        {!stored && !uploading && (
          <div className="flex flex-col items-center gap-6 py-20 text-center">
            <div className="bg-teal-50 rounded-2xl p-6 border border-teal-100">
              <FileSpreadsheet className="w-12 h-12 text-teal-400 mx-auto" />
            </div>
            <div className="space-y-2">
              <h2 className="text-xl font-bold text-gray-900">No Phase 2 data stored yet</h2>
              <p className="text-gray-500 max-w-md">
                Upload your <strong>QAV analysis workbook</strong> (.xlsx). The app reads columns
                AQ (PE Hi/Lo) and AR (Equity Inc) from the <em>QAV_updated</em> sheet and stores
                them here. The main scorecard applies them automatically on every CSV upload.
                A Market Index download (<em>asx-workbook-….xlsx</em>) can be uploaded here too:
                it refreshes the company and ETF lists.
              </p>
            </div>
            <button
              onClick={() => fileRef.current?.click()}
              className="flex items-center gap-2 px-6 py-3 text-sm font-medium rounded-xl bg-teal-600 text-white hover:bg-teal-700 transition-colors"
            >
              <FileSpreadsheet className="w-4 h-4" />
              Upload QAV spreadsheet
            </button>
          </div>
        )}

        {/* Stored data info + table */}
        {stored && (
          <>
            {/* Meta bar */}
            <div className="flex flex-wrap items-center gap-4 bg-white border border-gray-200 rounded-xl px-5 py-3 text-sm">
              <span className="text-gray-500">
                <strong className="text-gray-800">{entries.length}</strong> stocks with Phase 2 data
              </span>
              <span className="text-gray-300">|</span>
              <span className="text-gray-500">
                From <strong className="text-gray-700">{stored.source}</strong>
              </span>
              <span className="text-gray-300">|</span>
              <span className="text-gray-500">
                Updated <strong className="text-gray-700">{timeAgo(stored.timestamp)}</strong>{" "}
                <span className="text-gray-400">
                  ({new Date(stored.timestamp).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" })})
                </span>
              </span>
              <span className="ml-auto text-xs text-teal-600 bg-teal-50 px-2.5 py-1 rounded-full border border-teal-100">
                ✓ Auto-applied on scorecard
              </span>
            </div>

            {/* Scoring key */}
            <div className="flex flex-wrap gap-3 text-xs text-gray-500">
              <span className="font-semibold text-gray-600">PE Hi/Lo:</span>
              <span className="text-emerald-600 font-semibold">+2 = lowest in 3 yrs</span>
              <span className="text-amber-600">0 = middle</span>
              <span className="text-red-500 font-semibold">−1 = highest in 3 yrs</span>
              <span className="ml-4 font-semibold text-gray-600">Equity Inc:</span>
              <span className="text-emerald-600 font-semibold">+1 = increasing YoY</span>
              <span className="text-amber-600">0 = not increasing</span>
            </div>

            {/* Table */}
            <div className="overflow-x-auto rounded-xl border border-gray-200 shadow-sm">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <th className="px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">#</th>
                    <th className="px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Code</th>
                    <th className="px-4 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wide">PE Hi/Lo</th>
                    <th className="px-4 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wide">Equity Inc</th>
                    <th className="px-4 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wide" title="QAV score over time, as recorded by the scorecard each day it is run — click for the full history">QAV trend</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {entries.map(([code, v], idx) => {
                    const pe = peLabel(v.S_pe_hi_lo);
                    const eq = eqLabel(v.S_equity_inc);
                    return (
                      <tr key={code} className="hover:bg-gray-50">
                        <td className="px-4 py-2.5 text-xs text-gray-400">{idx + 1}</td>
                        <td className="px-4 py-2.5">
                          <a
                            href={`https://finance.yahoo.com/quote/${code}.AX/`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-bold text-indigo-700 hover:underline"
                          >
                            {code}
                          </a>
                        </td>
                        <td className={`px-4 py-2.5 text-center font-mono text-sm ${pe.cls}`}>{pe.text}</td>
                        <td className={`px-4 py-2.5 text-center font-mono text-sm ${eq.cls}`}>{eq.text}</td>
                        <td className="px-4 py-2.5 text-center">
                          <QavSparkline code={code} points={history[code]} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </main>
    </div>
  );
}

// ─── Market Index ─────────────────────────────────────────────────────────────

/**
 * What the last Market Index workbook says, and what changed since the one
 * before it. The point of the comparison is the stocks NEW to the market: a new
 * listing has no GICS code in Stock Doctor for a while, and is the kind of
 * stock that slips past a filter — so each one is tagged with whether the
 * loaded Stock Doctor export carries it.
 */
function MarketCard({ market, phase2, inStockDoctor, held }: {
  market: StoredMarket;
  phase2: StoredPhase2 | null;
  inStockDoctor: Set<string>;
  held: Set<string>;
}) {
  const [showAll, setShowAll] = useState(false);
  const changes = market.changes;
  const added = (changes?.added ?? []).filter(isOrdinaryCode)
    .sort((a, b) => (market.companies[b]?.m ?? 0) - (market.companies[a]?.m ?? 0));
  const otherAdded = (changes?.added.length ?? 0) - added.length;
  // A share trading under its temporary deferred-settlement line (XXX as
  // XXXDA) has not left the market. A comparison stored before that was
  // understood still lists it as gone, so it is dropped here as well.
  const stillListed = listingCodes(market.companies);
  const removed = (changes?.removed ?? []).filter((c) => isOrdinaryCode(c) && !stillListed.has(c));
  const shown = showAll ? added : added.slice(0, 12);
  const haveCsv = inStockDoctor.size > 0;
  const missing = added.filter((c) => !inStockDoctor.has(c)).length;
  return (
    <div className="bg-white border border-gray-200 rounded-xl px-5 py-4 text-sm space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="flex items-center gap-2 font-semibold text-gray-800">
          <Globe className="w-4 h-4 text-indigo-600" />
          Market Index list
        </span>
        <span className="text-gray-500">
          as of <strong className="text-gray-700">{longDate(market.asOf)}</strong>
        </span>
        <span className="text-gray-500">
          <strong className="text-gray-700">{Object.keys(market.companies).length.toLocaleString()}</strong> listed lines
        </span>
        <span className="text-gray-500">
          <strong className="text-gray-700">{market.etfs.length}</strong> ETFs
        </span>
        <span className="text-gray-400 text-xs">from {market.source}</span>
      </div>

      {!changes ? (
        <p className="text-xs text-gray-500">
          This is the first Market Index list stored, so there is nothing to compare it with yet. Upload next
          month&apos;s download and the stocks new to the market will be listed here.
        </p>
      ) : (
        <>
          <p className="text-xs text-gray-600">
            Compared with the list of {longDate(changes.since)}:{" "}
            <strong className="text-gray-800">{added.length}</strong> new {added.length === 1 ? "company" : "companies"}
            {otherAdded > 0 && `, ${otherAdded} other new lines (options, rights, funds)`}
            {", "}<strong className="text-gray-800">{removed.length}</strong> no longer listed.
            {haveCsv && added.length > 0 && (
              <> {missing === 0
                ? "Every new company is in your Stock Doctor export."
                : `${missing} of the new companies ${missing === 1 ? "is" : "are"} not in your Stock Doctor export.`}</>
            )}
          </p>

          {added.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-gray-200">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wide">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">New</th>
                    <th className="px-3 py-2 text-left font-semibold">Company</th>
                    <th className="px-3 py-2 text-left font-semibold">Sub-industry</th>
                    <th className="px-3 py-2 text-right font-semibold">Market cap</th>
                    {haveCsv && <th className="px-3 py-2 text-left font-semibold">Stock Doctor export</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {shown.map((code) => {
                    const c = market.companies[code];
                    return (
                      <tr key={code}>
                        <td className="px-3 py-1.5 font-bold text-indigo-700">{code}</td>
                        <td className="px-3 py-1.5 text-gray-700">{c?.n ?? ""}</td>
                        <td className="px-3 py-1.5 text-gray-500">{c?.s ?? "—"}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-gray-700">{capLabel(c?.m)}</td>
                        {haveCsv && (
                          <td className={`px-3 py-1.5 ${inStockDoctor.has(code) ? "text-emerald-700" : "text-amber-700"}`}>
                            {inStockDoctor.has(code) ? "in it" : "not in it"}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {added.length > 12 && (
                <button onClick={() => setShowAll((v) => !v)}
                        className="w-full px-3 py-1.5 text-xs text-indigo-700 hover:bg-indigo-50 border-t border-gray-200">
                  {showAll ? "Show the 12 largest" : `Show all ${added.length}`}
                </button>
              )}
            </div>
          )}

          {removed.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-gray-500">No longer listed:</span>
              {removed.map((code) => {
                const scored = !!phase2?.data[code];
                const isHeld = held.has(code);
                return (
                  <span key={code}
                        className={`px-1.5 py-0.5 rounded border ${
                          isHeld ? "bg-red-50 text-red-700 border-red-200 font-semibold"
                          : scored ? "bg-amber-50 text-amber-800 border-amber-200"
                          : "bg-gray-50 text-gray-500 border-gray-200"}`}
                        title={isHeld ? "In your holdings" : scored ? "Has Phase 2 data on file" : "Not a stock you track"}>
                    {code}{isHeld ? " · held" : ""}
                  </span>
                );
              })}
            </div>
          )}
        </>
      )}
      <p className="text-xs text-gray-400">
        Upload a Market Index download whenever you take one. It refreshes this list and the ETF list used by the
        ETF &amp; LIC ranker; Phase 2 scores change only when the workbook uploaded carries them.
      </p>
    </div>
  );
}
