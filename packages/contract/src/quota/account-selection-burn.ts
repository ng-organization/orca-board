import type { TargetPoolSnapshot } from "./account-selection-schemas.ts";

const HOUR_MS = 3_600_000;
const SEVEN_DAY_HOURS = 168;
const FIVE_HOUR_HOURS = 5;
const MIN_COUNTDOWN_HOURS = 1 / 60;
const BURN_SCORE_SCALE = 1_000_000;

type PoolWindow = TargetPoolSnapshot["sevenDay"];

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

export function computeBurnRate(pool: TargetPoolSnapshot, nowMs: number): BurnRateMetrics {
  if (pool.sevenDay.kind === "measured") {
    return { windowScaleRank: 0, burnRateScore: scoreWindow(pool.sevenDay, SEVEN_DAY_HOURS, nowMs) };
  }
  if (pool.fiveHour.kind === "measured") {
    return { windowScaleRank: 1, burnRateScore: scoreWindow(pool.fiveHour, FIVE_HOUR_HOURS, nowMs) };
  }
  return { windowScaleRank: 2, burnRateScore: 0 };
}
