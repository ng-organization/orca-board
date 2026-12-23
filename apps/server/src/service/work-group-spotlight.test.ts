import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { REMOTE } from "../testing/work-group-core-test-fixture.ts";
import { closeMemorySpawns, startMemorySpawn } from "../testing/work-group-memory-spawn-test-fixture.ts";
import { writeSpotlightMarkerOnMac } from "./work-group-spotlight.ts";

const DIR = "/tmp/orca-role.abc";
const MARKER_PATH = `${DIR}/.metadata_never_index`;

afterEach(async () => {
  vi.unstubAllGlobals();
  await closeMemorySpawns();
});

async function mark(options: {
  readonly host: "darwin" | "linux";
  readonly machine: string;
  readonly dirPath?: string;
  readonly exec?: () => Promise<HerdrExecResult>;
}) {
  vi.stubGlobal("process", { ...process, platform: options.host });
  const calls: RemoteExecParams[] = [];
  const warn = vi.fn();
  await writeSpotlightMarkerOnMac({
    client: {
      execOnMachine: (params) => {
        calls.push(params);
        return options.exec?.() ?? Promise.resolve(fakeHcExecResult());
      },
    },
    logger: { warn },
  }, options.machine, options.dirPath ?? DIR);
  return { calls, warn };
}

it("本机是 macOS 才写，只发一条命令，不问 uname", async () => {
  const mac = await mark({ host: "darwin", machine: LOCAL_MACHINE_CODE });
  expect(mac.calls.map((c) => c.argv)).toEqual([["touch", "--", MARKER_PATH]]);
  expect(mac.calls[0]?.onLocalCore).toBe(true);
  expect((await mark({ host: "linux", machine: LOCAL_MACHINE_CODE })).calls).toEqual([]);
});

it("远端不看主控机系统，判断和写标记合成一条命令，路径当参数传", async () => {
  for (const host of ["darwin", "linux"] as const) {
    const { calls } = await mark({ host, machine: "box2" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.machineName).toBe("box2");
    expect(calls[0]?.argv[2]).toContain("uname -s");
    expect(calls[0]?.argv[2]).not.toContain(DIR);
    expect(calls[0]?.argv.at(-1)).toBe(MARKER_PATH);
  }
});

it.each([
  { how: "退出码非 0", exec: () => Promise.resolve(fakeHcExecResult({ code: 1 })) },
  { how: "超时", exec: () => Promise.resolve(fakeHcExecResult({ code: null, timedOut: true })) },
  { how: "端口拒绝", exec: () => Promise.reject(new Error("offline")) },
])("$how 时不抛错，只记一条 warn", async ({ exec }) => {
  expect((await mark({ host: "linux", machine: "box2", exec })).warn).toHaveBeenCalledTimes(1);
});

it.each(["", "tmp/x", "/", "//", "/tmp/../x", "/tmp/a\nb", "/tmp/a\u0007b"])("不干净的路径 %j 不执行命令", async (dirPath) => {
  const { calls, warn } = await mark({ host: "darwin", machine: LOCAL_MACHINE_CODE, dirPath });
  expect(calls).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(1);
});

it.each([
  { how: "退出码非 0，原文在 stderr", exec: () => Promise.resolve(fakeHcExecResult({ code: 73, stderr: "raw-owner@example.com" })), says: /\bexit code 73\b/u },
  { how: "超时", exec: () => Promise.resolve(fakeHcExecResult({ code: null, timedOut: true, stderr: "raw-owner@example.com" })), says: /timed out/u },
  { how: "抛异常", exec: () => Promise.reject(new Error("raw-owner@example.com /home/raw-owner/private")), says: /^call_failed$/u },
  { how: "抛异常，带原因码", exec: () => Promise.reject(Object.assign(new Error("raw-owner@example.com"), { code: "ECONNRESET" })), says: /^ECONNRESET$/u },
])("$how：日志只写原因，目录的家目录写成 ~", async ({ exec, says }) => {
  const { warn } = await mark({ host: "linux", machine: "box2", dirPath: "/home/path-owner/tmp/role", exec });
  expect(warn.mock.calls).toEqual([["work_group_spotlight_marker_failed", { machine: "box2", dirPath: "~/tmp/role", reason: expect.any(String) }]]);
  expect(warn.mock.calls[0]?.[1]).toHaveProperty("reason", expect.stringMatching(says));
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/raw-|path-owner/u);
});

it("不干净的路径被拒时，日志里的家目录也写成 ~", async () => {
  const { warn } = await mark({ host: "linux", machine: "box2", dirPath: "/home/path-owner/../x" });
  expect(warn.mock.calls).toEqual([["work_group_spotlight_marker_failed", { machine: "box2", dirPath: "~/../x", reason: "refused unsafe directory path" }]]);
});

// `mktemp` 退 0 但吐的不是角色目录：写标记之前就不认，这段字不进日志，也不拿去 `rm`。
it.each([
  { how: "一行", printed: "/home/raw-owner/.profile: line 3: raw-owner@example.com: not found" },
  { how: "两行", printed: "/home/raw-owner/.profile: line 3: raw-owner@example.com: not found\n/tmp/orca-role.AAAAAAAAAA" },
])("mktemp 吐出以 / 开头的乱文字（$how）：日志里没有原文，没发过 rm", async ({ printed }) => {
  const commands: string[] = [];
  const env = await startMemorySpawn({
    wrap: ({ client, dispatch }) => ({
      client: {
        ...client,
        execOnMachine: (params) => {
          commands.push(params.argv[0] ?? "");
          return params.argv[0] === "mktemp" ? Promise.resolve(fakeHcExecResult({ stdout: `${printed}\n` })) : client.execOnMachine(params);
        },
      },
      dispatch,
    }),
  });
  const groupId = await env.startGroup();
  const before = env.logs.length;
  commands.length = 0;
  const { status, text } = await env.spawn(groupId, { role: "worker", machine: REMOTE, name: "wk" });
  expect(status, text).toBe(503);
  expect(text).toContain("not a directory path");
  expect(JSON.stringify([text, env.logs.slice(before)])).not.toMatch(/raw-/u);
  expect(commands).toContain("mktemp");
  expect(commands).not.toContain("rm");
});
