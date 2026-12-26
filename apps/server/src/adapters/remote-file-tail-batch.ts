import type { MachineCode } from "@orca-board/contract";
import type { HerdrClientPort } from "./herdr-types.ts";
import { RemoteMachineExecError, type PerMachineSerialQueue } from "./remote-file-slice-reader.ts";

/** Raw tail bytes one command may bring back; files past it report their stat only. */
const BATCH_MAX_TAIL_BYTES = 1024 * 1024;
/** Conversation page reads share the per-machine queue, so a stuck batch must give way soon. */
const BATCH_MAX_TIMEOUT_SECONDS = 5;

export interface FileFingerprint {
  readonly inode: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface TailBatchRequest {
  readonly filePath: string;
  /** `false`: only the stat is wanted. */
  readonly wantTail: boolean;
  /** Asks for this many bytes instead of the `maxTailBytes` of the whole batch. */
  readonly tailBytes?: number | undefined;
  /** What the caller already read; a file that still matches is answered with `same`. */
  readonly known: FileFingerprint | null;
}

export type TailBatchAnswer =
  | { readonly kind: "missing" }
  | { readonly kind: "same" }
  | { readonly kind: "failed" }
  /** `tail` is null when it was not wanted or did not fit in this command. */
  | { readonly kind: "changed"; readonly fingerprint: FileFingerprint; readonly tail: Buffer | null };

// Both scripts read two stdin lines per file ("<tail bytes, 0 for none> <inode> <size>
// <mtime ms>", then the path) and print one line per file, then END.
const BATCH_PY = [
  "import base64,os,stat,sys",
  "left=int(sys.argv[1])",
  "out=sys.stdout.buffer",
  "ls=sys.stdin.buffer.read().split(b'\\n')",
  "for i in range(0,len(ls)-1,2):",
  " cap,known=ls[i].split(b' ',1)",
  " try:",
  "  st=os.stat(ls[i+1])",
  "  if not stat.S_ISREG(st.st_mode):",
  "   out.write(b'MISSING\\n');continue",
  "  cur=b'%d:%d %d %d'%(st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns//1000000)",
  "  if cur==known:",
  "   out.write(b'SAME\\n');continue",
  "  n=min(int(cap),st.st_size);tail=b'-'",
  "  if cap!=b'0' and n<=left:",
  "   with open(ls[i+1],'rb') as f:",
  "    f.seek(st.st_size-n);tail=b'='+base64.b64encode(f.read(n))",
  "   left-=n",
  "  out.write(b'OK '+cur+b' '+tail+b'\\n')",
  " except (FileNotFoundError,NotADirectoryError): out.write(b'MISSING\\n')",
  " except OSError: out.write(b'ERR\\n')",
  "out.write(b'END\\n')",
].join("\n");

const BATCH_SHELL_DRIVER = (
  [
    "",
    "if command -v python3 >/dev/null 2>&1; then", // STOPGAP(#1706)
    '  exec python3 -c "$1" "$2"', // STOPGAP(#1706)
    "fi",
    "",
  ].join("\n") + `left="$2"
while read -r cap known && IFS= read -r p; do
  if [ ! -f "$p" ]; then echo MISSING; continue; fi
  if [ ! -r "$p" ]; then echo ERR; continue; fi
  meta=$(stat -c '%d:%i %s %Y' "$p" 2>/dev/null || stat -f '%d:%i %z %m' "$p" 2>/dev/null) || { echo ERR; continue; }
  set -- $meta
  cur="$1 $2 $(( $3 * 1000 ))"
  if [ "$cur" = "$known" ]; then echo SAME; continue; fi
  n="$cap"
  if [ "$2" -lt "$n" ]; then n="$2"; fi
  if [ "$cap" -gt 0 ] && [ "$n" -le "$left" ]; then
    left=$(( left - n ))
    echo "OK $cur =$(tail -c "$n" "$p" | base64 | tr -d '\\n')"
  else
    echo "OK $cur -"
  fi
done
echo END
`).trim();

function encodeRequests(requests: readonly TailBatchRequest[], maxTailBytes: number): string {
  const lines = requests.map(({ filePath, wantTail, tailBytes, known }) => {
    const fingerprint = known === null ? "- 0 0" : `${known.inode} ${String(known.sizeBytes)} ${String(known.mtimeMs)}`;
    return `${String(wantTail ? (tailBytes ?? maxTailBytes) : 0)} ${fingerprint}\n${filePath}\n`;
  });
  return Buffer.from(lines.join(""), "utf8").toString("base64");
}

function parseAnswer(line: string): TailBatchAnswer | null {
  if (line === "MISSING") return { kind: "missing" };
  if (line === "SAME") return { kind: "same" };
  if (line === "ERR") return { kind: "failed" };
  const [tag, inode = "", size = "", mtime = "", tail = ""] = line.split(" ");
  const sizeBytes = Number(size);
  const mtimeMs = Number(mtime);
  if (tag !== "OK" || inode === "" || tail === "" || !Number.isSafeInteger(sizeBytes) || !Number.isSafeInteger(mtimeMs)) {
    return null;
  }
  return {
    kind: "changed",
    fingerprint: { inode, sizeBytes, mtimeMs },
    tail: tail.startsWith("=") ? Buffer.from(tail.slice(1), "base64") : null,
  };
}

function parseAnswers(stdout: string, expected: number): readonly TailBatchAnswer[] | null {
  const lines = stdout.split("\n");
  if (lines[expected] !== "END") return null;
  const answers: TailBatchAnswer[] = [];
  for (const line of lines.slice(0, expected)) {
    const answer = parseAnswer(line);
    if (answer === null) return null;
    answers.push(answer);
  }
  return answers;
}

/** True when the read failed because the machine took too long, not because of what it answered. */
export function isRemoteReadTimeout(err: unknown): boolean {
  if (err instanceof RemoteMachineExecError) return err.timedOut;
  return err instanceof Error && err.message.startsWith("herdr RPC timeout");
}

/**
 * Checks many files on one machine with a single remote command and brings back the tail
 * of only those that changed. Earlier requests get their tail first. Answers line up with `requests`.
 */
export async function readRemoteFileTails(params: {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
  readonly machineName: string;
  readonly machineCode: MachineCode;
  readonly timeoutSeconds: number;
  readonly queue: PerMachineSerialQueue;
  readonly maxTailBytes: number;
  readonly requests: readonly TailBatchRequest[];
}): Promise<readonly TailBatchAnswer[]> {
  // The stdin format is line based and no file system takes a NUL: such a path counts as unread.
  const askable = params.requests.filter(({ filePath }) => !filePath.includes("\n") && !filePath.includes("\0"));
  const result = await params.queue.run(params.machineCode, () =>
    params.herdrClient.execOnMachine({
      machineName: params.machineName,
      machineCode: params.machineCode,
      channel: "conversation",
      argv: ["sh", "-c", BATCH_SHELL_DRIVER, "_", BATCH_PY, String(BATCH_MAX_TAIL_BYTES)],
      inputBase64: encodeRequests(askable, params.maxTailBytes),
      timeoutSeconds: Math.min(params.timeoutSeconds, BATCH_MAX_TIMEOUT_SECONDS),
    }));
  if (result.timed_out || result.code !== 0) {
    throw new RemoteMachineExecError(params.machineCode, "remote tail batch failed", result.timed_out);
  }
  const answers = parseAnswers(result.stdout.toString("utf8"), askable.length);
  if (answers === null) throw new RemoteMachineExecError(params.machineCode, "malformed remote tail batch output");
  const byPath = new Map(askable.map((request, index) => [request.filePath, answers[index]]));
  return params.requests.map((request) => byPath.get(request.filePath) ?? { kind: "failed" });
}
