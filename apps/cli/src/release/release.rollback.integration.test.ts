// #877 验收预写（AC2 切换与核对 + AC3 手动退回）：停旧服 → 0600 upgrade-before 备份（独立轮转）→ 替身绑自带运行时 <shimsDir>/runtime/node（新包 nodeVersion 变化时同步换运行时与摘要）→ 原子切 current 与收据
// → 拉起后核对 /health 与 GET / → Tailscale 非阻塞复查 → 清理旧版本前核对替身引用；核对失败先停新服务并等进程退出再恢复库、切回旧版、拉起旧服务；
// 以及 orca upgrade --rollback [--yes]。脚手架与对实现的黑盒口径约定见 release-upgrade.integration-helper.ts。
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { readdir, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson } from "@orca-board/contract";
import { computeSnapshotDigest } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../index.ts";
import {
  NEW, NEW_BUILD, NODE, OLD, currentId, disposeUpgradeWorlds, lockFile, metadata, outOf, preRollbackBackups, runUp, runUpgrade, shimNodeOf, stateFile, upgradeBackups, upgradeWorld,
  type UpgradeWorld, type UpgradeWorldOptions,
} from "../testing/release-upgrade.integration-helper.ts";
import {
  BUILD_ID, DEFAULT_RECEIPT, ROWS, addDeviceRow, countRows, isStartCmd, isStopCmd, outboundUrls, readText, writeText, type CliRun, type Sandbox,
} from "../testing/setup-doctor.integration-helper.ts";

const [NEXT_MODEL, NEXT_NODE, OK] = ["gemini-helium-877-next", "26.14.0", CLI_EXIT_CODES.OK] as const;
const noWal = (db: string): boolean => !existsSync(`${db}-wal`) && !existsSync(`${db}-shm`);
/** <shimsDir>/runtime/node 是否为独立可执行的普通文件（非软链），且字节与 from（新版 bin/node）一致。 */
const runtimeState = (sb: Sandbox, from: string): Record<string, boolean> => {
  const info = existsSync(shimNodeOf(sb)) ? lstatSync(shimNodeOf(sb)) : null;
  return { file: info?.isFile() === true, exec: ((info?.mode ?? 0) & 0o111) !== 0, same: info !== null && readFileSync(shimNodeOf(sb)).equals(readFileSync(from)) };
};

afterEach(disposeUpgradeWorlds);

/** 这份里的包和已装旧版都在替身快照 manifest.json 里写明 nodeVersion，新包另把默认编排表的模型换成 NEXT_MODEL。 */
const world = (o: UpgradeWorldOptions = {}): Promise<UpgradeWorld> => upgradeWorld({ nodeVersion: NODE, ...o });
const upgrade = (w: UpgradeWorld, nodeVersion: string = NODE): Promise<CliRun> => runUpgrade(w, { nodeVersion, nextModel: NEXT_MODEL });
async function upgraded(o: UpgradeWorldOptions = {}): Promise<UpgradeWorld> {
  const w = await world(o);
  const run = await upgrade(w);
  expect(run.exitCode, outOf(run)).toBe(OK);
  return w;
}

async function seedBackups(sb: Sandbox): Promise<readonly string[]> {
  const upgradeNames = ["0.5.0", "0.6.0", "0.7.0", "0.8.0"].map((v, i) => `upgrade-before-${v}-2026-12-0${String(i + 1)}T00-00-00-000Z.sqlite`);
  const migrationNames = [13, 14, 15, 16].map((v, i) => `migration-v${String(v)}-2026-12-0${String(i + 1)}T00-00-00-000Z.sqlite`);
  for (const [i, name] of [...upgradeNames, ...migrationNames].entries()) {
    const at = new Date(Date.UTC(2026, 11, 1 + (i % 4)));
    await writeText(join(sb.backupsDir, name), "backup\n", 0o600).then(() => utimes(join(sb.backupsDir, name), at, at));
  }
  return upgradeNames;
}
const ReceiptSchema = z.looseObject({ version: z.string(), releaseSeq: z.number().nullable(), buildId: z.string(), previousVersion: z.string().optional(), previousBackupPath: z.string().optional() });

// ---------- AC2：切换与三项核对 ----------
it("AC2: 正常升级：停旧服后才写 0600 的 upgrade-before 备份（独立留最近 3 份、不动 migration-v*），替身绑 <shimsDir>/runtime/node（不借 versions/ 与 current/bin/node，运行时为独立可执行文件），原子切 current 并更新收据，拉起后核对 /health 与 GET /，列出默认编排表变化的模型；Tailscale 复查不通只报指引不退回", async () => {
  const w = await world({ tailscale: { https: true, serveFails: true } });
  const { sb, board, host } = w;
  const seeded = await seedBackups(sb);
  const run = await upgrade(w);
  const out = outOf(run);
  expect(run.exitCode, out).toBe(OK);
  const names = upgradeBackups(sb);
  const fresh = names.filter((n) => !seeded.includes(n));
  const freshPath = join(sb.backupsDir, fresh[0] ?? "missing");
  expect({ fresh: fresh.length, from: fresh[0]?.includes(OLD), kept: names.filter((n) => seeded.includes(n)), migration: (await readdir(sb.backupsDir)).filter((n) => n.startsWith("migration-v")).length })
    .toEqual({ fresh: 1, from: true, kept: seeded.slice(2), migration: 4 });
  expect({ mode: (await stat(freshPath)).mode & 0o777, rows: countRows(freshPath), atStop: board.stopBackups, atStart: board.startBackups.includes(fresh[0] ?? "?"), state: (board.startState ?? "") !== "" })
    .toEqual({ mode: 0o600, rows: ROWS, atStop: seeded, atStart: true, state: true });
  const hitsAfter = board.hits.slice(board.hitsAtNewStart);
  expect({ current: currentId(sb), versions: (await readdir(join(sb.installRoot, "versions"))).sort(), running: board.running.id, up: host.up, probed: ["/health", "/"].filter((p) => !hitsAfter.includes(p)) })
    .toEqual({ current: NEW, versions: [NEW, OLD].sort(), running: NEW, up: true, probed: [] });
  expect(parseJson(await readText(sb.receiptFile), ReceiptSchema)).toMatchObject({ version: NEW, releaseSeq: 10, buildId: NEW_BUILD, previousVersion: OLD, previousBackupPath: freshPath });
  for (const shim of ["git", "gh"]) {
    const text = await readText(join(sb.binDir, shim));
    expect({ shim, node: text.includes(`'${shimNodeOf(sb)}'`), current: text.includes(sb.currentNode), versions: text.includes(`${sb.installRoot}/versions/`) }, text).toEqual({ shim, node: true, current: false, versions: false });
  }
  expect(runtimeState(sb, join(sb.installRoot, "versions", NEW, "bin", "node"))).toEqual({ file: true, exec: true, same: true });
  expect({ state: existsSync(stateFile(sb)), lock: existsSync(lockFile(sb)), model: out.includes(NEXT_MODEL), tailscale: /tailscale/iu.test(out), stopAfterNew: board.log.slice(board.logAtNewStart + 1).some((e) => isStopCmd(e.cmd)), outbound: outboundUrls.filter((u) => !u.includes(".ts.net")) })
    .toEqual({ state: false, lock: false, model: true, tailscale: true, stopAfterNew: false, outbound: [] });
});

const ShimManifestSchema = z.looseObject({ nodeVersion: z.string().optional() });
it("AC2: 新包 nodeVersion 变化（26.13.1 → 26.14.0）时升级同步把 <shimsDir>/runtime/node 换成新包 bin/node，替身快照 manifest.json 记入新 nodeVersion，ORCA_BOARD_SHIM_DIGEST 与已装快照摘要一致", async () => {
  const w = await world();
  const run = await upgrade(w, NEXT_NODE);
  expect(run.exitCode, outOf(run)).toBe(OK);
  expect(runtimeState(w.sb, join(w.sb.installRoot, "versions", NEW, "bin", "node"))).toEqual({ file: true, exec: true, same: true });
  for (const shim of ["git", "gh"]) {
    const text = await readText(join(w.sb.binDir, shim));
    const snap = /^exec\s+'[^']+'\s+'([^']+)\/[^/']+\.mjs'/mu.exec(text)?.[1] ?? join(w.sb.root, "no-snapshot");
    const [digest, manifest] = [await computeSnapshotDigest(snap), existsSync(join(snap, "manifest.json")) ? parseJson(readFileSync(join(snap, "manifest.json"), "utf8"), ShimManifestSchema) : null];
    expect({ shim, node: text.includes(`'${shimNodeOf(w.sb)}'`), nodeVersion: manifest?.nodeVersion?.replace(/^v/u, ""), digest: /ORCA_BOARD_SHIM_DIGEST='([0-9a-f]{64})'/u.exec(text)?.[1] }, text)
      .toEqual({ shim, node: true, nodeVersion: NEXT_NODE, digest: digest.ok ? digest.digest : "invalid-snapshot" });
  }
});

it("AC2: 清理更早旧版本目录前核对替身引用：替身仍指向 versions/0.8.0 时绝不让它悬空（跳过删除并告警，或先把替身刷到 <shimsDir>/runtime/node），也绝不改绑 current/bin/node", async () => {
  const w = await world({ shimNode: (sb) => join(sb.installRoot, "versions", "0.8.0", "bin", "node") });
  const old = join(w.sb.installRoot, "versions", "0.8.0");
  await writeText(join(old, "bin", "node"), "#!/bin/sh\necho v26.13.1\n", 0o755).then(() => writeText(join(old, "release-metadata.json"), `${JSON.stringify(metadata("0.8.0", 8, "build-877-080"))}\n`));
  const run = await upgrade(w);
  expect(run.exitCode, outOf(run)).toBe(OK);
  const texts = await Promise.all(["git", "gh"].map((s) => readText(join(w.sb.binDir, s))));
  const refs = texts.flatMap((t) => [...t.matchAll(/\/versions\/([^/'"\s]+)\//gu)].map((m) => m[1] ?? ""));
  expect({ current: currentId(w.sb), dangling: refs.filter((id) => !existsSync(join(w.sb.installRoot, "versions", id))), warned: !refs.includes("0.8.0") || outOf(run).includes("0.8.0"), borrowed: texts.some((t) => t.includes(w.sb.currentNode)) })
    .toEqual({ current: NEW, dangling: [], warned: true, borrowed: false });
});

// ---------- AC2：先停服再自动退回 ----------
it.each([
  { label: "/health.buildId 与新版不符", faults: { badBuild: true } },
  { label: "GET / 首页主 JS 入口仍是旧版", faults: { staleIndex: true } },
])("AC2: 拉起后核对失败（$label）时先停新服务并等进程真正退出，再恢复升级前备份库、切回旧 current、拉起旧服务并核对健康", async ({ faults }) => {
  const w = await world({ ...faults, stopPolls: 3 });
  w.board.onNewStart = () => { addDeviceRow(w.sb.dbFile); };
  const run = await upgrade(w);
  expect(run.exitCode).not.toBe(OK);
  const after = w.board.log.slice(w.board.logAtNewStart + 1);
  const boundary = after.find((e) => e.current === OLD || e.ino !== w.board.inoAtNewStart);
  expect({ started: w.board.newStarted, stoppedNew: after.some((e) => isStopCmd(e.cmd)), newAliveAtRestore: boundary?.newAlive, restartedOld: after.some((e) => isStartCmd(e.cmd) && e.current === OLD) })
    .toEqual({ started: true, stoppedNew: true, newAliveAtRestore: false, restartedOld: true });
  expect({ current: currentId(w.sb), rows: countRows(w.sb.dbFile), noWal: noWal(w.sb.dbFile), running: w.board.running.id, up: w.host.up, state: existsSync(stateFile(w.sb)) })
    .toEqual({ current: OLD, rows: ROWS, noWal: true, running: OLD, up: true, state: false });
  expect(parseJson(await readText(w.sb.receiptFile), ReceiptSchema)).toMatchObject({ version: OLD, releaseSeq: DEFAULT_RECEIPT.releaseSeq, buildId: BUILD_ID });
});

it("AC2: 自动退回时新服务停不下来（停服命令被拒）就报错中止：绝不覆盖库，保留 upgrade-state.json 供手动处理", async () => {
  const w = await world({ badBuild: true, failStopAfterNew: true });
  w.board.onNewStart = () => { addDeviceRow(w.sb.dbFile); };
  const run = await upgrade(w);
  expect({ ok: run.exitCode === OK, started: w.board.newStarted, rows: countRows(w.sb.dbFile).devices, state: existsSync(stateFile(w.sb)) }).toEqual({ ok: false, started: true, rows: ROWS.devices + 1, state: true });
});

it("AC2: 线上库开了 WAL 且旁边确有 -wal/-shm 时，自动退回恢复库会清掉它们，恢复后读到的是备份里的内容", async () => {
  const w = await world({ badBuild: true });
  const initWal = new DatabaseSync(w.sb.dbFile);
  initWal.exec("PRAGMA journal_mode = WAL;");
  initWal.close();
  const reader = new DatabaseSync(w.sb.dbFile, { readOnly: true });
  let walReady = false;
  let run: CliRun;
  try {
    w.board.onNewStart = () => {
      reader.prepare("SELECT COUNT(*) AS n FROM devices").get();
      addDeviceRow(w.sb.dbFile);
      walReady = existsSync(`${w.sb.dbFile}-wal`) && existsSync(`${w.sb.dbFile}-shm`);
    };
    run = await upgrade(w);
  } finally {
    reader.close();
  }
  expect({ ok: run.exitCode === OK, walReady, current: currentId(w.sb), noWal: noWal(w.sb.dbFile), rows: countRows(w.sb.dbFile) })
    .toEqual({ ok: false, walReady: true, current: OLD, noWal: true, rows: ROWS });
});

// ---------- AC3：手动 orca upgrade --rollback ----------
it.each([
  { lang: "en", warn: /lost|discard/iu, pair: /pair|device/iu },
  { lang: "zh-CN", warn: /丢/u, pair: /配对|设备/u },
])("AC3: 非交互的 orca upgrade --rollback（$lang）缺 --yes 时打印固定警告（新配对与已查看标记会丢、现库另存 pre-rollback）并拒跑", async ({ lang, warn, pair }) => {
  const w = await upgraded();
  const mark = w.host.commands.length;
  const run = await runUp(w, ["upgrade", "--rollback"], { ORCA_LANG: lang });
  const out = outOf(run);
  expect({ ok: run.exitCode === OK, warn: warn.test(out), pair: pair.test(out), pre: out.includes("pre-rollback"), yes: out.includes("--yes"), switched: w.host.commands.slice(mark).filter((c) => isStopCmd(c.cmd) || isStartCmd(c.cmd)).length, current: currentId(w.sb) })
    .toEqual({ ok: false, warn: true, pair: true, pre: true, yes: true, switched: 0, current: NEW });
});

it("AC3: orca upgrade --rollback --yes 先停服并等进程退出，把现库 0600 另存为 backups/pre-rollback-*.sqlite，再恢复 previousBackupPath、切回 previousVersion 并拉起核对健康", async () => {
  const w = await upgraded({ stopPolls: 2 });
  addDeviceRow(w.sb.dbFile);
  const [mark, ino] = [w.board.log.length, statSync(w.sb.dbFile).ino];
  const run = await runUp(w, ["upgrade", "--rollback", "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(OK);
  const after = w.board.log.slice(mark);
  const pre = preRollbackBackups(w.sb);
  expect({ stopped: after.some((e) => isStopCmd(e.cmd)), aliveAtRestore: after.find((e) => e.current === OLD || e.ino !== ino)?.newAlive, pre: pre.length, current: currentId(w.sb), rows: countRows(w.sb.dbFile), noWal: noWal(w.sb.dbFile), running: w.board.running.id, up: w.host.up })
    .toEqual({ stopped: true, aliveAtRestore: false, pre: 1, current: OLD, rows: ROWS, noWal: true, running: OLD, up: true });
  expect({ mode: (await stat(pre[0] ?? "")).mode & 0o777, rows: countRows(pre[0] ?? ""), warned: outOf(run).includes("pre-rollback") }).toEqual({ mode: 0o600, rows: { ...ROWS, devices: ROWS.devices + 1 }, warned: true });
  expect(parseJson(await readText(w.sb.receiptFile), ReceiptSchema)).toMatchObject({ version: OLD, releaseSeq: DEFAULT_RECEIPT.releaseSeq, buildId: BUILD_ID });
});

it("AC3: 手动 orca upgrade --rollback --yes 时服务停不下来（停服命令被拒）就报错中止：库文件字节不变、current 没切、不写 pre-rollback 备份", async () => {
  const w = await upgraded();
  addDeviceRow(w.sb.dbFile);
  const dbBefore = readFileSync(w.sb.dbFile);
  w.board.failStop = true;
  const run = await runUp(w, ["upgrade", "--rollback", "--yes"]);
  expect({ ok: run.exitCode === OK, current: currentId(w.sb), dbDiff: Buffer.compare(readFileSync(w.sb.dbFile), dbBefore), pre: preRollbackBackups(w.sb).length })
    .toEqual({ ok: false, current: NEW, dbDiff: 0, pre: 0 });
});
