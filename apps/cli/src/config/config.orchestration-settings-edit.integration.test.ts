// 改编排设置，要真起子进程才验得了的两件事：两个进程同时改（标准 6）、写到一半被杀（标准 5）。
// packages/host-runtime 里连测试也不许起子进程，所以放在这里。只起 Node 小进程，不起后台，不碰 Tailscale。
// 接口约定见 packages/host-runtime/src/work-groups/orchestration-settings.test.ts 开头。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ORCHESTRATION_OVERRIDE_FILE_NAME, editOrchestrationSettings, loadOrchestrationConfig } from "@orca-board/host-runtime";
import { parse as parseToml } from "smol-toml";
import { afterEach, expect, it } from "vitest";
import { EDIT_CHILD_ENTRY, type EditChildInput } from "./orchestration-settings-edit.integration-helper.ts";

const ORIGINAL = '# 手写说明\n[roles.lead]\neffort = "high" # 行尾注释\n';
const LEAD_EFFORT = ["roles", "lead", "effort"];
const STALL_MINUTES = ["limits", "stall_minutes"];

interface EditChild {
  readonly process: ChildProcessWithoutNullStreams;
  readonly nextWord: () => Promise<string>;
  readonly go: () => void;
  readonly exited: Promise<unknown>;
}

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = once(child, "close");
    child.kill("SIGKILL");
    await closed;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeDirs(): { readonly configDir: string; readonly stateDir: string; readonly overrideFile: string } {
  const root = mkdtempSync(join(tmpdir(), "orca-settings-edit-"));
  roots.push(root);
  const configDir = join(root, "config");
  mkdirSync(configDir);
  const overrideFile = join(configDir, ORCHESTRATION_OVERRIDE_FILE_NAME);
  writeFileSync(overrideFile, ORIGINAL);
  return { configDir, stateDir: join(root, "state"), overrideFile };
}

function startEdit(input: EditChildInput): EditChild {
  const child = spawn(process.execPath, [EDIT_CHILD_ENTRY, JSON.stringify(input)]);
  children.push(child);
  const stderr: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const words = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    process: child,
    exited: once(child, "close"),
    go: () => { child.stdin.write("go\n"); },
    nextWord: async () => {
      const next = await words.next();
      return next.done === true ? `子进程没说话就退出了：${Buffer.concat(stderr).toString("utf8")}` : next.value;
    },
  };
}

it("标准 6：两个进程同时改不同的项，后来的等前一个写完再读，两项都在", async () => {
  const { configDir, stateDir, overrideFile } = makeDirs();
  const first = startEdit({ configDir, stateDir, path: LEAD_EFFORT, value: "max", pauseWhileWriting: true });
  expect(await first.nextWord()).toBe("paused");
  const second = startEdit({ configDir, stateDir, path: STALL_MINUTES, value: 25, pauseWhileWriting: false });
  expect(await second.nextWord()).toBe("waiting");
  first.go();
  expect(await first.nextWord()).toBe("ok");
  await first.exited;
  second.go();
  expect(await second.nextWord()).toBe("ok");
  await second.exited;
  expect(parseToml(readFileSync(overrideFile, "utf8"))).toEqual({ roles: { lead: { effort: "max" } }, limits: { stall_minutes: 25 } });
});

it("标准 5：写临时文件写到一半被杀，原文件逐字节不变；留下的东西不影响下次改", async () => {
  const { configDir, stateDir, overrideFile } = makeDirs();
  const child = startEdit({ configDir, stateDir, path: LEAD_EFFORT, value: "max", pauseWhileWriting: true });
  expect(await child.nextWord()).toBe("paused");
  child.process.kill("SIGKILL");
  await child.exited;
  expect(readFileSync(overrideFile, "utf8")).toBe(ORIGINAL);
  expect(readdirSync(configDir).length).toBeGreaterThan(1);

  const result = await editOrchestrationSettings({
    configDir, stateDir, actor: "liaison", changes: [{ path: STALL_MINUTES, action: "set", value: 25 }],
    waitForLock: () => Promise.reject(new Error("拿着锁的进程已经不在了，不该再等它")),
  });
  expect(result).toMatchObject({ ok: true });
  expect(parseToml(readFileSync(overrideFile, "utf8"))).toEqual({ roles: { lead: { effort: "high" } }, limits: { stall_minutes: 25 } });
  await expect(loadOrchestrationConfig({ localOverridePath: overrideFile })).resolves.toMatchObject({ version: result.ok ? result.version : "" });
});
