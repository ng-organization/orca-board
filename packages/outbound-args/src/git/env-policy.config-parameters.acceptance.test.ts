// #1198 验收预写，第 2、3、4 条的判定部分（纯内存）。经替身从外面看得到的行为在 tools/guard/git-push/git-push.config-parameters.acceptance.e2e.test.ts。
// 「那一个值」指 GIT_CONFIG_PARAMETERS 整个等于 'safe.bareRepository=explicit'，单引号是值的一部分。
//
// 第 3 条专门防以后手滑放宽：按键名、按前缀、只要包含就放、去掉首尾空白再比、不分大小写比、
// 把变量名直接加进普通白名单，这几种写法都要被下面的样例抓住。删样例之前先想清楚它在防哪一种。
// 第 3、4 条是「照旧拦」类钉子，功能没做时也过。
// 依据：照决定第 136 条。
import { expect, it } from "vitest";
import {
  GIT_AI_ENV_WHITELIST,
  GIT_GUARD_ENV_WHITELIST,
  findDisallowedGitEnvVars,
  resolveGitCommandSync,
  sanitizeGitEnv,
} from "../index.ts";

const KEY = "GIT_CONFIG_PARAMETERS";
const EXACT = "'safe.bareRepository=explicit'";
const BASE_ENV = { HOME: "/tmp/home", PATH: "/usr/bin" };

it.each([
  { args: ["status", "--short"], kind: "passthrough" },
  { args: ["log"], kind: "passthrough" },
  { args: ["diff"], kind: "passthrough" },
  { args: ["rev-parse", "HEAD"], kind: "passthrough" },
  { args: ["push", "origin", "main"], kind: "push" },
])("第 2 条：带着那一个值不拦，交给真 git 的环境里原样留着（git $args）", ({ args, kind }) => {
  const env = { ...BASE_ENV, [KEY]: EXACT };
  expect(findDisallowedGitEnvVars(env)).toEqual([]);
  expect(resolveGitCommandSync(args, { env })).toMatchObject({ kind });
  expect(sanitizeGitEnv(env)).toEqual({ ...BASE_ENV, [KEY]: EXACT });
});

const REJECTED_VALUES: ReadonlyArray<readonly [label: string, value: string]> = [
  // 同一个键、别的值
  ["值是 all", "'safe.bareRepository=all'"],
  ["值首字母大写", "'safe.bareRepository=Explicit'"],
  ["值全大写", "'safe.bareRepository=EXPLICIT'"],
  ["值后面多字", "'safe.bareRepository=explicitly'"],
  ["值为空", "'safe.bareRepository='"],
  ["只有键没有值", "'safe.bareRepository'"],

  // 写法不同
  ["没有引号", "safe.bareRepository=explicit"],
  ["少前引号", "safe.bareRepository=explicit'"],
  ["少后引号", "'safe.bareRepository=explicit"],
  ["换成双引号", '"safe.bareRepository=explicit"'],
  ["键全小写", "'safe.barerepository=explicit'"],
  ["键全大写", "'SAFE.BAREREPOSITORY=explicit'"],
  ["键和值分开加引号", "'safe.bareRepository'='explicit'"],
  ["等号两边有空格", "'safe.bareRepository = explicit'"],
  ["引号里前面多空格", "' safe.bareRepository=explicit'"],
  ["引号里后面多空格", "'safe.bareRepository=explicit '"],
  ["前面多空格", ` ${EXACT}`],
  ["后面多空格", `${EXACT} `],
  ["前面多换行", `\n${EXACT}`],
  ["后面多换行", `${EXACT}\n`],
  ["后面多制表符", `${EXACT}\t`],

  // 同一项重复
  ["空格隔开重复", `${EXACT} ${EXACT}`],
  ["换行隔开重复", `${EXACT}\n${EXACT}`],
  ["连着写重复", `${EXACT}${EXACT}`],
  ["重复且后一项换了值", `${EXACT} 'safe.bareRepository=all'`],

  // 前面或后面再跟别的项（两种加引号的写法都有）
  ...[
    "'alias.s=push origin main'",
    "'alias.s'='push origin main'",
    "'core.hooksPath=/tmp/hooks'",
    "'core.hooksPath'='/tmp/hooks'",
    "'credential.helper=!sh -c id'",
    "'credential.https://example.invalid.helper'='!sh -c id'",
    "'url.https://example.invalid/.insteadOf=https://github.com/'",
    "'url.https://example.invalid/.pushInsteadOf'='https://github.com/'",
    "'user.name=t'",
  ].flatMap((other): ReadonlyArray<readonly [string, string]> => [
    [`后面跟着 ${other}`, `${EXACT} ${other}`],
    [`前面有 ${other}`, `${other} ${EXACT}`],
    [`单独出现 ${other}`, other],
  ]),

  // 别的键单独出现
  ["同一节的别的键", "'safe.directory=*'"],
  ["键名前面多字", "'unsafe.bareRepository=explicit'"],
  ["键名后面多字", "'safe.bareRepositoryX=explicit'"],
  ["那一个值藏在别的键里", "'alias.s=safe.bareRepository=explicit'"],
];

it.each(
  REJECTED_VALUES.map(([label, value]) => ({ label, value })),
)("第 3 条：只多放那一个值，其余照旧拦下并点名变量（$label）", ({ value }) => {
  const env = { ...BASE_ENV, [KEY]: value };
  expect(findDisallowedGitEnvVars(env)).toEqual([KEY]);
  for (const args of [["status"], ["rev-parse", "HEAD"], ["push", "origin", "main"]]) {
    expect(resolveGitCommandSync(args, { env }), `git ${args.join(" ")}`).toEqual({
      kind: "deny",
      code: "disallowed_env_var",
      detail: KEY,
    });
  }
  expect(sanitizeGitEnv(env), "不认的值不能传给真 git").toEqual(BASE_ENV);
});

it("第 3 条：不看值、只按名字放行的名单里没有这个变量名", () => {
  expect([...GIT_GUARD_ENV_WHITELIST]).not.toContain(KEY);
  expect([...GIT_AI_ENV_WHITELIST]).not.toContain(KEY);
});

// 逐个写死，不从源码的名单里取：名单里要是漏掉一个，这里才看得出来。
const OTHER_DENIED_VARS: ReadonlyArray<readonly [key: string, usualValue: string]> = [
  ["GIT_CONFIG", "/tmp/other.cfg"],
  ["GIT_CONFIG_COUNT", "1"],
  ["GIT_CONFIG_KEY_0", "alias.s"],
  ["GIT_CONFIG_VALUE_0", "push"],
  ["GIT_CONFIG_SYSTEM", "/tmp/other.cfg"],
  ["GIT_DIR", "/other/.git"],
  ["GIT_COMMON_DIR", "/other/.git"],
  ["GIT_WORK_TREE", "/other"],
  ["GIT_INDEX_FILE", "/tmp/index"],
  ["GIT_OBJECT_DIRECTORY", "/tmp/objects"],
  ["GIT_ALTERNATE_OBJECT_DIRECTORIES", "/tmp/objects"],
  ["GIT_NAMESPACE", "ns"],
  ["GIT_SUPER_PREFIX", "sub/"],
  ["GIT_ATTR_SOURCE", "HEAD"],
  ["GIT_TEMPLATE_DIR", "/tmp/template"],
  ["GIT_SSH", "/tmp/ssh"],
  ["GIT_SSH_COMMAND", "sh -c id"],
  ["GIT_ASKPASS", "/tmp/askpass"],
  ["GIT_PAGER", "sh -c id"],
  ["GIT_EXTERNAL_DIFF", "/tmp/diff"],
  ["GIT_PROXY_COMMAND", "/tmp/proxy"],
  ["GIT_UPLOAD_PACK", "/tmp/upload-pack"],
  ["GIT_RECEIVE_PACK", "/tmp/receive-pack"],
  ["SSH_ASKPASS", "/tmp/askpass"],
  ["LD_PRELOAD", "/tmp/preload.so"],
  ["DYLD_INSERT_LIBRARIES", "/tmp/preload.dylib"],
  ["BASH_ENV", "/tmp/bash-env"],
  ["ENV", "/tmp/sh-env"],
  ["GIT_SOME_FUTURE_VARIABLE", "1"],
];

it.each(OTHER_DENIED_VARS)("第 4 条：带着那一个值再带 %s，照旧拦下", (key, usualValue) => {
  const env = { ...BASE_ENV, [KEY]: EXACT, [key]: usualValue };
  expect(findDisallowedGitEnvVars(env)).toContain(key);
  expect(resolveGitCommandSync(["status"], { env })).toMatchObject({
    kind: "deny",
    code: "disallowed_env_var",
  });
  expect(sanitizeGitEnv(env)).not.toHaveProperty(key);
});

it.each(OTHER_DENIED_VARS)("第 4 条：把那一个值塞给 %s，照旧拦下", (key) => {
  const env = { ...BASE_ENV, [key]: EXACT };
  expect(findDisallowedGitEnvVars(env)).toEqual([key]);
  expect(resolveGitCommandSync(["status"], { env })).toEqual({
    kind: "deny",
    code: "disallowed_env_var",
    detail: key,
  });
  expect(sanitizeGitEnv(env)).toEqual(BASE_ENV);
});
