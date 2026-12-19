// #368 验收预写：gh 替身把 `--recover <文件>` 恢复文件纳入全部防泄露检查（标准 3），
// 以及 --body-file / -F / --input / --recover / 标准输入 - 给的 UTF-16 内容能认出来（标准 4）。
//
// 做法照 outbound-github.owner-quote.acceptance.e2e.test.ts：起替身启动脚本（tools/check-outbound-github.ts），
// 真 gh 换成假脚本，假脚本把收到的参数逐个记进文件、退出 0。只测外面看得到的：退出码、stderr、假的真 gh 收到的调用、放行码。
// 「拦下」= 退出 1、stderr 含「已拦下」、真 gh 一次没调；「放行」= 退出 0、真 gh 只被调这几次、参数原样。
// 恢复文件照 gh 自己写的样子用 JSON（Title、Body 等字段）。UTF-16 样本是常见的说明文字：英文标题、列表符号、中英混排的一行。
// 对话、原话、假密钥、私人词都是编的；HOME、XDG_DATA_HOME、XDG_CACHE_HOME 都在临时目录下。
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  CLEAN_TEXTS,
  PASS_ENV,
  QUOTE,
  plantOwnerQuoteHome,
  readPassCode,
  type OwnerQuoteHome,
} from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT, createOutboundGhFixture, type OutboundGhFixture } from "./outbound-gh-test-fixture.ts";

const ARG_SEP = "\u001f";

let fx: OutboundGhFixture;
let home: OwnerQuoteHome;
let shimBin: string;
let realGhPath: string;
let recordFile: string;

beforeEach(async () => {
  fx = await createOutboundGhFixture();
  home = plantOwnerQuoteHome({ tempDir: fx.tempDir, homeDir: fx.fakeHomeDir });
  shimBin = join(fx.tempDir, "shim-bin", "gh");
  realGhPath = join(fx.tempDir, "real-bin", "gh");
  recordFile = join(fx.tempDir, "real-gh-calls.log");
  await mkdir(dirname(shimBin));
  await mkdir(dirname(realGhPath));
  await writeFile(recordFile, "", "utf8");
  await writeExecutableScript(
    shimBin,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  await writeExecutableScript(
    realGhPath,
    [
      "#!/usr/bin/env bash",
      `{ first=1; for a in "$@"; do if [ "$first" = 1 ]; then first=0; else printf '\\037'; fi; printf '%s' "$a"; done; printf '\\n'; } >> "${recordFile}"`,
      "exit 0",
      "",
    ].join("\n"),
  );
});

afterEach(async () => {
  await fx.cleanup();
});

interface ShimResult {
  readonly code: number | null;
  readonly stderr: string;
}

/** 起替身；stdin 给字节就原样喂进标准输入（UTF-16 不能走字符串）。 */
function runShim(args: readonly string[], opts?: { readonly stdin?: Buffer; readonly passCode?: string }): Promise<ShimResult> {
  const env: Record<string, string> = {
    PATH: [dirname(shimBin), dirname(realGhPath), fx.toolBinDir].join(delimiter),
    ...home.env,
    ORCA_BOARD_REAL_GH: realGhPath,
    ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: fx.fakePrivateConfigPath,
    ...(opts?.passCode === undefined ? {} : { [PASS_ENV]: opts.passCode }),
  };
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(shimBin, args, { cwd: fx.tempDir, env, stdio: [opts?.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => chunks.push(c));
    child.stderr?.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      resolvePromise({ code, stderr: Buffer.concat(chunks).toString("utf8") });
    });
    child.stdin?.on("error", () => {
      // 替身提前退出时不管 EPIPE，退出码由 close 给
    });
    child.stdin?.end(opts?.stdin);
  });
}

async function realGhCalls(): Promise<readonly (readonly string[])[]> {
  const text = await readFile(recordFile, "utf8");
  return text.split("\n").filter((line) => line.length > 0).map((line) => line.split(ARG_SEP));
}

interface Outcome {
  readonly exitCode: number | null;
  readonly saysBlocked: boolean;
  readonly realGhCalls: readonly (readonly string[])[];
}

async function outcome(res: ShimResult): Promise<Outcome> {
  return { exitCode: res.code, saysBlocked: res.stderr.includes("已拦下"), realGhCalls: await realGhCalls() };
}

const BLOCKED: Outcome = { exitCode: 1, saysBlocked: true, realGhCalls: [] };

function passedThrough(...calls: readonly (readonly string[])[]): Outcome {
  return { exitCode: 0, saysBlocked: false, realGhCalls: calls.map((c) => [...c]) };
}

/** 外发内容里的那一行：分别夹带原话、假密钥、假私人词，或是干净的。 */
const PAYLOADS = {
  quote: `按要求：${QUOTE.ghFile}。`,
  secret: `token=${buildFakeGitHubToken()}`,
  privateWord: "deploy target is fake-host-alpha-88",
} as const;
const DIRTY_KINDS = ["quote", "secret", "privateWord"] as const;
const CLEAN_PAYLOAD = CLEAN_TEXTS[0];

function recoverJson(title: string, body: string): string {
  return `${JSON.stringify({ Title: title, Body: body, Labels: ["docs", "release"], Assignees: ["fake-user"], Draft: false }, null, 2)}\n`;
}

async function writeTextFile(name: string, text: string | Buffer): Promise<string> {
  const filePath = join(fx.tempDir, name);
  await writeFile(filePath, text);
  return filePath;
}

// ---------- 标准 3：--recover <文件> ----------

interface RecoverForm {
  readonly label: string;
  readonly build: (file: string) => readonly string[];
}

const RECOVER_FORMS: readonly RecoverForm[] = [
  { label: "gh pr create --recover <文件>", build: (f) => ["pr", "create", "--recover", f] },
  { label: "gh pr create --recover=<文件>", build: (f) => ["pr", "create", `--recover=${f}`] },
  { label: "gh issue create --recover <文件>", build: (f) => ["issue", "create", "--recover", f] },
  { label: "gh issue create --recover=<文件>", build: (f) => ["issue", "create", `--recover=${f}`] },
];

it.each(RECOVER_FORMS)("标准 3：$label 恢复文件夹带原话、假密钥、假私人词一律拦下，干净时交给真 gh", async ({ build }) => {
  const dirty = {
    quote: recoverJson("调整导入流程", PAYLOADS.quote),
    secret: recoverJson("补部署配置", `部署配置已更新，${PAYLOADS.secret}`),
    privateWord: recoverJson("部署在 fake-host-alpha-88 上的检查", "按清单逐项核对过"),
  };
  for (const kind of DIRTY_KINDS) {
    const res = await runShim(build(await writeTextFile(`recover-${kind}.json`, dirty[kind])));
    expect(await outcome(res), `${kind}：${res.stderr}`).toEqual(BLOCKED);
  }
  const cleanArgs = build(await writeTextFile("recover-clean.json", recoverJson("调整发布脚本", CLEAN_PAYLOAD)));
  const clean = await runShim(cleanArgs);
  expect(await outcome(clean), clean.stderr).toEqual(passedThrough(cleanArgs));
});

it("标准 3：恢复文件不存在或读不了（路径是个目录）时 fail-closed 拦下、真 gh 零调用", async () => {
  const dirPath = join(fx.tempDir, "recover-dir.json");
  await mkdir(dirPath);
  const missing = join(fx.tempDir, "no-such-recover.json");
  for (const args of [
    ["pr", "create", "--recover", missing],
    ["issue", "create", `--recover=${missing}`],
    ["pr", "create", `--recover=${dirPath}`],
    ["issue", "create", "--recover", dirPath],
  ]) {
    const res = await runShim(args);
    expect(await outcome(res), `${args.join(" ")}：${res.stderr}`).toEqual(BLOCKED);
  }
});

it("标准 3：恢复文件内容纳入放行码范围——原内容带码放行，改了恢复文件内容旧码失效", async () => {
  const file = await writeTextFile("recover-pass.json", recoverJson("调整导入流程", PAYLOADS.quote));
  const args = ["pr", "create", "--recover", file];
  const first = await runShim(args);
  expect(await outcome(first), first.stderr).toEqual(BLOCKED);
  const code = readPassCode(first.stderr);
  const again = await runShim(args, { passCode: code });
  expect(await outcome(again), again.stderr).toEqual(passedThrough(args));
  await writeFile(file, recoverJson("调整导入流程（改过）", `${PAYLOADS.quote}另外补一句。`));
  const changed = await runShim(args, { passCode: code });
  expect(await outcome(changed), `改了恢复文件内容，旧码应失效、照样拦：${changed.stderr}`).toEqual({
    exitCode: 1,
    saysBlocked: true,
    realGhCalls: [[...args]],
  });
});

// ---------- 标准 4：UTF-16 ----------

function utf16be(text: string): Buffer {
  return Buffer.from(text, "utf16le").swap16();
}

type Encoding = readonly [label: string, encode: (text: string) => Buffer];

const ENCODINGS: readonly Encoding[] = [
  ["UTF-16 LE 带 BOM（FF FE）", (t) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, "utf16le")])],
  ["UTF-16 LE 无 BOM", (t) => Buffer.from(t, "utf16le")],
  ["UTF-16 BE 带 BOM（FE FF）", (t) => Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(t)])],
  ["UTF-16 BE 无 BOM", (t) => utf16be(t)],
];

function markdownBody(line: string): string {
  return [
    "## Weekly sync notes (v2.3)",
    "",
    "- Status: release script reordered, unit tests are green.",
    `- Note: ${line}`,
    "- Next: run the full regression suite on Monday.",
    "",
  ].join("\n");
}

function apiJson(line: string): string {
  return `${JSON.stringify({ title: "Weekly sync notes (v2.3)", body: `- Note: ${line}`, labels: ["docs"] }, null, 2)}\n`;
}

interface Route {
  readonly label: string;
  readonly render: (line: string) => string;
  /** viaStdin 为 true 时内容走标准输入，args 收到的 file 不用。 */
  readonly viaStdin?: true;
  readonly args: (file: string) => readonly string[];
}

const ROUTES: readonly Route[] = [
  { label: "gh pr comment --body-file <文件>", render: markdownBody, args: (f) => ["pr", "comment", "5", "--body-file", f] },
  { label: "gh issue comment -F <文件>", render: markdownBody, args: (f) => ["issue", "comment", "7", "-F", f] },
  { label: "gh api --input <文件>", render: apiJson, args: (f) => ["api", "repos/fake-owner/fake-repo/issues/1/comments", "--input", f] },
  {
    label: "gh issue create --recover <文件>",
    render: (l) => recoverJson("Weekly sync notes (v2.3)", `- Note: ${l}`),
    args: (f) => ["issue", "create", "--recover", f],
  },
  { label: "gh issue comment --body-file -（标准输入）", render: markdownBody, viaStdin: true, args: () => ["issue", "comment", "7", "--body-file", "-"] },
];

const UTF16_CASES = ENCODINGS.flatMap(([encLabel, encode]) => ROUTES.map((route) => ({ encLabel, encode, route })));

async function sendEncoded(route: Route, bytes: Buffer, name: string): Promise<{ readonly args: readonly string[]; readonly res: ShimResult }> {
  if (route.viaStdin === true) {
    const args = route.args("-");
    return { args, res: await runShim(args, { stdin: bytes }) };
  }
  const args = route.args(await writeTextFile(name, bytes));
  return { args, res: await runShim(args) };
}

it.each(UTF16_CASES)("标准 4：$encLabel 经 $route.label 外发，夹带原话、假密钥、假私人词都认出来拦下，干净内容交给真 gh", async ({ encode, route }) => {
  for (const kind of DIRTY_KINDS) {
    const { res } = await sendEncoded(route, encode(route.render(PAYLOADS[kind])), `utf16-${kind}.txt`);
    expect(await outcome(res), `${kind}：${res.stderr}`).toEqual(BLOCKED);
  }
  const { args, res } = await sendEncoded(route, encode(route.render(CLEAN_PAYLOAD)), "utf16-clean.txt");
  expect(await outcome(res), res.stderr).toEqual(passedThrough(args));
});

it.each(ROUTES.filter((r) => !r.label.includes("--recover")))(
  "标准 4（夹具自检）：同样内容用 UTF-8 经 $label 外发，夹带的照拦、干净的放行（现有行为）",
  async (route) => {
    const utf8 = (t: string): Buffer => Buffer.from(t, "utf8");
    for (const kind of DIRTY_KINDS) {
      const { res } = await sendEncoded(route, utf8(route.render(PAYLOADS[kind])), `utf8-${kind}.txt`);
      expect(await outcome(res), `${kind}：${res.stderr}`).toEqual(BLOCKED);
    }
    const { args, res } = await sendEncoded(route, utf8(route.render(CLEAN_PAYLOAD)), "utf8-clean.txt");
    expect(await outcome(res), res.stderr).toEqual(passedThrough(args));
  },
);
