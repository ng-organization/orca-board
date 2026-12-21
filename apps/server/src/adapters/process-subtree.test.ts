import { expect, it } from "vitest";
import { isLocalPidAlive, isProcessCommandFailure, parsePsPidPpidStatCommOutput } from "./process-subtree.ts";

it("parsePsPidPpidStatCommOutput parses alive processes, preserves spaces in comm, and skips zombies", () => {
  const stdout = [
    "100 1 Ss+ zsh",
    "101 100 S Claude Code Helper",
    "102 100 Z+ defunct",
    "103 100 X dead",
    "bad line",
  ].join("\n");
  expect(parsePsPidPpidStatCommOutput(stdout)).toEqual([
    { pid: 100, ppid: 1, startTimeTicks: null, comm: "zsh" },
    { pid: 101, ppid: 100, startTimeTicks: null, comm: "Claude Code Helper" },
  ]);
});

it("isLocalPidAlive checks positive live PID without spawning subprocesses", () => {
  expect(isLocalPidAlive(process.pid)).toBe(true);
  expect(isLocalPidAlive(0)).toBe(false);
  expect(isLocalPidAlive(-5)).toBe(false);
  expect(isLocalPidAlive(2_147_480_001)).toBe(false);
});

it("isProcessCommandFailure distinguishes command errors from ENOENT/TypeError", () => {
  expect(isProcessCommandFailure(Object.assign(new Error("killed"), { killed: true }))).toBe(true);
  expect(isProcessCommandFailure(Object.assign(new Error("sig"), { signal: "SIGTERM" }))).toBe(true);
  expect(isProcessCommandFailure(Object.assign(new Error("exit"), { code: 2 }))).toBe(true);
  expect(isProcessCommandFailure(Object.assign(new Error("enoent"), { code: "ENOENT" }))).toBe(false);
  expect(isProcessCommandFailure(new TypeError("bug"))).toBe(false);
});
