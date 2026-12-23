// 规则样本：全部放进一次暂存，用真 git 提取、真 gitleaks 扫一遍，再逐条核对命中了哪条规则、在哪一行。
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { formatPathToken } from "@orca-board/leak-scan";
import {
  buildFakeGitHubToken,
  buildFakeStripeKey,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { createHooksTestFixture, type HooksTestFixture } from "./hooks-test-fixture.ts";
import {
  extractGitStagedFiles,
  scanLinesWithGitleaks,
  scanVirtualFilesWithGitleaks,
} from "./virtual-scan.ts";

const TOKEN = buildFakeGitHubToken();
const STRIPE = buildFakeStripeKey();
const BEARER = ["mySuper", "SecretToken", "1234567890", "abcd"].join("");
const PRIVATE_HOST = "fake-host-alpha-88";
const TOKEN_LINE = `token=${TOKEN}\n`;
const NUGET_CONFIG =
  '<configuration><packageSourceCredentials><f><add key="ClearTextPassword" value="SuperSecretPass123!" /></f></packageSourceCredentials></configuration>\n';
const CURL_SCRIPT = [
  "curl https://example.com \\",
  "  -X POST \\",
  '  -H "Accept: application/json" \\',
  '  -H "User-Agent: test" \\',
  `  -H "Authorization: Bearer ${BEARER}"`,
  "",
].join("\n");
const PATH_RULES = `
[[rules]]
id = "priv-path-rule"
path = '''(?i)secret-notes\\.txt$'''

[[rules]]
id = "anchored-secret-path"
path = '''^config/prod/secret\\.txt$'''
`;

interface Sample {
  readonly name: string;
  readonly path: string;
  readonly content: string | Buffer;
  readonly rule: string;
  readonly at: string;
}

/** 密钥后面紧跟这些符号时，内置规则自己认不出，要靠标点规整拆开。 */
const PUNCTUATION_SAMPLES: readonly Sample[] = Array.from(",()[]{}:!?<>|*~/&=", (mark, idx) => ({
  name: `密钥后面紧跟 ${mark}`,
  path: `punct-${String(idx)}.md`,
  content: `看 ${STRIPE}${mark}tail\n`,
  rule: "stripe-access-token",
  at: "line 1",
}));

const SAMPLES: readonly Sample[] = [
  ...PUNCTUATION_SAMPLES,
  { name: "密钥后面是句号", path: "dot.md", content: `请看 ${STRIPE}.\n`, rule: "stripe-access-token", at: "line 1" },
  { name: "密钥前后紧挨中文", path: "cjk.md", content: `密钥${STRIPE}结束\n`, rule: "stripe-access-token", at: "line 1" },
  { name: "双星号夹住", path: "bold.md", content: `**${STRIPE}**\n`, rule: "stripe-access-token", at: "line 1" },
  { name: "网址路径段", path: "url.md", content: `https://example.com/${STRIPE}/path\n`, rule: "stripe-access-token", at: "line 1" },
  { name: "网址查询参数", path: "query.md", content: `https://example.com/?k=${STRIPE}&a=1\n`, rule: "stripe-access-token", at: "line 1" },
  { name: "密钥带放行注释", path: "allow.txt", content: `token=${TOKEN} # gitleaks:allow\n`, rule: "github-pat", at: "line 1" },
  { name: "私人词带放行注释", path: "allow-private.txt", content: `主机 ${PRIVATE_HOST} # gitleaks:allow\n`, rule: "fake-private-host", at: "line 1" },
  { name: "++ 开头的行自身带密钥", path: "plus-self.txt", content: `++ ${TOKEN_LINE}`, rule: "github-pat", at: "line 1" },
  { name: "++ 开头的行后面带密钥", path: "plus-next.txt", content: `++ prefix\n${TOKEN_LINE}`, rule: "github-pat", at: "line 2" },
  { name: "夹 NUL 的文件", path: "nul.txt", content: Buffer.from(`abc\0${TOKEN_LINE}`), rule: "github-pat", at: "line 1" },
  { name: "UTF-16LE 文件", path: "utf16.txt", content: Buffer.from(TOKEN_LINE, "utf16le"), rule: "github-pat", at: "line 1" },
  { name: "属性标成 binary 的文件", path: "secret.dat", content: TOKEN_LINE, rule: "github-pat", at: "line 1" },
  { name: "属性标成 -diff 的文件", path: "secret.nodiff", content: TOKEN_LINE, rule: "github-pat", at: "line 1" },
  { name: "同提交暂存的 .gitleaksignore 点名的文件", path: "ignored.txt", content: TOKEN_LINE, rule: "github-pat", at: "line 1" },
  { name: "跨 5 行的 curl 鉴权头", path: "req.sh", content: CURL_SCRIPT, rule: "curl-auth-header", at: "line 1" },
  { name: "内置路径规则 cert.p12", path: "cert.p12", content: "dummy\n", rule: "pkcs12-file", at: "path" },
  { name: "内置路径规则 nuget.config", path: "nuget.config", content: NUGET_CONFIG, rule: "nuget-config-password", at: "line 1" },
  { name: "文件名里带私人词", path: `${PRIVATE_HOST}.txt`, content: "干净内容\n", rule: "fake-private-host", at: "path" },
  { name: "私人词配置里的路径规则", path: "secret-notes.txt", content: "干净内容\n", rule: "priv-path-rule", at: "path" },
  { name: "^ 开头的路径规则", path: "config/prod/secret.txt", content: "干净内容\n", rule: "anchored-secret-path", at: "path" },
];

const CLEAN_FILES: Readonly<Record<string, string>> = {
  "clean.txt": "干净内容\n",
  // 上一个提交里带密钥，这次把那一行删掉：只该扫新内容。
  "secret-removed.txt": "已删掉密钥的干净内容\n",
  "other/config/prod/secret.txt": "不在 ^ 锚定的位置\n",
};

let fx: HooksTestFixture;
let findings: readonly string[];

beforeAll(async () => {
  fx = await createHooksTestFixture();
  await fx.commitFile("secret-removed.txt", TOKEN_LINE, "old secret");
  await appendFile(fx.privateConfigPath, PATH_RULES);
  await fx.stage({
    ".gitattributes": "*.dat binary\n*.nodiff -diff\n",
    ".gitleaksignore": "ignored.txt:github-pat:1\n",
    ...CLEAN_FILES,
    ...Object.fromEntries(SAMPLES.map((s) => [s.path, s.content])),
  });
  const extracted = await extractGitStagedFiles({ gitBin: fx.realGitPath, cwd: fx.repoDir, env: fx.baseEnv });
  if (!extracted.ok) throw new Error(extracted.message);
  const outcome = await scanVirtualFilesWithGitleaks({
    files: extracted.files,
    env: fx.baseEnv,
    gitleaksBin: "gitleaks",
    defaultConfigPath: join(fx.repoDir, ".gitleaks.toml"),
    privateConfigPath: fx.privateConfigPath,
  });
  if (outcome.kind !== "leaks") throw new Error(`应当扫出样本，实际是 ${JSON.stringify(outcome)}`);
  findings = outcome.findings;
});

afterAll(async () => {
  await fx.cleanup();
});

function findingsIn(path: string): readonly string[] {
  return findings.filter((f) => f.includes(formatPathToken(path)));
}

it.each(SAMPLES)("拦下：$name", ({ path, rule, at }) => {
  const hits = findingsIn(path).filter((f) => f.includes(`规则 ${rule}`) && f.includes(` ${at}（匹配内容已打码）`));
  expect(hits, findingsIn(path).join("\n")).not.toEqual([]);
});

it.each(Object.keys(CLEAN_FILES))("不误报：%s", (path) => {
  expect(findingsIn(path)).toEqual([]);
});

it("^ 开头的路径规则不误报更深的同名目录：单独扫一份", async () => {
  const relPath = "other/config/prod/secret.txt";
  const res = await scanVirtualFilesWithGitleaks({
    files: [{ relPath, locationPrefix: "s", lines: [{ location: "s line 1", text: "干净内容" }] }],
    env: fx.baseEnv,
    gitleaksBin: "gitleaks",
    privateConfigPath: fx.privateConfigPath,
  });
  expect(res).toEqual({ kind: "clean" });
});

it("命中清单不带密钥、私人词和文件名原文", () => {
  const text = findings.join("\n");
  for (const raw of [TOKEN, STRIPE, BEARER, PRIVATE_HOST, "SuperSecretPass123", "secret-notes.txt"]) {
    expect(text).not.toContain(raw);
  }
});

it("临时目录的路径里含 node_modules 时照样拦下", async () => {
  const nodeModulesTmp = join(fx.tempDir, "node_modules", "tmp");
  await mkdir(nodeModulesTmp, { recursive: true });
  vi.stubEnv("TMPDIR", nodeModulesTmp);
  try {
    const res = await scanVirtualFilesWithGitleaks({
      files: [{ relPath: "s.txt", locationPrefix: "s", lines: [{ location: "s line 1", text: `token=${TOKEN}` }] }],
      env: fx.baseEnv,
      gitleaksBin: "gitleaks",
      defaultConfigPath: join(fx.repoDir, ".gitleaks.toml"),
    });
    expect(res).toMatchObject({ kind: "leaks", findings: [expect.stringContaining("github-pat")] });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("scanLinesWithGitleaks 用上私人词配置，句末带标点也认得出", async () => {
  const res = await scanLinesWithGitleaks({
    lines: [{ location: "测试 第 1 行", text: `部署在 ${PRIVATE_HOST}.` }],
    env: fx.baseEnv,
    gitleaksBin: "gitleaks",
    privateConfigPath: fx.privateConfigPath,
  });
  expect(res).toMatchObject({ kind: "leaks", findings: [expect.stringContaining("fake-private-host")] });
});

it("git 能报版本、取改动时才失败，提取照样报错", async () => {
  const brokenGit = join(fx.tempDir, "broken-git");
  await writeExecutableScript(
    brokenGit,
    `#!/bin/sh\ncase " $* " in *" diff "*) echo "fatal: simulated" >&2; exit 128 ;; esac\nexec "${fx.realGitPath}" "$@"\n`,
  );
  const res = await extractGitStagedFiles({ gitBin: brokenGit, cwd: fx.repoDir, env: fx.baseEnv });
  expect(res.ok).toBe(false);
  expect(res).toHaveProperty("message", expect.stringContaining("fatal: simulated"));
});

it.each([
  { label: "到点还没扫完（只慢 密钥那遍）", when: "*default.toml*", act: "exec /bin/sleep 30", timeoutMs: 500, failed: "默认密钥规则扫描失败.*timed out" },
  { label: "到点还没扫完（只慢 私人词那遍）", when: "*fake-private.toml*", act: "exec /bin/sleep 30", timeoutMs: 3_000, failed: "本机私人词规则扫描失败.*timed out" },
  { label: "退出码非 0（只坏 密钥那遍）", when: "*default.toml*", act: 'echo "[]"; exit 3', timeoutMs: 10_000, failed: "默认密钥规则扫描失败.*exit code 3" },
  { label: "退出码非 0（只坏 私人词那遍）", when: "*fake-private.toml*", act: 'echo "[]"; exit 3', timeoutMs: 10_000, failed: "本机私人词规则扫描失败.*exit code 3" },
])("gitleaks $label：算出错，不算干净", async ({ when, act, timeoutMs, failed }) => {
  const brokenGitleaks = join(fx.tempDir, "broken-gitleaks");
  await writeExecutableScript(brokenGitleaks, `#!/bin/sh\ncase "$*" in ${when}) ${act} ;; esac\necho "[]"\n`);
  const res = await scanVirtualFilesWithGitleaks({
    files: [{ relPath: "s.txt", locationPrefix: "s", lines: [{ location: "s line 1", text: `token=${TOKEN}` }] }],
    env: fx.baseEnv,
    gitleaksBin: brokenGitleaks,
    defaultConfigPath: join(fx.tempDir, "default.toml"),
    privateConfigPath: fx.privateConfigPath,
    timeoutMs,
  });
  expect(res.kind).toBe("error");
  expect(res).toHaveProperty("message", expect.stringMatching(new RegExp(`^${failed}`, "u")));
});
