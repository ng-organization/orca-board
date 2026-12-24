import { createProcessTreeCpuProbe } from "../adapters/process-cpu-probe.ts";
import { isKnownExternalWait } from "./agent-waiting-on.ts";
import type { StallRound } from "./board-stall-judgement.ts";
import { defineServicePart } from "./service-parts.ts";
import { createWatchdogInspectService, type WatchdogInspectService } from "./watchdog-inspect.ts";
import { findBackgroundTasks } from "./watchdog-wait-commands.ts";

/** Judges every AI terminal over and over and hands the board what it found. */
interface BoardStallJudgementService {
  /** Starts a round unless one is still under way. */
  runRound(): void;
}

declare module "./service-parts.ts" {
  interface ServicePartRegistry { readonly boardStallJudgementService: BoardStallJudgementService }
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
      hasBackgroundTasks: findBackgroundTasks(snapshot.terminal).length > 0,
    })),
  };
}

export const part = defineServicePart({
  name: "boardStallJudgementService",
  create: (deps) => {
    const watchdog = createWatchdogInspectService({
      herdrClient: deps.herdrClient, boardService: deps.boardService, store: deps.store,
      knownCommands: deps.config.agents.known_commands, cpuProbe: createProcessTreeCpuProbe(),
      getOrchestration: deps.getOrchestration,
      logger: deps.logger, now: deps.now,
    });
    let timer: NodeJS.Timeout | null = null;
    let running = false;
    let closed = false;
    const runRound = (): void => {
      if (running || closed) return;
      running = true;
      judgeRound(watchdog)
        .then((round) => { if (!closed) deps.boardService.applyStallRound?.(round); })
        .catch((err: unknown) => { deps.logger.debug("board_stall_round_failed", { error: err }); })
        .finally(() => { running = false; });
    };
    return {
      service: { runRound },
      start: () => {
        runRound();
        timer = setInterval(runRound, deps.config.herdr.machine_poll_interval_ms);
      },
      close: () => {
        closed = true;
        if (timer !== null) clearInterval(timer);
      },
    };
  },
});
