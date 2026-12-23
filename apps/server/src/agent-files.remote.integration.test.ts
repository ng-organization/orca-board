// 验收测试：#514 第 5 条，别的机器（box2）上的 AI。假 herdr-core 的 machine.exec 记下每次调用（on、argv、cwd），
// 并真的在本机起程序；box2 连不上时 machine.exec 报错、machine.list 报 unreachable。见夹具。
import { expect, it } from "vitest";
import { errorCode, gitFolder, isInside, listings, okReply, runsGit, sortedPaths } from "./agent-files-reply-test-fixture.ts";
import { BOX2, withFilesEnv, type ExecCall } from "./agent-files-test-fixture.ts";

const REPO = {
  committed: ["tracked.txt", "src/deep/nested.ts"],
  untracked: ["untracked-new.md"],
  ignoreRules: ["*.log"],
  ignored: ["debug.log"],
};
const EXPECTED = [".gitignore", "src/deep/nested.ts", "tracked.txt", "untracked-new.md"].sort();
const AI_ON_BOX2 = { name: "claude-box2", provider: "claude", cwd: "remote-app/src", machine: BOX2 } as const;

function execFolder(call: ExecCall): string | null {
  const at = call.argv.indexOf("-C");
  if (at >= 0) return call.argv[at + 1] ?? null;
  return call.cwd;
}

it("第 5 条：别的机器上的 AI：git 经 herdr-core 的 exec 在那台机器上、那个目录里跑，返回格式跟第 1 条一样", async () => {
  await withFilesEnv({ repos: { "remote-app": REPO }, terminals: [AI_ON_BOX2] }, async (env) => {
    // 只看本次请求新增的 exec：服务启动时解析项目会在父目录探测外层仓库，跟 /files 无关。
    // 认项目在开门以后做（#1388），先等认完再取基线。
    const kinds = () => env.server.boardService.listAgents({ kind: "owner" }).projects.map((project) => project.kind);
    await expect.poll(kinds, { timeout: 3_000, interval: 25 }).not.toContain("resolving");
    const before = env.execCalls().length;
    const reply = okReply(await env.listFiles(env.agentId(AI_ON_BOX2.name), { limit: 200 }));
    expect(reply.root).toBe(env.dirOf("remote-app"));
    expect(sortedPaths(reply)).toEqual(EXPECTED);
    expect(reply.truncated).toBe(false);

    const gitCalls = env.execCalls().slice(before).filter(runsGit);
    expect(gitCalls.length).toBeGreaterThan(0);
    expect(new Set(gitCalls.map((call) => call.on))).toEqual(new Set([BOX2]));
    for (const call of gitCalls) {
      const folder = execFolder(call);
      expect(folder, JSON.stringify(call)).not.toBeNull();
      expect(isInside(folder ?? "", env.dirOf("remote-app")), JSON.stringify(call)).toBe(true);
    }
    const lsFiles = listings(env.gitRuns());
    expect(lsFiles).toHaveLength(1);
    expect(isInside(gitFolder(lsFiles[0] ?? { argv: [], cwd: "" }), env.dirOf("remote-app"))).toBe(true);
    expect(gitCalls.some((call) => call.argv.some((arg) => arg.includes("ls-files")))).toBe(true);
  });
});

it("第 5 条：那台机器连不上时返回 MACHINE_UNREACHABLE，也不在本机跑 git 列文件", async () => {
  await withFilesEnv({ repos: { "remote-app": REPO }, terminals: [AI_ON_BOX2], box2State: "unreachable" }, async (env) => {
    expect(errorCode(await env.listFiles(env.agentId(AI_ON_BOX2.name)))).toBe("MACHINE_UNREACHABLE");
    expect(listings(env.gitRuns())).toEqual([]);
  });
});
