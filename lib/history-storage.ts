/**
 * QAV score history — one snapshot per day, per stock.
 *
 * TWO-TIER by design:
 *   1. Postgres via /api/history — the durable home. Survives browser clears,
 *      shared across devices, queryable later.
 *   2. localStorage mirror — always written, so the feature works before the
 *      database is provisioned, offline, and as a same-day cache.
 *
 * Reads merge both, server winning on conflict. That means the app is useful
 * on day one with no infrastructure, and upgrades silently once POSTGRES_URL
 * exists — no migration step, because the client re-POSTs its local snapshots
 * on the next successful save.
 */

export const HISTORY_STORAGE_KEY = "qav_history_v1";

/** One stock on one day. Kept deliberately narrow — this is written ~450x per
 *  snapshot and read for every sparkline, so every field costs real bytes. */
export interface HistoryPoint {
  d: string;              // ISO date, yyyy-mm-dd
  qav: number | null;
  quality: number | null;
  pcf: number | null;
  sentiment: string | null;
  price: number | null;
}

/** code -> points, oldest first. */
export type HistorySeries = Record<string, HistoryPoint[]>;

export interface StoredHistory {
  updated: string;        // ISO timestamp of last write
  data: HistorySeries;
}

/** Today in the ASX's calendar sense — snapshots are keyed by local date so a
 *  late-evening run and the next morning's don't collapse into one row. */
export function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Merge two series, newer-wins per (code, date), result sorted oldest first. */
export function mergeSeries(a: HistorySeries, b: HistorySeries): HistorySeries {
  const out: HistorySeries = {};
  for (const src of [a, b]) {
    for (const [code, pts] of Object.entries(src)) {
      const byDate = new Map((out[code] ?? []).map((p) => [p.d, p]));
      for (const p of pts) byDate.set(p.d, p);   // later source wins
      // Array.from, not [...spread]: tsconfig sets no "target", so it defaults
      // to ES5 and spreading a Map iterator is a compile error there.
      out[code] = Array.from(byDate.values()).sort((x, y) => x.d.localeCompare(y.d));
    }
  }
  return out;
}

/** Cap retained points per stock so the localStorage mirror cannot grow without
 *  bound. The last line of defence only: it assumed weekly snapshots, and they
 *  are daily (~350 stocks a day), so on its own it would let the mirror fill
 *  the browser. `recentOnly` below is what keeps the mirror small. */
export const MAX_LOCAL_POINTS = 260;

export function trimSeries(s: HistorySeries, max = MAX_LOCAL_POINTS): HistorySeries {
  const out: HistorySeries = {};
  for (const [code, pts] of Object.entries(s)) {
    out[code] = pts.length > max ? pts.slice(pts.length - max) : pts;
  }
  return out;
}

/**
 * Days of history this browser keeps. Measured 2026-12-12: the mirror was 1.65M
 * characters and growing ~33K a snapshot day, against Chrome's 5.24M-character
 * limit for the whole site, which the rest of the site's data already uses
 * 2.0M of — full by about March 2027. The server holds every day; the browser
 * copy is a same-day cache, a fallback when the server cannot be reached, and
 * the buffer a failed upload is re-sent from. A month covers all three, at
 * ~0.65M characters.
 */
export const LOCAL_DAYS = 30;

/** "code|yyyy-mm-dd" — one point, as the server is known to hold it. */
export const pointKey = (code: string, d: string) => `${code}|${d}`;

/** yyyy-mm-dd, `n` days before today in the same local calendar as todayIso. */
export function daysAgoIso(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * The last LOCAL_DAYS days, plus every older point the server is NOT known to
 * hold. An old point leaves the browser only once the server has it, so a
 * snapshot whose upload failed is kept until a later visit re-sends it.
 */
export function recentOnly(s: HistorySeries, onServer: Set<string>, days = LOCAL_DAYS): HistorySeries {
  const cutoff = daysAgoIso(days);
  const out: HistorySeries = {};
  for (const [code, pts] of Object.entries(s)) {
    const kept = pts.filter((p) => p.d >= cutoff || !onServer.has(pointKey(code, p.d)));
    if (kept.length) out[code] = kept;
  }
  return out;
}

/** Every point in a series, as pointKeys. */
export function pointKeys(s: HistorySeries): Set<string> {
  const keys = new Set<string>();
  for (const [code, pts] of Object.entries(s)) for (const p of pts) keys.add(pointKey(code, p.d));
  return keys;
}

/** First and last day of each calendar month from `first` to `last`, inclusive. */
export function monthSpans(first: string, last: string): [string, string][] {
  const spans: [string, string][] = [];
  let y = Number(first.slice(0, 4)), m = Number(first.slice(5, 7));
  const endY = Number(last.slice(0, 4)), endM = Number(last.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mm = String(m).padStart(2, "0");
    spans.push([`${y}-${mm}-01`, `${y}-${mm}-${String(days).padStart(2, "0")}`]);
    if (++m > 12) { m = 1; y++; }
  }
  return spans;
}

export interface ServerHistory {
  configured: boolean;
  data: HistorySeries;
  /** Every month arrived. Only then may the browser copy drop old points or
   *  the client re-send what the server seems to lack. */
  complete: boolean;
}

/**
 * The server's whole history, one month per request: one response for the
 * whole table would pass Vercel's 4.5 MB limit in 2027 (app/api/history). Null
 * when the server cannot be reached at all.
 */
export async function fetchServerHistory(): Promise<ServerHistory | null> {
  try {
    const res = await fetch("/api/history?range=1");
    if (!res.ok) return null;
    const span = await res.json() as { configured: boolean; first?: string | null; last?: string | null };
    if (!span.configured) return { configured: false, data: {}, complete: false };
    if (!span.first || !span.last) return { configured: true, data: {}, complete: true };
    const pages = await Promise.all(monthSpans(span.first, span.last).map(([from, to]) =>
      fetch(`/api/history?from=${from}&to=${to}`)
        .then((r) => (r.ok ? r.json() as Promise<{ configured: boolean; data?: HistorySeries }> : null))
        .catch(() => null)));
    let data: HistorySeries = {};
    let complete = true;
    for (const page of pages) {
      if (!page || !page.configured) { complete = false; continue; }
      data = mergeSeries(data, page.data ?? {});
    }
    return { configured: true, data, complete };
  } catch {
    return null;
  }
}

export function loadLocalHistory(): StoredHistory | null {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredHistory;
    return parsed?.data ? parsed : null;
  } catch { return null; }
}

/**
 * Write the browser copy. With `onServer` (the points the server is known to
 * hold) it keeps only the last LOCAL_DAYS days of those; without it — the
 * server not reached this visit — nothing is dropped by age, because nothing
 * here is known to be safe elsewhere.
 */
export function saveLocalHistory(data: HistorySeries, onServer?: Set<string> | null): StoredHistory | null {
  const kept = onServer ? recentOnly(data, onServer) : data;
  const stored: StoredHistory = { updated: new Date().toISOString(), data: trimSeries(kept) };
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Quota exceeded — drop the oldest half rather than losing the feature.
    try {
      const halved = trimSeries(kept, Math.floor(MAX_LOCAL_POINTS / 2));
      localStorage.setItem(HISTORY_STORAGE_KEY,
        JSON.stringify({ updated: stored.updated, data: halved }));
      return { updated: stored.updated, data: halved };
    } catch { return null; }
  }
  return stored;
}
