// #877 验收预写（AC1 + AC2 预检）：orca upgrade 正式版来源（Ed25519 验签 / sha256 / 防降级）、--from-checkout 检出来源、外部托管拒绝、
// upgrade.lock 互斥与死锁回收、upgrade-state.json 残局与 --resume、停服前 4 项预检。切换 / 核对 / 自动与手动退回见 release.rollback.integration.test.ts，
// 卸载见 release.uninstall.integration.test.ts。脚手架与对实现的黑盒口径约定见 release-upgrade.integration-helper.ts。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { InstalledReleaseMetadataSchema, parseJson } from "@orca-board/contract";
import { ORCHESTRATION_OVERRIDE_FILE_NAME } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../index.ts";
import {
  NEW, NEW_BUILD, OLD, TARGET, currentId, disposeUpgradeWorlds, lockFile, metadata, outOf, pemOf, runUp, runUpgrade, stateFile, upgradeWorld, type UpgradeWorld,
} from "../testing/release-upgrade.integration-helper.ts";
import { DEFAULT_RECEIPT, OLD_MARK, isStartCmd, isStopCmd, parseDoc, readText, writeText, type Sandbox } from "../testing/setup-doctor.integration-helper.ts";

const [DEAD_PID, OK] = [99_999_999, CLI_EXIT_CODES.OK] as const;
const GIT = ["/usr/bin/git", "/bin/git"].find((p) => existsSync(p)) ?? "git";
const UNKNOWN = /Unknown command|未知命令|unknown_command/iu;
const execFileP = promisify(execFile);
afterEach(disposeUpgradeWorlds);

const UNTOUCHED = { current: OLD, versions: [OLD], switched: [], up: true, receipt: DEFAULT_RECEIPT, staging: [] };
async function untouched(w: UpgradeWorld): Promise<Record<string, unknown>> {
  const staging = join(w.sb.installRoot, "staging");
  return {
    current: currentId(w.sb), versions: (await readdir(join(w.sb.installRoot, "versions"))).sort(), switched: w.host.commands.filter((c) => isStopCmd(c.cmd) || isStartCmd(c.cmd)).map((c) => c.cmd),
    up: w.host.up, receipt: parseJson(await readText(w.sb.receiptFile), z.unknown()), staging: existsSync(staging) ? await readdir(staging) : [],
  };
}

// ---------- AC1：正式版来源、外部托管拒绝、互斥锁与残局 ----------
it.each(["en", "zh-CN"])("AC1: orca upgrade --help（%s）列出两条来源与 --rollback / --resume / --yes，退出 0，且没有任何跳过验签或放行降级的开关", async (lang) => {
  const w = await upgradeWorld();
  const run = await runUp(w, ["upgrade", "--help"], { ORCA_LANG: lang });
  expect(run.exitCode, run.stderr).toBe(OK);
  expect(["--archive", "--manifest", "--signature", "--from-checkout", "--rollback", "--resume", "--yes"].filter((f) => !run.stdout.includes(f))).toEqual([]);
  expect(run.stdout).not.toMatch(/--(?:no-verify|skip-verify|skip-signature|insecure|allow-downgrade|force)\b/u);
  expect({ cjk: /[一-鿿]/u.test(run.stdout), ...(await untouched(w)) }).toEqual({ cjk: lang === "zh-CN", ...UNTOUCHED });
});

it.each([
  { label: "签名出自另一把钥匙（新包自带该钥匙、环境变量换公钥也无效）", rel: { signer: "other" as const }, extra: [], why: /signature|签名/iu },
  { label: "包体被改（sha256 不符）", rel: { tamper: true }, extra: [], why: /sha-?256|checksum|digest|校验|摘要/iu },
  { label: "releaseSeq 等于已装（9）", rel: { seq: 9 }, extra: [], why: /seq|downgrade|older|降级|序号/iu },
  { label: "releaseSeq 低于已装（8）", rel: { version: "0.8.5", seq: 8 }, extra: [], why: /seq|downgrade|older|降级|序号/iu },
  { label: "带 --no-verify / --skip-verify 想跳过验签", rel: { signer: "other" as const }, extra: ["--no-verify", "--skip-verify"], why: /verify|option|参数|签名/iu },
])("AC1: 正式版来源 $label 时非 0 拒绝，旧服务、current、版本目录、收据与 staging 原封不动", async ({ rel, extra, why }) => {
  const w = await upgradeWorld();
  await writeText(join(w.sb.root, "key-b.pem"), pemOf("other"));
  const run = await runUpgrade(w, rel, extra, { ORCA_RELEASE_PUBLIC_KEY: pemOf("other"), ORCA_RELEASE_PUBLIC_KEY_PATH: join(w.sb.root, "key-b.pem") });
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).not.toMatch(UNKNOWN);
  expect(outOf(run)).toMatch(why);
  expect(await untouched(w)).toEqual(UNTOUCHED);
});

it.each([
  { label: "收据标为 external-pm", receipt: { ...DEFAULT_RECEIPT, installMethod: "external-pm" }, execPath: null },
  { label: "实际运行入口落在 Nix 目录", receipt: DEFAULT_RECEIPT, execPath: "/nix/store/0000000000000000000000000000000a-orca-board-0.9.0/bin/node" },
])("AC1: $label 时 orca upgrade 直接拒绝并提示改用外部包管理器升级，不停服、不动安装", async ({ receipt, execPath }) => {
  const w = await upgradeWorld({ receipt, ...(execPath !== null ? { execPath } : {}) });
  const run = await runUpgrade(w);
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).toMatch(/package manager|brew|nix|包管理/iu);
  expect(await untouched(w)).toEqual({ ...UNTOUCHED, receipt });
});

it.each([
  { label: "存活进程（本进程）持有", pid: process.pid, wantOk: false },
  { label: "已退出进程遗留（死锁）", pid: DEAD_PID, wantOk: true },
])("AC1: <stateDir>/upgrade.lock 由 $label 时：存活则拒绝并发升级且不碰锁，已死则自动回收后完成升级并释放锁", async ({ pid, wantOk }) => {
  const w = await upgradeWorld();
  const lock = `${JSON.stringify({ pid, startedAt: "2026-12-19T00:00:00.000Z" })}\n`;
  await writeText(lockFile(w.sb), lock);
  const run = await runUpgrade(w);
  const out = outOf(run);
  expect(out).not.toMatch(UNKNOWN);
  const lockNow = existsSync(lockFile(w.sb)) ? await readText(lockFile(w.sb)) : null;
  expect({ ok: run.exitCode === OK, current: currentId(w.sb), lock: lockNow, stopped: w.host.commands.some((c) => isStopCmd(c.cmd)), hint: wantOk || /lock|锁|in progress|another|正在/iu.test(out) })
    .toEqual({ ok: wantOk, current: wantOk ? NEW : OLD, lock: wantOk ? null : lock, stopped: wantOk, hint: true });
});

it("AC1: 升级在拉起新服务后被 SIGKILL 留下 upgrade-state.json 与死锁时，orca doctor --json 的 stdout 仍是纯 JSON、stderr 给出 --resume / --rollback 指引；orca upgrade --resume --yes 安全收尾", async () => {
  const w = await upgradeWorld();
  const first = await runUpgrade(w);
  expect(first.exitCode, outOf(first)).toBe(OK);
  expect(w.board.startState ?? "", "拉起新服务那一刻必须已写好 upgrade-state.json").not.toBe("");
  await writeText(stateFile(w.sb), w.board.startState ?? "");
  await writeText(lockFile(w.sb), `${JSON.stringify({ pid: DEAD_PID, startedAt: "2026-12-19T00:00:00.000Z" })}\n`);
  const doctor = await runUp(w, ["doctor", "--json"]);
  expect(() => parseDoc(doctor.stdout)).not.toThrow();
  expect({ resume: doctor.stderr.includes("orca upgrade --resume"), rollback: doctor.stderr.includes("orca upgrade --rollback") }).toEqual({ resume: true, rollback: true });
  const resumed = await runUp(w, ["upgrade", "--resume", "--yes"]);
  expect(resumed.exitCode, outOf(resumed)).toBe(OK);
  expect({ state: existsSync(stateFile(w.sb)), lock: existsSync(lockFile(w.sb)), current: currentId(w.sb), running: w.board.running.id, up: w.host.up }).toEqual({ state: false, lock: false, current: NEW, running: NEW, up: true });
});

// ---------- AC1：--from-checkout 检出来源 ----------
async function gitCheckout(sb: Sandbox, state: "clean" | "dirty" | "ahead"): Promise<string> {
  const dir = join(sb.root, "src-checkout");
  const env = { ...sb.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "verify", GIT_AUTHOR_EMAIL: "verify@example.invalid", GIT_COMMITTER_NAME: "verify", GIT_COMMITTER_EMAIL: "verify@example.invalid" };
  const git = (...args: string[]): Promise<unknown> => execFileP(GIT, ["-C", dir, "-c", "commit.gpgsign=false", ...args], { env });
  await writeText(join(dir, "README.md"), "checkout\n");
  await git("init", "-q", "-b", "main").then(() => git("add", "-A")).then(() => git("commit", "-q", "-m", "base")).then(() => git("update-ref", "refs/remotes/origin/main", "HEAD"));
  if (state === "ahead") await writeText(join(dir, "feature.txt"), "unmerged\n").then(() => git("add", "-A")).then(() => git("commit", "-q", "-m", "unmerged"));
  if (state === "dirty") await writeText(join(dir, "README.md"), "edited but not committed\n");
  return dir;
}

it.each([
  { state: "dirty" as const, why: /dirty|clean|uncommitted|干净|未提交/iu },
  { state: "ahead" as const, why: /origin\/main|ancestor|主干|祖先/iu },
])("AC1: --from-checkout 指向 $state 的检出时拒收：不打包、不停服、不动版本目录", async ({ state, why }) => {
  const w = await upgradeWorld();
  const run = await runUp(w, ["upgrade", "--from-checkout", await gitCheckout(w.sb, state), "--yes"]);
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).toMatch(why);
  expect(await untouched(w)).toEqual(UNTOUCHED);
});

it("AC1: 常驻服务仍指向旧源码检出（未托管）时 --from-checkout 拒绝升级并引导先跑 orca setup --adopt --from-checkout <路径>", async () => {
  const w = await upgradeWorld();
  const unit = `[Unit]\nDescription=orca-board local backend service\n\n[Service]\nType=simple\nExecStart="/usr/bin/node" "${join(w.sb.root, OLD_MARK, "apps", "server", "src", "index.ts")}"\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`;
  await writeText(w.host.serviceFile, unit);
  const run = await runUp(w, ["upgrade", "--from-checkout", await gitCheckout(w.sb, "clean"), "--yes"]);
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).toContain("setup --adopt --from-checkout");
  expect({ ...(await untouched(w)), unit: await readText(w.host.serviceFile) }).toEqual({ ...UNTOUCHED, unit });
});

it("AC1: InstalledReleaseMetadataSchema 接受检出版元数据（version=checkout-<shortSha>、releaseSeq=null、非空 buildId），检出版缺 buildId 或正式版缺序号都拒", () => {
  const base = { schemaVersion: 1, version: "checkout-0123456789ab", releaseSeq: null, commitSha: "c".repeat(40), target: TARGET, nodeVersion: "26.13.1", builtAt: "2026-12-19T00:00:00.000Z", buildId: "build-877-checkout" };
  const variants: readonly Record<string, unknown>[] = [base, { ...base, tag: null }, { ...base, tag: "checkout-0123456789ab" }];
  const accepted = variants.map((v) => InstalledReleaseMetadataSchema.safeParse(v)).flatMap((r) => (r.success ? [r.data] : []));
  expect(accepted[0]).toMatchObject({ version: "checkout-0123456789ab", releaseSeq: null, buildId: "build-877-checkout" });
  const noBuild = variants.flatMap((v) => [Object.fromEntries(Object.entries(v).filter(([k]) => k !== "buildId")), { ...v, buildId: "" }]);
  expect(noBuild.filter((v) => InstalledReleaseMetadataSchema.safeParse(v).success)).toEqual([]);
  expect([InstalledReleaseMetadataSchema.safeParse({ ...metadata(NEW, 10, NEW_BUILD), releaseSeq: null }).success, InstalledReleaseMetadataSchema.safeParse(metadata(NEW, 10, NEW_BUILD)).success]).toEqual([false, true]);
});

// ---------- AC2：停服前 4 项预检（任一失败都绝不停旧服务） ----------
const setUserVersion = (dbFile: string, v: number): Promise<void> => { const db = new DatabaseSync(dbFile); db.exec(`PRAGMA user_version = ${String(v)}`); db.close(); return Promise.resolve(); };
it.each([
  { label: "新版 bin/node 不可执行", rel: { brokenNode: true }, prep: (sb: Sandbox) => writeText(join(sb.root, "noop.txt"), ""), why: /node|executable|可执行/iu },
  { label: "config.toml 第 3 行写错", rel: {}, prep: (sb: Sandbox) => writeText(sb.configFile, '# owner\n[server]\nport = "not-a-number"\n'), why: /config|配置/iu },
  { label: "本地编排覆盖表写坏", rel: {}, prep: (sb: Sandbox) => writeText(join(dirname(sb.configFile), ORCHESTRATION_OVERRIDE_FILE_NAME), "roles = = broken\n"), why: /orchestration|编排|toml/iu },
  { label: "副本试跑迁移失败（user_version 999）", rel: {}, prep: (sb: Sandbox) => setUserVersion(sb.dbFile, 999), why: /migrat|sqlite|database|schema|迁移|数据库/iu },
])("AC2: 停服前预检「$label」失败时立即非 0 退出，绝不停旧服务、不移入新版本目录、线上库字节不变", async ({ rel, prep, why }) => {
  const w = await upgradeWorld();
  await prep(w.sb);
  const [db, dbBefore] = [w.sb.dbFile, await readFile(w.sb.dbFile)];
  const run = await runUpgrade(w, rel);
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).not.toMatch(UNKNOWN);
  expect(outOf(run)).toMatch(why);
  expect({ ...(await untouched(w)), db: Buffer.compare(await readFile(db), dbBefore), wal: existsSync(`${db}-wal`) || existsSync(`${db}-shm`) }).toEqual({ ...UNTOUCHED, db: 0, wal: false });
});

it("AC2: 升级开头旧服务停不下来（停服命令被拒）时立即非 0 中止：库文件字节不变、current 没切、不拉起新版", async () => {
  const w = await upgradeWorld({ failStop: true });
  const dbBefore = await readFile(w.sb.dbFile);
  const run = await runUpgrade(w);
  expect({ ok: run.exitCode === OK, current: currentId(w.sb), db: Buffer.compare(await readFile(w.sb.dbFile), dbBefore), started: w.board.newStarted })
    .toEqual({ ok: false, current: OLD, db: 0, started: false });
});
