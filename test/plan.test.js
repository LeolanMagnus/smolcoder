const test = require('node:test');
const assert = require('node:assert/strict');
const { Plan } = require('../dist/plan');
const { executeTool } = require('../dist/tools');

test('a local-model semicolon plan remains a checklist after the first done call', async () => {
  const plan = new Plan();
  const result = await executeTool('plan', { steps:'scaffold vite; implement world; add movement; verify gameplay' }, { plan });
  assert.match(result,/Plan set \(4 steps\)/);
  assert.match(plan.markDone(),/Next: 2. implement world/);
  assert.equal(plan.doneCount,1);
  plan.checkpoint('World.getBlock(x,y,z); next: collision');
  assert.match(plan.compactLine(),/World.getBlock/);
  const before=JSON.stringify(plan.steps);
  assert.match(await executeTool('plan',{action:'set',steps:['a','b']},{plan}),/^Error:/);
  assert.equal(JSON.stringify(plan.steps),before);
  plan.set('Inspect foo(); preserve API\nRun tests');
assert.equal(plan.steps.length,2);
    assert.equal(plan.steps[0].text,'Inspect foo(); preserve API');
  });

  test('a step records durationMs when it becomes current and then is marked done', () => {
    const p = new Plan();
    p.set('first; second');
    const now = Date.now();
    if (p.steps[0].startedAt !== undefined) assert.ok(p.steps[0].startedAt >= now - 10);
    p.markDone();
    assert.equal(p.steps[0].done, true);
    assert.ok(p.steps[0].durationMs !== undefined && p.steps[0].durationMs >= 0);
    const after = p.steps[1].startedAt;
    if (after !== undefined) assert.ok(after >= p.steps[0].startedAt);
  });

test('working checkpoints survive a JSON session round trip and do not complete a step', () => {
  const p = new Plan();
  assert.match(p.checkpoint('x'), /^Error/);
  p.set('wire entry point\nverify build');
  p.checkpoint('save.js: makeSaver(storage, size); next: replace missing imports');
  const restored = new Plan();
  restored.steps = JSON.parse(JSON.stringify(p.steps));
  assert.equal(restored.doneCount, 0);
  assert.match(restored.compactLine(), /makeSaver\(storage, size\)/);
  assert.match(restored.checkpoint('x'.repeat(2001)), /^Error/);
  assert.match(restored.modelView(), /makeSaver/);
  restored.checkpoint('replacement checkpoint');
  assert.doesNotMatch(restored.modelView(), /makeSaver/);
  restored.markDone();
  assert.doesNotMatch(restored.modelView(), /replacement checkpoint/);
  assert.equal(restored.steps[0].note, 'replacement checkpoint');
});

test('a working checkpoint accepts up to 2000 characters and rejects longer text', () => {
  const p = new Plan();
  p.set('investigate');
  assert.match(p.checkpoint('c'.repeat(2000)), /^Checkpoint saved/);
  assert.equal(p.steps[0].note.length, 2000);
  assert.match(p.checkpoint('c'.repeat(2001)), /^Error/);
  assert.equal(p.steps[0].note.length, 2000);
});

test('overlong steps are capped so the checklist stays cheap in a small window', () => {
  const p = new Plan();
  p.set('words '.repeat(80));
  assert.ok(p.steps[0].text.length <= 201, `capped, got ${p.steps[0].text.length}`);
  assert.match(p.steps[0].text, /…$/);
  assert.ok(p.steps[0].text.length < 'words '.repeat(80).length);

  const p2 = new Plan();
  p2.set('A\n' + 'z'.repeat(300));
  assert.equal(p2.steps[1].text.length, 201, 'two-hundred plus ellipsis');
  assert.doesNotMatch(p2.modelView(), /z{250}/, 'model view never carries the blob');

  const p3 = new Plan();
  p3.set('x');
  const added = p3.add('long note ' + 'y'.repeat(300));
  assert.equal(p3.steps[1].text.length, 201);
  assert.ok(added.length < 250, 'confirmation message stays short too');
  assert.ok(p3.pendingSummary().length <= 202 * 2);
});

test('short steps keep punctuation and code intact (cap only trims the overlong)', () => {
  const p = new Plan();
  p.set('Inspect foo(); preserve API\nRun tests');
  assert.equal(p.steps[0].text, 'Inspect foo(); preserve API');
  assert.equal(p.steps[1].text, 'Run tests');
});

test('note/error records outlive the step and are capped and deduped', () => {
  const p = new Plan();
  p.set('a\nb');
  assert.match(p.addNote('finding', ''), /^Error/);
  p.addNote('finding', 'resolveInWorkspace(root, p) throws SandboxError');
  p.addNote('finding', 'resolveInWorkspace(root, p) throws SandboxError');
  assert.equal(p.findings.length, 1, 'deduped by prefix');
  p.addNote('error', 'run_command: npm test -> exit #');
  assert.equal(p.errors.length, 1);
  const view = p.modelView();
  assert.match(view, /Findings so far \(agent notes; verify against files\):/);
  assert.match(view, /Failed attempts — do not repeat these \(agent notes\):/);
  // Survives marking the step done — a checkpoint note does not.
  p.markDone();
  assert.match(p.modelView(), /resolveInWorkspace/);
  assert.match(p.compactLine(), /resolveInWorkspace/);
  // Capped per entry, bounded count, oldest first out.
  p.addNote('finding', 'q'.repeat(400));
  assert.equal(p.findings[1].length, 301);
  for (let i = 0; i < 20; i++) p.addNote('finding', `fact ${i}`);
  assert.equal(p.findings.length, 12);
  assert.equal(p.findings[0], 'fact 8', 'oldest first out');
  assert.equal(p.findings[11], 'fact 19');
  // A new task starts clean.
  p.set('fresh');
  assert.deepEqual(p.findings, []);
  assert.deepEqual(p.errors, []);
});

test('done records how the step was verified; unverified done shows honestly', () => {
  const p = new Plan();
  p.set('a\nb');
  p.markDone(undefined, 'npm run test passed');
  assert.equal(p.steps[0].verify, 'npm run test passed');
  assert.match(p.markDone(undefined, 'npm run test passed'), /Verified: npm run test passed/);
  assert.match(p.modelView(), /1\.\[x\] a verified by: npm run test passed/);
  p.set('c\nd');
  p.markDone();
  p.markDone();
  assert.match(p.modelView(), /1\.\[x\] c \(not verified\)/);
  assert.doesNotMatch(p.modelView(), /1\.\[x\] d verified/);
  // Quiet failure the human sees under /plan, the model never gets lectured with.
  assert.equal(p.diagnose().length, 1);
  assert.match(p.diagnose()[0], /^2 of 2 step\(s\) marked done with no recorded check/);
  p.set('e\nf');
  p.markDone(undefined, 'npm run test');
  p.markDone(2, 'node x.test.js');
  assert.deepEqual(p.diagnose(), []);
});

test('nextStep names an off-checklist action and is cleared by any other done', () => {
  const p = new Plan();
  p.set('a\nb\nc');
  p.markDone(undefined, undefined, 'bisect the flaky test before step 2');
  assert.match(p.modelView(), /Next action \(model note; not a step\): bisect the flaky test before step 2/);
  assert.match(p.compactLine(), /Next action/);
  p.markDone(undefined, 'ok');
  assert.equal(p.nextStep, undefined);
  assert.doesNotMatch(p.modelView(), /Next action/);
});

test('plan tool exposes note/error actions and done verify/next args', async () => {
  const plan = new Plan();
  const ctx = { plan };
  assert.match(await executeTool('plan', { action: 'note', text: 'API: addNote(kind, text)' }, ctx), /Finding recorded \(1\/12\)/);
  assert.match(await executeTool('plan', { action: 'error', text: 'edit_file failed on CRLF' }, ctx), /Error recorded \(1\/12\)/);
  await executeTool('plan', { action: 'set', steps: 'a;b' }, ctx);
  assert.match(await executeTool('plan', { action: 'done', verify: 'npm test', next: 're-read failures' }, ctx), /Verified: npm test/);
  assert.equal(plan.steps[0].verify, 'npm test');
  assert.equal(plan.nextStep, 're-read failures');
  assert.match(await executeTool('plan', { action: 'nope' }, ctx), /must be one of "set", "done", "add", "show", "checkpoint", "note", "error"/);
});

test('a new task starts clean: reset clears steps and both note layers', () => {
  const p = new Plan();
  p.set('a\nb');
  p.addNote('finding', 'API X takes opts');
  p.addNote('error', 'run_command: make -> exit 2');
  p.markDone(undefined, 'tsc', 're-check later');
  // /clear and Session.restore both call reset() before loading anything new.
  p.reset();
  assert.equal(p.exists, false);
  assert.deepEqual(p.findings, []);
  assert.deepEqual(p.errors, []);
  assert.equal(p.nextStep, undefined);
  assert.equal(p.modelView(), 'No plan set.');
});
