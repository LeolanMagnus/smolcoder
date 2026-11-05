// The smolcoder -> slopcoder rename changed the config file and data directory.
// An existing install must keep its hosts, model and sessions instead of
// starting from an empty config.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { migrateLegacyBranding } = require('../dist/config');

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-migrate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    configPath: path.join(root, '.slopcoder.json'),
    dataDir: path.join(root, '.slopcoder'),
    legacyConfigPath: path.join(root, '.smolcoder.json'),
    legacyDataDir: path.join(root, '.smolcoder'),
  };
}

test('legacy config and data move to the new paths', (t) => {
  const p = sandbox(t);
  fs.writeFileSync(p.legacyConfigPath, '{"hosts":[{"address":"http://127.0.0.1:8080"}]}');
  fs.mkdirSync(p.legacyDataDir);
  fs.writeFileSync(path.join(p.legacyDataDir, 'sessions.json'), 'saved');

  assert.equal(migrateLegacyBranding(p), true);
  assert.equal(fs.existsSync(p.legacyConfigPath), false);
  assert.equal(fs.existsSync(p.legacyDataDir), false);
  assert.match(fs.readFileSync(p.configPath, 'utf8'), /127\.0\.0\.1:8080/);
  assert.equal(fs.readFileSync(path.join(p.dataDir, 'sessions.json'), 'utf8'), 'saved');
});

test('nothing moves when the new paths already exist', (t) => {
  const p = sandbox(t);
  fs.writeFileSync(p.legacyConfigPath, 'old');
  fs.mkdirSync(p.legacyDataDir);
  fs.writeFileSync(p.configPath, 'new');
  fs.mkdirSync(p.dataDir);

  assert.equal(migrateLegacyBranding(p), false);
  assert.equal(fs.readFileSync(p.configPath, 'utf8'), 'new');
  assert.equal(fs.readFileSync(p.legacyConfigPath, 'utf8'), 'old');
  assert.equal(fs.existsSync(p.legacyDataDir), true);
});

test('a fresh install has nothing to migrate', (t) => {
  const p = sandbox(t);
  assert.equal(migrateLegacyBranding(p), false);
  assert.equal(fs.existsSync(p.configPath), false);
  assert.equal(fs.existsSync(p.dataDir), false);
});
