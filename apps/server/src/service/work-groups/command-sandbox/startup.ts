// 带沙箱起的 Claude 有没有还没接到任务就退出（#1505）：沙箱起不来时 `failIfUnavailable` 让它自己退出。
// 只看终端的状态，不认屏幕和报错上的字：换了版本会变。
import type { HerdrClientPort, HerdrListResult, HerdrTerminal } from "../../../adapters/herdr-types.ts";

const POLL_INTERVAL_MS = 500;
/** 这么久还没退出、也没上报过状态，就照起来了办；之后的事归发任务那一步管。 */
const STARTUP_TIMEOUT_MS = 30_000;

type StartupOutcome = { readonly exited: false } | { readonly exited: true; readonly exitCode?: number };

const UP: StartupOutcome = { exited: false };

const exited = ({ exit_code: exitCode }: HerdrTerminal): StartupOutcome =>
  ({ exited: true, ...(typeof exitCode === "number" ? { exitCode } : {}) });

/** 没列出来的终端，只有它的机器还连着才算没了。 */
function isMachineConnected({ machines }: HerdrListResult, address: string): boolean {
  const slash = address.indexOf("/");
  return slash < 0 || machines.some((machine) => machine.name === address.slice(0, slash) && machine.state === "connected");
}

async function listOrNull(client: Pick<HerdrClientPort, "listTerminals">): Promise<HerdrListResult | null> {
  try {
    return await client.listTerminals(true);
  } catch (err: unknown) {
    // 一次没列成不说明程序怎么样，接着看。
    if (err instanceof Error) return null;
    throw err;
  }
}

/** 列到的这一眼说明了什么；还看不出来是 null。`missed` 是连着几次没列出来。 */
function judge(terminal: HerdrTerminal | undefined, missed: number, reportsStatus: boolean): StartupOutcome | null {
  // 远端列表可能慢一拍，连着两次没列出来才算没了。
  if (terminal === undefined) return missed >= 2 ? { exited: true } : null;
  if (terminal.state === "finished") return exited(terminal);
  return !reportsStatus || (terminal.reported && terminal.status !== undefined) ? UP : null;
}

/** 等到它退出、上报了状态（从不上报的看一眼就算）或等满时间。 */
export async function watchSandboxedStartup(
  client: Pick<HerdrClientPort, "listTerminals">, started: HerdrTerminal, reportsStatus: boolean,
): Promise<StartupOutcome> {
  if (started.state === "finished") return exited(started);
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let missed = 0;
  for (;;) {
    const listed = await listOrNull(client);
    if (listed !== null) {
      const terminal = listed.terminals.find((item) => item.address === started.address);
      missed = terminal === undefined && isMachineConnected(listed, started.address) ? missed + 1 : 0;
      const outcome = judge(terminal, missed, reportsStatus);
      if (outcome !== null) return outcome;
    }
    if (Date.now() + POLL_INTERVAL_MS > deadline) return UP;
    await new Promise((resolve) => { setTimeout(resolve, POLL_INTERVAL_MS); });
  }
}
