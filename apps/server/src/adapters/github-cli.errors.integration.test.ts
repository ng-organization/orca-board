import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessAlive } from "../testing/host-process-inspection-test-fixture.ts";
import {
  GH_API_FORBIDDEN,
  GH_API_NOT_FOUND,
  GH_NOT_LOGGED_IN,
  GH_REPO_NOT_RESOLVED,
  writeFakeGh,
  type FakeGh,
  type FakeGhBehavior,
} from "./github-cli-test-fixture.ts";
import { createGithubCliAdapter } from "./github-cli.ts";

const REMOTE = "github.com/acme/widgets";
const activeFakeGhs: FakeGh[] = [];

afterEach(() => {
  for (const gh of activeFakeGhs.splice(0)) gh.dispose();
});

type Read = "readJson" | "readApi";

function read(
  adapter: ReturnType<typeof createGithubCliAdapter>,
  kind: Read,
): ReturnType<ReturnType<typeof createGithubCliAdapter>["readJson"]> {
  return kind === "readJson"
    ? adapter.readJson(REMOTE, ["issue", "list", "--json", "number,title"])
    : adapter.readApi(REMOTE, "repos/{owner}/{repo}/issues");
}

function readWith(kind: Read, behavior: FakeGhBehavior): Promise<unknown> {
  const gh = writeFakeGh(behavior);
  activeFakeGhs.push(gh);
  const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });
  return read(adapter, kind);
}

describe.each<Read>(["readJson", "readApi"])("%s 的 gh 报错分类", (kind) => {
  it(`#531 第 4 条 ${kind}：gh 报没登录（退出码 4 + gh auth login 提示）返回 not_logged_in`, async () => {
    expect(await readWith(kind, GH_NOT_LOGGED_IN)).toEqual({ ok: false, reason: "not_logged_in" });
  });

  it(`#531 第 6 条 ${kind}：gh 超过 timeoutMs 没结束时返回 timeout，并结束那个 gh 进程`, async () => {
    const gh = writeFakeGh({ sleepMs: 60_000, stdout: "[]" });
    activeFakeGhs.push(gh);
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 1_000, cacheTtlMs: 0 });

    const startedAt = Date.now();
    const result = await read(adapter, kind);
    expect(result).toEqual({ ok: false, reason: "timeout" });
    expect(Date.now() - startedAt).toBeLessThan(4_000);

    expect(existsSync(gh.pidFile)).toBe(true);
    const pid = Number(readFileSync(gh.pidFile, "utf8"));
    await vi.waitFor(() => {
      expect(isProcessAlive(pid)).toBe(false);
    }, { timeout: 1_500 });
  });
});

describe("#531 第 5 条：仓库找不到或没权限返回 no_access", () => {
  it("#531 第 5 条 readJson：gh 报仓库解析不到返回 no_access", async () => {
    expect(await readWith("readJson", GH_REPO_NOT_RESOLVED)).toEqual({ ok: false, reason: "no_access" });
  });

  it("#531 第 5 条 readApi：HTTP 404 返回 no_access", async () => {
    expect(await readWith("readApi", GH_API_NOT_FOUND)).toEqual({ ok: false, reason: "no_access" });
  });

  it("#531 第 5 条 readApi：HTTP 403 返回 no_access", async () => {
    expect(await readWith("readApi", GH_API_FORBIDDEN)).toEqual({ ok: false, reason: "no_access" });
  });
});
