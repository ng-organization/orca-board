// #1127 验收（#1010 子单 1）标准 5：`orca work-groups start` 直起模式（不传 leadTerminalId）、`orca work-groups dispatch`
// 与单数别名 `orca work-group start` / `orca work-group dispatch` 可用。
// 只经公开入口 runOrcaCli / createDefaultCliDeps 测；后台用 fetchImpl 假替身，ORCA_HOME 与 home 都在临时目录，不起子进程。
//
// 对接口 / 选项的最小约定（工人照此接）：
// - 契约 workGroups.start = POST /work-groups，入参里 leadTerminalId 改为可选，新增可选 leadRole / machine / name / cwd / prompt
//   （选项名按字段名转 kebab：--lead-role、--machine、--name、--cwd、--prompt）。
// - 契约 workGroups.dispatch = POST /work-groups/dispatch，入参 { projectId, event, role?, machine?, name?, cwd? }；
//   DEFAULT_CLI_ALIASES 加 "workGroups.dispatch": [["work-group", "dispatch"]]。
// - 命令原样打印后台回包（JSON）；--input-json 与选项可合用（选项覆盖同名字段，现有行为）。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";

const TOKEN = "owner_token_1127abcdef0123456789abcdef01234567";
const GROUP = "wg-1127-abc123";
const SHA = "b".repeat(64);
const ROSTER = {
  groupId: GROUP, projectId: "other", issueNumber: 1127, leadTerminalId: "m1:t102",
  configVersion: SHA, createdAt: "2026-12-21T00:00:00.000Z", members: [], worktrees: [],
};
const START_REPLY = { groupId: GROUP, configVersion: SHA, workGroup: ROSTER, baseTerminalId: "m1:t101", leadLaunched: true };
const DISPATCH_REPLY = {
  dispatchId: "dispatch-1127-abc123", terminalId: "m1:t103", address: "t103", machine: "m1",
  role: "dispatcher", aiProgram: "agy", model: "gemini-4-neon-high", inboxDocName: "oin-dispatch",
};
const REPLIES: Readonly<Record<string, unknown>> = {
  "POST /api/work-groups": START_REPLY,
  "POST /api/work-groups/dispatch": DISPATCH_REPLY,
};
/** projectId 在契约里是联合类型，生成的 CLI 把它当 JSON 选项；这里与 #911 一样经 --input-json 传，其余字段走选项。 */
const PROJECT_JSON = JSON.stringify({ projectId: "other" });
const START_FORMS: readonly (readonly string[])[] = [["work-groups", "start"], ["work-group", "start"]];
const DISPATCH_FORMS: readonly (readonly string[])[] = [["work-groups", "dispatch"], ["work-group", "dispatch"]];

interface SeenRequest {
  readonly endpoint: string;
  readonly body: string;
}
interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly seen: readonly SeenRequest[];
}

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function orca(argv: readonly string[]): Promise<Ran> {
  const home = await mkdtemp(join(tmpdir(), "orca-1127-cli-"));
  tempDirs.push(home);
  await mkdir(join(home, "config"), { recursive: true });
  await mkdir(join(home, "home"), { recursive: true });
  await writeFile(join(home, "config", "owner-credential.json"), `${JSON.stringify({ token: TOKEN })}\n`, { mode: 0o600 });
  const seen: SeenRequest[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetchImpl = async (request: Request): Promise<Response> => {
    const endpoint = `${request.method} ${new URL(request.url).pathname}`;
    seen.push({ endpoint, body: await request.clone().text() });
    const reply = REPLIES[endpoint];
    return new Response(JSON.stringify(reply ?? { code: "NOT_FOUND" }), { status: reply === undefined ? 404 : 200, headers: { "content-type": "application/json" } });
  };
  const deps = createDefaultCliDeps({
    env: { ORCA_HOME: home, HC_SESSION: "orca-1127-unit-session" },
    homeDir: join(home, "home"), realHomeDir: join(home, "home"), fetchImpl,
    writeStdout: (t) => { out.push(t); },
    writeStderr: (t) => { err.push(t); },
  });
  const code = await runOrcaCli(argv, deps);
  return { code, stdout: out.join(""), stderr: err.join(""), seen };
}

function sentBody(ran: Ran, endpoint: string): unknown {
  expect({ code: ran.code, stderr: ran.stderr, endpoints: ran.seen.map((s) => s.endpoint) }).toEqual({ code: 0, stderr: "", endpoints: [endpoint] });
  return parseJson(ran.seen[0]?.body ?? "", z.unknown());
}

it("#1127 标准5：`orca work-groups start` 与别名 `work-group start` 不带 --lead-terminal-id 时直起：请求体不含 leadTerminalId，带 leadRole / name / prompt，原样打印回包", async () => {
  for (const form of START_FORMS) {
    const ran = await orca([...form, "--input-json", PROJECT_JSON, "--issue-number", "1127", "--lead-role", "lead_small", "--name", "lead-small-1127", "--prompt", "Own block A."]);
    expect(sentBody(ran, "POST /api/work-groups")).toEqual({ projectId: "other", issueNumber: 1127, leadRole: "lead_small", name: "lead-small-1127", prompt: "Own block A." });
    expect(parseJson(ran.stdout, z.unknown())).toEqual(START_REPLY);
  }
});

it("#1127 标准5：`orca work-groups start --machine m1 --cwd <目录>` 直起时 machine / cwd 按契约字段名发送", async () => {
  const ran = await orca(["work-groups", "start", "--input-json", PROJECT_JSON, "--issue-number", "1127", "--machine", "m1", "--cwd", "/srv/orca/worktrees/wg-1127"]);
  expect(sentBody(ran, "POST /api/work-groups")).toEqual({ projectId: "other", issueNumber: 1127, machine: "m1", cwd: "/srv/orca/worktrees/wg-1127" });
});

it("#1127 标准5：`orca work-groups start --lead-terminal-id` 的旧用法照常发送 leadTerminalId", async () => {
  const ran = await orca(["work-group", "start", "--input-json", PROJECT_JSON, "--issue-number", "1127", "--lead-terminal-id", "m1:t1"]);
  expect(sentBody(ran, "POST /api/work-groups")).toEqual({ projectId: "other", issueNumber: 1127, leadTerminalId: "m1:t1" });
});

it("#1127 标准5：`orca work-groups dispatch` 与别名 `work-group dispatch` 调 POST /api/work-groups/dispatch，请求体按契约字段名发送并原样打印回包", async () => {
  for (const form of DISPATCH_FORMS) {
    const ran = await orca([...form, "--input-json", PROJECT_JSON, "--event", "Issue 1127 approved", "--role", "dispatcher", "--machine", "m1", "--name", "dispatch-1127"]);
    expect(sentBody(ran, "POST /api/work-groups/dispatch")).toEqual({ projectId: "other", event: "Issue 1127 approved", role: "dispatcher", machine: "m1", name: "dispatch-1127" });
    expect(parseJson(ran.stdout, z.unknown())).toEqual(DISPATCH_REPLY);
  }
});

it("#1127 标准5：`orca work-groups dispatch --help` 与 `work-group dispatch --help` 退出 0、不发请求、给出接口路径", async () => {
  for (const form of DISPATCH_FORMS) {
    const ran = await orca([...form, "--help"]);
    expect({ form, code: ran.code, seen: ran.seen }).toEqual({ form, code: 0, seen: [] });
    expect(ran.stdout).toContain("/work-groups/dispatch");
  }
});
