import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { expect, it } from "vitest";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { findRealGitBinary } from "../../check-git-push.ts";
import { findRealGhBinary } from "../../check-outbound-github.ts";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import { createGuardTempDir, removeGuardTempDir } from "../../testing/real-program-guard/guard-workspace.ts";
import { requireAbsoluteEnvPath, type AbsolutePathResult } from "../git-push/shim-config.ts";
import {
  INSTALL_SHIMS_USAGE,
  assertValidShebangBinary,
  parseInstallShimsArgs,
  renderGhLauncherScript,
  renderGitLauncherScript,
  rewriteScriptShebang,
  shellSingleQuote,
} from "./shim-installer-render.ts";
import { computeSnapshotDigest, verifyRuntimeSnapshotIntegrity } from "./shim-integrity.ts";
import { evaluateStatTrust, isExclusiveUpgFromEtc } from "./shim-probes.ts";

it("parseInstallShimsArgs 把每个参数对到自己的字段，拒绝不认识的、缺值的和空白的；帮助里写新位置", () => {
  expect(parseInstallShimsArgs([])).toEqual({ ok: true, options: { showHelp: false } });
  for (const flag of ["-h", "--help"]) expect(parseInstallShimsArgs([flag])).toEqual({ ok: true, options: { showHelp: true } });
  const fieldByFlag = {
    "--source-root": "sourceRoot",
    "--bin-dir": "binDir",
    "--install-dir": "installDir",
    "--real-git": "realGit",
    "--real-gh": "realGh",
    "--node-bin": "nodeBin",
    "--gitleaks-bin": "gitleaksBin",
    "--private-config": "privateConfig",
    "--bash-bin": "bashBin",
  };
  const flags = Object.entries(fieldByFlag);
  expect(parseInstallShimsArgs(flags.flatMap(([flag, field]) => [flag, `/tmp/${field}`]))).toEqual({
    ok: true,
    options: { showHelp: false, ...Object.fromEntries(flags.map(([, field]) => [field, `/tmp/${field}`])) },
  });
  for (const [flag] of flags) {
    expect(INSTALL_SHIMS_USAGE).toContain(`${flag} <`);
    for (const args of [[flag], [flag, "   "], [flag, ""]]) expect(parseInstallShimsArgs(args).ok, args.join(" ")).toBe(false);
  }
  for (const args of [["--unknown"], ["--unknown", "/tmp/x"], ["/tmp/x"]]) expect(parseInstallShimsArgs(args).ok).toBe(false);
  expect(INSTALL_SHIMS_USAGE).toContain("orca-board-shims");
  expect(INSTALL_SHIMS_USAGE).not.toContain("orca-board/shims");
});

it("shellSingleQuote、rewriteScriptShebang 与 shebang 校验安全处理特殊字符并拒绝非法路径", () => {
  expect(shellSingleQuote("/tmp/my 'dir'/file")).toBe("'/tmp/my '\\''dir'\\''/file'");
  for (const bad of ["/tmp/bad\npath", "/tmp/bad\rpath", "/tmp/bad\0path"]) expect(() => shellSingleQuote(bad)).toThrow();
  for (const bad of ["bash", "", "/tmp/dir with space/bash", "/tmp/bash\n"]) {
    expect(() => { assertValidShebangBinary(bad); }, JSON.stringify(bad)).toThrow();
  }

  expect(rewriteScriptShebang("#!/usr/bin/env bash\necho ok\n", "/usr/bin/bash")).toBe(
    "#!/usr/bin/bash\necho ok\n",
  );
  expect(rewriteScriptShebang("echo ok\n", "/bin/bash")).toBe("#!/bin/bash\necho ok\n");
});

const DIGEST = "a".repeat(64);
const LAUNCHER_PARAMS = {
  version: "abc12345-deadbeef",
  digest: DIGEST,
  bashBin: "/usr/bin/bash",
  nodeBin: "/opt/node/bin/node",
  realGit: "/usr/bin/git",
  realGh: "/usr/bin/gh",
  gitleaksBin: "/opt/bin/gitleaks",
  privateConfig: "/opt/cfg/my 'private'.toml",
  gitShimPath: "/opt/local/bin/git",
  ghShimPath: "/opt/local/bin/gh",
  releaseDir: "/opt/share/orca-board/shims/releases/abc12345-deadbeef",
};

it("生成的 git 与 gh 启动脚本全部写死绝对路径与快照摘要且不依赖 env / PATH / HOME", () => {
  // 每个变量都是「单引号里的固定值」：调用方环境里的同名变量顶不掉
  const pinnedVars = (script: string): Record<string, string> =>
    Object.fromEntries([...script.matchAll(/^(ORCA_BOARD_[A-Z_]+)=(.*) \\$/gmu)].map((m) => [m[1] ?? "", m[2] ?? ""]));
  const shared = {
    ORCA_BOARD_SHIM_VERSION: "'abc12345-deadbeef'",
    ORCA_BOARD_SHIM_DIGEST: `'${DIGEST}'`,
    ORCA_BOARD_REAL_GIT: "'/usr/bin/git'",
    ORCA_BOARD_REAL_GH: "'/usr/bin/gh'",
    ORCA_BOARD_NODE_BIN: "'/opt/node/bin/node'",
    ORCA_BOARD_GITLEAKS_BIN: "'/opt/bin/gitleaks'",
    ORCA_BOARD_PRIVATE_GITLEAKS: "'/opt/cfg/my '\\''private'\\''.toml'",
  };
  const gitScript = renderGitLauncherScript(LAUNCHER_PARAMS);
  const ghScript = renderGhLauncherScript(LAUNCHER_PARAMS);
  expect(pinnedVars(gitScript)).toEqual({ ...shared, ORCA_BOARD_GIT_SHIM: "'/opt/local/bin/git'" });
  expect(pinnedVars(ghScript)).toEqual({ ...shared, ORCA_BOARD_GH_SHIM: "'/opt/local/bin/gh'" });
  expect(gitScript).toContain("\nreal_git='/usr/bin/git'\nshim_self='/opt/local/bin/git'\n");
  for (const [script, entry] of [[gitScript, "check-git-push.mjs"], [ghScript, "check-outbound-github.mjs"]] as const) {
    expect(script.startsWith("#!/usr/bin/bash\n")).toBe(true);
    expect(script.endsWith(`\nexec '/opt/node/bin/node' '${LAUNCHER_PARAMS.releaseDir}/${entry}' "$@"\n`)).toBe(true);
    for (const text of ["/usr/bin/env", "$HOME", "git-push-shim.sh"]) expect(script).not.toContain(text);
  }
});

it("替身目录排在 PATH 最前面时，三处找真 git、真 gh 的函数都跳过它；标记在 4096 字节以后也认得出", async () => {
  const root = await createGuardTempDir("orca-shim-detect-");
  try {
    const [shimDir, realDir] = [join(root, "shims"), join(root, "real")];
    await mkdir(shimDir);
    await mkdir(realDir);
    const padded = renderGitLauncherScript(LAUNCHER_PARAMS).replace("\n", `\n# ${"x".repeat(5_000)}\n`);
    await writeExecutableScript(join(shimDir, "git"), padded);
    await writeExecutableScript(join(shimDir, "gh"), renderGhLauncherScript(LAUNCHER_PARAMS));
    await writeExecutableScript(join(realDir, "git"), "\u007fELF 二进制\n");
    await writeExecutableScript(join(realDir, "gh"), "#!/bin/sh\nexit 0\n");
    const env = { PATH: [shimDir, realDir].join(delimiter), HOME: root };
    expect(await findRealGitBinary({ env })).toBe(join(realDir, "git"));
    expect(resolveNonShimGitBinary("git", env)).toBe(join(realDir, "git"));
    expect(await findRealGhBinary({ env })).toBe(join(realDir, "gh"));
    expect(await findRealGitBinary({ env: { PATH: shimDir, HOME: root } })).toBeNull();
    expect(await findRealGhBinary({ env: { PATH: shimDir, HOME: root } })).toBeNull();
  } finally {
    await removeGuardTempDir(root);
  }
});

it("仓库里的 .ts 检查脚本不查快照摘要；快照里的 .mjs 缺摘要、摘要写法不对、快照读不到都不放行", async () => {
  const verify = (scriptPath: string, digest?: string): Promise<string | null> =>
    verifyRuntimeSnapshotIntegrity({ scriptPath, env: { ORCA_BOARD_SHIM_DIGEST: digest } });
  expect(await verify("/repo/tools/check-git-push.ts", DIGEST)).toBeNull();
  expect(await verify("/repo/tools/check-git-push.ts")).toBeNull();
  for (const bad of [undefined, "", "a".repeat(63), DIGEST.toUpperCase(), DIGEST]) {
    expect(await verify("/no-such-dir/releases/v1/check-git-push.mjs", bad)).toContain("完整性校验失败");
  }
});

it("快照里任何一个文件被改、多出一个文件都不放行：检查的主体在 chunks/ 里，不能只看两个入口", async () => {
  const root = await createGuardTempDir("orca-snapshot-digest-");
  try {
    const files = ["check-git-push.mjs", "check-outbound-github.mjs", "git-push-hooks/pre-push", "manifest.json", "chunks/scan.mjs"];
    for (const rel of files) {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), `// ${rel}\n`, "utf8");
    }
    const original = await computeSnapshotDigest(root);
    if (!original.ok) throw new Error(original.reason);
    const verify = (): Promise<string | null> =>
      verifyRuntimeSnapshotIntegrity({ scriptPath: join(root, "check-git-push.mjs"), env: { ORCA_BOARD_SHIM_DIGEST: original.digest } });
    expect(await verify()).toBeNull();
    for (const rel of files) {
      await writeFile(join(root, rel), "// 被改过\n", "utf8");
      expect(await verify(), rel).toContain("完整性校验失败");
      await writeFile(join(root, rel), `// ${rel}\n`, "utf8");
    }
    expect(await verify()).toBeNull();
    await writeFile(join(root, "chunks", "extra.mjs"), "// 多出来的\n", "utf8");
    expect(await verify()).toContain("完整性校验失败");
  } finally {
    await removeGuardTempDir(root);
  }
});

it("requireAbsoluteEnvPath 拒绝缺失、空白与相对路径并给出重装提示", () => {
  const read = (value: string | undefined): AbsolutePathResult =>
    requireAbsoluteEnvPath({ ORCA_BOARD_PRIVATE_GITLEAKS: value }, "ORCA_BOARD_PRIVATE_GITLEAKS", "本机私人词配置");
  for (const bad of [undefined, "", "  ", "relative/path.toml", "./a.toml", "~/a.toml"]) {
    const result = read(bad);
    expect(result.ok, String(bad)).toBe(false);
    expect(result).toHaveProperty("reason", expect.stringMatching(/绝对路径.*ORCA_BOARD_PRIVATE_GITLEAKS.*node tools\/install-shims\.ts/u));
  }
  expect(read("/abs/path.toml")).toEqual({ ok: true, path: "/abs/path.toml" });
});

it("UPG 权限判定：只放行当前账号独占私有组和 root:root 的 0775；共享组、别人的、人人可写的都拒绝", () => {
  const etcGroupText = ["root:x:0:", "alice:x:1000:", "aliceself:x:1500:alice", "listed:x:1600:alice,bob", "primary:x:2000:", "bobgrp:x:1001:"].join("\n");
  const etcPasswdText = [
    "root:x:0:0:root:/root:/bin/bash",
    "alice:x:1000:1000:Alice:/home/alice:/bin/bash",
    "bob:x:1001:1001:Bob:/home/bob:/bin/bash",
    "charlie:x:1002:2000:Charlie:/home/charlie:/bin/bash",
  ].join("\n");
  const isExclusive = (gid: number, username = "alice"): boolean =>
    isExclusiveUpgFromEtc({ gid, currentUid: 1000, username, etcGroupText, etcPasswdText });
  // listed 的名单里有别人；primary 名单是空的，但有别人拿它当主组；9999 查无此组
  expect(Object.fromEntries([1000, 1500, 1600, 2000, 1001, 9999].map((gid) => [gid, isExclusive(gid)]))).toEqual({
    1000: true, 1500: true, 1600: false, 2000: false, 1001: false, 9999: false,
  });
  expect(isExclusive(1000, "")).toBe(false);

  const judge = (uid: number, gid: number, mode: number, currentGid = 1000): string | null =>
    evaluateStatTrust({
      targetPath: "/opt/x/bin", uid, gid, mode, kindLabel: "父目录",
      policy: { currentUid: 1000, currentGid, isExclusiveUserPrivateGroup: isExclusive },
    });
  for (const [uid, gid, mode] of [[1000, 1000, 0o40775], [0, 0, 0o40775], [0, 2000, 0o40755]] as const) {
    expect(judge(uid, gid, mode)).toBeNull();
  }
  expect(judge(1000, 1600, 0o40775, 1600)).toContain("共享用户组写权限");
  expect(judge(1000, 2000, 0o40775, 2000)).toContain("共享用户组写权限");
  expect(judge(0, 2000, 0o40775)).toContain("共享用户组写权限");
  expect(judge(0, 0, 0o41777)).toContain("other 写权限");
  expect(judge(1000, 1000, 0o100757)).toContain("other 写权限");
  expect(judge(1001, 1001, 0o40755)).toContain("属主不可信");
});
