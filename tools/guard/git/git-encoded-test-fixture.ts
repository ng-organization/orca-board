// 「换了编码的提交说明、作者名、打标签的人都要查」验收共用的夹具：把指定字节真写进 git 对象库，再问两条检查放不放行。
//
// 密钥、私人词、原话、人名全是编的；仓库、对话、原话库都在测试临时目录里，编码设置只写进这里建的仓库。
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PrePushUpdate } from "@orca-board/leak-scan";
import {
  buildFakeGitHubToken,
  buildFakePrivateConfigToml,
  createIsolatedToolBin,
} from "../../testing/fixtures/guard-runner.ts";
import { checkGitPushOwnerQuotes, formatOwnerQuoteGuardFailure } from "../owner-quote/owner-quote-guard.ts";
import { QUOTE, plantOwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { extractPrePushFiles, scanVirtualFilesWithGitleaks } from "../scan/virtual-scan.ts";

const GITLEAKS_TOML = resolve(import.meta.dirname, "..", "..", "..", ".gitleaks.toml");
const ZERO_SHA = "0".repeat(40);
const OBJECT_TIME = "1700000000 +0000";
const QUOTE_ECHO_WINDOW = 10;

/** 编的中文私人词：转了码就认不出来，只含 ASCII 的词试不出 GBK 那几种漏法。 */
const PRIVATE_WORD_ZH = "青杉渡口七号仓库";

export function appendChinesePrivateRule(configPath: string): void {
  appendFileSync(
    configPath,
    ["", "[[rules]]", 'id = "fake-private-zh"', 'description = "测试用假中文代号"', `regex = '''${PRIVATE_WORD_ZH}'''`, ""].join("\n"),
    "utf8",
  );
}

// ---------- 编码 ----------

export type Encoder = (text: string) => Buffer;

export const utf8: Encoder = (text) => Buffer.from(text, "utf8");
export const latin1: Encoder = (text) => Buffer.from(text, "latin1");

let gbkTable: ReadonlyMap<string, readonly number[]> | undefined;

/** Node 只能解 GBK 不能编，所以把双字节区全解一遍，反过来查表。 */
function gbkBytesByChar(): ReadonlyMap<string, readonly number[]> {
  if (gbkTable !== undefined) return gbkTable;
  const table = new Map<string, readonly number[]>();
  const decoder = new TextDecoder("gbk");
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      const char = decoder.decode(Uint8Array.of(lead, trail));
      if (Array.from(char).length === 1 && char !== "\ufffd" && !table.has(char)) table.set(char, [lead, trail]);
    }
  }
  gbkTable = table;
  return table;
}

export const gbk: Encoder = (text) =>
  Buffer.from(
    Array.from(text).flatMap((char) => {
      if (char.charCodeAt(0) < 0x80) return [char.charCodeAt(0)];
      const bytes = gbkBytesByChar().get(char);
      if (bytes === undefined) throw new Error(`夹具里的字编不成 GBK：${char}`);
      return bytes;
    }),
  );

// ---------- 仓库和对象 ----------

export interface ObjectRepo {
  readonly gitBin: string;
  readonly dir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function gitIn(repo: ObjectRepo, args: readonly string[], input?: Buffer): string {
  return execFileSync(repo.gitBin, args, {
    cwd: repo.dir,
    env: repo.env,
    ...(input !== undefined ? { input } : {}),
  }).toString("utf8").trim();
}

/** 后台自动维护会在测试收尾时还占着目录，关掉。 */
export function turnOffMaintenance(repo: ObjectRepo): void {
  gitIn(repo, ["config", "maintenance.auto", "false"]);
  gitIn(repo, ["config", "gc.auto", "0"]);
}

export interface Person {
  readonly name: string;
  readonly email: string;
}

export const CLEAN_PERSON: Person = { name: "Test", email: "test@example.invalid" };
export const CLEAN_TEXT = "调整构建脚本的参数顺序";

export interface CommitSpec {
  readonly message?: string;
  readonly author?: Person;
  readonly committer?: Person;
  /** 提交头里的编码标记；不给就不写这一行。 */
  readonly marker?: string;
  /** 提交头末尾另加的几行（比如签名）。 */
  readonly extraHeader?: string;
  readonly encode?: Encoder;
}

function identityLine(role: string, person: Person): string {
  return `${role} ${person.name} <${person.email}> ${OBJECT_TIME}`;
}

function objectText(header: readonly string[], spec: Pick<CommitSpec, "marker" | "extraHeader">, message: string): string {
  return [
    ...header,
    ...(spec.marker !== undefined ? [`encoding ${spec.marker}`] : []),
    ...(spec.extraHeader !== undefined ? [spec.extraHeader] : []),
    "",
    message,
    "",
  ].join("\n");
}

/** 在当前 HEAD 上造一个提交对象（不动分支），返回提交号。 */
export function writeCommit(repo: ObjectRepo, spec: CommitSpec): string {
  const text = objectText(
    [
      `tree ${gitIn(repo, ["rev-parse", "HEAD^{tree}"])}`,
      `parent ${gitIn(repo, ["rev-parse", "HEAD"])}`,
      identityLine("author", spec.author ?? CLEAN_PERSON),
      identityLine("committer", spec.committer ?? CLEAN_PERSON),
    ],
    spec,
    spec.message ?? CLEAN_TEXT,
  );
  return gitIn(repo, ["hash-object", "-t", "commit", "-w", "--stdin"], (spec.encode ?? utf8)(text));
}

export interface TagSpec extends Pick<CommitSpec, "message" | "marker" | "encode"> {
  readonly tagger?: Person;
}

/** 造一个指向当前 HEAD 的附注标签对象（不建引用），返回标签号。 */
export function writeTag(repo: ObjectRepo, spec: TagSpec): string {
  const text = objectText(
    [
      `object ${gitIn(repo, ["rev-parse", "HEAD"])}`,
      "type commit",
      "tag v1.0.0",
      identityLine("tagger", spec.tagger ?? CLEAN_PERSON),
    ],
    spec,
    spec.message ?? CLEAN_TEXT,
  );
  return gitIn(repo, ["hash-object", "-t", "tag", "-w", "--stdin"], (spec.encode ?? utf8)(text));
}

// ---------- 三类不该流出去的内容 ----------

/** 哪条检查管这类内容：原话是一条，密钥和私人词是另一条。 */
export type CheckPath = "quotes" | "leaks";

export interface LeakKind {
  readonly label: string;
  readonly text: string;
  readonly path: CheckPath;
}

export const QUOTE_KIND: LeakKind = { label: "原话", text: QUOTE.commitMsg, path: "quotes" };
export const PRIVATE_KIND: LeakKind = { label: "私人词", text: PRIVATE_WORD_ZH, path: "leaks" };
export const SECRET_KIND: LeakKind = { label: "密钥", text: buildFakeGitHubToken(), path: "leaks" };
export const ALL_KINDS: readonly LeakKind[] = [QUOTE_KIND, SECRET_KIND, PRIVATE_KIND];

/** 提示里带出来的内容片段（应为空）；解坏了的字节会变成 U+FFFD，也算带出来。 */
export function echoedParts(output: string, content: string): readonly string[] {
  const size = Math.min(QUOTE_ECHO_WINDOW, content.length);
  const parts: string[] = [];
  for (let i = 0; i + size <= content.length; i += 1) {
    if (output.includes(content.slice(i, i + size))) parts.push(content.slice(i, i + size));
  }
  if (output.includes("\ufffd")) parts.push("U+FFFD");
  return parts.slice(0, 3);
}

// ---------- 问两条检查 ----------

export interface CheckRepo extends ObjectRepo {
  readonly baseSha: string;
  /** 拦下就返回给人看的提示，放行返回 null。 */
  readonly check: (path: CheckPath, update: PrePushUpdate) => Promise<string | null>;
  readonly cleanup: () => void;
}

/** 推一个新提交到远端已有 HEAD 的 main。 */
export function commitUpdate(repo: CheckRepo, sha: string): PrePushUpdate {
  return { localRef: "refs/heads/main", localSha: sha, remoteRef: "refs/heads/main", remoteSha: repo.baseSha };
}

/** 推一个新的附注标签。 */
export function tagUpdate(sha: string): PrePushUpdate {
  return { localRef: "refs/tags/v1.0.0", localSha: sha, remoteRef: "refs/tags/v1.0.0", remoteSha: ZERO_SHA };
}

export async function createCheckRepo(): Promise<CheckRepo> {
  const tempDir = mkdtempSync(join(tmpdir(), "orca-encoded-text-"));
  const tools = await createIsolatedToolBin({
    dir: join(tempDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
    includeGitleaks: true,
  });
  const { realGitPath, gitleaksPath } = tools;
  if (realGitPath === null || gitleaksPath === null) throw new Error("测试环境缺少真 git 或 gitleaks");

  const home = plantOwnerQuoteHome({ tempDir, homeDir: join(tempDir, "home") });
  const env = { ...home.env, PATH: tools.binDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const privateConfigPath = join(tempDir, "private.toml");
  writeFileSync(privateConfigPath, buildFakePrivateConfigToml(), "utf8");
  appendChinesePrivateRule(privateConfigPath);

  const repo: ObjectRepo = { gitBin: realGitPath, dir: join(tempDir, "repo"), env };
  mkdirSync(repo.dir);
  gitIn(repo, ["init", "-q", "-b", "main"]);
  turnOffMaintenance(repo);
  gitIn(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]);

  const checkQuotes = async (update: PrePushUpdate): Promise<string | null> =>
    formatOwnerQuoteGuardFailure({
      summary: "git push",
      actionVerb: "推",
      outcome: await checkGitPushOwnerQuotes({
        updates: [update],
        remoteName: "origin",
        remoteUrl: "",
        gitBin: realGitPath,
        cwd: repo.dir,
        gitEnv: env,
        guardEnv: env,
      }),
    });

  const checkLeaks = async (update: PrePushUpdate): Promise<string | null> => {
    const extracted = await extractPrePushFiles({ updates: [update], gitBin: realGitPath, cwd: repo.dir, env });
    if (!extracted.ok) return extracted.message;
    const outcome = await scanVirtualFilesWithGitleaks({
      files: extracted.files,
      env,
      gitleaksBin: gitleaksPath,
      defaultConfigPath: GITLEAKS_TOML,
      privateConfigPath,
    });
    if (outcome.kind === "clean") return null;
    if (outcome.kind === "leaks") return outcome.findings.join("\n");
    throw new Error(`扫描没跑成：${outcome.kind}`);
  };

  return {
    ...repo,
    baseSha: gitIn(repo, ["rev-parse", "HEAD"]),
    check: (path, update) => (path === "quotes" ? checkQuotes(update) : checkLeaks(update)),
    cleanup: () => { rmSync(tempDir, { recursive: true, force: true }); },
  };
}

export interface CheckSummary {
  readonly blocked: boolean;
  /** 提示里有没有点到这个对象的短号。 */
  readonly namesObject: boolean;
  readonly echoed: readonly string[];
}

export const BLOCKED: CheckSummary = { blocked: true, namesObject: true, echoed: [] };

export function summarize(output: string | null, sha: string, content: string): CheckSummary {
  return {
    blocked: output !== null,
    namesObject: output?.includes(sha.slice(0, 7)) ?? false,
    echoed: echoedParts(output ?? "", content),
  };
}
