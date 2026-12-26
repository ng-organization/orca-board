// 重命令排队门的测试世界：临时目录里放队列、设置、假量数、假钟和一个假的重命令 `heavy-job`，绝不碰本机真的队列和主目录。
// 对实现只认这些外面看得到的约定：`orca heavy run -- <命令…>`；环境变量 ORCA_HEAVY_QUEUE_DIR、ORCA_PROJECT_ID、
// HC_TERMINAL_ID、ORCA_HEAVY_TICKET；orchestration.toml 的 heavy_commands / heavy_settle_seconds / heavy_max_wait_minutes；
// CliRuntimeDeps.heavyGate 的 probeLoad / nowMs / sleep。门在等的时候每一轮都经注入的 sleep 停一下，测试一轮一轮放它走。
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { ORCHESTRATION_OVERRIDE_FILE_NAME, resolveRuntimePaths } from "@orca-board/host-runtime";
import { expect, vi } from "vitest";
import { HEAVY_GATE_ENTRY, type FakeLoad } from "./heavy-gate-entry.integration-helper.ts";

export const CLI_BIN = join(import.meta.dirname, "..", "bin.ts");
export const IDLE: FakeLoad = { fail: false, loadPerCore: 0.1, availableMemoryPct: 60 };
export const BUSY: FakeLoad = { fail: false, loadPerCore: 9, availableMemoryPct: 60 };
const WAIT = { timeout: 3_000, interval: 10 } as const;
const CLOCK_STEP_MS = 20_000;

// 假重命令：记开工和收工，收到停止信号记一笔并改退出码，等测试放行（go/<WHO>）才退出。
const HEAVY_JOB = `#!/bin/sh
dir=$HEAVY_WORLD
note() { echo "$1" >> "$dir/log"; }
code=0
trap 'note "sig INT $WHO"; code=42' INT
trap 'note "sig TERM $WHO"; code=42' TERM
trap 'note "sig HUP $WHO"; code=42' HUP
printf '%s' "\${ORCA_HEAVY_TICKET:-}" > "$dir/ticket-$WHO"
note "start $WHO"
case "$1" in
  io) read -r line; echo "got $line"; echo warn >&2; exit 7 ;;
  nest) WHO=inner HEAVY_HELD= "$NODE_EXEC" "$HEAVY_ENTRY" heavy run -- heavy-job test ;;
esac
n=0
while [ -d "$dir" ] && [ ! -e "$dir/go/$WHO" ] && [ ! -e "$dir/go/all" ] && [ "$n" -lt 400 ]; do sleep 0.02; n=$((n+1)); done
note "end $WHO"
exit $code
`;

interface WorldSettings {
  readonly settleSeconds?: number;
  readonly maxWaitMinutes?: number;
  readonly extraLimits?: readonly string[];
}

interface SubmitOptions {
  readonly command?: readonly string[];
  readonly cwd?: string;
  readonly terminal?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly held?: boolean;
  readonly entry?: string;
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Entrant {
  readonly who: string;
  readonly child: ChildProcess;
  readonly exited: Promise<unknown>;
  readonly done: Promise<RunResult>;
  /** 还没让它进门。 */
  held: boolean;
  /** 停着等测试放行下一轮。 */
  waiting: boolean;
  /** 一共停下来过几次。 */
  rounds: number;
  closed: boolean;
}

function hasExited({ child }: Entrant): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** 放它走一轮；刚好退出了、通道已关就算了。 */
function resume(entrant: Entrant): void {
  if (entrant.held || !entrant.waiting || !entrant.child.connected) return;
  entrant.waiting = false;
  entrant.child.send("go", (err) => {
    if (err !== null) entrant.closed = hasExited(entrant);
  });
}

function track(who: string, child: ChildProcess, held: boolean): Entrant {
  const { stdout, stderr } = child;
  if (stdout === null || stderr === null) throw new Error("child has no output pipes");
  const done = Promise.all([once(child, "close"), text(stdout), text(stderr)]).then(([, out, errors]) => {
    entrant.closed = true;
    return { code: child.exitCode, stdout: out, stderr: errors };
  });
  const entrant: Entrant = { who, child, exited: once(child, "exit"), done, held, waiting: false, rounds: 0, closed: false };
  child.on("message", () => {
    entrant.waiting = true;
    entrant.rounds += 1;
  });
  return entrant;
}

export async function writeSettings(orcaHome: string, settings: WorldSettings = {}): Promise<string> {
  const { configDir } = resolveRuntimePaths({ env: { ORCA_HOME: orcaHome }, homeDir: orcaHome });
  await mkdir(configDir, { recursive: true });
  const file = join(configDir, ORCHESTRATION_OVERRIDE_FILE_NAME);
  const lines = [
    "[limits]",
    `heavy_settle_seconds = ${String(settings.settleSeconds ?? 3600)}`,
    `heavy_max_wait_minutes = ${String(settings.maxWaitMinutes ?? 1440)}`,
    ...(settings.extraLimits ?? []),
    "[projects.demo]",
    'heavy_commands = ["heavy-job test", "heavy-job nest", "heavy-job io"]',
    "[projects.plain]",
    'merge_method = "rebase"',
  ];
  await writeFile(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

function readLines(file: string): readonly string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0) : [];
}

export class GateWorld {
  private readonly entrants: Entrant[] = [];
  private offsetMs = 0;

  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  static async create(settings: WorldSettings = {}, load: FakeLoad = IDLE): Promise<GateWorld> {
    const world = new GateWorld(await mkdtemp(join(tmpdir(), "heavy-gate-")));
    for (const dir of ["bin", "home", "go", "wt-a", "wt-b"]) await mkdir(world.path(dir));
    await writeSettings(world.path("orca-home"), settings);
    await writeFile(world.path("bin", "heavy-job"), HEAVY_JOB, "utf8");
    await chmod(world.path("bin", "heavy-job"), 0o755);
    world.setLoad(load);
    world.writeClock();
    return world;
  }

  path(...parts: readonly string[]): string {
    return join(this.root, ...parts);
  }

  private replace(name: string, content: string): void {
    writeFileSync(this.path(`${name}.next`), content, "utf8");
    renameSync(this.path(`${name}.next`), this.path(name));
  }

  private writeClock(): void {
    this.replace("clock", String(this.offsetMs));
  }

  setLoad(load: FakeLoad): void {
    this.replace("load.json", JSON.stringify(load));
  }

  submit(who: string, options: SubmitOptions = {}): Entrant {
    const env = {
      PATH: `${this.path("bin")}:/usr/bin:/bin`,
      HOME: this.path("home"),
      ORCA_HOME: this.path("orca-home"),
      ORCA_ISOLATED_RUN: "1",
      ORCA_LANG: "en",
      ORCA_HEAVY_QUEUE_DIR: this.path("queue"),
      ORCA_PROJECT_ID: "demo",
      HC_TERMINAL_ID: options.terminal ?? `term-${who}`,
      HEAVY_WORLD: this.root,
      HEAVY_ENTRY: HEAVY_GATE_ENTRY,
      HEAVY_HELD: options.held === true ? "1" : "",
      NODE_EXEC: process.execPath,
      WHO: who,
      ...options.env,
    };
    const command = options.command ?? ["heavy-job", "test"];
    const argv = [options.entry ?? HEAVY_GATE_ENTRY, "heavy", "run", "--", ...command];
    const child = spawn(process.execPath, argv, { cwd: options.cwd ?? this.path("wt-a"), env, stdio: ["pipe", "pipe", "pipe", "ipc"] });
    const entrant = track(who, child, options.held === true);
    this.entrants.push(entrant);
    return entrant;
  }

  /** 发一条并等它排进队里（拿了号、开始轮询）。 */
  async queued(who: string, options: SubmitOptions = {}): Promise<Entrant> {
    const entrant = this.submit(who, options);
    await this.polled([entrant], 2);
    return entrant;
  }

  /** 让 held 的那条进门。 */
  async enter(entrant: Entrant): Promise<void> {
    await vi.waitFor(() => {
      expect(entrant.waiting).toBe(true);
    }, WAIT);
    entrant.held = false;
    resume(entrant);
  }

  log(): readonly string[] {
    return readLines(this.path("log"));
  }

  started(): readonly string[] {
    return this.log().filter((line) => line.startsWith("start ")).map((line) => line.slice("start ".length));
  }

  /** 只放这几条走，直到每条又走完几轮；已经开工或退出的不用等。 */
  async polled(entrants: readonly Entrant[], rounds = 3): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
      const before = entrants.map((entrant) => entrant.rounds);
      await vi.waitFor(() => {
        const started = new Set(this.started());
        const behind = entrants.filter((entrant, index) =>
          !started.has(entrant.who) && !hasExited(entrant) && entrant.rounds <= (before[index] ?? 0));
        for (const entrant of behind) resume(entrant);
        expect(behind.map((entrant) => entrant.who)).toEqual([]);
      }, WAIT);
    }
  }

  /** 所有进了门的都照常一轮轮走，直到断言成立。 */
  async until(assertion: () => void): Promise<void> {
    await vi.waitFor(() => {
      for (const entrant of this.entrants) resume(entrant);
      assertion();
    }, WAIT);
  }

  async startedIs(expected: readonly string[]): Promise<void> {
    await this.until(() => {
      expect(this.started()).toEqual(expected);
    });
  }

  async logHas(line: string): Promise<void> {
    await this.until(() => {
      expect(this.log()).toContain(line);
    });
  }

  async exited(entrant: Entrant): Promise<void> {
    await this.until(() => {
      expect(hasExited(entrant)).toBe(true);
    });
  }

  async result(entrant: Entrant): Promise<RunResult> {
    await this.until(() => {
      expect(entrant.closed).toBe(true);
    });
    return entrant.done;
  }

  finish(who: string): void {
    writeFileSync(this.path("go", who), "", "utf8");
  }

  /** 假钟一次跳过去；活着在等的不超过一条时才用。 */
  jump(ms: number): void {
    this.offsetMs += ms;
    this.writeClock();
  }

  /** 假钟分小步走，每步等在等的都报过到，免得把别人误当成停住的。 */
  async advance(ms: number, waiters: readonly Entrant[]): Promise<void> {
    for (let left = ms; left > 0; left -= CLOCK_STEP_MS) {
      this.jump(Math.min(left, CLOCK_STEP_MS));
      await this.polled(waiters, 2);
    }
  }

  async dispose(): Promise<void> {
    for (const { child } of this.entrants) child.kill("SIGKILL");
    await Promise.all(this.entrants.map((entrant) => entrant.exited));
    this.finish("all");
    await rm(this.root, { recursive: true, force: true, maxRetries: 5 });
  }
}
