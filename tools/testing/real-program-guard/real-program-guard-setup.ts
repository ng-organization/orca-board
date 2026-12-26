import { applyGuardToProcessEnv } from "./real-program-env.ts";
import { installRealProgramGuard } from "./real-program-guard-install.ts";

if (Reflect.get(globalThis, "__vitest_worker__") !== undefined) {
  const { afterAll, afterEach, inject } = await import("vitest");
  const { list, standIns } = inject("realProgramGuard");
  applyGuardToProcessEnv(process.env, { list, standIns });
  const reporter = installRealProgramGuard(list, standIns);
  afterEach(reporter.flush);
  afterAll(reporter.flush);
}
