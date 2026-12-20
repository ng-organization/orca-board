// #946 回归守卫（静态，不起子进程）：board-live-update-machine-poll.e2e.test.ts 在 CI 偶发红在
// board.e2e.test.ts:262 —— `expected '' to be 'isolated-board-e2e-57'`，随后两条断言连锁报 0。
// 根因：server 启动时 `dispatchObserver` 异步触发 `workGroupService.handleHerdrSnapshot` -> `getDoc()`
// 拉起第 3 个假 herdr-core 子进程（doc 连接）；而假脚本启动即直接 `writeFileSync(sessionDumpFile, ...)`，
// 底层以 `O_TRUNC` 先把文件截成 0 字节再写入，正好撞上主线程 `readFileSync(sessionDumpFile, "utf8")` 就读到 `""`。
// 同一类问题也出现在 `board.e2e.test.ts` 的 `pidFile`、`testing/fake-herdr-relay.ts` 的 `envDumpFile`
// 和 `segment5.e2e.test.ts` 的 `sessionDumpFile`。
// 这里守三条：
//   AC-1 三处假 herdr-core 写入 dump / pid 文件都必须先写临时文件再 `renameSync` 整份替换，不再直接 `writeFileSync`；
//   AC-2 `board.e2e.test.ts` 和 `board-live-update-machine-poll.e2e.test.ts` 原有断言都在，不放宽时限、不开重试、不跳过。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");

const readSrc = (rel: string): string => readFileSync(resolve(SERVER_SRC_DIR, rel), "utf8");

describe("#946 假 herdr-core 的 env/pid dump 文件必须原子替换（writeFileSync 临时文件 + renameSync）", () => {
  it("board.e2e.test.ts 写 sessionDumpFile 和 pidFile 不直接 writeFileSync，走临时文件 + renameSync", () => {
    const src = readSrc("board.e2e.test.ts");
    expect(src, "不得直接 writeFileSync 到 sessionDumpFile").not.toMatch(/\bwriteFileSync\s*\([^)]*sessionDumpFile/u);
    expect(src, "不得直接 writeFileSync 到 pidFile").not.toMatch(/\bwriteFileSync\s*\([^)]*pidFile/u);
    expect(src, "必须引入并使用 renameSync 原子替换").toMatch(/\brenameSync\s*\(/u);
    expect(src, "sessionDumpFile 仍须通过原子写函数写入").toMatch(/\bwriteFileAtomic\s*\(\s*\$\{JSON\.stringify\(params\.sessionDumpFile\)\}/u);
    expect(src, "pidFile 仍须通过原子写函数写入").toMatch(/\bwriteFileAtomic\s*\(\s*pidFile\b/u);
  });

  it("testing/fake-herdr-relay.ts 写 envDumpFile 不直接 writeFileSync，走临时文件 + renameSync", () => {
    const src = readSrc("testing/fake-herdr-relay.ts");
    expect(src, "不得直接 writeFileSync 到 envDumpFile").not.toMatch(/\bwriteFileSync\s*\([^)]*options\.envDumpFile/u);
    expect(src, "必须引入并使用 renameSync 原子替换").toMatch(/\brenameSync\s*\(/u);
    expect(src, "envDumpFile 必须作为 renameSync 目标").toMatch(/renameSync\s*\(\s*\w+\s*,\s*\$\{targetLiteral\}\s*\)/u);
  });

  it("segment5.e2e.test.ts 写 sessionDumpFile 不直接 writeFileSync，走临时文件 + renameSync", () => {
    const src = readSrc("segment5.e2e.test.ts");
    expect(src, "不得直接 writeFileSync 到 sessionDumpFile").not.toMatch(/\bwriteFileSync\s*\([^)]*sessionDumpFile/u);
    expect(src, "必须引入并使用 renameSync 原子替换").toMatch(/\brenameSync\s*\(/u);
    expect(src, "sessionDumpFile 仍须通过原子写函数写入").toMatch(/\bwriteFileAtomic\s*\(\s*\$\{JSON\.stringify\(sessionDumpFile\)\}/u);
  });

  it("board.e2e.test.ts 与 board-live-update-machine-poll.e2e.test.ts 保留原有断言，不加 retry / skip / 超时放宽", () => {
    const boardSrc = readSrc("board.e2e.test.ts");
    const pollSrc = readSrc("testing/board-live-update-machine-poll.e2e.test.ts");
    expect(boardSrc).toContain('expect(readFileSync(sessionDumpFile, "utf8")).toBe("isolated-board-e2e-57")');
    expect(pollSrc).toContain("expect(pollsAheadOfSignal");
    expect(pollSrc).toContain("expect(reports.length");
    for (const [name, src] of [
      ["board.e2e.test.ts", boardSrc],
      ["testing/board-live-update-machine-poll.e2e.test.ts", pollSrc],
    ] as const) {
      expect(src, `${name} 不得出现 retry`).not.toMatch(/\bretry\b/u);
      expect(src, `${name} 不得出现 testTimeout / hookTimeout`).not.toMatch(/\b(?:testTimeout|hookTimeout|teardownTimeout)\b/u);
      expect(src, `${name} 不得出现 .skip / .only / .todo / .fails`).not.toMatch(/\.(?:skip|only|todo|fails|skipIf|runIf)\b/u);
    }
  });
});
