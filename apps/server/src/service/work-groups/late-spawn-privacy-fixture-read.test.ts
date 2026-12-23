// 核对预写测试读共享夹具内容那两次 `cat-file blob`，以及比夹具时比不下去的两种情形：
// 返回里不带命令的原始输出、异常原文、夹具源码里的字（ADR 0032 §3.7），归哪一类不变。邮箱、用户名、路径全是编的。
import { describe, expect, it } from "vitest";
import { failureCode } from "../../adapters/failure-code.ts";
import { fakeHcExecResult, type FakeHcExecOutput } from "../../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../../adapters/herdr-rpc-protocol.ts";
import { checkFixtureCompat } from "../pretests-fixture-compat.ts";
import { checkPretestsUnchanged } from "../work-group-pretests-git.ts";

const RAW = "raw-text raw-owner@example.com /home/raw-owner/private /Users/raw-owner/Library raw-token";
const PRIVATE = /raw[-_]|path-owner|\/home\/|\/Users\//u;

const [PRE, HEAD, PARENT, OLD, NEW] = ["a", "b", "c", "d", "e"].map((digit) => digit.repeat(40)) as [string, string, string, string, string];
const FILE = "apps/x/rows-fixture.ts";
const SOURCE = "export const a = 1;\n";

type Reply = FakeHcExecOutput | Error;

function answer(command: string): FakeHcExecOutput {
  if (command.includes("rev-parse")) return { stdout: `${command.includes(`${PRE}^`) ? PRE : HEAD}\n` };
  if (command.includes("cat-file commit")) return { stdout: `tree ${OLD}\nparent ${PARENT}\n\nsubject\n` };
  if (command.includes("cat-file blob")) return { stdout: SOURCE };
  if (command.includes("diff-tree")) return { stdout: `:000000 100644 ${"0".repeat(40)} ${OLD} A\0${FILE}\0` };
  return { stdout: `100644 blob ${NEW}\t${FILE}\0` };
}

async function check(blob: string, reply: Reply): Promise<{ readonly reason: string; readonly message: string }> {
  const result = await checkPretestsUnchanged({
    client: {
      execOnMachine: ({ argv }) => {
        const command = argv.join(" ");
        if (!command.includes(`cat-file blob ${blob}`)) return Promise.resolve(fakeHcExecResult(answer(command)));
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(fakeHcExecResult(reply));
      },
    },
  }, { machine: "box2", repoPath: "/home/path-owner/repos/app", pretestsCommit: PRE, headCommit: HEAD });
  return { reason: "", message: "", ...result };
}

const plain = new Error(`connect failed: ${RAW}`);
const offline = new HerdrRpcError(-32000, `machine is offline: ${RAW}`, { kind: "machine_offline" });
const codeOf = (err: Error): RegExp => new RegExp(`\\b${failureCode(err)}\\b`, "u");

const MODES: readonly { readonly how: string; readonly reply: Reply; readonly reason: string; readonly says: RegExp }[] = [
  { how: "退非 0，原文在 stderr", reply: { code: 73, stderr: `${RAW}\n` }, reason: "git_command_failed", says: /\b73\b/u },
  { how: "退非 0，原文只在 stdout", reply: { code: 73, stdout: `${RAW}\n` }, reason: "git_command_failed", says: /\b73\b/u },
  { how: "超时", reply: { code: null, timedOut: true, stderr: `${RAW}\n` }, reason: "git_timeout", says: /timed out/u },
  { how: "抛异常", reply: plain, reason: "git_exec_error", says: codeOf(plain) },
  { how: "抛异常，带原因码", reply: offline, reason: "git_exec_error", says: codeOf(offline) },
  { how: "退 0，吐的是解析不了的乱文字", reply: { stdout: `${RAW}\n` }, reason: "pretests_modified", says: /content cannot be parsed\)/u },
];

it("对照：两次读内容都正常时核对得过", async () => {
  expect(await check("none", {})).toMatchObject({ ok: true });
});

describe.each([{ side: "预写时的内容", blob: OLD }, { side: "现在的内容", blob: NEW }])("读$side没成", ({ blob }) => {
  it.each(MODES)("$how", async ({ reply, reason, says }) => {
    const result = await check(blob, reply);
    expect(result.reason).toBe(reason);
    expect(result.message, "说明里带出了原文或仓库的实际路径").not.toMatch(PRIVATE);
    expect(result.message).toMatch(says);
  });
});

describe("夹具比不了时只说哪一边、哪一步", () => {
  /** 解析器的报错会引用源码里的名字。 */
  const BROKEN = "const raw_owner = 1;\nconst raw_owner = 2;\n";

  it.each([
    { side: "pre-written", before: BROKEN, after: SOURCE },
    { side: "current", before: SOURCE, after: BROKEN },
  ])("$side 解析不了", ({ side, before, after }) => {
    expect(checkFixtureCompat({ path: FILE, before, after })).toEqual({ ok: false, reason: `${side} content cannot be parsed` });
  });

  it("嵌套深到比不下去", () => {
    const deep = `export const a = ${"[".repeat(20_000)}${"]".repeat(20_000)};\n`;
    const result = checkFixtureCompat({ path: FILE, before: deep, after: `${deep}export const b = 1;\n` });
    expect(result.ok ? "" : result.reason).toMatch(/^(?:content cannot be compared|(?:pre-written|current) content cannot be parsed)$/u);
  });
});
