import { createProcessTreeCpuProbe } from "../adapters/process-cpu-probe.ts";
import { defineServicePart } from "./service-parts.ts";
import { createWatchdogInspectService, type WatchdogInspectService } from "./watchdog-inspect.ts";

declare module "./service-parts.ts" {
  interface ServicePartRegistry { readonly watchdogInspectService: WatchdogInspectService }
}

export const part = defineServicePart({
  name: "watchdogInspectService",
  create: (deps) => ({
    service: createWatchdogInspectService({
      herdrClient: deps.herdrClient, boardService: deps.boardService, store: deps.store,
      knownCommands: deps.config.agents.known_commands, cpuProbe: createProcessTreeCpuProbe(),
      getOrchestration: deps.getOrchestration,
      getSessionEndReason: (terminalId) => deps.workGroupService.getSessionEndReason?.(terminalId) ?? null,
      logger: deps.logger, now: deps.now,
    }),
  }),
});
