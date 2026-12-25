// 验收测试（标准 5、标准 3 里「外面已经套了一层沙箱」）：真关一次，在 macOS 上真跑 sandbox-exec。
// 只有 claude --version 是假的：这里不看装没装 Claude。设置文件只给看临时目录里的，不读这台电脑使用者自己的。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkCommandSandbox } from "./precheck.ts";

const SKIP_REASON = process.platform === "darwin" ? "" : "（跳过：sandbox-exec 只有 macOS 有）";

async function checkOnThisMac(outerSandbox: readonly string[]): Promise<unknown> {
  const run: unknown = checkCommandSandbox;
  if (typeof run !== "function") throw new Error("没有导出 checkCommandSandbox");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-sandbox-precheck-")));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const exec = async (argv: readonly string[]) => {
    if (basename(argv[0] ?? "") === "claude") {
      return Promise.resolve({ code: 0, stdout: "2.1.356 (Claude Code)\n", stderr: "", timedOut: false });
    }
    const [program = "", ...args] = [...outerSandbox, ...argv];
    const { status, stdout, stderr } = spawnSync(program, args, { cwd, encoding: "utf8" });
    return Promise.resolve({ code: status, stdout, stderr, timedOut: false });
  };
  // 真关一次要写的那个文件可能在别处，只答在不在、有什么；统一管理的设置一律当没有。
  const readTextFile = async (path: string): Promise<string | null> =>
    Promise.resolve(path.startsWith("/Library/") || !existsSync(path) ? null : readFileSync(path, "utf8"));
  const result: unknown = await Reflect.apply(run, undefined, [{
    exec, readTextFile, adapter: "builtin:claude_code", cwd, claudeConfigDir: join(root, "claude"), homeDir: join(root, "home"),
  }]);
  return result;
}

// test-guard-reason: sandbox-exec 仅在 macOS 上存在，非 macOS 环境无法真跑
describe.skipIf(SKIP_REASON !== "")(`真跑 sandbox-exec${SKIP_REASON}`, () => {
  it("标准 5：没套别的沙箱时关得住，六样都过；工作目录不是 git 仓库也一样", async () => {
    expect(await checkOnThisMac([])).toEqual({ ok: true });
  });

  it("标准 3：外面已经套了一层沙箱，查得出来", async () => {
    expect(await checkOnThisMac(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"]))
      .toEqual({ ok: false, reason: "sandbox_exec_failed" });
  });
});
