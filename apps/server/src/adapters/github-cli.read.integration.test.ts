import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFakeGh, type FakeGh, type FakeGhCall } from "./github-cli-test-fixture.ts";
import { createGithubCliAdapter } from "./github-cli.ts";

const activeFakeGhs: FakeGh[] = [];

afterEach(() => {
  for (const gh of activeFakeGhs.splice(0)) gh.dispose();
});

function createFakeGh(behavior: Parameters<typeof writeFakeGh>[0]): FakeGh {
  const gh = writeFakeGh(behavior);
  activeFakeGhs.push(gh);
  return gh;
}

const REMOTE = "github.com/acme/widgets";
const ISSUE_ARGS = ["issue", "list", "--json", "number,title"] as const;

type Read = "readJson" | "readApi";

function read(
  adapter: ReturnType<typeof createGithubCliAdapter>,
  kind: Read,
  remote: string,
): ReturnType<ReturnType<typeof createGithubCliAdapter>["readJson"]> {
  return kind === "readJson"
    ? adapter.readJson(remote, ISSUE_ARGS)
    : adapter.readApi(remote, "repos/{owner}/{repo}/issues");
}

function repoTargets(call: FakeGhCall): string[] {
  const targets: string[] = [];
  call.argv.forEach((arg, idx) => {
    if ((arg === "--repo" || arg === "-R") && idx + 1 < call.argv.length) {
      targets.push(call.argv[idx + 1] ?? "");
    }
    if (arg.startsWith("--repo=")) targets.push(arg.slice("--repo=".length));
  });
  if (call.ghRepoEnv !== null) targets.push(call.ghRepoEnv);
  return targets.map((t) => t.toLowerCase().replace(/^github\.com\//u, ""));
}

const BODY_FLAGS = new Set(["-f", "-F", "--field", "--raw-field", "--input"]);

function methodOf(argv: readonly string[]): string {
  let method = "GET";
  argv.forEach((arg, idx) => {
    if (arg === "-X" || arg === "--method") method = (argv[idx + 1] ?? "").toUpperCase();
    if (arg.startsWith("--method=")) method = arg.slice("--method=".length).toUpperCase();
    if (arg.startsWith("-X") && arg.length > 2) method = arg.slice(2).toUpperCase();
  });
  return method;
}

describe("#531 第 1 条：读的是 remote 对应仓库，输出按 JSON 原样返回", () => {
  it("#531 第 1 条 readJson 带上 remote 对应的仓库并把 gh 标准输出解析成 JSON 返回", async () => {
    const payload = [{ number: 7, title: "hello" }, { number: 8, title: "world" }];
    const gh = createFakeGh({ stdout: JSON.stringify(payload) });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });

    const result = await adapter.readJson(REMOTE, ISSUE_ARGS);

    expect(result).toEqual({ ok: true, data: payload });
    const calls = gh.calls();
    expect(calls).toHaveLength(1);
    const call = calls.at(0) ?? { argv: [], ghRepoEnv: null };
    for (const arg of ISSUE_ARGS) expect(call.argv).toContain(arg);
    expect(repoTargets(call)).toContain("acme/widgets");
    expect(repoTargets(call).every((t) => t === "acme/widgets")).toBe(true);
  });

  it("#531 第 1 条 readApi 用 GET、不带请求体，路径里的 {owner}/{repo} 换成 remote 对应的仓库", async () => {
    const payload = { workflow_runs: [{ id: 1, status: "completed" }] };
    const gh = createFakeGh({ stdout: JSON.stringify(payload) });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });

    const result = await adapter.readApi(REMOTE, "repos/{owner}/{repo}/actions/runs");

    expect(result).toEqual({ ok: true, data: payload });
    const calls = gh.calls();
    expect(calls).toHaveLength(1);
    const argv = calls.at(0)?.argv ?? [];
    expect(argv[0]).toBe("api");
    expect(argv.some((a) => a.replace(/^\//u, "") === "repos/acme/widgets/actions/runs")).toBe(true);
    expect(argv.some((a) => a.includes("{owner}") || a.includes("{repo}"))).toBe(false);
    expect(methodOf(argv)).toBe("GET");
    expect(argv.some((a) => BODY_FLAGS.has(a) || [...BODY_FLAGS].some((f) => f.startsWith("--") && a.startsWith(`${f}=`)))).toBe(false);
  });
});

describe.each<Read>(["readJson", "readApi"])("%s 的失败分类", (kind) => {
  it(`#531 第 2 条 ${kind}：remote 主机不是 github.com 时不调 gh，返回 not_on_github`, async () => {
    const gh = createFakeGh({ stdout: "[]" });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });

    for (const remote of ["gitlab.com/acme/widgets", "git.example.com/acme/widgets", "github.com:2222/acme/widgets"]) {
      expect(await read(adapter, kind, remote)).toEqual({ ok: false, reason: "not_on_github" });
    }
    expect(gh.calls()).toHaveLength(0);
  });

  it(`#531 第 3 条 ${kind}：ghCommand 指向的程序不存在时返回 gh_not_found，不抛异常`, async () => {
    const gh = createFakeGh({ stdout: "[]" });
    const adapter = createGithubCliAdapter({
      ghCommand: join(gh.root, "no-such-gh"),
      timeoutMs: 3_000,
      cacheTtlMs: 0,
    });

    await expect(read(adapter, kind, REMOTE)).resolves.toEqual({ ok: false, reason: "gh_not_found" });
  });

  it(`#531 第 7 条 ${kind}：其他非 0 退出返回 failed`, async () => {
    const gh = createFakeGh({ exitCode: 1, stderr: "something unexpected went wrong\n" });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });

    expect(await read(adapter, kind, REMOTE)).toEqual({ ok: false, reason: "failed" });
  });

  it(`#531 第 7 条 ${kind}：退出 0 但输出不是合法 JSON 返回 failed`, async () => {
    const gh = createFakeGh({ stdout: "this is not json {" });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });

    expect(await read(adapter, kind, REMOTE)).toEqual({ ok: false, reason: "failed" });
  });
});
