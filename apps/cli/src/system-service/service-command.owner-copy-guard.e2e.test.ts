import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";
import { REFUSED_BEFORE_ACTING, refusalVerdict, runOrca } from "../shared/owner-copy-guard.e2e-helper.ts";
import {
  MARKER,
  createGuardSandbox,
  freePort,
  listFiles,
  managerCalls,
  seatbeltMark,
  seatbeltSince,
  type GuardSandbox,
  type RunResult,
} from "../shared/owner-copy-sandbox.e2e-helper.ts";

const ACTIONS = ["install", "uninstall", "restart", "status"] as const;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<GuardSandbox> {
  const sb = await createGuardSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

async function serviceFiles(sb: GuardSandbox): Promise<string[]> {
  return [...(await listFiles(join(sb.xdgConfig, "systemd", "user"))), ...(await listFiles(join(sb.home, "Library", "LaunchAgents")))];
}

async function serviceEnvironmentText(sb: GuardSandbox): Promise<string> {
  const sources = [join(sb.xdgState, "orca-board"), join(sb.iso, "state"), join(sb.home, "Library", "LaunchAgents")];
  const texts: string[] = [];
  for (const dir of sources) {
    for (const name of await listFiles(dir)) {
      if (name.endsWith(".env") || name.endsWith(".plist")) texts.push(await readFile(join(dir, name), "utf8"));
    }
  }
  return texts.join("\n");
}

async function runService(action: string, extraArgs: readonly string[], env: Record<string, string>): Promise<RunResult> {
  const port = await freePort();
  return runOrca(["service", action, ...extraArgs, "--port", String(port), "--timeout-ms", "500"], env);
}

const REFUSAL_CASES = ACTIONS.flatMap((action) => [
  { action, way: "不设 ORCA_HOME（默认名 orca-board）", extraArgs: [], isolatedHome: false },
  { action, way: "--name orca-board（另设了单独的 ORCA_HOME）", extraArgs: ["--name", "orca-board"], isolatedHome: true },
]);

describe("#205 1e orca service 的各个动作：调假 systemctl/launchctl 之前被拒，不写单元文件", () => {
  it.each(REFUSAL_CASES)("#205 1e $action，$way", async ({ action, extraArgs, isolatedHome }) => {
    const sb = await sandbox();
    const env = { ...sb.env, [MARKER]: "1", ...(isolatedHome ? { ORCA_HOME: sb.iso } : {}) };
    const since = await seatbeltMark(sb);
    const run = await runService(action, extraArgs, env);
    expect(await refusalVerdict(sb, run, { mentionsOneOf: ["orca-board"], fix: "service", since }), run.stderr).toEqual(REFUSED_BEFORE_ACTING);
    expect(await serviceFiles(sb)).toEqual([]);
    expect(await serviceEnvironmentText(sb)).toBe("");
  });
});

describe("#205 2 设了标记、单独的 ORCA_HOME 和服务名：orca service install 照常装", () => {
  it("#205 2 照常调假服务管理器、写出单元文件，服务环境里有标记", async () => {
    const sb = await sandbox();
    const since = await seatbeltMark(sb);
    await runService("install", [], { ...sb.env, [MARKER]: "1", ORCA_HOME: sb.iso });
    const isolatedName = /orca-board-[0-9a-f]{8}|io\.orca-board\.s-[0-9a-f]{8}/u;
    expect((await managerCalls(sb)).join("\n")).toMatch(isolatedName);
    const files = await serviceFiles(sb);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(isolatedName);
    expect(await serviceEnvironmentText(sb)).toMatch(/ORCA_ISOLATED_RUN/u);
    expect((await seatbeltSince(sb, since)).violations).toEqual([]);
  });
});

describe("#205 3 没设标记：orca service install 用默认名照常装，服务环境里没有标记", () => {
  it("#205 3 照常调假服务管理器装 orca-board，服务环境里没有标记", async () => {
    const sb = await sandbox();
    expect(sb.env[MARKER]).toBeUndefined();
    const since = await seatbeltMark(sb);
    const port = await freePort();
    vi.stubEnv(MARKER, undefined);
    vi.stubEnv("PATH", sb.env["PATH"] ?? "");
    try {
      const deps = createDefaultCliDeps({
        env: { ...sb.env },
        writeStdout: () => undefined,
        writeStderr: () => undefined,
      });
      await runOrcaCli(["service", "install", "--port", String(port), "--timeout-ms", "500"], deps);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await managerCalls(sb)).join("\n")).toMatch(/orca-board\.service|io\.orca-board\.server/u);
    expect(await serviceFiles(sb)).toEqual(expect.arrayContaining([expect.stringMatching(/^(?:orca-board\.service|io\.orca-board\.server\.plist)$/u)]));
    const envText = await serviceEnvironmentText(sb);
    expect(envText).toMatch(/ORCA_SERVICE_MODE/u);
    expect(envText).not.toMatch(/ORCA_ISOLATED_RUN/u);
    expect((await seatbeltSince(sb, since)).violations).toEqual([]);
  });
});
