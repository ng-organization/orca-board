import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../bin.ts");
const TEST_PORT = 49222;
const TEST_DNS_NAME = "m1.tailnet.example";
const GUI_ERROR_LINE =
  "The Tailscale GUI failed to start: Cannot run Tailscale GUI. Another instance is already running.";
const CJK_PATTERN = /[\u4e00-\u9fff]/u;

const TailscaleCheckReportSchema = z.strictObject({
  ready: z.boolean(),
  backendTarget: z.string(),
  checks: z.strictObject({
    installed: z.boolean(),
    running: z.boolean(),
    magicDns: z.boolean(),
    https: z.boolean(),
    serve: z.boolean(),
    funnelDisabled: z.boolean(),
  }),
  issues: z.array(z.looseObject({ code: z.string(), messageKey: z.string(), message: z.string() })),
  suggestedCommands: z.array(z.string()),
});

type TailscaleCheckOutput = z.infer<typeof TailscaleCheckReportSchema>;
type FakeTailscaleBehavior =
  | { readonly kind: "ready"; readonly port: number }
  | { readonly kind: "gui_error"; readonly extraSensitive: string }
  | { readonly kind: "missing_dns_name" };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function setupWorkspace(): Promise<{ readonly root: string; readonly orcaHome: string; readonly emptyPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "orca-cli-ts-app-660-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const orcaHome = join(root, "orca-home");
  const emptyPath = join(root, "empty-path");
  await mkdir(join(orcaHome, "config"), { recursive: true });
  await mkdir(emptyPath, { recursive: true });
  return { root, orcaHome, emptyPath };
}

async function writeFakeTailscale(wrapperPath: string, behavior: FakeTailscaleBehavior, callsFile: string): Promise<void> {
  const jsPath = `${wrapperPath}.mjs`;
  const jsSource = buildFakeTailscaleJs(behavior, callsFile);
  await writeFile(jsPath, jsSource, "utf8");
  const wrapper = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`;
  await writeFile(wrapperPath, wrapper, { encoding: "utf8", mode: 0o755 });
  await chmod(wrapperPath, 0o755);
}

function buildFakeTailscaleJs(behavior: FakeTailscaleBehavior, callsFile: string): string {
  if (behavior.kind === "gui_error") {
    return `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(${JSON.stringify(`${GUI_ERROR_LINE} (${behavior.extraSensitive})\n`)});
process.exit(0);
`;
  }
  const statusPayload = {
    BackendState: "Running",
    MagicDNSSuffix: "tailnet.example",
    CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: [TEST_DNS_NAME],
    Self: behavior.kind === "ready" ? { DNSName: `${TEST_DNS_NAME}.` } : {},
  };
  const servePayload =
    behavior.kind === "ready"
      ? {
          TCP: { "443": { HTTPS: true } },
          Web: { [`${TEST_DNS_NAME}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${String(behavior.port)}` } } } },
        }
      : {};
  return `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.TAILSCALE_BE_CLI !== "1") { process.stdout.write(${JSON.stringify(`${GUI_ERROR_LINE}\n`)}); process.exit(0); }
if (process.argv[2] === "status" && process.argv[3] === "--json") { process.stdout.write(${JSON.stringify(`${JSON.stringify(statusPayload)}\n`)}); process.exit(0); }
if (process.argv[2] === "serve" && process.argv[3] === "status" && process.argv[4] === "--json") { process.stdout.write(${JSON.stringify(`${JSON.stringify(servePayload)}\n`)}); process.exit(0); }
process.exit(99);
`;
}

async function readCallLines(callsFile: string): Promise<readonly string[]> {
  try {
    return (await readFile(callsFile, "utf8")).split("\n").filter((line) => line.length > 0);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return [];
    throw err;
  }
}

function runTailscaleCheck(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [BIN_PATH, "tailscale", "check", "--port", String(TEST_PORT)], {
      env: { ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

function parseCheckOutput(stdout: string): TailscaleCheckOutput {
  return parseJson(stdout, TailscaleCheckReportSchema);
}

async function runCheckBilingual(baseEnv: Readonly<Record<string, string | undefined>>): Promise<{
  readonly zh: { readonly exitCode: number; readonly stdout: string; readonly data: TailscaleCheckOutput; readonly text: string };
  readonly en: { readonly exitCode: number; readonly stdout: string; readonly data: TailscaleCheckOutput; readonly text: string };
}> {
  const [zhRun, enRun] = await Promise.all([
    runTailscaleCheck({ ...baseEnv, ORCA_LANG: "zh-CN" }),
    runTailscaleCheck({ ...baseEnv, ORCA_LANG: "en" }),
  ]);
  const zhData = parseCheckOutput(zhRun.stdout);
  const enData = parseCheckOutput(enRun.stdout);
  return {
    zh: { exitCode: zhRun.exitCode, stdout: zhRun.stdout, data: zhData, text: zhData.issues.map((i) => i.message).join(" ") },
    en: { exitCode: enRun.exitCode, stdout: enRun.stdout, data: enData, text: enData.issues.map((i) => i.message).join(" ") },
  };
}

function assertBilingualMessages(zhMessage: string, enMessage: string): void {
  expect(zhMessage.trim().length).toBeGreaterThan(0);
  expect(enMessage.trim().length).toBeGreaterThan(0);
  expect(zhMessage).not.toBe(enMessage);
  expect(CJK_PATTERN.test(zhMessage)).toBe(true);
  expect(CJK_PATTERN.test(enMessage)).toBe(false);
}

function assertNoSensitiveLeak(raw: string, forbidden: readonly string[]): void {
  for (const item of forbidden) expect(raw).not.toContain(item);
  const host = hostname().trim();
  expect(host.length >= 4 && raw.includes(host)).toBe(false);
}

it("标准 3：PATH 无 tailscale 时 orca tailscale check 经 ORCA_TAILSCALE_APP_BIN 命中假 App 命令并带 TAILSCALE_BE_CLI=1，且优先使用 PATH 并支持 config.toml [tailscale].bin", async () => {
  const { root, orcaHome, emptyPath } = await setupWorkspace();
  const [pathDir, appDir, cfgDir] = [join(root, "path-bin"), join(root, "app-bin"), join(root, "cfg-bin")];
  for (const dir of [pathDir, appDir, cfgDir]) await mkdir(dir, { recursive: true });

  const appCalls = join(root, "app-calls.jsonl");
  const appBin = join(appDir, "tailscale");
  await writeFakeTailscale(appBin, { kind: "ready", port: TEST_PORT }, appCalls);
  const appFallback = await runTailscaleCheck({ HOME: orcaHome, ORCA_HOME: orcaHome, PATH: emptyPath, ORCA_TAILSCALE_APP_BIN: appBin });
  expect(appFallback.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(appFallback.stdout).not.toContain(TEST_DNS_NAME);
  expect(parseCheckOutput(appFallback.stdout).ready).toBe(true);
  expect((await readCallLines(appCalls)).length).toBeGreaterThanOrEqual(2);

  const [pathCalls, appCalls2] = [join(root, "path-calls.jsonl"), join(root, "app-calls-2.jsonl")];
  const [pathBin, appBin2] = [join(pathDir, "tailscale"), join(appDir, "tailscale-secondary")];
  await writeFakeTailscale(pathBin, { kind: "ready", port: TEST_PORT }, pathCalls);
  await writeFakeTailscale(appBin2, { kind: "ready", port: TEST_PORT }, appCalls2);
  const pathWins = await runTailscaleCheck({ HOME: orcaHome, ORCA_HOME: orcaHome, PATH: pathDir, ORCA_TAILSCALE_APP_BIN: appBin2 });
  expect(pathWins.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseCheckOutput(pathWins.stdout).ready).toBe(true);
  expect((await readCallLines(pathCalls)).length).toBeGreaterThanOrEqual(2);
  expect(await readCallLines(appCalls2)).toEqual([]);

  const cfgCalls = join(root, "cfg-calls.jsonl");
  const cfgBin = join(cfgDir, "tailscale-cfg");
  await writeFakeTailscale(cfgBin, { kind: "ready", port: TEST_PORT }, cfgCalls);
  await writeFile(join(orcaHome, "config", "config.toml"), `[tailscale]\nbin = ${JSON.stringify(cfgBin)}\n`, "utf8");
  const fromConfig = await runTailscaleCheck({
    HOME: orcaHome, ORCA_HOME: orcaHome, PATH: emptyPath, ORCA_TAILSCALE_APP_BIN: join(root, "nonexistent-app-tailscale"),
  });
  expect(fromConfig.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(parseCheckOutput(fromConfig.stdout).ready).toBe(true);
  expect((await readCallLines(cfgCalls)).length).toBeGreaterThanOrEqual(2);
});

it("标准 4：两处都找不到 tailscale 时，orca tailscale check 以中英文 i18n 给出明白提示（缺什么与怎么办）且不泄露路径或域名", async () => {
  const { root, orcaHome, emptyPath } = await setupWorkspace();
  const missingAppBin = join(root, "missing-app", "tailscale");
  const { zh, en } = await runCheckBilingual({ HOME: orcaHome, ORCA_HOME: orcaHome, PATH: emptyPath, ORCA_TAILSCALE_APP_BIN: missingAppBin });

  expect(zh.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(en.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(zh.data.ready).toBe(false);
  expect(en.data.ready).toBe(false);
  expect(zh.data.checks.installed).toBe(false);
  expect(en.data.checks.installed).toBe(false);
  const zhMsg = zh.data.issues[0]?.message ?? "";
  const enMsg = en.data.issues[0]?.message ?? "";
  assertBilingualMessages(zhMsg, enMsg);
  expect(zhMsg).toMatch(/tailscale/iu);
  expect(enMsg).toMatch(/tailscale/iu);
  expect(zhMsg).toMatch(/ORCA_TAILSCALE_BIN|\[tailscale\]\.bin/u);
  expect(enMsg).toMatch(/ORCA_TAILSCALE_BIN|\[tailscale\]\.bin/u);
  assertNoSensitiveLeak(zh.stdout, [root, orcaHome, missingAppBin]);
  assertNoSensitiveLeak(en.stdout, [root, orcaHome, missingAppBin]);
});

it("标准 4：假命令输出非有效 JSON（GUI 报错）时，orca tailscale check 给出明白的中英文 i18n 提示且不泄露敏感信息", async () => {
  const { root, orcaHome, emptyPath } = await setupWorkspace();
  const leakedHome = "/Users/fakeuser/secret";
  const leakedDomain = ["secret-node", "tail-sample", "ts", "net"].join(".");
  const guiBin = join(root, "gui-error-tailscale");
  await writeFakeTailscale(guiBin, { kind: "gui_error", extraSensitive: `${leakedHome} ${leakedDomain}` }, join(root, "gui-calls.jsonl"));

  const { zh, en } = await runCheckBilingual({ HOME: orcaHome, ORCA_HOME: orcaHome, PATH: emptyPath, ORCA_TAILSCALE_APP_BIN: guiBin });
  expect(zh.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(en.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(zh.data.ready).toBe(false);
  expect(en.data.ready).toBe(false);
  expect(zh.data.checks.installed).toBe(true);
  expect(en.data.checks.installed).toBe(true);
  assertBilingualMessages(zh.text, en.text);
  expect(zh.text).toMatch(/ts\.net|ORCA_TAILSCALE_BIN|\[tailscale\]\.bin|TAILSCALE_BE_CLI|GUI|App|路径|CLI/iu);
  expect(en.text).toMatch(/ts\.net|ORCA_TAILSCALE_BIN|\[tailscale\]\.bin|TAILSCALE_BE_CLI|GUI|App|path|binary|CLI/iu);
  assertNoSensitiveLeak(zh.stdout, [root, orcaHome, leakedHome, leakedDomain]);
  assertNoSensitiveLeak(en.stdout, [root, orcaHome, leakedHome, leakedDomain]);
});

it("标准 4：Running 但缺少 Self.DNSName 时，orca tailscale check 给出明白的中英文 i18n 提示且不泄露敏感信息", async () => {
  const { root, orcaHome, emptyPath } = await setupWorkspace();
  const noDnsBin = join(root, "no-dns-tailscale");
  await writeFakeTailscale(noDnsBin, { kind: "missing_dns_name" }, join(root, "nodns-calls.jsonl"));

  const { zh, en } = await runCheckBilingual({ HOME: orcaHome, ORCA_HOME: orcaHome, PATH: emptyPath, ORCA_TAILSCALE_APP_BIN: noDnsBin });
  expect(zh.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(en.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(zh.data.ready).toBe(false);
  expect(en.data.ready).toBe(false);
  expect(zh.data.checks.installed).toBe(true);
  expect(en.data.checks.installed).toBe(true);
  expect(zh.data.checks.running).toBe(true);
  expect(en.data.checks.running).toBe(true);
  assertBilingualMessages(zh.text, en.text);
  expect(zh.text).toMatch(/ts\.net|DNSName|dns\s*name|域名|名字/iu);
  expect(en.text).toMatch(/ts\.net|DNSName|dns\s*name|hostname|domain/iu);
  expect(zh.text).toMatch(/MagicDNS|tailscale|admin|dns|登录|重连|status|check/iu);
  expect(en.text).toMatch(/MagicDNS|tailscale|admin|dns|login|status|check/iu);
  assertNoSensitiveLeak(zh.stdout, [root, orcaHome, TEST_DNS_NAME]);
  assertNoSensitiveLeak(en.stdout, [root, orcaHome, TEST_DNS_NAME]);
});

it("标准 6：CLI 显式配置不存在的 ORCA_TAILSCALE_BIN 或 [tailscale].bin 时不回退到 ORCA_TAILSCALE_APP_BIN", async () => {
  const { root, orcaHome, emptyPath } = await setupWorkspace();
  const appCalls = join(root, "app-calls.jsonl");
  const appBin = join(root, "app-tailscale");
  await writeFakeTailscale(appBin, { kind: "ready", port: TEST_PORT }, appCalls);
  const missingBin = join(root, "does-not-exist-tailscale");

  const envMissing = await runTailscaleCheck({
    HOME: orcaHome, ORCA_HOME: orcaHome, PATH: emptyPath, ORCA_TAILSCALE_BIN: missingBin, ORCA_TAILSCALE_APP_BIN: appBin,
  });
  expect(envMissing.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(parseCheckOutput(envMissing.stdout).checks.installed).toBe(false);
  expect(await readCallLines(appCalls)).toEqual([]);

  await writeFile(join(orcaHome, "config", "config.toml"), `[tailscale]\nbin = ${JSON.stringify(missingBin)}\n`, "utf8");
  const cfgMissing = await runTailscaleCheck({
    HOME: orcaHome, ORCA_HOME: orcaHome, PATH: emptyPath, ORCA_TAILSCALE_APP_BIN: appBin,
  });
  expect(cfgMissing.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(parseCheckOutput(cfgMissing.stdout).checks.installed).toBe(false);
  expect(await readCallLines(appCalls)).toEqual([]);
});
