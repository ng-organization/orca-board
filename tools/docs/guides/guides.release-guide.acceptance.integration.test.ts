// #965 验收预写（第 4 条）：正式签名公钥「流程和文档齐了、等维护者本人跑那一条命令」。
// - 仓库里不得提交任何私钥（逐个扫 git 跟踪文件里的 PEM 私钥块）。正式公钥 apps/cli/src/release/release-signing.pub.pem
//   由维护者本人在场跑 pnpm run release:keygen 生成后提交，本单不放开发用或假的公钥（这一点靠审 diff，不写成测试，免得维护者提交真公钥后误红）。
// - 配对的双语发版指南 docs/guide/zh-CN/release.md 与 docs/guide/en/release.md：各自不超过 150 行、中英标题层级逐个对齐，
//   讲清首次生成正式公钥（维护者本机非 AI 终端执行，私钥绝不进仓库、权限 0600）、私钥离线保管与密钥库备份、
//   私钥丢失或泄露时的轮换（pnpm run release:keygen -- --force、提交新公钥、发布公告、已装机器重装），
//   以及打标签发版、pnpm run release:sign -- --tag 盖章上传 install.sh.sig 与 release-manifest.sig.json、用新公钥验签 install.sh。
// 只读仓库文件与 git 跟踪清单，不起别的进程，不碰任何真实私钥。
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listGitWorkspaceFiles } from "../../quality/check-shared.ts";
import { checkDocs, createDefaultSource } from "./check-docs.ts";
import { classifyMarkdownLines, splitMarkdownLines } from "./markdown-lines.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ZH_GUIDE = "docs/guide/zh-CN/release.md";
const EN_GUIDE = "docs/guide/en/release.md";
const MAX_GUIDE_LINES = 150;
const SCAN_BATCH_SIZE = 64;
const PEM_DASHES = "-".repeat(5);
const PRIVATE_KEY_PEM_HEADER = new RegExp(`${PEM_DASHES}BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY${PEM_DASHES}`, "u");

function isMissingFileError(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "EISDIR");
}

async function readRepoFileOrNull(rel: string): Promise<Buffer | null> {
  try {
    return await readFile(join(REPO_ROOT, rel));
  } catch (err: unknown) {
    if (isMissingFileError(err)) return null;
    throw err;
  }
}

async function readGuide(rel: string): Promise<string | null> {
  return (await readRepoFileOrNull(rel))?.toString("utf8") ?? null;
}

function headingLevels(content: string): readonly number[] {
  return classifyMarkdownLines(splitMarkdownLines(content)).flatMap((item) => (item.kind === "heading" ? [item.level] : []));
}

type Requirement = readonly [label: string, test: (text: string) => boolean];

const has = (needle: string) => (text: string) => text.includes(needle);
const matches = (pattern: RegExp) => (text: string) => pattern.test(text);
const someLine = (...patterns: readonly RegExp[]) => (text: string) =>
  text.split("\n").some((line) => patterns.every((pattern) => pattern.test(line)));

const ZH_REQUIREMENTS: readonly Requirement[] = [
  ["首次生成正式公钥的命令 pnpm run release:keygen", has("pnpm run release:keygen")],
  ["由维护者（交办人）本人操作", matches(/维护者|交办人/u)],
  ["在本机非 AI 终端执行", someLine(/AI/u, /终端/u)],
  ["私钥绝不进仓库", someLine(/私钥/u, /仓库/u, /不|禁止|绝不/u)],
  ["私钥文件权限 0600", has("0600")],
  ["生成后把公钥提交进仓库（apps/cli/src/release/release-signing.pub.pem）", has("apps/cli/src/release/release-signing.pub.pem")],
  ["私钥离线保管", has("离线")],
  ["密钥库备份", (text) => text.includes("密钥库") && text.includes("备份")],
  ["丢失或泄露时轮换：pnpm run release:keygen -- --force", has("pnpm run release:keygen -- --force")],
  ["轮换后提交新公钥", someLine(/提交/u, /公钥/u)],
  ["轮换后发布公告", has("公告")],
  ["已装机器重装", matches(/重装|重新安装/u)],
  ["打标签发版", has("标签")],
  ["盖章上传：pnpm run release:sign -- --tag", has("pnpm run release:sign -- --tag")],
  ["上传 install.sh.sig", has("install.sh.sig")],
  ["上传 release-manifest.sig.json", has("release-manifest.sig.json")],
  ["用新公钥验签 install.sh", (text) => text.includes("验签") && someLine(/install\.sh\.sig/u)(text)],
];

const EN_REQUIREMENTS: readonly Requirement[] = [
  ["first official key generation command pnpm run release:keygen", has("pnpm run release:keygen")],
  ["run by the maintainer (owner) in person", matches(/\bmaintainer\b|\bowner\b/iu)],
  ["run in a local non-AI terminal", someLine(/\bAI\b/u, /terminal/iu)],
  ["the private key never enters the repository", someLine(/private key/iu, /repo/iu, /\b(?:never|not|must not|don't|do not)\b/iu)],
  ["private key file mode 0600", has("0600")],
  ["commit the public key (apps/cli/src/release/release-signing.pub.pem)", has("apps/cli/src/release/release-signing.pub.pem")],
  ["keep the private key offline", matches(/offline/iu)],
  ["back up to the key store", (text) => /\bbackups?\b|\bback(?:s|ed|ing)?(?:[\s-]+\w+){0,2}[\s-]+up\b/iu.test(text) &&/key[\s-]?store|vault|password manager/iu.test(text)],
  ["rotate on loss or leak: pnpm run release:keygen -- --force", has("pnpm run release:keygen -- --force")],
  ["commit the new public key after rotation", someLine(/commit/iu, /public key/iu)],
  ["publish an announcement after rotation", matches(/announce/iu)],
  ["reinstall on machines that already installed", matches(/re-?install/iu)],
  ["tag the release", matches(/\btag\b/iu)],
  ["stamp and upload: pnpm run release:sign -- --tag", has("pnpm run release:sign -- --tag")],
  ["upload install.sh.sig", has("install.sh.sig")],
  ["upload release-manifest.sig.json", has("release-manifest.sig.json")],
  ["verify install.sh with the new public key", (text) => /verif/iu.test(text) && someLine(/install\.sh\.sig/u)(text)],
];

function missingRequirements(text: string, requirements: readonly Requirement[]): readonly string[] {
  return requirements.filter(([, test]) => !test(text)).map(([label]) => label);
}

describe("#965 第 4 条 / 正式签名公钥只差维护者跑那一条命令", () => {
  it("git 跟踪的文件里没有任何 PEM 私钥块（开发私钥与正式私钥都不得进仓库）", async () => {
    const files = await listGitWorkspaceFiles(REPO_ROOT);
    const offenders: string[] = [];
    for (let start = 0; start < files.length; start += SCAN_BATCH_SIZE) {
      const batch = files.slice(start, start + SCAN_BATCH_SIZE);
      const contents = await Promise.all(batch.map((rel) => readRepoFileOrNull(rel)));
      contents.forEach((bytes, index) => {
        const rel = batch[index];
        if (rel !== undefined && bytes !== null && PRIVATE_KEY_PEM_HEADER.test(bytes.toString("latin1"))) offenders.push(rel);
      });
    }
    expect(files.length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});

describe("#965 第 4 条 / 双语发版指南（私钥保管与轮换）", () => {
  it("docs/guide/zh-CN/release.md 与 docs/guide/en/release.md 成对存在，各自不超过 150 行，中英标题层级逐个对齐", async () => {
    const [zh, en] = await Promise.all([readGuide(ZH_GUIDE), readGuide(EN_GUIDE)]);
    expect(zh, `缺少 ${ZH_GUIDE}`).not.toBeNull();
    expect(en, `缺少 ${EN_GUIDE}`).not.toBeNull();
    if (zh === null || en === null) return;
    expect(zh.replace(/\n$/u, "").split("\n").length).toBeLessThanOrEqual(MAX_GUIDE_LINES);
    expect(en.replace(/\n$/u, "").split("\n").length).toBeLessThanOrEqual(MAX_GUIDE_LINES);
    const zhLevels = headingLevels(zh);
    expect(zhLevels.length).toBeGreaterThan(0);
    expect(zhLevels).toEqual(headingLevels(en));
  });

  it("中文发版指南讲清生成正式公钥、私钥保管、轮换与盖章上传验签各步", async () => {
    const zh = await readGuide(ZH_GUIDE);
    expect(zh, `缺少 ${ZH_GUIDE}`).not.toBeNull();
    expect(missingRequirements(zh ?? "", ZH_REQUIREMENTS)).toEqual([]);
  });

  it("英文发版指南讲清同样的各步", async () => {
    const en = await readGuide(EN_GUIDE);
    expect(en, `缺少 ${EN_GUIDE}`).not.toBeNull();
    expect(missingRequirements(en ?? "", EN_REQUIREMENTS)).toEqual([]);
  });

  it("check:docs 对两份发版指南不报任何问题", async () => {
    const result = await checkDocs(createDefaultSource(REPO_ROOT));
    expect(result.violations.filter((v) => v.file === ZH_GUIDE || v.file === EN_GUIDE)).toEqual([]);
    expect(result.pairedGuideCount).toBeGreaterThanOrEqual(2);
  });
});
