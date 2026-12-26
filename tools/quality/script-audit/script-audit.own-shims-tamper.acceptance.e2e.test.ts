// #1664 验收打回：启动脚本里只写一次的值（bash、gitleaks、私人词配置等）没有任何摘要盖着，
// 改掉以后照原样重渲染仍逐字相同；超过 64 KB、自造快照也混得过去。
// 反过来，没改过的自家替身、别人的脚本不能判成「替身被改过」。
import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { installShimsFromSnapshot } from "@orca-board/host-runtime";
import {
  GIT_AI_ENV_WHITELIST,
  GIT_FAST_PATH_REV_PARSE_FLAGS,
  GIT_GLOBAL_BOOLEAN_FLAGS,
  GIT_GLOBAL_EQUALS_FLAGS,
  GIT_GLOBAL_EXIT_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
  GIT_GUARD_DENIED_ENV_KEYS,
} from "@orca-board/outbound-args";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createFakeMainCheckout,
  createInstallerFixture,
  type InstallerFixture,
} from "../../guard/install-shims/install-shims-test-fixture.ts";
import {
  createShimAccount,
  runInstallerCli,
  writePrivateConfig,
  type ShimAccount,
} from "../../guard/install-shims/installed-shims-test-fixture.ts";
import { computeSnapshotDigest } from "../../guard/install-shims/shim-integrity.ts";
import { day, linesAbout, markedScript, runAudit } from "./script-audit.acceptance-test-fixture.ts";

let fx: InstallerFixture;
let account: ShimAccount;
let binDir: string;

async function writeConfig(directories: readonly string[]): Promise<void> {
  const configFile = join(account.xdgConfig, "orca-board", "script-audit.toml");
  await mkdir(dirname(configFile), { recursive: true });
  await writeFile(configFile, `directories = [${directories.map((dir) => `"${dir}"`).join(", ")}]\n`, "utf8");
}

async function audit(): Promise<string> {
  const result = await runAudit({
    weekly: false,
    env: account.env,
    homeDir: account.home,
    now: day(0),
    lookupIssue: () => Promise.resolve({ kind: "open", title: "未关的单" }),
  });
  expect(result.exitCode).toBe(0);
  return result.output;
}

async function auditWithLauncher(name: "git" | "gh", mutate: (content: string) => string): Promise<string> {
  const filePath = join(binDir, name);
  const original = await readFile(filePath, "utf8");
  const mutated = mutate(original);
  expect(mutated).not.toBe(original);
  await writeFile(filePath, mutated, "utf8");
  try {
    return await audit();
  } finally {
    await writeFile(filePath, original, "utf8");
  }
}

function changeLastChar(value: string): string {
  return `${value.slice(0, -1)}${value.endsWith("x") ? "y" : "x"}`;
}

const changeShebang = (content: string): string => content.replace(/^#!.*$/mu, changeLastChar);

function changeValue(name: string, next: (value: string) => string = changeLastChar): (content: string) => string {
  return (content) =>
    content.replace(new RegExp(`(?<=^${name}=')[^'\\n]+(?=')`, "mu"), next);
}

beforeAll(async () => {
  fx = await createInstallerFixture();
  account = await createShimAccount(fx);
  await writePrivateConfig(join(account.xdgConfig, "orca-board", "gitleaks-private.toml"));
  const checkout = join(fx.tempDir, "fake-main-checkout");
  await createFakeMainCheckout(checkout);
  const installed = await runInstallerCli(fx, account, ["--source-root", checkout]);
  if (installed.code !== 0) throw new Error(`安装临时替身失败：${installed.stderr}`);
  binDir = join(account.home, ".local", "bin");
  await writeConfig(["~/.local/bin"]);
});

afterAll(async () => {
  await fx.cleanup();
});

describe("#1664 打回：替身里哪个值被改了都要列", () => {
  const oneCharCases = [
    ["git", "第一行的 bash 路径", changeShebang],
    ["git", "真 gh 路径", changeValue("ORCA_BOARD_REAL_GH")],
    ["git", "gitleaks 路径", changeValue("ORCA_BOARD_GITLEAKS_BIN")],
    ["git", "私人词配置路径", changeValue("ORCA_BOARD_PRIVATE_GITLEAKS")],
    ["gh", "第一行的 bash 路径", changeShebang],
    ["gh", "真 gh 路径", changeValue("ORCA_BOARD_REAL_GH")],
    ["gh", "真 git 路径", changeValue("ORCA_BOARD_REAL_GIT")],
    ["gh", "gitleaks 路径", changeValue("ORCA_BOARD_GITLEAKS_BIN")],
    ["gh", "私人词配置路径", changeValue("ORCA_BOARD_PRIVATE_GITLEAKS")],
  ] as const;

  it.each(oneCharCases)("%s 替身的%s被改过一个字，照列并写明「替身被改过」", async (name, ...[, mutate]) => {
    const output = await auditWithLauncher(name, mutate);
    expect(linesAbout(output, `.local/bin/${name}：`)).toEqual([expect.stringContaining("替身被改过")]);
  });

  // 换成本机真有的程序：只查「路径在不在」挡不住。
  it.each(["git", "gh"] as const)("%s 替身的 gitleaks 被换成 /bin/true，照列", async (name) => {
    const output = await auditWithLauncher(
      name,
      changeValue("ORCA_BOARD_GITLEAKS_BIN", () => "/bin/true"),
    );
    expect(linesAbout(output, `.local/bin/${name}：`)).toEqual([expect.stringContaining("替身被改过")]);
  });

  it.each([
    ["git", "ORCA_BOARD_PRIVATE_GITLEAKS", "/dev/null"],
    ["gh", "ORCA_BOARD_GITLEAKS_BIN", ""],
  ] as const)("%s 替身的 %s 被换掉或清空，照列", async (name, variable, value) => {
    const output = await auditWithLauncher(name, changeValue(variable, () => value));
    expect(linesAbout(output, `.local/bin/${name}：`)).toEqual([expect.stringContaining("替身被改过")]);
  });

  it.each(["git", "gh"] as const)("%s 替身两处 node 路径一起换成别的程序，照列", async (name) => {
    const output = await auditWithLauncher(name, (content) => {
      const nodeBin = /^ORCA_BOARD_NODE_BIN=('[^'\n]+')/mu.exec(content)?.[1] ?? "";
      return content.replaceAll(nodeBin, "'/bin/true'");
    });
    expect(linesAbout(output, `.local/bin/${name}：`)).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("git 替身被加上有效记号、又撑过 64 KB，照列并写明「替身被改过」", async () => {
    const marker = `# ${["STOP", "GAP"].join("")}(#11)`;
    const output = await auditWithLauncher("git", (content) => {
      const [shebang = "", ...rest] = content.split("\n");
      return [shebang, marker, ...rest, `# ${"x".repeat(70_000)}`, ""].join("\n");
    });
    expect(linesAbout(output, ".local/bin/git：")).toEqual([expect.stringContaining("替身被改过")]);
  });

  // 检查脚本是空的、摘要自己算：内容不是安装脚本生成的，防泄露一道都没有。
  it("照模板拼一份指向自造空快照的假 git 替身，照列", async () => {
    const forged = join(account.root, "forged-snapshot");
    const manifest = `${JSON.stringify({ version: "fake" })}\n`;
    for (const [file, text] of [
      ["check-git-push.mjs", "export {};\n"],
      ["check-outbound-github.mjs", "export {};\n"],
      ["git-push-hooks/pre-push", "#!/bin/bash\n"],
      ["manifest.json", manifest],
    ] as const) {
      await mkdir(dirname(join(forged, file)), { recursive: true });
      await writeFile(join(forged, file), text, "utf8");
    }
    const digest = await computeSnapshotDigest(forged);
    if (!digest.ok) throw new Error(digest.reason);
    const output = await auditWithLauncher("git", (content) => {
      const real = /ORCA_BOARD_SHIM_VERSION='([^']+)'[^\n]*\nORCA_BOARD_SHIM_DIGEST='([0-9a-f]{64})'/u.exec(content);
      const releaseDir = /'([^'\n]+)\/check-git-push\.mjs'/u.exec(content)?.[1] ?? "";
      return content
        .replaceAll(releaseDir, forged)
        .replaceAll(real?.[1] ?? "", "fake")
        .replace(real?.[2] ?? "", digest.digest);
    });
    expect(linesAbout(output, ".local/bin/git：")).toEqual([expect.stringContaining("替身被改过")]);
  });

  it("私人词配置被换成另一份没有私人词的合法配置，照列", async () => {
    const other = join(account.xdgConfig, "other-private.toml");
    await writeFile(other, "[extend]\nuseDefault = true\n", { encoding: "utf8", mode: 0o600 });
    const output = await auditWithLauncher("git", changeValue("ORCA_BOARD_PRIVATE_GITLEAKS", () => other));
    expect(linesAbout(output, ".local/bin/git：")).toEqual([expect.stringContaining("替身被改过")]);
  });
});

// 登记的路径走不通时，只该影响对应的替身：整次盘点出错退出，别的脚本就一条都看不到了。
describe("#1664 第二轮打回：安装记录里登记的路径走不通，照列，不能让整次盘点出错", () => {
  it.each([
    ["上级是个普通文件", (dir: string) => writeFile(dir, "x", "utf8")],
    ["上级是绕圈的软链接", (dir: string) => symlink(dir, dir)],
  ] as const)("登记的 git 路径%s", async (...[, breakParent]) => {
    const recordFile = join(account.xdgData, "orca-board-shims", "install-record.json");
    const original = await readFile(recordFile, "utf8");
    const brokenParent = join(account.root, "broken-parent");
    const own = join(binDir, "own-tool.sh");
    await breakParent(brokenParent);
    await writeFile(own, "#!/bin/bash\necho own\n", { encoding: "utf8", mode: 0o755 });
    const changed = original.replace(`"${join(binDir, "git")}"`, `"${join(brokenParent, "git")}"`);
    expect(changed).not.toBe(original);
    await writeFile(recordFile, changed, "utf8");
    try {
      const output = await audit();
      expect(linesAbout(output, ".local/bin/git：")).toEqual([expect.stringContaining("替身被改过")]);
      expect(linesAbout(output, ".local/bin/gh：")).toEqual([]);
      expect(linesAbout(output, "own-tool.sh")).toEqual([expect.stringContaining("没有记号")]);
    } finally {
      await writeFile(recordFile, original, "utf8");
      await rm(own, { force: true });
      await rm(brokenParent, { force: true });
    }
  });
});

describe("#1664 打回：没改过的替身和别人的脚本不能判成「替身被改过」", () => {
  it("要查的目录是指向 ~/.local/bin 的软链接，装好的替身照样不列", async () => {
    const link = join(account.home, "bin-link");
    await symlink(binDir, link);
    await writeConfig(["~/bin-link"]);
    try {
      const output = await audit();
      expect(linesAbout(output, "bin-link/git：")).toEqual([]);
      expect(linesAbout(output, "bin-link/gh：")).toEqual([]);
    } finally {
      await writeConfig(["~/.local/bin"]);
      await rm(link, { force: true });
    }
  });

  it("自己写的 gh 包装脚本记号有效、只是设了个 ORCA_BOARD_REAL_GH，照原规矩不列", async () => {
    const own = join(account.home, "other-bin", "gh");
    await mkdir(dirname(own), { recursive: true });
    const content = markedScript(11, 'ORCA_BOARD_REAL_GH=/usr/bin/gh exec /usr/bin/gh "$@"');
    await writeFile(own, content, { encoding: "utf8", mode: 0o755 });
    await writeConfig(["~/other-bin"]);
    try {
      expect(linesAbout(await audit(), "other-bin/gh：")).toEqual([]);
    } finally {
      await writeConfig(["~/.local/bin"]);
      await rm(own, { force: true });
    }
  });

  // `orca setup`、`orca upgrade` 走这条装法，生成的是英文头的替身。
  it("产品自己升级时重装出来的替身，不能说成「替身被改过」", async () => {
    const shimsDir = join(account.xdgData, "orca-board-shims");
    const source = await realpath(join(shimsDir, "current"));
    const originals = await Promise.all(["git", "gh"].map((name) => readFile(join(binDir, name), "utf8")));
    try {
      const installed = await installShimsFromSnapshot({
        snapshotSourceDir: source,
        gitleaksSourcePath: null,
        installRoot: join(account.root, "install-root"),
        binDir,
        shimsDir,
        privateConfigPath: join(account.xdgConfig, "orca-board", "gitleaks-private.toml"),
        fastPathPolicy: {
          deniedEnvKeys: GIT_GUARD_DENIED_ENV_KEYS,
          envWhitelist: GIT_AI_ENV_WHITELIST,
          globalValueFlags: GIT_GLOBAL_VALUE_FLAGS,
          globalExitFlags: GIT_GLOBAL_EXIT_FLAGS,
          globalBooleanFlags: GIT_GLOBAL_BOOLEAN_FLAGS,
          globalEqualsFlags: GIT_GLOBAL_EQUALS_FLAGS,
          revParseFlags: GIT_FAST_PATH_REV_PARSE_FLAGS,
        },
        nodeSourcePath: process.execPath,
        nodeVersion: process.versions.node,
        envPath: "/usr/bin:/bin",
      });
      expect(installed.changed).toBe(true);
      const output = await audit();
      expect(linesAbout(output, ".local/bin/git：").join()).not.toContain("替身被改过");
      expect(linesAbout(output, ".local/bin/gh：").join()).not.toContain("替身被改过");
    } finally {
      await writeFile(join(binDir, "git"), originals[0] ?? "", "utf8");
      await writeFile(join(binDir, "gh"), originals[1] ?? "", "utf8");
    }
  });
});
