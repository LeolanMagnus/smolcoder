// Unit tests for the per-request loop-adapter policy (run: npm test).
const test = require("node:test");
const assert = require("node:assert/strict");
const { decideLoop, resolveLoopConfig, LOOP_TRIGGERS, FAST_TRIGGERS } = require("../dist/loop-policy");

const AUTO = { policy: "auto", passes: 2 };

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
        return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("auto: architectural / debugging / analysis wording gets N passes", () => {
  for (const t of [
    "спроектируй сетевой протокол",
    "архитектура модуля авторизации",
    "отладь гонку в кэше и найди причину",
    "проанализируй инварианты состояния",
    "сложный рефакторинг с сохранением совместимости",
    "подумай, как работает этот алгоритм",
  ]) {
    const d = decideLoop(t, AUTO);
    assert.equal(d.loopPasses, 2, t);
    assert.notEqual(d.loopDirectT1, true, t);
  }
});

test("auto: routine / explicit-fast wording gets 1 pass + direct t1", () => {
  for (const t of [
    "быстро добавь комментарии к функции",
    "переименуй переменную temp в timeout",
    "просто создай файл config.json",
    "поправь опечатку в README",
    "привет",
  ]) {
    const d = decideLoop(t, AUTO);
    assert.equal(d.loopPasses, 1, t);
    assert.equal(d.loopDirectT1, true, t);
  }
});

test("auto: plain requests default to the fast single pass", () => {
  const d = decideLoop("напиши функцию сортировки списка", AUTO);
  assert.equal(d.loopPasses, 1);
  assert.equal(d.reason, "default");
});

test("auto: fast trigger beats a loop keyword in the same sentence", () => {
  const d = decideLoop("быстро: добавь комментарии к архитектуре модуля", AUTO);
  assert.equal(d.loopPasses, 1);
  assert.equal(d.reason, "explicit-fast");
});

test("policy always: N from config regardless of wording", () => {
  const d = decideLoop("привет", { policy: "always", passes: 3 });
  assert.equal(d.loopPasses, 3);
  assert.equal(d.reason, "policy-always");
});

test("policy never: no loop fields at all (legacy servers untouched)", () => {
  const d = decideLoop("спроектируй архитектуру", { policy: "never", passes: 2 });
  assert.equal(d.loopPasses, undefined);
  assert.equal(d.loopDirectT1, undefined);
});

test("resolveLoopConfig: precedence CLI > env > file > default (N=2)", () => {
  withEnv({ SMOLCODER_LOOP_POLICY: "always", SMOLCODER_LOOP_PASSES: "4" }, () => {
    assert.deepEqual(resolveLoopConfig({}, {}), { policy: "always", passes: 4 });
    assert.deepEqual(resolveLoopConfig({ policy: "never", passes: 3 }, {}), { policy: "never", passes: 3 });
    assert.deepEqual(resolveLoopConfig({}, { policy: "auto", passes: 5 }), { policy: "always", passes: 4 });
  });
  withEnv({ SMOLCODER_LOOP_POLICY: undefined, SMOLCODER_LOOP_PASSES: undefined, SLOPCODER_LOOP_POLICY: "never" }, () => {
    assert.deepEqual(resolveLoopConfig({}, {}), { policy: "never", passes: 2 });
  });
  withEnv({ SMOLCODER_LOOP_POLICY: undefined, SLOPCODER_LOOP_PASSES: "3" }, () => {
    assert.deepEqual(resolveLoopConfig({}, {}), { policy: "auto", passes: 3 });
  });
});

test("resolveLoopConfig: junk env values fall back to defaults, N clamped >= 1", () => {
  withEnv({ SMOLCODER_LOOP_POLICY: "maybe", SMOLCODER_LOOP_PASSES: "0" }, () => {
    assert.deepEqual(resolveLoopConfig({}, {}), { policy: "auto", passes: 2 }); // junk ignored
  });
  withEnv({ SMOLCODER_LOOP_POLICY: "1", SMOLCODER_LOOP_PASSES: "-5" }, () => {
    assert.deepEqual(resolveLoopConfig({}, {}), { policy: "always", passes: 2 });
  });
});

test("triggers are plain regexes a user can extend", () => {
  assert.ok(LOOP_TRIGGERS.test("нужна архитектура"));
  assert.ok(FAST_TRIGGERS.test("добавь комментарий"));
});
