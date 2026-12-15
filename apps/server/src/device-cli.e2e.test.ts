// #571 验收预写（#428-2 后台：设备列表、撤设备当场断连接、最后使用时间），第 6 条：
// `orca device ls`、`orca device revoke <编号>` 对真后台跑通（不用假后台）。
// 隔离 HOME / ORCA_HOME / ORCA_URL / HC_SESSION / XDG_*，不碰交办人真实配置或会话。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ListDevicesOutputSchema,
  RevokeDeviceOutputSchema,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  bootServer,
  createClock,
  runPairingCleanups,
  statusAndCode,
} from "./device-pairing-test-fixture.ts";
import {
  deviceApi,
  pairNamedDevice,
  runDeviceRevokeCleanups,
} from "./device-revoke-test-fixture.ts";
import type { RunningServer } from "./index.ts";

const CLI_BIN = resolve(import.meta.dirname, "../../cli/src/bin.ts");
const CliErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    aiHint: z.string(),
  }),
});

const cliCleanups: Array<() => void> = [];

afterEach(async () => {
  while (cliCleanups.length > 0) cliCleanups.pop()?.();
  await runDeviceRevokeCleanups();
  await runPairingCleanups();
});

interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function prepareIsolatedCliHome(ownerToken: string): {
  readonly root: string;
  readonly cliHome: string;
  readonly xdgBase: string;
} {
  const root = mkdtempSync(join(tmpdir(), "orca-device-cli-571-"));
  cliCleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const cliHome = join(root, "cli-home");
  const xdgBase = join(root, "xdg");
  mkdirSync(join(cliHome, "config"), { recursive: true, mode: 0o700 });
  for (const sub of ["config", "data", "state", "cache", "runtime"]) {
    mkdirSync(join(xdgBase, sub), { recursive: true, mode: 0o700 });
  }
  writeFileSync(
    join(cliHome, "config", "owner-credential.json"),
    `${JSON.stringify({ token: ownerToken })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return { root, cliHome, xdgBase };
}

function runOrcaCli(
  cliEnv: { readonly root: string; readonly cliHome: string; readonly xdgBase: string },
  server: RunningServer,
  args: readonly string[],
): Promise<CliRunResult> {
  return new Promise<CliRunResult>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd: cliEnv.root,
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: cliEnv.cliHome,
        ORCA_HOME: cliEnv.cliHome,
        ORCA_URL: server.baseUrl,
        HC_SESSION: "orca-device-cli-571-isolated",
        XDG_CONFIG_HOME: join(cliEnv.xdgBase, "config"),
        XDG_DATA_HOME: join(cliEnv.xdgBase, "data"),
        XDG_STATE_HOME: join(cliEnv.xdgBase, "state"),
        XDG_CACHE_HOME: join(cliEnv.xdgBase, "cache"),
        XDG_RUNTIME_DIR: join(cliEnv.xdgBase, "runtime"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

it("第 6 条：`orca device ls`、`orca device revoke <编号>` 对真后台跑通，撤后设备立刻失效且重复撤回 DEVICE_NOT_FOUND", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const cliEnv = prepareIsolatedCliHome(server.ownerToken);

  const devA = await pairNamedDevice(server, clock, "Phone CLI");
  const devB = await pairNamedDevice(server, clock, "Laptop CLI");

  const lsBefore = await runOrcaCli(cliEnv, server, ["device", "ls"]);
  expect(lsBefore.exitCode, `stdout:\n${lsBefore.stdout}\nstderr:\n${lsBefore.stderr}`).toBe(0);
  const beforeData = parseJson(lsBefore.stdout, ListDevicesOutputSchema);
  expect(beforeData.currentDeviceId).toBeNull();
  expect(beforeData.devices.map((d) => d.id).sort()).toEqual([devA.device.id, devB.device.id].sort());
  expect(beforeData.devices.find((d) => d.id === devA.device.id)?.name).toBe("Phone CLI");

  const revokeA = await runOrcaCli(cliEnv, server, ["device", "revoke", devA.device.id]);
  expect(revokeA.exitCode, `stdout:\n${revokeA.stdout}\nstderr:\n${revokeA.stderr}`).toBe(0);
  const revokeData = parseJson(revokeA.stdout, RevokeDeviceOutputSchema);
  expect(revokeData.deviceId).toBe(devA.device.id);

  // 被 CLI 撤掉的设备凭证立刻被真后台拒绝（401）
  expect(statusAndCode(await deviceApi(server, "GET", "/agents", { token: devA.token }))).toEqual({
    status: 401,
    code: "UNAUTHORIZED",
  });

  const lsAfter = await runOrcaCli(cliEnv, server, ["device", "ls"]);
  expect(lsAfter.exitCode, `stdout:\n${lsAfter.stdout}\nstderr:\n${lsAfter.stderr}`).toBe(0);
  const afterData = parseJson(lsAfter.stdout, ListDevicesOutputSchema);
  expect(afterData.devices.map((d) => d.id)).toEqual([devB.device.id]);

  // 重复撤已撤设备与撤不存在设备都返回 DEVICE_NOT_FOUND
  for (const missingId of [devA.device.id, "dev:000000000000000000000000"]) {
    const failed = await runOrcaCli(cliEnv, server, ["device", "revoke", missingId]);
    expect(failed.exitCode).toBe(1);
    expect(parseJson(failed.stderr, CliErrorSchema).error.code).toBe("DEVICE_NOT_FOUND");
  }
});
