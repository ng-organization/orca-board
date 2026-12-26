import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import { runDupChecks } from "../check-dup.ts";
import {
  RECORD_REF, createRecordHub, git, interposeRivalWrite, plantRecord, recordOid, recordOnHub, recordText,
  tryGit, writeFileThreshold, type RecordHub,
} from "./dup-ceiling-git-test-fixture.ts";
import { runShellLine } from "./dup-sample-repo-test-fixture.ts";
import { parseLowestRecord } from "./dup-ceiling.ts";
import {
  LOWEST_DUP_REF, LOWEST_READ_TIMEOUT_MS, readLowestRecord, writeLowestRecord,
} from "./lowest-record.ts";

let box: RecordHub;
const cleanups: (() => void)[] = [];

beforeEach(async () => {
  box = await createRecordHub();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
  await rm(box.root, { recursive: true, force: true });
});

async function startSilentServer(): Promise<{ readonly port: number; readonly firstConnection: Promise<Socket> }> {
  const server = createServer();
  const firstConnection = new Promise<Socket>((resolveSocket) => {
    server.on("connection", (socket) => {
      cleanups.push(() => socket.destroy());
      socket.on("error", () => socket.destroy());
      socket.resume();
      resolveSocket(socket);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("假服务器没拿到端口");
  return { port: address.port, firstConnection };
}

describe("标准 5：读记录", () => {
  it("读得到就是远端上的数，读完本地不多引用、不留 FETCH_HEAD 和 shallow", async () => {
    expect(LOWEST_DUP_REF).toBe(RECORD_REF);
    await plantRecord(box.hub, recordText(3.2004));
    expect(await readLowestRecord({ cwd: box.work })).toEqual({ ok: true, percentage: 3.2004 });
    expect(await git(box.work, ["for-each-ref"])).toBe("");
    for (const leftover of ["FETCH_HEAD", "shallow"]) {
      expect(existsSync(join(box.work, ".git", leftover)), leftover).toBe(false);
    }
  });

  it("远端没有这个引用：no-record", async () => {
    expect(await readLowestRecord({ cwd: box.work })).toMatchObject({ ok: false, kind: "no-record" });
  });

  it("引用在，内容坏了：bad-content", async () => {
    await plantRecord(box.hub, "{percentage 3.2");
    expect(await readLowestRecord({ cwd: box.work })).toMatchObject({ ok: false, kind: "bad-content" });
  });

  it("引用在，里面没有那个文件：bad-content", async () => {
    await plantRecord(box.hub, recordText(3.2), "other.json");
    expect(await readLowestRecord({ cwd: box.work })).toMatchObject({ ok: false, kind: "bad-content" });
  });

  it("连不上：unreachable，原因不是空的", async () => {
    await git(box.work, ["remote", "set-url", "origin", join(box.root, "gone.git")]);
    const reading = await readLowestRecord({ cwd: box.work });
    expect(reading).toMatchObject({ ok: false, kind: "unreachable" });
    expect(reading).toHaveProperty("reason", expect.stringMatching(/\S/u));
  });

  it("对面不吭声：到时限就回来，判成 timeout，git 也收掉了，不留着占连接", async () => {
    expect(LOWEST_READ_TIMEOUT_MS).toBeGreaterThan(0);
    expect(LOWEST_READ_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
    const server = await startSilentServer();
    await git(box.work, ["remote", "set-url", "origin", `git://127.0.0.1:${String(server.port)}/hub.git`]);
    const reading = readLowestRecord({ cwd: box.work, timeoutMs: 1_500 });
    const socket = await server.firstConnection;
    const hungUp = new Promise<void>((resolveClose) => socket.on("close", () => { resolveClose(); }));
    expect(await reading).toMatchObject({ ok: false, kind: "timeout" });
    await hungUp;
  });
});

describe("标准 4：写记录", () => {
  it("没有记录时写进第一次实测；提交没有父提交，工作目录、暂存区、本地引用都没动", async () => {
    expect(await writeLowestRecord({ cwd: box.work, percentage: 3.2004 })).toEqual({ wrote: true, lowest: 3.2004 });
    expect(parseLowestRecord(await recordOnHub(box.hub))).toEqual({ ok: true, percentage: 3.2004 });
    expect(await git(box.hub, ["rev-list", "--count", RECORD_REF])).toBe("1");
    expect(await git(box.work, ["status", "--porcelain"])).toBe("");
    expect(await git(box.work, ["for-each-ref"])).toBe("");
  });

  it("比记录低才更新", async () => {
    await plantRecord(box.hub, recordText(3.2));
    expect(await writeLowestRecord({ cwd: box.work, percentage: 3.1 })).toEqual({ wrote: true, lowest: 3.1 });
    expect(parseLowestRecord(await recordOnHub(box.hub))).toEqual({ ok: true, percentage: 3.1 });
  });

  it("一样或更高不动：主干涨回去时记录不跟着涨", async () => {
    await plantRecord(box.hub, recordText(3.2));
    const before = await recordOid(box.hub);
    for (const percentage of [3.2, 3.6]) {
      expect(await writeLowestRecord({ cwd: box.work, percentage })).toEqual({ wrote: false, lowest: 3.2 });
    }
    expect(await recordOid(box.hub)).toBe(before);
  });

  it("记录写坏了：用这次的实测盖掉它，之后又读得到", async () => {
    await plantRecord(box.hub, "{percentage 3.2");
    expect(await writeLowestRecord({ cwd: box.work, percentage: 3.3 })).toEqual({ wrote: true, lowest: 3.3 });
    expect(await readLowestRecord({ cwd: box.work })).toEqual({ ok: true, percentage: 3.3 });
  });

  it("连不上就抛错，不当成「没有记录」、不装作写好了", async () => {
    await git(box.work, ["remote", "set-url", "origin", join(box.root, "gone.git")]);
    await expect(writeLowestRecord({ cwd: box.work, percentage: 3.1 })).rejects.toThrow(/\S/u);
  });
});

describe("标准 4：两次合入同时写，低的那个留下", () => {
  it.each([
    { name: "别人抢先写了更低的，我这个高的盖不掉它", start: 3.5, mine: 3.1, rival: 2.9, wrote: false },
    { name: "别人抢先写了高一点的，我这个低的最后还在", start: 3.5, mine: 2.9, rival: 3.1, wrote: true },
    { name: "本来没有记录，别人抢先写了更低的", start: null, mine: 3.1, rival: 2.9, wrote: false },
  ])("$name", async ({ start, mine, rival, wrote }) => {
    if (start !== null) await plantRecord(box.hub, recordText(start));
    await interposeRivalWrite(box, rival);
    expect(await writeLowestRecord({ cwd: box.work, percentage: mine })).toEqual({ wrote, lowest: 2.9 });
    expect(existsSync(join(box.root, "rival-written")), "另一次写入没插进来，这条没测到东西").toBe(true);
    expect(parseLowestRecord(await recordOnHub(box.hub))).toEqual({ ok: true, percentage: 2.9 });
  });
});

describe("标准 7：本机和 GitHub 上读法一样", () => {
  it("有没有 CI、GITHUB_ACTIONS、GITHUB_TOKEN，用默认读法算出来的结论和输出一字不差", async () => {
    await writeFileThreshold(box.work, 3.4);
    await plantRecord(box.hub, recordText(2.8));
    const runs: { readonly ok: boolean; readonly output: string }[] = [];
    for (const value of [undefined, "true"]) {
      for (const key of ["CI", "GITHUB_ACTIONS", "GITHUB_TOKEN"]) vi.stubEnv(key, value);
      let output = "";
      const write = (text: string): void => {
        output += text;
      };
      const { ok } = await runDupChecks({
        cwd: box.work,
        runner: () => ({ status: 0, measurement: { percentage: 3.35, sources: 10 } }),
        io: { writeStdout: write, writeStderr: write },
      });
      runs.push({ ok, output });
    }
    expect(runs[0]?.ok, runs[0]?.output).toBe(false);
    expect(runs[0]?.output).not.toContain("没读到");
    expect(runs[1]).toEqual(runs[0]);
  });
});

describe("夹具自己的隔离：测试里会真推送，不许把本机的真对话带给 git", () => {
  it("外面设了 CLAUDE_CONFIG_DIR、XDG_*，夹具和子命令起的 git 都收不到，HOME 是夹具自己的临时目录", async () => {
    const outside = join(box.root, "outside");
    for (const key of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
      vi.stubEnv(key, join(outside, key));
    }
    const inner = await createRecordHub();
    cleanups.push(() => { rmSync(inner.root, { recursive: true, force: true }); });
    const bin = join(inner.root, "bin");
    const seen = join(inner.root, "seen-env");
    await mkdir(bin);
    await writeExecutableScript(join(bin, "git"), `#!/bin/sh\nenv >> '${seen}'\n`);
    vi.stubEnv("PATH", [bin, process.env["PATH"] ?? ""].join(delimiter));
    await tryGit(inner.work, ["push"]);
    runShellLine("git push", inner.work);
    const lines = (await readFile(seen, "utf8")).split("\n");
    expect(lines.filter((line) => line === `HOME=${join(inner.root, "home")}`)).toHaveLength(2);
    expect(lines.filter((line) => line.startsWith("CLAUDE_CONFIG_DIR=") || line.includes(outside))).toEqual([]);
  });
});
