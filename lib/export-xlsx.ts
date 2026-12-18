/**
 * The buy list and the scorecard as an Excel workbook. CLIENT-ONLY.
 *
 * Doug, 2026-12-10: "It would also be useful to have an excel downloadable
 * export of the buy list or scorecard."
 *
 * One file, three sheets: the buy list (QAV of 10 or more, in rank order), the
 * whole scorecard, and a notes sheet saying when it was made and from which
 * Stock Doctor export. Each stock is a row carrying what the table shows plus
 * every score column, so the workbook is a full record of how each QAV was
 * reached and can be re-sorted and filtered in Excel.
 *
 * WHAT IS WRITTEN. Numbers as numbers, never as text, so Excel can sort and
 * sum them; percentages as fractions with a percent format; a score that was
 * not assessed as an EMPTY cell, not a zero, because in this method "not
 * scored" and "scored nought" are different things.
 *
 * The spreadsheet library is imported when the button is pressed, not with
 * the page: it is several hundred kilobytes that most visits never need.
 */
import { ScoredStock, SCORE_COL_META } from "./types";
import { isJosephineDip, StoredSentiments } from "./sentiment-storage";
import { RedFlagEntry, redFlagSummary } from "./redflags";
import { IndexMembership, tierOf, pendingFor, pendingText } from "./index-membership";

export interface ExportInput {
  buyList: ScoredStock[];
  all: ScoredStock[];
  held: Set<string>;
  redFlags: Record<string, RedFlagEntry>;
  /** Sentiments set by hand on the scorecard. */
  overrides: StoredSentiments;
  /** The Stock Doctor export on screen, and when it was loaded. */
  csvName: string | null;
  csvLoadedAt: string | null;
  cashRate: number;
  iv1Rate: number;
  borrowingRate: number;
  /** S&P/ASX index membership; null if it had not loaded. */
  indexMembership?: IndexMembership | null;
}

type Cell = string | number | null;

interface Column {
  header: string;
  width: number;
  /** Excel number format; omitted for text. */
  format?: string;
  value: (s: ScoredStock, rank: number, x: ExportInput) => Cell;
}

function num(v: unknown): number | null {
  return typeof v === "number" && isFinite(v) ? v : null;
}

/** A percentage held as "12.5" becomes the fraction Excel's % format expects. */
function pct(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : n / 100;
}

function extra(s: ScoredStock, key: string): unknown {
  return (s as Record<string, unknown>)[key];
}

function sentiment(s: ScoredStock): string {
  const v = s.S_sentiment_long;
  if (v === 2) return "Bullish";
  if (v === -1) return "Bearish";
  if (v === 0) return isJosephineDip(s) ? "Josephine" : "Watch";
  return "";
}

/**
 * Why the sentiment is what it is, where something other than the stock's own
 * lines decided it. A sentiment set by hand wins over the commodity rule and
 * the falling-knife gate on the scorecard, so it has to win here: otherwise a
 * stock he has set to Bullish is exported as "Bullish — Iron Ore is a sell".
 */
function sentimentNote(s: ScoredStock, x: ExportInput): string {
  if (x.overrides[s.Code] !== undefined) return "set by hand";
  if (extra(s, "_commoditySell")) return `${String(extra(s, "_commodity") ?? "Commodity")} is a sell`;
  if (s.S_sentiment_long === -1 && extra(s, "_fallingKnife")) return String(extra(s, "_knifeNote") ?? "falling knife");
  return "";
}

const COLUMNS: Column[] = [
  { header: "#", width: 5, format: "0", value: (_s, rank) => rank },
  { header: "Code", width: 8, value: (s) => s.Code },
  { header: "Company", width: 34, value: (s) => s.Name },
  { header: "Sector", width: 30, value: (s) => String(s["Industry Group"] ?? "") },
  { header: "Price ($)", width: 10, format: "0.000", value: (s) => num(s["Share Price ($)"]) },
  { header: "QAV", width: 8, format: "0.00", value: (s) => num(s.QAV) },
  { header: "Quality", width: 9, format: "0.0%", value: (s) => num(s.Quality) },
  { header: "PCF", width: 8, format: "0.00", value: (s) => num(s.PCF) },
  { header: "Sentiment", width: 11, value: (s) => sentiment(s) },
  { header: "Sentiment note", width: 30, value: (s, _r, x) => sentimentNote(s, x) },
  { header: "Held", width: 6, value: (s, _r, x) => (x.held.has(s.Code) ? "Yes" : "") },
  { header: "IV1 ($)", width: 10, format: "0.00", value: (s) => num(s.IV1) },
  { header: "IV2 ($)", width: 10, format: "0.00", value: (s) => num(s.IV2) },
  { header: "ADT ($000)", width: 11, format: "#,##0", value: (s) => num(s["Avg Trade 3M ($000)"]) },
  { header: "Div yield", width: 10, format: "0.0%", value: (s) => pct(s["Div Yield (%)"]) },
  { header: "PE", width: 8, format: "0.00", value: (s) => num(s.PE) },
  { header: "Market cap ($M)", width: 14, format: "#,##0", value: (s) => num(s["Market Cap ($M)"]) },
  { header: "1Y total return", width: 13, format: "0.0%", value: (s) => pct(extra(s, "_tr1y")) },
  { header: "3Y total return", width: 13, format: "0.0%", value: (s) => pct(extra(s, "_tr3y")) },
  { header: "5Y total return", width: 13, format: "0.0%", value: (s) => pct(extra(s, "_tr5y")) },
  // Narrowest S&P/ASX index ("ASX 20" is also in the 50/100/200/300); empty
  // when the membership had not loaded, "None" when outside the ASX 300.
  { header: "Index", width: 9, value: (s, _r, x) => {
    if (!x.indexMembership) return "";
    const t = tierOf(x.indexMembership, s.Code);
    return t === null ? "None" : `ASX ${t}`;
  } },
  { header: "Index change", width: 24, value: (s, _r, x) => pendingFor(x.indexMembership ?? null, s.Code).map(pendingText).join("; ") },
  { header: "Last period", width: 12, value: (s) => String(extra(s, "_lastPeriod") ?? "").slice(0, 10) },
  // Numbers older than six months put a stock on hold until it reports.
  { header: "On hold (old numbers)", width: 11, value: (s) => (extra(s, "_staleData") ? "Yes" : "") },
  { header: "Red flags", width: 40, value: (s, _r, x) => redFlagSummary(x.redFlags[s.Code]).replace(/\n/g, "; ") },
  // No number format on the scores or their total: a Star Income stock scores
  // a half, and a whole-number format shows 0.5 as 1 and 1.5 as 2.
  { header: "Score total", width: 10, value: (s) => num(s.TotalScore) },
  { header: "Scores counted", width: 10, format: "0", value: (s) => num(s.Count) },
  // "score" on every heading: three of the tests share a name with a column
  // above (Sentiment, PCF, Div Yield), and two columns with one heading break
  // Excel's filters and anything that looks a column up by name.
  ...SCORE_COL_META.map((m): Column => ({
    header: `${m.label} score`,
    width: Math.max(9, m.label.length + 8),
    value: (s) => num(s[m.key]),
  })),
];

export async function exportScorecard(x: ExportInput): Promise<string> {
  const XLSX = await import("xlsx");

  const sheetOf = (stocks: ScoredStock[]) => {
    const aoa: Cell[][] = [COLUMNS.map((c) => c.header)];
    stocks.forEach((s, i) => aoa.push(COLUMNS.map((c) => c.value(s, i + 1, x))));
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    // Number formats, cell by cell: aoa_to_sheet gives every number "General".
    for (let r = 1; r < aoa.length; r++) {
      COLUMNS.forEach((c, col) => {
        if (!c.format) return;
        const cell = ws[XLSX.utils.encode_cell({ r, c: col })];
        if (cell && cell.t === "n") cell.z = c.format;
      });
    }
    ws["!cols"] = COLUMNS.map((c) => ({ wch: c.width }));
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(aoa.length - 1, 0), c: COLUMNS.length - 1 } }) };
    return ws;
  };

  const byQav = (a: ScoredStock, b: ScoredStock) => (b.QAV ?? -Infinity) - (a.QAV ?? -Infinity) || a.Code.localeCompare(b.Code);
  const buy = x.buyList.slice().sort(byQav);
  const all = x.all.slice().sort(byQav);

  const now = new Date();
  // The first cell is a marker as well as a title: the Phase 2 upload route
  // looks for it and refuses this file, which would otherwise pass for a
  // Phase 2 workbook. Change the two together.
  const notes: Cell[][] = [
    ["QAV scorecard export"],
    [],
    ["Exported", now.toLocaleString("en-AU", { timeZone: "Australia/Sydney" }) + " (Sydney time)"],
    ["Stock Doctor export", x.csvName ?? ""],
    ["Export loaded", x.csvLoadedAt ? new Date(x.csvLoadedAt).toLocaleString("en-AU", { timeZone: "Australia/Sydney" }) : ""],
    ["Stocks on the buy list", buy.length],
    ["Stocks scored", all.length],
    ["RBA cash rate (%)", x.cashRate],
    ["IV1 hurdle (%)", x.iv1Rate],
    ["Borrowing cost (%)", x.borrowingRate],
    [],
    ["Buy list", "Every stock with a QAV of 10 or more, highest first. A Bearish sentiment or a red flag does not remove a stock from this sheet: read those columns."],
    ["Scorecard", "Every stock scored, highest QAV first. ETFs, funds and listed investment companies are not scored and are not here."],
    ["QAV", "Quality divided by PCF, times 100."],
    ["Quality", "Score total divided by the number of scores counted."],
    ["Score columns", "One per test. An empty cell means the test was not assessed for that stock, which is different from a score of 0."],
    ["Total returns", "Price change plus dividends reinvested. Franking credits are not included."],
    ["Index", x.indexMembership
      ? `Narrowest S&P/ASX index (20, 50, 100, 200, 300), from the index funds' holdings of ${x.indexMembership.asOf}. "Index change" is an announced rebalance change not yet in effect.`
      : "Index membership had not loaded when this was exported."],
    [],
    ...SCORE_COL_META.map((m): Cell[] => [`${m.label} score`, m.description]),
  ];
  const wsNotes = XLSX.utils.aoa_to_sheet(notes);
  wsNotes["!cols"] = [{ wch: 24 }, { wch: 110 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheetOf(buy), "Buy list");
  XLSX.utils.book_append_sheet(wb, sheetOf(all), "Scorecard");
  XLSX.utils.book_append_sheet(wb, wsNotes, "Notes");

  // The local date, not the UTC one: before 11am in Sydney they differ.
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const name = `QAV scorecard ${stamp}.xlsx`;
  XLSX.writeFile(wb, name, { compression: true });
  return name;
}
