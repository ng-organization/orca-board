// #1342 验收夹具的换负责人那一半：t1 额度用完，巡检把它换掉，途中按新的换人顺序（#1555、#1590）插话。
import type { AccountBindingEntry, AiProgramEntry, RoleEntry, SupervisorNotice } from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createWorkGroupService } from "../service/work-group-service.ts";
import { GROUP_A, OWNER, onAsksCleanup, type AsksRig, type ServiceDeps } from "./work-group-asks-test-fixture.ts";
import { SupervisorCore } from "./work-groups-supervisor-core-test-fixture.ts";

const PROGRAM: AiProgramEntry =
  { id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", command: ["agy"], modelVendorRules: { gemini: "google" }, statusReporting: "osc7501" };
const LEAD_ROLE: RoleEntry =
  { id: "lead", layer: 2, displayName: "Lead", summary: "Lead", invocation: "cli", aiProgram: "agy", model: "gemini-4-neon-high", accountAlias: "acct-a",
    canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only" };
const BINDINGS: readonly AccountBindingEntry[] = ["acct-a", "acct-b"].map((accountAlias) =>
  ({ machineId: "m1", accountAlias, adapter: "custom", command: "acct-run", extraArgs: ["--account", accountAlias] }));
/** 换上来的新负责人的终端。 */
export const NEW_LEAD = "t51";

/** 接手提示的开头；后面的补充开头多一个 `Update`，不算。 */
export const TAKEOVER_PROMPT_HEAD = "# Lead Takeover Context\n";

/**
 * 换负责人途中插一手的地方，按先后：`stalled`、`quota`（旧的还是负责人）、`launching`（正在起新终端）、`sending`（接手提示正要发，
 * 抛错就是没发成）、`swapping`（提示送到了、花名册还没换）、`rereading`（花名册换了、旧的停了，为补充重读收件箱之前）；
 * 一次换人里各插一次。`inboxRead` 顶替换人途中的两次重读（`prompt` 给接手提示的、`update` 给补充的），返回 `undefined` 就照常读。
 */
export interface RelaunchHooks extends Readonly<Partial<Record<"stalled" | "quota" | "launching" | "swapping" | "rereading", () => Promise<unknown>>>> {
  readonly inboxRead?: (during: "prompt" | "update") => { readonly value: null; readonly version: number } | undefined;
  readonly sending?: (prompt: string) => unknown;
}
interface Relaunched {
  /** 这一轮里关于换号的提醒。 */
  readonly notices: readonly SupervisorNotice[];
  /** 起过几个新终端。 */
  readonly runs: () => number;
  /** 再巡检一轮，返回关于负责人和换号的提醒。 */
  readonly patrolAgain: () => Promise<readonly SupervisorNotice[]>;
}

type HookedPorts = Pick<ServiceDeps, "herdrClient" | "herdrDispatch"> & { readonly done: () => void };

/** `done` 之后读写照常：这次换人过去了。下一次起新终端时插话照样生效。 */
function hookRelaunch(core: SupervisorCore, hooks: RelaunchHooks): HookedPorts {
  const missing = (method: string): Promise<never> => Promise.reject(new Error(`fake herdr-core has no ${method}`));
  const getDoc: NonNullable<ServiceDeps["herdrClient"]["getDoc"]> = (params) => core.client.getDoc?.(params) ?? missing("getDoc");
  const setDoc: NonNullable<HerdrDispatchPort["setDoc"]> = (params) => core.dispatch.setDoc?.(params) ?? missing("setDoc");
  let step: "before" | "launched" | "swapped" | "reread" = "before";
  // 插话里答复自己也读收件箱，那些读照常读。
  let inHook = false;
  const during = async (hook: (() => unknown) | undefined): Promise<void> => {
    inHook = true;
    try {
      await hook?.();
    } finally {
      inHook = false;
    }
  };
  const reread = async (params: Parameters<typeof getDoc>[0], read: "prompt" | "update") => hooks.inboxRead?.(read) ?? getDoc(params);
  return {
    done: () => { step = "before"; },
    herdrClient: {
      ...core.client,
      getDoc: async (params) => {
        if (params.name !== `oin-${GROUP_A}` || inHook || step === "before" || step === "reread") return getDoc(params);
        if (step === "launched") return reread(params, "prompt");
        step = "reread";
        await during(hooks.rereading);
        return reread(params, "update");
      },
    },
    herdrDispatch: {
      ...core.dispatch,
      runTerminal: async (params) => { await during(hooks.launching); step = "launched"; return core.dispatch.runTerminal(params); },
      setDoc: async (params) => {
        if (params.name === `owg-${GROUP_A}` && step === "launched") { await during(hooks.swapping); step = "swapped"; }
        return setDoc(params);
      },
      sendToTerminal: async (params) => {
        const { sending } = hooks;
        if (params.terminal === NEW_LEAD && params.text.startsWith(TAKEOVER_PROMPT_HEAD)) await during(sending === undefined ? undefined : () => sending(params.text));
        return core.dispatch.sendToTerminal(params);
      },
    },
  };
}

/** t1 额度用完停住，巡检一轮把它换成 NEW_LEAD；从「等全部组」的正式入口走。 */
export async function relaunchLead(rig: AsksRig, hooks: RelaunchHooks): Promise<Relaunched> {
  const core = new SupervisorCore(rig.core, { now: rig.now, nowMs: () => rig.now().getTime(), advanceMinutes: () => undefined });
  const { done, ...ports } = hookRelaunch(core, hooks);
  rig.client = ports.herdrClient;
  core.setScreen("t1", "Wait until quota resets (in 2h).");
  await core.setStatus("t1", "blocked");
  await hooks.stalled?.();
  let quotaReads = 0;
  const listQuota = async (): Promise<never> => {
    quotaReads += 1;
    if (quotaReads === 1) await hooks.quota?.();
    throw new Error("quota is offline");
  };
  const groups = createWorkGroupService({
    ...rig.serviceDeps(), ...ports, configVersion: "a".repeat(64), roles: [LEAD_ROLE], aiPrograms: [PROGRAM], accountBindings: BINDINGS, getApiBaseUrl: () => "local-api", authService: createAuthService({ store: rig.store, logger: rig.logger, credentialFileStore: null, ownerTokenOverride: null }),
    quotaService: { listQuota, resolveAgentQuotaAccount: () => null, dispose: () => undefined },
  });
  onAsksCleanup(() => { groups.close(); });
  const patrol = async (...prefixes: readonly string[]): Promise<readonly SupervisorNotice[]> => {
    const result = await groups.waitAllWorkGroups(OWNER.identity, { timeoutSeconds: 0.05, includeMainAhead: false });
    if (!result.ok) throw new Error(`patrol failed: ${JSON.stringify(result)}`);
    return result.output.notices.filter((notice) => notice.groupId === GROUP_A && prefixes.some((prefix) => notice.kind.startsWith(prefix)));
  };
  const notices = await patrol("quota_");
  done();
  return { notices, runs: () => core.runs.length, patrolAgain: () => patrol("lead_", "quota_") };
}
