const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFile, recoverTruncatedWriteArgs } = require('../dist/tools/fs-tools');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smol-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('write_file append creates a file and adds later parts verbatim', (t) => {
  const dir = tempDir(t);
  assert.match(writeFile(dir, { path: 'PLAN.md', content: '# Plan' }), /^Created/);
  assert.match(writeFile(dir, { path: 'PLAN.md', content: '\n\n## Step 1', append: true }), /^Appended/);
  assert.match(writeFile(dir, { path: 'PLAN.md', content: '\n\n## Step 2', append: 'true' }), /^Appended/);
  assert.equal(fs.readFileSync(path.join(dir, 'PLAN.md'), 'utf8'), '# Plan\n\n## Step 1\n\n## Step 2');
});

test('append without content is rejected instead of silently doing nothing', (t) => {
  const dir = tempDir(t);
  assert.match(writeFile(dir, { path: 'a.txt', content: '', append: true }), /^Error: append needs content/);
  assert.equal(fs.existsSync(path.join(dir, 'a.txt')), false);
});

test('recoverTruncatedWriteArgs extracts the generated prefix from unfinished JSON', (t) => {
  const dir = tempDir(t);
  const recovered = recoverTruncatedWriteArgs(
    dir,
    '{"path": "a.js", "content": "const a = 1;\\nconst b = '
  );
  assert.deepEqual(recovered, {
    path: 'a.js',
    content: 'const a = 1;\nconst b = ',
    append: true,
  });
});

test('a partial overwrite never clobbers an existing nonempty file', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'a.js'), 'old content');
  assert.equal(recoverTruncatedWriteArgs(dir, '{"path": "a.js", "content": "new partial'), null);
  fs.writeFileSync(path.join(dir, 'empty.js'), '');
  assert.ok(recoverTruncatedWriteArgs(dir, '{"path": "empty.js", "content": "first part'));
});

test('an explicit append flag makes a cut-off write safe on an existing file', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'a.js'), 'old content');
  const recovered = recoverTruncatedWriteArgs(
    dir,
    '{"path": "a.js", "append": true, "content": "new partial'
  );
  assert.deepEqual(recovered, { path: 'a.js', content: 'new partial', append: true });
});

test('missing keys or an invalid path cannot be recovered', (t) => {
  const dir = tempDir(t);
  assert.equal(recoverTruncatedWriteArgs(dir, '{"path": "a.js"'), null);
  assert.equal(recoverTruncatedWriteArgs(dir, '{"content": "body"'), null);
  assert.equal(recoverTruncatedWriteArgs(dir, '{"path": "../escape", "content": "x'), null);
  assert.equal(recoverTruncatedWriteArgs(dir, undefined), null);
});
