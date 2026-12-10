/**
 * POST /api/phase2-xlsx
 * POST /api/phase2-xlsx?market=1
 *
 * With `market=1` the answer is `{ kind, phase2, market }`: the Phase 2 scores
 * as below (or null), and the company and ETF lists if the workbook is a Market
 * Index one (lib/market-index.ts). That lets one upload button take either the
 * Phase 2 master or a raw Market Index download: a raw download has no Phase 2
 * columns, so `phase2` is null and the stored scores are left alone. Without
 * the parameter the answer is the bare record it has always been.
 *
 * Accepts a QAV analysis workbook (.xlsx) as multipart/form-data.
 * Reads the "QAV_updated" sheet and extracts:
 *   - Column AQ  "6. PE Hi/Lo"   → S_pe_hi_lo  (2 = lowest, 0 = middle, -1 = highest)
 *   - Column AR  "7. Equity Inc" → S_equity_inc (1 = increasing, 0 = not)
 *
 * Returns: Record<string, { S_equity_inc: number|null, S_pe_hi_lo: number|null }>
 *
 * The header row in QAV_updated is row 36 (Excel) = row index 35 (0-based).
 */

import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { parseMarket } from "@/lib/market-parse";

interface Phase2Result {
  S_equity_inc: number | null;
  S_pe_hi_lo: number | null;
  /**
   * The REPORTED historical PEs from the PE_Equity_History sheet, oldest
   * first, with any "Current" slot excluded.
   *
   * Carried so the client can re-derive PE Hi/Lo against TODAY's PE instead of
   * the frozen one baked into the workbook. PE moves with the share price
   * daily, so a stored score goes stale the moment the price moves — measured
   * 2026-09-06, we scored "+2, lowest PE in 6" on stocks whose live PE had
   * since become the HIGHEST (A1M stored 7.11 vs live 16.33; AAL 9.81 vs
   * 25.42), inflating Quality on exactly the stocks that had already run up.
   * Agreement with QAV HQ on this criterion was 47%.
   */
  peHistory?: number[];
  /** Balance date of the last reported numbers (col D "Last Period Analysed"),
   *  ISO yyyy-mm-dd. Drives the data-freshness rule: don't buy on numbers
   *  older than 6 months — hold off during reporting season until new data. */
  lastPeriod: string | null;
}

function toScore(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

/** Excel date cell → ISO yyyy-mm-dd. Handles Date objects (cellDates), Excel
 *  serial numbers, and pre-formatted strings. */
function toIsoDate(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  if (typeof v === "number" && isFinite(v) && v > 20000 && v < 80000) {
    // Excel serial (1900 epoch): days since 1899-12-30
    const ms = Math.round((v - 25569) * 86400 * 1000);
    const d = new Date(ms);
    return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  if (typeof v === "string") {
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  return null;
}

export async function POST(request: Request) {
  try {
    const wantMarket = new URL(request.url).searchParams.get("market") === "1";
    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    if (!file) {
      return NextResponse.json({ error: "No file uploaded" }, { status: 400 });
    }

    const buffer = await file.arrayBuffer();
    // cellDates so "Last Period Analysed" comes through as Date, not serial
    const wb = XLSX.read(new Uint8Array(buffer), { type: "array", cellDates: true });

    // The scorecard's own Excel export (lib/export-xlsx.ts) is refused by
    // name. Its sheets carry a "Code" column and score columns headed "PE Hi/Lo"
    // and "Equity Inc", so the scan below would take it for a Phase 2 workbook
    // and replace the stored history with the bare scores it holds — losing
    // every stock's PE history and last-reported date for the sake of a file
    // picked by mistake.
    const exportMarker = wb.Sheets["Notes"]?.["A1"]?.v;
    if (wb.SheetNames.includes("Scorecard") && String(exportMarker ?? "") === "QAV scorecard export") {
      return NextResponse.json(
        { error: "This is a scorecard export, not a Phase 2 workbook. Upload the Phase 2 workbook " +
                 "or a Market Index download here." },
        { status: 422 },
      );
    }

    // Locate the data sheet + header row. Two layouts are supported:
    //   • legacy QAV analysis workbook — sheet "QAV_updated", headers on row 36
    //     ("6. PE Hi/Lo", "7. Equity Inc", "Last Period Analysed")
    //   • Market Index ASX workbook — sheet "All ASX Listed Companies", headers
    //     on row 9, with the QAV columns inserted at D-F ("PE Hi/Lo",
    //     "Equity Increasing", "Last Reported")
    // Rather than hard-coding either, scan the first 40 rows of each sheet for
    // the row that carries a "Code" column plus at least one QAV metric.
    const isCode   = (h: string) => h.trim().toLowerCase() === "code";
    const isPe     = (h: string) => /pe\s*hi\s*\/?\s*lo/i.test(h);
    const isEquity = (h: string) => /equity\s*inc/i.test(h);
    const isPeriod = (h: string) => /last\s*period\s*analysed|last\s*reported|period\s*end/i.test(h);

    /** Both layouts can carry two columns that match the same test: the legacy
     *  sheet has the SCORED "7. Equity Inc" (1/0) alongside the raw
     *  "Is Equity increasing YoY last 3years? (Y/N)". We want the score, and
     *  the score's header is always the terser of the two. */
    const pickShortest = (headers: string[], test: (h: string) => boolean) =>
      headers.filter(test).sort((a, b) => a.length - b.length)[0];

    // Sheets we know by name, checked before the generic scan so a workbook
    // holding several candidate sheets (the legacy one also has "Newdata" and
    // "Olddata" snapshots) always resolves to the live one.
    const PREFERRED_SHEETS = ["QAV_updated", "All ASX Listed Companies"];

    // Take the BEST match, not the first: the legacy workbook has a "Newdata"
    // sheet carrying Code + a date but neither metric, which would otherwise
    // win simply by sitting earlier in the workbook and silently drop every
    // PE Hi/Lo and Equity score.
    let rows: Record<string, unknown>[] | null = null;
    let peHiLoKey = "", equityIncKey = "", lastPeriodKey = "", bestScore = 0;

    const ordered = [
      ...PREFERRED_SHEETS.filter(s => wb.SheetNames.includes(s)),
      ...wb.SheetNames.filter(s => !PREFERRED_SHEETS.includes(s)),
    ];

    for (const sheetName of ordered) {
      const sheet = wb.Sheets[sheetName];
      if (!sheet?.["!ref"]) continue;
      const ref = XLSX.utils.decode_range(sheet["!ref"]);
      const maxScan = Math.min(ref.e.r, 40);
      // Look at the top of the sheet ONCE before converting anything. Each
      // probe below turns the whole sheet into rows, and a sheet with no QAV
      // header used to be probed at all 41 candidate rows: a raw Market Index
      // download, which has eight big sheets and no such header anywhere, took
      // over twenty seconds to be told so. The test here is the one the probe
      // applies — a "Code" heading and at least one QAV heading on the same
      // row — so the rows it lets through are exactly the rows the probe would
      // have stopped at.
      const top = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1, defval: null, blankrows: true,
        range: { s: { r: 0, c: ref.s.c }, e: { r: maxScan, c: ref.e.c } },
      });
      const worthProbing = (row: unknown[] | undefined) => {
        const cells = (row ?? []).map((c) => (c === null || c === undefined ? "" : String(c)));
        return cells.some(isCode) && cells.some((h) => isPe(h) || isEquity(h) || isPeriod(h));
      };
      for (let headerRow = 0; headerRow <= maxScan; headerRow++) {
        if (!worthProbing(top[headerRow])) continue;
        const probe = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
          range: headerRow, defval: null,
        });
        if (!probe.length) continue;
        const headers = Object.keys(probe[0]);
        if (!headers.some(isCode)) continue;
        const pe = pickShortest(headers, isPe);
        const eq = pickShortest(headers, isEquity);
        const lp = pickShortest(headers, isPeriod);
        // weight the two scores above the date — the date alone is not a QAV sheet
        const score = (pe ? 2 : 0) + (eq ? 2 : 0) + (lp ? 1 : 0);
        if (score > bestScore) {
          bestScore = score;
          rows = probe;
          peHiLoKey = pe ?? ""; equityIncKey = eq ?? ""; lastPeriodKey = lp ?? "";
        }
        if (score > 0) break; // header row found on this sheet; move to the next
      }
      if (bestScore === 5) break;  // full match — no better sheet exists
    }

    if (!rows) {
      // No Phase 2 columns anywhere. A raw Market Index download is exactly
      // that, and is still worth reading for its company and ETF lists.
      if (wantMarket) {
        const market = parseMarket(wb);
        if (market) return NextResponse.json({ kind: "market-index", phase2: null, market });
      }
      return NextResponse.json(
        { error: "This is neither a Phase 2 workbook nor a Market Index download — expected a sheet " +
                 "with a 'Code' column plus 'PE Hi/Lo', 'Equity Increasing' or a last-reported date " +
                 "column, or Market Index's 'All ASX Listed Companies' sheet" },
        { status: 422 }
      );
    }

    const codeKey = Object.keys(rows[0]).find(isCode) ?? "Code";
    const results: Record<string, Phase2Result> = {};

    // ── PE history, so the client can score against TODAY's PE ───────────────
    // Sheet layout (see the QAV Phase 2 workbook memo): A=Code, then six
    // label/value PE pairs at columns D..O. A label is a reported period like
    // "Jun 25 (A)"; the literal "Current" marks the frozen live PE captured at
    // scrape time, which is precisely the value we must NOT reuse.
    const peHistory: Record<string, number[]> = {};
    const histSheet = wb.Sheets["PE_Equity_History"];
    if (histSheet) {
      const hist = XLSX.utils.sheet_to_json<unknown[]>(histSheet, { header: 1, blankrows: false });
      for (const r of hist.slice(1)) {
        const code = String(r?.[0] ?? "").trim().toUpperCase();
        if (!code || code === "CODE") continue;
        const vals: number[] = [];
        for (let i = 0; i < 6; i++) {
          const label = r[3 + 2 * i];
          const value = r[4 + 2 * i];
          const n = Number(value);
          if (label === null || label === undefined || String(label).trim() === "") continue;
          if (/current/i.test(String(label))) continue;   // frozen — skip
          if (!isFinite(n) || n === 0) continue;
          vals.push(n);
        }
        if (vals.length >= 2) peHistory[code] = vals;
      }
    }

    for (const row of rows) {
      const code = String(row[codeKey] ?? "").trim().toUpperCase();
      if (!code || code === "CODE") continue;

      const entry: Phase2Result = {
        S_pe_hi_lo:   toScore(row[peHiLoKey]),
        S_equity_inc: toScore(row[equityIncKey]),
        lastPeriod:   toIsoDate(row[lastPeriodKey]),
      };
      if (peHistory[code]) entry.peHistory = peHistory[code];
      // The Market Index sheet lists every ASX line (~2,700 rows, most with no
      // QAV data yet). Keep only rows carrying at least one value, so a mostly
      // empty sheet doesn't wipe existing scores or bloat localStorage.
      if (entry.S_pe_hi_lo !== null || entry.S_equity_inc !== null || entry.lastPeriod !== null || entry.peHistory) {
        results[code] = entry;
      }
    }

    if (wantMarket) {
      return NextResponse.json({ kind: "master", phase2: results, market: parseMarket(wb) });
    }
    return NextResponse.json(results);
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to parse XLSX" },
      { status: 500 }
    );
  }
}
