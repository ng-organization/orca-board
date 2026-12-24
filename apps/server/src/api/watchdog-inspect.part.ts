import { contractParts } from "@orca-board/contract";
import { WatchdogInspectUnavailableError } from "../service/watchdog-inspect.ts";
import { defineRoutePart } from "./route-parts.ts";
import { buildOrpcError, requireService } from "./segment3-handlers.ts";

const { InspectWatchdogOutputSchema } = contractParts["work-groups/watchdog-inspect"].values;

export const part = defineRoutePart({
  contractPart: "work-groups/watchdog-inspect",
  build({ guarded, serviceParts, logger }) {
    return {
      watchdog: {
        inspect: guarded.watchdog.inspect.handler(async () => {
          try {
            // Parsing also turns the service's read-only lists into the contract's own type.
            return InspectWatchdogOutputSchema.parse(await requireService(serviceParts.watchdogInspectService).inspect());
          } catch (err: unknown) {
            if (!(err instanceof WatchdogInspectUnavailableError)) throw err;
            logger.warn("watchdog_inspect_unavailable", { error: err });
            throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
          }
        }),
      },
    };
  },
});
