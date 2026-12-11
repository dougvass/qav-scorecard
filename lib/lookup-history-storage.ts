/**
 * PE and equity history read from Stock Doctor for ONE company, on request
 * from the lookup popup ("Read history"). CLIENT-ONLY for the storage half;
 * the scoring half is pure.
 *
 * Doug, 2026-12-12: a "Read history" button in the popup, to fill PE Hi/Lo and
 * Equity Increasing for a company the Phase 2 workbook does not hold.
 *
 * The figures are the ones the Phase 2 scrape collects (tools/sd_scrape_harness.js),
 * read by the same code in the bookmarklet (lib/sd-bridge.ts): the eight
 * periods before "Current" on the financials page's PE row, the last eight on
 * its Equity row, and the Current PE. They are turned into a Phase 2 entry by
 * the workbook's own rules (`toPhase2Entry` below), so a company read here and
 * the same company merged into the workbook score the same.
 *
 * LOOKUP ONLY. These never reach the scorecard or the workbook: the page passes
 * them to the popup and nowhere else. A company that matters for the list is
 * collected into the workbook the usual way.
 */

import { setSynced } from "./server-store";
import type { Phase2Entry } from "./phase2-storage";

export const LOOKUP_HISTORY_STORAGE_KEY = "qav_lookup_history_v1";

/** One period: its label as Stock Doctor prints it ("Jun 26 (A)") and the figure. */
export type PeriodValue = [string, number | null];

export interface HistoryRead {
  /** ISO time it was read. */
  readAt: string;
  /** Up to eight reported periods, oldest first, "Current" excluded. */
  pe: PeriodValue[];
  /** Up to eight reported periods, oldest first. */
  eq: PeriodValue[];
  /** The Current column of the PE row — equals the export's PE. */
  peCurrent: number | null;
}

export interface StoredLookupHistory {
  /** ISO time of the newest read — what sync compares. */
  timestamp: string;
  data: Record<string, HistoryRead>;
}

const LABEL = /^([A-Z][a-z]{2}) (\d{2}) \((A|I)\)$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Jun 26 (A)" -> "2026-06-30", the balance date at the end of that month;
 *  null for anything that is not a reported period. */
export function periodEnd(label: string): string | null {
  const m = LABEL.exec(String(label).trim());
  if (!m) return null;
  const mo = MONTHS.indexOf(m[1]);
  if (mo < 0) return null;
  const y = 2000 + Number(m[2]);
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return `${y}-${String(mo + 1).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
}

/** Half-years held on a workbook history row. */
const SLOTS = 6;

const isNum = (v: unknown): v is number => typeof v === "number" && isFinite(v);

/**
 * Equity Increasing, PERIOD TO PERIOD over the last six reported half-years —
 * a line-for-line port of `eq_score` in tools/phase2_rules.py, which is the
 * one definition the workbook tools share. Doug, 2026-12-11: "from reporting
 * period to reporting period is the business increasing equity."
 *
 * 1 when every figure is above the one before it (blanks skipped), 0 as soon
 * as one step is flat or down, null with fewer than two figures.
 */
export function equityScore(eq: PeriodValue[]): number | null {
  const vals = eq.slice(-SLOTS).map(([, v]) => v).filter(isNum);
  if (vals.length < 2) return null;
  return vals.every((v, i) => i === 0 || vals[i - 1] < v) ? 1 : 0;
}

/**
 * The Phase 2 entry this read amounts to — what merge_scrape.py would write
 * for the same page:
 *   - `peHistory`: the figures of the six most recent reported PE periods
 *     (the workbook stores six; blanks dropped as its parser drops them).
 *     PE Hi/Lo itself is scored LIVE from these against today's PE by the
 *     page's own enrichWithPhase2, as for every workbook row, so the stored
 *     score is left null.
 *   - `S_equity_inc`: equityScore above.
 *   - `lastPeriod`: the balance date of the newest Equity period (or PE, if
 *     the page had no Equity row) — the workbook's "Last Reported".
 */
export function toPhase2Entry(r: HistoryRead): Phase2Entry {
  const reported = (rows: PeriodValue[]) => rows.filter(([l]) => periodEnd(l) !== null);
  const pe = reported(r.pe);
  const eq = reported(r.eq);
  const newest = eq.length ? eq[eq.length - 1][0] : pe.length ? pe[pe.length - 1][0] : null;
  return {
    S_pe_hi_lo: null,
    S_equity_inc: equityScore(eq),
    peHistory: pe.slice(-SLOTS).map(([, v]) => v).filter(isNum),
    lastPeriod: newest ? periodEnd(newest) : null,
  };
}

/** A message from the bookmarklet, checked field by field — it crosses from
 *  another site, so nothing in it is trusted until it has the right shape. */
export function parseHistoryPayload(d: unknown): { code: string; read: HistoryRead } | { code: string; error: string } | null {
  const m = d as { code?: unknown; pe?: unknown; eq?: unknown; peCurrent?: unknown; error?: unknown } | null;
  if (!m || typeof m.code !== "string" || !/^[A-Z0-9]{2,6}$/.test(m.code)) return null;
  if (typeof m.error === "string" && m.error) return { code: m.code, error: m.error.slice(0, 300) };
  const rows = (x: unknown): PeriodValue[] | null => {
    if (!Array.isArray(x) || x.length > 12) return null;
    const out: PeriodValue[] = [];
    for (const p of x) {
      if (!Array.isArray(p) || typeof p[0] !== "string" || p[0].length > 20) return null;
      if (p[1] !== null && !isNum(p[1])) return null;
      out.push([p[0], p[1] as number | null]);
    }
    return out;
  };
  const pe = rows(m.pe), eq = rows(m.eq);
  if (!pe || !eq) return null;
  if (!pe.length && !eq.length) return { code: m.code, error: "Stock Doctor's page had no PE or Equity rows for it." };
  const peCurrent = m.peCurrent === null || m.peCurrent === undefined ? null : isNum(m.peCurrent) ? m.peCurrent : null;
  return { code: m.code, read: { readAt: new Date().toISOString(), pe, eq, peCurrent } };
}

export function loadLookupHistory(): StoredLookupHistory | null {
  try {
    const raw = localStorage.getItem(LOOKUP_HISTORY_STORAGE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<StoredLookupHistory>;
    return p && typeof p.data === "object" && p.data !== null
      ? { timestamp: p.timestamp ?? "", data: p.data as Record<string, HistoryRead> }
      : null;
  } catch {
    return null;
  }
}

/** Add one read; returns the new store, or null if the browser refused it. */
export function saveLookupHistoryRead(code: string, read: HistoryRead): StoredLookupHistory | null {
  const cur = loadLookupHistory();
  const next: StoredLookupHistory = {
    timestamp: read.readAt,
    data: { ...(cur?.data ?? {}), [code]: read },
  };
  return setSynced(LOOKUP_HISTORY_STORAGE_KEY, JSON.stringify(next)) ? next : null;
}
