// 验收测试：#1030（#1013 子单 3）标准 5 的命令行部分——`orca work-groups wait-all` 与单数别名 `orca work-group wait-all`
// 调 POST /api/work-groups/wait-all，并带中英文 --help。
// 只经公开入口 runOrcaCli / createDefaultCliDeps 测外面看得到的行为；不起子进程，后台用 fetchImpl 假替身，
// ORCA_HOME 与 home 都指到临时目录。入参 / 出参形状照 #1030 评论「接口与数据契约约定」。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";

const GROUP = "wg-1030-abc123";
const TOKEN = "owner_token_1030abcdef0123456789abcdef01234567";
const HAN = /\p{Script=Han}/u;
const ENDPOINT = "/api/work-groups/wait-all";
const FORMS: readonly (readonly string[])[] = [["work-groups", "wait-all"], ["work-group", "wait-all"]];
const WAIT_ALL_OUTPUT = {
  timedOut: false,
  reason: "notices",
  notices: [{
    kind: "report", dedupeKey: `report:${GROUP}:t5:1`, time: "2026-12-20T08:00:00.000Z", summary: "done 1030",
    groupId: GROUP, terminal: "t5", links: ["https://example.com/org/repo/pull/1030"],
  }],
};

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly auth: string | null;
}
interface Outcome {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly seen: readonly Seen[];
}

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function orcaHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-1030-cli-"));
  homes.push(dir);
  await mkdir(join(dir, "home"), { recursive: true });
  await mkdir(join(dir, "config"), { recursive: true });
  await writeFile(join(dir, "config", "owner-credential.json"), `${JSON.stringify({ token: TOKEN })}\n`, { mode: 0o600 });
  return dir;
}

/** 跑一次 orca；假后台只认 POST /api/work-groups/wait-all，其余一律 404。 */
async function orca(argv: readonly string[], lang?: "en"): Promise<Outcome> {
  const dir = await orcaHome();
  const seen: Seen[] = [];
  let stdout = "";
  let stderr = "";
  const fetchImpl = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    seen.push({ method: request.method, path, body: await request.clone().text(), auth: request.headers.get("authorization") });
    const hit = request.method === "POST" && path === ENDPOINT;
    return new Response(JSON.stringify(hit ? WAIT_ALL_OUTPUT : { code: "NOT_FOUND" }), {
      status: hit ? 200 : 404, headers: { "content-type": "application/json" },
    });
  };
  const deps = createDefaultCliDeps({
    env: { ORCA_HOME: dir, HC_SESSION: "orca-1030-unit-session", ...(lang === "en" ? { ORCA_LANG: "en" } : {}) },
    homeDir: join(dir, "home"), realHomeDir: join(dir, "home"), fetchImpl,
    writeStdout: (text) => { stdout += text; },
    writeStderr: (text) => { stderr += text; },
  });
  const code = await runOrcaCli(argv, deps);
  return { code, stdout, stderr, seen };
}

function bodyOf(outcome: Outcome): unknown {
  return parseJson(outcome.seen[0]?.body ?? "", z.unknown());
}

it("#1030 标准5：orca work-groups wait-all 与单数别名 work-group wait-all 调 POST /api/work-groups/wait-all，带交办人凭证，原样输出返回的 JSON", async () => {
  for (const form of FORMS) {
    const run = await orca([...form, "--timeout-seconds", "5"]);
    expect({ form, code: run.code, stderr: run.stderr, calls: run.seen.map((s) => `${s.method} ${s.path}`) })
      .toEqual({ form, code: 0, stderr: "", calls: [`POST ${ENDPOINT}`] });
    expect(run.seen[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(bodyOf(run)).toMatchObject({ timeoutSeconds: 5 });
    expect(parseJson(run.stdout, z.unknown())).toEqual(WAIT_ALL_OUTPUT);
  }
});

it("#1030 标准5：wait-all 按契约字段名发送 timeoutSeconds / groupIds / includeMainAhead；不带参数也能调", async () => {
  const input = { timeoutSeconds: 60, groupIds: [GROUP], includeMainAhead: false };
  for (const form of FORMS) {
    const run = await orca([...form, "--input-json", JSON.stringify(input)]);
    expect([run.code, run.stderr, run.seen.length]).toEqual([0, "", 1]);
    expect(bodyOf(run)).toEqual(input);
  }
  const bare = await orca(["work-group", "wait-all"]);
  expect({ code: bare.code, calls: bare.seen.map((s) => `${s.method} ${s.path}`) }).toEqual({ code: 0, calls: [`POST ${ENDPOINT}`] });
});

it("#1030 标准5：work-groups / work-group wait-all --help 中英文都退出 0、不发请求，摘要分别是中文与英文，并给出接口路径", async () => {
  for (const form of FORMS) {
    const zh = await orca([...form, "--help"]);
    const en = await orca([...form, "--help"], "en");
    const zhSummary = zh.stdout.split("\n")[1] ?? "";
    const enSummary = en.stdout.split("\n")[1] ?? "";
    expect({ form, zh: [zh.code, zh.stderr, HAN.test(zhSummary)], en: [en.code, en.stderr, enSummary.length > 0 && !HAN.test(enSummary)] })
      .toEqual({ form, zh: [0, "", true], en: [0, "", true] });
    expect(zh.stdout).toContain("/work-groups/wait-all");
    expect([...zh.seen, ...en.seen]).toEqual([]);
  }
});

it("#1030 标准5：orca --help 中英文都列出 work-groups wait-all，摘要分别是中文与英文", async () => {
  const zh = await orca(["--help"]);
  const en = await orca(["--help"], "en");
  const line = (text: string): string => text.split("\n").find((l) => l.startsWith("  work-groups wait-all ")) ?? "";
  const zhLine = line(zh.stdout).replace("work-groups wait-all", "").trim();
  const enLine = line(en.stdout).replace("work-groups wait-all", "").trim();
  expect({ zh: [zh.code, HAN.test(zhLine)], en: [en.code, enLine.length > 0 && !HAN.test(enLine)] }).toEqual({ zh: [0, true], en: [0, true] });
});
