// #1058 the AskUserQuestion picker of a hand-started Claude Code v2.1.326, drawn and driven the way the real one
// was captured on a terminal (see the #1058 investigation). English chrome only; the header, question, options and
// transcript lines come from the test.
//
// Single select, five focus stops: [0..2] the options (each with an indented description), [3] "4. Type something.",
// then a horizontal rule and [4] "5. Chat about this" below it. The footer gains "ctrl+g to edit in Vim" while the
// focus is on stop 3 or 4. `up` / `down` move the focus (stopping at both ends), `enter` takes the focused stop, a
// digit takes that numbered stop. Taking an option swaps the screen for "User answered Claude's questions";
// taking "Chat about this" (or `esc`) ends the call as "Declined": the AI is told the user wants to clarify.
//
// Multi select, six focus stops: [0..2] "[ ]" / "[✔]" options, [3] "4. [ ] Type something", [4] an unnumbered
// "Submit" row, then the rule and [5] "5. Chat about this". `space` on stops 0..3 flips the tick, `enter` on the
// Submit row sends every ticked option, `enter` on "Chat about this" declines. The top bar shows "☒" once anything
// is ticked. Ticking "Type something" and submitting counts as free text.
//
// Keys that do nothing on the real picker in that spot (or any key once the picker is gone) are kept as stray keys.

interface AskOption {
  readonly label: string;
  readonly description: string;
}

export interface ClaudeAskSpec {
  /** Lines above the picker: the conversation so far (`⏺` output lines, the `❯` echo of what the user typed). */
  readonly transcript: readonly string[];
  readonly header: string;
  readonly question: string;
  readonly options: readonly AskOption[];
  readonly multiSelect: boolean;
  /** Focus stop the picker opens on (see above); 0 when left out. */
  readonly cursor?: number;
  /** Multi select only: option indexes already ticked when the picker opens. */
  readonly ticked?: readonly number[];
}

export type AskOutcome =
  | { readonly kind: "answered"; readonly labels: readonly string[] }
  | { readonly kind: "clarify" }
  | { readonly kind: "free_text" }
  | { readonly kind: "cancelled" };

/** How the focus mark is drawn: as Claude Code does (one `❯`), not at all, or on two rows at once. */
export type CursorMarks = "one" | "none" | "two";

const RULE = "─".repeat(120);
const TYPE_SOMETHING = 3;
const KEY_ALIASES: Readonly<Record<string, string>> = { return: "enter", escape: "esc", " ": "space" };

export class ClaudeAskTerminal {
  private readonly spec: ClaudeAskSpec;
  private focus: number;
  private readonly ticks: Set<number>;
  private result: AskOutcome | null = null;
  private readonly stray: string[] = [];
  private marks: CursorMarks = "one";

  constructor(spec: ClaudeAskSpec) {
    this.spec = spec;
    this.focus = spec.cursor ?? 0;
    this.ticks = new Set(spec.multiSelect ? (spec.ticked ?? []) : []);
  }

  private get lastStop(): number {
    return this.spec.multiSelect ? 5 : 4;
  }

  /** What the picker ended with; null while it is still open. */
  outcome(): AskOutcome | null {
    return this.result;
  }

  strayKeys(): readonly string[] {
    return [...this.stray];
  }

  drawCursor(marks: CursorMarks): void {
    this.marks = marks;
  }

  press(rawKey: string): void {
    const key = KEY_ALIASES[rawKey.toLowerCase()] ?? rawKey.toLowerCase();
    if (this.result !== null) this.stray.push(key);
    else if (key === "up") this.focus = Math.max(0, this.focus - 1);
    else if (key === "down") this.focus = Math.min(this.lastStop, this.focus + 1);
    else if (key === "esc") this.result = { kind: "cancelled" };
    else if (this.spec.multiSelect) this.pressMulti(key);
    else this.pressSingle(key);
  }

  private pressSingle(key: string): void {
    const digit = /^[1-9]$/u.test(key) ? Number(key) - 1 : -1;
    const stop = key === "enter" ? this.focus : digit;
    if (stop < 0 || stop > this.lastStop) {
      this.stray.push(key);
      return;
    }
    const option = this.spec.options[stop];
    if (option !== undefined) this.result = { kind: "answered", labels: [option.label] };
    else this.result = stop === TYPE_SOMETHING ? { kind: "free_text" } : { kind: "clarify" };
  }

  private pressMulti(key: string): void {
    if (key === "space" && this.focus <= TYPE_SOMETHING) {
      if (this.ticks.has(this.focus)) this.ticks.delete(this.focus);
      else this.ticks.add(this.focus);
    } else if (key === "enter" && this.focus === TYPE_SOMETHING) {
      this.result = { kind: "free_text" };
    } else if (key === "enter" && this.focus === 4) {
      this.result = this.ticks.has(TYPE_SOMETHING)
        ? { kind: "free_text" }
        : { kind: "answered", labels: this.spec.options.flatMap((o, i) => (this.ticks.has(i) ? [o.label] : [])) };
    } else if (key === "enter" && this.focus === 5) {
      this.result = { kind: "clarify" };
    } else {
      this.stray.push(key);
    }
  }

  private mark(stop: number): string {
    if (this.marks === "none") return "  ";
    const second = this.focus === 0 ? 2 : 0;
    return stop === this.focus || (this.marks === "two" && stop === second) ? "❯ " : "  ";
  }

  private footer(): string {
    const vim = this.focus >= TYPE_SOMETHING ? " · ctrl+g to edit in Vim" : "";
    return `Enter to select · ↑/↓ to navigate${vim} · Esc to cancel`;
  }

  private singleRows(): readonly string[] {
    const options = this.spec.options.flatMap((o, i) => [`${this.mark(i)}${String(i + 1)}. ${o.label}`, `     ${o.description}`]);
    return [
      ` ☐ ${this.spec.header}`, "", this.spec.question, "", ...options,
      `${this.mark(3)}4. Type something.`, RULE, `${this.mark(4)}5. Chat about this`,
    ];
  }

  private multiRows(): readonly string[] {
    const box = (i: number): string => (this.ticks.has(i) ? "[✔]" : "[ ]");
    const options = this.spec.options.flatMap((o, i) => [`${this.mark(i)}${String(i + 1)}. ${box(i)} ${o.label}`, `         ${o.description}`]);
    const submit = this.mark(4) === "❯ " ? "❯    Submit" : "     Submit";
    return [
      `←  ${this.ticks.size > 0 ? "☒" : "☐"} ${this.spec.header}  ✔ Submit  →`, "", this.spec.question, "", ...options,
      `${this.mark(3)}4. ${box(3)} Type something`, submit, RULE, `${this.mark(5)}5. Chat about this`,
    ];
  }

  private closedRows(result: AskOutcome): readonly string[] {
    if (result.kind === "answered") {
      return ["⏺ User answered Claude's questions:", `  ⎿  · ${this.spec.question} → ${result.labels.join(", ")}`];
    }
    const labels = this.spec.options.map((o) => o.label).join(" / ");
    return ["⏺ Declined to answer Claude's questions:", `  ⎿  · ${this.spec.question} (${labels})`];
  }

  /** The whole terminal screen as `terminal.read` returns it. */
  render(): string {
    const result = this.result;
    if (result !== null && result.kind !== "free_text") {
      return [...this.spec.transcript, "", ...this.closedRows(result), "", "✻ Working… (esc to interrupt)"].join("\n");
    }
    const rows = this.spec.multiSelect ? this.multiRows() : this.singleRows();
    return [...this.spec.transcript, RULE, ...rows, "", this.footer()].join("\n");
  }
}
