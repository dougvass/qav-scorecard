/**
 * Reference data taken from a Market Index ASX workbook: who is listed, and the
 * ETF list with its fees. Pure types and helpers — no storage, no spreadsheet
 * library — so both the upload route and the browser can import it.
 *
 * Doug, 2026-12-10: "I would like to be able to upload the Market Index
 * spreadsheet occasionally to update history, new stocks on the market and
 * other data."
 *
 * The monthly Market Index download (asx-workbook-YYYYMMDD.xlsx) is the base
 * the Phase 2 master workbook was built on, and the place the ETF list in
 * lib/etfs.ts originally came from. Until now refreshing either meant a code
 * change. An upload of the workbook — the raw download, or the master, which
 * is the same workbook with three columns added — now refreshes what the site
 * takes from it:
 *
 *   the company list   every line on "All ASX Listed Companies": code, name,
 *                      sub-industry, market cap. It names a holding the Stock
 *                      Doctor export does not carry, and comparing one upload
 *                      with the last gives the stocks NEW to the market — the
 *                      ones worth checking are in the Stock Doctor filter —
 *                      and the ones that have left it.
 *   the ETF list       the "ETFs" tab: new funds join the ETF & LIC ranker and
 *                      are set aside from the scorecard like the bundled ones,
 *                      and a fee that has changed is picked up.
 *
 * A raw download carries no Phase 2 data, so uploading one leaves the stored
 * PE Hi/Lo and Equity scores exactly as they were.
 *
 * WHAT IT DOES NOT TAKE. The Commodities tab: every commodity it carries has
 * come from the World Bank's monthly sheet since October 2026, which is
 * fresher. The price-performance, dividend and Top 500 tabs: the scorecard has
 * its own sources for those (Stock Doctor and Yahoo).
 */

export const MARKET_STORAGE_KEY = "qav_market_v1";

export interface MarketCompany {
  /** Company name as Market Index prints it. */
  n: string;
  /** Sub-industry, when it has one. */
  s?: string;
  /** Market capitalisation in dollars, when it has one. */
  m?: number;
}

export interface MarketEtf {
  code: string;
  name: string;
  /** Management fee, percent a year; null when the sheet has none. */
  mer: number | null;
}

/** What the upload route reads out of the workbook. */
export interface MarketData {
  /** The workbook's own date, ISO yyyy-mm-dd. */
  asOf: string | null;
  companies: Record<string, MarketCompany>;
  etfs: MarketEtf[];
}

/** What changed in the company list between two uploads. */
export interface MarketChanges {
  /** The date of the list this one was compared with. */
  since: string | null;
  added: string[];
  removed: string[];
}

export interface StoredMarket extends MarketData {
  /** ISO time of the upload. */
  timestamp: string;
  /** The file it came from. */
  source: string;
  /** Against the previous upload; null on the first one. */
  changes: MarketChanges | null;
}

/**
 * A three-character code is an ordinary share. Market Index lists every ASX
 * LINE — options, rights, preference shares, funds — and those carry longer
 * codes, so this is what separates "a new company" from "a new option series".
 */
export function isOrdinaryCode(code: string): boolean {
  return /^[A-Z0-9]{3}$/.test(code);
}

/**
 * The company list against the one before it.
 *
 * A re-upload of the same workbook (same date) keeps the comparison it already
 * had: comparing a list with itself would wipe the "new since" answer the
 * moment the file was uploaded a second time. An OLDER workbook than the one
 * stored is compared too, but the result reads backwards, so the caller shows
 * the two dates.
 */
export function marketChanges(previous: StoredMarket | null, next: MarketData): MarketChanges | null {
  if (!previous) return null;
  if (previous.asOf && next.asOf && previous.asOf === next.asOf) return previous.changes;
  const before = previous.companies;
  const after = next.companies;
  return {
    since: previous.asOf,
    added: Object.keys(after).filter((c) => !(c in before)).sort(),
    removed: Object.keys(before).filter((c) => !(c in after)).sort(),
  };
}
