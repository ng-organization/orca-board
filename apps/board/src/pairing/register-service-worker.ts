import serviceWorkerScriptUrl from "./service-worker.ts?worker&url";

export interface ServiceWorkerContainerLike {
  register(
    scriptURL: string,
    options?: { readonly scope?: string },
  ): Promise<unknown>;
}

export type ServiceWorkerRegistrationOutcome =
  | { readonly ok: true; readonly scriptUrl: string }
  | { readonly ok: false; readonly reason: string };

let lastRegistrationOutcome: ServiceWorkerRegistrationOutcome | null = null;

function resolveDefaultContainer(): ServiceWorkerContainerLike | null {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  const container = navigator.serviceWorker;
  if (typeof container.register !== "function") {
    return null;
  }
  return container;
}

export async function registerBoardServiceWorker(options?: {
  readonly container?: ServiceWorkerContainerLike | null;
  readonly scriptUrl?: string;
}): Promise<ServiceWorkerRegistrationOutcome> {
  const container =
    options?.container !== undefined
      ? options.container
      : resolveDefaultContainer();
  if (container === null) {
    const unsupported: ServiceWorkerRegistrationOutcome = {
      ok: false,
      reason: "service_worker_unsupported",
    };
    lastRegistrationOutcome = unsupported;
    return unsupported;
  }
  const scriptUrl = options?.scriptUrl ?? serviceWorkerScriptUrl;
  try {
    await container.register(scriptUrl, { scope: "/" });
    const succeeded: ServiceWorkerRegistrationOutcome = { ok: true, scriptUrl };
    lastRegistrationOutcome = succeeded;
    return succeeded;
  } catch (err: unknown) {
    const failed: ServiceWorkerRegistrationOutcome = {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
    lastRegistrationOutcome = failed;
    return failed;
  }
}

export function startBoardServiceWorkerRegistration(): void {
  registerBoardServiceWorker().catch((err: unknown) => {
    lastRegistrationOutcome = {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  });
}

export function getLastServiceWorkerRegistrationOutcome(): ServiceWorkerRegistrationOutcome | null {
  return lastRegistrationOutcome;
}
