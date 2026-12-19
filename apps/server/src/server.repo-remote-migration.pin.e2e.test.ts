// 换远端前置顶的终端，换远端后仍置顶、仍在同一项目下（标准 3）。真起后台（临时 ORCA_HOME、端口 0、真 git 仓库），
// herdr-core 换成进程内的替身，它能记终端标签（置顶写在标签上），所以能真走 `POST /api/terminals/:id/pin`。
// 先在 origin 还是旧地址时置顶一个 AI 和一个普通终端，停后台、把 origin 换成新地址、再起后台，从 `/api/agents` 读回来。
import { join } from "node:path";
import { API_PREFIX, deriveRemoteProjectId, parseJson } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrExecResult,
  HerdrListResult,
  HerdrMachineView,
  HerdrSetTerminalLabelsParams,
  HerdrTerminal,
} from "./adapters/herdr-types.ts";
import type { RunningServer } from "./index.ts";
import { ALIAS_CASES, projectIdOf, setOrigin, settledGroups } from "./server-repo-remote-migration-test-fixture.ts";
import { makeRepo, ownerHeaders, withOtherGroupEnv } from "./testing/project-other-group-test-fixture.ts";

/** herdr-core kept in memory: holds terminals across backend restarts and stores the labels the backend writes. */
class LabelKeepingCore implements HerdrClientPort {
  private readonly terminals = new Map<string, HerdrTerminal>();

  add(terminal: HerdrTerminal): void {
    this.terminals.set(terminal.address, terminal);
  }

  async start(handlers: HerdrClientHandlers): Promise<void> {
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [...this.terminals.values()], machines: [] });
  }

  listTerminals(): Promise<HerdrListResult> {
    return Promise.resolve({ terminals: [...this.terminals.values()], hidden_finished: 0, machines: [] });
  }

  listMachines(): Promise<readonly HerdrMachineView[]> {
    return Promise.resolve([]);
  }

  execOnMachine(): Promise<HerdrExecResult> {
    return Promise.resolve(fakeHcExecResult({ code: 1 }));
  }

  setTerminalLabels(params: HerdrSetTerminalLabelsParams): Promise<HerdrTerminal> {
    const existing = this.terminals.get(params.terminal);
    if (existing === undefined) return Promise.reject(new Error("not_found"));
    const labels = { ...existing.labels };
    for (const [key, value] of Object.entries(params.labels)) {
      if (value === "") Reflect.deleteProperty(labels, key);
      else labels[key] = value;
    }
    const updated: HerdrTerminal = { ...existing, labels };
    this.terminals.set(params.terminal, updated);
    return Promise.resolve(updated);
  }

  isConnected(): boolean {
    return true;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

const BORN_MS = Date.parse("2026-12-10T08:00:00.000Z");

function liveTerminal(address: string, program: "claude" | "bash", cwd: string, index: number): HerdrTerminal {
  const born = BORN_MS + index * 1_000;
  const isAi = program === "claude";
  return {
    address, name: `${program}-${address}`, parent: null, labels: {}, argv: [program], cwd, state: "live",
    created_ms: born, title: "", turn: isAi ? 1 : 0, reported: isAi,
    status: isAi ? { state: "idle", app: "claude-code" } : null, status_ms: isAi ? born + 500 : null,
    foreground: { pid: 6_000 + index, name: program, argv: [program], cwd },
  };
}

const PinReplySchema = z.object({ terminalId: z.string(), pinnedAt: z.string().nullable() });

async function pin(server: RunningServer, terminalId: string): Promise<string> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/terminals/${encodeURIComponent(terminalId)}/pin`, {
    method: "POST",
    headers: { ...ownerHeaders(server), "content-type": "application/json" },
    body: JSON.stringify({ pinned: true }),
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  const pinnedAt = parseJson(text, PinReplySchema).pinnedAt;
  if (pinnedAt === null) throw new Error(`pinning ${terminalId} answered pinnedAt null`);
  return pinnedAt;
}

const MemberSchema = z.looseObject({ id: z.string(), pinnedAt: z.string().optional() });
const PinsSchema = z.object({
  projects: z.array(z.object({ agents: z.array(MemberSchema).optional(), terminals: z.array(MemberSchema).optional() })),
});

/** `pinnedAt` of every AI and plain terminal on the board (null when not pinned). */
async function pinsOnBoard(server: RunningServer): Promise<ReadonlyMap<string, string | null>> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(server) });
  const listed = parseJson(await res.text(), PinsSchema);
  const pins = new Map<string, string | null>();
  for (const project of listed.projects) {
    for (const member of [...(project.agents ?? []), ...(project.terminals ?? [])]) pins.set(member.id, member.pinnedAt ?? null);
  }
  return pins;
}

const MEMBERS = ["m1:t1", "m1:t2"] as const;

it.each(ALIAS_CASES)(
  "标准3（$label）：换远端前置顶的 AI 和普通终端，把 origin 换成新地址后仍保持置顶，且仍在同一个项目下",
  async (c) => {
    const core = new LabelKeepingCore();
    let repo = "";
    await withOtherGroupEnv({
      configToml: c.configToml,
      startOptions: { herdrClient: core },
      layout: (root) => {
        repo = makeRepo(join(root, "work", "checkout"), c.oldUrl);
        core.add(liveTerminal("t1", "claude", repo, 0));
        core.add(liveTerminal("t2", "bash", repo, 1));
        return [];
      },
    }, async ({ boot, stop }) => {
      const before = await boot();
      const beforeId = projectIdOf(await settledGroups(before, MEMBERS), "m1:t1");
      const pinned = new Map([["m1:t1", await pin(before, "m1:t1")], ["m1:t2", await pin(before, "m1:t2")]]);
      await vi.waitFor(async () => {
        expect(await pinsOnBoard(before)).toEqual(pinned);
      }, { timeout: 2_500, interval: 25 });
      await stop(before);

      setOrigin(repo, c.newUrl);
      const after = await boot();
      const seen = await settledGroups(after, MEMBERS);
      expect(projectIdOf(seen, "m1:t1"), "换远端后 AI 换了项目").toBe(beforeId);
      expect(projectIdOf(seen, "m1:t2"), "换远端后普通终端换了项目").toBe(beforeId);
      expect(beforeId).toBe(deriveRemoteProjectId(c.newUrl));
      expect(await pinsOnBoard(after)).toEqual(pinned);
    });
  },
);
