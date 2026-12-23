// 每份测试文件开头跑一次，排在 runner-isolation 的 setup 后面：改本进程的环境、包住 child_process、挂上报错的钩子。
import { applyGuardToProcessEnv } from "./real-program-env.ts";
import { installRealProgramGuard } from "./real-program-guard-install.ts";

// 不在 vitest 里（有检查会用 node 直接加载 setupFiles）时没有要守的测试，vitest 也加载不了。
if (Reflect.get(globalThis, "__vitest_worker__") !== undefined) {
  const { afterAll, afterEach, inject } = await import("vitest");
  const { list, standIns } = inject("realProgramGuard");
  applyGuardToProcessEnv(process.env, { list, standIns });
  const reporter = installRealProgramGuard(list, standIns);
  afterEach(reporter.flush);
  afterAll(reporter.flush);
}
