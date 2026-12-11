/**
 * Stock Doctor's WHOLE-MARKET export, kept for the code lookup only.
 * CLIENT-ONLY — it reads and writes localStorage.
 *
 * Doug, 2026-12-12, on the lookup field: "type in a stock code, even one that
 * isn't in the Phase 0 or Phase 2 workbooks, it would then provide a pop up
 * window with a QAV score" — and, offered a whole-market export plus a history
 * button: "Yes, go with both once SD is back".
 *
 * WHAT IT IS. The `2. QAV_checklist` saved filter with every condition set to
 * Stock Doctor's own "Any": the same 35 columns, no screening. Probed in his
 * signed-in session on 2026-12-12: 2,426 rows (every ASX code Stock Doctor
 * covers, funds included) in about four seconds, ~760KB of text, no row cap —
 * the form's `csvPage` field is ignored, page 2 returns the same full list —
 * and all 433 stocks of the checklist inside it with identical columns. It is
 * built in the bookmarklet each time (lib/sd-bridge.ts), so nothing is saved to
 * his Stock Doctor account.
 *
 * WHAT IT IS FOR. Scoring a code the checklist leaves out, in the lookup popup
 * and nowhere else. It must never change the scorecard, its list, the buy list
 * or the history: the page keeps it apart from the checklist CSV and hands it
 * only to components/code-lookup.tsx.
 *
 * Stored like the checklist CSV (lib/csv-storage.ts): the decoded text, synced
 * to the server behind the passcode once he has signed in, because it is Stock
 * Doctor's subscriber data and the site's URL is public.
 */

import { setSynced } from "./server-store";
import type { StoredCsv } from "./csv-storage";

export const SD_MARKET_STORAGE_KEY = "qav_sdmarket_v1";

export type StoredSdMarket = StoredCsv;

export function loadSdMarket(): StoredSdMarket | null {
  try {
    const raw = localStorage.getItem(SD_MARKET_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSdMarket;
    return parsed && typeof parsed.text === "string" && parsed.text.length > 0 ? parsed : null;
  } catch {
    return null;   // unreadable is the same as absent
  }
}

/** False when the browser refused it (storage full). The export still serves
 *  lookups for this visit; it just will not be there on the next one. */
export function saveSdMarket(m: StoredSdMarket): boolean {
  return setSynced(SD_MARKET_STORAGE_KEY, JSON.stringify(m));
}
