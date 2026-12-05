// Integration-shaped test of the request body sent to /v1/chat/completions
// (mocked fetch): loop_passes / loop_direct_t1 fields and the 4xx latch.
const test = require("node:test");
const assert = require("node:assert/strict");
const { LmStudioProvider } = require("../dist/providers/lmstudio");

function sse(content) {
  return (
    `data: ${JSON.stringify({ choices: [{ delta: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n` +
    `data: [DONE]\n\n`
  );
}

function captureFetch(rejects) {
  const bodies = [];
  const original = global.fetch;
  global.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (rejects && body.loop_passes !== undefined) {
      return new Response('unknown field "loop_passes"', { status: 400 });
    }
    return new Response(sse("ok"), { headers: { "content-type": "text/event-stream" } });
  };
  test.after(() => { global.fetch = original; });
  return bodies;
}

const MSGS = [{ role: "user", content: "task" }];

test("lmstudio body: loopPasses and loopDirectT1 travel on the wire", async () => {
  const bodies = captureFetch(false);
  const p = new LmStudioProvider("http://x", "m", 8192);
  await p.chat(MSGS, [], { loopPasses: 1, loopDirectT1: true });
  assert.equal(bodies[0].loop_passes, 1);
  assert.equal(bodies[0].loop_direct_t1, true);
});

test("lmstudio body: no loop fields when the turn decided nothing (policy never)", async () => {
  const bodies = captureFetch(false);
  const p = new LmStudioProvider("http://x", "m", 8192);
  await p.chat(MSGS, []);
  assert.equal(bodies[0].loop_passes, undefined);
  assert.equal(bodies[0].loop_direct_t1, undefined);
});

test("lmstudio latch: a server rejecting loop_passes keeps working without it", async () => {
  const bodies = captureFetch(true);
  const p = new LmStudioProvider("http://x", "m", 8192);
  const r = await p.chat(MSGS, [], { loopPasses: 2 });
  assert.equal(r.content, "ok");
  assert.equal(bodies[0].loop_passes, 2);
  const last = bodies[bodies.length - 1];
  assert.equal(last.loop_passes, undefined, "the successful retry must drop the unsupported field");
  // The latch sticks: later calls skip the field entirely.
  await p.chat(MSGS, [], { loopPasses: 2 });
  assert.equal(bodies[bodies.length - 1].loop_passes, undefined);
});
