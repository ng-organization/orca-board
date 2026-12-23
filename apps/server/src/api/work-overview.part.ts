import { defineRoutePart } from "./route-parts.ts";
import { requireService } from "./segment3-handlers.ts";

export const part = defineRoutePart({
  contractPart: "work-groups/overview",
  build({ guarded, serviceParts }) {
    return {
      workGroups: {
        overview: guarded.workGroups.overview.handler(() => requireService(serviceParts.workOverviewService).getOverview()),
      },
    };
  },
});
