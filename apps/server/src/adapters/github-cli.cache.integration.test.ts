import { afterEach, describe, expect, it } from "vitest";
import { writeFakeGh, type FakeGh } from "./github-cli-test-fixture.ts";
import { createGithubCliAdapter } from "./github-cli.ts";

const REMOTE = "github.com/acme/widgets";
const TTL_MS = 10_000;
const activeFakeGhs: FakeGh[] = [];

afterEach(() => {
  for (const gh of activeFakeGhs.splice(0)) gh.dispose();
});

type Adapter = ReturnType<typeof createGithubCliAdapter>;
type Read = "readJson" | "readApi";

function read(adapter: Adapter, kind: Read, variant: "a" | "b" = "a"): ReturnType<Adapter["readJson"]> {
  if (kind === "readJson") {
    return adapter.readJson(REMOTE, ["issue", "list", "--json", variant === "a" ? "number,title" : "number"]);
  }
  return adapter.readApi(REMOTE, variant === "a" ? "repos/{owner}/{repo}/issues" : "repos/{owner}/{repo}/pulls");
}

function setup(stdout: string, exitCode = 0): { gh: FakeGh; adapter: Adapter; clock: { ms: number } } {
  const gh = writeFakeGh({ stdout, exitCode });
  activeFakeGhs.push(gh);
  const clock = { ms: 1_000_000 };
  const adapter = createGithubCliAdapter({
    ghCommand: gh.command,
    timeoutMs: 3_000,
    cacheTtlMs: TTL_MS,
    now: () => clock.ms,
  });
  return { gh, adapter, clock };
}

describe.each<Read>(["readJson", "readApi"])("%s 的短缓存", (kind) => {
  it(`#531 第 8 条 ${kind}：cacheTtlMs 内第二次相同读不再调 gh，过期后重新调`, async () => {
    const { gh, adapter, clock } = setup(`[{"number":1}]`);

    expect(await read(adapter, kind)).toEqual({ ok: true, data: [{ number: 1 }] });
    clock.ms += TTL_MS - 1;
    expect(await read(adapter, kind)).toEqual({ ok: true, data: [{ number: 1 }] });
    expect(gh.calls()).toHaveLength(1);

    clock.ms += 2;
    expect(await read(adapter, kind)).toEqual({ ok: true, data: [{ number: 1 }] });
    expect(gh.calls()).toHaveLength(2);
  });

  it(`#531 第 8 条 ${kind}：参数不同不共用缓存`, async () => {
    const { gh, adapter } = setup(`[{"number":1}]`);

    await read(adapter, kind, "a");
    await read(adapter, kind, "b");
    expect(gh.calls()).toHaveLength(2);
  });

  it(`#531 第 8 条 ${kind}：同时发起的两次相同读只调一次 gh`, async () => {
    const { gh, adapter } = setup(`[{"number":1}]`);

    const [first, second] = await Promise.all([read(adapter, kind), read(adapter, kind)]);
    expect(first).toEqual({ ok: true, data: [{ number: 1 }] });
    expect(second).toEqual({ ok: true, data: [{ number: 1 }] });
    expect(gh.calls()).toHaveLength(1);
  });

  it(`#531 第 8 条 ${kind}：失败结果不缓存`, async () => {
    const { gh, adapter } = setup("", 1);

    expect(await read(adapter, kind)).toEqual({ ok: false, reason: "failed" });
    expect(await read(adapter, kind)).toEqual({ ok: false, reason: "failed" });
    expect(gh.calls()).toHaveLength(2);
  });
});
