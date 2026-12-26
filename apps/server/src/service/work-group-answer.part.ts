import { defineServicePart } from "./service-parts.ts";
import { createWorkGroupAnswerService, type WorkGroupAnswerService } from "./work-group-answer-service.ts";

declare module "./service-parts.ts" {
  interface ServicePartRegistry {
    readonly workGroupAnswerService: WorkGroupAnswerService;
  }
}

export const part = defineServicePart({
  name: "workGroupAnswerService",
  create: ({ herdrClient, herdrDispatch, boardService, store, eventBus, logger, now, getOrchestration }) => {
    const service = createWorkGroupAnswerService({ herdrClient, herdrDispatch, boardService, store, eventBus, logger, now, getOrchestration });
    return {
      service,
      start: () => {
        void service.start().catch((err: unknown) => {
          logger.warn("work_group_answer_start_failed", { errorName: err instanceof Error ? err.name : typeof err });
        });
      },
      close: () => { service.close(); },
    };
  },
});
