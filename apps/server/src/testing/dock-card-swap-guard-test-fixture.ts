import type { Page } from "playwright-core";
import { waitPastReadPause } from "./approval-card-swap-double-tap-test-fixture.ts";

/**
 * Matches `CARD_SWAP_POINTER_GUARD_MS` (500ms) in `apps/board/src/questions/dock-card-swap-guard.ts`
 * plus a 100ms margin so Playwright clicks on a newly swapped-in dock card land past both the guard window
 * and Chromium's 500ms multi-click (`MouseEvent.detail > 1`) interval.
 */
const DOCK_CARD_SWAP_GUARD_WAIT_MS = 600;

/**
 * Waits on the page's monotonic clock (`performance.now()`) until the dock card-swap guard window
 * has elapsed since `swappedAtMs` (or since the moment this helper is called after the new card is visible).
 */
export async function waitPastDockCardSwapGuard(page: Page, swappedAtMs?: number): Promise<void> {
  const sinceMs = swappedAtMs ?? (await page.evaluate(() => performance.now()));
  await waitPastReadPause(page, sinceMs, DOCK_CARD_SWAP_GUARD_WAIT_MS);
}
