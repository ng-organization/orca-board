// #925 验收预写（AC1 第一部分）：install.sh 纯 POSIX、零 sudo、零遥测；隔离守卫；先校验 SHA256SUMS.txt 再扫全部条目、解包前拒恶意归档。
// 首装指纹核对、启动器与收据、重跑验签防降级见 install.reinstall.e2e.test.ts；打包闭环见 install.packaging.e2e.test.ts；文档见
// install.docs.integration.test.ts；全链路见 install.lifecycle.e2e.test.ts。全部跑在 install-sandbox.e2e-helper.ts 的一次性沙盒里，
// 发行源是回环 HTTP 桩 + 现生成的 Ed25519 测试钥匙签好的离线包，绝不碰交办人真实目录、服务、替身或 Tailscale。
// 本目录测试对实现只做这几条黑盒口径约定（其余一概不锁）：
// 1. 调用：`sh tools/release/install/install.sh --base-url <url> [--expected-key-fingerprint <hex>] [--install-dir <dir>] [--bin-dir <dir>] --no-setup`。
//    `--base-url` 是目录式发行源：直接取 `<url>/SHA256SUMS.txt`、`<url>/release-manifest.json`、`<url>/release-manifest.sig.json` 与
//    `<url>/orca-board-v<版本>-<目标>.tar.gz`（目标按 uname 在 darwin-arm64 / darwin-x64 / linux-x64 / linux-arm64 里选，其余平台非 0 拒装）。
//    测试的 url 是 `http://127.0.0.1:<端口>/<发行号>`：回环地址允许 http，其余一律 https。
// 2. 目录：不传 --install-dir / --bin-dir 时，设了 ORCA_HOME 就落 `<ORCA_HOME>/install` 与 `<ORCA_HOME>/bin`（与 resolveInstallPaths 一致），
//    否则落 `<XDG_DATA_HOME 或 $HOME/.local/share>/orca-board` 与 `$HOME/.local/bin`。ORCA_ISOLATED_RUN 非空（或设了 ORCA_HOME）时，目标安装根或
//    启动器若落进 `$HOME/.local/share/orca-board`、`$HOME/.local/bin` 直接非 0 拒跑，不下载包、一字不写。
// 3. 包根目录即版本目录（bin/node、bin/orca、app/…、release-metadata.json）。装好后有 `<install_root>/versions/<版本>/`、相对软链
//    `<install_root>/current`、合 InstallReceiptSchema 的 `<install_root>/install-receipt.json`（installMethod 为 official-script，buildId 取包内
//    release-metadata.json），以及普通文件（非软链）POSIX 启动器 `<binDir>/orca`：导出 ORCA_INSTALL_ROOT=<install_root> 后
//    exec `<install_root>/current/bin/node <install_root>/current/app/apps/cli/src/bin.ts "$@"`。
// 4. 首装打印包内公钥 `app/<RELEASE_PUBLIC_KEY_REPO_PATH>` 的 SHA-256 指纹（SPKI DER 的 sha256 小写十六进制，同 release:fingerprint），
//    `--expected-key-fingerprint` 不符即非 0 拒装。已装机器重跑只认 `<install_root>/current/app/<RELEASE_PUBLIC_KEY_REPO_PATH>` 验
//    release-manifest.sig.json 的 Ed25519 签名并要求 `releaseSeq >= 已装 releaseSeq`，任一不过即非 0，current 与启动器不动。
// 5. 拒装一律非 0 退出、成功退出 0；测试 stdin 不是 TTY 且都传 --no-setup，脚本不得自己去跑 orca setup。
// 6. 打包：`tools/release/release-package.ts --target <目标>` 只打该目标一个 .tar.gz；staging.ts 导出 `validateStagedAppTree(stagingAppDir)`。
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { INSTALL_SH, fingerprintOf, newKeyPair, rawTarGz, runProcess, versionTreeEntries, writeRelease, type RawTarEntry, type WrittenRelease } from "./install-release.e2e-helper.ts";
import {
  REFUSED, calls, createSandbox, disposeSandbox, listTree, outputOf, ownerStamp, refusalOf, runInstallSh, seedFakeTools, startReleaseServer, type Env, type ReleaseServer, type Sandbox,
} from "./install-sandbox.e2e-helper.ts";

const KEY = newKeyPair();
const FP = fingerprintOf(KEY);
const VERSION = "0.1.0";
const opened: { sb: Sandbox; server: ReleaseServer }[] = [];
const ownerBefore = ownerStamp();

afterEach(async () => {
  for (const { sb, server } of opened.splice(0)) await server.close().then(() => disposeSandbox(sb));
  expect(ownerStamp()).toEqual(ownerBefore);
});

/** 新沙盒 + 假命令 + 回环发行源；返回发好的一份离线包。 */
const defaultRelease = (sb: Sandbox): Promise<WrittenRelease> => writeRelease(join(sb.root, "rel", "r1"), { version: VERSION, seq: 1, bundledKey: KEY });
async function world(release: (sb: Sandbox) => Promise<WrittenRelease> = defaultRelease): Promise<{ sb: Sandbox; server: ReleaseServer; url: string }> {
  expect(existsSync(INSTALL_SH), `${INSTALL_SH} must exist`).toBe(true);
  const sb = await createSandbox();
  await seedFakeTools(sb);
  const server = await startReleaseServer(join(sb.root, "rel"));
  opened.push({ sb, server });
  return { sb, server, url: server.urlFor((await release(sb)).dir) };
}

/** 什么都没装上：没有 current、没有任何版本目录、没有启动器、没有收据。 */
async function expectNothingInstalled(sb: Sandbox): Promise<void> {
  expect(existsSync(join(sb.installRoot, "current"))).toBe(false);
  expect(await listTree(join(sb.installRoot, "versions"))).toEqual([]);
  expect(existsSync(join(sb.binDir, "orca"))).toBe(false);
  expect(existsSync(join(sb.installRoot, "install-receipt.json"))).toBe(false);
}

/** 去掉整行注释（保留 shebang 之外的代码行）。 */
const codeLines = (): readonly string[] => readFileSync(INSTALL_SH, "utf8").split("\n").filter((line) => !/^\s*#/u.test(line));

it("AC1: install.sh exists and passes `sh -n` (pure POSIX sh syntax)", async () => {
  expect(existsSync(INSTALL_SH)).toBe(true);
  const res = await runProcess("/bin/sh", ["-n", INSTALL_SH], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5_000 });
  expect({ code: res.code, stderr: res.stderr }).toEqual({ code: 0, stderr: "" });
  expect(readFileSync(INSTALL_SH, "utf8").split("\n", 1)[0]).toMatch(/^#!\s*\/bin\/sh\b|^#!\s*\/usr\/bin\/env sh\b/u);
});

it("AC1: install.sh never invokes sudo and carries no telemetry / tracking parameters", () => {
  const sudoCalls = codeLines().filter((line) => /(?:^|[;&|(`]|\$\(|\b(?:then|do|else|exec))\s*sudo(?:\s|$)/u.test(line));
  expect(sudoCalls).toEqual([]);
  const tracking = codeLines().filter((line) => /utm_|telemetry|analytics|posthog|mixpanel|segment\.io|[?&](?:ref|source|src|client_id)=/iu.test(line));
  expect(tracking).toEqual([]);
});

it("AC1: unsupported platforms (uname outside the four targets) are refused before anything is written", async () => {
  const { sb, url } = await world();
  await writeFile(join(sb.fakeBin, "uname"), '#!/bin/sh\ncase "$1" in -m) echo riscv64 ;; *) echo FreeBSD ;; esac\n', { mode: 0o755 });
  const res = await runInstallSh(sb, ["--base-url", url, "--expected-key-fingerprint", FP, "--no-setup"]);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  await expectNothingInstalled(sb);
});

const withoutOrcaHome = (env: Env): Env => Object.fromEntries(Object.entries(env).filter(([key]) => key !== "ORCA_HOME"));
const GUARD_CASES: readonly { name: string; env: (sb: Sandbox) => Env; args: (sb: Sandbox) => readonly string[] }[] = [
  { name: "ORCA_ISOLATED_RUN=1 without ORCA_HOME falls back to $HOME defaults", env: (sb) => withoutOrcaHome(sb.env), args: () => [] },
  { name: "--install-dir pointing at $HOME/.local/share/orca-board", env: (sb) => sb.env, args: (sb) => ["--install-dir", join(sb.home, ".local", "share", "orca-board")] },
  { name: "--bin-dir pointing at $HOME/.local/bin", env: (sb) => sb.env, args: (sb) => ["--bin-dir", join(sb.home, ".local", "bin")] },
];
it.each(GUARD_CASES)("AC1 isolation guard: refuses (non-zero, nothing downloaded or written) when $name", async ({ env, args }) => {
  const { sb, server, url } = await world();
  const res = await runInstallSh(sb, [...args(sb), "--base-url", url, "--expected-key-fingerprint", FP, "--no-setup"], env(sb));
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  expect(await listTree(join(sb.home, ".local"))).toEqual([]);
  expect(server.requests.filter((u) => u.endsWith(".tar.gz"))).toEqual([]);
  await expectNothingInstalled(sb);
});

it.each([
  { name: "SHA256SUMS.txt lists a wrong digest for the host archive", corruptChecksums: true },
  { name: "the downloaded archive bytes differ from SHA256SUMS.txt", corruptArchiveAfterSigning: true },
])("AC1 checksum first: refuses when $name", async (corruption) => {
  const { sb, url } = await world((s) => writeRelease(join(s.root, "rel", "r1"), { version: VERSION, seq: 1, bundledKey: KEY, ...corruption }));
  const res = await runInstallSh(sb, ["--base-url", url, "--expected-key-fingerprint", FP, "--no-setup"]);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  await expectNothingInstalled(sb);
});

interface EvilCase { readonly name: string; readonly markers: readonly string[]; readonly entries: (sb: Sandbox) => readonly RawTarEntry[] }
const EVIL: readonly EvilCase[] = [
  { name: "a ../ path", markers: ["escape-925.txt"], entries: () => [{ path: "../escape-925.txt", kind: "file", content: "pwned\n" }] },
  { name: "an absolute path", markers: ["abs-925.txt"], entries: (sb) => [{ path: join(sb.root, "abs-925.txt"), kind: "file", content: "pwned\n" }] },
  {
    name: "an absolute symlink followed by a write through it", markers: ["pwned-925.txt"],
    entries: (sb) => [{ path: "app/evil-dir-925", kind: "symlink", linkTarget: join(sb.root, "outside-925") }, { path: "app/evil-dir-925/pwned-925.txt", kind: "file", content: "pwned\n" }],
  },
  { name: "a relative symlink escaping the archive root", markers: ["up-925"], entries: () => [{ path: "app/up-925", kind: "symlink", linkTarget: "../../../../../../../../../../etc" }] },
  { name: "a hard link", markers: ["hard-925"], entries: () => [{ path: "app/hard-925", kind: "hardlink", linkTarget: "bin/node" }] },
  { name: "a FIFO special file", markers: ["fifo-925"], entries: () => [{ path: "app/fifo-925", kind: "fifo" }] },
  { name: "a duplicated path", markers: ["dup-925.txt"], entries: () => [{ path: "app/dup-925.txt", kind: "file", content: "a\n" }, { path: "app/dup-925.txt", kind: "file", content: "b\n" }] },
  { name: "a path duplicated after normalization", markers: ["norm-925.txt"], entries: () => [{ path: "app/norm-925.txt", kind: "file", content: "a\n" }, { path: "./app/norm-925.txt", kind: "file", content: "b\n" }] },
];
it.each(EVIL)("AC1 scan before extract: a correctly signed + checksummed archive containing $name is refused and nothing malicious lands on disk", async ({ entries, markers }) => {
  const { sb, url } = await world(async (s) => {
    await mkdir(join(s.root, "outside-925"), { recursive: true });
    const archive = rawTarGz([...versionTreeEntries({ version: VERSION, seq: 1, bundledKey: KEY }), ...entries(s)]);
    return writeRelease(join(s.root, "rel", "r1"), { version: VERSION, seq: 1, bundledKey: KEY, archive });
  });
  const res = await runInstallSh(sb, ["--base-url", url, "--expected-key-fingerprint", FP, "--no-setup"]);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  await expectNothingInstalled(sb);
  const landed = (await listTree(sb.root)).filter((rel) => markers.includes(basename(rel)));
  expect(landed).toEqual([]);
  expect(await listTree(join(sb.root, "outside-925"))).toEqual([]);
  expect(calls(sb).filter((line) => line.startsWith("sudo"))).toEqual([]);
});
