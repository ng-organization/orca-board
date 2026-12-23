// #1461 验收测试（标准 1–7、9）：密钥前后紧挨符号也要认得出。
//
// 规则名单不写在这里：每次从当前装的 gitleaks 里读出自带规则，照正则现造样本，再拿去真扫。
// gitleaks 升级后多出一条同样写死结尾的规则，这里自动多查一条；没补上就变红。
// 只看「这一行有没有被认出来」，不看是哪条规则认的、规则写在哪儿、怎么写的。
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildScanPayload,
  runGitleaksStdin,
  scanVirtualFiles,
  type LeakFinding,
  type ScanSourceLine,
  type ScanVirtualFile,
} from "../index.ts";
import {
  buildKeySamples,
  findGitleaksBin,
  readBundledRules,
  type BundledRule,
  type KeySample,
} from "./bundled-rules-test-fixture.ts";

const REPO_GITLEAKS_TOML = resolve(import.meta.dirname, "..", "..", "..", "..", ".gitleaks.toml");
const SCAN_TIMEOUT_MS = 18_000;

const ASCII_SYMBOLS = Array.from("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");
const WIDE_SYMBOLS = Array.from("，。、；：？！“”（）《》【】「」…—～￥中é😀");
const ALL_SYMBOLS = [...ASCII_SYMBOLS, ...WIDE_SYMBOLS];
/** 只靠变量名猜的兜底规则：放宽结尾会把代码里的常量名当成密钥，所以维持原样，只守住现在认得出的。 */
const GUESSING_RULE = "generic-api-key";
/** gitleaks 自带规则本来就认的几种结尾。 */
const PLAIN_ENDINGS = ["", " tail", "\ttail", "'", '"', "`", ";"];

interface Case {
  readonly sample: KeySample;
  /** 失败时只报这个：规则名加前后的符号，不带密钥。 */
  readonly label: string;
  readonly line: string;
}

interface Route {
  /** 给一批样本，返回认出来的那些 label。 */
  readonly scan: (cases: readonly Case[]) => Promise<ReadonlySet<string>>;
  /** 只扫一段文字、没有文件名的路，挑文件名的规则本来就用不上。 */
  readonly hasFileNames: boolean;
}

let gitleaksBin = "";
let workDir = "";
let bundledOnlyConfig = "";
let strictRules: readonly BundledRule[] = [];
/** 要放宽的每一条规则的样本。 */
let samples: readonly KeySample[] = [];

beforeAll(async () => {
  gitleaksBin = await findGitleaksBin();
  workDir = await mkdtemp(join(tmpdir(), "orca-key-symbols-"));
  bundledOnlyConfig = join(workDir, "bundled-only.toml");
  await writeFile(bundledOnlyConfig, "[extend]\nuseDefault = true\n", "utf8");
  strictRules = readBundledRules(gitleaksBin).filter((rule) => rule.strictEnding);
  samples = strictRules.filter((rule) => rule.id !== GUESSING_RULE).flatMap(buildKeySamples);
});

afterAll(async () => {
  if (workDir.length > 0) await rm(workDir, { recursive: true, force: true });
});

/** 每条样本之间空一行，免得上一条的结尾把换行吃掉，影响下一条的开头。 */
function toLines(cases: readonly Case[]): ScanSourceLine[] {
  return cases.flatMap((item) => [
    ...item.line.split("\n").map((text) => ({ location: item.label, text })),
    { location: "gap", text: "" },
  ]);
}

function groupBy(cases: readonly Case[], keyOf: (item: Case) => string): readonly (readonly [Case, ...Case[]])[] {
  const groups = new Map<string, [Case, ...Case[]]>();
  for (const item of cases) {
    const group = groups.get(keyOf(item));
    if (group === undefined) groups.set(keyOf(item), [item]);
    else group.push(item);
  }
  return [...groups.values()];
}

/** 每条样本单独一个文件：别的规则要的关键词不在同一个文件里，盖不住漏掉的那条。 */
async function scanFiles(cases: readonly Case[], configPath: string | null): Promise<readonly LeakFinding[]> {
  const files: ScanVirtualFile[] = groupBy(cases, (item) => item.sample.text).map((group, i) => {
    const { fileName } = group[0].sample;
    return {
      locationPrefix: "sample",
      lines: toLines(group),
      ...(fileName !== null ? { relPath: `s${String(i)}/${fileName}` } : {}),
    };
  });
  const result = await scanVirtualFiles({
    files,
    env: process.env,
    gitleaksBin,
    timeoutMs: SCAN_TIMEOUT_MS,
    ...(configPath !== null ? { defaultConfigPath: configPath } : {}),
  });
  if (result.kind === "clean") return [];
  if (result.kind !== "leaks") throw new Error(`扫描没跑成：${result.kind}`);
  return result.findings;
}

async function scanText(cases: readonly Case[]): Promise<readonly string[]> {
  const payload = buildScanPayload(toLines(cases));
  const outcome = await runGitleaksStdin({
    mode: "default",
    input: payload.buffer,
    env: process.env,
    gitleaksBin,
    timeoutMs: SCAN_TIMEOUT_MS,
  });
  if (outcome.kind === "clean") return [];
  if (outcome.kind !== "leaks") throw new Error(`扫描没跑成：${outcome.kind}`);
  return outcome.findings.map((finding) => payload.locate(finding.StartLine));
}

const BUNDLED_ONLY: Route = {
  hasFileNames: true,
  scan: async (cases) => new Set((await scanFiles(cases, bundledOnlyConfig)).map((finding) => finding.location)),
};

const ROUTES: readonly { readonly name: string; readonly route: Route }[] = [
  {
    name: "仓库根的配置（提交前、推送前、CI）",
    route: {
      hasFileNames: true,
      scan: async (cases) => new Set((await scanFiles(cases, REPO_GITLEAKS_TOML)).map((finding) => finding.location)),
    },
  },
  {
    name: "没给配置（推送通知过滤）",
    route: {
      hasFileNames: true,
      scan: async (cases) => new Set((await scanFiles(cases, null)).map((finding) => finding.location)),
    },
  },
  {
    name: "没给配置、走标准输入（gh 外发）",
    route: {
      hasFileNames: false,
      // 标准输入只有一份内容：密钥自己不带关键词的规则单独扫，免得它的关键词让别的样本也被认出来。
      scan: async (cases) => {
        const loneRules = new Set(cases.filter((item) => item.sample.lead !== "").map((item) => item.sample.rule.id));
        const groups = groupBy(cases, ({ sample }) => (loneRules.has(sample.rule.id) ? sample.rule.id : ""));
        return new Set((await Promise.all(groups.map(scanText))).flat());
      },
    },
  },
];

function labelOf(sample: KeySample, where: string, symbol: string): string {
  const inner = Array.from(sample.text).filter((ch) => sample.ownSymbols.has(ch)).join("");
  return `${sample.rule.id}（长 ${String(sample.text.length)}，自带 ${inner}）${where} ${JSON.stringify(symbol)}`;
}

function withEndings(chosen: readonly KeySample[], endings: readonly string[]): Case[] {
  return chosen.flatMap((sample) =>
    endings.map((ending) => ({
      sample,
      label: labelOf(sample, "后面跟", ending),
      line: `${sample.lead}${sample.text}${ending}`,
    })),
  );
}

function withFronts(chosen: readonly KeySample[], fronts: readonly string[]): Case[] {
  return chosen.flatMap((sample) =>
    fronts.map((front) => ({
      sample,
      label: labelOf(sample, "前面挨", front),
      line: `${sample.lead}${front}${sample.text}`,
    })),
  );
}

function symbolEndings(symbols: readonly string[]): string[] {
  return symbols.flatMap((symbol) => [symbol, `${symbol}tail`]);
}

/** 后面跟不属于这种密钥自己字符的符号；- 和 _ 另有一条测试。靠变量名认的样本多，只试「符号后面还有字」。 */
function withForeignEndings(symbols: readonly string[]): Case[] {
  return samples.flatMap((sample) => {
    const foreign = symbols.filter((symbol) => !sample.ownSymbols.has(symbol) && !"-_".includes(symbol));
    return withEndings([sample], sample.startsWithKey ? symbolEndings(foreign) : foreign.map((symbol) => `${symbol}tail`));
  });
}

/** 漏掉的按规则归拢：规则名 → 漏了几种写法和其中一种。 */
async function missedBy(route: Route, cases: readonly Case[]): Promise<Record<string, string>> {
  const readable = cases.filter((item) => route.hasFileNames || item.sample.fileName === null);
  const caught = await route.scan(readable);
  const missed = new Map<string, string[]>();
  for (const { label, sample } of readable) {
    if (!caught.has(label)) missed.set(sample.rule.id, [...(missed.get(sample.rule.id) ?? []), label]);
  }
  return Object.fromEntries([...missed].map(([id, labels]) => [id, `漏 ${String(labels.length)} 种，如 ${labels[0] ?? ""}`]));
}

const ORDINARY_TEXTS = [
  "  ...UI_HINT_I18N_KEYS,\n  ...PART2_UI_HINT_I18N_KEYS,\n  ...PART3_UI_HINT_I18N_KEYS,",
  "desk_live_dashboardrefresh@next",
  "disk_test_environmentsetup#next",
  "npm_install_dependencies@next",
  "sk_live_short@next",
  "请看 sk_test_ 开头的那一行",
];

function ordinaryCases(): Case[] {
  const [any] = samples;
  if (any === undefined) throw new Error("一条样本都没有");
  return ORDINARY_TEXTS.map((text) => ({ sample: { ...any, text, lead: "", fileName: null }, label: text, line: text }));
}

describe("样本是照当前装的 gitleaks 现造的", () => {
  it("写死结尾的自带规则每条都造得出样本，而且 gitleaks 自己就是用那条规则认出来的", async () => {
    expect(strictRules.length, "一条都没读到：gitleaks 换了结尾的写法，这份测试要跟着改").toBeGreaterThan(0);
    const cases = withEndings(strictRules.flatMap(buildKeySamples), [" tail"]);
    const ruleIds = new Set((await scanFiles(cases, bundledOnlyConfig)).map((finding) => finding.ruleId));
    expect(strictRules.map((rule) => rule.id).filter((id) => !ruleIds.has(id))).toEqual([]);
  });
});

describe.each(ROUTES)("$name", ({ route }) => {
  it("密钥后面紧挨不属于自己的英文符号，每条规则都认得出", async () => {
    expect(await missedBy(route, withForeignEndings(ASCII_SYMBOLS))).toEqual({});
  });

  it("密钥后面紧挨中文标点、汉字和表情，每条规则都认得出", async () => {
    expect(await missedBy(route, withForeignEndings(WIDE_SYMBOLS))).toEqual({});
  });

  it("密钥后面紧挨 - 和 _，连自己就带这两个字符的规则也认得出", async () => {
    expect(await missedBy(route, withEndings(samples, symbolEndings(["-", "_"])))).toEqual({});
  });

  it("靠自己开头认的规则，密钥前面紧挨符号（含下划线）、中文标点和汉字都认得出", async () => {
    const cases = withFronts(samples.filter((sample) => sample.startsWithKey), ALL_SYMBOLS);
    expect(cases.length).toBeGreaterThan(0);
    expect(await missedBy(route, cases)).toEqual({});
  });

  it("现在认得出的写法照样认得出：空白、引号、反引号、分号和行尾", async () => {
    expect(await missedBy(route, withEndings(samples, PLAIN_ENDINGS))).toEqual({});
  });

  it("只加不减：gitleaks 自带规则单独认得出的（含 generic-api-key），这条路一个不少", async () => {
    const cases = withEndings(strictRules.flatMap(buildKeySamples), [...PLAIN_ENDINGS, ",", ")", "。", "/", "="])
      .filter((item) => route.hasFileNames || item.sample.fileName === null);
    const [bundled, actual] = await Promise.all([BUNDLED_ONLY.scan(cases), route.scan(cases)]);
    const lost = [...bundled].filter((label) => !actual.has(label));
    expect([...bundled].filter((label) => label.startsWith(GUESSING_RULE)).length).toBeGreaterThan(0);
    expect(lost).toEqual([]);
  });

  it("平常的代码和单词不受牵连：常量名、长得像密钥开头的单词", async () => {
    expect([...(await route.scan(ordinaryCases()))]).toEqual([]);
  });
});
