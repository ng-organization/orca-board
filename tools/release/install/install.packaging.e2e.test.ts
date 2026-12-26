// @reads-real-docs: runReleasePackage 经 git 对象库读取 HEAD 的 docs/reference/third-party-notices.md
// #925 验收预写（AC2）：发版打包闭环与替身安装隔离对齐。
// - `tools/release/release-package.ts --target <本机目标>` 只打一个目标的 .tar.gz（供 --from-checkout 复用，不再白打四个平台），包内带防泄露替身快照
//   `app/shims/`（check-git-push.mjs、check-outbound-github.mjs、owner-quote.mjs、git-push-hooks/pre-push、含 nodeVersion 的 manifest.json）与
//   `app/packages/host-runtime/src/config/orchestration-tables.toml`，release-metadata.json 带非空、非敏感的 buildId；
//   apps/cli/src/release/setup-adopt-checkout.ts 打包时传 `--target`。
// - staging.ts 导出的 `validateStagedAppTree(stagingAppDir)` 缺 `shims/` 必备条目或 orchestration-tables.toml 时报错（按 staging 目录相对路径）。
// - `tools/install-shims.ts` 在 ORCA_ISOLATED_RUN=1 + ORCA_HOME（不传 --bin-dir / --install-dir）下落 `<ORCA_HOME>/bin/{git,gh}` 与 `<ORCA_HOME>/shims`，
//   替身绑定独立运行时 `<ORCA_HOME>/shims/runtime/node`（普通可执行文件，不写死 versions/ 或当前 node 的路径），沙盒 $HOME 默认位置一字不写。
// 打包只用现生成的临时公钥、临时输出目录、单个目标；黑盒口径约定见 install.script.e2e.test.ts 文件头。
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { InstalledReleaseMetadataSchema, RELEASE_PUBLIC_KEY_REPO_PATH, ReleaseBuildIdSchema, formatReleaseArchiveFilename, parseJson } from "@orca-board/contract";
import { DEFAULTS_TOML_REPO_PATH } from "@orca-board/host-runtime";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { INSTALL_SHIMS_SCRIPT, createInstallerFixture, type InstallerFixture } from "../../guard/install-shims/install-shims-test-fixture.ts";
import { HOST_TARGET, NODE_VERSION, REPO_ROOT, newKeyPair, pemOf, runProcess, runReleasePackage, writeNodeShim, type ProcResult } from "./install-release.e2e-helper.ts";
import { listTree, ownerStamp } from "./install-sandbox.e2e-helper.ts";

const ORCH_TABLE = "packages/host-runtime/src/config/orchestration-tables.toml";
const SHIM_FILES = ["check-git-push.mjs", "check-outbound-github.mjs", "owner-quote.mjs", "git-push-hooks/pre-push", "manifest.json"] as const;
const ownerBefore = ownerStamp();
let work: string;
interface Packed { readonly pack: ProcResult; readonly unpacked: string }
let packedPromise: Promise<Packed> | undefined;

beforeAll(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), "orca-verify-925-pack-")));
});

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
  expect(ownerStamp()).toEqual(ownerBefore);
});

/** 只打一次（第一条用到它的测试承担耗时，不在钩子里打包）：临时公钥、临时输出目录、单个本机目标。 */
function packed(): Promise<Packed> {
  packedPromise ??= (async () => {
    await writeFile(join(work, "release-signing.pub.pem"), pemOf(newKeyPair()));
    const nodeBinPath = await writeNodeShim(join(work, "node-shim"));
    const pack = await runReleasePackage({ outDir: join(work, "out"), version: "0.1.0", seq: 1, publicKeyPath: join(work, "release-signing.pub.pem"), nodeBinPath, target: HOST_TARGET });
    const unpacked = join(work, "unpacked");
    await mkdir(unpacked, { recursive: true });
    const archive = join(work, "out", formatReleaseArchiveFilename("0.1.0", HOST_TARGET));
    if (pack.code === 0 && existsSync(archive)) await runProcess("tar", ["-xzf", archive, "-C", unpacked], { env: process.env, timeoutMs: 15_000 });
    return { pack, unpacked };
  })();
  return packedPromise;
}

it("AC2: release-package.ts --target <host> packs exactly one .tar.gz, for that target only", async () => {
  const { pack } = await packed();
  expect(pack.code, `${pack.stdout}\n${pack.stderr}`).toBe(0);
  const archives = (await readdir(join(work, "out"))).filter((name) => name.endsWith(".tar.gz"));
  expect(archives).toEqual([formatReleaseArchiveFilename("0.1.0", HOST_TARGET)]);
});

it("AC2: the package carries the leak-guard shim snapshot (app/shims/ with nodeVersion in manifest.json) and the default orchestration tables", async () => {
  const { unpacked } = await packed();
  for (const rel of SHIM_FILES) {
    const full = join(unpacked, "app", "shims", rel);
    expect({ rel, file: existsSync(full) && lstatSync(full).isFile() && lstatSync(full).size > 0 }).toEqual({ rel, file: true });
  }
  expect(lstatSync(join(unpacked, "app", "shims", "git-push-hooks", "pre-push")).mode & 0o111).not.toBe(0);
  const manifest = parseJson(readFileSync(join(unpacked, "app", "shims", "manifest.json"), "utf8"), z.looseObject({ nodeVersion: z.string() }));
  expect(manifest.nodeVersion.replace(/^v/u, "")).toBe(NODE_VERSION);
  expect(readFileSync(join(unpacked, "app", ORCH_TABLE), "utf8")).toBe(readFileSync(join(REPO_ROOT, ORCH_TABLE), "utf8"));
});

it("AC2: release-metadata.json carries a non-empty, whitelisted, non-sensitive buildId", async () => {
  const { unpacked } = await packed();
  const meta = parseJson(readFileSync(join(unpacked, "release-metadata.json"), "utf8"), InstalledReleaseMetadataSchema);
  expect(meta).toMatchObject({ version: "0.1.0", releaseSeq: 1, target: HOST_TARGET });
  const buildId = meta.buildId ?? "";
  expect(ReleaseBuildIdSchema.safeParse(buildId).success).toBe(true);
  const sensitive = [hostname().split(".")[0] ?? "", userInfo().username, userInfo().homedir, work].filter((s) => s.length >= 3);
  expect(sensitive.filter((s) => buildId.toLowerCase().includes(s.toLowerCase()))).toEqual([]);
});

it("AC2: setup-adopt-checkout.ts packs only the local platform (passes --target to release-package.ts)", () => {
  const source = readFileSync(join(REPO_ROOT, "apps", "cli", "src", "release", "setup-adopt-checkout.ts"), "utf8");
  expect(source).toMatch(/["'`]--target["'`]/u);
});

type StagedTreeValidator = (stagingAppDir: string) => Promise<void>;
const isValidator = (value: unknown): value is StagedTreeValidator => typeof value === "function";
async function stagedAppFixture(root: string, omit: "none" | "shims" | "orch"): Promise<string> {
  const files: Record<string, string> = {
    "apps/cli/src/bin.ts": "export {};\n", "apps/server/src/index.ts": "export {};\n", "apps/board/dist/index.html": "<!doctype html>\n",
    "packages/host-runtime/src/claude-statusline/bridge.ts": "export {};\n",
    [DEFAULTS_TOML_REPO_PATH]: readFileSync(join(REPO_ROOT, DEFAULTS_TOML_REPO_PATH), "utf8"), [RELEASE_PUBLIC_KEY_REPO_PATH]: pemOf(newKeyPair()),
    [ORCH_TABLE]: readFileSync(join(REPO_ROOT, ORCH_TABLE), "utf8"),
    ...Object.fromEntries(SHIM_FILES.map((rel) => [`shims/${rel}`, rel === "manifest.json" ? `${JSON.stringify({ version: "snap-925", sourceCommit: null, nodeVersion: NODE_VERSION })}\n` : "export {};\n"])),
  };
  const dir = join(root, `app-${omit}`);
  for (const [rel, text] of Object.entries(files)) {
    if ((omit === "shims" && rel.startsWith("shims/")) || (omit === "orch" && rel === ORCH_TABLE)) continue;
    await mkdir(join(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), text, { mode: rel.endsWith("pre-push") ? 0o755 : 0o644 });
  }
  return dir;
}

it("AC2: validateStagedAppTree (exported from staging.ts) requires app/shims/ and orchestration-tables.toml", async () => {
  const staging: unknown = await import("../packaging/staging.ts");
  const validate: unknown = typeof staging === "object" && staging !== null ? Reflect.get(staging, "validateStagedAppTree") : undefined;
  expect(isValidator(validate)).toBe(true);
  if (!isValidator(validate)) return;
  const root = join(work, "staged-fixtures");
  await expect(validate(await stagedAppFixture(root, "none"))).resolves.toBeUndefined();
  await expect(validate(await stagedAppFixture(root, "shims"))).rejects.toThrow(/shims/u);
  await expect(validate(await stagedAppFixture(root, "orch"))).rejects.toThrow(/orchestration-tables\.toml/u);
});

it("AC2: tools/install-shims.ts under ORCA_ISOLATED_RUN=1 + ORCA_HOME installs into <ORCA_HOME>/{bin,shims} bound to <ORCA_HOME>/shims/runtime/node", async () => {
  const fx: InstallerFixture = await createInstallerFixture();
  try {
    const account = join(fx.tempDir, "account");
    const [home, orcaHome] = [join(account, "home"), join(account, "orca-home")];
    const env = {
      PATH: fx.toolBinDir, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"),
      XDG_CACHE_HOME: join(home, ".cache"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ORCA_ISOLATED_RUN: "1", ORCA_HOME: orcaHome,
    };
    await mkdir(home, { recursive: true });
    await cp(fx.privateConfigPath, join(account, "private.toml"));
    const res = await runProcess(process.execPath, [
      INSTALL_SHIMS_SCRIPT, "--real-gh", fx.realGhPath, "--gitleaks-bin", fx.gitleaksPath, "--private-config", join(account, "private.toml"),
    ], { env, cwd: account, timeoutMs: 15_000 });
    expect(res.code, `${res.stdout}\n${res.stderr}`).toBe(0);
    const runtimeNode = join(orcaHome, "shims", "runtime", "node");
    for (const shim of ["git", "gh"]) {
      const text = readFileSync(join(orcaHome, "bin", shim), "utf8");
      expect({ shim, bound: text.includes(runtimeNode), versions: /versions\//u.test(text), execPath: text.includes(process.execPath) }).toEqual({ shim, bound: true, versions: false, execPath: false });
    }
    const info = lstatSync(runtimeNode);
    expect({ file: info.isFile(), exec: (info.mode & 0o111) !== 0 }).toEqual({ file: true, exec: true });
    expect((await runProcess(runtimeNode, ["--version"], { env, timeoutMs: 5_000 })).stdout.trim()).toBe(`v${process.versions.node}`);
    expect(await listTree(join(home, ".local"))).toEqual([]);
  } finally {
    await fx.cleanup();
  }
});
