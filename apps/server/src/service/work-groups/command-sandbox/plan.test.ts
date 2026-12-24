// 问齐带沙箱起审查要的东西（#1505）里，验收测试没碰到的几样：认不出的账号设置目录、自己换过设置目录、远端的各种写法。
import { describe, expect, it } from "vitest";
import { planCommandSandbox } from "./plan.ts";

type Account = Parameters<typeof planCommandSandbox>[0]["account"];

const CWD = "/srv/trees/review";

function device(remotes = "", env: Readonly<Record<string, string>> = { HOME: "/home/probe" }) {
  const argvs: (readonly string[])[] = [];
  const answer = (argv: readonly string[]): { readonly code: number; readonly stdout: string } => {
    const [program = "", first = ""] = argv;
    const said = (stdout: string, code = 0) => ({ code, stdout });
    if (program === "printenv") return env[first] === undefined ? said("", 1) : said(`${env[first]}\n`);
    if (program === "uname") return said("Darwin\n");
    if (program === "claude") return said("2.1.356 (Claude Code)\n");
    if (program === "test") return said("", 1);
    if (program.endsWith("sandbox-exec")) return said("", 1);
    if (program === "git" && argv.includes("remote")) return said(remotes);
    if (program === "git") return said(argv.includes("--show-toplevel") ? `${CWD}\n/srv/repo/.git\n` : "/srv/repo/.git\n");
    return said("", 1);
  };
  return { argvs, exec: (argv: readonly string[]) => { argvs.push(argv); return Promise.resolve(answer(argv)); } };
}

const plan = (exec: ReturnType<typeof device>["exec"], account: Account) =>
  planCommandSandbox({ exec, adapter: "builtin:claude_code", cwd: CWD, account });

describe("账号的设置目录认不出", () => {
  it.each<[string, Account]>([
    ["自定义的换号工具", { adapter: "custom", accountRef: undefined }],
    ["cswap 的账号没写编号", { adapter: "cswap", accountRef: "someone" }],
    ["cswap 的编号找不到目录", { adapter: "cswap", accountRef: "9" }],
  ])("%s：当设置读不了", async (label, account) => {
    expect(await plan(device().exec, account), label).toEqual({ ok: false, reason: "user_settings_unreadable" });
  });
});

describe("查过了带回来的东西", () => {
  it("自己换过设置目录的读那一个", async () => {
    const { argvs, exec } = device("", { HOME: "/home/probe", CLAUDE_CONFIG_DIR: "/srv/claude-config" });
    expect((await plan(exec, null)).ok).toBe(true);
    expect(argvs).toContainEqual(["test", "-e", "/srv/claude-config/settings.json"]);
  });

  it("远端只取主机名：几种写法、带端口、重复、本机路径", async () => {
    const lines = [
      "origin\tgit@git.example.com:team/app.git (fetch)",
      "origin\tssh://git@git.example.com:2222/team/app.git (push)",
      "mirror\thttps://token@mirror.example.org/team/app (fetch)",
      "local\t/srv/repo (fetch)",
    ];
    expect(await plan(device(`${lines.join("\n")}\n`).exec, null)).toMatchObject({
      ok: true, places: { cwd: CWD, gitCommonDir: "/srv/repo/.git", remoteHosts: ["git.example.com", "mirror.example.org"] },
    });
  });
});
