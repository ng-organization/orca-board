import type { MachineCode } from "@orca-board/contract";
import type { HerdrClientPort } from "./herdr-types.ts";
import type {
  FileRangeResult,
  FileSliceReaderPort,
  FileStatResult,
} from "./local-file-slice-reader.ts";

/**
 * Maximum raw bytes fetched per remote `machine.exec` read so base64 output
 * stays well below herdr-core's 8 MiB stdout ceiling even on 400+ MiB files.
 */
const REMOTE_SLICE_MAX_BYTES = 2 * 1024 * 1024;

export class RemoteMachineExecError extends Error {
  readonly machineCode: MachineCode;
  readonly timedOut: boolean;

  constructor(machineCode: MachineCode, message: string, timedOut = false) {
    super(message);
    this.name = "RemoteMachineExecError";
    this.machineCode = machineCode;
    this.timedOut = timedOut;
  }
}

/**
 * Serializes all remote conversation `machine.exec` calls per machine so at
 * most one read/locate runs at a time on any remote host (ADR 0015).
 */
export class PerMachineSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(machineKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(machineKey) ?? Promise.resolve();
    let releaseNext: () => void = () => undefined;
    const gate = new Promise<void>((resolveGate) => {
      releaseNext = resolveGate;
    });
    const nextTail = prev.then(() => gate);
    this.tails.set(machineKey, nextTail);
    await prev;
    try {
      return await task();
    } finally {
      releaseNext();
      if (this.tails.get(machineKey) === nextTail) {
        this.tails.delete(machineKey);
      }
    }
  }
}

export const REMOTE_READ_PY = [
  "import os,stat,sys",
  "p,mode,arg1,arg2=sys.argv[1],sys.argv[2],sys.argv[3],int(sys.argv[4])",
  "if mode=='safe_read':",
  " try:",
  "  lst=os.lstat(p)",
  "  if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):",
  "   sys.stdout.buffer.write(b'MISSING\\n');sys.exit(0)",
  "  rr=os.path.realpath(arg1);rf=os.path.realpath(p)",
  "  if os.path.commonpath([rr,rf])!=rr or rf==rr:",
  "   sys.stdout.buffer.write(b'MISSING\\n');sys.exit(0)",
  "  st=os.stat(rf)",
  " except OSError:",
  "  sys.stdout.buffer.write(b'MISSING\\n');sys.exit(0)",
  " sz=st.st_size;ino=f'{st.st_dev}:{st.st_ino}';mt=int(st.st_mtime*1000);cnt=min(arg2,sz)",
  " sys.stdout.buffer.write(f'OK {ino} {sz} {mt} 0\\n'.encode())",
  " if cnt>0:",
  "  with open(rf,'rb') as f: sys.stdout.buffer.write(f.read(cnt))",
  " sys.exit(0)",
  "try:",
  " st=os.stat(p)",
  "except FileNotFoundError:",
  " sys.stdout.buffer.write(b'MISSING\\n');sys.exit(0)",
  "sz=st.st_size;ino=f'{st.st_dev}:{st.st_ino}';mt=int(st.st_mtime*1000)",
  "if mode=='stat':",
  " sys.stdout.buffer.write(f'OK {ino} {sz} {mt} 0\\n'.encode());sys.exit(0)",
  "off=max(0,sz-arg2) if mode=='tail' else max(0,min(sz,int(arg1)))",
  "cnt=min(arg2,max(0,sz-off))",
  "sys.stdout.buffer.write(f'OK {ino} {sz} {mt} {off}\\n'.encode())",
  "if cnt>0:",
  " with open(p,'rb') as f:",
  "  f.seek(off)",
  "  rem=cnt",
  "  while rem>0:",
  "   b=f.read(min(rem,65536))",
  "   if not b: break",
  "   sys.stdout.buffer.write(b);rem-=len(b)",
].join("\n");

export const REMOTE_SHELL_DRIVER = (
  [
    "",
    "if command -v python3 >/dev/null 2>&1; then", // STOPGAP(#1706)
    '  exec python3 -c "$1" "$2" "$3" "$4" "$5"', // STOPGAP(#1706)
    "fi",
    "",
  ].join("\n") + `p="$2"; mode="$3"; off="$4"; maxb="$5"
if [ "$mode" = "safe_read" ]; then
  if [ -L "$p" ] || [ ! -f "$p" ]; then printf 'MISSING\\n'; exit 0; fi
  rr=$(cd -P -- "$off" 2>/dev/null && pwd -P) || { printf 'MISSING\\n'; exit 0; }
  fd=$(cd -P -- "$(dirname -- "$p")" 2>/dev/null && pwd -P) || { printf 'MISSING\\n'; exit 0; }
  rf="$fd/$(basename -- "$p")"
  case "$rf" in "$rr"/*) ;; *) printf 'MISSING\\n'; exit 0;; esac
  off=0
fi
if [ ! -e "$p" ]; then
  printf 'MISSING\\n'
  exit 0
fi
if stat -c '%d:%i %s %Y' "$p" >/dev/null 2>&1; then
  meta=$(stat -c '%d:%i %s %Y' "$p")
else
  meta=$(stat -f '%d:%i %z %m' "$p")
fi
ino=$(printf '%s' "$meta" | awk '{print $1}')
sz=$(printf '%s' "$meta" | awk '{print $2}')
mt=$(( $(printf '%s' "$meta" | awk '{print $3}') * 1000 ))
if [ "$mode" = "stat" ]; then
  printf 'OK %s %s %s 0\\n' "$ino" "$sz" "$mt"
  exit 0
fi
if [ "$mode" = "tail" ]; then
  if [ "$sz" -gt "$maxb" ]; then off=$(( sz - maxb )); else off=0; fi
fi
if [ "$off" -gt "$sz" ]; then off="$sz"; fi
printf 'OK %s %s %s %s\\n' "$ino" "$sz" "$mt" "$off"
if [ "$maxb" -gt 0 ] && [ "$off" -lt "$sz" ]; then
  tail -c +$(( off + 1 )) "$p" | head -c "$maxb"
fi
`).trim();

interface ParsedRemotePayload {
  readonly exists: boolean;
  readonly inode: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly offsetBytes: number;
  readonly bytes: Buffer;
}

function parseRemoteStdoutBuffer(raw: Buffer): ParsedRemotePayload {
  const nlIdx = raw.indexOf(0x0a);
  if (nlIdx < 0) {
    throw new Error("Malformed remote slice header (missing newline)");
  }
  const header = raw.subarray(0, nlIdx).toString("utf8").trim();
  if (header === "MISSING") {
    return {
      exists: false,
      inode: "",
      sizeBytes: 0,
      mtimeMs: 0,
      offsetBytes: 0,
      bytes: Buffer.alloc(0),
    };
  }
  const parts = header.split(" ");
  if (parts.length !== 5 || parts[0] !== "OK") {
    throw new Error(`Malformed remote slice header: ${header.slice(0, 60)}`);
  }
  const inode = parts[1] ?? "";
  const sizeBytes = Number.parseInt(parts[2] ?? "", 10);
  const mtimeMs = Number.parseInt(parts[3] ?? "", 10);
  const offsetBytes = Number.parseInt(parts[4] ?? "", 10);
  if (
    inode.length === 0 ||
    !Number.isSafeInteger(sizeBytes) ||
    !Number.isSafeInteger(mtimeMs) ||
    !Number.isSafeInteger(offsetBytes)
  ) {
    throw new Error("Malformed numeric fields in remote slice header");
  }
  return {
    exists: true,
    inode,
    sizeBytes,
    mtimeMs,
    offsetBytes,
    bytes: raw.subarray(nlIdx + 1),
  };
}

export interface RemoteFileSliceReaderOptions {
  readonly herdrClient: HerdrClientPort;
  readonly machineName: string;
  readonly machineCode: MachineCode;
  readonly timeoutSeconds: number;
  readonly queue: PerMachineSerialQueue;
}

async function execRemoteSlice(
  options: RemoteFileSliceReaderOptions,
  mode: "stat" | "range" | "tail" | "safe_read",
  filePath: string,
  arg1: string | number,
  maxBytes: number,
): Promise<ParsedRemotePayload> {
  const cappedMax = Math.min(REMOTE_SLICE_MAX_BYTES, Math.max(0, Math.floor(maxBytes)));
  const serializedArg1 = typeof arg1 === "number" ? String(Math.max(0, Math.floor(arg1))) : arg1;
  return options.queue.run(options.machineCode, async () => {
    let res;
    try {
      res = await options.herdrClient.execOnMachine({
        machineName: options.machineName,
        machineCode: options.machineCode,
        channel: "conversation",
        argv: [
          "sh", "-c", REMOTE_SHELL_DRIVER, "_",
          REMOTE_READ_PY, filePath, mode, serializedArg1, String(cappedMax),
        ],
        timeoutSeconds: options.timeoutSeconds,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new RemoteMachineExecError(options.machineCode, msg);
    }
    if (res.timed_out || res.code !== 0) {
      throw new RemoteMachineExecError(
        options.machineCode,
        `remote slice exec failed (code=${String(res.code ?? "null")} timedOut=${String(res.timed_out)})`,
        res.timed_out,
      );
    }
    return parseRemoteStdoutBuffer(res.stdout);
  });
}

export function createRemoteFileSliceReader(
  options: RemoteFileSliceReaderOptions,
): FileSliceReaderPort {
  return {
    async statFile(filePath: string): Promise<FileStatResult> {
      const parsed = await execRemoteSlice(options, "stat", filePath, 0, 0);
      return {
        exists: parsed.exists,
        inode: parsed.inode,
        sizeBytes: parsed.sizeBytes,
        mtimeMs: parsed.mtimeMs,
      };
    },
    async readRange(filePath: string, offsetBytes: number, maxBytes: number): Promise<FileRangeResult> {
      const parsed = await execRemoteSlice(options, "range", filePath, offsetBytes, maxBytes);
      return {
        exists: parsed.exists,
        inode: parsed.inode,
        sizeBytes: parsed.sizeBytes,
        offsetBytes: parsed.offsetBytes,
        bytes: parsed.bytes,
      };
    },
    async readTail(filePath: string, maxBytes: number): Promise<FileRangeResult> {
      const parsed = await execRemoteSlice(options, "tail", filePath, 0, maxBytes);
      return {
        exists: parsed.exists,
        inode: parsed.inode,
        sizeBytes: parsed.sizeBytes,
        offsetBytes: parsed.offsetBytes,
        bytes: parsed.bytes,
      };
    },
    async readSafeContainedFile(
      filePath: string,
      allowedRootDir: string,
      maxBytes: number,
    ): Promise<Buffer | null> {
      const parsed = await execRemoteSlice(options, "safe_read", filePath, allowedRootDir, maxBytes);
      return parsed.exists ? parsed.bytes : null;
    },
  };
}
