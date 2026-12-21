import type { TargetPoolSnapshot } from "./account-selection-schemas.ts";

const HOUR_MS = 3_600_000;
const SEVEN_DAY_HOURS = 168;
const FIVE_HOUR_HOURS = 5;
const MIN_COUNTDOWN_HOURS = 1 / 60;
const BURN_SCORE_SCALE = 1_000_000;

type PoolWindow = TargetPoolSnapshot["sevenDay"];

/** 0 = 7-day measured window, 1 = 5-hour-only measured window, 2 = no measured window (unlimited). */
export type WindowScaleRank = 0 | 1 | 2;

export interface BurnRateMetrics {
  readonly windowScaleRank: WindowScaleRank;
  readonly burnRateScore: number;
}

function scoreWindow(window: PoolWindow, unstartedHours: number, nowMs: number): number {
  const remainingPct = Math.max(0, 100 - window.usedPct);
  const effectiveHours =
    window.resetsAtMs !== null
      ? Math.max((window.resetsAtMs - nowMs) / HOUR_MS, MIN_COUNTDOWN_HOURS)
      : unstartedHours;
  return Math.round((remainingPct / effectiveHours) * BURN_SCORE_SCALE);
}

/**
 * Quantised integer "remaining quota per hour until reset" score (larger is burned first).
 * A window that already reset arrives here with `usedPct = 0` and no `resetsAtMs`, so it is
 * scored as a fresh period; the same bottleneck window supplies both remaining and reset time.
 */
export function computeBurnRate(pool: TargetPoolSnapshot, nowMs: number): BurnRateMetrics {
  if (pool.sevenDay.kind === "measured") {
    return { windowScaleRank: 0, burnRateScore: scoreWindow(pool.sevenDay, SEVEN_DAY_HOURS, nowMs) };
  }
  if (pool.fiveHour.kind === "measured") {
    return { windowScaleRank: 1, burnRateScore: scoreWindow(pool.fiveHour, FIVE_HOUR_HOURS, nowMs) };
  }
  return { windowScaleRank: 2, burnRateScore: 0 };
}
