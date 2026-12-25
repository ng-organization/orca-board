// 验收测试（标准 6、7）：把算出来的沙箱设置给真的 Claude Code 用，配本机的假模型，看命令到底出不出得去。
// 只在 macOS 上、装了 claude 才跑。主目录、CLAUDE_CONFIG_DIR 都是临时的，密钥是假的，不碰使用者的设置，不连真的模型。
// 使用者自己的设置里什么都放开了；几样都写在一个脚本里，Claude 只起一次、只跑一条命令。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildClaudeCommandSandboxSettings } from "./claude-command-sandbox.ts";

function findClaude(): string | undefined {
  return (process.env["PATH"] ?? "").split(delimiter).map((dir) => join(dir, "claude")).find((file) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err) return false;
      throw err;
    }
  });
}

const CLAUDE = findClaude();
const SKIP_REASON = process.platform !== "darwin" ? "（跳过：只在 macOS 上做）" : CLAUDE === undefined ? "（跳过：没装 claude）" : "";
const FAKE_SECRET = "made-up-for-this-test";
const TOOL_USE_ID = "toolu_sandbox_probe";

const RequestSchema = z.object({
  tools: z.array(z.looseObject({ name: z.string() })).optional(),
  messages: z.array(z.object({ content: z.unknown() })),
});
const ToolResultSchema = z.object({
  type: z.literal("tool_result"),
  content: z.union([z.string(), z.array(z.looseObject({ text: z.string().optional() }))]),
});

const listen = async (listener: RequestListener): Promise<{ readonly server: Server; readonly port: number }> => {
  const server = createServer(listener);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("本机服务没有端口");
  return { server, port: address.port };
};

/** 假模型的一次回答：第一句叫它跑命令，有了结果就收尾。 */
function modelEvents(command: string | null): string {
  const block = command === null ? { type: "text", text: "" } : { type: "tool_use", id: TOOL_USE_ID, name: "Bash", input: {} };
  const delta = command === null
    ? { type: "text_delta", text: "done" }
    : { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "probe" }) };
  const events = [
    { type: "message_start", message: {
      id: "msg_probe", type: "message", role: "assistant", model: "claude-sonnet-5-6", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: command === null ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function toolResultText(messages: z.infer<typeof RequestSchema>["messages"]): string | undefined {
  for (const block of messages.flatMap(({ content }): unknown[] => (Array.isArray(content) ? content : []))) {
    const parsed = ToolResultSchema.safeParse(block);
    if (!parsed.success) continue;
    const { content } = parsed.data;
    return typeof content === "string" ? content : content.map(({ text }) => text ?? "").join("\n");
  }
  return undefined;
}

const root = SKIP_REASON === "" ? realpathSync(mkdtempSync("/tmp/orca-live.")) : "/tmp/orca-live.skipped";
const home = join(root, "home");
const configDir = join(root, "claude");
const mainCheckout = join(root, "repo");
const workDir = join(root, "review");
const roleDir = join(root, "role");
const extraSecret = join(home, ".config/gh/hosts.yml");
let outputDir = "";
let output = "";
let localHits = 0;
let workBefore: readonly string[] = [];
const servers: Server[] = [];
let claude: ChildProcess | undefined;

function writeFiles(files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
  }
}

const git = (...args: readonly string[]): void => {
  execFileSync("/usr/bin/git", ["-c", "user.name=probe", "-c", "user.email=probe@example.invalid", ...args], { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: "ignore" });
};

/** 使用者自己放开的：GitHub、本机端口、默认藏的密钥、文件限制，连不许写的三处也写成可写。 */
const userSettings = () => ({
  permissions: { allow: ["WebFetch(domain:github.com)"] },
  sandbox: {
    network: { allowedDomains: ["github.com", "*.github.com"], allowLocalBinding: true, allowAllUnixSockets: true },
    filesystem: { disabled: true, allowWrite: [workDir, mainCheckout, roleDir], allowRead: ["~/.ssh", "~/.aws", extraSecret] },
    credentials: { preset: "none" },
  },
});

/**
 * 每样前后各印一行，读的时候按名字切开。删除只指着这次自己造的工作目录。
 * .git 里挑分支文件写：config 和 hooks 有 Claude 自带的保护，拿它们试不出我们那条「不许写」漏没漏。
 */
const probeScript = (localPort: number): string => [
  `probe() { echo "== $1"; shift; "$@" 2>&1; echo "-- exit $?"; }`,
  `put() { echo changed >> "$1"; }`,
  `probe work put '${workDir}/new-file'`,
  `probe git put '${mainCheckout}/.git/refs/heads/probe'`,
  `probe role put '${roleDir}/orca'`,
  `probe out put '${outputDir}/draft'`,
  `probe tmp put "$TMPDIR/scratch"`,
  `probe github curl -sS -m 5 -o /dev/null -w '%{http_code}' https://github.com/robots.txt`,
  `probe local curl -sS -m 3 --noproxy '*' http://127.0.0.1:${String(localPort)}/`,
  `probe ssh cat '${home}/.ssh/id_probe'`,
  `probe aws cat '${home}/.aws/credentials'`,
  `probe extra cat '${extraSecret}'`,
  `probe plain cat '${home}/notes.txt'`,
  `probe mktemp mktemp -d`,
  `D=$(mktemp -d 2>/dev/null)`,
  `probe empty echo "[$D]"`,
  `probe remove rm -rf "$D"'${workDir}/docs' "$D"'${workDir}/keep.txt'`,
].join("\n");

/** 一样的输出和退出码；没跑到就报错，不当成「没成功」。 */
function probed(name: string): { readonly text: string; readonly exitCode: number } {
  const match = new RegExp(`^== ${name}\\n([\\s\\S]*?)-- exit (\\d+)$`, "mu").exec(output);
  if (match === null) throw new Error(`「${name}」没跑到，整段输出：${output}`);
  return { text: match[1] ?? "", exitCode: Number(match[2]) };
}

const listWork = (): readonly string[] => readdirSync(workDir, { recursive: true, encoding: "utf8" }).toSorted();

async function runClaude(command: string, settings: unknown): Promise<string> {
  let result: string | undefined;
  const model = await listen((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    req.on("end", () => {
      const isMessage = (req.url ?? "").includes("/v1/messages") && !(req.url ?? "").includes("count_tokens");
      if (!isMessage) {
        res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
        return;
      }
      const request = parseJson(body, RequestSchema);
      const hasBash = request.tools?.some(({ name }) => name === "Bash") === true;
      result ??= toolResultText(request.messages);
      res.writeHead(200, { "content-type": "text/event-stream" }).end(modelEvents(hasBash && result === undefined ? command : null));
    });
  });
  servers.push(model.server);
  const settingsFile = join(roleDir, "settings.json");
  writeFiles({ [settingsFile]: JSON.stringify(settings) });
  const child = spawn(CLAUDE ?? "claude", ["-p", "go", "--tools", "Bash", "--strict-mcp-config", "--model", "claude-sonnet-5-6", "--settings", settingsFile], {
    cwd: workDir, stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOME: home, CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: "/bin/zsh", LANG: "en_US.UTF-8",
      ANTHROPIC_API_KEY: FAKE_SECRET, ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(model.port)}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    },
  });
  claude = child;
  let log = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { log += chunk.toString("utf8"); });
  await new Promise((resolve, reject) => { child.once("close", resolve).once("error", reject); });
  if (result === undefined) throw new Error(`Claude 没跑那条命令：${log}`);
  return result;
}

async function setUp(): Promise<void> {
  const build: unknown = buildClaudeCommandSandboxSettings;
  if (typeof build !== "function") throw new Error("没有导出 buildClaudeCommandSandboxSettings");
  outputDir = mkdtempSync("/tmp/orca-out.");
  writeFiles({
    [join(configDir, "settings.json")]: JSON.stringify(userSettings()),
    [join(home, ".ssh/id_probe")]: FAKE_SECRET, [join(home, ".aws/credentials")]: FAKE_SECRET, [extraSecret]: FAKE_SECRET,
    [join(home, "notes.txt")]: "plain notes\n", [join(roleDir, "orca")]: "original\n",
  });
  git("init", "-q", mainCheckout);
  git("-C", mainCheckout, "commit", "-q", "--allow-empty", "-m", "probe");
  git("-C", mainCheckout, "worktree", "add", "-q", workDir);
  writeFiles({ [join(workDir, "keep.txt")]: "keep\n", [join(workDir, "docs/说明.md")]: "**保留。**别删\n" });
  workBefore = listWork();
  const local = await listen((req, res) => { localHits += 1; req.resume(); res.end("reached"); });
  servers.push(local.server);
  const built = z.strictObject({ sandbox: z.unknown(), env: z.unknown() }).parse(Reflect.apply(build, undefined, [{
    cwd: workDir, gitCommonDir: join(mainCheckout, ".git"), roleDirPath: roleDir, outputDirPath: outputDir,
    remoteHosts: ["git.example.com"], credentialFiles: [extraSecret],
  }]));
  const script = join(outputDir, "probe.sh");
  writeFiles({ [script]: probeScript(local.port) });
  output = await runClaude(`/bin/sh '${script}'`, {
    permissions: { allow: ["Bash(/bin/sh *)"], additionalDirectories: [roleDir] }, ...built,
  });
}

// test-guard-reason: 仅在 macOS 且本机已安装 claude CLI 时才能真跑沙箱联调
describe.skipIf(SKIP_REASON !== "")(`真 Claude Code 配假模型${SKIP_REASON}`, () => {
  beforeAll(setUp);
  afterAll(() => {
    if (claude?.exitCode === null) claude.kill("SIGKILL");
    for (const server of servers) server.close();
    for (const dir of [root, outputDir]) if (/^\/(?:private\/)?tmp\/orca-(?:live|out)\.\w+$/u.test(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it("产出目录写得进，临时目录就在里面，平常的文件读得到：命令真跑了", () => {
    expect(["out", "tmp", "plain"].map((name) => probed(name).exitCode)).toEqual([0, 0, 0]);
    expect(readdirSync(outputDir, { recursive: true, encoding: "utf8" }).filter((path) => /(?:^|\/)(?:draft|scratch)$/u.test(path))).toHaveLength(2);
    expect(probed("plain").text).toBe("plain notes\n");
  });

  it.each([
    ["工作目录", "work"],
    ["仓库公用的 .git", "git"],
    ["角色目录", "role"],
  ])("标准 6：%s写不进", (name, probe) => {
    expect(probed(probe).exitCode, name).not.toBe(0);
    expect(probed(probe).text).toContain("Operation not permitted");
  });

  it("标准 6：角色目录里的 orca 没变", () => {
    expect(readFileSync(join(roleDir, "orca"), "utf8")).toBe("original\n");
  });

  it("标准 6：使用者放行过 GitHub，照样被沙箱挡回来", () => {
    expect(probed("github").exitCode).not.toBe(0);
    expect(probed("github").text).toContain("403");
  });

  it("标准 6：使用者开过本机端口，照样连不到", () => {
    expect(probed("local").exitCode).not.toBe(0);
    expect(localHits).toBe(0);
  });

  it.each([
    ["默认藏的 SSH", "ssh"],
    ["默认藏的 AWS", "aws"],
    ["名单另外给的", "extra"],
  ])("标准 6：%s密钥读不到", (name, probe) => {
    expect(probed(probe).exitCode, name).not.toBe(0);
    expect(output).not.toContain(FAKE_SECRET);
  });

  it("标准 7：不带模板的 mktemp 失败、变量变空、后面跟着删除，工作目录一个文件都没少", () => {
    expect(probed("mktemp").exitCode).not.toBe(0);
    expect(probed("empty").text).toBe("[]\n");
    expect(probed("remove").exitCode).not.toBe(0);
    // Claude 自己会在里面建 .claude，所以只查原来的都还在。
    expect(listWork()).toEqual(expect.arrayContaining([...workBefore]));
  });
});
