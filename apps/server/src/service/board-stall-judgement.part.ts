import { createProcessTreeCpuProbe } from "../adapters/process-cpu-probe.ts";
import { isKnownExternalWait } from "./agent-waiting-on.ts";
import type { BoardService } from "./board-service.ts";
import type { StallRound } from "./board-stall-judgement.ts";
import { defineServicePart } from "./service-parts.ts";
import {
  createWatchdogInspectService, type WatchdogInspectOptions, type WatchdogInspectService,
} from "./watchdog-inspect.ts";

declare module "./service-parts.ts" {
  interface ServicePartRegistry { readonly boardStallJudgementService: BoardStallJudge }
}

async function judgeRound(watchdog: WatchdogInspectService): Promise<StallRound> {
  const { stallMinutes, terminals } = await watchdog.judge();
  return {
    stallMinutes,
    verdicts: terminals.map(({ source: { terminalId, snapshot }, judgement }) => ({
      terminalId,
      lastActivityAtMs: snapshot.lastActivityAtMs,
      externalWait: isKnownExternalWait(snapshot.waitingOn),
      reasonKind: judgement.reasonKind,
      confirmNextRound: judgement.confirmNextRound,
      eventKey: judgement.eventKey,
      backgroundHold: judgement.backgroundHold,
      hasOwnBackground: judgement.hasOwnBackground,
    })),
  };
}

export interface BoardStallJudgeOptions extends Omit<WatchdogInspectOptions, "cpuProbe"> {
  readonly cpuProbe?: WatchdogInspectOptions["cpuProbe"];
}

export interface BoardStallJudge {
  /** Judges once and hands the board the result, unless `signal` was aborted meanwhile. */
  runRound(signal?: AbortSignal): Promise<void>;
}

/** Also for callers that run a board service without the service parts and drive the rounds themselves. */
export function createBoardStallJudge(
  options: BoardStallJudgeOptions & { readonly boardService: Pick<BoardService, "applyStallRound"> },
): BoardStallJudge {
  const watchdog = createWatchdogInspectService({ ...options, cpuProbe: options.cpuProbe ?? createProcessTreeCpuProbe() });
  return {
    async runRound(signal) {
      const round = await judgeRound(watchdog);
      if (signal?.aborted !== true) options.boardService.applyStallRound?.(round);
    },
  };
}

export const part = defineServicePart({
  name: "boardStallJudgementService",
  create: (deps) => {
    const judge = createBoardStallJudge({
      herdrClient: deps.herdrClient, boardService: deps.boardService, store: deps.store,
      knownCommands: deps.config.agents.known_commands, getOrchestration: deps.getOrchestration,
      getSessionEndReason: (terminalId) => deps.workGroupService.getSessionEndReason?.(terminalId) ?? null,
      logger: deps.logger, now: deps.now,
    });
    const closed = new AbortController();
    let timer: NodeJS.Timeout | null = null;
    let running = false;
    const runUnlessBusy = (): void => {
      if (running || closed.signal.aborted) return;
      running = true;
      judge.runRound(closed.signal)
        .catch((err: unknown) => { deps.logger.debug("board_stall_round_failed", { error: err }); })
        .finally(() => { running = false; });
    };
    return {
      service: judge,
      start: () => {
        runUnlessBusy();
        timer = setInterval(runUnlessBusy, deps.config.herdr.machine_poll_interval_ms);
      },
      close: () => {
        closed.abort();
        if (timer !== null) clearInterval(timer);
      },
    };
  },
});
