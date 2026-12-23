// 验收测试：#449（#425 第 1 张小单）列出某个 AI 能用的斜杠命令：本机的 Claude AI、agy 的 AI、隐私和权限。
// 只测外面看得到的行为：接口的返回、假 claude 记下的参数 / 工作目录 / 标准输入、假 herdr-core 记下的 exec 调用。
// 不起真 Claude：PATH 里只有假的 claude、agy，装着真 claude 的目录都被拿掉（见夹具）。每个用例名标明对应第几条。
import { AgentIdSchema, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  HOME_DIR,
  PROBE_ARGS,
  PROBE_COMMANDS,
  commandFields,
  expectFetchedAtIsTime,
  expectOnlyInitializeOnStdin,
  okReply,
  onlyRun,
  withSlashEnv,
} from "./agent-slash-commands-test-fixture.ts";

const CLAUDE_HERE = { name: "claude-here", provider: "claude", dir: "alpha" } as const;

it("第 1 条：本机的 Claude AI 返回 supported: true，commands 跟假 claude 回的一样（名字、描述、参数提示、别名、builtin，插件的「插件:技能」名字原样）", async () => {
  await withSlashEnv({ terminals: [CLAUDE_HERE] }, async (env) => {
    const reply = okReply(await env.slashCommands(env.agentId(CLAUDE_HERE.name)));
    expect(reply.supported).toBe(true);
    expect(commandFields(reply.commands)).toEqual(commandFields(PROBE_COMMANDS));
    expect(reply.commands.map((command) => command.name)).toContain("superpowers:brainstorming");
    expectFetchedAtIsTime(reply);
  });
});

it("第 1 条：假 claude 收到的参数正好是那串（没有 --bare），工作目录是这个 AI 终端的工作目录，标准输入只收到一行 initialize 控制请求、没有用户消息", async () => {
  await withSlashEnv({ terminals: [CLAUDE_HERE] }, async (env) => {
    okReply(await env.slashCommands(env.agentId(CLAUDE_HERE.name)));
    const run = onlyRun(env.claudeRuns());
    expect(run.argv).toEqual(PROBE_ARGS);
    expect(run.argv).not.toContain("--bare");
    expect(run.cwd).toBe(env.dirOf(CLAUDE_HERE.dir));
    expectOnlyInitializeOnStdin(run);
  });
});

it("第 4 条：本机的 agy AI 返回 200、supported: true 与对话型内置命令清单，且不起假 claude 或假 agy 进程", async () => {
  await withSlashEnv({ terminals: [{ name: "agy-here", provider: "agy", dir: "beta" }] }, async (env) => {
    const reply = okReply(await env.slashCommands(env.agentId("agy-here")));
    expect(reply.supported).toBe(true);
    const names = reply.commands.map((command) => command.name);
    expect(names).toEqual(expect.arrayContaining(["compact", "clear", "grill-me", "plan"]));
    expect(names).not.toContain("config");
    expectFetchedAtIsTime(reply);
    expect(env.claudeRuns()).toEqual([]);
    expect(env.agyStarts()).toBe(0);
    expect(env.execCalls()).toEqual([]);
  });
});

it("第 6 条：描述里带家目录路径时，返回里换成 ~ 开头", async () => {
  const withHomePaths = [
    { name: "notes", description: `Notes skill at ${HOME_DIR}/.claude/skills/notes/SKILL.md (user)`, argumentHint: "[file]", aliases: [], builtin: false },
    { name: "deploy", description: `Runs ${HOME_DIR}/bin/deploy.sh for this project (project)`, argumentHint: "<env>", aliases: [], builtin: false },
  ];
  await withSlashEnv({ terminals: [CLAUDE_HERE], behavior: { mode: "answer", commands: withHomePaths } }, async (env) => {
    const reply = okReply(await env.slashCommands(env.agentId(CLAUDE_HERE.name)));
    const descriptions = new Map(reply.commands.map((command) => [command.name, command.description]));
    expect(descriptions.get("notes")).toBe("Notes skill at ~/.claude/skills/notes/SKILL.md (user)");
    expect(descriptions.get("deploy")).toBe("Runs ~/bin/deploy.sh for this project (project)");
    expect(JSON.stringify(reply)).not.toContain(HOME_DIR);
  });
});

it("第 6 条：用 AI 角色的凭证（还有单干 AI 的凭证）调这个接口被拒（403，只给交办人），也不起探测", async () => {
  await withSlashEnv({ terminals: [CLAUDE_HERE] }, async (env) => {
    const agentId = env.agentId(CLAUDE_HERE.name);
    const roleToken = env.server.authService.issueCredential({
      kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE,
      projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"), workGroupId: null, issueNumber: null,
    }).token;
    const agentToken = env.server.authService.issueCredential({
      kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AgentIdSchema.parse(agentId),
    }).token;
    expect((await env.slashCommands(agentId, { token: roleToken })).status).toBe(403);
    expect((await env.slashCommands(agentId, { token: agentToken })).status).toBe(403);
    expect(env.claudeRuns()).toEqual([]);
    expect((await env.slashCommands(agentId)).status).toBe(200);
  });
});
