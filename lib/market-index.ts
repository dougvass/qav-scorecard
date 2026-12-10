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
 *   the ETF list       the "ETFs" tab: new funds join the ETF & LIC ranker
 *                      with the fee printed there, and are set aside from the
 *                      scorecard like the bundled ones. A bundled fund KEEPS
 *                      its bundled fee: the tab is not the fresher source
 *                      (in December 2026 it still showed VEU at 0.08% against
 *                      the 0.04% the bundle holds), so it only fills a fee
 *                      the bundle lacks.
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
 * The code a line belongs to. Through a consolidation or a change of domicile
 * a company's shares trade for a few weeks under a temporary line — XXX becomes
 * XXXDA, "… Ordinary Deferred Settlement" — and then return to XXX. It is the
 * same company throughout. Read as plain codes, XXX looks delisted in one
 * month's list and newly listed in the next: seven of the 59 "no longer
 * listed" between August and December 2026 were this (DDT, MEM, OMG, PWN, TTT,
 * VHL, WZR), two of them stocks with Phase 2 data on file.
 */
export function listingCode(code: string, company?: MarketCompany): string {
  const m = /^([A-Z0-9]{3})D[A-Z]$/.exec(code);
  if (!m || !company) return code;
  return /deferred settlement/i.test(company.n) && !/option/i.test(company.n) ? m[1] : code;
}

/** Every company in a list, by the code it belongs to. */
export function listingCodes(companies: Record<string, MarketCompany>): Set<string> {
  return new Set(Object.keys(companies).map((c) => listingCode(c, companies[c])));
}

/**
 * The company list against the one before it.
 *
 * A re-upload of the same workbook (same date) keeps the comparison it already
 * had: comparing a list with itself would wipe the "new since" answer the
 * moment the file was uploaded a second time. An OLDER list never gets this
 * far — see isOlderList.
 */
export function marketChanges(previous: StoredMarket | null, next: MarketData): MarketChanges | null {
  if (!previous) return null;
  if (previous.asOf && next.asOf && previous.asOf === next.asOf) return previous.changes;
  const before = previous.companies;
  const after = next.companies;
  // By the company a line belongs to, so a share passing through its
  // deferred-settlement line is neither "gone" nor, a month later, "new".
  const wasListed = listingCodes(before);
  const isListed = listingCodes(after);
  return {
    since: previous.asOf,
    added: Object.keys(after).filter((c) => !(c in before) && !wasListed.has(listingCode(c, after[c]))).sort(),
    removed: Object.keys(before).filter((c) => !(c in after) && !isListed.has(listingCode(c, before[c]))).sort(),
  };
}

/**
 * Is this list older than the one already stored?
 *
 * An older list must not replace a newer one, and the case is not exotic: the
 * Phase 2 master carries the Market Index list it was BUILT on, months old,
 * and is the file uploaded most often. Stored blindly it would put the company
 * list back to that date, turn the comparison round (the stocks that had left
 * the market shown as "new", the new listings as "no longer listed"), and
 * bring delisted funds back onto the ETF ranker. A list with no date at all is
 * treated as older than any dated one.
 */
export function isOlderList(read: MarketData, stored: StoredMarket | null): boolean {
  if (!stored?.asOf) return false;
  return !read.asOf || read.asOf < stored.asOf;
}
