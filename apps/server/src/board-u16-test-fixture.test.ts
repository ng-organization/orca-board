import { expect, it } from "vitest";
import {
  U16_AI_LINE,
  U16_OWNER_LINE,
  U16_PIN_PATH_RE,
  boxesOverlap,
  isAmberTone,
  isCoralRed,
} from "./board-u16-test-fixture.ts";

it("validates U16 fixture constants, pin route matcher, color predicates, and box overlap math", () => {
  expect(U16_OWNER_LINE.length).toBeGreaterThan(0);
  expect(U16_AI_LINE).not.toBe(U16_OWNER_LINE);
  expect(U16_PIN_PATH_RE.test("/api/terminals/m1:t1/pin")).toBe(true);
  expect(U16_PIN_PATH_RE.test("/api/agents/m1:t1/read")).toBe(false);
  expect(isCoralRed({ r: 246, g: 137, b: 126, a: 255 })).toBe(true);
  expect(isAmberTone({ r: 243, g: 189, b: 99, a: 255 })).toBe(true);
  expect(
    boxesOverlap(
      { left: 0, top: 56, right: 390, bottom: 88, width: 390, height: 32 },
      { left: 0, top: 88, right: 390, bottom: 760, width: 390, height: 672 },
    ),
  ).toBe(false);
});
