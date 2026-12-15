/**
 * Fund distributions from STOCK DOCTOR, for the ETF & LIC page's income check.
 * CLIENT-ONLY: it reads and writes localStorage.
 *
 * WHY NOT YAHOO. On 2026-12-15 Doug asked for a check that scores a fund 1
 * when its income beats his borrowing cost, the way the stock checklist does.
 * Measuring it on Yahoo's distribution history turned up a fault in Yahoo:
 * many ASX funds' period-end distribution is recorded TWICE, on 30 June and
 * again on 1 July (MICH on every half-year: 30 Dec and 1 Jan too). That doubled
 * 19 funds' yields: LNAS read 81% for 57%, MCCL 32% for 19%, MICH 25% for
 * 13%. A merge rule ("two payments within N days are one") got close, but it
 * was a guess with a number in it, and Stock Doctor showed where it went wrong:
 * JPHQ paid two real distributions four days apart, and Yahoo also has entries
 * that are simply not there (HYLD, QMAX and UMAX on 29 Oct 2026) and is missing
 * others (JPHQ's October and November 2026). Doug: "Should we just use SD and
 * remove a random merge rule". So the history comes from Stock Doctor.
 *
 * WHERE IT COMES FROM. Stock Doctor's dividend page for a code loads its table
 * from `/Dividends/Details/<CODE>`. That is a plain request in his signed-in
 * session, about half a second each: one row per payment, with its period, its
 * type (Interim, Final, SpecialCash), ex-date, payment date and cents per unit.
 * The bookmarklet (lib/sd-bridge.ts) reads it for every fund when this page
 * asks, and posts the rows back. Nothing is fetched by this site's server: it
 * is his subscriber data, kept in his browser and synced behind the passcode
 * like the rest of the Stock Doctor stores.
 *
 * TWO THINGS DONE TO THE ROWS, both to agree with Stock Doctor's own figures:
 *
 *   - SPECIALS ARE LEFT OUT. Stock Doctor's "Div Yield (%)" does not count a
 *     SpecialCash payment: AFI's 4.70% on 12 Dec 2026 is its ordinary 33.25c
 *     over $7.07, not the 40.75c that includes a 7.5c special. That is also
 *     why Stock Doctor shows NO yield for the Cordish Dixon funds (CD1, CD2,
 *     CD3), BHD and GFL: everything they pay is a special, mostly capital being
 *     handed back as they wind up. The income check measures what Stock Doctor
 *     calls yield, so it leaves specials out too.
 *   - EXACT COPIES ARE DROPPED. Stock Doctor has a few rows of its own listed
 *     twice — VAE's 15.45c ex 1 Apr 2025, CD1's 13.5c ex 29 Jan 2025, IMLC's
 *     two 2024 payments — same ex-date, same type, same amount. Yahoo has each
 *     once. Two rows are one payment only when ALL THREE match; PCI's 0.57c
 *     and 1.15c on the same date are two payments and both are kept (Stock
 *     Doctor's own 7.87% yield for PCI counts both).
 */

import { setSynced } from "./server-store";

export const SD_DISTRIBUTIONS_KEY = "qav_sd_distributions_v1";

/** One payment: ex-date (YYYY-MM-DD), cents per unit, Stock Doctor's type. */
export type DistRow = [string, number, string];

export interface StoredSdDistributions {
  /** When the latest batch finished (ISO). */
  readAt: string;
  /** Every fund Stock Doctor answered for, with its payments over the last
   *  four years (an empty list: a fund that paid nothing in that time). */
  data: Record<string, DistRow[]>;
  /** When each fund was last read (ISO) — including one Stock Doctor showed no
   *  distribution table for, which is in `at` but not in `data`. Stock Doctor
   *  limits requests to about 150 in ten minutes, so the funds are read in
   *  batches of 100, never-read first and then the oldest; this says which. */
  at: Record<string, string>;
}

function isRow(r: unknown): r is DistRow {
  return Array.isArray(r) && r.length >= 3 &&
    typeof r[0] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r[0]) &&
    typeof r[1] === "number" && isFinite(r[1]) &&
    typeof r[2] === "string";
}

/** Keep only well-formed rows; a code whose list is not an array is dropped. */
export function cleanData(raw: unknown): Record<string, DistRow[]> {
  const out: Record<string, DistRow[]> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [code, rows] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Z0-9]{2,6}$/.test(code) || !Array.isArray(rows)) continue;
    out[code] = rows.filter(isRow).map((r) => [r[0], r[1], r[2]] as DistRow);
  }
  return out;
}

/** Keep only codes with an ISO-ish time. */
export function cleanAt(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [code, t] of Object.entries(raw as Record<string, unknown>)) {
    if (/^[A-Z0-9]{2,6}$/.test(code) && typeof t === "string" && !isNaN(Date.parse(t))) out[code] = t;
  }
  return out;
}

export function loadSdDistributions(): StoredSdDistributions | null {
  try {
    const raw = localStorage.getItem(SD_DISTRIBUTIONS_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<StoredSdDistributions>;
    if (!p || typeof p.readAt !== "string") return null;
    const data = cleanData(p.data);
    // A store from before `at` existed: every fund in it was read at readAt.
    const at = p.at ? cleanAt(p.at) : Object.fromEntries(Object.keys(data).map((c) => [c, p.readAt as string]));
    return { readAt: p.readAt, data, at };
  } catch {
    return null;   // unreadable is the same as absent
  }
}

/** False when the browser refused it (storage full). */
export function saveSdDistributions(s: StoredSdDistributions): boolean {
  return setSynced(SD_DISTRIBUTIONS_KEY, JSON.stringify(s));
}

/** The payments Stock Doctor counts as yield: no specials, no exact copies. */
export function ordinaryPayments(rows: DistRow[]): DistRow[] {
  const seen = new Set<string>();
  const out: DistRow[] = [];
  for (const r of rows) {
    if (/special/i.test(r[2])) continue;
    const key = `${r[0]}|${r[2]}|${r[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

const YEAR_MS = 365 * 24 * 3600 * 1000;

/**
 * The yield in each of the last three years, as it stood at the end of that
 * year: the ordinary payments that went ex in the 12 months to that point,
 * over the unit price then. `prices` is [now, a year ago, two years ago] —
 * the RAW price, what a unit cost at the time, not the dividend-adjusted one.
 * `asOf` is when "now" is (the ranking run). Percent; null where the price is
 * missing.
 */
export function yearlyYields(
  rows: DistRow[],
  asOf: number,
  prices: [number | null, number | null, number | null],
): [number | null, number | null, number | null] {
  const paid = ordinaryPayments(rows);
  const year = (k: number): number | null => {
    const p = prices[k];
    if (p == null || !(p > 0)) return null;
    const hi = asOf - k * YEAR_MS, lo = hi - YEAR_MS;
    let cents = 0;
    for (const [d, c] of paid) {
      const t = Date.parse(d + "T00:00:00Z");
      if (t > lo && t <= hi) cents += c;
    }
    return (cents / 100 / p) * 100;
  };
  return [year(0), year(1), year(2)];
}

// ── From the whole-market export (added 2026-12-16) ─────────────────────────
//
// Reading every fund's distribution page costs one Stock Doctor request each,
// and Stock Doctor allows about 150 in ten minutes, so a full read took hours
// of 40-fund batches. Doug, 16 Dec 2026, on finding the export carries enough
// to rebuild three years in ONE request: "Yes, build it".
//
// Stock Doctor's export has no past-year DPS columns, but it has today's DPS
// and its growth over one and two years, and those give all three years:
//   - "DPS (c)" is the last twelve months' ordinary distributions, specials
//     left out ("Special DPS" is separate) — the same as the page reads:
//     MICH 40.66c, AFI 33.25c to the cent.
//   - "DPS Gth 1yr (%)" is this year on last year, so last year = DPS / (1+g1).
//   - "DPS Gth 2yr (%)" is a PER-YEAR compound rate over two years, so the
//     year before = DPS / (1+g2)^2. Found by matching the page reads to the
//     cent: MICH 40.66 / 1.8746^2 = 11.57c, the 11.57c its page shows; AFI,
//     MAET, MCGG, GLOB, NNUK and AGX1 the same.
// Against 249 funds already page-read (16 Dec 2026) the income check came out
// the same for all 178 that both could assess; 8 pass either way.
//
// Where the two disagree on a year it is a matter of definition, not a fault:
//   - Stock Doctor counts a distribution once it is DECLARED; the page reads
//     count it once its ex-date has passed. ARG: 48.5c against 38.5c, the
//     difference a 10c interim going ex on 8 Jan 2027.
//   - Stock Doctor's DPS assumes a payment frequency, and for a few funds it
//     is wrong. SPY pays quarterly; Stock Doctor adds only its last two
//     payments (229.08 + 229.82 = 458.9c) against the 911c the four come to.
//   - Monthly and quarterly payers whose payment falls either side of a year
//     boundary.
// The export is used wherever it can rebuild the three years, because it is
// fresh at every bookmark click and the same for every fund; the distribution
// pages are read only for the funds it cannot cover.

/** A fund's dividend columns from the whole-market export. Null: blank. */
export interface ExportDividends {
  dps: number | null;
  special: number | null;
  g1: number | null;
  g2: number | null;
}

/** The export's headers for those columns, as Stock Doctor writes them. */
export const EXPORT_DIVIDEND_COLUMNS = {
  dps: "DPS (c)",
  special: "Special DPS (¢)",
  g1: "DPS Gth 1yr (%)",
  g2: "DPS Gth 2yr (%)",
} as const;

/**
 * The last three years' ordinary distributions in cents — [this year, last
 * year, the year before] — rebuilt from the export. Null when they cannot be:
 * a blank DPS or growth (Stock Doctor leaves growth blank when there is no
 * earlier year to grow from, or it was zero), or a growth of -100% (nothing
 * paid now, so the earlier years cannot be worked back).
 */
export function exportYears(d: ExportDividends | undefined): [number, number, number] | null {
  if (!d || d.dps == null || d.g1 == null || d.g2 == null) return null;
  const f1 = 1 + d.g1 / 100, f2 = 1 + d.g2 / 100;
  if (!(f1 > 0) || !(f2 > 0)) return null;
  return [d.dps, d.dps / f1, d.dps / (f2 * f2)];
}

/** Each year's cents over the unit price then, in percent; null where the
 *  price is missing. The counterpart of `yearlyYields` for `exportYears`. */
export function yieldsFromCents(
  cents: [number, number, number],
  prices: [number | null, number | null, number | null],
): [number | null, number | null, number | null] {
  const y = (k: 0 | 1 | 2): number | null => {
    const p = prices[k];
    return p == null || !(p > 0) ? null : (cents[k] / 100 / p) * 100;
  };
  return [y(0), y(1), y(2)];
}
