import { afterEach, expect, it, vi } from "vitest";
import {
  getLastServiceWorkerRegistrationOutcome,
  startBoardServiceWorkerRegistration,
  waitForServiceWorkerTakeover,
  type ServiceWorkerContainerLike,
} from "./register-service-worker.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface FakeWorkerHarness {
  readonly registration: {
    readonly installing: {
      state: string;
      addEventListener(type: "statechange", listener: () => void): void;
      removeEventListener(type: "statechange", listener: () => void): void;
    };
  };
  readonly stateListeners: Set<() => void>;
  setState(next: string): void;
}

function createFakeInstallingWorker(): FakeWorkerHarness {
  const stateListeners = new Set<() => void>();
  const installing = {
    state: "installing",
    addEventListener(...args: readonly ["statechange", () => void]): void {
      stateListeners.add(args[1]);
    },
    removeEventListener(...args: readonly ["statechange", () => void]): void {
      stateListeners.delete(args[1]);
    },
  };
  return {
    registration: { installing },
    stateListeners,
    setState(next: string): void {
      installing.state = next;
      for (const listener of [...stateListeners]) {
        listener();
      }
    },
  };
}

function createTrackedContainer(registration: unknown): {
  readonly container: ServiceWorkerContainerLike;
  readonly controllerListeners: Set<() => void>;
} {
  const controllerListeners = new Set<() => void>();
  const container: ServiceWorkerContainerLike = {
    controller: null,
    register: () => Promise.resolve(registration),
    addEventListener(...args): void {
      controllerListeners.add(args[1]);
    },
    removeEventListener(...args): void {
      controllerListeners.delete(args[1]);
    },
  };
  return { container, controllerListeners };
}

it("resolves after takeover timeout with fake timers and removes controllerchange and statechange listeners", async () => {
  vi.useFakeTimers();
  const worker = createFakeInstallingWorker();
  const { container, controllerListeners } = createTrackedContainer(worker.registration);

  let settled = false;
  const pending = waitForServiceWorkerTakeover({
    container,
    scriptUrl: "/sw-timeout.js",
  }).then(() => {
    settled = true;
  });

  await Promise.resolve();
  await Promise.resolve();
  expect(controllerListeners.size).toBe(1);
  expect(worker.stateListeners.size).toBe(1);

  await vi.advanceTimersByTimeAsync(14_999);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(settled).toBe(true);
  expect(controllerListeners.size).toBe(0);
  expect(worker.stateListeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("resolves immediately when installing worker becomes redundant and detaches all listeners and timers", async () => {
  vi.useFakeTimers();
  const worker = createFakeInstallingWorker();
  const { container, controllerListeners } = createTrackedContainer(worker.registration);

  const pending = waitForServiceWorkerTakeover({
    container,
    scriptUrl: "/sw-redundant.js",
  });

  await Promise.resolve();
  await Promise.resolve();
  expect(controllerListeners.size).toBe(1);
  expect(worker.stateListeners.size).toBe(1);
  expect(vi.getTimerCount()).toBe(1);

  worker.setState("redundant");
  await pending;

  expect(controllerListeners.size).toBe(0);
  expect(worker.stateListeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("releases defaultInFlightRegistration after initial failure so subsequent takeover retries register", async () => {
  let controller: object | null = null;
  let registerCalls = 0;
  const controllerListeners = new Set<() => void>();
  let finishSecondRegister = (): void => undefined;

  const defaultContainer: ServiceWorkerContainerLike = {
    get controller() {
      return controller;
    },
    register() {
      registerCalls += 1;
      if (registerCalls === 1) {
        return Promise.reject(new Error("TransientNetworkError"));
      }
      return new Promise<object>((resolve) => {
        finishSecondRegister = () => {
          controller = {};
          resolve({});
          for (const listener of [...controllerListeners]) {
            listener();
          }
        };
      });
    },
    addEventListener(...args) {
      controllerListeners.add(args[1]);
    },
    removeEventListener(...args) {
      controllerListeners.delete(args[1]);
    },
  };
  vi.stubGlobal("navigator", { serviceWorker: defaultContainer });

  startBoardServiceWorkerRegistration();
  await Promise.resolve();
  await Promise.resolve();
  expect(registerCalls).toBe(1);
  expect(getLastServiceWorkerRegistrationOutcome()).toEqual({
    ok: false,
    reason: "TransientNetworkError",
  });

  const takeoverOne = waitForServiceWorkerTakeover();
  const takeoverTwo = waitForServiceWorkerTakeover();
  expect(registerCalls).toBe(2);

  finishSecondRegister();
  await Promise.all([takeoverOne, takeoverTwo]);
  expect(defaultContainer.controller).not.toBeNull();
  expect(controllerListeners.size).toBe(0);
  expect(getLastServiceWorkerRegistrationOutcome()?.ok).toBe(true);
});

it("aborts takeover immediately via AbortSignal and clears timers plus controllerchange and statechange listeners", async () => {
  vi.useFakeTimers();
  const worker = createFakeInstallingWorker();
  const { container, controllerListeners } = createTrackedContainer(worker.registration);
  const abortController = new AbortController();

  const pending = waitForServiceWorkerTakeover({
    container,
    scriptUrl: "/sw-abort.js",
    signal: abortController.signal,
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(controllerListeners.size).toBe(1);
  expect(worker.stateListeners.size).toBe(1);
  expect(vi.getTimerCount()).toBe(1);

  abortController.abort();
  await pending;

  expect(controllerListeners.size).toBe(0);
  expect(worker.stateListeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);

  let registerCalledWhenPreAborted = false;
  const preAborted = new AbortController();
  preAborted.abort();
  await waitForServiceWorkerTakeover({
    container: {
      controller: null,
      register: () => {
        registerCalledWhenPreAborted = true;
        return Promise.resolve({});
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
    scriptUrl: "/sw-pre-aborted.js",
    signal: preAborted.signal,
  });
  expect(registerCalledWhenPreAborted).toBe(false);
});

it("gracefully resolves and clears timer when addEventListener for controllerchange throws", async () => {
  vi.useFakeTimers();
  const container: ServiceWorkerContainerLike = {
    controller: null,
    register: () => Promise.resolve({}),
    addEventListener() {
      throw new Error("ControllerChangeBlocked");
    },
    removeEventListener: () => undefined,
  };

  await waitForServiceWorkerTakeover({
    container,
    scriptUrl: "/sw-throw-listener.js",
  });
  expect(vi.getTimerCount()).toBe(0);
  expect(getLastServiceWorkerRegistrationOutcome()).toEqual({
    ok: false,
    reason: "ControllerChangeBlocked",
  });
});
