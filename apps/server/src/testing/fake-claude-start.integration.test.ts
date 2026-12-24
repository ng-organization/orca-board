// 假 Claude 的脚本在同一个 root 里会被后来的启动重写；先起的进程这时可能正在读它。
// 这里把每次写脚本拆成「清空 → 写入」两步，在中间用真 node 跑一遍磁盘上的脚本，不靠进程调度碰运气。
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { startFakeClaude, type FakeClaudeOptions } from "../board-header-statusline-claude-test-fixture.ts";
import { cleanupTelemetry } from "../conversation-header-test-fixture.ts";

const midWrite = vi.hoisted((): { probe: (() => void) | undefined } => ({ probe: undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const writeFileSync: typeof real.writeFileSync = (file, data, options) => {
    if (midWrite.probe !== undefined) {
      real.writeFileSync(file, "", options);
      midWrite.probe();
    }
    real.writeFileSync(file, data, options);
  };
  return { ...real, writeFileSync };
});

const roots: string[] = [];

afterEach(async () => {
  midWrite.probe = undefined;
  await cleanupTelemetry();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it("keeps the scripts whole for a fake Claude that reads them while another one is starting", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "orca-fake-claude-start-")));
  roots.push(root);
  const options: FakeClaudeOptions = { root, home: root, accountDir: root, cwd: root, sessionId: "sid", skipSessionFile: true };
  await startFakeClaude(options);

  const script = join(root, "fake-claude.mjs");
  const clockShift = join(root, "clock-shift.mjs");
  const seen: { readonly code: number | null; readonly ready: boolean; readonly clockShiftWhole: boolean }[] = [];
  midWrite.probe = () => {
    const run = spawnSync(process.execPath, [script, "sid", "--skip-session-file"], {
      input: "", encoding: "utf8", timeout: 5_000, env: { CLAUDE_CONFIG_DIR: root },
    });
    seen.push({ code: run.status, ready: run.stdout.includes('"id":0'), clockShiftWhole: fs.readFileSync(clockShift, "utf8").includes("Date.now") });
  };
  await startFakeClaude(options);

  expect(seen.length).toBeGreaterThan(0);
  expect(seen).toEqual(seen.map(() => ({ code: 0, ready: true, clockShiftWhole: true })));
});
