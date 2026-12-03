const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

test('manifest.json declares the released version and stays installable', () => {
  const pkg = read('package.json');
  const manifest = read('manifest.json');
  // BRAT refuses a release whose manifest has no version, so this must never regress.
  assert.equal(manifest.version, pkg.version);
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
  assert.equal(manifest.id, 'taube-markdown-tool');
  assert.equal(manifest.isDesktopOnly, false);
  assert.equal(typeof manifest.minAppVersion, 'string');
  assert.match(manifest.minAppVersion, /^\d+\.\d+\.\d+/);
});

test('versions.json lists the released version without stray keys', () => {
  const pkg = read('package.json');
  const manifest = read('manifest.json');
  const versions = read('versions.json');
  assert.ok(!Object.hasOwn(versions, 'undefined'));
  assert.equal(versions[pkg.version], manifest.minAppVersion);
  assert.ok(Object.keys(versions).length > 0);
});
