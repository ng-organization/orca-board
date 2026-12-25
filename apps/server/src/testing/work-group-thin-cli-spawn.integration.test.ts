// 验收测试：精简版 orca 起人的命令一侧（工单「负责人用精简版 orca 起工人走不通」口径补充第二、四节，下面写作「口径二.N」「口径四」）。
// 真跑 buildThinOrcaCliScript() 生成的脚本子进程。脚本前面挡一层记账转发：记下每个请求，再转给真后台（没给后台时一律回 200）。
// 子进程贵，同一类写法合在一条测试里一起跑；结果一次比完，失败时能看全是哪几种写法不对。
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { REMOTE, bootSpawn, startedRun } from "./work-groups-855-test-fixture.ts";
import { createDeliveryHarness, rosterOf, runTimed, worktreeInput } from "./work-groups-spawn-delivery-test-fixture.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()?.();
  await runCleanups();
});

const GROUP = "wg-123456-abc123";
const TREE = worktreeInput("wk-thin");
const TREE_NO_BASE = { originUrl: TREE.originUrl, repoPath: TREE.repoPath, worktreePath: TREE.worktreePath, branch: TREE.branch };
const PRETESTS = { repoPath: "/srv/orca/repos/repo", pretestsCommit: "1111111", headCommit: "2222222" };
const TREE_FLAGS = [
  "--worktree-origin-url", TREE.originUrl, "--worktree-repo-path", TREE.repoPath,
  "--worktree-path", TREE.worktreePath, "--worktree-branch", TREE.branch,
];
const PRETESTS_FLAGS = ["--pretests-repo-path", PRETESTS.repoPath, "--pretests-commit", PRETESTS.pretestsCommit, "--head-commit", PRETESTS.headCommit];
const SPAWN = ["work-group", "spawn", "--group-id", GROUP, "--role", "worker"];

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface ThinCli {
  readonly seen: readonly Seen[];
  readonly hcCalls: () => string;
  readonly run: (args: readonly string[]) => Promise<Run>;
}

/** 记账转发：`backend` 是真后台地址（不给就只记账、回 200）。 */
async function recorder(seen: Seen[], backend: string | undefined): Promise<string> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const method = req.method ?? "GET";
      const path = req.url ?? "";
      seen.push({ method, path, body: raw === "" ? undefined : parseJson(raw, z.unknown()) });
      const headers = Object.entries(req.headers).filter((entry): entry is [string, string] => /^(?:authorization|content-type|x-)/u.test(entry[0]) && typeof entry[1] === "string");
      const answer = backend === undefined
        ? Promise.resolve(new Response('{"ok":true,"status":"merged"}'))
        : fetch(`${backend}${path}`, { method, headers, ...(raw === "" ? {} : { body: raw }) });
      answer.then(async (r) => { res.writeHead(r.status, { "content-type": "application/json" }).end(await r.text()); })
        .catch((err: unknown) => { res.writeHead(502).end(String(err)); });
    });
  });
  await new Promise<void>((done) => { srv.listen(0, "127.0.0.1", done); });
  cleanups.push(() => new Promise<void>((done) => { srv.closeAllConnections(); srv.close(() => { done(); }); }));
  const address = srv.address();
  return `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`;
}

/** 负责人终端里的那份：脚本、凭证、只记参数的假 hc，PATH 靠后还有一个会回显参数的「完整版 orca」。 */
async function thinCli(backend?: { readonly url: string; readonly token: string }): Promise<ThinCli> {
  const root = mkdtempSync(join(tmpdir(), "orca-thin-spawn-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const seen: Seen[] = [];
  const url = await recorder(seen, backend?.url);
  const [thinDir, fullDir] = [join(root, "thin"), join(root, "full")];
  for (const dir of [thinDir, fullDir]) mkdirSync(dir);
  const script = join(thinDir, "orca");
  const hcLog = join(root, "hc.log");
  const tokenFile = join(root, "token.json");
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, script);
  writeFileSync(hcLog, "");
  const fakeHc = join(fullDir, "hc");
  const fakeHcTmp = `${fakeHc}.${String(process.pid)}.tmp`;
  writeFileSync(fakeHcTmp, `#!/bin/sh\necho "$*" >> '${hcLog}'\necho '{"labels":{}}'\n`, { mode: 0o755 });
  renameSync(fakeHcTmp, fakeHc);
  const fakeOrca = join(fullDir, "orca");
  const fakeOrcaTmp = `${fakeOrca}.${String(process.pid)}.tmp`;
  writeFileSync(fakeOrcaTmp, '#!/bin/sh\nprintf "FULL:%s\\n" "$*"\n', { mode: 0o755 });
  renameSync(fakeOrcaTmp, fakeOrca);
  writeFileSync(tokenFile, JSON.stringify({ token: backend?.token ?? "tok-test", backendUrl: url }), { mode: 0o600 });
  const env = {
    PATH: `${thinDir}:${fullDir}:/usr/bin:/bin`, HOME: root, HC_TERMINAL_ID: "t1",
    ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: url, ORCA_WORK_GROUP_ID: GROUP,
  };
  const run = (args: readonly string[]): Promise<Run> => new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr });
    });
  });
  return { seen, hcCalls: () => readFileSync(hcLog, "utf8"), run };
}

interface Refusal {
  readonly args: readonly string[];
  /** 报错里必须出现的字样。 */
  readonly names: readonly string[];
}

interface Outcome {
  /** 没被拒、报错没点名、或甩出调用栈的写法。 */
  readonly wrong: readonly unknown[];
  readonly requests: readonly Seen[];
  readonly terminals: number;
}

const ALL_REFUSED: Outcome = { wrong: [], requests: [], terminals: 0 };

async function outcomeOf(cli: ThinCli, cases: readonly Refusal[]): Promise<Outcome> {
  const results = await Promise.all(cases.map(async ({ args, names }) => {
    const { code, stderr } = await cli.run(args);
    const lower = stderr.toLowerCase();
    return { args, code, stderr, unnamed: names.filter((n) => !lower.includes(n.toLowerCase())), stack: /^\s+at /mu.test(stderr) };
  }));
  return { wrong: results.filter((r) => r.code === 0 || r.unnamed.length > 0 || r.stack), requests: cli.seen, terminals: 0 };
}

/** 真后台在后面：被拒的除了没请求，也没起任何终端。 */
async function outcomeWithBackend(cases: readonly Refusal[]): Promise<Outcome> {
  const h = await createDeliveryHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  const cli = await thinCli({ url: `${server.baseUrl}/api`, token: server.ownerToken });
  const outcome = await outcomeOf(cli, cases.map((c) => ({ ...c, args: c.args.map((arg) => (arg === GROUP ? groupId : arg)) })));
  return { ...outcome, terminals: h.spawn.runs.length };
}

it("口径四、二.1、三.1：精简版一条命令起人——终端在指定工作目录里、工作目录建在指定分支上、任务原文恰好送到一次", async () => {
  const h = await createDeliveryHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  const cli = await thinCli({ url: `${server.baseUrl}/api`, token: server.ownerToken });
  h.delivery.plan = [{ afterMs: 5_000, state: "idle" }];
  const prompt = "**先看工单，再动手。**做完跑 `pnpm test`：\n1. 只改 `apps/server`；\n2. don't push to \"main\".";
  const res = await runTimed(h, () => cli.run([
    "work-group", "spawn", groupId, "--role", "worker", "--machine", REMOTE, "--name", "wk-thin", "--ticket", "855", "--prompt", prompt,
    ...TREE_FLAGS, "--worktree-base-ref", TREE.baseRef,
  ]));
  expect(res.code, res.stderr).toBe(0);
  const run = startedRun(h);
  expect(run.params.cwd, "终端的工作目录").toBe(TREE.worktreePath);
  const [add] = h.spawn.devices.execsWith(REMOTE, "worktree", "add", TREE.worktreePath);
  expect(add?.argv, "工作目录建在指定分支上，从指定的地方开始").toEqual(expect.arrayContaining(["-b", TREE.branch, TREE.worktreePath, TREE.baseRef]));
  expect(rosterOf(h, groupId).worktrees).toMatchObject([{ branch: TREE.branch, worktreePath: TREE.worktreePath, issueNumber: 855 }]);
  expect(h.core.sendsTo(run.address).map((send) => send.text)).toEqual([prompt]);
  expect(h.delivery.attempts.map((a) => a.state), "等到空闲才发").toEqual(["idle"]);
  expect(res.stdout, "照常打印起好的人").toContain('"address":"m2/t101"');
});

it("口径二.1、二.2：拆开写和照完整版写 JSON，发给后台的内容一样；--slot-scopes 等同 --slot-scope；空的 --worktree-base-ref 按没给算", async () => {
  const cli = await thinCli();
  const full = { role: "worker", worktree: TREE, pretests: PRETESTS, slotScopes: ["gpu:0", "gpu:1"] };
  const cases: readonly { readonly args: readonly string[]; readonly body: unknown }[] = [
    { args: [...TREE_FLAGS, "--worktree-base-ref", TREE.baseRef, ...PRETESTS_FLAGS, "--slot-scope", "gpu:0", "--slot-scope", "gpu:1"], body: full },
    { args: ["--worktree", JSON.stringify(TREE), "--pretests", JSON.stringify(PRETESTS), "--slot-scopes", "gpu:0", "--slot-scopes", "gpu:1"], body: full },
    { args: [`--worktree=${JSON.stringify(TREE_NO_BASE)}`], body: { role: "worker", worktree: TREE_NO_BASE } },
    { args: [...TREE_FLAGS, "--worktree-base-ref", " "], body: { role: "worker", worktree: TREE_NO_BASE } },
  ];
  const got: unknown[] = [];
  for (const { args } of cases) {
    const before = cli.seen.length;
    const { code, stderr } = await cli.run([...SPAWN, ...args]);
    got.push({ code, stderr, sent: cli.seen.slice(before) });
  }
  expect(got).toEqual(cases.map(({ body }) => ({ code: 0, stderr: "", sent: [{ method: "POST", path: `/work-groups/${GROUP}/spawn`, body }] })));
});

it("口径二.2：同一样东西两种写法一起给，当场拒绝并点名", async () => {
  const tree = ["--worktree", JSON.stringify(TREE)];
  const pretests = ["--pretests", JSON.stringify(PRETESTS)];
  expect(await outcomeWithBackend([
    { args: [...SPAWN, ...tree, ...TREE_FLAGS], names: ["--worktree-origin-url"] },
    { args: [...SPAWN, ...tree, "--worktree-base-ref", "origin/main"], names: ["--worktree-base-ref"] },
    { args: [...SPAWN, ...pretests, ...PRETESTS_FLAGS], names: ["--pretests-commit"] },
    { args: [...SPAWN, ...pretests, "--head-commit", "2222222"], names: ["--head-commit"] },
    { args: [...SPAWN, "--slot-scope", "gpu:0", "--slot-scopes", "gpu:0"], names: ["--slot-scopes"] },
  ])).toEqual(ALL_REFUSED);
});

it("口径二.1、二.3：工作目录、预写测试只写了一半（空白值算没给），发请求前就退出，一次列全缺的参数名", async () => {
  expect(await outcomeWithBackend([
    { args: [...SPAWN, "--worktree-path", TREE.worktreePath], names: ["--worktree-origin-url", "--worktree-repo-path", "--worktree-branch"] },
    { args: [...SPAWN, ...TREE_FLAGS.slice(0, 6), "--worktree-branch", "  "], names: ["--worktree-branch"] },
    { args: [...SPAWN, ...TREE_FLAGS.slice(2), "--worktree-origin-url="], names: ["--worktree-origin-url"] },
    { args: [...SPAWN, "--worktree-base-ref", "origin/main"], names: ["--worktree-origin-url", "--worktree-repo-path", "--worktree-path", "--worktree-branch"] },
    { args: [...SPAWN, "--pretests-commit", "1111111"], names: ["--pretests-repo-path", "--head-commit"] },
    { args: [...SPAWN, ...PRETESTS_FLAGS.slice(0, 4), "--head-commit", " "], names: ["--head-commit"] },
  ])).toEqual(ALL_REFUSED);
});

it("口径二.3：--worktree / --pretests 的 JSON 不合法、缺字段、多出不认识的字段，当场说清", async () => {
  const half = { originUrl: TREE.originUrl, worktreePath: TREE.worktreePath };
  expect(await outcomeWithBackend([
    { args: [...SPAWN, "--worktree", "{not json"], names: ["--worktree", "json"] },
    { args: [...SPAWN, "--worktree", "[]"], names: ["--worktree"] },
    { args: [...SPAWN, "--worktree", JSON.stringify(half)], names: ["branch", "repoPath"] },
    { args: [...SPAWN, "--worktree", JSON.stringify({ ...TREE, branch: " " })], names: ["branch"] },
    { args: [...SPAWN, "--worktree", JSON.stringify({ ...TREE, colour: "red" })], names: ["colour"] },
    { args: [...SPAWN, "--pretests", "nope"], names: ["--pretests", "json"] },
    { args: [...SPAWN, "--pretests", JSON.stringify({ repoPath: PRETESTS.repoPath })], names: ["pretestsCommit", "headCommit"] },
    { args: [...SPAWN, "--pretests", JSON.stringify({ ...PRETESTS, extraKey: 1 })], names: ["extraKey"] },
  ])).toEqual(ALL_REFUSED);
});

it("口径二.4：--ticket 不是正整数，当场拒绝并写出给的是什么", async () => {
  expect(await outcomeWithBackend(["12abc", "0", "-3", "1.5", "abc"].map((ticket) => ({ args: [...SPAWN, "--ticket", ticket], names: ["ticket", ticket] })))).toEqual(ALL_REFUSED);
});

const REPORT_DONE = ["work-group", "report", "done", "--summary", "s", "--link", "https://example.com/1", "--evidence", "e"];

it("口径二.5：work-group 和 slots 下精简版自己处理的每个命令，遇到不认识的参数都拒绝并写出是哪个", async () => {
  const cli = await thinCli();
  const commands: readonly (readonly string[])[] = [
    ["work-group", "list"], ["work-group", "get"], ["work-group", "wait"], ["work-group", "disband"], SPAWN,
    ["work-group", "start", "--project-id", "p", "--issue", "7"], ["work-group", "dispatch", "--project-id", "p", "--event", "issue_opened"],
    ["work-group", "queue", "--issues", "7"], ["work-group", "merge", "--pr", "7"], ["work-group", "device", "check", REMOTE], REPORT_DONE,
    ["work-group", "report", "decide", "--question", "q", "--option", "a", "--option", "b", "--recommendation", "a", "--reason", "r"],
    ["work-group", "report", "stuck", "--where", "w", "--tried", "t", "--needs", "n"],
    ["slots", "list"], ["slots", "acquire", "--scope", "gpu:0"], ["slots", "release", "--scope", "gpu:0"],
  ];
  const outcome = await outcomeOf(cli, [
    ...commands.map((args) => ({ args: [...args, "--bogus-flag", "x"], names: ["--bogus-flag"] })),
    { args: [...SPAWN, "--worktre-path=/srv/typo"], names: ["--worktre-path"] },
  ]);
  expect(outcome).toEqual(ALL_REFUSED);
  expect(cli.hcCalls(), "上报被拒时也不能先贴上本机标签").not.toMatch(/^label /mu);
});

interface Accepted {
  readonly args: readonly string[];
  readonly sent: Seen;
}

const group = (tail: string): string => `/work-groups/${GROUP}${tail}`;
const post = (path: string, body: unknown): Seen => ({ method: "POST", path, body });
const get = (path: string): Seen => ({ method: "GET", path, body: undefined });

/** 主干上每个命令认的全部参数（含同义写法）。 */
const ACCEPTED: readonly Accepted[] = [
  { args: ["work-group", "list", "--json"], sent: get("/work-groups") },
  {
    args: ["work-group", "start", "--project-id", "p", "--issue", "7", "--lead", "t9", "--lead-role", "lead", "--machine", "m1", "--name", "n", "--cwd", "/w", "--prompt", "go", "--issue-queue", "8,9", "--json"],
    sent: post("/work-groups", { projectId: "p", issueNumber: 7, leadTerminalId: "t9", leadRole: "lead", machine: "m1", name: "n", cwd: "/w", prompt: "go", issueQueue: [8, 9] }),
  },
  {
    args: ["work-group", "start", "--project", "p", "--issue-number", "7", "--lead-terminal-id", "t9", "--queue", "8"],
    sent: post("/work-groups", { projectId: "p", issueNumber: 7, leadTerminalId: "t9", issueQueue: [8] }),
  },
  {
    args: ["work-group", "dispatch", "--project", "p", "--event", "e", "--role", "dispatcher", "--machine", "m1", "--name", "n", "--cwd", "/w", "--json"],
    sent: post("/work-groups/dispatch", { projectId: "p", event: "e", role: "dispatcher", machine: "m1", name: "n", cwd: "/w" }),
  },
  { args: ["work-group", "queue", "--group", GROUP, "--issues", "7", "--issue", "8", "--json"], sent: post(group("/queue"), { issues: [7, 8] }) },
  { args: ["work-group", "get", "--group-id", GROUP, "--json"], sent: get(group("")) },
  { args: ["work-group", "wait", "--group", GROUP, "--timeout", "5", "--json"], sent: post(group("/wait"), { timeoutSeconds: 5 }) },
  { args: ["work-group", "wait", GROUP, "--timeout-seconds", "5"], sent: post(group("/wait"), { timeoutSeconds: 5 }) },
  {
    args: ["work-group", "spawn", "--group", GROUP, "--role", "worker", "--machine", REMOTE, "--name", "n", "--ticket", "12", "--prompt", "go", "--workflow-node", "implement", ...PRETESTS_FLAGS, "--slot-scope", "gpu:0", "--json"],
    sent: post(group("/spawn"), { role: "worker", machine: REMOTE, name: "n", ticket: 12, prompt: "go", workflowNode: "implement", pretests: PRETESTS, slotScopes: ["gpu:0"] }),
  },
  { args: ["work-group", "disband", "--group", GROUP, "--force", "--json"], sent: post(group("/disband"), { force: true }) },
  {
    args: ["work-group", "merge", "--group", GROUP, "--pr", "3", "--wait-minutes", "4", "--head-commit", "abc", "--no-wait", "--json"],
    sent: post(group("/merge"), { pr: 3, waitMinutes: 4, headCommit: "abc", wait: false }),
  },
  { args: ["work-group", "device", "check", "--machine", REMOTE, "--json"], sent: post(`/work-groups/devices/${REMOTE}/check`, {}) },
  { args: ["slots", "list", "--json"], sent: get("/slots") },
  { args: ["slots", "acquire", "--scope", "gpu:0", "--holder", "t5", "--limit", "2", "--json"], sent: post("/slots/acquire", { scope: "gpu:0", holder: "t5", limit: 2 }) },
  { args: ["slots", "release", "--scope", "gpu:0", "--holder", "t5", "--force", "--json"], sent: post("/slots/release", { scope: "gpu:0", holder: "t5", force: true }) },
  {
    args: [...REPORT_DONE, "--ticket", "7", "--dispatch"],
    sent: post(group("/report"), { from: "t1", seq: 1, report: { kind: "done", summary: "s", links: ["https://example.com/1"], evidence: "e", issueNumber: 7 } }),
  },
];

it("口径二.5（现在就绿，防误伤）：原来认的参数一个不少，发给后台的内容不变", async () => {
  const cli = await thinCli();
  const results = await Promise.all(ACCEPTED.map(async ({ args }) => {
    const { code, stderr } = await cli.run(args);
    return { args, code, stderr };
  }));
  expect(results).toEqual(ACCEPTED.map(({ args }) => ({ args, code: 0, stderr: "" })));
  const byText = (a: Seen, b: Seen): number => JSON.stringify(a).localeCompare(JSON.stringify(b));
  expect([...cli.seen].sort(byText)).toEqual(ACCEPTED.map(({ sent }) => sent).sort(byText));
});

it("口径二.6（现在就绿，防误伤）：精简版不处理的命令连同参数原样交给完整版，不当成不认识的参数拒掉", async () => {
  const cli = await thinCli();
  const passed = [["wait-all", "--quiet-seconds", "5"], ["check-device", "--machine", REMOTE], ["set-queue", "--issues", "7"], ["side", "start", "--bogus-flag", "x"]];
  const results = await Promise.all(passed.map((rest) => cli.run(["work-group", ...rest])));
  expect(results).toEqual(passed.map((rest) => ({ code: 0, stdout: `FULL:work-group ${rest.join(" ")}\n`, stderr: "" })));
  expect(cli.seen).toEqual([]);
});
