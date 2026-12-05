// Per-request loop-adapter policy (Strata's `loop_passes`).
//
// The classifier is data-driven: regexes below are the whole rule set, so
// adding a trigger never touches the agent or provider code.
//
// Priority: explicit CLI/env > config file > defaults. `never` sends no
// loop fields at all, which keeps plain Ollama/LM Studio servers unchanged.

export type LoopPolicy = "auto" | "always" | "never";

export interface LoopConfig {
  policy: LoopPolicy;
  /** N for loop mode (deep thinking). Default 2. */
  passes: number;
}

export interface LoopDecision {
  /** undefined = do not send the field at all (server default). */
  loopPasses?: number;
  loopDirectT1?: boolean;
  reason: "policy-never" | "policy-always" | "explicit-fast" | "keyword" | "default";
}

// Design/architecture/deep-debugging wording => loop mode (N passes).
export const LOOP_TRIGGERS =
  /архитектур|спроектир|спроектируй|модуль|модул[ейя]|интерфейс|отлад|найди причин|дебаг|баг-репорт|инвариант|согласованн|консистент|рефактор|мигрир|сложн|оптимиз|безопасн|подумай|проанализируй|анализ|глубок|почему|как работает|протокол|алгоритм/i;

// Routine/template/quick-edit wording => fast mode (1 pass, direct t1).
export const FAST_TRIGGERS =
  /быстро|быстренько|комментар|привет|спасибо|просто|переимен|формат|стиль|opisani|описани|typo|опечатк|добавь строку|создай файл|список|docs|readme|comment/i;

const TRUTHY = new Set(["1", "true", "yes", "on"]);

function envPolicy(): LoopPolicy | undefined {
  const v = (process.env.SMOLCODER_LOOP_POLICY ?? process.env.SLOPCODER_LOOP_POLICY ?? "").trim().toLowerCase();
  if (v === "auto" || v === "always" || v === "never") return v;
  if (v) return TRUTHY.has(v) ? "always" : /^(0|false|no|off)$/i.test(v) ? "never" : undefined;
  return undefined;
}

function envPasses(): number | undefined {
  const raw = process.env.SMOLCODER_LOOP_PASSES ?? process.env.SLOPCODER_LOOP_PASSES;
  if (raw === undefined || raw === "") return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

/** Merge CLI overrides > env > config file > defaults into one config. */
export function resolveLoopConfig(
  cli: Partial<LoopConfig> = {},
  file: Partial<LoopConfig> = {}
): LoopConfig {
  const policy = cli.policy ?? envPolicy() ?? file.policy ?? "auto";
  const passes = cli.passes ?? envPasses() ?? file.passes ?? 2;
  return { policy, passes: Math.max(1, passes) };
}

/** One decision per user turn; every model request in that turn reuses it. */
export function decideLoop(text: string, cfg: LoopConfig): LoopDecision {
  if (cfg.policy === "never") return { reason: "policy-never" }; // send nothing
  if (cfg.policy === "always") return { loopPasses: cfg.passes, reason: "policy-always" };
  if (FAST_TRIGGERS.test(text)) return { loopPasses: 1, loopDirectT1: true, reason: "explicit-fast" };
  if (LOOP_TRIGGERS.test(text)) return { loopPasses: cfg.passes, reason: "keyword" };
  return { loopPasses: 1, reason: "default" };
}
