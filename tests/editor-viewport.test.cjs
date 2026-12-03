const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

function load(file) {
  const entry = path.join(__dirname, '../src', file);
  if (!fs.existsSync(entry)) return {};
  const code = esbuild.buildSync({ entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text;
  const mod = { exports: {} }; new Function('module', 'exports', 'require', code)(mod, mod.exports, require); return mod.exports;
}

const viewport = load('editor-viewport.ts');
const scroller = (top) => ({ scrollTop: top });

test('a scrolled note keeps its position for the next modal edit', () => {
  assert.equal(viewport.captureScrollTop(scroller(1200)), 1200);
  assert.equal(viewport.captureScrollTop(scroller(1)), 1);
});

test('a note at the top has no position worth restoring', () => {
  assert.equal(viewport.captureScrollTop(scroller(0)), null);
  assert.equal(viewport.captureScrollTop(null), null);
  assert.equal(viewport.captureScrollTop(undefined), null);
  assert.equal(viewport.captureScrollTop({}), null);
});

test('the saved position is re-applied only after a collapse to the top', () => {
  const reset = scroller(0);
  assert.equal(viewport.restoreScrollTop(reset, 1200), true);
  assert.equal(reset.scrollTop, 1200);
});

test('restoring never fights a live scroll or a jump to another annotation', () => {
  const moved = scroller(800);
  assert.equal(viewport.restoreScrollTop(moved, 1200), false);
  assert.equal(moved.scrollTop, 800);
  assert.equal(viewport.restoreScrollTop(scroller(0), null), false);
  assert.equal(viewport.restoreScrollTop(scroller(0), 0), false);
  assert.equal(viewport.restoreScrollTop(scroller(0), Number.NaN), false);
  assert.equal(viewport.restoreScrollTop(null, 1200), false);
});
