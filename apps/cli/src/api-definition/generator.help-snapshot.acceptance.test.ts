// #258 C③：现有命令的帮助输出和子命令列表不变（快照）。
// 快照在主干上生成，所以这条现在就是绿的；它防的是以后改坏现有命令的外观。
// 清单版本号会随接口清单变，快照里统一替换成占位，免得加接口就误报。
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";

const VERSION_PATTERN = /\(v\d+-[0-9a-f]+\)/gu;

async function captureHelp(argv: readonly string[]): Promise<string> {
  const out: string[] = [];
  const err: string[] = [];
  const fakeHome = join(tmpdir(), "orca-help-snapshot-home");
  const code = await runOrcaCli(
    argv,
    createDefaultCliDeps({
      env: {},
      homeDir: fakeHome,
      realHomeDir: fakeHome,
      writeStdout: (t) => {
        out.push(t);
      },
      writeStderr: (t) => {
        err.push(t);
      },
    }),
  );
  expect(code).toBe(0);
  expect(err.join("")).toBe("");
  return out.join("").replace(VERSION_PATTERN, "(<contract-version>)");
}

it("#258 C③ 现有命令帮助不变：orca --help", async () => {
  expect(await captureHelp(["--help"])).toMatchInlineSnapshot(`
    "orca (<contract-version>)
    用法: orca <command> [options]

    接口命令:
      agents list （别名：ls）  按项目列出所有 AI 及其状态
      questions cancel  撤回自己登记的待答问题
      questions register （别名：ask）  登记一个需要交办人回答的问题
      questions wait  短窗口等待交办人对这个问题的回答

    内置命令:
      open       签发一次性码并在浏览器打开看板
      serve      在 127.0.0.1 启动后台服务
      service    安装、卸载、查看状态、停止或平滑重启常驻后台服务
      pair       在备用屏幕显示二维码与 8 位短码以配对新设备
      device     查看或撤掉已配对的设备（ls、revoke）
      tailscale  检查 Tailscale 配置（check）
      run        在 herdr-core 中启动带单次钩子的 claude 或 agy
      setup      执行首次配置检查、安装防泄露替身并接管既有服务
      doctor     只读检查安装、配置、依赖、服务、数据库与 Tailscale 状态

    全局选项:
      --url <url>          覆盖后台地址（环境变量：ORCA_URL）
      --orca-home <dir>    隔离全部路径与端口（环境变量：ORCA_HOME）
      -h, --help           显示帮助信息
      -v, --version        以 JSON 输出清单版本号
    "
  `);
});

it("#258 C③ 现有命令帮助不变：orca agents list --help", async () => {
  expect(await captureHelp(["agents", "list", "--help"])).toMatchInlineSnapshot(`
    "orca agents list (<contract-version>)
    按项目列出所有 AI 及其状态
    接口：GET /agents
    允许的身份：owner, role, standalone_agent
    别名：orca ls

    选项:
      （此接口无输入选项）
      -h, --help  显示此命令的帮助信息
    "
  `);
});

it("#258 C③ 现有命令帮助不变：orca ls --help", async () => {
  expect(await captureHelp(["ls", "--help"])).toMatchInlineSnapshot(`
    "orca agents list (<contract-version>)
    按项目列出所有 AI 及其状态
    接口：GET /agents
    允许的身份：owner, role, standalone_agent
    别名：orca ls

    选项:
      （此接口无输入选项）
      -h, --help  显示此命令的帮助信息
    "
  `);
});

it("#258 C③ 现有命令帮助不变：orca questions cancel --help", async () => {
  expect(await captureHelp(["questions", "cancel", "--help"])).toMatchInlineSnapshot(`
    "orca questions cancel (<contract-version>)
    撤回自己登记的待答问题
    接口：POST /questions/{questionId}/cancel
    允许的身份：role, standalone_agent

    选项:
      --question-id <string> (必填)
      --reason <string> (必填) [hook_terminated|caller_cancelled]
      --input-json <json> (可选)  以 JSON 对象传入完整输入
      -h, --help  显示此命令的帮助信息
    "
  `);
});

it("#258 C③ 现有命令帮助不变：orca questions register --help", async () => {
  expect(await captureHelp(["questions", "register", "--help"])).toMatchInlineSnapshot(`
    "orca questions register (<contract-version>)
    登记一个需要交办人回答的问题
    接口：POST /questions
    允许的身份：role, standalone_agent
    别名：orca ask

    选项:
      --agent-id <string> (可选)
      --approval <json> (可选)
      --ask-user <json> (可选)
      --client-request-id <string> (可选)
      --is-worker-role <boolean> (可选)
      --kind <string> (必填) [approval|ask_user]
      --project-id <json> (可选)
      --raw-claude-questions <array> (可选)
      --source <string> (必填) [hook|cli]
      --input-json <json> (可选)  以 JSON 对象传入完整输入
      -h, --help  显示此命令的帮助信息
    "
  `);
});

it("#258 C③ 现有命令帮助不变：orca ask --help", async () => {
  expect(await captureHelp(["ask", "--help"])).toMatchInlineSnapshot(`
    "orca questions register (<contract-version>)
    登记一个需要交办人回答的问题
    接口：POST /questions
    允许的身份：role, standalone_agent
    别名：orca ask

    选项:
      --agent-id <string> (可选)
      --approval <json> (可选)
      --ask-user <json> (可选)
      --client-request-id <string> (可选)
      --is-worker-role <boolean> (可选)
      --kind <string> (必填) [approval|ask_user]
      --project-id <json> (可选)
      --raw-claude-questions <array> (可选)
      --source <string> (必填) [hook|cli]
      --input-json <json> (可选)  以 JSON 对象传入完整输入
      -h, --help  显示此命令的帮助信息
    "
  `);
});

it("#258 C③ 现有命令帮助不变：orca questions wait --help", async () => {
  expect(await captureHelp(["questions", "wait", "--help"])).toMatchInlineSnapshot(`
    "orca questions wait (<contract-version>)
    短窗口等待交办人对这个问题的回答
    接口：POST /questions/{questionId}/wait
    允许的身份：role, standalone_agent

    选项:
      --question-id <string> (必填)
      --timeout-seconds <integer> (必填)
      --input-json <json> (可选)  以 JSON 对象传入完整输入
      -h, --help  显示此命令的帮助信息
    "
  `);
});
