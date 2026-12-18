/**
 * S&P/ASX index membership: which of the ASX 20, 50, 100, 200 and 300 each
 * stock is in, shown as the NARROWEST one (an ASX 20 stock is in all five).
 *
 * Why: the index rebalance study (tools/index-rebalance-study, 2026-12-18)
 * found that ASX 200 additions beat the index by ~3% in the month before the
 * announcement and ~1% the day after, then lag by ~2% over three months;
 * removals lag by ~5% from announcement to three months on; ASX 300 changes
 * move the most. So the scorecard shows each stock's index and flags the ones
 * in the latest rebalance.
 *
 * WHERE IT COMES FROM (decided 2026-12-19). S&P does not publish constituent
 * lists for free. Two cheaper sources were checked and REJECTED:
 *   - Stock Doctor's export has "ASX 20/50/100/200/300 Proxy Const" columns
 *     (criteria 33, 36, 32, 34, 35). Its 20/100/200 agree with S&P, but its
 *     ASX 50 has 53 members (still COH, WTC and PME, all removed by S&P in
 *     2026; ALQ, added in June, missing), and its 300 differs from S&P's by
 *     ~25 names each way (no STO, 360, LNW or EQT at all).
 *   - Market Index's monthly workbook has no index column, and its /asx200
 *     pages are "top N by market cap (not S&P constituents)" — its ASX 50
 *     lists NZ companies (AIA, FPH, IFT) that are not in the S&P/ASX 50.
 * The source is the daily holdings of the funds that track each index:
 *     ILC  iShares S&P/ASX 20          -> ASX 20
 *     SFY  SPDR S&P/ASX 50 (xlsx)      -> ASX 50
 *     IOZ  iShares Core S&P/ASX 200    -> ASX 200
 *     ISO  iShares S&P/ASX Small Ords  -> Small Ordinaries = ASX 300 less ASX 100
 * so ASX 100 = IOZ less ISO and ASX 300 = IOZ plus ISO. Checked on 17 Dec 2026
 * against every S&P change in the study's events.csv for 2026: all agree.
 *
 * /api/index-membership reads them on the server once a day. If a fund site
 * cannot be reached or a file looks wrong, it serves the snapshot committed at
 * lib/index-membership-snapshot.json, built by
 * tools/index-membership/build_index_membership.py (run it after each
 * quarterly rebalance). The latest rebalance's announced changes (from
 * events.csv) ride in that snapshot as `pending`, shown until they take effect.
 *
 * Public data, nothing of Doug's: safe in the public repo. The browser keeps
 * the last answer (`qav_index_v1`, NOT synced — the server can always rebuild
 * it) so the column still shows when the route cannot be reached.
 */

export type IndexTier = 20 | 50 | 100 | 200 | 300;
export const INDEX_TIERS: IndexTier[] = [20, 50, 100, 200, 300];

/** One announced change that has not taken effect by the holdings date. */
export interface PendingChange {
  code: string;
  index: IndexTier;
  action: "ADD" | "DEL";
  announced: string; // YYYY-MM-DD
  effective: string; // YYYY-MM-DD
}

export interface IndexMembership {
  /** The holdings date (oldest of the four files). */
  asOf: string;
  /** "live" when read from the fund sites today, "snapshot" for the committed copy. */
  mode: "live" | "snapshot";
  source: string;
  counts: Record<string, number>;
  /** Code -> narrowest index. A code not here is in none of them. */
  members: Record<string, IndexTier>;
  pending: PendingChange[];
  fetchedAt: string;
  /** Why the live read was not used, when mode is "snapshot". */
  note?: string;
}

export const INDEX_STORAGE_KEY = "qav_index_v1";

export const ISHARES_URL = (id: number, ticker: string) =>
  `https://www.blackrock.com/au/products/${id}/fund/1478358644060.ajax?fileType=csv&fileName=${ticker}_holdings&dataType=fund`;
export const SPDR_SFY_URL =
  "https://www.ssga.com/au/en_gb/intermediary/library-content/products/fund-data/etfs/apac/holdings-daily-au-en-sfy.xlsx";

const CODE_RE = /^[A-Z0-9]{3,5}$/;
const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/** "17-Dec-2026" -> "2026-12-17". */
export function isoFromDmy(s: string): string | null {
  const m = /(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(s);
  if (!m) return null;
  const mm = MONTHS[m[2].toLowerCase()];
  return mm ? `${m[3]}-${mm}-${m[1].padStart(2, "0")}` : null;
}

/** Split one CSV line, honouring double quotes. */
function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
    } else if (ch === "," && !q) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** An iShares Australia holdings CSV: the date and the equity tickers. */
export function parseIsharesCsv(text: string): { asOf: string | null; codes: Set<string> } {
  const t = text.replace(/^﻿/, "");
  const dm = /Fund Holdings as of,"([^"]+)"/.exec(t);
  const lines = t.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith("Ticker,"));
  const codes = new Set<string>();
  if (start >= 0) {
    const head = splitCsv(lines[start]);
    const ti = head.indexOf("Ticker");
    const ai = head.indexOf("Asset Class");
    for (const l of lines.slice(start + 1)) {
      if (!l.trim()) continue;
      const c = splitCsv(l);
      const code = (c[ti] ?? "").trim().toUpperCase();
      if (c[ai] === "Equity" && CODE_RE.test(code)) codes.add(code);
    }
  }
  return { asOf: dm ? isoFromDmy(dm[1]) : null, codes };
}

/** The SPDR SFY holdings sheet, as rows of cells: "Holdings:" row for the
 *  date, tickers like "BHP-AU" in the third column. */
export function parseSpdrRows(rows: unknown[][]): { asOf: string | null; codes: Set<string> } {
  let asOf: string | null = null;
  const codes = new Set<string>();
  for (const r of rows) {
    const a = String(r[0] ?? "");
    if (a === "Holdings:") asOf = isoFromDmy(String(r[1] ?? ""));
    const t = String(r[2] ?? "");
    if (t.endsWith("-AU")) {
      const code = t.slice(0, -3).toUpperCase();
      if (CODE_RE.test(code)) codes.add(code);
    }
  }
  return { asOf, codes };
}

/** Index fund files mid-transition hold a name or two extra; a wrong file is
 *  off by dozens. Ranges a sane set must fall in. */
export const SANE: Record<IndexTier, [number, number]> = {
  20: [19, 22], 50: [48, 53], 100: [96, 105], 200: [195, 206], 300: [292, 310],
};

/** Combine the four funds into narrowest-tier membership, or say what is off. */
export function combine(asx20: Set<string>, asx50: Set<string>, asx200: Set<string>, smallOrds: Set<string>):
  { members: Record<string, IndexTier>; counts: Record<string, number> } | { error: string } {
  const asx100 = new Set(Array.from(asx200).filter((c) => !smallOrds.has(c)));
  const asx300 = new Set([...Array.from(asx200), ...Array.from(smallOrds)]);
  const sets: Record<IndexTier, Set<string>> = { 20: asx20, 50: asx50, 100: asx100, 200: asx200, 300: asx300 };
  const counts: Record<string, number> = {};
  for (const t of INDEX_TIERS) {
    counts[t] = sets[t].size;
    const [lo, hi] = SANE[t];
    if (sets[t].size < lo || sets[t].size > hi) return { error: `ASX ${t} came back with ${sets[t].size} members` };
  }
  const members: Record<string, IndexTier> = {};
  for (const t of [300, 200, 100, 50, 20] as IndexTier[]) sets[t].forEach((c) => { members[c] = t; });
  return { members, counts };
}

// ---- reading it on the page ----------------------------------------------

export function tierOf(m: IndexMembership | null, code: string): IndexTier | null {
  return m?.members[code.toUpperCase()] ?? null;
}

/** Announced changes for this code that take effect after the holdings date. */
export function pendingFor(m: IndexMembership | null, code: string): PendingChange[] {
  if (!m) return [];
  const c = code.toUpperCase();
  return m.pending.filter((p) => p.code === c && p.effective > m.asOf);
}

/** "21 Dec" from "2026-12-21". */
export function shortDate(iso: string): string {
  const [, mo, d] = iso.split("-");
  const name = Object.keys(MONTHS).find((k) => MONTHS[k] === mo) ?? mo;
  return `${Number(d)} ${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/** "joins ASX 200 21 Dec" / "leaves ASX 50 21 Dec". */
export function pendingText(p: PendingChange): string {
  return `${p.action === "ADD" ? "joins" : "leaves"} ASX ${p.index} ${shortDate(p.effective)}`;
}

/** Sort rank: ASX 20 highest, not in any index lowest. */
export function tierRank(t: IndexTier | null): number {
  return t === null ? 0 : 6 - (INDEX_TIERS.indexOf(t) + 1);
}

// ---- the browser's copy ----------------------------------------------------

export function loadIndexMembership(): IndexMembership | null {
  try {
    const raw = localStorage.getItem(INDEX_STORAGE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as IndexMembership;
    return p && typeof p.members === "object" && typeof p.asOf === "string" ? { ...p, pending: p.pending ?? [] } : null;
  } catch {
    return null;
  }
}

export function saveIndexMembership(m: IndexMembership): void {
  try { localStorage.setItem(INDEX_STORAGE_KEY, JSON.stringify(m)); } catch { /* full: the column just refetches next load */ }
}
