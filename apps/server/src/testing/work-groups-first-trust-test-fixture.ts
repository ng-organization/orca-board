// 验收夹具：起负责人、起调度时，Claude 一启动就停在框上。
// 在「起人以后把任务送到」那套假 herdr-core（DeliveryCore）外面再包一层，只补一样东西：角色终端先停在一个框上，按对了键才往下走。
//
// - 框起来一小会儿才出现，出现之前没报过状态；按了同意，框再过一小会儿才收走（收走之前读到的还是旧画面）。
//   收走以后的状态、收字照 DeliveryCore 的时间线。
// - 按键照真画面：上下移光标，回车选中；选中不同意的那项，程序退出。停在框上时发话一律拒收（blocked），一个字也送不进去。
// - 认项目：每个目录都是本组的项目。git rev-parse --git-common-dir 一律答 REPO。
// - 查真实位置认这几种问法：realpath、readlink -f、pwd -P、git rev-parse --show-toplevel。
// - 主目录就是这个进程的主目录（负责人、调度只起在主控机上）。查主目录认这几种问法：printenv HOME、sh 里写 $HOME 或 ~、cd 后不带参数再 pwd -P。
// - 列终端、起终端的返回、等终端、读屏从同一处算。推送的事件没有跟着改，仍是 DeliveryCore 的状态。
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { LOCAL_MACHINE_CODE, ProjectSummarySchema, RestrictedCredentialFileSchema, parseJson } from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrKeysParams, HerdrKeysResult, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { renderDialog, type Dialog } from "./claude-startup-dialogs-test-fixture.ts";
import { PROJECT_ID, boot, call } from "./work-groups-805-test-fixture.ts";
import type { RunRecord } from "./work-groups-855-core-test-fixture.ts";
import { allSlotRefs, tokenStatus } from "./work-groups-855-test-fixture.ts";
import { createDeliveryHarness, rpcError, type DeliveryHarness } from "./work-groups-spawn-delivery-test-fixture.ts";

const APPEARS_AFTER_MS = 400;
const CLOSES_AFTER_MS = 600;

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

/** 工作目录是从这个主仓库分出来的。 */
export const REPO = "/srv/orca/repos/repo";

class DialogCore {
  /** 之后起的角色终端停在这个框上；null 就是没有框。 */
  dialog: Dialog | null = null;
  /** 按了同意也没反应，框一直在。 */
  stuck = false;
  /** 软链接：左边的路径真实位置在右边。 */
  readonly links = new Map<string, string>();
  readonly presses: KeyPress[] = [];
  /** 每次选中「同意」的那一下按在哪个终端上。 */
  readonly consents: string[] = [];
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

  /** 问路径的命令：属于哪个主仓库、真实位置在哪、主目录在哪；不是问这些的返回 null。 */
  private answerPathQuestion({ argv, cwd = "" }: RemoteExecParams): { readonly stdout: string } | null {
    if (argv.includes("--git-common-dir")) return { stdout: `${REPO}/.git\n` };
    const text = argv.join(" ");
    const asksHome = /^(?:\S*\/)?printenv HOME$/u.test(text) || /\$\{?HOME\b|(?:^|\s)~(?:\s|$)|\bcd\s*(?:&&|;)\s*pwd\b/u.test(text);
    if (asksHome) return { stdout: `${homedir()}\n` };
    if (!/\brealpath\b|\breadlink -f\b|\bpwd -P\b|--show-toplevel/u.test(text)) return null;
    const [, real] = [...this.links].find(([link]) => cwd === link || text.includes(link)) ?? [];
    const asked = argv.findLast((arg) => arg.startsWith("/") && !/\/(?:realpath|readlink|git|sh)$/u.test(arg)) ?? cwd;
    return { stdout: `${real ?? asked}\n` };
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
const CLAUDE_ROLES = ["lead", "dispatcher"] as const;

/** 负责人、调度都用 Claude，配同一个账号短名；`machineIds` 是写了账号绑定的那几台电脑。 */
export async function bootClaude(h: TrustHarness, machineIds: readonly string[] = ["hub-core-id"]): Promise<RunningServer> {
  const toml = [
    ...CLAUDE_ROLES.flatMap((role) => [`[roles.${role}]`, 'ai_program = "claude_code"', 'model = "claude-opus-5-5"', `account_alias = "${ALIAS}"`]),
    ...machineIds.flatMap((id) => ["[[account_bindings]]", `machine_id = "${id}"`, `account_alias = "${ALIAS}"`, 'adapter = "cswap"', 'account_ref = "1"']),
  ].join("\n");
  const project = ProjectSummarySchema.parse({ kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "repo" });
  const projectResolver = { resolveProject: () => Promise.resolve(project), clearCache: () => undefined };
  return (await boot(h, `${toml}\n`, h.spawn, { projectResolver })).server;
}

export const PROMPT = "**Read the ticket first.** Then run `pnpm test`; don't push to \"main\".";
/** 一条起法：在 `cwd` 里起一个角色。 */
export interface Route {
  readonly role: (typeof CLAUDE_ROLES)[number];
  readonly start: (server: RunningServer, cwd: string) => Promise<ApiResult>;
}

export const LEAD_ROUTE: Route = {
  role: "lead",
  start: (server, cwd) => call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: 1127, name: "lead-trust", cwd, prompt: PROMPT }),
};

export const DISPATCH_ROUTE: Route = {
  role: "dispatcher",
  start: (server, cwd) => call(server, "POST", "/work-groups/dispatch", { projectId: PROJECT_ID, event: PROMPT, name: "dispatch-trust", cwd }),
};

export function launchedRole(h: TrustHarness, route: Route): RunRecord & { readonly address: string } {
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

/** 起失败以后还剩下什么：活着的角色终端（底座不算）、名额、角色目录里的文件、凭证还能不能用、工作组。 */
export async function leftoversOf(h: TrustHarness, server: RunningServer, route: Route): Promise<Leftovers> {
  const { env = {} } = launchedRole(h, route).params;
  const dir = env["PATH"]?.split(":")[0] ?? "";
  const tokenFile = env["ORCA_TOKEN_FILE"] ?? "";
  const written = h.spawn.writes.filter((w) => w.path === posix.normalize(tokenFile)).at(-1);
  if (written === undefined) throw new Error(`no credential file was written at ${tokenFile}`);
  const { token } = parseJson(written.data.toString("utf8"), RestrictedCredentialFileSchema);
  const listed = await h.core.client.listTerminals(true);
  return {
    terminals: listed.terminals.filter((t) => t.labels["orca.role"] !== undefined && t.labels["orca.role"] !== "base").map((t) => t.address),
    slots: await allSlotRefs(server),
    files: h.spawn.leftovers(LOCAL_MACHINE_CODE, dir),
    tokenStatus: await tokenStatus(server, token),
    groups: (await call(server, "GET", "/work-groups")).text,
  };
}
