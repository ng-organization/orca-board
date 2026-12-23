import { defineServicePart } from "./service-parts.ts";
import { countUnrecorded } from "./work-journal-pending.ts";
import { createWorkJournalService, type WorkJournalService } from "./work-journal-service.ts";
import { retryPending } from "./work-journal-write.ts";

/** How often entries that could not be stored are tried again. */
const RETRY_INTERVAL_MS = 60_000;

declare module "./service-parts.ts" {
  interface ServicePartRegistry {
    readonly workJournalService: WorkJournalService;
  }
}

export const part = defineServicePart({
  name: "workJournalService",
  create({ store, herdrClient, boardService, projectResolver, logger, now }) {
    let timer: NodeJS.Timeout | null = null;
    return {
      service: createWorkJournalService({ store, herdrClient, boardService, projectResolver, logger, now }),
      start() {
        timer = setInterval(() => {
          const recovered = retryPending(store);
          if (recovered > 0) logger.info("work_journal_recovered", { recovered, stillWaiting: countUnrecorded(store) });
        }, RETRY_INTERVAL_MS);
        timer.unref();
      },
      close() {
        if (timer !== null) clearInterval(timer);
      },
    };
  },
});
