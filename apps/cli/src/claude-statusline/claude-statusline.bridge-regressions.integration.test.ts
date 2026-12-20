import { afterEach, expect, it } from "vitest";
import {
  bridgeEnv,
  makeBridgeDirs,
  removeBridgeDirs,
  runBridge,
} from "./statusline-bridge.integration-helper.ts";

afterEach(removeBridgeDirs);

it("prevCmd longer than 255 bytes without slash does not fail with ENAMETOOLONG", async () => {
  const dirs = await makeBridgeDirs();
  const prevCmd = `echo hi # ${"x".repeat(300)}`;
  const run = await runBridge({ env: bridgeEnv(dirs, prevCmd), stdin: "" });
  expect({
    code: run.code,
    signal: run.signal,
    stdout: run.stdout.toString("utf8"),
    stderr: run.stderr.toString("utf8"),
  }).toEqual({
    code: 0,
    signal: null,
    stdout: "hi\n",
    stderr: "",
  });
});
