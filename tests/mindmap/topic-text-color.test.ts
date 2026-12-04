import assert from 'node:assert/strict';
import test from 'node:test';
import * as color from '../../vendor/personal-mindmap/src/core/topic-text-color';
import { parseMarkdownDoc, syncMarkdownDoc, restoreMarkdownMetadata } from '../../vendor/personal-mindmap/src/fusion/markdown';

test('color ranges persist without changing Markdown and survive text inserted earlier', () => {
  assert.equal(typeof color.paintTopicText, 'function', 'topic colors require a metadata-only operation');
  const source = '# 复习\n- 苹果、香蕉\n';
  const doc = parseMarkdownDoc(source, '复习');
  const next = structuredClone(doc);
  const topic = next.root.children![0];
  topic.textColors = color.paintTopicText(undefined, 0, 2, 'red');
  const saved = syncMarkdownDoc(source, doc, next, '复习');
  assert.equal(saved.text, source);
  const restored = restoreMarkdownMetadata(source, '复习', {source, doc:saved.doc});
  const colors = restored.root.children![0].textColors;
  assert.deepEqual(colors, [{from:0,to:2,color:'#dc2626'}]);
  assert.deepEqual(color.rebaseTopicColors(topic.text, '先看'+topic.text, colors), [{from:2,to:4,color:'#dc2626'}]);
  const external = restoreMarkdownMetadata(source.replace('苹果', '先看苹果'), '复习', {source, doc:saved.doc});
  assert.deepEqual(external.root.children![0].textColors, [{from:2,to:4,color:'#dc2626'}]);
  assert.deepEqual(color.paintTopicText(colors, 1, 2, 'clear-color'), [{from:0,to:1,color:'#dc2626'}]);
});
