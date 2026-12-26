// 到时限收 git 进程组、系统不让收时：不崩溃，照样报超时；退回去单收子进程，还收不掉就写明。读和写两条路都一样。
import { afterEach, expect, it, vi } from "vitest";
import { createFinishedChild, createRefusedChild } from "../../testing/fixtures/refused-kill-test-fixture.ts";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

import { readLowestRecord, writeLowestRecord } from "./lowest-record.ts";

function listenerCounts(): Record<"SIGINT" | "SIGTERM" | "SIGHUP", number> {
  return {
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
    SIGHUP: process.listenerCount("SIGHUP"),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("收进程组报 EPERM、单收子进程成功：退回单收且照样报 timeout", async () => {
  const { child, killedAlone, killSpy, groupTarget } = createRefusedChild({ group: "EPERM", child: "dies" });
  mocks.spawn.mockReturnValue(child);

  const reading = await readLowestRecord({ cwd: ".", timeoutMs: 25 });

  expect(killSpy).toHaveBeenCalledWith(groupTarget, "SIGKILL");
  expect(killedAlone).toHaveBeenCalled();
  expect(reading).toMatchObject({ ok: false, kind: "timeout" });
});

it("读的时候进程组和子进程都报 EPERM：仍报 timeout，并写明 EPERM", async () => {
  mocks.spawn.mockReturnValue(createRefusedChild({ group: "EPERM", child: "refused" }).child);

  const reading = await readLowestRecord({ cwd: ".", timeoutMs: 25 });

  expect(reading).toMatchObject({ ok: false, kind: "timeout" });
  expect(reading).toHaveProperty("reason", expect.stringMatching(/无法收掉.*EPERM/u));
});

it("收进程组报 EACCES：不崩溃，退回单收并写明 EACCES", async () => {
  const { child, killedAlone } = createRefusedChild({ group: "EACCES", child: "dies" });
  mocks.spawn.mockReturnValue(child);

  const reading = await readLowestRecord({ cwd: ".", timeoutMs: 25 });

  expect(killedAlone).toHaveBeenCalled();
  expect(reading).toMatchObject({ ok: false, kind: "timeout" });
  expect(reading).toHaveProperty("reason", expect.stringContaining("EACCES"));
});

it("写的时候进程组和子进程都报 EPERM：抛出的错仍说超过时限，并写明 EPERM", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const stuck = createRefusedChild({ group: "EPERM", child: "refused" }).child;
  mocks.spawn.mockImplementationOnce(createFinishedChild).mockReturnValue(stuck);

  const failure = expect(writeLowestRecord({ cwd: ".", percentage: 1 })).rejects.toThrow(/超过时限.*EPERM/su);
  await vi.waitFor(() => { expect(mocks.spawn).toHaveBeenCalledTimes(2); });
  await vi.advanceTimersByTimeAsync(60_000);

  await failure;
});

it("spawn 同步抛错时撤掉 SIGINT、SIGTERM、SIGHUP 监听", async () => {
  const before = listenerCounts();
  mocks.spawn.mockImplementation(() => { throw new Error("spawn boom"); });

  const reading = await readLowestRecord({ cwd: ".", timeoutMs: 2_000 });

  expect(reading.ok).toBe(false);
  if (reading.ok) throw new Error("expected unreachable");
  expect(reading.kind).toBe("unreachable");
  expect(reading.reason).toContain("spawn boom");
  expect(listenerCounts()).toEqual(before);
});
