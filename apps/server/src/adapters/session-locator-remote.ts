import {
  ConversationSessionIdSchema,
  SessionLocateMissReasonSchema,
  parseJson,
} from "@orca-board/contract";
import { z } from "zod";
import type {
  SessionLocateResult,
  SessionLocateTarget,
} from "./conversation-types.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";

const RemoteLocateResultSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("empty"),
    foregroundAlive: z.boolean().optional(),
    reason: SessionLocateMissReasonSchema.optional(),
  }),
  z.object({ kind: z.literal("temporarily_unavailable"), reason: z.string().min(1) }),
  z.object({
    kind: z.literal("located"),
    sessionId: ConversationSessionIdSchema,
    filePath: z.string().min(1),
    fullFilePath: z.string().nullable(),
    fileExists: z.boolean(),
    foregroundAlive: z.boolean().optional(),
    reason: SessionLocateMissReasonSchema.optional(),
  }),
]);

export const REMOTE_LOCATE_PY = [
  "import json,os,re,shlex,subprocess,sys",
  "prov,rpid,fpid,cwd=sys.argv[1],int(sys.argv[2]),int(sys.argv[3]),sys.argv[4]",
  "if prov not in ('claude_code','agy'):",
  " print(json.dumps({'kind':'empty','foregroundAlive':False}));sys.exit(0)",
  "procs={};states={};comms={};ch={}",
  "if os.path.isdir('/proc'):",
  " for e in os.listdir('/proc'):",
  "  if not e.isdigit(): continue",
  "  try:",
  "   s=open(f'/proc/{e}/stat').read();lp=s.find('(');rp=s.rfind(')');parts=s[rp+1:].split()",
  "   pid=int(e);ppid=int(parts[1]);st=int(parts[19]);procs[pid]=st;states[pid]=parts[0];comms[pid]=s[lp+1:rp];ch.setdefault(ppid,[]).append(pid)",
  "  except Exception: pass",
  "else:",
  " try:",
  "  rps=subprocess.run(['ps','-eo','pid=,ppid=,stat=,comm='],capture_output=True,text=True,timeout=3)",
  "  if rps.returncode!=0:",
  "   print(json.dumps({'kind':'temporarily_unavailable','reason':'remote_script_failed'}));sys.exit(0)",
  "  out=rps.stdout",
  " except Exception:",
  "  print(json.dumps({'kind':'temporarily_unavailable','reason':'remote_script_failed'}));sys.exit(0)",
  " for ln in out.splitlines():",
  "  p=ln.split(None,3)",
  "  if len(p)>=2 and p[0].isdigit() and p[1].isdigit():",
  "   pid=int(p[0]);ppid=int(p[1]);procs[pid]=None;states[pid]=p[2] if len(p)>2 else '';comms[pid]=os.path.basename(p[3].strip()) if len(p)>3 else '';ch.setdefault(ppid,[]).append(pid)",
  "shells={'sh','bash','zsh','fish','dash','ash','ksh','csh','tcsh'}",
  "def is_bare_shell(pid,comm):",
  " cm=os.path.basename(comm.replace('\\\\','/').lstrip('-')).lower()",
  " if cm not in shells: return False",
  " argv=[]",
  " if os.path.isfile(f'/proc/{pid}/cmdline'):",
  "  try: argv=[a.decode('utf-8','replace') for a in open(f'/proc/{pid}/cmdline','rb').read().split(b'\\x00') if a]",
  "  except Exception: argv=[]",
  " else:",
  "  try:",
  "   out=subprocess.run(['ps','-o','args=','-p',str(pid)],capture_output=True,text=True).stdout.strip()",
  "   argv=shlex.split(out) if out else []",
  "  except Exception: argv=[]",
  " rest=argv[1:]",
  " if not rest: return True",
  " for a in rest:",
  "  if re.match(r'^-[A-Za-z]*c[A-Za-z]*$',a) or a in ('/c','/C'): return False",
  "  if not a.startswith('-'): return False",
  " return True",
  "fg_alive=False",
  "if fpid>0:",
  " st_c=states.get(fpid,'')",
  " fg_alive=(fpid in procs) and (not st_c.startswith('Z')) and (not is_bare_shell(fpid,comms.get(fpid,'')))",
  "vis=set();order=[]",
  "for seed in (rpid,fpid):",
  " if seed<=0 or seed not in procs or states.get(seed,'').startswith('Z') or seed in vis: continue",
  " q=[seed]",
  " while q:",
  "  cur=q.pop(0)",
  "  if cur in vis or cur not in procs or states.get(cur,'').startswith('Z'): continue",
  "  vis.add(cur);order.append(cur)",
  "  for c in sorted(ch.get(cur,[])):",
  "   if c not in vis and c in procs and not states.get(c,'').startswith('Z'): q.append(c)",
  "if fpid<=0 and rpid>0:",
  " fg_alive=any(not is_bare_shell(p,comms.get(p,'')) for p in order)",
  "if (rpid<=0 and fpid<=0) or not order:",
  " print(json.dumps({'kind':'empty','foregroundAlive':fg_alive,'reason':'missing_pid'}));sys.exit(0)",
  "env_re=re.compile(r'(?:^| )CLAUDE_CONFIG_DIR=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)')",
  "sid_re=re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')",
  "def parse_ps_cfg(env_out,cmd_out):",
  " el=env_out.rstrip('\\r\\n')",
  " if 'CLAUDE_CONFIG_DIR=' not in el: return None",
  " seg=el;take_last=True",
  " if cmd_out is not None:",
  "  cl=cmd_out.rstrip('\\r\\n')",
  "  if cl and el.startswith(cl):",
  "   if len(el)==len(cl): return None",
  "   if el[len(cl)]==' ': seg=el[len(cl)+1:];take_last=False",
  " ms=env_re.findall(seg)",
  " if not ms: return None",
  " v=(ms[-1] if take_last else ms[0]).strip()",
  " return v or None",
  "def read_claude_cfg(pid):",
  " if os.path.isdir('/proc'):",
  "  try:",
  "   raw=open(f'/proc/{pid}/environ','rb').read()",
  "   for it in raw.split(b'\\x00'):",
  "    if it.startswith(b'CLAUDE_CONFIG_DIR='):",
  "     v=it[18:].decode('utf-8','replace').strip()",
  "     return v or None",
  "  except Exception: return None",
  "  return None",
  " try:",
  "  r=subprocess.run(['ps','-E','-ww','-o','command=','-p',str(pid)],capture_output=True,text=True,timeout=2)",
  "  if r.returncode!=0 or 'CLAUDE_CONFIG_DIR=' not in r.stdout: return None",
  "  r2=subprocess.run(['ps','-ww','-o','command=','-p',str(pid)],capture_output=True,text=True,timeout=2)",
  "  return parse_ps_cfg(r.stdout,r2.stdout if r2.returncode==0 else None)",
  " except Exception: return None",
  "def eval_reg(d,pid,st):",
  " if not isinstance(d,dict): return 'corrupt'",
  " sid=d.get('sessionId')",
  " if not isinstance(sid,str) or not sid_re.match(sid) or '..' in sid: return 'corrupt'",
  " dp=d.get('pid')",
  " if dp is not None and (isinstance(dp,bool) or not isinstance(dp,int) or dp<=0): return 'corrupt'",
  " cw=d.get('cwd')",
  " if cw is not None and not isinstance(cw,str): return 'corrupt'",
  " ps=d.get('procStart')",
  " if ps is not None and (isinstance(ps,bool) or not isinstance(ps,(int,float,str))): return 'corrupt'",
  " tp=d.get('transcriptPath')",
  " if tp is not None and not isinstance(tp,str): return 'corrupt'",
  " if dp is not None and dp!=pid: return 'mismatch'",
  " if isinstance(ps,str):",
  "  m=re.match(r'^\\s*([+-]?\\d+)',ps)",
  "  psn=int(m.group(1),10) if m else None",
  " elif isinstance(ps,int): psn=ps",
  " elif isinstance(ps,float) and ps.is_integer(): psn=int(ps)",
  " else: psn=None",
  " if psn is not None and abs(psn)<=9007199254740991 and psn<=10**12 and st is not None and psn!=st: return 'mismatch'",
  " return 'ok'",
  "def resolve_jsonl(roots,enc,sid):",
  " for rt in roots:",
  "  dp=os.path.join(rt,'projects',enc,f'{sid}.jsonl')",
  "  if os.path.isfile(dp): return dp,True",
  "  pd=os.path.join(rt,'projects')",
  "  if os.path.isdir(pd):",
  "   try:",
  "    for dn in os.listdir(pd):",
  "     cp=os.path.join(pd,dn,f'{sid}.jsonl')",
  "     if os.path.isfile(cp): return cp,True",
  "   except Exception: pass",
  " return os.path.join(roots[0],'projects',enc,f'{sid}.jsonl'),False",
  "if prov=='claude_code':",
  " cdir=os.path.expanduser('~/.claude')",
  " saw_corrupt=False;saw_mismatch=False;saw_other=False",
  " for pid in order:",
  "  pcfg=read_claude_cfg(pid)",
  "  if pcfg and pcfg!=cdir: saw_other=True;cdirs=[pcfg,cdir]",
  "  else: cdirs=[cdir]",
  "  for kd in cdirs:",
  "   sf=os.path.join(kd,'sessions',f'{pid}.json')",
  "   if not os.path.isfile(sf): continue",
  "   try:",
  "    with open(sf,'r',encoding='utf-8') as f: d=json.load(f)",
  "   except Exception: saw_corrupt=True;continue",
  "   ev=eval_reg(d,pid,procs.get(pid))",
  "   if ev=='corrupt': saw_corrupt=True;continue",
  "   if ev=='mismatch': saw_mismatch=True;continue",
  "   sid=d['sessionId'];tp=d.get('transcriptPath')",
  "   if isinstance(tp,str) and tp: fp,fe=tp,os.path.isfile(tp)",
  "   else:",
  "    enc=re.sub(r'[^A-Za-z0-9]','-',d.get('cwd') or cwd)",
  "    roots=[kd,cdir] if kd!=cdir else [cdir]",
  "    fp,fe=resolve_jsonl(roots,enc,sid)",
  "   out={'kind':'located','sessionId':sid,'filePath':fp,'fullFilePath':None,'fileExists':fe,'foregroundAlive':fg_alive}",
  "   if not fe: out['reason']='transcript_missing'",
  "   print(json.dumps(out));sys.exit(0)",
  " rs='registration_corrupt' if saw_corrupt else ('proc_start_mismatch' if saw_mismatch else ('registration_in_other_dir' if saw_other else None))",
  " out={'kind':'empty','foregroundAlive':fg_alive}",
  " if rs: out['reason']=rs",
  " print(json.dumps(out));sys.exit(0)",
  "if prov=='agy':",
  " pat=re.compile(r'^(.+)/presence/([A-Za-z0-9._:-]+)\\.lock(?:\\s+\\(deleted\\))?$')",
  " lsof_failed=False",
  " for pid in order:",
  "  fds=[]",
  "  if os.path.isdir(f'/proc/{pid}/fd'):",
  "   try:",
  "    for f in os.listdir(f'/proc/{pid}/fd'):",
  "     try: fds.append(os.readlink(f'/proc/{pid}/fd/{f}'))",
  "     except (FileNotFoundError,ProcessLookupError): pass",
  "     except Exception: lsof_failed=True",
  "   except (FileNotFoundError,ProcessLookupError): pass",
  "   except Exception: lsof_failed=True;continue",
  "  else:",
  "   try:",
  "    r=subprocess.run(['lsof','-Fn','-p',str(pid)],capture_output=True,text=True,timeout=2)",
  "    if r.returncode not in (0,1): lsof_failed=True;continue",
  "    fds=[ln[1:] for ln in r.stdout.splitlines() if ln.startswith('n')]",
  "   except Exception: lsof_failed=True;continue",
  "  for p in fds:",
  "   m=pat.match(p)",
  "   if not m: continue",
  "   dd,sid=m.group(1),m.group(2)",
  "   ld=os.path.join(dd,'brain',sid,'.system_generated','logs')",
  "   fp=os.path.join(ld,'transcript.jsonl');ffp=os.path.join(ld,'transcript_full.jsonl');fe=os.path.isfile(fp)",
  "   out={'kind':'located','sessionId':sid,'filePath':fp,'fullFilePath':ffp,'fileExists':fe,'foregroundAlive':fg_alive}",
  "   if not fe: out['reason']='transcript_missing'",
  "   print(json.dumps(out));sys.exit(0)",
  " if lsof_failed: print(json.dumps({'kind':'temporarily_unavailable','reason':'remote_lsof_failed'}));sys.exit(0)",
  " print(json.dumps({'kind':'empty','foregroundAlive':fg_alive}));sys.exit(0)",
].join("\n");

function parseRemoteLocateStdout(
  stdout: string,
  provider: SessionLocateTarget["provider"],
): SessionLocateResult {
  if (stdout.length === 0) {
    return { kind: "temporarily_unavailable", scope: "remote", reason: "remote_script_failed" };
  }
  let parsed: z.infer<typeof RemoteLocateResultSchema>;
  try {
    parsed = parseJson(stdout, RemoteLocateResultSchema);
  } catch (err: unknown) {
    if (err instanceof Error) {
      return { kind: "temporarily_unavailable", scope: "remote", reason: "remote_script_failed" };
    }
    throw err;
  }
  if (parsed.kind === "temporarily_unavailable") {
    return { kind: "temporarily_unavailable", scope: "remote", reason: parsed.reason };
  }
  const fg = parsed.foregroundAlive !== undefined ? { foregroundAlive: parsed.foregroundAlive } : {};
  const reason = parsed.reason !== undefined ? { reason: parsed.reason } : {};
  if (parsed.kind === "empty") return { kind: "empty", ...fg, ...reason };
  return {
    kind: "located",
    ...fg,
    ...reason,
    session: {
      provider,
      sessionId: parsed.sessionId,
      filePath: parsed.filePath,
      fullFilePath: parsed.fullFilePath,
      fileExists: parsed.fileExists,
    },
  };
}

export async function locateRemoteSession(params: {
  readonly target: SessionLocateTarget;
  readonly herdrClient: HerdrClientPort;
  readonly remoteQueue: PerMachineSerialQueue;
  readonly timeoutSeconds: number;
}): Promise<SessionLocateResult> {
  const { target } = params;
  if (!target.machineConnected || target.hcMachineName === null) {
    return { kind: "unreachable" };
  }
  const machineName = target.hcMachineName;
  return params.remoteQueue.run(target.machineCode, async () => {
    let res;
    try {
      res = await params.herdrClient.execOnMachine({
        machineName,
        machineCode: target.machineCode,
        channel: "conversation",
        argv: [
          "python3", "-c", REMOTE_LOCATE_PY, target.provider,
          String(target.rootPid ?? 0), String(target.foregroundPid ?? 0), target.cwd,
        ],
        timeoutSeconds: params.timeoutSeconds,
      });
    } catch (err: unknown) {
      return err instanceof Error ? { kind: "unreachable" } : { kind: "unreachable" };
    }
    if (res.timed_out) {
      return { kind: "temporarily_unavailable", scope: "remote", reason: "remote_exec_timeout" };
    }
    if (res.code !== 0) {
      return { kind: "temporarily_unavailable", scope: "remote", reason: "remote_script_failed" };
    }
    return parseRemoteLocateStdout(res.stdout.toString("utf8").trim(), target.provider);
  });
}
