import { join } from "node:path";
import { artifactRepoOf } from "../adapters/sqlite/sqlite-artifacts.ts";
import { ArtifactStore } from "./artifact-store.ts";
import { defineServicePart } from "./service-parts.ts";

const CLEAR_INTERVAL_MS = 3_600_000;

declare module "./service-parts.ts" {
  interface ServicePartRegistry {
    readonly artifactStore: ArtifactStore;
  }
}

export const part = defineServicePart({
  name: "artifactStore",
  create: (deps) => {
    const { max_total_bytes: maxTotalBytes, retention_days: retentionDays } = deps.config.artifacts;
    const store = new ArtifactStore({
      rootDir: join(deps.config.paths.dataDir, "artifacts"),
      repo: artifactRepoOf(deps.store),
      limits: { maxTotalBytes, retentionDays },
      now: deps.now,
      logger: deps.logger,
    });
    let timer: NodeJS.Timeout | undefined;
    return {
      service: store,
      // Orphans go now, before the port opens; the timer only ever clears what has expired.
      start: () => {
        store.clearOrphans();
        timer = setInterval(() => { store.clearExpired(); }, CLEAR_INTERVAL_MS);
        timer.unref();
      },
      close: () => { clearInterval(timer); },
    };
  },
});
