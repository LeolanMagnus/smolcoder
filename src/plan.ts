// The agent's plan: a harness-held checklist. This is deliberately NOT a file
// and NOT model-formatted text — the harness owns the state, so rendering it
// to the user costs zero tokens, and compaction can never destroy it. For a
// small model it works as a compass: every `done` result re-states what comes
// next, and after compaction the whole checklist is re-injected verbatim.

/** A step longer than this gets cut: the checklist is a compass for a small
 * window, not a place to stash paragraphs. Exact APIs belong in checkpoints. */
const PLAN_STEP_MAX_CHARS = 200;

/** Checkpoints are re-injected verbatim, so they may hold more than a step,
 * but they stay bounded to keep the active prompt cheap. */
export const PLAN_CHECKPOINT_MAX_CHARS = 2000;

/** Durable findings and errors outlive a step (a checkpoint dies when its
 * step is marked done), so they are capped per entry and per count: the
 * state note is one budget, and the checklist must survive its tail cut.
 * Exported so a restored session snapshot clamps the same way. */
export const PLAN_NOTE_MAX_CHARS = 300;
const PLAN_NOTES_MAX = 12;

function capStep(text: string): string {
  return text.length > PLAN_STEP_MAX_CHARS ? text.slice(0, PLAN_STEP_MAX_CHARS).trimEnd() + "…" : text;
}

function capFinding(text: string): string {
  return text.length > PLAN_NOTE_MAX_CHARS ? text.slice(0, PLAN_NOTE_MAX_CHARS).trimEnd() + "…" : text;
}

/** Push with a per-entry cap and a hard count, oldest first out. */
function pushCapped(list: string[], text: string): void {
  list.push(capFinding(text));
  if (list.length > PLAN_NOTES_MAX) list.shift();
}

export interface PlanStep {
  text: string;
  done: boolean;
  /** Model-authored working notes, kept verbatim instead of re-summarized. */
  note?: string;
  /** How the step was checked, given with `done`. Absent = never verified. */
  verify?: string;
  /** When the step became current (ms epoch). */
  startedAt?: number;
  /** How long the step stayed current before it was marked done. */
  durationMs?: number;
}

export class Plan {
  steps: PlanStep[] = [];
  /** Durable findings (exact APIs, decisions, artifact paths). Outlive steps. */
  findings: string[] = [];
  /** Failed attempts worth not repeating. Outlive steps. */
  errors: string[] = [];
  /** The next action when it is not simply the next undone step. */
  nextStep?: string;

  get exists(): boolean {
    return this.steps.length > 0;
  }

  get doneCount(): number {
    return this.steps.filter((s) => s.done).length;
  }

  /** Index of the current (first undone) step, or -1 when all done/empty. */
  get currentIndex(): number {
    return this.steps.findIndex((s) => !s.done);
  }

  /** Stamp when the current step became current, so its dwell time can be
   * reported once it is marked done. */
  private startCurrent(): void {
    const i = this.currentIndex;
    if (i >= 0 && this.steps[i].startedAt === undefined) this.steps[i].startedAt = Date.now();
  }

  reset(): void {
    this.steps = [];
    this.findings = [];
    this.errors = [];
    delete this.nextStep;
  }

  /** Replace the plan. Accept the semicolon lists local models often return
   * when asked for a newline-separated string. Keep explicit multiline steps
   * intact, including punctuation or code within a step. */
  set(stepsText: string): string {
    const lines = stepsText
      .split(stepsText.includes("\n") ? "\n" : /;\s*/)
      .map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])?\s*(?:\[.\]\s*)?/, "").trim())
      .filter(Boolean)
      .map(capStep)
      .slice(0, 20);
    if (lines.length === 0) {
      return 'Error: steps is required — one step per line. Example: {"action": "set", "steps": "create index.html\\ncreate game.js\\ntest the page"}';
    }
    this.steps = lines.map((text) => ({ text, done: false }));
    // A new plan is a new task: its findings and error history must not bleed
    // from the previous task into the state note.
    this.findings = [];
    this.errors = [];
    delete this.nextStep;
    this.startCurrent();
    return `Plan set (${this.steps.length} steps). Current: 1. ${this.steps[0].text}`;
  }

  /** Mark a step done. No index = the current step. Returns a compact
   * "what's next" line — cheap tokens that keep the model on course.
   * `verify`: how the step was checked; without it the step shows as never
   * verified. `next`: the following action when it is not simply the next
   * step — any other call clears the field, because usually the next undone
   * step IS the answer. */
  markDone(stepNumber?: number, verify?: string, next?: string): string {
    if (!this.exists) return 'Error: no plan yet. Create one first with {"action": "set", "steps": "..."}';
    let idx: number;
    if (stepNumber === undefined || stepNumber === null) {
      idx = this.currentIndex;
      if (idx < 0) return "All steps are already done.";
    } else {
      idx = Math.floor(stepNumber) - 1;
      if (idx < 0 || idx >= this.steps.length) {
        return `Error: step ${stepNumber} does not exist. The plan has ${this.steps.length} steps.`;
      }
    }
    this.steps[idx].done = true;
    const step = this.steps[idx];
    if (step.startedAt !== undefined) step.durationMs = Date.now() - step.startedAt;
    if (typeof verify === "string" && verify.trim()) step.verify = capFinding(verify.trim());
    if (typeof next === "string" && next.trim()) this.nextStep = capStep(next.trim());
    else delete this.nextStep;
    this.startCurrent();
    const nx = this.currentIndex;
    const checked = step.verify ? `Verified: ${step.verify}. ` : "";
    return nx < 0
      ? `Done: ${idx + 1}. ${checked}All ${this.steps.length} steps complete.`
      : `Done: ${idx + 1}. ${checked}Next: ${nx + 1}. ${this.steps[nx].text}`;
  }

  /** Durable note: an exact API, a decision with its reason, an artifact path,
   * or a failed attempt worth not repeating. These outlive the step that
   * found them — a checkpoint note does not. Deduped by prefix. */
  addNote(kind: "finding" | "error", text: string): string {
    if (typeof text !== "string" || !text.trim())
      return `Error: text is required — for "${kind}" note the exact API, error and the next small edit.`;
    const list = kind === "finding" ? this.findings : this.errors;
    const capped = capFinding(text.trim());
    if (list.some((f) => f.startsWith(capped.slice(0, 80)))) return `Already recorded (${kind}).`;
    pushCapped(list, text);
    return `${kind === "finding" ? "Finding" : "Error"} recorded (${list.length}/${PLAN_NOTES_MAX}).`;
  }

  add(text: string): string {
    if (typeof text !== "string" || !text.trim()) {
      return 'Error: text is required. Example: {"action": "add", "text": "fix the collision bug"}';
    }
    if (this.steps.length >= 20) return "Error: the plan already has 20 steps — finish some first.";
    const step = capStep(text.trim());
    this.steps.push({ text: step, done: false });
    this.startCurrent();
    return `Added step ${this.steps.length}: ${step}`;
  }

  checkpoint(text: string): string {
    const idx = this.currentIndex;
    if (idx < 0) return 'Error: create a plan with an unfinished step before recording a checkpoint.';
    if (!text.trim() || text.length > PLAN_CHECKPOINT_MAX_CHARS) return `Error: checkpoint text must be 1–${PLAN_CHECKPOINT_MAX_CHARS} characters. Keep exact APIs, the unresolved error and the next small edit.`;
    this.steps[idx].note = text.trim();
    return `Checkpoint saved for step ${idx + 1}: ${text.trim()}`;
  }

  /** Compact model-facing checklist (used by action "show" and after compaction).
   * Order is deliberate: checklist first (the map), then the next action, then
   * the notes (the territory) — the state-note budget truncates the tail, so a
   * long note list must never cost the model its steps. Note content is data
   * the model wrote, labelled as such, never instructions. */
  modelView(): string {
    if (!this.exists) return "No plan set.";
    const steps = this.steps.map(
      (s, i) =>
        `${i + 1}.[${s.done ? "x" : i === this.currentIndex ? ">" : " "}] ${s.text}` +
        (s.verify ? ` verified by: ${s.verify}` : s.done ? " (not verified)" : "") +
        (s.note && i === this.currentIndex ? `\nWorking checkpoint (agent notes; verify against files): ${s.note}` : "")
    );
    const next = this.nextStep ? [`Next action (model note; not a step): ${this.nextStep}`] : [];
    const findings = this.findings.length ? [`Findings so far (agent notes; verify against files):`, ...this.findings.map((f) => `- ${f}`)] : [];
    const errors = this.errors.length ? [`Failed attempts — do not repeat these (agent notes):`, ...this.errors.map((f) => `- ${f}`)] : [];
    return [...steps, ...next, ...findings, ...errors].join("\n");
  }

  /** One-line summary for the compaction state note. */
  compactLine(): string | null {
    if (!this.exists) return null;
    return `Plan (${this.doneCount}/${this.steps.length} done):\n${this.modelView()}`;
  }

  pendingSummary(): string {
    return this.steps
      .filter((s) => !s.done)
      .map((s) => s.text)
      .join("; ");
  }

  /** Quiet failures the harness can see but the model cannot: a step marked
   * done without any check is the one that makes the progress line lie.
   * Human-facing (shown under /plan), never injected into the prompt. */
  diagnose(): string[] {
    const out: string[] = [];
    const unverified = this.steps.filter((s) => s.done && !s.verify).length;
    if (unverified)
      out.push(`${unverified} of ${this.steps.length} step(s) marked done with no recorded check — run the build/tests and pass "verify" when marking done.`);
    return out;
  }
}
