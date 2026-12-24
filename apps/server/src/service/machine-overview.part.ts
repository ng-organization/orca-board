import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { MachineLoadService } from "./machine-load-service.ts";
import { MachineOverviewService, type MachineOverviewTarget } from "./machine-overview-service.ts";
import { defineServicePart, type ServicePartDeps } from "./service-parts.ts";

declare module "./service-parts.ts" {
  interface ServicePartRegistry {
    readonly machineOverviewService: Pick<MachineOverviewService, "list">;
  }
}

/** The machines the board itself knows, under the names it shows everywhere else. Writes nothing. */
function listTargets(boardService: ServicePartDeps["boardService"]): readonly MachineOverviewTarget[] {
  const label = (code: MachineOverviewTarget["machineCode"]) => boardService.getMachineLabel?.(code) ?? null;
  const local: MachineOverviewTarget = {
    machineCode: LOCAL_MACHINE_CODE,
    // The local probe reads this process's own host and never hands a name to `hc`.
    machineName: "",
    machineLabel: label(LOCAL_MACHINE_CODE),
    isLocal: true,
    connected: true,
  };
  const remotes = boardService.listMachineStates().map((machine) => ({
    machineCode: machine.machineCode,
    machineName: machine.hcMachineName,
    machineLabel: label(machine.machineCode),
    isLocal: false,
    connected: machine.state === "connected",
  }));
  return [local, ...remotes];
}

export const part = defineServicePart({
  name: "machineOverviewService",
  create({ boardService, herdrClient, getOrchestration, logger, now }) {
    const nowMs = () => now().getTime();
    // Kept for the life of the server, so that requests close together share one probe.
    const loadService = new MachineLoadService({
      // Its own connection, closed after use: the shared one runs one command at a time, so a long `git fetch` would block the probe.
      execOnMachine: (machineName, argv, timeoutSeconds, machineCode) =>
        herdrClient.execOnMachine({ machineName, machineCode, argv, timeoutSeconds, dedicated: true }),
      nowMs,
      logger,
    });
    const service = new MachineOverviewService({
      listTargets: () => listTargets(boardService),
      loadService,
      limits: async () => (await getOrchestration()).limits,
      nowMs,
      logger,
    });
    return { service };
  },
});
