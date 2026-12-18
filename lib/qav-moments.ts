/**
 * QAV at four moments in a stock's life, read from the scorecard's own history
 * (lib/history-storage). Doug, 2026-12-19: does the QAV score say anything
 * about when a stock becomes a buy, when it peaks, when it has fallen 20% from
 * that peak, and when its 3PTL turns Sell?
 *
 * The moments, on the snapshots the scorecard recorded (one per day it ran):
 *   buy      QAV reaches 10 (the buy-list rule, makeBuyList) from below 10
 *   sell     sentiment turns Bearish from anything else
 *   peak     the highest price before a fall of 20% or more ...
 *   pullback ... and the first snapshot 20% or more below it. The search for
 *            the next peak starts again from the pullback.
 * A peak counts only once its fall has happened, so a stock still at its high
 * has no peak yet. Snapshots are irregular (none from mid-July to early
 * September 2026), so a moment is dated to the run that saw it.
 */

import type { HistoryPoint, HistorySeries } from "./history-storage";

export type MomentType = "buy" | "peak" | "pullback" | "sell";

export const MOMENT_LABEL: Record<MomentType, string> = {
  buy: "Turns a Buy (QAV 10+)",
  peak: "At the price peak",
  pullback: "20% below the peak",
  sell: "3PTL turns Sell",
};
export const MOMENT_ORDER: MomentType[] = ["buy", "peak", "pullback", "sell"];

export const BUY_QAV = 10;
export const PULLBACK = 0.8;
/** A QAV this large comes from a near-zero price-to-cash-flow, not value. */
const QAV_CEILING = 200;
/** Fewer runs than this and a stock's moments are mostly noise. */
export const MIN_POINTS = 8;

export interface Moment { code: string; type: MomentType; d: string; qav: number; price: number }

type Usable = HistoryPoint & { qav: number; price: number };

export function usablePoints(points: HistoryPoint[] | undefined): Usable[] {
  return (points ?? [])
    .filter((p): p is Usable => typeof p.qav === "number" && typeof p.price === "number"
      && p.price > 0 && p.qav < QAV_CEILING)
    .slice()
    .sort((a, b) => a.d.localeCompare(b.d));
}

export function stockMoments(code: string, points: HistoryPoint[] | undefined): Moment[] {
  const p = usablePoints(points);
  const out: Moment[] = [];
  const at = (type: MomentType, i: number) => out.push({ code, type, d: p[i].d, qav: p[i].qav, price: p[i].price });
  let peak = 0;
  for (let i = 1; i < p.length; i++) {
    if (p[i].qav >= BUY_QAV && p[i - 1].qav < BUY_QAV) at("buy", i);
    const prev = p[i - 1].sentiment;
    if (p[i].sentiment === "Bearish" && prev && prev !== "Bearish") at("sell", i);
    if (p[i].price > p[peak].price) peak = i;
    else if (p[i].price <= PULLBACK * p[peak].price) {
      at("peak", peak);
      at("pullback", i);
      peak = i;
    }
  }
  return out.sort((a, b) => a.d.localeCompare(b.d));
}

export function allMoments(history: HistorySeries): Moment[] {
  const out: Moment[] = [];
  for (const [code, pts] of Object.entries(history)) {
    if (usablePoints(pts).length < MIN_POINTS) continue;
    out.push(...stockMoments(code, pts));
  }
  return out;
}

/** Linear-interpolated percentile of sorted values, q in 0..1. */
export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export interface MomentSummary {
  type: MomentType;
  n: number;
  stocks: number;
  p10: number; p25: number; median: number; p75: number; p90: number;
  onBuyList: number; // share 0..1
}

export function summarise(moments: Moment[]): MomentSummary[] {
  return MOMENT_ORDER.map((type) => {
    const m = moments.filter((x) => x.type === type);
    const q = m.map((x) => x.qav).sort((a, b) => a - b);
    return {
      type, n: m.length, stocks: new Set(m.map((x) => x.code)).size,
      p10: quantile(q, 0.1), p25: quantile(q, 0.25), median: quantile(q, 0.5),
      p75: quantile(q, 0.75), p90: quantile(q, 0.9),
      onBuyList: m.length ? m.filter((x) => x.qav >= BUY_QAV).length / m.length : NaN,
    };
  });
}

/** How QAV moved between each peak and its own pullback. */
export function peakToPullback(moments: Moment[]): { n: number; rose: number; medianChange: number } {
  const changes: number[] = [];
  const byCode = new Map<string, Moment[]>();
  for (const m of moments) if (m.type === "peak" || m.type === "pullback") {
    const list = byCode.get(m.code) ?? [];
    list.push(m);
    byCode.set(m.code, list);
  }
  for (const list of Array.from(byCode.values())) {
    // stockMoments emits each peak straight before its pullback; sorting by
    // date keeps that order because a pullback is always later than its peak.
    const peaks = list.filter((m) => m.type === "peak");
    const pulls = list.filter((m) => m.type === "pullback");
    for (let i = 0; i < Math.min(peaks.length, pulls.length); i++) changes.push(pulls[i].qav - peaks[i].qav);
  }
  const s = changes.slice().sort((a, b) => a - b);
  return { n: s.length, rose: s.length ? s.filter((c) => c > 0).length / s.length : NaN, medianChange: quantile(s, 0.5) };
}
