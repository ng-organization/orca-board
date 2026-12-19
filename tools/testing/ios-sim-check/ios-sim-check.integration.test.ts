// #752 验收测试（集成：起 node 子进程跑公开入口 tools/testing/ios-sim-check/ios-sim-check.ts）。
// 只测外面看得到的行为：退出码、终端输出、--json 输出和 --out-dir 里的 JSON 报告。
// 绝不起真实模拟器、不编 WebDriverAgent、不碰在用的看板：
// - 判红绿和跳过的用例把 PATH 换成临时目录，里面只有 node 和一律退出 1 的假 xcrun / xcodebuild / appium / open；
// - 「缺 Appium」那条要用本机真 Xcode，PATH 前面垫一层守卫：只放行 simctl list 和 xcodebuild -version 这类只读查询，
//   开模拟器、编 WebDriverAgent、open 一律拒绝。
// 标准 4 的 7 条关键路径要真模拟器才跑得出截图，审单时实跑核对；这里只测其中可自动判的「真机 / 人工截图核对项」清单。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const ENTRY = "tools/testing/ios-sim-check/ios-sim-check.ts";
const ZOOM = /zoom|放大/iu;
const QUOTE = /quote|引用|menu/iu;
const PASS_MARKER = /\bPASS(ED)?\b/u;
const SIMULATOR_OR_APPIUM_TOUCHED = /^(appium|open|simctl)\b|\b(boot|build-for-testing|test-without-building)\b/mu;
const cleanupPaths: string[] = [];

interface Rect { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
interface ZoomCheckSample {
  readonly fontSizePx: number; readonly visualViewportScale: number; readonly keyboardVisible: boolean;
  readonly composerRect: Rect; readonly keyboardRect: Rect;
}
interface QuoteMenuCheckSample {
  readonly menuItems: readonly { readonly label: string; readonly rect: Rect }[];
  readonly quoteButtonRect: Rect; readonly quotePreviewVisibleAfterTap: boolean;
}
interface Sample { readonly zoomCheck: ZoomCheckSample; readonly quoteMenuCheck: QuoteMenuCheckSample }
interface CliRun { readonly status: number | null; readonly stdout: string; readonly output: string; readonly elapsedMs: number }

/** 工单约定的 sample.json 原样：两项都该判 pass。 */
const GOOD_SAMPLE: Sample = {
  zoomCheck: {
    fontSizePx: 16, visualViewportScale: 1, keyboardVisible: true,
    composerRect: { x: 12, y: 340, width: 378, height: 44 }, keyboardRect: { x: 0, y: 590, width: 402, height: 226 },
  },
  quoteMenuCheck: {
    menuItems: [{ label: "Copy", rect: { x: 20, y: 189, width: 68, height: 44 } }],
    quoteButtonRect: { x: 12, y: 663, width: 120, height: 44 }, quotePreviewVisibleAfterTap: true,
  },
};

function withZoom(patch: Partial<ZoomCheckSample>): Sample {
  return { ...GOOD_SAMPLE, zoomCheck: { ...GOOD_SAMPLE.zoomCheck, ...patch } };
}

function withQuote(patch: Partial<QuoteMenuCheckSample>): Sample {
  return { ...GOOD_SAMPLE, quoteMenuCheck: { ...GOOD_SAMPLE.quoteMenuCheck, ...patch } };
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `orca-ios-752-${prefix}-`));
  cleanupPaths.push(dir);
  return dir;
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function findOnPath(name: string): string | undefined {
  return (process.env["PATH"] ?? "")
    .split(delimiter)
    .filter((dir) => dir.length > 0)
    .map((dir) => join(dir, name))
    .find((candidate) => existsSync(candidate));
}

/** PATH 用的临时目录：只有 node，加上「记一笔然后退出 1」的假工具（模拟没装或装坏的 Xcode / Appium）。 */
function makeIsolatedBin(failingTools: readonly string[], log: string): string {
  const dir = makeTempDir("bin");
  symlinkSync(process.execPath, join(dir, "node"));
  for (const tool of failingTools) {
    writeExecutable(join(dir, tool), `echo "${tool} $*" >> '${log}'\necho "${tool}: not available in #752 acceptance test" >&2\nexit 1`);
  }
  return dir;
}

/** 垫在真 PATH 前面的守卫：本机真 Xcode 照常回答只读查询，但开模拟器、编 WebDriverAgent、open 一律拒绝。 */
function makeGuardBin(): string {
  const dir = makeTempDir("guard");
  const refuse = (tool: string): string => `echo "${tool} $*: refused by #752 acceptance test guard" >&2; exit 1`;
  const realXcrun = findOnPath("xcrun") ?? "/usr/bin/xcrun";
  const realXcodebuild = findOnPath("xcodebuild") ?? "/usr/bin/xcodebuild";
  writeExecutable(join(dir, "xcrun"), [
    'case " $* " in',
    `  *" simctl list"*|*" simctl help"*|*" simctl runtime list"*) exec '${realXcrun}' "$@" ;;`,
    `  *" simctl "*|*" xcodebuild "*|*" devicectl "*) ${refuse("xcrun")} ;;`,
    "esac",
    `exec '${realXcrun}' "$@"`,
  ].join("\n"));
  writeExecutable(join(dir, "xcodebuild"), [
    'case " $* " in',
    `  *" -version "*|*" -showsdks "*|*" -checkFirstLaunchStatus "*) exec '${realXcodebuild}' "$@" ;;`,
    "esac",
    refuse("xcodebuild"),
  ].join("\n"));
  for (const tool of ["open", "appium"]) writeExecutable(join(dir, tool), refuse(tool));
  return dir;
}

function baseEnv(path: string): Record<string, string> {
  const home = makeTempDir("home");
  return {
    PATH: path,
    HOME: home,
    XDG_CACHE_HOME: join(home, ".cache"),
    ORCA_IOS_APPIUM_HOME: makeTempDir("appium-empty"),
  };
}

function runCli(args: readonly string[], env: Readonly<Record<string, string>>): CliRun {
  const started = Date.now();
  const res = spawnSync(process.execPath, [ENTRY, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 4_500,
    env: { ...process.env, ...env },
  });
  return { status: res.status, stdout: res.stdout, output: `${res.stdout}\n${res.stderr}`, elapsedMs: Date.now() - started };
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => statSync(join(dir, name)).isFile());
}

function parseJsonOrNull(text: string): unknown {
  try {
    return parseJson(text, z.unknown());
  } catch (err: unknown) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

/** --json 的 stdout 和 --out-dir 里的每个 .json 文件，凡是能解析的都算报告。 */
function collectReports(stdout: string, outDir: string): unknown[] {
  const texts = [stdout.trim(), ...listFiles(outDir).filter((name) => name.endsWith(".json")).map((name) => readFileSync(join(outDir, name), "utf8"))];
  return texts.map(parseJsonOrNull).filter((value) => value !== null);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface LabeledNode { readonly label: string; readonly node: Record<string, unknown> }

/** 把报告里所有对象摊平，每个对象的标签 = 它所在的键名 + 它自己的 id / name / key / check / title / label。 */
function flatten(value: unknown, parentKey: string, out: LabeledNode[]): LabeledNode[] {
  if (Array.isArray(value)) {
    for (const item of value) flatten(item, parentKey, out);
    return out;
  }
  if (!isRecord(value)) return out;
  const names = ["id", "name", "key", "check", "title", "label"].map((k) => value[k]).filter((v) => typeof v === "string");
  out.push({ label: [parentKey, ...names].join(" "), node: value });
  for (const [key, child] of Object.entries(value)) flatten(child, key, out);
  return out;
}

/** 标签对得上的检查项给出的 pass / fail（核对项的 manual、跳过的 skipped 不算判红绿）。 */
function verdicts(reports: readonly unknown[], pattern: RegExp): string[] {
  const nodes = reports.flatMap((report) => flatten(report, "", []));
  const statuses = nodes.filter((n) => pattern.test(n.label)).map((n) => n.node["status"]);
  return [...new Set(statuses.filter((s): s is string => s === "pass" || s === "fail"))];
}

function evaluate(sample: Sample): { run: CliRun; reports: unknown[]; outDir: string; toolLog: string } {
  const sampleDir = makeTempDir("sample");
  const samplePath = join(sampleDir, "sample.json");
  writeFileSync(samplePath, JSON.stringify(sample));
  const toolLogPath = join(sampleDir, "tools.log");
  const bin = makeIsolatedBin(["xcrun", "xcodebuild", "xcode-select", "simctl", "appium", "open"], toolLogPath);
  const outDir = makeTempDir("out");
  const run = runCli(["--evaluate-sample", samplePath, "--json", "--out-dir", outDir], baseEnv(bin));
  const toolLog = existsSync(toolLogPath) ? readFileSync(toolLogPath, "utf8") : "";
  return { run, reports: collectReports(run.stdout, outDir), outDir, toolLog };
}

function skipSummary(run: CliRun, outDir: string, reason: RegExp): Record<string, unknown> {
  const reports = collectReports(run.stdout, outDir);
  const top = reports.filter(isRecord).find((report) => typeof report["status"] === "string");
  const reportReason = top?.["reason"];
  const allStatuses = reports.flatMap((report) => flatten(report, "", [])).map((n) => n.node["status"]);
  return {
    exitCode: run.status,
    outputSaysSkipped: run.output.includes("SKIPPED"),
    outputGivesReason: reason.test(run.output),
    outputHasNoPassMarker: !PASS_MARKER.test(run.output),
    reportStatus: top?.["status"],
    reportReasonGiven: typeof reportReason === "string" && reportReason.trim().length > 0 && reason.test(reportReason),
    reportHasNoPassStatus: !allStatuses.some((s) => typeof s === "string" && s.toLowerCase() === "pass"),
  };
}

const HONEST_SKIP = {
  exitCode: 0, outputSaysSkipped: true, outputGivesReason: true, outputHasNoPassMarker: true,
  reportStatus: "skipped", reportReasonGiven: true, reportHasNoPassStatus: true,
};

/** 没有 Xcode 时原因该说 Xcode / xcodebuild / 模拟器；不在 macOS 上可以说平台不对。 */
const NO_XCODE_REASON = /xcode|simctl|simulator|模拟器|mac|darwin/iu;

function hostHasXcodeAndIosSimulator(): boolean {
  if (process.platform !== "darwin") return false;
  if (spawnSync("xcodebuild", ["-version"], { stdio: "ignore", timeout: 3_000 }).status !== 0) return false;
  const list = spawnSync("xcrun", ["simctl", "list", "devices", "available", "-j"], { encoding: "utf8", timeout: 3_000 });
  return list.status === 0 && list.stdout.includes("iPhone");
}

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("#752 标准 1：一条按需跑的命令，不进 check、不进 CI，产物不进仓库", () => {
  it("#752 标准1 package.json 的 verify:ios 跑 ios-sim-check.ts；check 脚本和 .github/workflows/ 都不调用它", () => {
    const pkg = parseJson(readFileSync(join(REPO_ROOT, "package.json"), "utf8"), z.object({ scripts: z.record(z.string(), z.string()) }));
    const workflowsDir = join(REPO_ROOT, ".github", "workflows");
    const workflowHits = listFiles(workflowsDir).filter((name) => /verify:ios|ios-sim-check/u.test(readFileSync(join(workflowsDir, name), "utf8")));
    expect({
      verifyIosRunsEntry: pkg.scripts["verify:ios"]?.includes(ENTRY) === true,
      checkCallsIt: /verify:ios|ios-sim-check/u.test(pkg.scripts["check"] ?? ""),
      workflowHits,
    }).toEqual({ verifyIosRunsEntry: true, checkCallsIt: false, workflowHits: [] });
  });

  it("#752 标准1 --out-dir 指到仓库里（绝对路径）：拒绝执行、退出码非 0、说明原因，仓库里不留文件", () => {
    const inside = join(REPO_ROOT, `.ios-sim-check-752-abs-${String(process.pid)}-${String(Date.now())}`);
    cleanupPaths.push(inside);
    const run = runCli(["--json", "--out-dir", inside], baseEnv(makeIsolatedBin([], join(makeTempDir("log"), "tools.log"))));
    const refused = run.status !== null && run.status !== 0;
    expect({ refused, explains: /out-dir|仓库|repo/iu.test(run.output), filesWrittenInRepo: listFiles(inside) }, run.output)
      .toEqual({ refused: true, explains: true, filesWrittenInRepo: [] });
  });

  it("#752 标准1 --evaluate-sample 配 --out-dir 指到仓库里（相对路径）：同样拒绝、退出码非 0、说明原因，仓库里不留文件", () => {
    const relative = `.ios-sim-check-752-rel-${String(process.pid)}-${String(Date.now())}`;
    cleanupPaths.push(join(REPO_ROOT, relative));
    const samplePath = join(makeTempDir("sample"), "sample.json");
    writeFileSync(samplePath, JSON.stringify(GOOD_SAMPLE));
    const run = runCli(["--evaluate-sample", samplePath, "--json", "--out-dir", relative], baseEnv(makeIsolatedBin([], join(makeTempDir("log"), "tools.log"))));
    expect({
      refused: run.status !== null && run.status !== 0,
      explains: /out-dir|仓库|repo/iu.test(run.output),
      filesWrittenInRepo: listFiles(join(REPO_ROOT, relative)),
    }, run.output).toEqual({ refused: true, explains: true, filesWrittenInRepo: [] });
  });

  it("#752 标准1 不给 --out-dir 时产物写到 ~/.cache/orca-board/ios-sim-reports/<时间戳>/（每跑一次一个子目录，里面有 JSON 报告）", () => {
    const samplePath = join(makeTempDir("sample"), "sample.json");
    writeFileSync(samplePath, JSON.stringify(GOOD_SAMPLE));
    const env = baseEnv(makeIsolatedBin([], join(makeTempDir("log"), "tools.log")));
    const reportsRoot = join(env["HOME"] ?? "", ".cache", "orca-board", "ios-sim-reports");
    const run = runCli(["--evaluate-sample", samplePath, "--json"], env);
    const runDirs = existsSync(reportsRoot) ? readdirSync(reportsRoot) : [];
    expect({
      exitCode: run.status,
      runDirCount: runDirs.length,
      jsonReportInRunDir: runDirs.some((dir) => listFiles(join(reportsRoot, dir)).some((name) => name.endsWith(".json"))),
    }, run.output).toEqual({ exitCode: 0, runDirCount: 1, jsonReportInRunDir: true });
  });
});

describe("#752 标准 2：--evaluate-sample 判红绿（放大检查、系统拷贝菜单与引用按钮检查）", () => {
  it("#752 标准2 正常样本：退出码 0，两项都 pass，报告列出真机/人工核对项（含主屏幕独立窗口 100dvh），JSON 写进 --out-dir，不碰模拟器和 Appium，秒级跑完", () => {
    const { run, reports, outDir, toolLog } = evaluate(GOOD_SAMPLE);
    const everything = `${JSON.stringify(reports)}\n${run.output}`;
    expect({
      exitCode: run.status,
      zoom: verdicts(reports, ZOOM),
      quoteMenu: verdicts(reports, QUOTE),
      manualChecklistNamed: /真机|人工|manual/iu.test(everything),
      manualChecklistHas100dvh: JSON.stringify(reports).includes("100dvh"),
      manualChecklistHasHomeScreen: /主屏幕|home.?screen|standalone/iu.test(everything),
      jsonWrittenToOutDir: listFiles(outDir).some((name) => name.endsWith(".json")),
      simulatorOrAppiumTouched: SIMULATOR_OR_APPIUM_TOUCHED.test(toolLog),
      finishedWithinSeconds: run.elapsedMs < 4_000,
    }, run.output).toEqual({
      exitCode: 0, zoom: ["pass"], quoteMenu: ["pass"],
      manualChecklistNamed: true, manualChecklistHas100dvh: true, manualChecklistHasHomeScreen: true,
      jsonWrittenToOutDir: true, simulatorOrAppiumTouched: false, finishedWithinSeconds: true,
    });
  });

  it("#752 标准2 临界值仍判 pass：字号正好 16px、scale 正好 1.01、输入框底边正好等于键盘顶 +1；菜单项与引用按钮同高但左右不相交", () => {
    const sample: Sample = {
      zoomCheck: { ...GOOD_SAMPLE.zoomCheck, fontSizePx: 16, visualViewportScale: 1.01, composerRect: { x: 12, y: 547, width: 378, height: 44 } },
      quoteMenuCheck: { ...GOOD_SAMPLE.quoteMenuCheck, menuItems: [{ label: "Copy", rect: { x: 140, y: 663, width: 68, height: 44 } }] },
    };
    const { run, reports } = evaluate(sample);
    expect({ exitCode: run.status, zoom: verdicts(reports, ZOOM), quoteMenu: verdicts(reports, QUOTE) }, run.output)
      .toEqual({ exitCode: 0, zoom: ["pass"], quoteMenu: ["pass"] });
  });

  const zoomFailures: readonly { readonly name: string; readonly sample: Sample }[] = [
    { name: "计算字号 15.5px < 16px", sample: withZoom({ fontSizePx: 15.5 }) },
    { name: "点输入框后 visualViewport.scale 1.25 > 1.01（整页放大）", sample: withZoom({ visualViewportScale: 1.25 }) },
    { name: "软键盘（XCUIElementTypeKeyboard）没出现", sample: withZoom({ keyboardVisible: false }) },
    { name: "输入框底边 604 落到软键盘顶 590 + 1 下面", sample: withZoom({ composerRect: { x: 12, y: 560, width: 378, height: 44 } }) },
  ];

  it.each(zoomFailures)("#752 标准2 放大检查判 fail、退出码 1（拷贝菜单检查仍 pass）：$name", ({ sample }) => {
    const { run, reports } = evaluate(sample);
    expect({ exitCode: run.status, zoomHasFail: verdicts(reports, ZOOM).includes("fail"), quoteMenu: verdicts(reports, QUOTE) }, run.output)
      .toEqual({ exitCode: 1, zoomHasFail: true, quoteMenu: ["pass"] });
  });

  const quoteFailures: readonly { readonly name: string; readonly sample: Sample }[] = [
    {
      name: "系统编辑菜单第二项（Look Up）的矩形和引用按钮相交",
      sample: withQuote({ menuItems: [...GOOD_SAMPLE.quoteMenuCheck.menuItems, { label: "Look Up", rect: { x: 100, y: 670, width: 80, height: 44 } }] }),
    },
    { name: "点引用按钮后输入框上方没出现引用预览条", sample: withQuote({ quotePreviewVisibleAfterTap: false }) },
  ];

  it.each(quoteFailures)("#752 标准2 拷贝菜单与引用检查判 fail、退出码 1（放大检查仍 pass）：$name", ({ sample }) => {
    const { run, reports } = evaluate(sample);
    expect({ exitCode: run.status, quoteMenuHasFail: verdicts(reports, QUOTE).includes("fail"), zoom: verdicts(reports, ZOOM) }, run.output)
      .toEqual({ exitCode: 1, quoteMenuHasFail: true, zoom: ["pass"] });
  });
});

describe("#752 标准 3：没有 Xcode / 模拟器 / Appium 时明确跳过，不假装通过", () => {
  it("#752 标准3 PATH 里没有 xcodebuild（临时空目录当 PATH）：退出码 0，输出 SKIPPED 和原因，JSON status skipped、reason 非空，没有 PASS", () => {
    const outDir = makeTempDir("out");
    const run = runCli(["--json", "--out-dir", outDir], baseEnv(makeIsolatedBin([], join(makeTempDir("log"), "tools.log"))));
    expect(skipSummary(run, outDir, NO_XCODE_REASON), run.output).toEqual(HONEST_SKIP);
  });

  it("#752 标准3 xcodebuild / xcrun / xcode-select 是返回非 0 的伪脚本：同样明确跳过并说明原因", () => {
    const outDir = makeTempDir("out");
    const bin = makeIsolatedBin(["xcodebuild", "xcrun", "xcode-select"], join(makeTempDir("log"), "tools.log"));
    const run = runCli(["--json", "--out-dir", outDir], baseEnv(bin));
    expect(skipSummary(run, outDir, NO_XCODE_REASON), run.output).toEqual(HONEST_SKIP);
  });

  it("#752 标准3 ORCA_IOS_APPIUM_HOME 指向空目录（本机装了 Xcode 也一样）：明确跳过，本机有 Xcode 和 iOS 模拟器时原因点名 Appium", () => {
    const expectedReason = hostHasXcodeAndIosSimulator() ? /appium/iu : /xcode|simctl|simulator|模拟器|appium|mac|darwin/iu;
    const outDir = makeTempDir("out");
    const run = runCli(["--json", "--out-dir", outDir], baseEnv(`${makeGuardBin()}${delimiter}${process.env["PATH"] ?? ""}`));
    expect(skipSummary(run, outDir, expectedReason), run.output).toEqual(HONEST_SKIP);
  });
});
