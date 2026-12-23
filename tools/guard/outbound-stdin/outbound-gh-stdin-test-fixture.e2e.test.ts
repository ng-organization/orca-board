// 守住夹具本身：每次运行只收自己的账，别的运行还没退、已经记了账，也混不进来（#1438）。
// 不撞时间：先来的那次停在「假 gh 记了账、还没收账」，等放行才退。
import { execFile } from "node:child_process";
import { access, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CLEAN_INPUT, callsAsText, createGhStdinFixture, type GhStdinFixture } from "./outbound-gh-stdin-test-fixture.ts";

const HELD_ARGS = ["issue", "comment", "1", "--body-file", "-", "--edit-last"];
const OTHER_ARGS = ["issue", "comment", "2", "--body-file", "-"];

/** 记完账留个记号，然后停在命名管道上等放行。管道读写都开着，打开时不用等对面；测试进程没了、没人放行，也最多等 30 秒就退。 */
const HOLD_SCRIPT = 'if [ "${!#}" = --edit-last ]; then : > recorded; read -r -t 30 _ <> release; fi';

let fx: GhStdinFixture;
let release: FileHandle;

beforeAll(async () => {
  fx = await createGhStdinFixture({ afterRecordScript: HOLD_SCRIPT });
  const releasePipe = join(fx.tempDir, "release");
  await promisify(execFile)("mkfifo", [releasePipe]);
  // 读写都开着，打开时不用等对面。
  release = await open(releasePipe, "r+");
});

afterAll(async () => {
  await release.close();
  await fx.cleanup();
});

it("一次运行记了账还没收，另一次运行收账时只看到自己的", async () => {
  const heldRun = fx.run(HELD_ARGS, "先来的内容\n", "管道");
  await vi.waitFor(() => access(join(fx.tempDir, "recorded")), { timeout: 15_000 });

  const other = await fx.run(OTHER_ARGS, CLEAN_INPUT, "管道");
  expect({ code: other.code, calls: callsAsText(other) }).toEqual({ code: 0, calls: [{ args: OTHER_ARGS, stdin: CLEAN_INPUT }] });

  await release.write("\n");
  const held = await heldRun;
  expect({ code: held.code, calls: callsAsText(held) }).toEqual({ code: 0, calls: [{ args: HELD_ARGS, stdin: "先来的内容\n" }] });
});
