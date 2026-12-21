import type { Locator, Page } from "playwright-core";
import { expect } from "vitest";
import {
  KEYBOARD_VISIBLE_PX,
  PHONE,
  SAFE_BOTTOM_PX,
  isAnswerPost,
  press,
  readLayout,
  setVisibleHeight,
  type BoardDevice,
} from "./board-observed-question-keys-page-test-fixture.ts";

// #1058 the answer card on the board, used the way a person does (phone: finger taps only; desktop: mouse), and
// the iPhone layout checks every phone test makes: no sideways scroll, no text field under 16px (iOS zooms the page),
// the bottom safe area kept exactly once, and the card still on screen while the soft keyboard is up.

/** Asserts the card fits the 390x844 phone at rest and with the soft keyboard up, then drops the keyboard again. */
export async function expectCardFitsPhone(page: Page, card: Locator): Promise<void> {
  const resting = await readLayout(card);
  expect(resting.scrollWidth, "no sideways scroll at 390px").toBeLessThanOrEqual(resting.clientWidth + 1);
  expect(resting.box.left, "card left edge on screen").toBeGreaterThanOrEqual(-1);
  expect(resting.box.right, "card right edge within 390px").toBeLessThanOrEqual(PHONE.width + 1);
  const bottomGap = PHONE.height - resting.box.bottom;
  expect(bottomGap, "card keeps clear of the 34px bottom safe area").toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
  expect(bottomGap, "the bottom safe area is kept only once").toBeLessThan(SAFE_BOTTOM_PX * 2);
  expect(resting.smallTextInputs, "no text field under 16px").toEqual([]);

  await setVisibleHeight(page, KEYBOARD_VISIBLE_PX);
  const keyboard = await readLayout(card);
  expect(keyboard.box.top, "with the keyboard up the card top stays in the visible area").toBeGreaterThanOrEqual(-1);
  expect(keyboard.box.bottom, "with the keyboard up the card bottom stays in the visible area").toBeLessThanOrEqual(KEYBOARD_VISIBLE_PX + 1);
  expect(keyboard.scrollWidth, "no sideways scroll with the keyboard up").toBeLessThanOrEqual(keyboard.clientWidth + 1);
  await setVisibleHeight(page, PHONE.height);
}

/**
 * Presses every option in `labels` on the card (each must be a real radio / checkbox, not read-only text), then the
 * button named `submitName`; resolves with the status of the board's answer request.
 */
export async function pickAndSubmit(
  page: Page,
  device: BoardDevice,
  card: Locator,
  labels: readonly string[],
  submitName: string,
): Promise<number> {
  for (const label of labels) {
    const control = card.getByRole("radio", { name: label }).or(card.getByRole("checkbox", { name: label }));
    expect(await control.count(), `option "${label}" is a control a person can press`).toBeGreaterThan(0);
    await press(device, card.getByText(label, { exact: true }));
  }
  const answered = page.waitForResponse(isAnswerPost);
  await press(device, card.getByRole("button", { name: submitName, exact: true }));
  return (await answered).status();
}
