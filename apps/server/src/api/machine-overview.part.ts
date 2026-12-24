import { defineRoutePart } from "./route-parts.ts";
import { requireService } from "./segment3-handlers.ts";

export const part = defineRoutePart({
  contractPart: "work-groups/machine-overview",
  build({ guarded, serviceParts }) {
    return {
      workGroups: {
        machineOverview: guarded.workGroups.machineOverview.handler(async () => ({
          machines: [...(await requireService(serviceParts.machineOverviewService).list())],
        })),
      },
    };
  },
});
