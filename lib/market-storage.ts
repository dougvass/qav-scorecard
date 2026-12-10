/**
 * The browser's copy of the Market Index reference data. CLIENT-ONLY — see
 * lib/market-index.ts for what it holds and where it is used.
 */
import { setSynced } from "./server-store";
import { MARKET_STORAGE_KEY, MarketData, StoredMarket, marketChanges } from "./market-index";

export function loadMarket(): StoredMarket | null {
  try {
    const raw = localStorage.getItem(MARKET_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredMarket>;
    if (!parsed || typeof parsed.companies !== "object" || parsed.companies === null) return null;
    return {
      timestamp: parsed.timestamp ?? "",
      source: parsed.source ?? "",
      asOf: parsed.asOf ?? null,
      companies: parsed.companies,
      etfs: Array.isArray(parsed.etfs) ? parsed.etfs : [],
      changes: parsed.changes ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Store a freshly read workbook, noting what changed since the one before.
 * Returns null if the browser refused the write (storage full or switched
 * off), so the caller does not announce a save that did not happen.
 */
export function saveMarket(data: MarketData, source: string): StoredMarket | null {
  const stored: StoredMarket = {
    ...data,
    timestamp: new Date().toISOString(),
    source,
    changes: marketChanges(loadMarket(), data),
  };
  return setSynced(MARKET_STORAGE_KEY, JSON.stringify(stored)) ? stored : null;
}
