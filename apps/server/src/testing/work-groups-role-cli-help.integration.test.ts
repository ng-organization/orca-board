// 验收测试：角色手里的 orca 认 --help。真起一个角色，在它目录里真跑那份 orca（子进程）。
// 只查「现有的命令都列着」，不查「只有这些」：以后加了命令不用改这里。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { RunningServer } from "../index.ts";
import { runCleanups } from "./work-group-server-test-fixture.ts";
import { bootOn, createRefreshHarness, runOrca, startLead, stopServers, type RefreshHarness, type Role } from "./work-groups-role-cli-refresh-test-fixture.ts";

afterEach(async () => {
  await stopServers();
  await runCleanups();
});

const WORK_GROUP = ["report", "start", "list", "dispatch", "queue", "get", "wait", "spawn", "disband", "merge", "device check"];
const SLOTS = ["list", "acquire", "release"];
const COMMANDS = [...WORK_GROUP.map((cmd) => `work-group ${cmd}`), ...SLOTS.map((cmd) => `slots ${cmd}`)];

async function role(): Promise<{ readonly h: RefreshHarness; readonly server: RunningServer; readonly lead: Role }> {
  const h = await createRefreshHarness();
  const server = await bootOn(h);
  return { h, server, lead: await startLead(h, server) };
}

it("orca --help 列出它自己认的每个命令，退出码 0", async () => {
  const { h, server, lead } = await role();
  const res = await runOrca(h, lead, server, ["--help"]);
  expect(res.code, res.output).toBe(0);
  const text = res.output.replace(/\s+/gu, " ");
  expect(COMMANDS.filter((cmd) => !text.includes(cmd))).toEqual([]);
});

it("这台设备上还装着完整版 orca 时，--help 照样列它自己的，不转给完整版", async () => {
  const { h, server, lead } = await role();
  const full = join(h.root, "full");
  mkdirSync(full);
  writeFileSync(join(full, "orca"), "#!/bin/sh\necho FULL-VERSION\n", { mode: 0o755 });
  const res = await runOrca(h, lead, server, ["--help"], full);
  expect(res.output).not.toContain("FULL-VERSION");
  expect(res.output).toContain("work-group");
});

it("（现在就绿，防误伤）别的不认的参数和命令照旧报错", async () => {
  const { h, server, lead } = await role();
  const tries = [["--halp"], ["--version"], ["frobnicate"], ["work-group", "frobnicate"], []];
  const results = await Promise.all(tries.map((args) => runOrca(h, lead, server, args)));
  expect(results.map((res) => res.code === 0)).toEqual(tries.map(() => false));
});
