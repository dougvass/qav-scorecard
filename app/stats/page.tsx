"use client";

/**
 * Statistics & data trends. Doug, 2026-12-19, from the mockups:
 *   1. The index rebalance study (tools/index-rebalance-study), shipped as
 *      lib/rebalance-study.json. Rerun the study and re-export to update it.
 *   2. QAV at four moments (lib/qav-moments) across every stock in the
 *      scorecard's history, recomputed on every visit, so it grows by itself.
 *   3. One stock: price above QAV, the moments marked.
 * Charts are hand-drawn SVG, as in components/qav-sparkline: no chart library.
 * Two measures never share an axis: price and QAV get a panel each.
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, LineChart } from "lucide-react";
import study from "@/lib/rebalance-study.json";
import { loadLocalHistory, fetchServerHistory, mergeSeries, type HistorySeries } from "@/lib/history-storage";
import { authStatus } from "@/lib/server-store";
import {
  allMoments, stockMoments, summarise, peakToPullback, usablePoints,
  MOMENT_LABEL, BUY_QAV, MIN_POINTS, type Moment, type MomentType,
} from "@/lib/qav-moments";

const INK = "#1a1a1a", MUTED = "#666666", GRID = "#e7e7e7";
const ADD = "#257de0", DEL = "#f47230";           // series fills and lines
const ADD_TEXT = "#1f63b4", DEL_TEXT = "#c2410c"; // the same hues dark enough for text
const MOMENT_COLOR: Record<MomentType, string> = { buy: ADD_TEXT, peak: "#444444", pullback: "#444444", sell: DEL_TEXT };

type Windows = Record<string, { mean: number; median: number; n: number; t: number }>;
interface IndexStudy { index: string; series: Record<"ADD" | "DEL", { n: number; days: number[]; pct: number[]; windows: Windows }> }
const STUDY = study as { updated: string; span: string; measured: number; total: number; rebalanceDay: number; indices: IndexStudy[] };
const byIndex = (name: string) => STUDY.indices.find((i) => i.index === name)!;

const pct = (v: number, dp = 1) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(dp)}%`;
const fmtDate = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-AU", { day: "numeric", month: "short" });

// ── page ─────────────────────────────────────────────────────────────────────

export default function StatsPage() {
  const [history, setHistory] = useState<HistorySeries>({});
  const [source, setSource] = useState<"loading" | "server" | "local">("loading");

  useEffect(() => {
    const local = loadLocalHistory()?.data ?? {};
    setHistory(local);
    void authStatus();
    void fetchServerHistory().then((server) => {
      if (server?.configured && Object.keys(server.data).length) {
        setHistory(mergeSeries(local, server.data));
        setSource("server");
      } else setSource("local");
    });
  }, []);

  const moments = useMemo(() => allMoments(history), [history]);

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-screen-xl mx-auto px-6 py-4 flex flex-wrap items-center gap-4">
          <Link href="/" className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-indigo-600 transition-colors">
            <ArrowLeft className="w-4 h-4" />
            Back to scorecard
          </Link>
          <div className="w-px h-5 bg-gray-200" />
          <div className="flex items-center gap-2.5">
            <div className="bg-indigo-600 rounded-lg p-1.5"><LineChart className="w-4 h-4 text-white" /></div>
            <span className="font-semibold text-gray-800">Statistics &amp; data trends</span>
          </div>
        </div>
      </header>

      <main className="max-w-screen-xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-6">
        <RebalanceSection />
        <MomentsSection history={history} moments={moments} source={source} />
        <StockSection history={history} />
      </main>
    </div>
  );
}

function Card({ eyebrow, title, aside, children }: { eyebrow: string; title: string; aside?: string; children: React.ReactNode }) {
  return (
    <section className="bg-white border border-gray-200 rounded-xl p-5 sm:p-7">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">{eyebrow}</div>
          <h2 className="mt-1 text-xl sm:text-2xl font-semibold text-gray-900">{title}</h2>
        </div>
        {aside && <div className="text-sm text-gray-500">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

function Tile({ value, label, color }: { value: string; label: string; color: string }) {
  return (
    <div className="flex-1 basis-48 border border-gray-200 rounded-lg p-4">
      <div className="text-2xl sm:text-3xl font-bold" style={{ color }}>{value}</div>
      <div className="mt-1 text-sm text-gray-600 leading-snug">{label}</div>
    </div>
  );
}

// ── 1. index rebalances ──────────────────────────────────────────────────────

function RebalanceSection() {
  const a200 = byIndex("ASX 200").series, a300 = byIndex("ASX 300").series, a50 = byIndex("ASX 50").series;
  return (
    <Card eyebrow="Study · updated quarterly" title="What happens when a stock joins or leaves an index"
      aside={`${STUDY.measured} changes · ${STUDY.span} · vs the ASX 200`}>
      <div className="flex flex-wrap gap-3 my-5">
        <Tile value={pct(a200.ADD.windows.ann_day.mean)} label="ASX 200 additions, the day after the announcement" color={ADD_TEXT} />
        <Tile value={pct(a200.DEL.windows.ann_day.mean)} label="ASX 200 removals, the day after the announcement" color={DEL_TEXT} />
        <Tile value={pct(a200.DEL.windows.total_60.mean)} label="ASX 200 removals, announcement to three months after rebalance" color={DEL_TEXT} />
        <Tile value={pct(a300.ADD.windows.post_60.mean)} label="ASX 300 additions, the three months after rebalance day" color={DEL_TEXT} />
      </div>
      <p className="text-sm text-gray-600 mb-3">
        Average move against the ASX 200, from 20 trading days before the announcement to 70 after, extremes trimmed.
        Hover a panel for the figure on each day.
      </p>
      <div className="flex flex-wrap gap-4 text-sm mb-2" aria-hidden="true">
        <span className="flex items-center gap-2"><span className="inline-block w-5 h-0.5" style={{ background: ADD }} />Added</span>
        <span className="flex items-center gap-2"><span className="inline-block w-5 h-0.5" style={{ background: DEL }} />Removed</span>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
        {STUDY.indices.map((ix) => <PathPanel key={ix.index} ix={ix} />)}
      </div>
      <div className="grid gap-5 mt-6 text-sm leading-relaxed text-gray-700" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))" }}>
        <p><b>Not a buy signal.</b> Most of an addition&rsquo;s gain comes before you can act, and it gives that back over the next three months.</p>
        <p><b>Removal is a mild red flag.</b> ASX 200 and 300 removals keep lagging for a few months, usually alongside a falling sell line.</p>
        <p><b>ASX 50 is different.</b> Both sides fall about {Math.abs(a50.ADD.windows.ann_to_reb.mean).toFixed(1)}% before rebalance day,
          then removals bounce {pct(a50.DEL.windows.post_20.mean)} in the first month.</p>
      </div>
      <details className="mt-5 text-sm">
        <summary className="cursor-pointer text-indigo-700">The figures as a table</summary>
        <RebalanceTable />
      </details>
    </Card>
  );
}

const PW = 520, PH = 220, PL = 40, PR = 64, PT = 22, PB = 26;
const Y_LO = -14, Y_HI = 14;

function PathPanel({ ix }: { ix: IndexStudy }) {
  const [hover, setHover] = useState<number | null>(null);
  const days = ix.series.ADD.days;
  const d0 = days[0], d1 = days[days.length - 1];
  const x = (d: number) => PL + ((d - d0) / (d1 - d0)) * (PW - PL - PR);
  const y = (v: number) => PT + ((Y_HI - Math.max(Y_LO, Math.min(Y_HI, v))) / (Y_HI - Y_LO)) * (PH - PT - PB);
  const path = (s: { days: number[]; pct: number[] }) => s.days.map((d, i) => `${i ? "L" : "M"}${x(d).toFixed(1)},${y(s.pct[i]).toFixed(1)}`).join(" ");
  const at = (s: { days: number[]; pct: number[] }, d: number) => s.pct[s.days.indexOf(d)];
  const ends = (["ADD", "DEL"] as const).map((k) => ({ k, v: ix.series[k].pct[ix.series[k].pct.length - 1] }));
  // keep the two end labels at least 14px apart
  const ly = ends.map((e) => y(e.v));
  if (Math.abs(ly[0] - ly[1]) < 14) { const mid = (ly[0] + ly[1]) / 2, up = ly[0] <= ly[1] ? -7 : 7; ly[0] = mid + up; ly[1] = mid - up; }

  function move(e: React.MouseEvent<SVGRectElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    setHover(Math.round(d0 + fx * (d1 - d0)));
  }
  const small = ix.series.ADD.n < 40;
  return (
    <figure className="m-0">
      <figcaption className="text-sm font-semibold text-gray-900">
        {ix.index} <span className="font-normal text-gray-500">· {ix.series.ADD.n} added, {ix.series.DEL.n} removed{small ? " · few events" : ""}</span>
      </figcaption>
      <svg viewBox={`0 0 ${PW} ${PH}`} width="100%" role="img" className="block"
        aria-label={`${ix.index}: additions end at ${pct(ends[0].v)}, removals at ${pct(ends[1].v)}, 70 days after the announcement`}>
        {[-10, -5, 0, 5, 10].map((t) => (
          <g key={t}>
            <line x1={PL} x2={PW - PR} y1={y(t)} y2={y(t)} stroke={t === 0 ? "#bdbdbd" : GRID} />
            <text x={PL - 6} y={y(t) + 4} fontSize="11" fill={MUTED} textAnchor="end">{t > 0 ? `+${t}` : t}%</text>
          </g>
        ))}
        {[[0, "News"], [STUDY.rebalanceDay, "Rebalance"]].map(([d, l]) => (
          <g key={l}>
            <line x1={x(d as number)} x2={x(d as number)} y1={PT - 6} y2={PH - PB} stroke="#9e9e9e" strokeDasharray="3 3" />
            <text x={x(d as number) + (l === "News" ? -4 : 4)} y={PT - 10} fontSize="10" fill={MUTED} textAnchor={l === "News" ? "end" : "start"}>{l}</text>
          </g>
        ))}
        {[-20, 20, 40, 60].map((d) => <text key={d} x={x(d)} y={PH - 8} fontSize="11" fill={MUTED} textAnchor="middle">{d > 0 ? `+${d}` : d}</text>)}
        <path d={path(ix.series.DEL)} fill="none" stroke={DEL} strokeWidth="2" strokeLinejoin="round" />
        <path d={path(ix.series.ADD)} fill="none" stroke={ADD} strokeWidth="2" strokeLinejoin="round" />
        {ends.map((e, i) => (
          <text key={e.k} x={PW - PR + 6} y={ly[i] + 4} fontSize="11" fontWeight="600" fill={INK}>
            {e.k === "ADD" ? "Added" : "Removed"} {pct(e.v)}
          </text>
        ))}
        {hover !== null && (
          <g pointerEvents="none">
            <line x1={x(hover)} x2={x(hover)} y1={PT} y2={PH - PB} stroke={INK} strokeOpacity="0.35" />
            {(["ADD", "DEL"] as const).map((k) => (
              <circle key={k} cx={x(hover)} cy={y(at(ix.series[k], hover))} r="4" fill={k === "ADD" ? ADD : DEL} stroke="#fff" strokeWidth="2" />
            ))}
            <g transform={`translate(${Math.min(x(hover) + 8, PW - PR - 118)},${PT + 4})`}>
              <rect width="118" height="50" rx="6" fill="#fff" stroke={GRID} />
              <text x="8" y="16" fontSize="11" fill={MUTED}>Day {hover > 0 ? `+${hover}` : hover}</text>
              <text x="8" y="31" fontSize="11" fill={INK}>Added {pct(at(ix.series.ADD, hover))}</text>
              <text x="8" y="45" fontSize="11" fill={INK}>Removed {pct(at(ix.series.DEL, hover))}</text>
            </g>
          </g>
        )}
        <rect x={PL} y={PT} width={PW - PL - PR} height={PH - PT - PB} fill="transparent"
          onMouseMove={move} onMouseLeave={() => setHover(null)} />
      </svg>
    </figure>
  );
}

const WINDOWS: [string, string][] = [
  ["runup", "Month before announcement"], ["ann_day", "Day after announcement"],
  ["ann_to_reb", "Announcement to rebalance day"], ["post_20", "First month after rebalance"],
  ["post_60", "First 3 months after rebalance"], ["total_60", "Announcement to 3 months after"],
];

function RebalanceTable() {
  return (
    <div className="overflow-x-auto mt-3">
      <table className="min-w-[720px] w-full text-sm">
        <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
          <tr>
            <th scope="col" className="px-3 py-2 text-left">Index</th>
            <th scope="col" className="px-3 py-2 text-left">Change</th>
            {WINDOWS.map(([k, l]) => <th key={k} scope="col" className="px-3 py-2 text-right">{l}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {STUDY.indices.flatMap((ix) => (["ADD", "DEL"] as const).map((k) => (
            <tr key={ix.index + k}>
              <th scope="row" className="px-3 py-2 text-left font-medium">{ix.index}</th>
              <td className="px-3 py-2">{k === "ADD" ? "Added" : "Removed"} ({ix.series[k].n})</td>
              {WINDOWS.map(([w]) => {
                const c = ix.series[k].windows[w];
                return <td key={w} className={`px-3 py-2 text-right font-mono ${Math.abs(c.t) >= 2 ? "font-semibold" : "text-gray-500"}`}
                  title={`median ${pct(c.median)}, t ${c.t}`}>{pct(c.mean)}</td>;
              })}
            </tr>
          )))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-gray-500">Average move against the ASX 200, extremes trimmed at 5%. Bold figures are reliable (t-stat 2 or more).</p>
    </div>
  );
}

// ── 2. QAV at four moments ───────────────────────────────────────────────────

function MomentsSection({ history, moments, source }: { history: HistorySeries; moments: Moment[]; source: "loading" | "server" | "local" }) {
  const sum = useMemo(() => summarise(moments), [moments]);
  const p2p = useMemo(() => peakToPullback(moments), [moments]);
  const span = useMemo(() => {
    let first = "", last = "", stocks = 0;
    const days = new Set<string>();
    for (const pts of Object.values(history)) {
      if (!pts.length) continue;
      stocks++;
      for (const p of pts) days.add(p.d);
    }
    const sorted = Array.from(days).sort();
    first = sorted[0] ?? ""; last = sorted[sorted.length - 1] ?? "";
    return { first, last, runs: sorted.length, stocks };
  }, [history]);
  const s = Object.fromEntries(sum.map((m) => [m.type, m])) as Record<MomentType, (typeof sum)[number]>;
  const pctOf = (v: number) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : "–");

  return (
    <Card eyebrow="Your QAV history · grows with every run" title="QAV score at four moments in a stock’s life"
      aside={span.runs ? `${span.runs} runs · ${fmtDate(span.first)} to ${fmtDate(span.last)} · ${span.stocks} stocks` : undefined}>
      {source === "local" && (
        <p className="mt-3 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          Showing this browser&rsquo;s copy only (about the last month). Sign in on the scorecard to use the full history.
        </p>
      )}
      {source === "loading" && !moments.length && <p className="mt-4 text-sm text-gray-500">Loading your history…</p>}
      {moments.length > 0 && (
        <>
          <div className="flex flex-wrap gap-8 mt-5 items-start">
            <div className="min-w-0" style={{ flex: "999 1 560px" }}><MomentsChart sum={sum} /></div>
            <div className="flex flex-col gap-3 text-sm leading-relaxed text-gray-700" style={{ flex: "1 1 260px" }}>
              <p><b>At the price peak</b> the median QAV was {s.peak.median.toFixed(1)}, and {pctOf(s.peak.onBuyList)} of stocks were on the buy list.</p>
              <p><b>A 20% fall lifts the score.</b> QAV rose between peak and pullback in {pctOf(p2p.rose)} of {p2p.n} cases
                (median {p2p.medianChange > 0 ? "+" : ""}{p2p.medianChange.toFixed(1)}): a lower price makes the same business look cheaper.</p>
              <p><b>When the 3PTL turns Sell</b> the median QAV was {s.sell.median.toFixed(1)}; {pctOf(s.sell.onBuyList)} were still on the buy list.</p>
            </div>
          </div>
          <div className="overflow-x-auto mt-6">
            <table className="min-w-[640px] w-full text-sm">
              <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
                <tr>
                  <th scope="col" className="px-3 py-2 text-left">Moment</th>
                  <th scope="col" className="px-3 py-2 text-right">Times</th>
                  <th scope="col" className="px-3 py-2 text-right">Stocks</th>
                  <th scope="col" className="px-3 py-2 text-right">Median QAV</th>
                  <th scope="col" className="px-3 py-2 text-right">Middle half</th>
                  <th scope="col" className="px-3 py-2 text-right">On buy list</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {sum.map((m) => (
                  <tr key={m.type}>
                    <th scope="row" className="px-3 py-2 text-left font-medium">{MOMENT_LABEL[m.type]}</th>
                    <td className="px-3 py-2 text-right">{m.n}</td>
                    <td className="px-3 py-2 text-right">{m.stocks}</td>
                    <td className="px-3 py-2 text-right font-semibold">{m.n ? m.median.toFixed(1) : "–"}</td>
                    <td className="px-3 py-2 text-right">{m.n ? `${m.p25.toFixed(1)} – ${m.p75.toFixed(1)}` : "–"}</td>
                    <td className="px-3 py-2 text-right">{pctOf(m.onBuyList)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-4 text-xs text-gray-500 max-w-3xl">
            A Buy is QAV reaching {BUY_QAV} from below; a peak counts once the price has fallen 20% from it; a Sell is the sentiment turning Bearish.
            Stocks with fewer than {MIN_POINTS} runs are left out. Runs were sparse from mid-July to early September 2026, and it is too early to judge
            what happened to prices afterwards.
          </p>
        </>
      )}
    </Card>
  );
}

const MW = 760, ML = 190, MR = 24, Q_MAX = 35;

function MomentsChart({ sum }: { sum: ReturnType<typeof summarise> }) {
  const x = (v: number) => ML + (Math.min(Math.max(v, 0), Q_MAX) / Q_MAX) * (MW - ML - MR);
  const rows = sum.filter((m) => m.n > 0);
  const H = 40 + rows.length * 58 + 30;
  return (
    <svg viewBox={`0 0 ${MW} ${H}`} width="100%" role="img" className="block"
      aria-label={`QAV score at each moment. Medians: ${rows.map((m) => `${MOMENT_LABEL[m.type]} ${m.median.toFixed(1)}`).join(", ")}`}>
      {[0, 5, 10, 15, 20, 25, 30, 35].map((t) => (
        <g key={t}>
          <line x1={x(t)} x2={x(t)} y1={16} y2={H - 30} stroke={GRID} />
          <text x={x(t)} y={H - 14} fontSize="11" fill={MUTED} textAnchor="middle">{t}{t === Q_MAX ? "+" : ""}</text>
        </g>
      ))}
      <line x1={x(BUY_QAV)} x2={x(BUY_QAV)} y1={6} y2={H - 30} stroke={ADD_TEXT} strokeWidth="1.5" strokeDasharray="4 3" />
      <text x={x(BUY_QAV) + 4} y={13} fontSize="11" fill={ADD_TEXT}>Buy list starts</text>
      {rows.map((m, i) => {
        const y = 46 + i * 58;
        return (
          <g key={m.type}>
            <title>{`${MOMENT_LABEL[m.type]}: median ${m.median.toFixed(1)}, middle half ${m.p25.toFixed(1)} to ${m.p75.toFixed(1)}, ${m.n} times`}</title>
            <text x="0" y={y + 2} fontSize="13" fontWeight="600" fill={INK}>{MOMENT_LABEL[m.type].replace(" (QAV 10+)", "")}</text>
            <text x="0" y={y + 18} fontSize="11" fill={MUTED}>{m.n} times · {m.stocks} stocks</text>
            <line x1={x(m.p10)} x2={x(m.p90)} y1={y + 4} y2={y + 4} stroke={ADD} strokeWidth="2" />
            <rect x={x(m.p25)} y={y - 8} width={Math.max(x(m.p75) - x(m.p25), 2)} height="24" rx="4" fill={ADD} fillOpacity="0.25" />
            <line x1={x(m.median)} x2={x(m.median)} y1={y - 10} y2={y + 18} stroke={INK} strokeWidth="3" />
            <text x={x(m.median)} y={y + 32} fontSize="11" fontWeight="600" fill={INK} textAnchor="middle">{m.median.toFixed(1)}</text>
          </g>
        );
      })}
      <text x={ML} y={H - 1} fontSize="11" fill={MUTED}>QAV · bar = middle half of cases, line = 10th to 90th percentile, tick = median</text>
    </svg>
  );
}

// ── 3. one stock ─────────────────────────────────────────────────────────────

function StockSection({ history }: { history: HistorySeries }) {
  const codes = useMemo(() => Object.keys(history).filter((c) => usablePoints(history[c]).length >= 2).sort(), [history]);
  const [code, setCode] = useState("");
  const [draft, setDraft] = useState("");

  // Start on ?code=, else the stock with the most moments.
  useEffect(() => {
    if (code || !codes.length) return;
    const q = new URLSearchParams(window.location.search).get("code")?.toUpperCase();
    let pick = q && codes.includes(q) ? q : "";
    if (!pick) {
      let best = -1;
      for (const c of codes) {
        const n = new Set(stockMoments(c, history[c]).map((m) => m.type)).size * 100 + usablePoints(history[c]).length;
        if (n > best) { best = n; pick = c; }
      }
    }
    setCode(pick); setDraft(pick);
  }, [codes, code, history]);

  function choose(v: string) {
    const c = v.trim().toUpperCase();
    setDraft(c);
    if (codes.includes(c)) {
      setCode(c);
      const u = new URL(window.location.href); u.searchParams.set("code", c); window.history.replaceState(null, "", u);
    }
  }

  const pts = useMemo(() => usablePoints(history[code]), [history, code]);
  const ms = useMemo(() => stockMoments(code, history[code]), [history, code]);

  return (
    <Card eyebrow="One stock" title={code ? `${code} · QAV score against share price` : "QAV score against share price"}
      aside="Every scorecard run. Dashed lines mark the four moments.">
      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-gray-500">
          Stock code
          <input value={draft} onChange={(e) => choose(e.target.value)} list="stats-codes"
            className="h-10 w-40 px-3 border border-gray-300 rounded-lg text-base text-gray-900 uppercase" />
        </label>
        <datalist id="stats-codes">{codes.map((c) => <option key={c} value={c} />)}</datalist>
        {draft && !codes.includes(draft) && <span className="text-sm text-gray-500 pb-2">No history for {draft}.</span>}
      </div>
      {pts.length >= 2 ? (
        <>
          <StockChart pts={pts} moments={ms} />
          {ms.length > 0 ? (
            <div className="overflow-x-auto mt-4">
              <table className="min-w-[520px] w-full text-sm">
                <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
                  <tr>
                    <th scope="col" className="px-3 py-2 text-left">Date</th>
                    <th scope="col" className="px-3 py-2 text-left">Moment</th>
                    <th scope="col" className="px-3 py-2 text-right">Price</th>
                    <th scope="col" className="px-3 py-2 text-right">QAV</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {ms.map((m, i) => (
                    <tr key={i}>
                      <td className="px-3 py-2">{fmtDate(m.d)}</td>
                      <th scope="row" className="px-3 py-2 text-left font-medium" style={{ color: MOMENT_COLOR[m.type] }}>{MOMENT_LABEL[m.type]}</th>
                      <td className="px-3 py-2 text-right font-mono">${m.price.toFixed(m.price < 1 ? 3 : 2)}</td>
                      <td className="px-3 py-2 text-right font-mono font-semibold">{m.qav.toFixed(1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="mt-4 text-sm text-gray-500">None of the four moments has happened for {code} in the history so far.</p>}
        </>
      ) : codes.length ? null : <p className="mt-4 text-sm text-gray-500">No history loaded yet.</p>}
    </Card>
  );
}

const SW = 1040, SL = 60, SR = 24;
const P_TOP = 52, P_H = 190, Q_TOP = 300, Q_H = 150, S_H = 490;

function StockChart({ pts, moments }: { pts: ReturnType<typeof usablePoints>; moments: Moment[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const t = (d: string) => new Date(`${d}T00:00:00`).getTime();
  const t0 = t(pts[0].d), t1 = Math.max(t(pts[pts.length - 1].d), t0 + 86400000);
  const x = (d: string) => SL + ((t(d) - t0) / (t1 - t0)) * (SW - SL - SR);

  const prices = pts.map((p) => p.price), qavs = pts.map((p) => p.qav);
  const range = (vals: number[], padFrac: number, floor?: number) => {
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (floor !== undefined) { lo = Math.min(lo, floor); hi = Math.max(hi, floor); }
    const pad = (hi - lo || hi || 1) * padFrac;
    return [lo - pad, hi + pad] as const;
  };
  const [pLo, pHi] = range(prices, 0.08);
  const [qLo, qHi] = range(qavs, 0.08, BUY_QAV);
  const yP = (v: number) => P_TOP + P_H - ((v - pLo) / (pHi - pLo)) * P_H;
  const yQ = (v: number) => Q_TOP + Q_H - ((v - qLo) / (qHi - qLo)) * Q_H;
  const ticks = (lo: number, hi: number) => {
    const raw = (hi - lo) / 4, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
    const out: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(+v.toFixed(6));
    return out;
  };
  const money = (v: number) => `$${v.toFixed(pHi < 20 ? 2 : 0)}`;
  const line = (y: (v: number) => number, vals: number[]) => pts.map((p, i) => `${i ? "L" : "M"}${x(p.d).toFixed(1)},${y(vals[i]).toFixed(1)}`).join(" ");

  // gaps of more than three weeks between runs are shaded, so a straight line across one reads as no data
  const gaps: [string, string][] = [];
  for (let i = 1; i < pts.length; i++) if (t(pts[i].d) - t(pts[i - 1].d) > 21 * 86400000) gaps.push([pts[i - 1].d, pts[i].d]);

  const months: string[] = [];
  { const s = new Date(t0); s.setDate(1); s.setMonth(s.getMonth() + 1);
    for (; s.getTime() <= t1; s.setMonth(s.getMonth() + 1)) months.push(`${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, "0")}-01`); }

  // stagger moment labels onto two rows when they crowd
  const lastX = [-999, -999];
  const labels = moments.map((m) => {
    const mx = x(m.d), row = mx - lastX[0] > 110 ? 0 : mx - lastX[1] > 110 ? 1 : 0;
    lastX[row] = mx;
    return { m, mx, row };
  });

  function move(e: React.MouseEvent<SVGRectElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    const fx = SL + ((e.clientX - r.left) / r.width) * (SW - SL - SR);
    let best = 0;
    for (let i = 1; i < pts.length; i++) if (Math.abs(x(pts[i].d) - fx) < Math.abs(x(pts[best].d) - fx)) best = i;
    setHover(best);
  }
  const h = hover !== null ? pts[hover] : null;

  return (
    <svg viewBox={`0 0 ${SW} ${S_H}`} width="100%" role="img" className="block mt-4"
      aria-label={`Share price and QAV score from ${fmtDate(pts[0].d)} to ${fmtDate(pts[pts.length - 1].d)}, with ${moments.length} moments marked`}>
      {gaps.map(([a, b]) => (
        <g key={a}>
          <rect x={x(a)} y={P_TOP} width={x(b) - x(a)} height={Q_TOP + Q_H - P_TOP} fill="#f4f4f4" />
          <text x={(x(a) + x(b)) / 2} y={(P_TOP + Q_TOP + Q_H) / 2} fontSize="11" fill={MUTED} textAnchor="middle">no runs</text>
        </g>
      ))}
      <text x={SL} y={P_TOP - 12} fontSize="12" fontWeight="600" fill={INK}>Share price</text>
      {ticks(pLo, pHi).map((v) => (
        <g key={v}><line x1={SL} x2={SW - SR} y1={yP(v)} y2={yP(v)} stroke={GRID} />
          <text x={SL - 8} y={yP(v) + 4} fontSize="11" fill={MUTED} textAnchor="end">{money(v)}</text></g>
      ))}
      <text x={SL} y={Q_TOP - 12} fontSize="12" fontWeight="600" fill={INK}>QAV score</text>
      <rect x={SL} y={yQ(qHi)} width={SW - SL - SR} height={yQ(BUY_QAV) - yQ(qHi)} fill={ADD} fillOpacity="0.07" />
      <text x={SW - SR - 4} y={yQ(BUY_QAV) - 6} fontSize="11" fill={ADD_TEXT} textAnchor="end">Buy list (QAV {BUY_QAV}+)</text>
      {ticks(qLo, qHi).map((v) => (
        <g key={v}><line x1={SL} x2={SW - SR} y1={yQ(v)} y2={yQ(v)} stroke={GRID} />
          <text x={SL - 8} y={yQ(v) + 4} fontSize="11" fill={MUTED} textAnchor="end">{v}</text></g>
      ))}
      <path d={line(yP, prices)} fill="none" stroke={INK} strokeWidth="2" strokeLinejoin="round" />
      <path d={line(yQ, qavs)} fill="none" stroke={ADD} strokeWidth="2" strokeLinejoin="round" />
      {labels.map(({ m, mx, row }, i) => (
        <g key={i}>
          <line x1={mx} x2={mx} y1={P_TOP - 4} y2={Q_TOP + Q_H} stroke={MOMENT_COLOR[m.type]} strokeDasharray="3 3" strokeOpacity="0.7" />
          <circle cx={mx} cy={yP(m.price)} r="5" fill="#fff" stroke={MOMENT_COLOR[m.type]} strokeWidth="2" />
          <circle cx={mx} cy={yQ(m.qav)} r="5" fill="#fff" stroke={MOMENT_COLOR[m.type]} strokeWidth="2" />
          <text x={mx + 4} y={row ? 14 : 28} fontSize="11" fontWeight="600" fill={MOMENT_COLOR[m.type]}>
            {MOMENT_LABEL[m.type].replace(" (QAV 10+)", "")}
          </text>
        </g>
      ))}
      {months.map((d) => (
        <text key={d} x={x(d)} y={S_H - 12} fontSize="11" fill={MUTED} textAnchor="middle">
          {new Date(`${d}T00:00:00`).toLocaleDateString("en-AU", { month: "short" })}
        </text>
      ))}
      {h && (
        <g pointerEvents="none">
          <line x1={x(h.d)} x2={x(h.d)} y1={P_TOP} y2={Q_TOP + Q_H} stroke={INK} strokeOpacity="0.35" />
          <circle cx={x(h.d)} cy={yP(h.price)} r="4" fill={INK} stroke="#fff" strokeWidth="2" />
          <circle cx={x(h.d)} cy={yQ(h.qav)} r="4" fill={ADD} stroke="#fff" strokeWidth="2" />
          <g transform={`translate(${Math.min(x(h.d) + 10, SW - SR - 150)},${P_TOP + 6})`}>
            <rect width="150" height="66" rx="6" fill="#fff" stroke={GRID} />
            <text x="10" y="18" fontSize="11" fill={MUTED}>{fmtDate(h.d)}</text>
            <text x="10" y="34" fontSize="12" fill={INK}>Price ${h.price.toFixed(h.price < 1 ? 3 : 2)}</text>
            <text x="10" y="49" fontSize="12" fill={INK}>QAV {h.qav.toFixed(1)}</text>
            <text x="10" y="62" fontSize="11" fill={MUTED}>{h.sentiment ?? "–"}</text>
          </g>
        </g>
      )}
      <rect x={SL} y={P_TOP} width={SW - SL - SR} height={Q_TOP + Q_H - P_TOP} fill="transparent"
        onMouseMove={move} onMouseLeave={() => setHover(null)} />
    </svg>
  );
}
