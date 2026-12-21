// 验收测试：#1020（#1014 子单 2）AC1–AC5 的命令行部分。只看外面看得到的：orca setup / orca doctor 的文本与 --json 输出、
// 隔离 ORCA_HOME 下 config.toml 的内容、doctor 前后整棵沙盒的快照。全部经 setup-doctor.integration-helper.ts 的一次性沙盒跑
// （临时 HOME + ORCA_HOME + 只含沙盒假命令与 /usr/bin:/bin 的 PATH，回环以外的外联一律拦下），绝不碰交办人真实目录、配置或外网。
// 「setup 写好之后后台读出真实额度数」那半条在 apps/server/src/quota-setup-auto-detect.e2e.test.ts。
// 本文件放在 config/ 而不放 testing/：apps/cli/src/testing/ 已到 24 个文件的上限（check:layout）。
//
// 对实现只做这几条黑盒约定：
// 1. doctor --json 里每一家的额度诊断项是带 status 和 id 的对象，id 含这一家的键（claude_code / agy / codex），
//    或对象里只点名这一家（如 "provider": "agy"）；文本输出里对应那一行点名这一家。
// 2. setup 的额度部分（文本与 --json）点名 Claude Code（或 claude_code），缺工具时带出配置里的工具名与安装命令。
import { existsSync } from "node:fs";
import { QUOTA_PROVIDERS, type QuotaProvider } from "@orca-board/contract";
import { parse as parseToml } from "smol-toml";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  calls, createWorld, disposeWorlds, fakeCommand, isPass, listChecks, outboundUrls, parseDoc, readText, runCli, snapshotTree, writeText,
  type CheckView, type CliRun, type FakeHost, type Sandbox,
} from "../testing/setup-doctor.integration-helper.ts";

afterEach(disposeWorlds);

const SETUP = ["setup", "--non-interactive", "--skip-service", "--skip-tailscale", "--skip-pair", "--skip-claude-statusline"] as const;
const LANGS = ["en", "zh-CN"] as const;
type Lang = (typeof LANGS)[number];
const FORMATS = [{ label: "文本", flags: [] }, { label: "--json", flags: ["--json"] }] as const;
const MATRIX = LANGS.flatMap((lang) => FORMATS.map((format) => ({ lang, ...format })));

/** 仓库默认配置（defaults.toml）里 claude_code 的推荐工具。 */
const DEFAULT_TOOL = { name: "claude-swap", install: "uv tool install claude-swap" } as const;
const CUSTOM_INSTALL = "custom-pkg install my-quota-cli";
const NO_PUBLIC_TOOL: Readonly<Record<Lang, RegExp>> = { "zh-CN": /暂时没有公开的查询工具/u, en: /no public query tool available yet/iu };
const CONFIGURED_WORD: Readonly<Record<Lang, RegExp>> = { "zh-CN": /配好|配置|写入/u, en: /configur|set ?up|\bset\b|wrote|written|added|saved|updated|enabled|registered/iu };
/** 说了「配好了」：先去掉「未配置」这类反义说法再找。 */
const saysConfigured = (lang: Lang, text: string): boolean => CONFIGURED_WORD[lang].test(text.replace(/orca setup|not[_ -]?configured|unconfigured|未配置|没有配置|尚未配置/giu, ""));
const MENTIONS: Readonly<Record<QuotaProvider, RegExp>> = { claude_code: /claude[ _-]?code/iu, agy: /(?:^|[^a-z])agy(?:[^a-z]|$)|antigravity/iu, codex: /codex/iu };
const QUOTA_RE = /quota|额度/iu;
const SKIP_RE = /^(?:not_applicable|n\/a|skipped|skip)$/iu;
const CJK = /[一-鿿]/u;
/** 只读诊断绝不能跑的：查额度命令本身（真工具会外联）、任何安装器、外联与提权命令。 */
const FORBIDDEN = /^(?:cswap|agy-swap) (?:.*\s)?list\b|^(?:uv|pip|pipx|npm|brew|curl|wget|sudo) /u;

/** 假 cswap：被执行时吐一份公开标准格式（orcaQuotaSchemaVersion: 1）的额度 JSON。 */
const STANDARD_JSON = JSON.stringify({ orcaQuotaSchemaVersion: 1, accounts: [{ accountId: "1", active: true, planLabel: "Pro", fiveHour: { status: "measured", usedPct: 37.5, resetsAt: null }, sevenDay: { status: "measured", usedPct: 82, resetsAt: null } }] });
const seedCswap = (sb: Sandbox): Promise<string> => fakeCommand(sb, "cswap", `printf '%s\\n' '${STANDARD_JSON}'`);
const seedInstallerTraps = async (sb: Sandbox): Promise<void> => { for (const name of ["uv", "pip", "pipx", "npm", "brew"]) await fakeCommand(sb, name, "exit 1"); };

const ConfigSchema = z.looseObject({ providers: z.record(z.string(), z.looseObject({ quota_command: z.array(z.string()).optional() })).optional() });
const quotaCommandIn = (toml: string, provider: QuotaProvider): readonly string[] | undefined => ConfigSchema.parse(parseToml(toml)).providers?.[provider]?.quota_command;
const configText = async (sb: Sandbox): Promise<string> => (existsSync(sb.configFile) ? readText(sb.configFile) : "");
const ReportSchema = z.looseObject({ ok: z.boolean() });

const run = (sb: Sandbox, host: FakeHost, argv: readonly string[], lang: Lang = "en"): Promise<CliRun> => runCli(sb, host, argv, { ORCA_LANG: lang });
const normalizedId = (c: CheckView): string => c.id.toLowerCase().replace(/[^a-z0-9]+/gu, "_");

/** 某一家的额度诊断项：id 就是 / 含这一家的键，否则取只点名这一家的额度项。 */
function quotaItem(doc: unknown, provider: QuotaProvider): CheckView | undefined {
  const checks = listChecks(doc);
  const quoted = (c: CheckView, p: string): boolean => c.text.includes(`"${p}"`);
  const others = QUOTA_PROVIDERS.filter((p) => p !== provider);
  return checks.find((c) => normalizedId(c) === provider || (QUOTA_RE.test(c.id) && normalizedId(c).includes(provider)))
    ?? checks.find((c) => QUOTA_RE.test(`${c.id} ${c.text}`) && quoted(c, provider) && !others.some((o) => quoted(c, o)));
}
/** setup --json 里所有额度相关检查项的原文。 */
const quotaJsonText = (doc: unknown): string => listChecks(doc).filter((c) => QUOTA_RE.test(`${c.id} ${c.text}`)).map((c) => c.text).join("\n");
/** 文本输出里和额度工具有关的行。 */
const quotaLines = (stdout: string): readonly string[] => stdout.split("\n").filter((l) => QUOTA_RE.test(l) || /cswap|claude-swap|agy-swap|暂时没有公开|no public query tool/iu.test(l));
const isNotAnomaly = (status: string): boolean => isPass(status) || SKIP_RE.test(status);

// ---------- AC1：探到认得的工具时 setup 自动配好 ----------
it.each(LANGS)("AC1: PATH 上有假 cswap、本机未配置时 orca setup --non-interactive（文本，%s）自动写入 [providers.claude_code].quota_command 并明确告知配好了 Claude Code，退出 0", async (lang) => {
  const { sb, host } = await createWorld();
  const cswap = await seedCswap(sb);
  const result = await run(sb, host, SETUP, lang);
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  expect(quotaCommandIn(await configText(sb), "claude_code"), await configText(sb)).toEqual([cswap, "list", "--json"]);
  const told = result.stdout.split("\n").filter((l) => MENTIONS.claude_code.test(l) && (QUOTA_RE.test(l) || l.includes("cswap")) && saysConfigured(lang, l) && !/^\[FAIL\]/u.test(l));
  expect(told, result.stdout).not.toEqual([]);
});

it("AC1: 同样场景下 orca setup --non-interactive --json 也写好隔离 config.toml，报告 ok 且额度部分点名配好了 Claude Code", async () => {
  const { sb, host } = await createWorld();
  const cswap = await seedCswap(sb);
  const result = await run(sb, host, [...SETUP, "--json"]);
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  const doc = parseDoc(result.stdout);
  expect(ReportSchema.parse(doc).ok).toBe(true);
  expect(quotaCommandIn(await configText(sb), "claude_code"), await configText(sb)).toEqual([cswap, "list", "--json"]);
  const text = quotaJsonText(doc);
  expect({ claude: MENTIONS.claude_code.test(text), configured: saysConfigured("en", text) }, JSON.stringify(doc)).toEqual({ claude: true, configured: true });
});

// ---------- AC2：已有配置绝不被覆盖（埋错：setup 覆盖已有配置则必红） ----------
const HAND_HEADER = "# owner note: hand-picked quota tool, keep as is";
const HAND_BLOCK = ["[providers.claude_code]", "# custom wrapper, do not replace", 'quota_command = ["/custom/my-quota-tool", "--json"] # trailing note'].join("\n");

it.each(FORMATS)("AC2: 隔离 config.toml 已手写 claude_code 的 quota_command 与注释、PATH 上也有 cswap 时，orca setup（$label）不覆盖、注释原样保留，重跑幂等", async ({ flags }) => {
  const control = await createWorld();
  const controlCswap = await seedCswap(control.sb);
  await run(control.sb, control.host, [...SETUP, ...flags]);
  expect(quotaCommandIn(await configText(control.sb), "claude_code"), "对照：没有手写配置时 setup 会写入探到的 cswap（证明下面的「不覆盖」不是因为 setup 什么都不写）").toEqual([controlCswap, "list", "--json"]);
  const { sb, host } = await createWorld();
  await seedCswap(sb);
  await writeText(sb.configFile, `${HAND_HEADER}\n${HAND_BLOCK}\n`);
  const first = await run(sb, host, [...SETUP, ...flags]);
  expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);
  const written = await configText(sb);
  expect({ header: written.includes(HAND_HEADER), block: written.includes(HAND_BLOCK), command: quotaCommandIn(written, "claude_code") }, written).toEqual({ header: true, block: true, command: ["/custom/my-quota-tool", "--json"] });
  const second = await run(sb, host, [...SETUP, ...flags]);
  expect(second.exitCode).toBe(first.exitCode);
  expect(await configText(sb)).toBe(written);
});

// ---------- AC3：缺工具时 setup 与 doctor 写清装什么、怎么装，且随配置变化（埋错：写死安装命令则必红） ----------
it.each(MATRIX)("AC3: PATH 上没有 cswap 时 orca setup（$lang，$label）仍退出 0，额度部分给出配置里的工具名与安装命令", async ({ lang, flags }) => {
  const { sb, host } = await createWorld();
  const result = await run(sb, host, [...SETUP, ...flags], lang);
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  const doc = flags.length > 0 ? parseDoc(result.stdout) : null;
  const text = doc === null ? result.stdout : quotaJsonText(doc);
  expect({ ok: doc === null || ReportSchema.parse(doc).ok, name: text.includes(DEFAULT_TOOL.name), install: text.includes(DEFAULT_TOOL.install) }, result.stdout).toEqual({ ok: true, name: true, install: true });
});

it.each(LANGS)("AC3: PATH 上没有 cswap 时 orca doctor（%s，文本与 --json）对 claude_code 给出配置里的工具名与安装命令", async (lang) => {
  const { sb, host } = await createWorld();
  const textRun = await run(sb, host, ["doctor"], lang);
  expect({ name: textRun.stdout.includes(DEFAULT_TOOL.name), install: textRun.stdout.includes(DEFAULT_TOOL.install) }, textRun.stdout).toEqual({ name: true, install: true });
  const doc = parseDoc((await run(sb, host, ["doctor", "--json"], lang)).stdout);
  const item = quotaItem(doc, "claude_code");
  expect(item, JSON.stringify(listChecks(doc).map((c) => c.id))).toBeDefined();
  expect({ name: item?.text.includes(DEFAULT_TOOL.name), install: item?.text.includes(DEFAULT_TOOL.install), pass: isPass(item?.status ?? "pass") }, item?.text).toEqual({ name: true, install: true, pass: false });
});

it.each(LANGS)("AC3: 隔离 config.toml 覆盖 [quota_tools.claude_code].install_command 后重跑 orca doctor（%s，文本与 --json），立即显示新命令、不再出现旧默认命令", async (lang) => {
  const { sb, host } = await createWorld();
  const before = await run(sb, host, ["doctor"], lang);
  expect(before.stdout, "覆盖前应显示仓库默认安装命令").toContain(DEFAULT_TOOL.install);
  await writeText(sb.configFile, `[quota_tools.claude_code]\ninstall_command = "${CUSTOM_INSTALL}"\n`);
  const textRun = await run(sb, host, ["doctor"], lang);
  const jsonRun = await run(sb, host, ["doctor", "--json"], lang);
  const item = quotaItem(parseDoc(jsonRun.stdout), "claude_code");
  expect({
    text: textRun.stdout.includes(CUSTOM_INSTALL), textOld: textRun.stdout.includes(DEFAULT_TOOL.install),
    item: item?.text.includes(CUSTOM_INSTALL), jsonOld: jsonRun.stdout.includes(DEFAULT_TOOL.install),
  }, `${textRun.stdout}\n${jsonRun.stdout}`).toEqual({ text: true, textOld: false, item: true, jsonOld: false });
});

// ---------- AC4：无公开工具的程序照实提示；doctor 零写入、零外联 ----------
it.each(LANGS)("AC4: 未配置且未装 agy-swap 时 orca doctor --json（%s）对 agy 与 codex 照实报「暂时没有公开的查询工具」，不报为异常", async (lang) => {
  const { sb, host } = await createWorld();
  const doc = parseDoc((await run(sb, host, ["doctor", "--json"], lang)).stdout);
  for (const provider of ["agy", "codex"] as const) {
    const item = quotaItem(doc, provider);
    expect(item, `${provider}: ${JSON.stringify(listChecks(doc).map((c) => c.id))}`).toBeDefined();
    expect({ phrase: NO_PUBLIC_TOOL[lang].test(item?.text ?? ""), notAnomaly: isNotAnomaly(item?.status ?? "missing") }, item?.text).toEqual({ phrase: true, notAnomaly: true });
  }
});

it.each(LANGS)("AC4: 未配置且未装 agy-swap 时 orca doctor 文本输出（%s）对 agy 与 codex 各有一行照实报「暂时没有公开的查询工具」，且不是 WARN / FAIL", async (lang) => {
  const { sb, host } = await createWorld();
  const result = await run(sb, host, ["doctor"], lang);
  const lines = result.stdout.split("\n").filter((l) => NO_PUBLIC_TOOL[lang].test(l));
  expect({ agy: lines.some((l) => MENTIONS.agy.test(l)), codex: lines.some((l) => MENTIONS.codex.test(l)), flagged: lines.filter((l) => /^\[(?:WARN|FAIL|ERROR)\]/u.test(l)) }, result.stdout).toEqual({ agy: true, codex: true, flagged: [] });
});

const READONLY_SCENES = [
  { scene: "什么额度工具都没装", seed: (): Promise<void> => Promise.resolve() },
  { scene: "PATH 上有 cswap 但本机未配置", seed: async (sb: Sandbox): Promise<void> => { await seedCswap(sb); } },
  { scene: "本机已配置 cswap", seed: async (sb: Sandbox): Promise<void> => { await writeText(sb.configFile, `[providers.claude_code]\nquota_command = ${JSON.stringify([await seedCswap(sb), "list", "--json"])}\n`); } },
] as const;

it.each(READONLY_SCENES.flatMap((scene) => FORMATS.map((format) => ({ ...scene, ...format }))))("AC4: $scene 时 orca doctor（$label）零文件写入（整棵沙盒快照不变）、零外联，不执行查额度命令也不调任何安装器", async ({ seed, flags }) => {
  const { sb, host } = await createWorld();
  await seedInstallerTraps(sb);
  await seed(sb);
  const tree = async (): Promise<readonly (readonly [string, string])[]> => [...(await snapshotTree(sb.root))].filter(([rel]) => rel !== "calls.log");
  const before = await tree();
  const result = await run(sb, host, ["doctor", ...flags]);
  expect(result.stdout.trim().length, result.stderr).toBeGreaterThan(0);
  expect(await tree()).toEqual(before);
  expect({ writes: host.writes, outbound: outboundUrls, forbidden: (await calls(sb)).filter((c) => FORBIDDEN.test(c)) }).toEqual({ writes: [], outbound: [], forbidden: [] });
  const checked = flags.length > 0
    ? quotaItem(parseDoc(result.stdout), "claude_code") !== undefined
    : result.stdout.split("\n").some((l) => MENTIONS.claude_code.test(l) && (QUOTA_RE.test(l) || /cswap|claude-swap/u.test(l)));
  expect(checked, `doctor 应当确实做了 claude_code 的额度工具检查（零写入要在检查跑过时成立）\n${result.stdout}`).toBe(true);
});

// ---------- AC5：符合 docs/ui-copy.md（中英分开、称呼与标点、中英文之间留空格） ----------
const UI_COPY_ZH = [
  { rule: "称呼用「你」不用「您」", bad: /您/u },
  { rule: "省略号用 … 不用 ...", bad: /\.\.\./u },
  { rule: "句尾不带「了、呢、啦、吧」", bad: /[了呢啦吧][。！？.!?]?\s*$/u },
  { rule: "中文与英文、数字之间留半角空格", bad: /[一-鿿][A-Za-z0-9]|[A-Za-z0-9][一-鿿]/u },
] as const;

it.each([
  { label: "orca setup（缺 cswap）", argv: SETUP },
  { label: "orca doctor（缺 cswap）", argv: ["doctor"] },
])("AC5: $label 的额度提示中文版是中文且合 docs/ui-copy.md，英文版不夹中文", async ({ argv }) => {
  const { sb, host } = await createWorld();
  const zh = quotaLines((await run(sb, host, argv, "zh-CN")).stdout);
  const en = quotaLines((await run(sb, host, argv, "en")).stdout);
  expect({ zh: zh.some((l) => CJK.test(l)), en: en.length > 0 && en.every((l) => !CJK.test(l)) }, `${zh.join("\n")}\n---\n${en.join("\n")}`).toEqual({ zh: true, en: true });
  const broken = UI_COPY_ZH.flatMap(({ rule, bad }) => zh.filter((l) => bad.test(l)).map((l) => `${rule}: ${l}`));
  expect(broken).toEqual([]);
});
