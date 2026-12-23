// #1461：补的规则是从当前装的 gitleaks 自带规则机械推出来的，不手写。
// 推法就是下面的 tighten；两份配置都必须跟推出来的一字不差，gitleaks 升级后规则变了、两份走岔、少一条，这里都变红。
// 变红时照提示里的差异改 .gitleaks.toml，再把去掉注释的全文抄进 DEFAULT_GITLEAKS_CONFIG_TOML。
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_GITLEAKS_CONFIG_TOML, scanVirtualFiles } from "../index.ts";
import { buildKeySamples, findGitleaksBin, readBundledRules, type BundledRule } from "./bundled-rules-test-fixture.ts";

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

/** 结尾不是那种写死的写法，但一样有边界、一样会漏的五条。 */
const OTHER_BOUNDARIES: Readonly<Record<string, readonly Replacement[]>> = {
  "azure-ad-client-secret": [
    [String.raw`(?:^|[\\'"\x60\s>=:(,)])`, "(?:^|[^A-Za-z0-9])"],
    [String.raw`(?:$|[\\'"\x60\s<),])`, ANY_SYMBOL_ENDING],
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

/** 同名规则只写 regex：gitleaks 会把它并进自带的那条，熵、关键词、路径和放行条件沿用自带的。 */
function expectedConfig(bundled: readonly BundledRule[]): string {
  const rows = bundled
    .filter((rule) => (rule.strictEnding && rule.id !== GUESSING_RULE) || rule.id in OTHER_BOUNDARIES)
    .map((rule) => `  { id = "${rule.id}", regex = '''${tighten(rule)}''' },`);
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
    expect(readFileSync(REPO_GITLEAKS_TOML, "utf8").replace(/^#.*\n/gmu, "")).toBe(expectedConfig(bundled));
  });

  it("没给配置时用的 DEFAULT_GITLEAKS_CONFIG_TOML", () => {
    expect(DEFAULT_GITLEAKS_CONFIG_TOML).toBe(expectedConfig(bundled));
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

/** 五条规则的密钥长什么样；整串由夹具现造，不写在这里。 */
const KEY_SHAPES: Readonly<Record<string, string>> = {
  "azure-ad-client-secret": String.raw`([a-zA-Z0-9_~.]{3}\dQ~[a-zA-Z0-9_~.-]{31})`,
  "jwt-base64": String.raw`ZXlKaGJHY2lPaU[a-zA-Z0-9]{30}_[a-zA-Z0-9]{30}`,
  "openshift-user-token": String.raw`(sha256~[\w-]{43})`,
  "sentry-org-token": String.raw`sntrys_eyJpYXQiO[a-zA-Z0-9+/]{40}LCJyZWdpb25fdXJs[a-zA-Z0-9+/]{40}_[a-zA-Z0-9+/]{43}`,
  "sidekiq-sensitive-url": String.raw`https://([a-f0-9]{8}:[a-f0-9]{8})@gems\.contribsys\.com`,
};
const SYMBOLS = Array.from("!#$%&()*+,-./:;<=>?@[]^_{|}~，。（）「」中é");

function variantsOf(id: string): readonly (readonly [label: string, text: string])[] {
  const samples = bundled
    .filter((rule) => rule.id === id)
    .flatMap((rule) => buildKeySamples({ ...rule, regex: KEY_SHAPES[id] ?? "" }));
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
