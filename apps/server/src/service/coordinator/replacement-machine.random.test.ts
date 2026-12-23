// 随机打乱事件顺序：现任最多一个、任期只增不减、消息不丢不重不乱序，最后一定收得了场。
import { expect, it } from "vitest";
import {
  createWorld, replaceRequest, startRequest,
  type CurrentCondition, type CoordinatorWorld, type ReplacementEvent,
} from "./replacement-machine-test-fixture.ts";

const SEEDS = 60;
const STEPS = 90;
const CONDITIONS: readonly CurrentCondition[] = ["idle", "idle", "idle", "answering", "waiting_for_answer", "quota_exhausted", "unreadable"];
const PAUSES_MS = [1_000, 1_000, 1_000, 200_000, 2_000_000];
const TEXT = "这条别漏，按先后来";

/** mulberry32：同一个种子永远同一串数。 */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

class RandomRun {
  readonly log: string[] = [];
  private readonly world: CoordinatorWorld;
  private readonly random: (below: number) => number;
  private readonly replies: ReplacementEvent[] = [];
  private readonly sent: string[] = [];
  private requests = 0;

  constructor(world: CoordinatorWorld, seed: number) {
    this.world = world;
    this.random = randomFrom(seed);
  }

  /** 返回第一处不对的地方；全对返回 null。 */
  firstProblem(): string | null {
    for (let step = 0; step < STEPS; step += 1) {
      const before = this.world.registry.current;
      this.step();
      const problem = this.problemAfter(before);
      if (problem !== null) return problem;
    }
    return this.problemAtTheEnd();
  }

  private step(): void {
    const dice = this.random(100);
    if (dice < 45) this.runSomePending();
    else if (dice < 60) this.tick();
    else if (dice < 72) this.receive();
    else if (dice < 80) this.request();
    else if (dice < 85) this.restart();
    else if (dice < 90) this.crashMidAction();
    else if (dice < 94) this.toggleBlocked();
    else if (dice < 97) this.kill();
    else this.repeatOldReply();
  }

  private feed(event: ReplacementEvent): void {
    this.log.push(JSON.stringify(event));
    const promotes = event.type !== "promotion_unsettled" && this.world.stage !== "swapping"
      && this.world.preview(event).registry.replacement?.stage === "swapping";
    if (promotes && this.random(3) === 0) this.promoteWithWriteError(event);
    else this.world.feed(event);
  }

  /** 转正那次写报错：有时其实写成了，有时先读不到几次。 */
  private promoteWithWriteError(event: ReplacementEvent): void {
    const reread = this.random(2) === 0 ? this.world.preview(event).registry : this.world.registry;
    this.log.push(`write error, landed: ${String(reread !== this.world.registry)}`);
    for (let unreadable = this.random(3); unreadable > 0; unreadable -= 1) this.world.feed({ type: "promotion_unsettled", reread: null });
    this.world.feed({ type: "promotion_unsettled", reread });
  }

  private runSomePending(): void {
    const reply = this.world.perform(this.random(Math.max(1, this.world.pending.length)));
    if (reply === null) return;
    if (reply.type !== "delivery_confirmed" && reply.type !== "delivery_failed") this.replies.push(reply);
    this.feed(reply);
  }

  private crashMidAction(): void {
    const lost = this.world.perform(this.random(Math.max(1, this.world.pending.length)));
    this.log.push(`reply lost: ${JSON.stringify(lost)}`);
    this.restart();
  }

  private restart(): void {
    this.feed({ type: "backend_restarted" });
  }

  private tick(): void {
    this.world.now += PAUSES_MS[this.random(PAUSES_MS.length)] ?? 0;
    this.feed({ type: "tick", current: CONDITIONS[this.random(CONDITIONS.length)] ?? "idle" });
  }

  private receive(): void {
    const repeated = this.random(4) === 0 ? this.sent[this.random(this.sent.length)] : undefined;
    const id = repeated ?? `msg-${String(this.sent.length).padStart(3, "0")}`;
    if (repeated === undefined) this.sent.push(id);
    this.feed({ type: "message_received", id, text: `${TEXT} ${id}` });
  }

  private request(): void {
    this.requests += 1;
    const id = `r${String(this.requests)}`;
    this.feed(this.random(3) === 0 ? startRequest(id, this.currentIsAlive()) : replaceRequest(id, this.random(2) === 0));
  }

  private toggleBlocked(): void {
    const current = this.world.registry.current?.terminalId ?? "";
    if (!this.world.blocked.delete(current)) this.world.blocked.add(current);
  }

  private kill(): void {
    const { current, replacement } = this.world.registry;
    const terminalId = this.random(2) === 0 ? current?.terminalId : replacement?.candidate?.terminalId;
    if (terminalId === undefined) return;
    this.world.alive.delete(terminalId);
    this.feed({ type: "terminal_gone", terminalId });
  }

  private repeatOldReply(): void {
    const reply = this.replies[this.random(this.replies.length)];
    if (reply !== undefined) this.feed(reply);
  }

  private currentIsAlive(): boolean {
    return this.world.alive.has(this.world.registry.current?.terminalId ?? "");
  }

  private problemAfter(before: CoordinatorWorld["registry"]["current"]): string | null {
    const { current, pendingClose, replacement, messages } = this.world.registry;
    if (this.world.violations.length > 0) return this.world.violations.join("; ");
    const grew = (current?.term ?? 0) - (before?.term ?? 0);
    if (grew !== (current?.terminalId === before?.terminalId ? 0 : 1)) return `term went from ${String(before?.term)} to ${String(current?.term)}`;
    const others = [...pendingClose.map((old) => old.terminalId), replacement?.candidate?.terminalId];
    if (current !== null && others.includes(current.terminalId) && replacement?.stage !== "swapping") return "the current coordinator is also something else";
    const arrived = this.arrivedIds();
    if (arrived.some((id, index) => id !== this.sent[index])) return `lost, repeated or out of order: ${arrived.join(" ")}`;
    const stored = messages.map((message) => message.id);
    const missing = this.sent.slice(arrived.length).filter((id) => !stored.includes(id));
    return missing.length > 0 ? `neither delivered nor stored: ${missing.join(" ")}` : null;
  }

  private problemAtTheEnd(): string | null {
    this.log.push("everything recovers");
    this.world.blocked.clear();
    this.world.restart();
    this.world.settle();
    if (!this.currentIsAlive()) this.world.feed(startRequest("last", false));
    this.world.settle();
    const { current, replacement, pendingClose, messages, instructions } = this.world.registry;
    if (replacement !== null || pendingClose.length + messages.length + instructions.length > 0) return `left over: ${JSON.stringify(this.world.registry)}`;
    if (this.arrivedIds().length !== this.sent.length) return "not every message arrived";
    const alive = [...this.world.alive];
    return alive.length === 1 && alive[0] === current?.terminalId ? null : `still running: ${alive.join(" ")}`;
  }

  private arrivedIds(): readonly string[] {
    return this.world.deliveries.filter((delivery) => delivery.content.startsWith(TEXT)).map((delivery) => delivery.id);
  }
}

it("随机打乱事件顺序：现任最多一个，任期只增不减，消息不丢不重，最后只剩现任活着", async () => {
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const run = new RandomRun(await createWorld(), seed);
    const problem = run.firstProblem();
    expect(problem, `seed ${String(seed)}\n${run.log.join("\n")}`).toBeNull();
  }
});
