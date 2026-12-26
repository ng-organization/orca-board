import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  childProcessPath,
  traceToolRuns,
  usableStrace,
} from "./test-runner-isolation.owner-tools.acceptance.integration-helper.ts";

it("#216 7 实跑经 PATH 找到的 git（含 push）、gh：碰交办人那份的只有只读允许的账号级文件", () => {
  const paths = [...new Set([process.env["PATH"] ?? "", childProcessPath()])];
  const strace = usableStrace(paths[0] ?? "");
  if (strace === null) return;
  const scratchRoot = mkdtempSync(join(tmpdir(), "orca-216-owner-tools-"));
  try {
    const runs = paths.map((pathValue) => traceToolRuns(strace, pathValue, scratchRoot));
    expect(runs.flatMap((r) => r.failures)).toEqual([]);
    expect(runs.flatMap((r) => r.violations)).toEqual([]);
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
});
