// 瘦命令行上报参数的拼法：直接在内存里跑脚本那一段，不起子进程。整条命令的说法和退出码由起进程的测试管。
import { runInNewContext } from "node:vm";
import { parseJson } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CLI_ANSWER_SECTION } from "./work-group-thin-cli-answer.ts";

function decisionFields(flags: Readonly<Record<string, readonly string[]>>): unknown {
  const context = {
    flags: new Map(Object.entries(flags)),
    fail: (message: string) => { throw new Error(message); },
    nonBlankSingle: (map: ReadonlyMap<string, readonly string[]>, flag: string) => map.get(flag)?.[0],
  };
  const json: unknown = runInNewContext(`${CLI_ANSWER_SECTION}\nJSON.stringify(decisionFields(flags, ["A", "B", "C"]))`, context);
  return parseJson(String(json), z.unknown());
}

describe("orca report decide 多出来的参数", () => {
  it("没写就不带", () => {
    expect(decisionFields({})).toEqual({});
  });

  it("写了的选项照写，没写的是 null，none 是三样都没有", () => {
    expect(decisionFields({ "option-effect": ["1:money,out", "3:none"] })).toEqual({
      optionEffects: [
        { costsMoney: true, sendsOut: true, irreversible: false },
        null,
        { costsMoney: false, sendsOut: false, irreversible: false },
      ],
    });
  });

  it.each([
    ["序号超出", ["4:money"], "only 3"],
    ["同一个写两遍", ["1:money", "1:out"], "twice for option 1"],
    ["不认识的词", ["1:free"], "Unknown effect"],
    ["none 混着别的", ["1:none,money"], "none together"],
    ["没有序号", ["money"], "Invalid --option-effect"],
  ])("%s：当场拒绝", (label, raw, reason) => {
    expect(() => decisionFields({ "option-effect": raw }), label).toThrow(reason);
  });

  it("要人动手得写步骤，步骤和设备只跟它一起", () => {
    expect(decisionFields({ needs: ["act"], step: ["Open it", "Tap it"], device: ["phone"] })).toEqual({ needs: "act", steps: ["Open it", "Tap it"], device: "phone" });
    expect(() => decisionFields({ needs: ["act"] })).toThrow("at least one --step");
    expect(() => decisionFields({ step: ["Open it"] })).toThrow("only allowed with --needs act");
  });
});

interface ThinAnswerRun {
  readonly requests: readonly { readonly method: string; readonly path: string; readonly body: unknown }[];
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

async function runThinAnswer(args: readonly string[], responseBody: unknown): Promise<ThinAnswerRun> {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const proc = {
    exitCode: 0,
    stdout: { write: (chunk: string) => { out.push(chunk); } },
    stderr: { write: (chunk: string) => { err.push(chunk); } },
  };
  const parseArgs = (argv: readonly string[], valueFlags: readonly string[], boolFlags: readonly string[]) => {
    const positionals: string[] = [];
    const flags = new Map<string, string[]>();
    const valueSet = new Set(valueFlags);
    const boolSet = new Set(boolFlags);
    for (let i = 0; i < argv.length; i += 1) {
      const token = argv[i] ?? "";
      if (token.startsWith("--")) {
        const name = token.slice(2);
        if (boolSet.has(name)) {
          flags.set(name, ["true"]);
          continue;
        }
        if (!valueSet.has(name)) throw new Error(`Unknown flag: ${token}`);
        const value = argv[i + 1] ?? "";
        i += 1;
        flags.set(name, [...(flags.get(name) ?? []), value]);
      } else {
        positionals.push(token);
      }
    }
    return { positionals, flags };
  };
  const context = {
    process: proc,
    parseArgs,
    requiredOne: (flags: ReadonlyMap<string, readonly string[]>, names: readonly string[]) => {
      for (const name of names) {
        const val = flags.get(name)?.[0];
        if (val !== undefined) return val;
      }
      throw new Error(`Missing required flag: ${names.join(" / ")}`);
    },
    optionalOne: (flags: ReadonlyMap<string, readonly string[]>, names: readonly string[]) => {
      for (const name of names) {
        const val = flags.get(name)?.[0];
        if (val !== undefined) return val;
      }
      return undefined;
    },
    parseIntFlag: (flags: ReadonlyMap<string, readonly string[]>, names: readonly string[]) => Number(flags.get(names[0] ?? "")?.[0] ?? "0"),
    parseBoolFlag: (flags: ReadonlyMap<string, readonly string[]>, name: string) => flags.get(name)?.[0] === "true",
    fail: (message: string) => { throw new Error(message); },
    apiRequest: (...[, method, path, body]: readonly [unknown, string, string, unknown]) => {
      requests.push({ method, path, body });
      return Promise.resolve(JSON.stringify(responseBody));
    },
    printResponse: (text: string) => { out.push(text); },
  };
  const runPromise: unknown = runInNewContext(`${CLI_ANSWER_SECTION}\nhandleWorkGroupAnswer({}, ${JSON.stringify(args)})`, context);
  await Promise.resolve(runPromise);
  return { requests, stdout: out.join(""), stderr: err.join(""), exitCode: proc.exitCode };
}

describe("#1537 瘦命令行 answer --not-found", () => {
  it("带 --not-found 发 POST /work-groups/answer（notFound: true），退出码 0", async () => {
    const entry = {
      id: "t5#1",
      seq: 1,
      time: "2026-12-20T07:00:00.000Z",
      from: "t5",
      role: "worker",
      kind: "decide",
      summary: "Migrate now?",
      links: [],
      read: false,
      check: { askedAt: "2026-12-20T08:00:00.000Z", notFoundAt: "2026-12-20T08:05:00.000Z", notFoundText: "checked transcript" },
    };
    const run = await runThinAnswer(["t5#1", "checked transcript", "--not-found"], { status: "not_found", entry });
    expect(run.requests).toEqual([{ method: "POST", path: "/work-groups/answer", body: { entryId: "t5#1", text: "checked transcript", notFound: true } }]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("not_found");
  });

  it("带 --not-found 但已经答过：退出码 0，原样印出", async () => {
    const entry = {
      id: "t5#1",
      seq: 1,
      time: "2026-12-20T07:00:00.000Z",
      from: "t5",
      role: "worker",
      kind: "decide",
      summary: "Migrate now?",
      links: [],
      read: false,
      answer: { at: "2026-12-20T08:01:00.000Z", by: { kind: "owner", terminalId: null }, text: "wait", via: "sent", deliveredTo: "m1:t5", viaLiaison: false, copiedToLiaison: true },
    };
    const run = await runThinAnswer(["t5#1", "checked transcript", "--not-found"], { status: "already_answered", entry });
    expect(run.requests).toEqual([{ method: "POST", path: "/work-groups/answer", body: { entryId: "t5#1", text: "checked transcript", notFound: true } }]);
    expect(run.exitCode).toBe(0);
    expect(run.stderr).toContain("wait");
  });
});
