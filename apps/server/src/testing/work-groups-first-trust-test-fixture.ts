// 验收夹具：起负责人、起调度、起成员时，Claude 一启动就停在框上。
// 在「起人以后把任务送到」那套假 herdr-core（DeliveryCore）外面再包一层，只补一样东西：角色终端先停在一个框上，按对了键才往下走。
//
// - 框起来一小会儿才出现，出现之前没报过状态；按了同意，框再过一小会儿才收走（收走之前读到的还是旧画面）。
//   收走以后的状态、收字照 DeliveryCore 的时间线。
// - 按键照真画面：上下移光标，回车选中；选中不同意的那项，程序退出。停在框上时发话一律拒收（blocked），一个字也送不进去。
// - 认项目：默认 REPO、SECOND_CLONE 都属本组项目，FOREIGN_REPO 属别的项目；也可设成认不出或还在查。
// - git rev-parse --git-common-dir（或 git worktree list --porcelain）按 mainRepo 答工作目录实际属于哪个主仓库。
// - 查真实位置认这几种问法：realpath、readlink -f、pwd -P、git rev-parse --show-toplevel。
// - 主目录：主控机上是这个进程的主目录，远端电脑上是 remoteHome。查主目录认 printenv HOME、$HOME、~、cd 后 pwd -P。
// - 列终端、起终端的返回、等终端、读屏从同一处算。推送的事件没有跟着改，仍是 DeliveryCore 的状态。
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import {
  LOCAL_MACHINE_CODE, OTHER_PROJECT_SUMMARY, ProjectSummarySchema, RESOLVING_PROJECT_SUMMARY,
  RestrictedCredentialFileSchema, parseJson, type ProjectSummary,
} from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrKeysParams, HerdrKeysResult, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { renderDialog, type Dialog } from "./claude-startup-dialogs-test-fixture.ts";
import { PROJECT_ID, boot, call, startGroup } from "./work-groups-805-test-fixture.ts";
import type { RunRecord } from "./work-groups-855-core-test-fixture.ts";
import { ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import { REMOTE, allSlotRefs, spawn, tokenStatus } from "./work-groups-855-test-fixture.ts";
import { createDeliveryHarness, rpcError, type DeliveryHarness } from "./work-groups-spawn-delivery-test-fixture.ts";

const APPEARS_AFTER_MS = 400;
const CLOSES_AFTER_MS = 600;
const FOREIGN_PROJECT_ID = `repo:${"f".repeat(16)}`;

interface OpenDialog {
  readonly dialog: Dialog;
  readonly bornAt: number;
  cursor: number;
  consentedAt: number | null;
}

interface KeyPress {
  readonly address: string;
  readonly key: string;
}

interface ExecAnswer {
  readonly code?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

/** 工作目录默认从这个主仓库分出来。 */
export const REPO = "/srv/orca/repos/repo";
/** 同一个项目的另一份克隆（不是这次工作目录实际所属的那份）。 */
export const SECOND_CLONE = "/srv/orca/repos/second-clone";
/** 别的项目的仓库。 */
export const FOREIGN_REPO = "/srv/orca/repos/foreign";
/** 远端电脑默认的主目录。 */
export const REMOTE_HOME = "/home/orca";

class DialogCore {
  /** 之后起的角色终端停在这个框上；null 就是没有框。 */
  dialog: Dialog | null = null;
  /** 按了同意也没反应，框一直在。 */
  stuck = false;
  /** 这次的工作目录实际属于哪个主仓库（git 问起来照它答）；null 就是问 git 出错。 */
  mainRepo: string | null = REPO;
  /** 产品认仓库归哪个项目时的结果："matched" 是按路径分本组或外组项目，"other" 是认不出，"resolving" 是还在查。 */
  projectResolution: "matched" | "other" | "resolving" = "matched";
  /** 远端电脑上的主目录。 */
  remoteHome = REMOTE_HOME;
  /** 软链接：左边的路径（含其子路径）真实位置在右边。 */
  readonly links = new Map<string, string>();
  readonly presses: KeyPress[] = [];
  /** 每次选中「同意」的那一下按在哪个终端上。 */
  readonly consents: string[] = [];
  /** 每次选中「同意」那一刻屏上正开着的框。 */
  readonly consentedDialogs: Dialog[] = [];
  /** 停在框上时往里发的话（一个字也没进去）。 */
  readonly textsIntoDialog: string[] = [];
  private readonly h: DeliveryHarness;
  private readonly open = new Map<string, OpenDialog>();
  private readonly cwds = new Map<string, string>();
  private nextTick = Promise.withResolvers<undefined>();

  constructor(h: DeliveryHarness) {
    this.h = h;
    const tick = h.delivery.tick.bind(h.delivery);
    h.delivery.tick = async () => {
      await tick();
      this.nextTick.resolve(undefined);
      this.nextTick = Promise.withResolvers<undefined>();
    };
    const { client, dispatch } = h.spawn;
    const inner = { client: { ...client }, dispatch: { ...dispatch } };
    Object.assign(client, {
      execOnMachine: (params) => {
        const answer = this.answerPathQuestion(params);
        return answer === null ? inner.client.execOnMachine(params) : Promise.resolve(fakeHcExecResult(answer));
      },
      listTerminals: async (all) => {
        const listed = await inner.client.listTerminals(all);
        return { ...listed, terminals: listed.terminals.map((t) => this.view(t)) };
      },
      readTerminalScreen: (params) => {
        const shown = this.showing(params.terminal);
        if (shown === null) return inner.client.readTerminalScreen?.(params) ?? Promise.reject(rpcError("not_found"));
        const rows = shown === "blank" ? [""] : renderDialog(shown.dialog, shown.cursor).split("\n");
        return Promise.resolve({ text: rows.slice(-(params.lines ?? rows.length)).join("\n"), complete: true, how: "plain" });
      },
      waitTerminal: async (params) => {
        const address = params.terminal ?? "";
        const deadline = Date.now() + (params.timeout ?? 180) * 1_000;
        while (this.showing(address) !== null) {
          const [seen] = (await client.listTerminals(true)).terminals.filter((t) => t.address === address);
          const status = seen?.status?.state ?? null;
          if (status !== null) return { ended: true, reason: "status", terminal: address, status };
          if (Date.now() >= deadline) return { ended: false, reason: "timeout", terminal: address, status };
          await this.nextTick.promise;
        }
        return inner.client.waitTerminal?.(params) ?? Promise.reject(rpcError("not_found"));
      },
    } satisfies Partial<typeof client>);
    Object.assign(dispatch, {
      runTerminal: async (params) => {
        const created = await inner.dispatch.runTerminal(params);
        if (params.cwd !== undefined) this.cwds.set(created.address, params.cwd);
        if (this.dialog !== null && created.labels["orca.role"] !== "base") {
          this.open.set(created.address, { dialog: this.dialog, bornAt: Date.now(), cursor: this.dialog.initialCursor, consentedAt: null });
        }
        return this.view(created);
      },
      sendToTerminal: (params) => {
        if (this.showing(params.terminal) === null) return inner.dispatch.sendToTerminal(params);
        this.textsIntoDialog.push(params.text);
        return Promise.reject(rpcError("blocked"));
      },
      sendTerminalKeys: (params) => this.press(params),
    } satisfies Partial<typeof dispatch>);
  }

  /** 按登记的软链接算出真实路径。 */
  resolvePath(path: string): string {
    for (const [link, real] of this.links) {
      if (path === link) return real;
      if (path.startsWith(`${link}/`)) return `${real}${path.slice(link.length)}`;
    }
    return path;
  }

  private answerGitRepo(argv: readonly string[], text: string): ExecAnswer | null {
    const asksWorktreeList = text.includes("worktree") && text.includes("list") && text.includes("--porcelain");
    if (!text.includes("--git-common-dir") && !asksWorktreeList) return null;
    if (this.mainRepo === null) return { code: 128, stderr: "fatal: not a git repository\n" };
    const realRepo = this.resolvePath(this.mainRepo);
    if (asksWorktreeList) return { stdout: `worktree ${realRepo}\n\n` };
    const strippedByShell =
      (argv[0] === "sh" || argv[0] === "bash") && /\/\.{2}\b|\bcd\s+(?:--\s+)?\.{2}\b|\bdirname\b|%\/\\?\.git/u.test(text);
    return { stdout: `${strippedByShell ? realRepo : `${realRepo}/.git`}\n` };
  }

  /** 问路径的命令：属于哪个主仓库、真实位置在哪、主目录在哪；不是问这些的返回 null。 */
  private answerPathQuestion({ argv, cwd = "", machineName, onLocalCore = false }: RemoteExecParams): ExecAnswer | null {
    const text = argv.join(" ");
    const gitAnswer = this.answerGitRepo(argv, text);
    if (gitAnswer !== null) return gitAnswer;
    const home = onLocalCore || machineName === LOCAL_MACHINE_CODE ? homedir() : this.remoteHome;
    const asksHome = /^(?:\S*\/)?printenv HOME$/u.test(text) || /\$\{?HOME\b|(?:^|\s)~(?:\s|$)|\bcd\s*(?:&&|;)\s*pwd\b/u.test(text);
    if (asksHome) return { stdout: `${/\brealpath\b|\breadlink -f\b|\bpwd -P\b/u.test(text) ? this.resolvePath(home) : home}\n` };
    if (!/\brealpath\b|\breadlink -f\b|\bpwd -P\b|--show-toplevel/u.test(text)) return null;
    const asked = argv.findLast((arg) => arg.startsWith("/") && !/\/(?:realpath|readlink|git|sh)$/u.test(arg)) ?? cwd;
    return { stdout: `${this.resolvePath(asked)}\n` };
  }

  /** 这个终端现在停在哪个框上："blank" 是框还没画出来，null 是没有框。 */
  private showing(address: string): OpenDialog | "blank" | null {
    const entry = this.open.get(address);
    if (entry === undefined) return null;
    if (entry.consentedAt !== null && Date.now() - entry.consentedAt >= CLOSES_AFTER_MS) return null;
    return Date.now() - entry.bornAt < APPEARS_AFTER_MS ? "blank" : entry;
  }

  private view(terminal: HerdrTerminal): HerdrTerminal {
    const cwd = this.cwds.get(terminal.address) ?? terminal.cwd;
    const shown = this.showing(terminal.address);
    if (shown === null || terminal.state === "finished") return { ...terminal, cwd };
    if (shown === "blank") return { ...terminal, cwd, turn: 0, reported: false, status: null, status_ms: null };
    return { ...terminal, cwd, turn: 0, reported: true, status: shown.dialog.status, status_ms: shown.bornAt + APPEARS_AFTER_MS };
  }

  private async press(params: HerdrKeysParams): Promise<HerdrKeysResult> {
    for (const key of params.keys) {
      this.presses.push({ address: params.terminal, key });
      const shown = this.showing(params.terminal);
      if (shown === null || shown === "blank" || shown.consentedAt !== null) continue;
      if (key === "down") shown.cursor = Math.min(shown.cursor + 1, shown.dialog.options.length - 1);
      if (key === "up") shown.cursor = Math.max(shown.cursor - 1, 0);
      if (key !== "enter") continue;
      if (shown.cursor !== shown.dialog.consent) {
        this.open.delete(params.terminal);
        await this.h.core.finish(params.terminal);
        continue;
      }
      this.consents.push(params.terminal);
      this.consentedDialogs.push(shown.dialog);
      if (!this.stuck) shown.consentedAt = Date.now();
    }
    return { status: "blocked", turn: 0 };
  }
}

export interface TrustHarness extends DeliveryHarness {
  readonly dialogs: DialogCore;
}

export async function createTrustHarness(): Promise<TrustHarness> {
  const h = await createDeliveryHarness();
  return { ...h, dialogs: new DialogCore(h) };
}

export const ALIAS = "cc-main";
const CLAUDE_ROLES = ["lead", "dispatcher", "worker"] as const;

function resolveTrustProject(h: TrustHarness, cwd: string): ProjectSummary {
  if (h.dialogs.projectResolution === "other") return OTHER_PROJECT_SUMMARY;
  if (h.dialogs.projectResolution === "resolving") return RESOLVING_PROJECT_SUMMARY;
  const realCwd = h.dialogs.resolvePath(cwd);
  const realMain = h.dialogs.mainRepo === null ? "" : h.dialogs.resolvePath(h.dialogs.mainRepo);
  const isKnownOwnClone = realCwd === REPO || realCwd.startsWith(`${REPO}/`) || realCwd === SECOND_CLONE || realCwd.startsWith(`${SECOND_CLONE}/`);
  const isForeign = realCwd === FOREIGN_REPO || realCwd.startsWith(`${FOREIGN_REPO}/`) || (!isKnownOwnClone && realMain === FOREIGN_REPO);
  const id = isForeign ? FOREIGN_PROJECT_ID : PROJECT_ID;
  return ProjectSummarySchema.parse({ kind: "remote_repo", id, machineCode: null, name: isForeign ? "foreign" : "repo" });
}

/** 负责人、调度、工人都用 Claude，配同一个账号短名；`machineIds` 是写了账号绑定的那几台电脑。 */
export async function bootClaude(h: TrustHarness, machineIds: readonly string[] = ["hub-core-id", "box2-core-id"]): Promise<RunningServer> {
  const toml = [
    ...CLAUDE_ROLES.flatMap((role) => [`[roles.${role}]`, 'ai_program = "claude_code"', 'model = "claude-opus-5-5"', `account_alias = "${ALIAS}"`]),
    ...machineIds.flatMap((id) => ["[[account_bindings]]", `machine_id = "${id}"`, `account_alias = "${ALIAS}"`, 'adapter = "cswap"', 'account_ref = "1"']),
  ].join("\n");
  const projectResolver = {
    // 远端的目录要到那台电脑上去认；机器编号跟机器名说的不是同一台，就认不出来。
    resolveProject: ({ cwd, machineCode, hcMachineName }: { readonly cwd: string; readonly machineCode: string; readonly hcMachineName: string | null }) =>
      Promise.resolve((machineCode === LOCAL_MACHINE_CODE) === (hcMachineName === null) ? resolveTrustProject(h, cwd) : OTHER_PROJECT_SUMMARY),
    clearCache: () => undefined,
  };
  return (await boot(h, `${toml}\n`, h.spawn, { projectResolver })).server;
}

type ClaudeRole = (typeof CLAUDE_ROLES)[number];

export const PROMPT = "**Read the ticket first.** Then run `pnpm test`; don't push to \"main\".";
/** 一条起法：在 `cwd` 里起一个角色。 */
export interface Route<R extends ClaudeRole = "lead" | "dispatcher"> {
  readonly role: R;
  readonly machine: string;
  readonly start: (server: RunningServer, cwd: string) => Promise<ApiResult>;
  /** 起之前要先建好的组（不计入这次起失败该撤掉的东西）；返回真正去起角色的动作。 */
  readonly prepare: (server: RunningServer, cwd: string, repoPath?: string) => Promise<() => Promise<ApiResult>>;
}

export type AnyRoute = Route<ClaudeRole>;

export const LEAD_ROUTE: Route<"lead"> = {
  role: "lead",
  machine: LOCAL_MACHINE_CODE,
  start: (server, cwd) => call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: 1127, name: "lead-trust", cwd, prompt: PROMPT }),
  prepare: (server, cwd) => Promise.resolve(() => LEAD_ROUTE.start(server, cwd)),
};

/** 负责人起在开发设备上。 */
export const REMOTE_LEAD_ROUTE: Route<"lead"> = {
  role: "lead",
  machine: REMOTE,
  start: (server, cwd) => call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: 1127, name: "lead-trust", machine: REMOTE, cwd, prompt: PROMPT }),
  prepare: (server, cwd) => Promise.resolve(() => REMOTE_LEAD_ROUTE.start(server, cwd)),
};

export const DISPATCH_ROUTE: Route<"dispatcher"> = {
  role: "dispatcher",
  machine: LOCAL_MACHINE_CODE,
  start: (server, cwd) => call(server, "POST", "/work-groups/dispatch", { projectId: PROJECT_ID, event: PROMPT, name: "dispatch-trust", cwd }),
  prepare: (server, cwd) => Promise.resolve(() => DISPATCH_ROUTE.start(server, cwd)),
};

async function prepareMemberSpawn(server: RunningServer, cwd: string, repoPath: string = REPO): Promise<() => Promise<ApiResult>> {
  const { groupId } = await startGroup(server);
  const worktree = { originUrl: ORIGIN_URL, repoPath, worktreePath: cwd, branch: "feat/wk-trust", baseRef: "origin/main" };
  return () => spawn(server, groupId, { role: "worker", machine: REMOTE, name: "wk-trust", ticket: 855, prompt: PROMPT, worktree });
}

export const MEMBER_ROUTE: Route<"worker"> = {
  role: "worker",
  machine: REMOTE,
  start: async (server, cwd) => (await prepareMemberSpawn(server, cwd))(),
  prepare: (server, cwd, repoPath) => prepareMemberSpawn(server, cwd, repoPath),
};

export function launchedRole(h: TrustHarness, route: AnyRoute): RunRecord & { readonly address: string } {
  const run = h.spawn.started().find((item) => item.params.labels?.["orca.role"] === route.role);
  if (run === undefined) throw new Error(`no terminal.run for role ${route.role}; runs: ${JSON.stringify(h.spawn.runs.map((r) => r.params.labels))}`);
  return run;
}

/** 后台日志目录里全部日志文件的原文。 */
export function readLogs(h: TrustHarness): string {
  return readdirSync(h.root, { recursive: true, encoding: "utf8" })
    .filter((name) => name.includes(".jsonl")).map((name) => readFileSync(join(h.root, name), "utf8")).join("\n");
}

export interface Leftovers {
  readonly terminals: readonly string[];
  readonly slots: readonly string[];
  readonly files: readonly string[];
  readonly tokenStatus: number;
  /** 还记着的工作组编号。 */
  readonly groups: string;
}

/** 起失败以后还剩下什么：活着的角色终端（底座不算）、名额、角色目录与新建工作目录里的文件、凭证还能不能用、工作组。 */
export async function leftoversOf(h: TrustHarness, server: RunningServer, route: AnyRoute): Promise<Leftovers> {
  const { env = {}, cwd } = launchedRole(h, route).params;
  const dir = env["PATH"]?.split(":")[0] ?? "";
  const tokenFile = env["ORCA_TOKEN_FILE"] ?? "";
  const written = h.spawn.writes.filter((w) => w.path === posix.normalize(tokenFile)).at(-1);
  if (written === undefined) throw new Error(`no credential file was written at ${tokenFile}`);
  const { token } = parseJson(written.data.toString("utf8"), RestrictedCredentialFileSchema);
  const listed = await h.core.client.listTerminals(true);
  const worktreeFiles = route.machine === REMOTE && cwd !== undefined ? h.spawn.leftovers(REMOTE, cwd) : [];
  return {
    terminals: listed.terminals.filter((t) => t.labels["orca.role"] !== undefined && t.labels["orca.role"] !== "base").map((t) => t.address),
    slots: await allSlotRefs(server),
    files: [...h.spawn.leftovers(route.machine, dir), ...worktreeFiles],
    tokenStatus: await tokenStatus(server, token),
    groups: (await call(server, "GET", "/work-groups")).text,
  };
}
