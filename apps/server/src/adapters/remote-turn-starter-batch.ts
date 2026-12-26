import type { MachineCode } from "@orca-board/contract";
import { LOCAL_TURN_STARTER_MAX_BYTES, parseLineStarter, type TurnStarter } from "./claude-turn-starter.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import type { FileFingerprint } from "./remote-file-tail-batch.ts";

export const REMOTE_TURN_STARTER_BATCH_SIZE = 4;
const REMOTE_TURN_STARTER_MAX_CANDIDATES = 16;
const REMOTE_TURN_STARTER_MAX_LINE_BYTES = 64 * 1024;
const REMOTE_TURN_STARTER_MAX_AI_BYTES = 64 * 1024;
const STARTER_MAX_TIMEOUT_SECONDS = 5;

export interface RemoteTurnStarterRequest {
  readonly filePath: string;
}

export type RemoteTurnStarterAnswer =
  | { readonly kind: "invalid" }
  | { readonly kind: "no_py" }
  | { readonly kind: "ok"; readonly fingerprint: FileFingerprint; readonly starter: TurnStarter };

const STARTER_PY = [
  "import base64,json,os,stat,sys",
  "max_scan=int(sys.argv[1])",
  "max_cands=int(sys.argv[2])",
  "max_line=int(sys.argv[3])",
  "max_ai=int(sys.argv[4])",
  "out=sys.stdout.buffer",
  "def strip_images(content):",
  " if not isinstance(content,list): return False",
  " changed=False",
  " for item in content:",
  "  if not isinstance(item,dict) or item.get('type')!='image': continue",
  "  src=item.get('source')",
  "  if isinstance(src,dict) and isinstance(src.get('data'),str) and src['data']:",
  "   src['data']='';changed=True",
  "  if isinstance(item.get('data'),str) and item['data']:",
  "   item['data']='';changed=True",
  " return changed",
  "def dump_obj(obj):",
  " try:",
  "  return json.dumps(obj,ensure_ascii=False,separators=(',',':')).encode('utf-8')",
  " except UnicodeEncodeError:",
  "  return json.dumps(obj,separators=(',',':')).encode('ascii')",
  "def screen_line(line):",
  " if not line.startswith(b'{'): return None",
  " try:",
  "  obj=json.loads(line)",
  " except Exception:",
  "  return line",
  " if not isinstance(obj,dict): return line",
  " if obj.get('isMeta') is True or obj.get('isSidechain') is True or obj.get('isCompactSummary') is True:",
  "  return None",
  " t=obj.get('type')",
  " if t=='user':",
  "  msg=obj.get('message')",
  "  content=msg['content'] if isinstance(msg,dict) and 'content' in msg else obj.get('content')",
  "  if isinstance(content,list) and len(content)>0 and all(isinstance(x,dict) and x.get('type')=='tool_result' for x in content):",
  "   return None",
  "  if strip_images(content):",
  "   return dump_obj(obj)",
  "  return line",
  " if t=='attachment':",
  "  att=obj.get('attachment')",
  "  if isinstance(att,dict) and att.get('type')=='queued_command':",
  "   if strip_images(att.get('prompt')):",
  "    return dump_obj(obj)",
  "   return line",
  "  return None",
  " if isinstance(t,str): return None",
  " return line",
  "ls=sys.stdin.buffer.read().split(b'\\n')",
  "for p in ls[:-1]:",
  " try:",
  "  st1=os.stat(p)",
  "  if not stat.S_ISREG(st1.st_mode):",
  "   out.write(b'ERR\\n');continue",
  "  n=min(st1.st_size,max_scan)",
  "  off=st1.st_size-n",
  "  with open(p,'rb') as f:",
  "   if off>0: f.seek(off)",
  "   raw=f.read(n)",
  "   st2=os.fstat(f.fileno())",
  "  if len(raw)<n or st2.st_dev!=st1.st_dev or st2.st_ino!=st1.st_ino or st2.st_size<st1.st_size:",
  "   out.write(b'ERR\\n');continue",
  " except OSError:",
  "  out.write(b'ERR\\n');continue",
  " cur=b'%d:%d %d %d'%(st1.st_dev,st1.st_ino,st1.st_size,st1.st_mtime_ns//1000000)",
  " if off>0:",
  "  nl=raw.find(b'\\n')",
  "  lines=[] if nl==-1 else raw[nl+1:].split(b'\\n')",
  " else:",
  "  lines=raw.split(b'\\n')",
  " cands=[];total=0;too_big=False",
  " for i in range(len(lines)-1,-1,-1):",
  "  line=lines[i].strip()",
  "  if not line: continue",
  "  cand=screen_line(line)",
  "  if cand is None: continue",
  "  if len(cand)>max_line or total+len(cand)>max_ai:",
  "   if not cands: too_big=True",
  "   break",
  "  cands.append(cand);total+=len(cand)",
  "  if len(cands)>=max_cands: break",
  " if too_big:",
  "  out.write(b'TOO_BIG '+cur+b'\\n')",
  " elif not cands:",
  "  out.write(b'OK '+cur+b' 0\\n')",
  " else:",
  "  out.write(b'OK '+cur+b' %d '%len(cands)+b' '.join(base64.b64encode(c) for c in cands)+b'\\n')",
  "out.write(b'END\\n')",
].join("\n");

const STARTER_SHELL_DRIVER = [
  "if command -v python3 >/dev/null 2>&1; then", // STOPGAP(#1706)
  '  exec python3 -c "$1" "$2" "$3" "$4" "$5"', // STOPGAP(#1706)
  "fi",
  "echo NO_PY",
  "echo END",
].join("\n");

function encodePaths(requests: readonly RemoteTurnStarterRequest[]): string {
  return Buffer.from(requests.map(({ filePath }) => `${filePath}\n`).join(""), "utf8").toString("base64");
}

function parseFingerprint(inode: string, size: string, mtime: string): FileFingerprint | null {
  const sizeBytes = Number(size);
  const mtimeMs = Number(mtime);
  if (inode === "" || !Number.isSafeInteger(sizeBytes) || !Number.isSafeInteger(mtimeMs)) return null;
  return { inode, sizeBytes, mtimeMs };
}

function parseStarterLine(line: string): RemoteTurnStarterAnswer | null {
  if (line === "ERR") return { kind: "invalid" };
  const parts = line.split(" ");
  const tag = parts[0] ?? "";
  if (tag === "TOO_BIG") {
    if (parts.length !== 4) return null;
    const fingerprint = parseFingerprint(parts[1] ?? "", parts[2] ?? "", parts[3] ?? "");
    return fingerprint === null ? null : { kind: "ok", fingerprint, starter: "unknown" };
  }
  if (tag !== "OK" || parts.length < 5) return null;
  const fingerprint = parseFingerprint(parts[1] ?? "", parts[2] ?? "", parts[3] ?? "");
  const count = Number(parts[4] ?? "");
  if (fingerprint === null || !Number.isSafeInteger(count) || count < 0 || count > REMOTE_TURN_STARTER_MAX_CANDIDATES) {
    return null;
  }
  if (parts.length !== 5 + count) return null;
  let starter: TurnStarter = "unknown";
  for (let i = 0; i < count; i += 1) {
    const encoded = parts[5 + i] ?? "";
    const found = parseLineStarter(Buffer.from(encoded, "base64"));
    if (found !== null) {
      starter = found;
      break;
    }
  }
  return { kind: "ok", fingerprint, starter };
}

function parseStarterAnswers(stdout: string, expected: number): readonly RemoteTurnStarterAnswer[] | null {
  const lines = stdout.split("\n");
  if (lines[0] === "NO_PY" && lines[1] === "END") {
    return Array.from({ length: expected }, () => ({ kind: "no_py" as const }));
  }
  if (lines[expected] !== "END") return null;
  const answers: RemoteTurnStarterAnswer[] = [];
  for (const line of lines.slice(0, expected)) {
    const parsed = parseStarterLine(line);
    if (parsed === null) return null;
    answers.push(parsed);
  }
  return answers;
}

async function runStarterCommand(params: {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
  readonly machineName: string;
  readonly machineCode: MachineCode;
  readonly timeoutSeconds: number;
  readonly queue: PerMachineSerialQueue;
  readonly askable: readonly RemoteTurnStarterRequest[];
}): Promise<{ readonly kind: "ok"; readonly stdout: Buffer } | { readonly kind: "invalid" }> {
  try {
    const result = await params.queue.run(`${params.machineCode}:starter`, () =>
      params.herdrClient.execOnMachine({
        machineName: params.machineName,
        machineCode: params.machineCode,
        channel: "conversation",
        argv: [
          "sh", "-c", STARTER_SHELL_DRIVER, "_",
          STARTER_PY,
          String(LOCAL_TURN_STARTER_MAX_BYTES),
          String(REMOTE_TURN_STARTER_MAX_CANDIDATES),
          String(REMOTE_TURN_STARTER_MAX_LINE_BYTES),
          String(REMOTE_TURN_STARTER_MAX_AI_BYTES),
        ],
        inputBase64: encodePaths(params.askable),
        timeoutSeconds: Math.min(params.timeoutSeconds, STARTER_MAX_TIMEOUT_SECONDS),
      }));
    if (result.timed_out || result.code !== 0) return { kind: "invalid" };
    return { kind: "ok", stdout: result.stdout };
  } catch {
    return { kind: "invalid" };
  }
}

export async function readRemoteTurnStarters(params: {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
  readonly machineName: string;
  readonly machineCode: MachineCode;
  readonly timeoutSeconds: number;
  readonly queue: PerMachineSerialQueue;
  readonly requests: readonly RemoteTurnStarterRequest[];
}): Promise<readonly RemoteTurnStarterAnswer[]> {
  const askable = params.requests.filter(({ filePath }) => !filePath.includes("\n") && !filePath.includes("\0"));
  if (askable.length === 0) return params.requests.map(() => ({ kind: "invalid" }));
  const result = await runStarterCommand({ ...params, askable });
  if (result.kind !== "ok") return params.requests.map(() => ({ kind: "invalid" }));
  const answers = parseStarterAnswers(result.stdout.toString("utf8"), askable.length);
  if (answers === null) return params.requests.map(() => ({ kind: "invalid" }));
  const byPath = new Map(askable.map((request, index) => [request.filePath, answers[index]]));
  return params.requests.map((request) => byPath.get(request.filePath) ?? { kind: "invalid" });
}
