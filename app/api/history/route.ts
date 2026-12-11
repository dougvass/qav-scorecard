/**
 * QAV score history — durable storage.
 *
 *   GET  /api/history            -> { configured, data: { CODE: [points...] } }
 *   GET  /api/history?code=BOL   -> one stock's full series
 *   GET  /api/history?range=1    -> { configured, first, last, rows } — the span held
 *   GET  /api/history?from=2026-11-01&to=2026-11-30 -> that span only, as the first
 *   POST /api/history            -> upsert a snapshot: { date, rows: [...] }
 *
 * WHY THE SPANS. The whole table in one response grows by ~33K characters a
 * snapshot day, and a Vercel function may answer with at most 4.5 MB — reached
 * in spring 2027. The pages ask for `range` and then one month at a time
 * (lib/history-storage.ts fetchServerHistory), so no single answer grows past a
 * month. The plain GET is kept for any page still open on an older build.
 *
 * Backed by Postgres (the Vercel/Neon integration sets POSTGRES_URL). When no
 * connection string is present every route returns `configured: false` instead
 * of throwing, so the client falls back to its localStorage mirror and the
 * feature still works — the app must never break because the DB isn't set up.
 *
 * No ORM and no migration tool for one table: `ensureTable` runs a CREATE TABLE
 * IF NOT EXISTS on first use, which is idempotent and costs one round trip.
 */
import { createPool, VercelPool } from "@vercel/postgres";
import { requireSession } from "@/lib/server-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Row {
  code: string;
  qav: number | null;
  quality: number | null;
  pcf: number | null;
  sentiment: string | null;
  price: number | null;
}

/**
 * Vercel's Postgres/Neon marketplace integration sets DATABASE_URL, while the
 * older first-party Postgres set POSTGRES_URL — and @vercel/postgres's default
 * `sql` export only ever reads POSTGRES_URL. Taking the default would make the
 * route report configured:true and then fail to connect with
 * "missing_connection_string" on whichever naming the integration happened to
 * pick. Resolve it explicitly and pool lazily instead.
 */
function connectionString(): string | undefined {
  return process.env.POSTGRES_URL || process.env.DATABASE_URL || undefined;
}

function configured(): boolean {
  return !!connectionString();
}

let pool: VercelPool | null = null;
function db(): VercelPool {
  if (!pool) pool = createPool({ connectionString: connectionString() });
  return pool;
}

let tableReady = false;
async function ensureTable() {
  if (tableReady) return;
  await db().sql`
    CREATE TABLE IF NOT EXISTS qav_history (
      snapshot_date DATE   NOT NULL,
      code          TEXT   NOT NULL,
      qav           REAL,
      quality       REAL,
      pcf           REAL,
      sentiment     TEXT,
      price         REAL,
      PRIMARY KEY (snapshot_date, code)
    )`;
  tableReady = true;
}

/** yyyy-mm-dd, whatever the driver hands back (Date or string). */
function iso(d: unknown): string {
  if (d instanceof Date) {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }
  return String(d).slice(0, 10);
}

export async function GET(request: Request) {
  // Once a passcode exists, QAV history is protected like everything else the
  // site stores. With none set it stays open, as it has been since September,
  // so deploying the passcode feature changes nothing here until it is used.
  const denied = requireSession(request, { openWhenUnconfigured: true });
  if (denied) return denied;
  if (!configured()) {
    return Response.json({ configured: false, data: {}, reason: "POSTGRES_URL not set" });
  }
  const sp = new URL(request.url).searchParams;
  const code = sp.get("code")?.trim().toUpperCase();
  const from = sp.get("from"), to = sp.get("to");
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  if ((from !== null || to !== null) && !(from && to && DAY.test(from) && DAY.test(to))) {
    return Response.json({ configured: true, data: {}, error: "from and to must both be yyyy-mm-dd" }, { status: 400 });
  }
  try {
    await ensureTable();
    if (sp.get("range")) {
      const r = await db().sql`SELECT MIN(snapshot_date) AS first, MAX(snapshot_date) AS last, COUNT(*) AS n
                                 FROM qav_history`;
      const row = r.rows[0] ?? {};
      return Response.json({
        configured: true,
        first: row.first ? iso(row.first) : null,
        last: row.last ? iso(row.last) : null,
        rows: Number(row.n ?? 0),
      });
    }
    const res = code
      ? await db().sql`SELECT snapshot_date, code, qav, quality, pcf, sentiment, price
                         FROM qav_history WHERE code = ${code} ORDER BY snapshot_date`
      : from && to
      ? await db().sql`SELECT snapshot_date, code, qav, quality, pcf, sentiment, price
                         FROM qav_history WHERE snapshot_date >= ${from} AND snapshot_date <= ${to}
                         ORDER BY snapshot_date`
      : await db().sql`SELECT snapshot_date, code, qav, quality, pcf, sentiment, price
                         FROM qav_history ORDER BY snapshot_date`;

    const data: Record<string, unknown[]> = {};
    for (const r of res.rows) {
      const c = String(r.code);
      (data[c] ??= []).push({
        d: iso(r.snapshot_date),
        qav: r.qav, quality: r.quality, pcf: r.pcf,
        sentiment: r.sentiment, price: r.price,
      });
    }
    return Response.json({ configured: true, stocks: Object.keys(data).length, data });
  } catch (e) {
    return Response.json(
      { configured: true, data: {}, error: e instanceof Error ? e.message : "query failed" },
      { status: 500 });
  }
}

export async function POST(request: Request) {
  const denied = requireSession(request, { openWhenUnconfigured: true });
  if (denied) return denied;
  const body = (await request.json()) as { date?: string; rows?: Row[] };
  const date = body.date;
  const rows = (body.rows ?? []).filter((r) => r?.code);
  if (!date || !rows.length) {
    return Response.json({ error: "date and rows required" }, { status: 400 });
  }
  if (!configured()) {
    return Response.json({ configured: false, written: 0, reason: "POSTGRES_URL not set" });
  }

  try {
    await ensureTable();
    // One multi-row INSERT rather than ~450 statements. Postgres caps a
    // statement at 65535 parameters; at 7 per row we chunk well under that,
    // and chunking also keeps any single statement comfortably fast.
    const CHUNK = 500;
    let written = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const params: unknown[] = [];
      const tuples = slice.map((r) => {
        const b = params.length;
        params.push(date, r.code.toUpperCase(), r.qav, r.quality, r.pcf, r.sentiment, r.price);
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`;
      });
      const text =
        `INSERT INTO qav_history (snapshot_date, code, qav, quality, pcf, sentiment, price)
         VALUES ${tuples.join(",")}
         ON CONFLICT (snapshot_date, code) DO UPDATE SET
           qav = EXCLUDED.qav, quality = EXCLUDED.quality, pcf = EXCLUDED.pcf,
           sentiment = EXCLUDED.sentiment, price = EXCLUDED.price`;
      const res = await db().query(text, params);
      written += res.rowCount ?? slice.length;
    }
    return Response.json({ configured: true, written, date });
  } catch (e) {
    return Response.json(
      { configured: true, written: 0, error: e instanceof Error ? e.message : "insert failed" },
      { status: 500 });
  }
}
