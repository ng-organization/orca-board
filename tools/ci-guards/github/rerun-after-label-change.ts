import { formatUnknownError } from "../../quality/check-shared.ts";
import {
  getWorkflowRun,
  listWorkflowRunsForHeadSha,
  requestWorkflowRunAction,
  type WorkflowRunSummary,
} from "./github-actions-api.ts";
import { fetchPullRequestDetails, type GitHubApiClientOptions } from "./github-api.ts";

/**
 * 每遍检查多久查一次。10 秒：一遍等满 7 分钟查四十来次，一个 PR 两遍约 90 次。
 * GITHUB_TOKEN 每个仓库每小时 1000 次；同一张工单一次只跑一条流程（见工作流的 concurrency）。
 */
const POLL_INTERVAL_MS = 10_000;
/** 普通取消等多久。12-23 的记录里，机器空时取消后二十秒内就结束；一分钟还没完就是收尾的 job 在排队。 */
const CANCEL_WAIT_MS = 60_000;
/** 强制取消等多久。GitHub 文档：取消 5 分钟后服务器才强行终止还在跑的 job，多留 1 分钟。 */
const FORCE_CANCEL_WAIT_MS = 360_000;
/**
 * 整个程序最多等到开工后多久，到点就不再等、去留言。各遍同时等，最坏是上面两段加起来 7 分钟，
 * 再留 2 分钟给查 PR 列表。必须比 sync-issue-label-ci.yml 的 timeout-minutes 短，差额用来留言。
 */
const TOTAL_WAIT_MS = 540_000;

export interface WaitRunCompletionOptions {
  readonly pollIntervalMs?: number;
  /** 普通取消、强制取消各等多久；不传就用各自的默认值。 */
  readonly timeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface WaitPlan {
  readonly pollIntervalMs: number;
  readonly stages: readonly {
    readonly action: "cancel" | "force-cancel";
    readonly waitMs: number;
  }[];
  readonly deadlineMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export interface RerunContext {
  readonly client: GitHubApiClientOptions;
  readonly prNumber: number;
  readonly labelChangedAtMs: number;
  readonly plan: WaitPlan;
}

export type RerunOutcome =
  /** fromAttempt：重跑以前是第几次运行。 */
  | { readonly kind: "restarted"; readonly fromAttempt: number }
  | { readonly kind: "untouched"; readonly note: string }
  | {
      readonly kind: "failed";
      /** never-ended：取消了一直不结束；not-restarted：已经结束，但没能重新跑起来。 */
      readonly stage: "never-ended" | "not-restarted";
      readonly reason: string;
      /** 最后一次查到的样子，留言照它写。 */
      readonly run: WorkflowRunSummary;
    };

export interface HandledRun {
  readonly run: WorkflowRunSummary;
  readonly outcome: RerunOutcome;
}

/** 只有它设了按 PR 的并发组：同一个 PR 重跑一遍，会把正在跑的另一遍挤掉。 */
const CI_PATH = ".github/workflows/ci.yml";

/** 要跟着标签重跑的两个工作流。名字写死：run.name 取自 PR 里的文件，作者能改，不能放进机器人的留言。 */
export const CHECK_NAMES: ReadonlyMap<string, string> = new Map([
  [CI_PATH, "ci"],
  [".github/workflows/pr-policy-guard.yml", "pr-policy-guard"],
]);

/** 这个提交上，两个工作流各自最新的一遍。 */
export async function listLatestCheckRuns(
  client: GitHubApiClientOptions,
  headSha: string,
): Promise<readonly WorkflowRunSummary[]> {
  const byPath = new Map<string, WorkflowRunSummary>();
  for (const run of await listWorkflowRunsForHeadSha(client, headSha)) {
    if (!CHECK_NAMES.has(run.path)) continue;
    if (run.event !== "pull_request" && run.event !== "pull_request_target") continue;
    const existing = byPath.get(run.path);
    if (existing === undefined || run.id > existing.id) {
      byPath.set(run.path, run);
    }
  }
  return [...byPath.values()];
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

/** 总时限从调用这一刻算起，所以要在程序一开工时就调用。 */
export function createWaitPlan(options: WaitRunCompletionOptions): WaitPlan {
  const now = options.now ?? Date.now;
  return {
    pollIntervalMs: options.pollIntervalMs ?? POLL_INTERVAL_MS,
    stages: [
      { action: "cancel", waitMs: options.timeoutMs ?? CANCEL_WAIT_MS },
      { action: "force-cancel", waitMs: options.timeoutMs ?? FORCE_CANCEL_WAIT_MS },
    ],
    deadlineMs: now() + TOTAL_WAIT_MS,
    sleep: options.sleep ?? defaultSleep,
    now,
  };
}

function startedAfterLabel(context: RerunContext, run: WorkflowRunSummary): boolean {
  return run.startedAtMs !== null && run.startedAtMs > context.labelChangedAtMs;
}

/**
 * 检查开跑时才读标签，晚于标签变动开跑、又没被取消的，本来就会读到新标签，不用碰。
 * 同一秒或读不到开始时间的按早于算。
 */
function isFresh(context: RerunContext, run: WorkflowRunSummary): boolean {
  return startedAfterLabel(context, run) && run.conclusion !== "cancelled";
}

async function readRun(
  context: RerunContext,
  runId: number,
): Promise<{ readonly run: WorkflowRunSummary | null; readonly problem: string }> {
  try {
    return { run: await getWorkflowRun(context.client, runId), problem: "" };
  } catch (err: unknown) {
    return { run: null, problem: `（${formatUnknownError(err)}）` };
  }
}

/** 查到它结束，或者到这一段的时限。hit：头一次查到的运行次数就比发请求以前大。 */
async function waitForEnd(
  context: RerunContext,
  before: WorkflowRunSummary,
  waitMs: number,
): Promise<{ readonly run: WorkflowRunSummary; readonly hit: boolean; readonly problem: string }> {
  const { plan } = context;
  const deadlineMs = Math.min(plan.now() + waitMs, plan.deadlineMs);
  let firstRead: WorkflowRunSummary | null = null;
  let latest = before;
  for (;;) {
    // 一次没查到不等于没结束：接着查；一直查不到的，原因写进最后的报错。
    const read = await readRun(context, before.id);
    firstRead ??= read.run;
    latest = read.run ?? latest;
    const remainingMs = deadlineMs - plan.now();
    if (latest.status === "completed" || remainingMs <= 0) {
      const hit = firstRead !== null && firstRead.attempt > before.attempt;
      return { run: latest, hit, problem: read.problem };
    }
    await plan.sleep(Math.min(plan.pollIntervalMs, remainingMs));
  }
}

/**
 * 先普通取消；等够了还不结束，再强制取消（能越过收尾 job 的 if: always()）。
 * 途中看到它已经晚于标签重新跑起来，是别的流程重跑的，把这一段等完，没被取消就收工。
 * 但已经被取消打中的（beingCancelled）迟早会停，哪怕还在跑也不能收工：
 * 发完取消头一次查到的运行次数就变大了，说明这一下打在了别人刚重跑的那次上。
 */
async function cancelUntilSettled(
  context: RerunContext,
  original: WorkflowRunSummary,
  alreadyBeingCancelled: boolean,
): Promise<{ readonly settled: boolean; readonly run: WorkflowRunSummary; readonly problem: string }> {
  let run = original;
  let beingCancelled = alreadyBeingCancelled;
  let requestProblems = "";
  let lastProblem = "";
  for (const stage of context.plan.stages) {
    const requested = await requestWorkflowRunAction(context.client, original.id, stage.action);
    if (!requested.ok) requestProblems += `（${stage.action} 请求返回 ${requested.message}）`;
    const waited = await waitForEnd(context, run, stage.waitMs);
    run = waited.run;
    lastProblem = waited.problem;
    beingCancelled ||= waited.hit;
    if (run.status === "completed" || (!beingCancelled && isFresh(context, run))) {
      return { settled: true, run, problem: "" };
    }
  }
  return { settled: false, run, problem: `${requestProblems}${lastProblem}` };
}

/** 现在还该不该管这一遍。skip 不为 null 就是不该，写明原因；problem 是没查清的原因。 */
async function readWhetherStillWanted(
  context: RerunContext,
  run: WorkflowRunSummary,
): Promise<{ readonly skip: string | null; readonly problem: string | null }> {
  try {
    const pr = await fetchPullRequestDetails(context.client, context.prNumber);
    if (pr.closed) return { skip: "所在的 PR 已经关掉，不再重跑", problem: null };
    if (pr.headSha !== run.headSha) {
      return { skip: "属于旧提交，PR 已经推了新提交，不再重跑", problem: null };
    }
    const latestRuns = await listLatestCheckRuns(context.client, run.headSha);
    const replaced = latestRuns.some((other) => other.path === run.path && other.id > run.id);
    return { skip: replaced ? "已经有更新的一遍，不再重跑旧的" : null, problem: null };
  } catch (err: unknown) {
    return { skip: null, problem: formatUnknownError(err) };
  }
}

const ALREADY_FRESH: RerunOutcome = {
  kind: "untouched",
  note: "在标签变动之后才开始，本来就会读到新标签，不用重跑",
};

async function rerunEndedRun(
  context: RerunContext,
  run: WorkflowRunSummary,
): Promise<RerunOutcome> {
  // 重跑旧的会把同一个 PR 更新的那遍挤掉，所以查不清时宁可不重跑，留言让人来。
  const wanted = await readWhetherStillWanted(context, run);
  if (wanted.skip !== null) return { kind: "untouched", note: wanted.skip };
  if (wanted.problem !== null) {
    return { kind: "failed", stage: "not-restarted", reason: wanted.problem, run };
  }
  const requested = await requestWorkflowRunAction(context.client, run.id, "rerun");
  if (requested.ok) return { kind: "restarted", fromAttempt: run.attempt };
  // 被拒也可能是别的流程抢先重跑了：收尾那一轮会重新查到，不在这里单独判断。
  return { kind: "failed", stage: "not-restarted", reason: requested.message, run };
}

async function attemptRerun(
  context: RerunContext,
  run: WorkflowRunSummary,
  beingCancelled: boolean,
): Promise<RerunOutcome> {
  const ended = run.status === "completed";
  if (isFresh(context, run) && (ended || !beingCancelled)) return ALREADY_FRESH;
  if (ended) return rerunEndedRun(context, run);
  const waited = await cancelUntilSettled(context, run, beingCancelled);
  if (!waited.settled) {
    const reason = `取消和强制取消以后，等它结束超时${waited.problem}`;
    return { kind: "failed", stage: "never-ended", reason, run: waited.run };
  }
  return isFresh(context, waited.run) ? ALREADY_FRESH : rerunEndedRun(context, waited.run);
}

async function rerunAfterLabelChange(
  context: RerunContext,
  run: WorkflowRunSummary,
  beingCancelled: boolean,
): Promise<RerunOutcome> {
  const outcome = await attemptRerun(context, run, beingCancelled);
  if (outcome.kind !== "failed") return outcome;
  // 折腾期间 PR 关了、换了新提交或新起了一遍的，旧的没跑成也无所谓，不该去打扰看 PR 的人。
  const wanted = await readWhetherStillWanted(context, run);
  return wanted.skip === null ? outcome : { kind: "untouched", note: wanted.skip };
}

/** 上一轮已经处理妥当、或者再试也没用的，沿用；返回 null 就是还得再处理。 */
function keepEarlierOutcome(
  run: WorkflowRunSummary,
  earlier: RerunOutcome | undefined,
): RerunOutcome | null {
  if (earlier?.kind === "restarted") {
    // 列表可能还没更新到刚重跑的那次；只有看到那次也被取消了，才算没跑成。
    const cancelledAgain = run.attempt > earlier.fromAttempt && run.conclusion === "cancelled";
    return cancelledAgain ? null : earlier;
  }
  const stillStuck =
    earlier?.kind === "failed" && earlier.stage === "never-ended" && run.status !== "completed";
  return stillStuck ? earlier : null;
}

/**
 * 上一轮重跑 ci 的当口，同一个 PR 又新起了一遍：它会被我们的重跑挤掉，只是还没显示已取消。
 * 比我们重跑的那次开始得更晚的，是它挤掉了我们，不算。查不到我们那次何时开始的，按被挤掉算。
 */
async function isDisplacedByOurRerun(
  context: RerunContext,
  run: WorkflowRunSummary,
  earlier: readonly HandledRun[],
): Promise<boolean> {
  if (run.path !== CI_PATH) return false;
  for (const { run: ours, outcome } of earlier) {
    if (outcome.kind !== "restarted" || ours.path !== run.path || ours.id >= run.id) continue;
    const { run: restarted } = await readRun(context, ours.id);
    const known = restarted !== null && restarted.attempt > outcome.fromAttempt;
    const restartedAtMs = known ? restarted.startedAtMs : null;
    return restartedAtMs === null || run.startedAtMs === null || run.startedAtMs <= restartedAtMs;
  }
  return false;
}

/**
 * 让这一遍检查照新标签重跑；不需要重跑、或者没能重跑成，都写在返回值里，不抛错。
 * earlier 是上一轮处理过的几遍，第一轮传空。
 */
export async function handleLatestRun(
  context: RerunContext,
  run: WorkflowRunSummary,
  earlier: readonly HandledRun[],
): Promise<RerunOutcome> {
  const before = earlier.find((handled) => handled.run.id === run.id)?.outcome;
  const kept = keepEarlierOutcome(run, before);
  if (kept !== null) return kept;
  const displaced = await isDisplacedByOurRerun(context, run, earlier);
  return rerunAfterLabelChange(context, run, displaced);
}
