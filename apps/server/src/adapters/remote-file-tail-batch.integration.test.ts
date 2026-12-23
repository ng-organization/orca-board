// #1356 一次远程命令查一批文件：有没有 python3，答的都一样；带回的结尾加起来有上限。
// 命令原样在本机跑；「没有 python3」用只放了几样基本工具的 PATH 来造。
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineCodeSchema } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "./herdr-types.ts";
import { PerMachineSerialQueue, RemoteMachineExecError } from "./remote-file-slice-reader.ts";
import { readRemoteFileTails, type TailBatchAnswer, type TailBatchRequest } from "./remote-file-tail-batch.ts";

const KIB = 1024;
const AT_S = 1_766_000_000;
let dir = "";

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "orca-tail-batch-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** 只有这几样工具、没有 python3 的 PATH。 */
function bareToolsPath(): string {
  const bin = mkdtempSync(join(dir, "bin-"));
  for (const tool of ["stat", "tail", "base64", "tr"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    symlinkSync(found, join(bin, tool));
  }
  return bin;
}

function ask(path: string | undefined, requests: readonly TailBatchRequest[], maxTailBytes: number, rewrite?: (r: HerdrExecResult) => HerdrExecResult) {
  const execOnMachine = (params: RemoteExecParams): Promise<HerdrExecResult> => {
    const done = spawnSync("/bin/sh", params.argv.slice(1), {
      env: { PATH: path }, input: Buffer.from(params.inputBase64 ?? "", "base64"), maxBuffer: 16 * KIB * KIB,
    });
    const result = fakeHcExecResult({ stdout: done.stdout, stderr: done.stderr, code: done.status });
    return Promise.resolve(rewrite?.(result) ?? result);
  };
  return readRemoteFileTails({
    herdrClient: { execOnMachine }, machineName: "box", machineCode: MachineCodeSchema.parse("m2"),
    timeoutSeconds: 5, queue: new PerMachineSerialQueue(), maxTailBytes, requests,
  });
}

function file(name: string, content: string | Buffer): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, content);
  utimesSync(filePath, AT_S, AT_S);
  return filePath;
}

const first = (filePath: string, wantTail = true): TailBatchRequest => ({ filePath, wantTail, known: null });
const kindsAndTails = (answers: readonly TailBatchAnswer[]) =>
  answers.map((a) => (a.kind === "changed" ? [a.fingerprint.sizeBytes, a.fingerprint.mtimeMs, a.tail?.toString("utf8") ?? null] : a.kind));

it.each(["有 python3", "没有 python3"])("%s：变了的带回结尾，没变的只说没变，没了的、只看时间的各答各的", async (machine) => {
  const path = machine === "有 python3" ? process.env["PATH"] : bareToolsPath();
  const odd = file(" 对话 it's \"$HOME\" .jsonl ", "0123456789");
  const empty = file("empty.jsonl", "");
  const asked = [first(odd), first(join(dir, "gone.jsonl")), first(dir), first(empty), first(odd.concat("x")), first(file("full.jsonl", "abc"), false)];
  const answers = await ask(path, asked, 4);
  expect(kindsAndTails(answers)).toEqual([
    [10, AT_S * 1_000, "6789"], "missing", "missing", [0, AT_S * 1_000, ""], "missing", [3, AT_S * 1_000, null],
  ]);

  const seen = answers[0];
  if (seen?.kind !== "changed") throw new Error("expected the first file to be read");
  const again: TailBatchRequest = { filePath: odd, wantTail: true, known: seen.fingerprint };
  expect(kindsAndTails(await ask(path, [again], 4))).toEqual(["same"]);
  appendFileSync(odd, "ab");
  utimesSync(odd, AT_S + 1, AT_S + 1);
  expect(kindsAndTails(await ask(path, [again], 4))).toEqual([[12, (AT_S + 1) * 1_000, "89ab"]]);
});

it.each(["有 python3", "没有 python3"])("%s：结尾加起来最多带回 1 MiB，装不下的只带回大小和时间", async (machine) => {
  const path = machine === "有 python3" ? process.env["PATH"] : bareToolsPath();
  const requests = [1, 2, 3].map((i) => first(file(`big-${String(i)}.jsonl`, Buffer.alloc(400 * KIB, "x"))));
  const answers = await ask(path, requests, 400 * KIB);
  expect(answers.map((a) => (a.kind === "changed" ? (a.tail?.length ?? null) : a.kind))).toEqual([400 * KIB, 400 * KIB, null]);
});

it.each(["有 python3", "没有 python3"])("%s：单独要更大末尾的那份多带，别的照整批的数带", async (machine) => {
  const path = machine === "有 python3" ? process.env["PATH"] : bareToolsPath();
  const [long, short, small] = [file("long.jsonl", "0123456789"), file("short.jsonl", "0123456789"), file("small.jsonl", "ab")];
  const answers = await ask(path, [{ ...first(long), tailBytes: 8 }, first(short), { ...first(small), tailBytes: 8 }], 4);
  expect(kindsAndTails(answers)).toEqual([[10, AT_S * 1_000, "23456789"], [10, AT_S * 1_000, "6789"], [2, AT_S * 1_000, "ab"]]);
});

it.each(["有 python3", "没有 python3"])("%s：要更大末尾的也算在 1 MiB 里：装不下的不带末尾，后面装得下的照带", async (machine) => {
  const path = machine === "有 python3" ? process.env["PATH"] : bareToolsPath();
  const big = (name: string) => file(name, Buffer.alloc(700 * KIB, "x"));
  const answers = await ask(path, [
    { ...first(big("a.jsonl")), tailBytes: 600 * KIB }, { ...first(big("b.jsonl")), tailBytes: 600 * KIB }, first(big("c.jsonl")),
  ], 16 * KIB);
  expect(answers.map((a) => (a.kind === "changed" ? (a.tail?.length ?? null) : a.kind))).toEqual([600 * KIB, null, 16 * KIB]);
});

it("输出被截断、命令失败：整批算没读到，不拿半截当真", async () => {
  const requests = [first(file("a.jsonl", "a")), first(file("b.jsonl", "b"))];
  const path = process.env["PATH"];
  await expect(ask(path, requests, 4, (r) => ({ ...r, stdout: r.stdout.subarray(0, -4) }))).rejects.toBeInstanceOf(RemoteMachineExecError);
  await expect(ask(path, requests, 4, (r) => ({ ...r, code: 1 }))).rejects.toBeInstanceOf(RemoteMachineExecError);
});

it.each([{ what: "换行", bad: "a\nb.jsonl" }, { what: "空字符", bad: "a\0b.jsonl" }])("三个文件，中间那个路径带$what：只有它算没读到，另两个各归各", async ({ bad }) => {
  const requests = [first(file("a.jsonl", "aa")), first(join(dir, bad)), first(file("c.jsonl", "ccc"))];
  const answers = await ask(process.env["PATH"], requests, 4);
  expect(kindsAndTails(answers)).toEqual([[2, AT_S * 1_000, "aa"], "failed", [3, AT_S * 1_000, "ccc"]]);
});
