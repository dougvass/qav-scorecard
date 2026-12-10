/**
 * Read the company list and the ETF list out of a Market Index workbook.
 * SERVER-ONLY (the spreadsheet library). What the result is for is in
 * lib/market-index.ts.
 *
 * The same code reads the raw download and the Phase 2 master: the master is
 * the download with three columns inserted, and every column here is found by
 * its header text, not its position.
 */
import * as XLSX from "xlsx";
import { MarketCompany, MarketData, MarketEtf } from "@/lib/market-index";

const COMPANY_SHEET = "All ASX Listed Companies";
const ETF_SHEET = "ETFs";
const COVER_SHEET = "Market Index";
/** A workbook with fewer lines than this is not the Market Index list. */
const MIN_COMPANIES = 500;

function text(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

function isoDate(v: unknown): string | null {
  // cellDates gives a Date at midnight in the server's zone; Vercel runs in
  // UTC, and adding half a day keeps the calendar day right anywhere else.
  if (v instanceof Date && !isNaN(v.getTime())) return new Date(v.getTime() + 12 * 3_600_000).toISOString().slice(0, 10);
  return null;
}

function rowsOf(sheet: XLSX.WorkSheet | undefined): unknown[][] {
  if (!sheet?.["!ref"]) return [];
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, blankrows: false, defval: null });
}

export function parseMarket(wb: XLSX.WorkBook): MarketData | null {
  const sheet = wb.Sheets[COMPANY_SHEET];
  if (!sheet?.["!ref"]) return null;
  // Blank rows kept, so that a row's place in this array is its place on the
  // sheet: the test for "is this Market Index's own row" below looks a cell up
  // by its address.
  const origin = XLSX.utils.decode_range(sheet["!ref"]).s;
  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, blankrows: true, defval: null });
  if (!rows.length) return null;

  // The header row is the one carrying both "Code" and "Company".
  let header = -1;
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const cells = (rows[i] ?? []).map((c) => text(c).toLowerCase());
    if (cells.includes("code") && cells.includes("company")) { header = i; break; }
  }
  if (header < 0) return null;
  const heads = (rows[header] ?? []).map((c) => text(c).toLowerCase());
  const iCode = heads.indexOf("code");
  const iName = heads.indexOf("company");
  const iSub = heads.indexOf("sub-industry");
  const iCap = heads.findIndex((h) => h.startsWith("market cap"));
  const iLink = heads.findIndex((h) => h.startsWith("link"));

  // The Phase 2 master has rows Market Index never printed: a stock with
  // Phase 2 data that the list does not carry (delisted, renamed, or on a
  // temporary line) is given a row of its own so its data has somewhere to
  // live. Such a row is a code, a name and three scores. Read as part of the
  // list it would make a delisted company "listed" — and two delisted funds
  // came back onto the ETF ranker that way. What tells them apart is the first
  // column: every row Market Index prints has its "Link to Page" formula
  // there, and an added row has nothing. (Not the price: eight genuine rows in
  // the December 2026 download have no price.) A formula the master's writer
  // saved without its value still counts — the cell is there.
  const printedByMarketIndex = (rowIndex: number): boolean => {
    if (iLink < 0) return true;
    const cell = sheet[XLSX.utils.encode_cell({ r: origin.r + rowIndex, c: origin.c + iLink })] as XLSX.CellObject | undefined;
    return !!cell && (!!cell.f || (cell.v !== undefined && cell.v !== null && String(cell.v).trim() !== ""));
  };

  // The workbook's date. It is typed once, on the cover sheet; every other
  // tab shows it with a FORMULA pointing there. In a download saved by Excel
  // the formula carries its value, but the Phase 2 master is written by a
  // tool that keeps formulas and drops their values, so the banner on this
  // sheet reads as empty there. Hence the cover sheet first.
  const firstDate = (grid: unknown[][], upTo: number): string | null => {
    for (let i = 0; i < Math.min(grid.length, upTo); i++) {
      for (const c of grid[i] ?? []) { const d = isoDate(c); if (d) return d; }
    }
    return null;
  };
  const asOf = firstDate(rowsOf(wb.Sheets[COVER_SHEET]), 12) ?? firstDate(rows, header);

  const companies: Record<string, MarketCompany> = {};
  for (let i = header + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const code = text(r[iCode]).toUpperCase();
    if (!/^[A-Z0-9]{2,6}$/.test(code) || code in companies) continue;
    if (!printedByMarketIndex(i)) continue;
    const entry: MarketCompany = { n: text(r[iName]) };
    const sub = iSub >= 0 ? text(r[iSub]) : "";
    if (sub && sub.toUpperCase() !== "N/A") entry.s = sub;
    const cap = iCap >= 0 ? r[iCap] : null;
    if (typeof cap === "number" && isFinite(cap) && cap > 0) entry.m = Math.round(cap);
    companies[code] = entry;
  }
  if (Object.keys(companies).length < MIN_COMPANIES) return null;

  // The ETF tab is a run of sections, each a small table of
  // "ETF | Ticker | Mngt Fee | Benchmark | Description". Two things make it
  // untidy. The banner beside the tables has words in the ticker column
  // ("USA", "EUROPE"), and Market Index keeps funds that have since been
  // delisted — so a row counts only if its ticker is on the company list of
  // the same workbook. And a few rows have the fee one column along, or
  // written as words, so the fee is looked for rather than assumed.
  //
  // Being on the company list is not enough by itself: "ASIA" and "GOLD" are
  // real fund codes AND words in the banner and in a section heading
  // ("COMMODITIES | Gold"), and read that way they arrived as funds with the
  // wrong name and no fee, shutting out their real rows further down. So a
  // row counts only once the first table heading has been passed, and only if
  // it has something in the fee, benchmark or description columns — which a
  // section heading never does.
  const etfs: MarketEtf[] = [];
  const seen = new Set<string>();
  let inTables = false;
  for (const r of rowsOf(wb.Sheets[ETF_SHEET])) {
    const name = text(r[0]);
    const code = text(r[1]).toUpperCase();
    if (name.toLowerCase() === "etf" && code === "TICKER") { inTables = true; continue; }
    if (!inTables || !text(r[2]) && !text(r[3]) && !text(r[4])) continue;
    if (!name || !/^[A-Z0-9]{3,6}$/.test(code) || seen.has(code) || !(code in companies)) continue;
    let mer: number | null = null;
    for (const c of [r[2], r[3], r[4]]) {
      if (typeof c === "number" && isFinite(c) && c >= 0 && c < 0.2) { mer = Math.round(c * 1_000_000) / 10_000; break; }
      const m = /^(\d+(?:\.\d+)?)\s*%/.exec(text(c));
      if (m) { mer = parseFloat(m[1]); break; }
    }
    seen.add(code);
    etfs.push({ code, name, mer });
  }

  return { asOf, companies, etfs };
}
