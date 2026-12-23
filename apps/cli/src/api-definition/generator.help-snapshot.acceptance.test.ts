// #258 C③：现有命令的帮助输出和子命令列表不变（快照）。
// 快照在主干上生成，所以这条现在就是绿的；它防的是以后改坏现有命令的外观。
// 清单版本号会随接口清单变，快照里统一替换成占位，免得加接口就误报。
// 根帮助会列出全部接口，所以只用旧的大文件里的 baseContract 生成：写在小文件里的新接口不用来改这份快照。
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as contractExports from "@orca-board/contract";
import { expect, it } from "vitest";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";

const VERSION_PATTERN = /\(v\d+-[0-9a-f]+\)/gu;
const ADR_0026_COMMAND_LINE = /^\s+(?:work-groups?|slots)(?:\s|$)/u;
const ALERTS_988_COMMAND_LINE = /^\s+alerts rotate-vapid\s+轮换 VAPID 密钥并作废全部旧推送订阅$/u;
const WATCHDOG_1196_COMMAND_LINE = /^\s+watchdog (?:status\s+查看巡检是否在运行、最近扫描时间与覆盖终端数|feedback\s+回报一次卡住提醒是真卡住还是误报|stats\s+统计卡住提醒的真卡住数、误报数与误报率)$/u;
const SIDE_1047_COMMAND_LINE = /^\s+side\s+旁活命令（wait）$/u;
const ADR_0026_DEVICE_SUMMARY_LINE = /^( {2}device {5}.*)（ls、revoke、check）$/u;
const COMMAND_SECTIONS = new Set(["接口命令:", "内置命令:"]);

function normalizeAdr0026RootHelp(helpText: string): string {
  let section = "";
  const normalized: string[] = [];
  for (const line of helpText.split("\n")) {
    if (line === "") {
      section = "";
      normalized.push(line);
      continue;
    }
    if (!line.startsWith(" ")) {
      section = line;
      normalized.push(line);
      continue;
    }
    if (
      COMMAND_SECTIONS.has(section) &&
      (ADR_0026_COMMAND_LINE.test(line) ||
        (section === "接口命令:" && ALERTS_988_COMMAND_LINE.test(line)) ||
        (section === "接口命令:" && WATCHDOG_1196_COMMAND_LINE.test(line)) ||
        (section === "内置命令:" && SIDE_1047_COMMAND_LINE.test(line)))
    ) {
      continue;
    }
    if (section === "内置命令:") {
      normalized.push(line.replace(ADR_0026_DEVICE_SUMMARY_LINE, "$1（ls、revoke）"));
      continue;
    }
    normalized.push(line);
  }
  return normalized.join("\n");
}

function isRouter(value: unknown): value is contractExports.AnyContractRouter {
  return typeof value === "object" && value !== null;
}

function readBaseContract(): contractExports.AnyContractRouter {
  const router: unknown = Reflect.get(contractExports, "baseContract");
  if (!isRouter(router)) throw new Error("契约包没有导出 baseContract");
  return router;
}

async function captureHelp(argv: readonly string[], router?: contractExports.AnyContractRouter): Promise<string> {
  const out: string[] = [];
  const err: string[] = [];
  const fakeHome = join(tmpdir(), "orca-help-snapshot-home");
  const code = await runOrcaCli(
    argv,
    createDefaultCliDeps({
      env: {},
      homeDir: fakeHome,
      realHomeDir: fakeHome,
      ...(router !== undefined ? { router } : {}),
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
  expect(normalizeAdr0026RootHelp(await captureHelp(["--help"], readBaseContract()))).toMatchInlineSnapshot(`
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
      upgrade    从已签名的正式版包或干净的本机检出升级，或退回上一版
      uninstall  停止并移除常驻服务、启动器与托管安装目录（保留防泄露替身）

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

it("#878 归一化仅放行 ADR 0026 新增命令与 device check，仍拦住篡改和无关新增", async () => {
  const baseline = normalizeAdr0026RootHelp(await captureHelp(["--help"]));
  const withAdr0026 = baseline
    .replace(
      "  questions wait  短窗口等待交办人对这个问题的回答\n",
      "  questions wait  短窗口等待交办人对这个问题的回答\n  work-groups list  列出工作组\n  slots list  列出席位\n",
    )
    .replace(
      "  device     查看或撤掉已配对的设备（ls、revoke）",
      "  device     查看或撤掉已配对的设备（ls、revoke、check）",
    )
    .replace(
      "  doctor     只读检查安装、配置、依赖、服务、数据库与 Tailscale 状态\n",
      "  doctor     只读检查安装、配置、依赖、服务、数据库与 Tailscale 状态\n  work-group 管理工作组\n  slots      管理席位\n",
    );
  expect(normalizeAdr0026RootHelp(withAdr0026)).toBe(baseline);

  const rejectedCases = [
    withAdr0026.replace("  open       签发一次性码并在浏览器打开看板", "  open       被改坏的描述"),
    withAdr0026.replace("（ls、revoke、check）", "（ls、check）"),
    withAdr0026.replace(
      "  device     查看或撤掉已配对的设备（ls、revoke、check）",
      "  device     被改坏的设备描述（ls、revoke、check）",
    ),
    withAdr0026.replace("  slots      管理席位", "  extra      无关的新增命令"),
    withAdr0026.replace("  slots      管理席位", "  slots-extra 不该被放行"),
    withAdr0026.replace(
      "  -v, --version        以 JSON 输出清单版本号\n",
      "  -v, --version        以 JSON 输出清单版本号\n  work-group --bad     不该出现在全局选项\n",
    ),
  ];
  for (const text of rejectedCases) {
    expect(normalizeAdr0026RootHelp(text)).not.toBe(baseline);
  }
});
