import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineCodeSchema } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPlainFolderArchive, type MachineFolder } from "./plain-folder-archive.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const M2 = MachineCodeSchema.parse("m2");
const folder = (cwd: string): MachineFolder => ({ machineCode: M2, cwd });

let dir = "";
let nowMs = 0;
const warn = vi.fn();
const open = (name = "plain.json") => createPlainFolderArchive(join(dir, name), { warn }, () => nowMs);
const cwdsOf = (archive: ReturnType<typeof open>): string[] => archive.list().map(({ cwd }) => cwd);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orca-plain-folders-"));
  nowMs = Date.parse("2026-12-20T00:00:00Z");
  warn.mockClear();
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it("存了重开还在，删了重开就没有；文件只有自己能读，不留临时文件", () => {
  const archive = open();
  for (const cwd of ["/a", "/b"]) archive.add(folder(cwd));
  archive.remove(folder("/a"));
  expect(cwdsOf(open())).toEqual(["/b"]);
  expect(open().has(folder("/b"))).toBe(true);
  expect(statSync(join(dir, "plain.json")).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(["plain.json"]);
  expect(warn).not.toHaveBeenCalled();
});

it("一天内再核到同一个目录不重写；30 天没核到的丢掉；最多留 500 个，先丢最久没核的", () => {
  const archive = open();
  archive.add(folder("/a"));
  const written = readFileSync(join(dir, "plain.json"), "utf8");
  nowMs += DAY_MS / 2;
  archive.add(folder("/a"));
  expect(readFileSync(join(dir, "plain.json"), "utf8")).toBe(written);
  nowMs += DAY_MS;
  for (let n = 0; n < 500; n += 1) archive.add(folder(`/n${String(n)}`));
  expect(archive.list()).toHaveLength(500);
  expect(open().has(folder("/a"))).toBe(false);
  nowMs += 31 * DAY_MS;
  expect(cwdsOf(open())).toEqual([]);
});

it("文件坏了当没存，记一次日志；写不进去也只记日志", () => {
  writeFileSync(join(dir, "plain.json"), "{ not json");
  expect(cwdsOf(open())).toEqual([]);
  expect(warn).toHaveBeenCalledExactlyOnceWith("plain_folder_archive_error", { op: "read", errorCode: "UNKNOWN" });
  writeFileSync(join(dir, "file"), "");
  const blocked = open("file/plain.json");
  warn.mockClear();
  blocked.add(folder("/a"));
  expect(blocked.has(folder("/a"))).toBe(true);
  expect(warn).toHaveBeenCalledExactlyOnceWith("plain_folder_archive_error", { op: "write", errorCode: "EEXIST" });
});
