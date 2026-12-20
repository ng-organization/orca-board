import { expect, it } from "vitest";
import { createPhaseTimer } from "./board-seg5-timing-test-fixture.ts";

function makeFakeClock(initial = 0): { readonly now: () => number; advance: (ms: number) => void } {
  let current = initial;
  return {
    now: () => current,
    advance: (ms: number) => { current += ms; },
  };
}

it("stays silent when all phases complete normally", async () => {
  const clock = makeFakeClock();
  const outputs: string[] = [];
  const timer = createPhaseTimer({
    expectedPhases: ["startServer", "pair"],
    now: clock.now,
    write: (text) => { outputs.push(text); },
  });

  await timer.run("startServer", () => { clock.advance(120); return Promise.resolve(); });
  await timer.run("pair", () => { clock.advance(80); return Promise.resolve(); });
  timer.complete();

  expect(timer.reportIfIncomplete("afterEach")).toBe(false);
  expect(outputs).toEqual([]);
});

it("reports completed, failed, and pending phases when a phase rejects and propagates the error", async () => {
  const clock = makeFakeClock();
  const outputs: string[] = [];
  const timer = createPhaseTimer({
    label: "seg5",
    expectedPhases: ["startServer", "pair", "seg1"],
    now: clock.now,
    write: (text) => { outputs.push(text); },
  });

  await timer.run("startServer", () => { clock.advance(150); return Promise.resolve(); });
  await expect(
    timer.run("pair", () => {
      clock.advance(400);
      return Promise.reject(new Error("pair boom"));
    }),
  ).rejects.toThrow("pair boom");

  expect(timer.reportIfIncomplete("thrown")).toBe(true);
  expect(timer.reportIfIncomplete("afterEach")).toBe(false);
  expect(outputs).toEqual([
    [
      "[seg5] incomplete after 550ms (thrown)",
      "  - startServer: 150ms (done)",
      "  - pair: 400ms (error)",
      "  - seg1: pending",
      "",
    ].join("\n"),
  ]);
});

it("reports the active in-progress phase when interrupted mid-phase (simulating test timeout)", async () => {
  const clock = makeFakeClock();
  const outputs: string[] = [];
  const timer = createPhaseTimer({
    label: "seg5",
    expectedPhases: ["startServer", "pair", "seg2", "seg3"],
    now: clock.now,
    write: (text) => { outputs.push(text); },
  });

  await timer.run("startServer", () => { clock.advance(200); return Promise.resolve(); });
  await timer.run("pair", () => { clock.advance(1800); return Promise.resolve(); });

  const gate = Promise.withResolvers<undefined>();
  const hung = timer.run("seg2", async () => {
    clock.advance(18000);
    await gate.promise;
  });

  expect(timer.reportIfIncomplete("afterEach")).toBe(true);
  expect(outputs).toEqual([
    [
      "[seg5] incomplete after 20000ms (afterEach) [active: seg2]",
      "  - startServer: 200ms (done)",
      "  - pair: 1800ms (done)",
      "  - seg2: 18000ms (in_progress)",
      "  - seg3: pending",
      "",
    ].join("\n"),
  ]);

  gate.resolve(undefined);
  await hung;
  expect(timer.reportIfIncomplete("finally")).toBe(false);
});
