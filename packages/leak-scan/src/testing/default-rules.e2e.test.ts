// #1461：补的规则是从当前装的 gitleaks 自带规则机械推出来的，不手写。
// 自带规则一条不覆盖，放宽的另起名字「<原名>-adjacent」：同名覆盖的话，前面一处假的会先匹配、吃掉真密钥的开头，原来认得出的就丢了。
// 推法就是下面的 tighten 和 copyFields；两份配置都必须跟推出来的一字不差，gitleaks 升级后正则、熵、关键词等任何一项变了、
// 两份走岔、少一条，这里都变红。
// 变红时照提示里的差异改 .gitleaks.toml，再把去掉注释的全文抄进 DEFAULT_GITLEAKS_CONFIG_TOML。
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_GITLEAKS_CONFIG_TOML, scanVirtualFiles, type LeakFinding } from "../index.ts";
import {
  buildKeySamples,
  findGitleaksBin,
  readBundledRules,
  type BundledRule,
  type KeySample,
} from "./bundled-rules-test-fixture.ts";

const REPO_GITLEAKS_TOML = resolve(import.meta.dirname, "..", "..", "..", "..", ".gitleaks.toml");
/** 只靠变量名猜，放宽后会把常量名当成密钥，维持自带的写法。 */
const GUESSING_RULE = "generic-api-key";

const STRICT_ENDING = String.raw`(?:[\x60'"\s;]|\\[nr]|$)`;
/** 密钥后面只要不是字母数字就算结束；自带的几种结尾全包在里面。 */
const ANY_SYMBOL_ENDING = "(?:[^A-Za-z0-9]|$)";
/** \b 不把下划线当边界，单独补上。 */
const FRONT = String.raw`(?:\b|_)`;

type Replacement = readonly [from: string, to: string];

/** 结尾写死、但正则中间还有边界的三条，要多改一处。 */
const INNER_BOUNDARIES: Readonly<Record<string, readonly Replacement[]>> = {
  "atlassian-api-token": [[String.raw`|\b(ATATT3`, `|${FRONT}(ATATT3`]],
  "openai-api-key": [[String.raw`)\b|sk-`, ")|sk-"]],
  "sourcegraph-access-token": [[String.raw`(\b(`, "(("], [String.raw`)\b)`, "))"]],
};

/** 结尾不是那种写死的写法，但一样有边界、一样会漏的七条。 */
const OTHER_BOUNDARIES: Readonly<Record<string, readonly Replacement[]>> = {
  "azure-ad-client-secret": [
    [String.raw`(?:^|[\\'"\x60\s>=:(,)])`, "(?:^|[^A-Za-z0-9])"],
    [String.raw`(?:$|[\\'"\x60\s<),])`, ANY_SYMBOL_ENDING],
  ],
  "curl-auth-header": [[String.raw`(?:\B|\s|\z)`, ANY_SYMBOL_ENDING]],
  // 方括号里换个先后，意思不变：代码里那份是模板字符串，不能出现「$」紧跟「{」。
  "curl-auth-user": [
    [String.raw`(?:\s|\z)`, ANY_SYMBOL_ENDING],
    ["$" + "{}@.-]", "$@{}.-]"],
  ],
  // key_ops 只是分组名，不影响匹配；原样抄进配置，「key…>一串字母」会被 generic-api-key 当成密钥，配置自己就提交不了。
  "jwt-base64": [[String.raw`\bZXlK`, `${FRONT}ZXlK`], ["(?P<key_ops>", "(?P<k_ops>"]],
  "openshift-user-token": [[String.raw`(?:[^\w-]|\z)`, ANY_SYMBOL_ENDING]],
  "sentry-org-token": [[String.raw`(?:[^a-zA-Z0-9+/]|\z)`, ANY_SYMBOL_ENDING]],
  "sidekiq-sensitive-url": [[String.raw`(?:[\/|\#|\?|:]|$)`, ANY_SYMBOL_ENDING]],
};

function tighten(rule: BundledRule): string {
  const replacements = INNER_BOUNDARIES[rule.id] ?? OTHER_BOUNDARIES[rule.id] ?? [];
  const replaced = replacements.reduce((regex, [from, to]) => {
    if (!regex.includes(from)) throw new Error(`gitleaks 改了 ${rule.id} 的写法，这里的替换要跟着改`);
    return regex.replace(from, () => to);
  }, rule.regex.replaceAll(STRICT_ENDING, () => ANY_SYMBOL_ENDING));
  return replaced.replace(/^(\(\?i\))?\\b/u, `$1${FRONT}`);
}

/** 自带规则的原文，一条一段；夹具只读出几项，这里要全部。 */
function readRuleBlocks(bin: string): ReadonlyMap<string, string> {
  const program = readFileSync(bin);
  const start = program.indexOf('title = "gitleaks config"');
  const blocks = program.subarray(start, program.indexOf(0, start)).toString("utf8").split("[[rules]]\n").slice(1);
  return new Map(blocks.map((block) => [/^id = "([^"]+)"$/mu.exec(block)?.[1] ?? "", block]));
}

function readTable(table: string, id: string): readonly string[] {
  const fields = table.trim().split(/\n(?=\w+ = )/u).map((field) => field.replace(/\n\s*/gu, " "));
  const known = /^\w+ = (?:"[^"]*"|'''.*'''|[\d.]+|\[ ?(?:"[^"]*"|'''.*?''')(?:, (?:"[^"]*"|'''.*?'''))*,? ?\])$/u;
  if (!fields.every((field) => known.test(field))) throw new Error(`${id} 有这里不认识的写法，照抄不了`);
  return fields;
}

/** 除 id 和 regex 外每一项照抄原文；不认识的写法直接报错，不悄悄漏抄。 */
function copyFields(block: string, id: string): readonly string[] {
  const [main = "", ...allowlists] = block.replace(/^\s*#.*\n/gmu, "").split("[[rules.allowlists]]\n");
  const own = readTable(main, id).filter((field) => !/^(?:id|regex) = /u.test(field));
  if (allowlists.length === 0) return own;
  // 放行条件里有公开的示例密钥，隔开写，仓库里不留整串；正则的意思不变。
  const tables = allowlists.map((table) => `{ ${readTable(table, id).join(", ").replaceAll("'''AIza", "'''(?:AIza)")} }`);
  return [...own, `allowlists = [${tables.join(", ")}]`];
}

function isWidened(rule: BundledRule): boolean {
  return (rule.strictEnding && rule.id !== GUESSING_RULE) || rule.id in OTHER_BOUNDARIES;
}

function expectedConfig(rules: readonly BundledRule[], blocks: ReadonlyMap<string, string>): string {
  const rows = rules.filter(isWidened).map((rule) => {
    const fields = [`id = "${rule.id}-adjacent"`, `regex = '''${tighten(rule)}'''`, ...copyFields(blocks.get(rule.id) ?? "", rule.id)];
    return `  { ${fields.join(", ")} },`;
  });
  return ["rules = [", ...rows, "]", "", "[extend]", "useDefault = true", ""].join("\n");
}

let gitleaksBin = "";
let workDir = "";
let bundledOnlyConfig = "";
let bundled: readonly BundledRule[] = [];

beforeAll(async () => {
  gitleaksBin = await findGitleaksBin();
  bundled = readBundledRules(gitleaksBin);
  workDir = await mkdtemp(join(tmpdir(), "orca-default-rules-"));
  bundledOnlyConfig = join(workDir, "bundled-only.toml");
  await writeFile(bundledOnlyConfig, "[extend]\nuseDefault = true\n", "utf8");
});

afterAll(async () => {
  if (workDir.length > 0) await rm(workDir, { recursive: true, force: true });
});

describe("两份配置都跟从自带规则推出来的一字不差", () => {
  it("仓库根的 .gitleaks.toml", () => {
    expect(readFileSync(REPO_GITLEAKS_TOML, "utf8").replace(/^#.*\n/gmu, "")).toBe(expectedConfig(bundled, readRuleBlocks(gitleaksBin)));
  });

  it("没给配置时用的 DEFAULT_GITLEAKS_CONFIG_TOML", () => {
    expect(DEFAULT_GITLEAKS_CONFIG_TOML).toBe(expectedConfig(bundled, readRuleBlocks(gitleaksBin)));
  });
});

it("补的规则写进仓库，扫描时不会撞上自己", async () => {
  const toLines = (text: string) => text.split("\n").map((line, i) => ({ location: `line ${String(i + 1)}`, text: line }));
  const result = await scanVirtualFiles({
    files: [{ locationPrefix: "config", lines: toLines(readFileSync(REPO_GITLEAKS_TOML, "utf8")) }],
    env: process.env,
    gitleaksBin,
  });
  expect(result).toEqual({ kind: "clean" });
});

/** 结尾写法不同的七条，密钥长什么样；整串由夹具现造，不写在这里。 */
const KEY_SHAPES: Readonly<Record<string, string>> = {
  "azure-ad-client-secret": String.raw`([a-zA-Z0-9_~.]{3}\dQ~[a-zA-Z0-9_~.-]{31})`,
  "curl-auth-header": String.raw`curl -H "Authorization: Bearer [a-zA-Z0-9]{24}"`,
  "curl-auth-user": String.raw`curl -u user:[a-zA-Z0-9]{16}`,
  "jwt-base64": String.raw`ZXlKaGJHY2lPaU[a-zA-Z0-9]{30}_[a-zA-Z0-9]{30}`,
  "openshift-user-token": String.raw`(sha256~[\w-]{43})`,
  "sentry-org-token": String.raw`sntrys_eyJpYXQiO[a-zA-Z0-9+/]{40}LCJyZWdpb25fdXJs[a-zA-Z0-9+/]{40}_[a-zA-Z0-9+/]{43}`,
  "sidekiq-sensitive-url": String.raw`https://([a-f0-9]{8}:[a-f0-9]{8})@gems\.contribsys\.com`,
};
const SYMBOLS = Array.from("!#$%&()*+,-./:;<=>?@[]^_{|}~，。（）「」中é");

function samplesOf(rule: BundledRule): readonly KeySample[] {
  const shape = KEY_SHAPES[rule.id];
  return buildKeySamples(shape === undefined ? rule : { ...rule, regex: shape });
}

function variantsOf(id: string): readonly (readonly [label: string, text: string])[] {
  const samples = bundled.filter((rule) => rule.id === id).flatMap(samplesOf);
  return samples.flatMap(({ text }, i) => [
    [`${id} ${String(i)} 单独一行`, text] as const,
    ...SYMBOLS.flatMap((symbol) => [
      [`${id} ${String(i)} 后面跟 ${symbol}`, `${text}${symbol}tail`] as const,
      [`${id} ${String(i)} 前面挨 ${symbol}`, `${symbol}${text}`] as const,
    ]),
  ]);
}

async function missed(variants: readonly (readonly [string, string])[], configPath: string | null): Promise<readonly string[]> {
  const result = await scanVirtualFiles({
    files: variants.map(([location, text]) => ({ locationPrefix: "sample", lines: [{ location, text }] })),
    env: process.env,
    gitleaksBin,
    ...(configPath !== null ? { defaultConfigPath: configPath } : {}),
  });
  if (result.kind !== "leaks") throw new Error(`扫描没跑成：${result.kind}`);
  const caught = new Set(result.findings.map((finding) => finding.location));
  return variants.map(([label]) => label).filter((label) => !caught.has(label));
}

describe.each(Object.keys(OTHER_BOUNDARIES))("%s：结尾写法不同，一样补上", (id) => {
  it("造的样本自带规则认得出一部分，紧挨某些符号就漏", async () => {
    const variants = variantsOf(id);
    const lost = await missed(variants, bundledOnlyConfig);
    expect(lost.length, "自带规则一种都认不出，样本造得不对").toBeLessThan(variants.length);
    expect(lost.length, "自带规则已经不漏了，这条可以去掉").toBeGreaterThan(0);
  });

  it.each([
    { name: "仓库根的配置", configPath: REPO_GITLEAKS_TOML },
    { name: "没给配置", configPath: null },
  ])("$name：前后紧挨哪种符号都认得出", async ({ configPath }) => {
    expect(await missed(variantsOf(id), configPath)).toEqual([]);
  });
});

/** 真密钥后面跟的符号，要挑自带规则本来就认的。 */
const DEFAULT_CLOSING = `"`;
const CLOSING: Readonly<Record<string, string>> = { "sidekiq-sensitive-url": "/" };
const JOINERS = ["-", "_", ":", "=", ","];
const PLACEHOLDER: readonly (readonly [RegExp, string])[] = [[/\d/gu, "0"], [/[a-z]/gu, "a"], [/[A-Z]/gu, "A"]];

/** 占位串：开头照真的留几个字，后面每个字换成同类的 0、a、A，长短各来几种，好吃掉真密钥的开头。 */
function placeholdersFor(sample: KeySample): readonly string[] {
  const operator = /^[\w.\s'"-]*[=>:|?,]+[\s'"=]*/u.exec(sample.text)?.[0].length ?? 0;
  const keeps = sample.startsWithKey ? [4, 8, 12] : [operator, operator + 4];
  return keeps.flatMap((keep) => {
    const filled = PLACEHOLDER.reduce((text, [from, to]) => text.replace(from, to), sample.text.slice(keep));
    return [0, 5, 12].map((cut) => sample.text.slice(0, keep) + filled.slice(0, Math.max(0, filled.length - cut)));
  });
}

/** 靠变量名认的规则还有一种假的：变量名自己叠起来，正好跟密钥一样长。 */
function stackedName(sample: KeySample): readonly string[] {
  const [name = ""] = /^[A-Za-z]+/u.exec(sample.text) ?? [];
  const keyLength = sample.text.length - (/^[\w.\s'"-]*[=>:|?,]+[\s'"=]*/u.exec(sample.text)?.[0].length ?? 0);
  if (sample.startsWithKey || name === "") return [];
  return [`${name},${name.repeat(keyLength).slice(-Math.max(1, keyLength - name.length))}`];
}

/** 每行假的在前、真的在后，真的单独放时自带规则认得出。 */
function fakeFirstLines(sample: KeySample): readonly string[] {
  const joined = placeholdersFor(sample).flatMap((fake) => JOINERS.map((joiner) => `${fake}${joiner}${sample.text}`));
  return [...joined, ...stackedName(sample).map((fake) => `${fake}${sample.text}`)].map((line) => `${sample.lead}${line}${CLOSING[sample.rule.id] ?? DEFAULT_CLOSING}`);
}

/** 每条规则取前两个样本，各放一个文件；返回认出来的行，按「规则名 第几行」记。 */
async function caughtFakeFirst(configPath: string | null): Promise<ReadonlySet<string>> {
  const files = bundled.filter(isWidened).flatMap((rule) =>
    samplesOf(rule).slice(0, 2).map((sample, i) => ({
      locationPrefix: "sample",
      lines: fakeFirstLines(sample).flatMap((text, n) => [
        { location: `${rule.id} 样本 ${String(i)} 第 ${String(n)} 行`, text },
        { location: "gap", text: "" },
      ]),
      ...(sample.fileName !== null ? { relPath: `s${String(i)}/${sample.fileName}` } : {}),
    })),
  );
  const result = await scanVirtualFiles({
    files,
    env: process.env,
    gitleaksBin,
    ...(configPath !== null ? { defaultConfigPath: configPath } : {}),
  });
  if (result.kind !== "leaks") throw new Error(`扫描没跑成：${result.kind}`);
  return new Set(result.findings.map((finding) => finding.location));
}

describe("同一行假的在前、真的在后，自带规则认得出的一行都不丢", () => {
  let before: ReadonlySet<string> = new Set();
  beforeAll(async () => {
    before = await caughtFakeFirst(bundledOnlyConfig);
  });

  it("每条规则都造出了自带规则认得出的行", () => {
    const uncovered = bundled.filter((rule) => isWidened(rule) && ![...before].some((label) => label.startsWith(`${rule.id} `)));
    expect(uncovered.map((rule) => rule.id)).toEqual([]);
  });

  it.each([
    { name: "仓库根的配置", configPath: REPO_GITLEAKS_TOML },
    { name: "没给配置", configPath: null },
  ])("$name", async ({ configPath }) => {
    const after = await caughtFakeFirst(configPath);
    expect([...before].filter((label) => !after.has(label))).toEqual([]);
  });
});

describe("放宽的规则报成自带的原名，同一个密钥只报一处", () => {
  const scanLine = async (text: string, configs: { defaultConfigPath?: string; privateConfigPath?: string }): Promise<readonly LeakFinding[]> => {
    const files = [{ locationPrefix: "sample", lines: [{ location: "line 1", text }] }];
    const result = await scanVirtualFiles({ files, env: process.env, gitleaksBin, ...configs });
    if (result.kind === "leaks") return result.findings;
    if (result.kind === "clean") return [];
    throw new Error(`扫描没跑成：${result.kind}`);
  };
  const stripeKey = (): string => bundled.filter((rule) => rule.id === "stripe-access-token").flatMap(samplesOf)[0]?.text ?? "";

  it.each([
    { name: "仓库根的配置", configs: { defaultConfigPath: REPO_GITLEAKS_TOML } },
    { name: "没给配置", configs: {} },
  ])("$name：两条都认得出的并成一处，只有放宽的认得出的照样报", async ({ configs }) => {
    for (const ending of ["", " tail", '"', ",tail", "@tail", "_tail"]) {
      const findings = await scanLine(`${stripeKey()}${ending}`, configs);
      expect(findings.map((finding) => finding.ruleId), `后面跟 ${ending}`).toEqual(["stripe-access-token"]);
    }
    expect(await scanLine(`${stripeKey()}@tail`, { defaultConfigPath: bundledOnlyConfig })).toEqual([]);
  });

  it("私人词配置里碰巧同样结尾的规则名不碰", async () => {
    const privateConfigPath = join(workDir, "private.toml");
    await writeFile(privateConfigPath, "[[rules]]\nid = \"office-adjacent\"\nregex = '''northwing'''\n", "utf8");
    const findings = await scanLine("northwing", { privateConfigPath });
    expect(findings.map((finding) => [finding.category, finding.ruleId])).toEqual([["private_word", "office-adjacent"]]);
  });
});
