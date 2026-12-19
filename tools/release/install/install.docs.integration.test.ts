// #925 验收预写（AC3 文档部分）：README.md（英文版，默认在前）与 README.zh-CN.md（首行链回英文版）讲清一键安装与公钥指纹核对；
// docs/guide/en/ 与 docs/guide/zh-CN/ 双语指南覆盖 install.sh 与指纹核对、orca setup / --adopt、orca doctor、orca upgrade / --from-checkout /
// --rollback、orca uninstall / --purge，以及「卸载不碰防泄露替身、要撤需单独动手」的说明；四处常读文档各自 ≤150 行，安装命令不带 sudo，
// 不出现本机路径。只读仓库文件，不起进程。黑盒口径约定见 install.script.e2e.test.ts 文件头。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");
const guideFiles = (lang: "en" | "zh-CN"): readonly string[] =>
  readdirSync(join(REPO_ROOT, "docs", "guide", lang), { recursive: true, encoding: "utf8" }).filter((rel) => rel.endsWith(".md")).map((rel) => `docs/guide/${lang}/${rel}`);
const guideText = (lang: "en" | "zh-CN"): string => guideFiles(lang).map(read).join("\n");
const CJK = /[㐀-鿿]/u;
const COMMAND_TOKENS = ["install.sh", "--expected-key-fingerprint", "orca setup", "--adopt", "orca doctor", "orca upgrade", "--from-checkout", "--rollback", "orca uninstall", "--purge"] as const;
const missing = (text: string, needles: readonly (string | RegExp)[]): readonly string[] =>
  needles.filter((n) => (typeof n === "string" ? !text.includes(n) : !n.test(text))).map(String);

it("AC3: README.md is the English default (language switcher, then English prose) and README.zh-CN.md links back on its first line", () => {
  const en = read("README.md").split("\n");
  expect(en[0]).toContain("](README.zh-CN.md)");
  const firstProse = en.slice(1).find((line) => line.trim().length > 0 && !line.startsWith("#") && !line.startsWith("["));
  expect(firstProse !== undefined && !CJK.test(firstProse)).toBe(true);
  expect(read("README.zh-CN.md").split("\n")[0]).toMatch(/\]\((?:\.\/)?README\.md\)/u);
});

it("AC3: both READMEs explain the one-line installer and how to check the release key fingerprint", () => {
  expect(missing(read("README.md"), ["install.sh", /fingerprint/iu, "docs/guide/en/"])).toEqual([]);
  expect(missing(read("README.zh-CN.md"), ["install.sh", "指纹", "docs/guide/zh-CN/"])).toEqual([]);
});

it("AC3: the English guide covers install, fingerprint, setup/adopt, doctor, upgrade/from-checkout/rollback, uninstall/purge and separate leak-guard removal", () => {
  expect(missing(guideText("en"), [...COMMAND_TOKENS, /fingerprint/iu, /leak[- ]guard/iu, /\bseparate(?:ly)?\b|\bindependent(?:ly)?\b/iu])).toEqual([]);
});

it("AC3: the Chinese guide covers the same commands, fingerprint check and separate leak-guard removal", () => {
  expect(missing(guideText("zh-CN"), [...COMMAND_TOKENS, "指纹", "防泄露", /单独|独立/u])).toEqual([]);
});

it("AC3: the English and Chinese guides pair up file by file", () => {
  const names = (lang: "en" | "zh-CN"): readonly string[] => guideFiles(lang).map((rel) => rel.slice(`docs/guide/${lang}/`.length)).sort();
  expect(names("zh-CN")).toEqual(names("en"));
});

it("AC3: READMEs and guides stay within 150 lines each, never pipe the installer into sudo, and contain no local machine paths", () => {
  const docs = ["README.md", "README.zh-CN.md", ...guideFiles("en"), ...guideFiles("zh-CN")];
  const tooLong = docs.filter((rel) => read(rel).replace(/\n$/u, "").split("\n").length > 150);
  expect(tooLong).toEqual([]);
  const sudoInstall = docs.flatMap((rel) => read(rel).split("\n").filter((line) => /\|\s*sudo\b|^\s*sudo\s+(?:sh|bash)\b/u.test(line)).map((line) => `${rel}: ${line}`));
  expect(sudoInstall).toEqual([]);
  const localPaths = docs.flatMap((rel) => read(rel).split("\n").filter((line) => /\/Users\/(?!Shared\b)[A-Za-z]|\/private\/var\/folders\//u.test(line)).map((line) => `${rel}: ${line}`));
  expect(localPaths).toEqual([]);
});
