import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

// 打开的文件数用光时 git 起不来，子进程连输出管道都没有。要在别的进程里试：本进程里用光会拖垮别的用例。

const execFileAsync = promisify(execFile);
const OutcomeSchema = z.object({ ok: z.boolean(), kind: z.string(), reason: z.string() });
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("出错分类｜打开的文件数用光、git 起不来：照旧归暂时查不到，进程不崩", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-git-emfile-"));
  tempDirs.push(dir);
  const script = join(dir, "run.mjs");
  writeFileSync(script, [
    'import { openSync } from "node:fs";',
    `const { defaultRunLocalGit } = await import(${JSON.stringify(new URL("./project-resolver-runner.ts", import.meta.url).href)});`,
    'try { for (;;) openSync("/dev/null", "r"); } catch (err) { if (err.code !== "EMFILE") throw err; }',
    'process.stdout.write(JSON.stringify(await defaultRunLocalGit("/", ["--version"])));',
  ].join("\n"), "utf8");

  const { stdout } = await execFileAsync("/bin/sh", ["-c", 'ulimit -n 64 && exec "$0" "$1"', process.execPath, script]);

  expect(parseJson(stdout, OutcomeSchema)).toMatchObject({ ok: false, kind: "transient", reason: "local_git_error_EMFILE" });
});
