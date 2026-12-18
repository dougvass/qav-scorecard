/**
 * S&P/ASX index membership for every listed code, from the holdings of the
 * index-tracking funds. See lib/index-membership.ts for why these sources.
 *
 *   GET /api/index-membership  ->  IndexMembership
 *       { asOf, mode: "live" | "snapshot", source, counts, members, pending,
 *         fetchedAt, note? }
 *
 * Reads iShares ILC, IOZ and ISO (CSV) and SPDR SFY (xlsx) in parallel. If any
 * fails or any index comes back an implausible size, the whole answer is the
 * committed snapshot (lib/index-membership-snapshot.json) — never a mix of
 * today's files and an old one. The snapshot's `pending` list (the latest
 * rebalance's announced changes) rides along either way.
 *
 * Cached at the edge for six hours (funds publish once a day); `max-age=0,
 * must-revalidate` is the half Vercel passes to the browser, without which the
 * browser keeps its own copy indefinitely (see app/api/cash-rate/route.ts).
 * force-dynamic, or Next would read the funds once at BUILD time and serve that.
 */
import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import snapshot from "@/lib/index-membership-snapshot.json";
import {
  IndexMembership, PendingChange, IndexTier,
  ISHARES_URL, SPDR_SFY_URL, parseIsharesCsv, parseSpdrRows, combine,
} from "@/lib/index-membership";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const SOURCE =
  "Fund holdings: iShares ILC (ASX 20), SPDR SFY (ASX 50), iShares IOZ (ASX 200), iShares ISO (Small Ords = ASX 300 less ASX 100)";

async function get(url: string): Promise<Response> {
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; QAV-scorecard)" },
    signal: AbortSignal.timeout(15000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res;
}

async function live(): Promise<Omit<IndexMembership, "pending" | "fetchedAt">> {
  const [ilc, ioz, iso, sfy] = await Promise.all([
    get(ISHARES_URL(251921, "ILC")).then((r) => r.text()).then(parseIsharesCsv),
    get(ISHARES_URL(251852, "IOZ")).then((r) => r.text()).then(parseIsharesCsv),
    get(ISHARES_URL(251923, "ISO")).then((r) => r.text()).then(parseIsharesCsv),
    get(SPDR_SFY_URL).then((r) => r.arrayBuffer()).then((buf) => {
      const wb = XLSX.read(new Uint8Array(buf), { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      return parseSpdrRows(XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false, defval: "" }));
    }),
  ]);
  const dates = [ilc.asOf, sfy.asOf, ioz.asOf, iso.asOf];
  if (dates.some((d) => !d)) throw new Error("a holdings file had no date");
  const got = combine(ilc.codes, sfy.codes, ioz.codes, iso.codes);
  if ("error" in got) throw new Error(got.error);
  return {
    asOf: (dates as string[]).sort()[0],
    mode: "live",
    source: SOURCE,
    counts: got.counts,
    members: got.members,
  };
}

export async function GET() {
  const snap = snapshot as unknown as {
    asOf: string; source: string; counts: Record<string, number>;
    members: Record<string, IndexTier>; pending: PendingChange[];
  };
  let body: IndexMembership;
  try {
    const l = await live();
    // A live read OLDER than the snapshot (a fund site serving a stale file)
    // would undo a refresh; keep the newer one.
    if (l.asOf < snap.asOf) throw new Error(`the funds' files (${l.asOf}) are older than the snapshot`);
    body = { ...l, pending: snap.pending, fetchedAt: new Date().toISOString() };
  } catch (e) {
    body = {
      asOf: snap.asOf,
      mode: "snapshot",
      source: snap.source,
      counts: snap.counts,
      members: snap.members,
      pending: snap.pending,
      fetchedAt: new Date().toISOString(),
      note: e instanceof Error ? e.message : String(e),
    };
  }
  return NextResponse.json(body, {
    headers: { "Cache-Control": "public, max-age=0, must-revalidate, s-maxage=21600, stale-while-revalidate=86400" },
  });
}
