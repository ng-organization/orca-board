import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { buildFakeGitHubToken, buildFakeStripeKey } from "../../testing/fixtures/guard-runner.ts";
import {
  createHooksTestFixture,
  type HooksTestFixture,
} from "./hooks-test-fixture.ts";

let fx: HooksTestFixture | undefined;

function getFixture(): HooksTestFixture {
  if (fx === undefined) {
    throw new Error("HooksTestFixture 尚未初始化");
  }
  return fx;
}

beforeAll(async () => {
  fx = await createHooksTestFixture();
});

afterEach(async () => {
  await fx?.reset();
});

afterAll(async () => {
  await fx?.cleanup();
});

async function stageAndRunPreCommit(
  relPath: string,
  content: string | Buffer,
  env?: Record<string, string | undefined>,
): Promise<{ readonly code: number | null; readonly stderr: string }> {
  const fixture = getFixture();
  await writeFile(join(fixture.repoDir, relPath), content);
  await fixture.git(["add", relPath]);
  const res = await fixture.runPreCommit(env);
  return { code: res.code, stderr: res.stderr };
}

const fakeToken = buildFakeGitHubToken();
const fakeStripe = buildFakeStripeKey();

const PLUS_PREFIX_CASES: readonly {
  readonly name: string;
  readonly content: string;
  readonly label: string;
}[] = [
  { name: "++ 开头行后的密钥", content: `++ prefix\ntoken=${fakeToken}\n`, label: "++ 开头行后的密钥应被拦" },
  { name: "++ 开头行自身含密钥", content: `++ token=${fakeToken}\n`, label: "++ 开头行自身含密钥应被拦" },
];

it.each(PLUS_PREFIX_CASES)(
  "拦下 ++ 开头行场景（#51 第 1 条）：$name",
  async ({ content, label }) => {
    expect((await stageAndRunPreCommit("plus.txt", content)).code, label).not.toBe(0);
  },
);

const BINARY_CONTENT_CASES: readonly (readonly [string, Buffer])[] = [
  ["nul.txt", Buffer.from(`abc\0token=${fakeToken}\n`)],
  ["utf16.txt", Buffer.from(`token=${fakeToken}\n`, "utf16le")],
];

it.each(BINARY_CONTENT_CASES)(
  "拦下 NUL / UTF-16LE 文件中的密钥（#51 第 2 条）：%s",
  async (name, content) => {
    expect((await stageAndRunPreCommit(name, content)).code, `${name} 应被拦`).not.toBe(0);
  },
);

const GITATTRIBUTES_CASES: readonly (readonly [string, Buffer])[] = [
  ["secret.dat", Buffer.from(`token=${fakeToken}\n`)],
  ["secret.nodiff", Buffer.from(`token=${fakeToken}\n`)],
];

it.each(GITATTRIBUTES_CASES)(
  "拦下 .gitattributes binary / -diff 文件中的密钥（#51 第 2 条）：%s",
  async (name, content) => {
    const fixture = getFixture();
    await writeFile(join(fixture.repoDir, ".gitattributes"), "*.dat binary\n*.nodiff -diff\n", "utf8");
    await fixture.git(["add", ".gitattributes"]);
    expect((await stageAndRunPreCommit(name, content)).code, `${name} 应被拦`).not.toBe(0);
  },
);

const BUILTIN_PATH_RULE_CASES: readonly (readonly [string, string, string])[] = [
  ["cert.p12", "dummy\n", "cert.p12 应命中 pkcs12-file"],
  [
    "nuget.config",
    '<configuration><packageSourceCredentials><f><add key="ClearTextPassword" value="SuperSecretPass123!" /></f></packageSourceCredentials></configuration>\n',
    "nuget.config 应命中 nuget-config-password",
  ],
];

it.each(BUILTIN_PATH_RULE_CASES)(
  "拦下按路径匹配的内置规则（#51 第 3 条）：%s",
  async (relPath, content, label) => {
    expect((await stageAndRunPreCommit(relPath, content)).code, label).not.toBe(0);
  },
);

it("拦下文件名含私人词（#51 第 3 条）", async () => {
  expect(
    (await stageAndRunPreCommit("fake-host-alpha-88.txt", "干净内容\n")).code,
    "文件名含私人词应被拦",
  ).not.toBe(0);
});

it("拦下私人词路径规则命中（#51 第 3 条）", async () => {
  const fixture = getFixture();
  const pathPrivConfig = join(fixture.tempDir, "path-priv.toml");
  await writeFile(
    pathPrivConfig,
    `[[rules]]\nid = "priv-path-rule"\npath = '''(?i)secret-notes\\.txt$'''\n`,
    "utf8",
  );
  expect(
    (
      await stageAndRunPreCommit("secret-notes.txt", "干净内容\n", {
        ...fixture.baseEnv,
        ORCA_BOARD_PRIVATE_GITLEAKS: pathPrivConfig,
      })
    ).code,
    "私人词路径规则应生效",
  ).not.toBe(0);
});

const EXTENDED_PUNCT_CASES: readonly {
  readonly name: string;
  readonly line: string;
}[] = [
  { name: "竖线包裹", line: `|${fakeStripe}|` },
  { name: "双星号包裹", line: `**${fakeStripe}**` },
  { name: "波浪号包裹", line: `~${fakeStripe}~` },
  { name: "URL 路径段", line: `https://example.com/${fakeStripe}/path` },
  { name: "URL 查询参数", line: `https://example.com/?k=${fakeStripe}&a=1` },
  { name: "等号夹裹", line: `k=${fakeStripe}=end` },
];

it.each(EXTENDED_PUNCT_CASES)(
  "拦下扩展标点场景（#51 第 6 条）：$name",
  async ({ line }) => {
    expect(
      (await stageAndRunPreCommit("p6.md", `${line}\n`)).code,
      `标点场景应被拦：${line}`,
    ).not.toBe(0);
  },
);

it("拦下含旧固定分隔串的提交说明（#51 第 6 条）", async () => {
  const fixture = getFixture();
  const baseSha = await fixture.git(["rev-parse", "HEAD"]);
  const forgedSha = await fixture.commitFile(
    "forged.txt",
    "干净内容\n",
    `标题\n\x1eORCA_MSG_END\n泄漏 ${fakeToken}\n`,
  );
  expect(
    (await fixture.runPrePush({ newSha: forgedSha, oldSha: baseSha })).code,
    "含旧固定分隔串的提交说明仍应被拦",
  ).not.toBe(0);
});

const BIN_TRUE_ENV_CASES: readonly (readonly [string, string])[] = [
  ["ORCA_BOARD_NODE_BIN", "ORCA_BOARD_NODE_BIN=/bin/true 不应绕过 pre-commit"],
  ["ORCA_BOARD_GITLEAKS_BIN", "ORCA_BOARD_GITLEAKS_BIN=/bin/true 不应空跑放行"],
  ["ORCA_BOARD_REAL_GIT", "ORCA_BOARD_REAL_GIT=/bin/true 不应空跑放行"],
];

it.each(BIN_TRUE_ENV_CASES)(
  "拦下 /bin/true 替换关键工具（#51 第 7 条）：%s",
  async (envKey, label) => {
    const fixture = getFixture();
    await writeFile(join(fixture.repoDir, "t7.txt"), `token=${fakeToken}\n`, "utf8");
    await fixture.git(["add", "t7.txt"]);
    expect(
      (await fixture.runPreCommit({ ...fixture.baseEnv, [envKey]: "/bin/true" })).code,
      label,
    ).not.toBe(0);
  },
);

it("拦下不含任何规则的空私人词配置（#51 第 7 条）", async () => {
  const fixture = getFixture();
  const emptyPriv = join(fixture.tempDir, "empty-priv.toml");
  await writeFile(emptyPriv, "# 只有注释，没有规则\n", "utf8");
  await writeFile(join(fixture.repoDir, "t7.txt"), "干净内容\n", "utf8");
  await fixture.git(["add", "t7.txt"]);
  expect(
    (await fixture.runPreCommit({ ...fixture.baseEnv, ORCA_BOARD_PRIVATE_GITLEAKS: emptyPriv })).code,
    "不含任何规则的空私人词配置应被拦下",
  ).not.toBe(0);
});

it("拦下跨行 curl-auth-header 规则且不泄露原文（#51 复查）", async () => {
  const fakeBearer = ["mySuper", "SecretToken", "1234567890", "abcd"].join("");
  const curlScript = [
    "curl https://example.com \\",
    "  -X POST \\",
    '  -H "Accept: application/json" \\',
    '  -H "User-Agent: test" \\',
    `  -H "Authorization: Bearer ${fakeBearer}"`,
    "",
  ].join("\n");
  const curlRes = await stageAndRunPreCommit("req.sh", curlScript);
  expect(curlRes.code, "5 行 curl-auth-header 应被拦").not.toBe(0);
  expect(curlRes.stderr).toContain("curl-auth-header");
  expect(curlRes.stderr).not.toContain(fakeBearer);
});

it("拦下 ^ 锚定路径规则（#51 复查）", async () => {
  const fixture = getFixture();
  const anchoredPriv = join(fixture.tempDir, "anchored-priv.toml");
  await writeFile(
    anchoredPriv,
    `[[rules]]\nid = "anchored-secret-path"\npath = '''^config/secret\\.txt$'''\n`,
    "utf8",
  );
  await mkdir(join(fixture.repoDir, "config"), { recursive: true });
  const anchoredRes = await stageAndRunPreCommit("config/secret.txt", "干净内容\n", {
    ...fixture.baseEnv,
    ORCA_BOARD_PRIVATE_GITLEAKS: anchoredPriv,
  });
  expect(anchoredRes.code, "^ 锚定路径规则应命中 config/secret.txt").not.toBe(0);
  expect(anchoredRes.stderr).toContain("anchored-secret-path");
});

it("拦下 TMPDIR 含 node_modules 时的假密钥（#51 复查）", async () => {
  const fixture = getFixture();
  const nmTmpDir = join(fixture.tempDir, "node_modules", "tmp");
  await mkdir(nmTmpDir, { recursive: true });
  await writeFile(join(fixture.repoDir, "s.txt"), `token=${fakeToken}\n`, "utf8");
  await fixture.git(["add", "s.txt"]);
  const resNmTmp = await fixture.runPreCommit({ ...fixture.baseEnv, TMPDIR: nmTmpDir });
  expect(resNmTmp.code, "TMPDIR 含 node_modules 时仍应拦下假密钥").not.toBe(0);
  expect(resNmTmp.stderr).toContain("github-pat");
});

it("拦下同提交里暂存 .gitleaksignore 试图放行含密钥文件（#51 复查）", async () => {
  const fixture = getFixture();
  await writeFile(join(fixture.repoDir, "s.txt"), `token=${fakeToken}\n`, "utf8");
  await writeFile(join(fixture.repoDir, ".gitleaksignore"), "s.txt:github-pat:1\n", "utf8");
  await fixture.git(["add", "s.txt", ".gitleaksignore"]);
  const resStagedIgnore = await fixture.runPreCommit();
  expect(resStagedIgnore.code, "同提交里暂存 .gitleaksignore 不得放行 s.txt").not.toBe(0);
  expect(resStagedIgnore.stderr).toContain("github-pat");
});
