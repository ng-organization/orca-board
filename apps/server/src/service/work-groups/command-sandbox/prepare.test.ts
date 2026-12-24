// 查的任何一步抛错、超时、输出被截断，或者产出目录建不出来，都照今天的样子起：不带沙箱、不抛错、不留目录。电脑是假的。
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../../../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult } from "../../../adapters/herdr-types.ts";
import { prepareCommandSandbox } from "./prepare.ts";

const CWD = "/srv/trees/review";
const ROLE_DIR = "/tmp/orca-role.Ab12Cd34Ef";
const OUTPUT_DIR = "/tmp/orca-out.Ab12Cd34Ef";

type Step = (argv: readonly string[]) => boolean;
const has = (...words: readonly string[]): Step => (argv) => words.every((word) => argv.some((arg) => arg === word));

/** 一台查得过的假 Mac；`broken` 认中的那一步照 `how` 坏掉。 */
function device(broken: Step = () => false, how: "throw" | "fail" | "timeout" | "truncated" = "throw") {
  const argvs: (readonly string[])[] = [];
  const answer = (argv: readonly string[]): HerdrExecResult => {
    const [program = "", first = "", second = ""] = argv;
    const said = (stdout: string, code = 0) => fakeHcExecResult({ stdout, code });
    if (program === "printenv") return first === "HOME" ? said("/home/probe\n") : said("", 1);
    if (program === "uname") return said("Darwin\n");
    if (program === "claude") return said("2.1.356 (Claude Code)\n");
    if (program === "test") return said("", second.includes("sandbox-check") || second.endsWith("/.git") ? 1 : 0);
    if (program === "cat") return said("{}");
    if (program.endsWith("sandbox-exec")) return said("", 1);
    if (program === "git" && argv.includes("remote")) return said("origin\tgit@git.example.com:team/app.git (fetch)\n");
    if (program === "git") return said(argv.includes("--show-toplevel") ? `${CWD}\n/srv/repo/.git\n` : "/srv/repo/.git\n");
    return said("");
  };
  const run = (argv: readonly string[]): Promise<HerdrExecResult> => {
    argvs.push(argv);
    if (!broken(argv)) return Promise.resolve(answer(argv));
    if (how === "throw") return Promise.reject(new Error("link lost: fake-person@example.com"));
    const { code, stdout } = answer(argv);
    const changed = { fail: { code: 1 }, timeout: { code: null, timedOut: true }, truncated: { truncated: true } }[how];
    return Promise.resolve(fakeHcExecResult({ code: code ?? null, stdout, ...changed }));
  };
  return { argvs, run };
}

const prepare = (run: ReturnType<typeof device>["run"]) => prepareCommandSandbox({
  run, adapter: "builtin:claude_code", cwd: CWD, account: null, roleDirPath: ROLE_DIR, warn: () => undefined,
});

it("一步都没坏：带沙箱起", async () => {
  const prepared = await prepare(device().run);
  expect(prepared.report).toEqual({ enabled: true });
  expect(prepared.places).toMatchObject({ gitCommonDir: "/srv/repo/.git", remoteHosts: ["git.example.com"], outputDirPath: OUTPUT_DIR });
});

const STEPS: readonly (readonly [string, Step])[] = [
  ["问设置目录", has("printenv", "CLAUDE_CONFIG_DIR")],
  ["问主目录", has("printenv", "HOME")],
  ["问系统", has("uname")],
  ["问版本", has("claude", "--version")],
  ["问主检出", has("git", "--show-toplevel")],
  ["看文件在不在", has("test", "/home/probe/.claude/settings.json")],
  ["读设置", has("cat")],
  ["列设置目录", has("find")],
  ["真关一次", has("/usr/bin/sandbox-exec")],
  ["问公用 .git", (argv) => argv.includes("--git-common-dir") && !argv.includes("--show-toplevel")],
  ["问远端", has("git", "remote")],
  ["建产出目录", has("mkdir")],
];

describe("每一步各坏一次", () => {
  it.each(STEPS)("%s抛错：照今天起", async (name, step) => {
    const { argvs, run } = device(step);
    const prepared = await prepare(run);
    expect(argvs.some(step), `${name}这一步没走到`).toBe(true);
    expect(prepared.report).toMatchObject({ enabled: false });
    expect(prepared.places).toBeUndefined();
    expect(JSON.stringify(prepared)).not.toContain("fake-person");
  });

  it.each(STEPS.flatMap(([name, step]) => (name === "看文件在不在" ? [] : [[name, step] as const])))("%s的输出被截断：当没查成", async (name, step) => {
    expect((await prepare(device(step, "truncated").run)).places, name).toBeUndefined();
  });

  it.each<["fail" | "timeout"]>([["fail"], ["timeout"]])("产出目录建不出来（%s）：照今天起，删掉可能建到一半的", async (how) => {
    const { argvs, run } = device(has("mkdir"), how);
    expect(await prepare(run)).toEqual({ report: { enabled: false, reason: "output_dir_failed" } });
    expect(argvs.at(-1)).toEqual(["rm", "-rf", "--", OUTPUT_DIR]);
  });

  it.each<[string, Step]>([
    ["问公用 .git", (argv) => argv.includes("--git-common-dir") && !argv.includes("--show-toplevel")],
    ["问远端", has("git", "remote")],
  ])("%s超时或失败：按没过算", async (name, step) => {
    for (const how of ["timeout", "fail"] as const) {
      expect((await prepare(device(step, how).run)).report, name).toEqual({ enabled: false, reason: "check_failed" });
    }
  });

  it("CLAUDE_CONFIG_DIR 没问成，不当成没设", async () => {
    expect((await prepare(device(has("printenv", "CLAUDE_CONFIG_DIR"), "timeout").run)).report)
      .toEqual({ enabled: false, reason: "user_settings_unreadable" });
  });
});

describe("只有确认不是 git 仓库，才许没有公用 .git", () => {
  const git = has("git");
  const outside = (dotGitAt: string | null) => {
    const base = device();
    return (argv: readonly string[]): Promise<HerdrExecResult> => {
      if (git(argv)) return Promise.resolve(fakeHcExecResult({ code: 128 }));
      if (argv[0] === "test" && argv[2]?.endsWith("/.git") === true) return Promise.resolve(fakeHcExecResult({ code: argv[2] === dotGitAt ? 0 : 1 }));
      return base.run(argv);
    };
  };

  it("哪一层都没有 .git：照样带沙箱起，公用 .git 就记工作目录，没有远端", async () => {
    expect((await prepare(outside(null))).places).toMatchObject({ gitCommonDir: CWD, remoteHosts: [] });
  });

  it.each(["/srv/trees/review/.git", "/srv/.git"])("git 退出 128，可是 %s 在：没查成", async (dotGit) => {
    expect((await prepare(outside(dotGit))).places).toBeUndefined();
  });
});
