// 守护（现在就绿）：#1351 给 `orca journal note` 加了「不带请求编号就由命令自己生成」，靠字段上的记号 `x-orca-cli-generate` 认。
// 这里守的是没有这个记号的命令：入参、少了必填时的报错、帮助里的必填和可选、失败时的 stderr，都跟加之前一个字不差。
// 预期值是从加之前的代码（91c012ce）跑出来写死的。「自动生成」本身由写代码的人测，这里不测。纯内存，不起子进程和后台。
import { baseContract, defineProcedure, type AnyContractRouter } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import { parseGeneratedCommandArgs } from "./arg-input.ts";
import { formatCommandHelp, generateCliCommands, type GeneratedCommandSpec } from "./generator.ts";

const REQUEST_ID = "7b1f3c52-6d0e-4a7b-9c35-0f2f8f0a1b2c";

/** 自己造的命令：请求编号必填、是 UUID、字段名跟流水账那个一样，但没有记号；另一个 UUID 是选填。 */
const PROBE_ROUTER = {
  probe: {
    save: defineProcedure({
      method: "POST", path: "/probe", summary: "Probe", description: "Probe", tags: ["probe"],
      access: { auth: "bearer", allowedIdentities: ["owner"] }, cli: { exposeToAiCli: true },
    })
      .input(z.strictObject({ requestId: z.uuid(), note: z.string(), traceId: z.uuid().optional() }))
      .output(z.strictObject({ ok: z.boolean() })),
  },
};

function commandOf(keyPath: string, router: AnyContractRouter = baseContract): GeneratedCommandSpec {
  const command = generateCliCommands(router).find((item) => item.keyPath === keyPath);
  if (command === undefined) throw new Error(`没有命令 ${keyPath}`);
  return command;
}

/** 解析成功给入参，失败给退出码和「哪个字段、为什么」。 */
function parse(command: GeneratedCommandSpec, ...args: readonly string[]): unknown {
  const parsed = parseGeneratedCommandArgs(command, args);
  if (!parsed.ok) return { exitCode: parsed.failure.exitCode, params: parsed.failure.envelope.error.params };
  return parsed.help ? "help" : { input: parsed.input };
}

/** 帮助里列参数的那几行，不含固定的 --input-json 和 --help。 */
function optionLines(command: GeneratedCommandSpec): string[] {
  return formatCommandHelp(command, "v1-test").split("\n").filter((line) => /^ {2}--(?!input-json)/u.test(line));
}

const missing = (field: string, detail: string): unknown => ({ exitCode: 2, params: { field, detail } });

it("有必填、有选填的命令（watchdog feedback）：入参、缺必填的报错、帮助都不变", () => {
  const command = commandOf("watchdog.feedback");
  const required = ["--terminal-id", "m1:t1", "--verdict", "true_stuck"];
  expect(parse(command, ...required)).toEqual({ input: { terminalId: "m1:t1", verdict: "true_stuck" } });
  expect(parse(command, ...required, "--reason-kind", "quota_prompt", "--note", "x"))
    .toEqual({ input: { terminalId: "m1:t1", verdict: "true_stuck", reasonKind: "quota_prompt", note: "x" } });
  expect(parse(command, "--verdict", "true_stuck")).toEqual(missing("terminalId", "Invalid input: expected string, received undefined"));
  expect(parse(command, "--terminal-id", "m1:t1")).toEqual(missing("verdict", 'Invalid option: expected one of "true_stuck"|"false_positive"'));
  expect(optionLines(command)).toEqual([
    "  --note <string> (可选)",
    "  --reason-kind <string> (可选)",
    "  --terminal-id <string> (必填)",
    "  --verdict <string> (必填) [true_stuck|false_positive]",
  ]);
});

it("只有选填的命令（watchdog stats）：不带就不出现在入参里，帮助不变", () => {
  const command = commandOf("watchdog.stats");
  expect(parse(command)).toEqual({ input: {} });
  expect(parse(command, "--window-days", "14")).toEqual({ input: { windowDays: 14 } });
  expect(optionLines(command)).toEqual(["  --window-days <integer> (可选)"]);
});

it("有数组的命令（work-groups wait-all、work-groups set-queue）：入参、默认值、缺必填数组的报错、帮助都不变", () => {
  const waitAll = commandOf("workGroups.waitAll");
  expect(parse(waitAll)).toEqual({ input: { timeoutSeconds: 30, includeMainAhead: true } });
  expect(parse(waitAll, "--group-ids", "wg-1-abc123", "--group-ids", "wg-2-def456", "--timeout-seconds", "5"))
    .toEqual({ input: { groupIds: ["wg-1-abc123", "wg-2-def456"], timeoutSeconds: 5, includeMainAhead: true } });
  expect(optionLines(waitAll)).toEqual([
    "  --group-ids <array> (可选)",
    "  --include-main-ahead <boolean> (必填)",
    "  --timeout-seconds <number> (必填)",
  ]);
  expect(parse(commandOf("workGroups.setQueue"), "--group-id", "wg-1-abc123"))
    .toEqual(missing("issues", "Invalid input: expected array, received undefined"));
});

it("必填、内容是 UUID、但没有记号的字段：不带就照旧报错，不替它生成；选填的 UUID 也不替它填", () => {
  const command = commandOf("probe.save", PROBE_ROUTER);
  expect(parse(command, "--note", "x")).toEqual(missing("requestId", "Invalid input: expected string, received undefined"));
  expect(parse(command, "--input-json", '{"note":"x"}')).toEqual(missing("requestId", "Invalid input: expected string, received undefined"));
  expect(parse(command, "--note", "x", "--request-id", REQUEST_ID)).toEqual({ input: { note: "x", requestId: REQUEST_ID } });
  expect(optionLines(command)).toEqual([
    "  --note <string> (必填)", "  --request-id <string> (必填)", "  --trace-id <string> (可选)",
  ]);
});

/** 在内存里跑一次命令，后台一律回 503。返回退出码、stderr 原文、发出去几次请求。 */
async function runFailing(router: AnyContractRouter, args: readonly string[]) {
  const stderr: string[] = [];
  let requests = 0;
  const exitCode = await runOrcaCli(args, createDefaultCliDeps({
    router, aliases: {}, homeDir: "/nonexistent/home", realHomeDir: "/nonexistent/home",
    env: { ORCA_HOME: "/nonexistent/orca-home", ORCA_PORT: "47821", ORCA_LANG: "zh-CN", ORCA_TOKEN: "t".repeat(40) },
    readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
    writeStdout: (text) => { throw new Error(`失败时不该往 stdout 写：${text}`); },
    writeStderr: (text) => { stderr.push(text); },
    fetchImpl: () => {
      requests += 1;
      return Promise.resolve(new Response("{}", { status: 503, headers: { "content-type": "application/json" } }));
    },
  }));
  return { exitCode, stderr: stderr.join(""), requests };
}

const UNAVAILABLE = `{
  "error": {
    "code": "BACKEND_UNAVAILABLE",
    "messageKey": "errors.message.backend_unavailable",
    "message": "后台服务当前不可达。",
    "params": {
      "status": 503
    },
    "retryable": true,
    "aiHint": "retry_with_backoff",
    "aiHintKey": "errors.hint.retry_with_backoff",
    "aiHintText": "请稍后退避重试，或确认后台已通过 orca serve 启动。"
  }
}
`;

it("失败时，没有自动生成过编号的命令 stderr 只有原来那段报错，不多一行：没有编号的、自己带了编号的都一样", async () => {
  const failed = { exitCode: 5, stderr: UNAVAILABLE, requests: 1 };
  expect(await runFailing(baseContract, ["watchdog", "stats"])).toEqual(failed);
  expect(await runFailing(PROBE_ROUTER, ["probe", "save", "--note", "x", "--request-id", REQUEST_ID])).toEqual(failed);
});

it("没有记号的必填 UUID 不带就失败：不发请求，stderr 是一整段报错，不多一行", async () => {
  const { exitCode, stderr, requests } = await runFailing(PROBE_ROUTER, ["probe", "save", "--note", "x"]);
  expect({ exitCode, requests }).toEqual({ exitCode: 2, requests: 0 });
  expect(stderr).toBe(`{
  "error": {
    "code": "INVALID_INPUT",
    "messageKey": "errors.message.invalid_input",
    "message": "请求参数或配置无效。",
    "params": {
      "field": "requestId",
      "detail": "Invalid input: expected string, received undefined"
    },
    "retryable": false,
    "aiHint": "fix_input",
    "aiHintKey": "errors.hint.fix_input",
    "aiHintText": "请先对照帮助或报错提示修正参数与配置后再重试。",
    "detailKey": "cli.error.invalid_option",
    "detail": "参数 requestId 无效（Invalid input: expected string, received undefined）。"
  }
}
`);
});
