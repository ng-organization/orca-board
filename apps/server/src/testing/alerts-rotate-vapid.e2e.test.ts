// `orca alerts rotate-vapid` 一条命令对运行中的后台换 VAPID 钥匙。
// 命令由清单里 exposeToOwnerCli: true 的 alerts.rotateVapid 自动生成；这里真跑 apps/cli/src/bin.ts（runOrcaCli 的进程入口，
// apps 之间不许互相引用，所以跟 device-cli.e2e 一样起子进程；起一次 node + CLI 要 1～2 秒，放 e2e 档）。
// 隔离 HOME / ORCA_HOME / XDG_*，交办人凭证写在临时 ORCA_HOME，ORCA_URL 指向测试后台，不碰本机真凭证。
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  GetPushConfigOutputSchema, RotateVapidOutputSchema, SubscribePushOutputSchema, VapidRotatedEventSchema, parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createSubscription, openPush, subscribeBody } from "./alerts-push-inbox-test-fixture.ts";
import {
  SETTLE, bootAlertsServer, callOk, callRaw, openBoardStream, pairAndSubscribe, pushStatusOf, runAlertsCleanups,
  statusAndCode, waitForEvent, type AlertsEnv,
} from "./alerts-server-test-fixture.ts";

afterEach(runAlertsCleanups);

const CLI_BIN = resolve(import.meta.dirname, "../../../cli/src/bin.ts");

interface CliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runOrcaCli(env: AlertsEnv, args: readonly string[]): Promise<CliRun> {
  const cliHome = join(env.root, "cli-home");
  const xdg = join(env.root, "cli-xdg");
  mkdirSync(join(cliHome, "config"), { recursive: true, mode: 0o700 });
  for (const sub of ["config", "data", "state", "cache", "runtime"]) mkdirSync(join(xdg, sub), { recursive: true, mode: 0o700 });
  writeFileSync(join(cliHome, "config", "owner-credential.json"), `${JSON.stringify({ token: env.server.ownerToken })}\n`, { encoding: "utf8", mode: 0o600 });
  return new Promise<CliRun>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd: env.root,
      env: {
        PATH: process.env["PATH"] ?? "", HOME: cliHome, ORCA_HOME: cliHome, ORCA_URL: env.server.baseUrl, HC_SESSION: "orca-alerts-isolated",
        ORCA_TAILSCALE_BIN: join(env.root, "no-tailscale"),
        XDG_CONFIG_HOME: join(xdg, "config"), XDG_DATA_HOME: join(xdg, "data"), XDG_STATE_HOME: join(xdg, "state"),
        XDG_CACHE_HOME: join(xdg, "cache"), XDG_RUNTIME_DIR: join(xdg, "runtime"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", rejectRun);
    child.once("exit", (code) => {
      resolveRun({ exitCode: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

it("`orca alerts rotate-vapid` 换钥后返回新公钥与作废订阅数，旧订阅全清，在线 SSE 当场收到 vapid_rotated，重订后用新钥匙签名推送成功", async () => {
  const env = await bootAlertsServer();
  const stream = await openBoardStream(env);
  const { device: phone, sub: oldSub } = await pairAndSubscribe(env, "Phone", "web.push.apple.com", "mobile");
  const before = await callOk(env, "GET", "/alerts/push/config", phone.token, GetPushConfigOutputSchema);
  expect(await pushStatusOf(env, phone.deviceId)).toMatchObject({ subscribed: true, vapidPublicKeyMatches: true });

  const from = stream.frames.length;
  const run = await runOrcaCli(env, ["alerts", "rotate-vapid"]);
  expect(run.exitCode, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`).toBe(0);
  const rotated = parseJson(run.stdout, RotateVapidOutputSchema);
  expect(rotated.vapidPublicKey).not.toBe(before.vapidPublicKey);
  expect(rotated.invalidatedSubscriptions).toBe(1);
  const key = Buffer.from(rotated.vapidPublicKey, "base64url");
  expect(key.length === 65 && key[0] === 0x04, "new VAPID key is a 65-byte uncompressed P-256 point").toBe(true);

  const event = await waitForEvent(stream, from, VapidRotatedEventSchema, () => true, "vapid_rotated");
  expect(event.vapidPublicKey).toBe(rotated.vapidPublicKey);
  expect(await pushStatusOf(env, phone.deviceId), "old subscription is gone").toMatchObject({ subscribed: false, vapidPublicKeyMatches: false });
  expect((await callOk(env, "GET", "/alerts/push/config", phone.token, GetPushConfigOutputSchema)).vapidPublicKey).toBe(rotated.vapidPublicKey);
  const stale = await callRaw(env, "POST", "/alerts/push/test", phone.token, { deviceId: phone.deviceId });
  expect(statusAndCode(stale)).toEqual({ status: 404, code: "PUSH_SUBSCRIPTION_NOT_FOUND" });
  expect(env.inbox.to(oldSub.endpoint), "nothing goes to the invalidated subscription").toHaveLength(0);

  const renewed = createSubscription("web.push.apple.com", "phone-after-rotate");
  const again = await callOk(env, "POST", "/alerts/push/subscribe", phone.token, SubscribePushOutputSchema, subscribeBody(renewed, "mobile"));
  expect(again.vapidPublicKey).toBe(rotated.vapidPublicKey);
  expect(await pushStatusOf(env, phone.deviceId)).toMatchObject({ subscribed: true, vapidPublicKeyMatches: true });
  const test = await callRaw(env, "POST", "/alerts/push/test", phone.token, { deviceId: phone.deviceId });
  expect(test.status, test.text).toBe(200);
  await vi.waitFor(() => { expect(env.inbox.to(renewed.endpoint)).toHaveLength(1); }, SETTLE);
  const push = env.inbox.to(renewed.endpoint)[0];
  if (push === undefined) throw new Error("no push after re-subscribing");
  expect(openPush(push, renewed).vapidKey, "signed with the rotated key").toBe(rotated.vapidPublicKey);
});
