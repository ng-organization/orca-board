import { defineServicePart } from "./service-parts.ts";
import { buildWorkOverview } from "./work-overview-build.ts";
import { createWorkOverviewSources } from "./work-overview-sources.ts";
import type { WorkOverview } from "./work-overview-types.ts";

export interface WorkOverviewService {
  getOverview(): Promise<WorkOverview>;
}

declare module "./service-parts.ts" {
  interface ServicePartRegistry {
    readonly workOverviewService: WorkOverviewService;
  }
}

export const part = defineServicePart({
  name: "workOverviewService",
  create({ config, store, boardService, herdrClient, projectResolver, questionService, githubCli, logger, now }) {
    const sources = createWorkOverviewSources({
      store, boardService, herdrClient, projectResolver, questionService, githubCli, logger, now,
      githubRefreshSeconds: config.workOverview.github_refresh_seconds, mergedHours: config.workOverview.merged_hours,
    });
    return {
      service: {
        getOverview: async () => buildWorkOverview({
          ...(await sources.load()),
          githubRefreshSeconds: config.workOverview.github_refresh_seconds,
        }),
      },
    };
  },
});
