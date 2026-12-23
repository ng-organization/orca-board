import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { writeSpotlightMarkerOnMac } from "./work-group-spotlight.ts";

const DIR = "/tmp/orca-role.abc";
const MARKER_PATH = `${DIR}/.metadata_never_index`;

afterEach(() => { vi.unstubAllGlobals(); });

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
