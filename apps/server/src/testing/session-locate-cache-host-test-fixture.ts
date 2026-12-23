// #1036 验收测试夹具（主机一侧）：假的本机进程探测器（LocalProcessProbe）和读对话文件用的读取器。
// - 进程表、每个进程打开的文件由测试随时改；探测器记下「列进程」（listProcesses）和「查打开文件」（listOpenFiles）各被调了几次。
// - 会话文件（<claudeHome>/sessions/<pid>.json）、对话文件、agy 的 presence/<编号>.lock 都真写在临时目录里；
//   探测器的读文件 / 查文件在不在 / 列目录和对话文件读取器都用同步文件调用，包成已完成的 Promise，假时钟推进时不用等真 I/O。
// - 用到的进程号由测试给：活着的 AI 进程用当前测试进程、它的父进程或测试自己起的子进程这类真活着的进程号，
//   这样实现不管是查假进程表、读会话文件 / 锁文件，还是直接问系统进程在不在，看到的都一致。
// - LocalProcessProbe 以后新加的方法沿用真实现（见 createProbe 里先展开真探测器）；
//   但列进程只认 listProcesses：若改成另起一个只列子树的方法，本夹具要把它接到同一张假进程表并计入「列进程」次数。
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FileRangeResult, FileSliceReaderPort, FileStatResult } from "../adapters/local-file-slice-reader.ts";
import { createLocalProcessProbe, type LocalProcessProbe, type LocalProcessStatus, type ProcessNodeInfo } from "../adapters/process-tree.ts";

export interface HostProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  readonly argv: readonly string[];
  readonly claudeConfigDir?: string | null;
}

export interface ProbeCounts {
  readonly listProcesses: number;
  readonly listOpenFiles: number;
}

const MISSING_STAT: FileStatResult = { exists: false, inode: "", sizeBytes: 0, mtimeMs: 0 };

function isMissingPathError(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");
}

function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (err: unknown) {
    if (isMissingPathError(err)) return null;
    throw err;
  }
}

function listDirOrEmpty(path: string): readonly string[] {
  try {
    return readdirSync(path);
  } catch (err: unknown) {
    if (isMissingPathError(err)) return [];
    throw err;
  }
}

function missingRange(): FileRangeResult {
  return { exists: false, inode: "", sizeBytes: 0, offsetBytes: 0, bytes: Buffer.alloc(0) };
}

/** 同步读一段字节：和本机读取器同样的返回形状（inode 取 设备号:节点号，读不到的文件 exists=false）。 */
function readBytesSync(path: string, computeOffset: (sizeBytes: number) => number, maxBytes: number): FileRangeResult {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err: unknown) {
    if (isMissingPathError(err)) return missingRange();
    throw err;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    const sizeBytes = Number(info.size);
    const offsetBytes = Math.max(0, Math.min(sizeBytes, Math.floor(computeOffset(sizeBytes))));
    const toRead = Math.min(Math.max(0, Math.floor(maxBytes)), sizeBytes - offsetBytes);
    const buffer = Buffer.alloc(toRead);
    const bytesRead = toRead > 0 ? readSync(fd, buffer, 0, toRead, offsetBytes) : 0;
    return { exists: true, inode: `${String(info.dev)}:${String(info.ino)}`, sizeBytes, offsetBytes, bytes: buffer.subarray(0, bytesRead) };
  } finally {
    closeSync(fd);
  }
}

function statSyncOrMissing(path: string): FileStatResult {
  try {
    const info = statSync(path, { bigint: true });
    return { exists: true, inode: `${String(info.dev)}:${String(info.ino)}`, sizeBytes: Number(info.size), mtimeMs: Number(info.mtimeMs) };
  } catch (err: unknown) {
    if (isMissingPathError(err)) return MISSING_STAT;
    throw err;
  }
}

export class FakeHost {
  private readonly processes = new Map<number, HostProcess>();
  private readonly openFiles = new Map<number, readonly string[]>();
  private listProcessesCalls = 0;
  private listOpenFilesCalls = 0;

  counts(): ProbeCounts {
    return { listProcesses: this.listProcessesCalls, listOpenFiles: this.listOpenFilesCalls };
  }

  addProcess(proc: HostProcess, openFiles: readonly string[] = []): void {
    this.processes.set(proc.pid, proc);
    this.openFiles.set(proc.pid, openFiles);
  }

  removeProcess(pid: number): void {
    this.processes.delete(pid);
    this.openFiles.delete(pid);
  }

  setOpenFiles(pid: number, files: readonly string[]): void {
    this.openFiles.set(pid, files);
  }

  writeFile(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
  }

  appendFile(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, text, "utf8");
  }

  removeFile(path: string): void {
    rmSync(path, { force: true });
  }

  /** 发话前查进程活不活用的替身：以假进程表为准（表里有就是活着，名字和参数取表里的）。 */
  inspectProcess(pid: number): Promise<LocalProcessStatus> {
    const proc = this.processes.get(pid);
    return Promise.resolve(proc === undefined ? { alive: false, comm: null, argv: [] } : { alive: true, comm: proc.comm, argv: [...proc.argv] });
  }

  createProbe(): LocalProcessProbe {
    const fakes: Pick<LocalProcessProbe, "listProcesses" | "listOpenFiles" | "readFileText" | "fileExists" | "listDirEntries" | "readClaudeConfigDir"> = {
      listProcesses: (): Promise<readonly ProcessNodeInfo[]> => {
        this.listProcessesCalls += 1;
        return Promise.resolve([...this.processes.values()].map((p) => ({ pid: p.pid, ppid: p.ppid, startTimeTicks: null, comm: p.comm })));
      },
      listOpenFiles: (pid: number): Promise<readonly string[]> => {
        this.listOpenFilesCalls += 1;
        return Promise.resolve(this.openFiles.get(pid) ?? []);
      },
      readFileText: (path: string): Promise<string | null> => Promise.resolve(readTextOrNull(path)),
      fileExists: (path: string): Promise<boolean> => Promise.resolve(existsSync(path)),
      listDirEntries: (path: string): Promise<readonly string[]> => Promise.resolve(listDirOrEmpty(path)),
      readClaudeConfigDir: (pid: number): Promise<string | null> => Promise.resolve(this.processes.get(pid)?.claudeConfigDir ?? null),
    };
    return { ...createLocalProcessProbe(), ...fakes };
  }

  createFileReader(): FileSliceReaderPort {
    return {
      statFile: (path) => Promise.resolve(statSyncOrMissing(path)),
      readRange: (path, offsetBytes, maxBytes) => Promise.resolve(readBytesSync(path, () => offsetBytes, maxBytes)),
      readTail: (path, maxBytes) => Promise.resolve(readBytesSync(path, (size) => size - maxBytes, maxBytes)),
    };
  }
}
