// Fake herdr-core for the server-opening.* tests: LagCore plus what makes a real start slow.
// One remote connection runs one command at a time, a command takes as long as the machine is told to need,
// and a machine can stop answering. Every command is noted, so tests can count them.
import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, HerdrMachineView, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { SessionLocateResult, SessionLocatorPort } from "../adapters/conversation-types.ts";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { LagCore } from "../service/board-queue-lag-test-fixture.ts";

/**
 * `timed_out`: herdr-core itself reports the time-out. `silent`: nothing ever comes back, so the client gives up
 * three seconds later and drops the connection together with everything still queued on it.
 */
export type MachineMood = "answering" | "timed_out" | "silent";
type CommandKind = "project" | "locate" | "read";

interface AskedCommand { readonly machine: string; readonly kind: CommandKind }
interface Connection { tail: Promise<void>; dropped: boolean }
interface Wait { readonly dueMs: number; readonly finish: () => void }

const LOCATE_ARGV = ["locate-session"];
const CLIENT_PATIENCE_MS = 3_000;
const done = (): void => undefined;

function kindOf(argv: readonly string[]): CommandKind {
  // 主干起远端 git 写成 `env LC_ALL=C git …`（#1268）。
  if (argv[0] === "git" || (argv[0] === "env" && argv.includes("git"))) return "project";
  return argv[0] === LOCATE_ARGV[0] ? "locate" : "read";
}

export class SlowCore extends LagCore {
  readonly moods = new Map<string, MachineMood>();
  /** How long one remote command takes on every machine that answers. */
  commandMs = 0;
  /** Remote folder to origin URL; any other remote folder is not a git repository. */
  readonly origins = new Map<string, string>();
  readonly asked: AskedCommand[] = [];
  private readonly connections = new Map<string, Connection>();
  private readonly waits = new Set<Wait>();

  constructor(machines: HerdrMachineView[], terminals: HerdrTerminal[]) {
    super(machines, terminals);
    this.respond = (params) => this.answer(params);
  }

  override execOnMachine(params?: RemoteExecParams): Promise<HerdrExecResult> {
    if (params === undefined) return super.execOnMachine();
    const key = `${params.machineName}\0${params.channel ?? ""}`;
    const connection = this.connections.get(key) ?? { tail: Promise.resolve(), dropped: false };
    this.connections.set(key, connection);
    const result = connection.tail.then(() => this.runOn(connection, key, params));
    connection.tail = result.then(done, done);
    return result;
  }

  override finishDueReads(): void {
    for (const wait of [...this.waits]) {
      if (Date.now() < wait.dueMs) continue;
      this.waits.delete(wait);
      wait.finish();
    }
  }

  /** Everything answers at once from now on, also what is under way: for shutting a server down. */
  letGo(): void {
    this.moods.clear();
    this.commandMs = 0;
    for (const wait of this.waits) wait.finish();
    this.waits.clear();
  }

  count(kind: CommandKind): number { return this.asked.filter((command) => command.kind === kind).length; }

  private async runOn(connection: Connection, key: string, params: RemoteExecParams): Promise<HerdrExecResult> {
    if (connection.dropped) throw new Error("herdr connection closed");
    this.asked.push({ machine: params.machineName, kind: kindOf(params.argv) });
    const mood = this.moods.get(params.machineName) ?? "answering";
    if (mood === "answering") {
      await this.wait(this.commandMs);
      return this.respond(params);
    }
    const timeoutMs = params.timeoutSeconds * 1_000;
    if (mood === "timed_out") {
      await this.wait(timeoutMs);
      return fakeHcExecResult({ code: null, timedOut: true, ms: timeoutMs });
    }
    await this.wait(timeoutMs + CLIENT_PATIENCE_MS);
    connection.dropped = true;
    this.connections.delete(key);
    throw new Error("herdr RPC timeout");
  }

  private wait(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => { this.waits.add({ dueMs: Date.now() + ms, finish: resolve }); });
  }

  private answer(params: RemoteExecParams): HerdrExecResult {
    const kind = kindOf(params.argv);
    if (kind === "locate") return fakeHcExecResult();
    if (kind === "project") return this.answerGit(params);
    const [command = "", ...args] = params.argv;
    const ran = spawnSync(command, args, {
      env: { PATH: process.env["PATH"] },
      ...(params.inputBase64 !== undefined ? { input: Buffer.from(params.inputBase64, "base64") } : {}),
    });
    return fakeHcExecResult({ stdout: ran.stdout, stderr: ran.stderr, code: ran.status });
  }

  private answerGit({ argv, cwd = "" }: RemoteExecParams): HerdrExecResult {
    const origin = this.origins.get(cwd);
    if (origin === undefined) return fakeHcExecResult({ code: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git" });
    return fakeHcExecResult({ stdout: argv.includes("get-url") ? `${origin}\n` : `${cwd}/.git\n` });
  }
}

/** Finds conversation files by working folder; on a remote machine that costs one remote command per AI. */
export function createRemoteAwareLocator(core: SlowCore, files: ReadonlyMap<string, string>): SessionLocatorPort {
  return {
    locate: async (target): Promise<SessionLocateResult> => {
      if (target.hcMachineName !== null) {
        const asked = await core.execOnMachine({
          machineName: target.hcMachineName, channel: "conversation", argv: LOCATE_ARGV, timeoutSeconds: 15,
        }).catch((err: unknown) => {
          if (err instanceof Error) return null;
          throw err;
        });
        if (asked === null || asked.timed_out) return { kind: "temporarily_unavailable", scope: "remote", reason: "remote_exec_timeout" };
      }
      const filePath = files.get(target.cwd);
      if (filePath === undefined) return { kind: "empty" };
      const sessionId = ConversationSessionIdSchema.parse(basename(target.cwd));
      return { kind: "located", session: { provider: target.provider, sessionId, filePath, fullFilePath: null, fileExists: true } };
    },
  };
}
