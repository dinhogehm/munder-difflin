'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { trustedSkillImportSender } = loadTs('src/main/skillImportSender.ts');

const base = { windowAlive: true, isMainFrame: true, frameUrl: 'http://localhost:5173/index.html', webContentsId: 7, rendererUrl: 'http://localhost:5173', rendererFilePath: null };

test('sender trust: our own top-level frame is trusted (dev server origin)', () => {
  assert.equal(trustedSkillImportSender(base), 7);
  assert.equal(trustedSkillImportSender({ ...base, frameUrl: 'http://localhost:5173/a/b?x=1#h' }), 7);
});

test('sender trust: packaged build accepts only the app\'s own renderer file', () => {
  const file = '/Applications/App.app/Contents/Resources/app.asar/out/renderer/index.html';
  const packaged = { ...base, rendererUrl: null, rendererFilePath: file, frameUrl: `file://${file}` };
  assert.equal(trustedSkillImportSender(packaged), 7);
  assert.equal(trustedSkillImportSender({ ...packaged, frameUrl: `file://${file}?x=1#/skills` }), 7, 'query and hash do not matter');
  // any other file: page is not ours, however close its path looks
  for (const frameUrl of [
    'file:///tmp/x.html',
    'file:///Users/someone/Downloads/index.html',
    'file:///Applications/App.app/Contents/Resources/app.asar/out/renderer/other.html',
    `file://${file}/../evil.html`,
    `file://${file}.bak`,
    `file://evil.example${file}`,
    'file:///Applications/App.app/Contents/Resources/app.asar/out/renderer/'
  ]) assert.equal(trustedSkillImportSender({ ...packaged, frameUrl }), null, frameUrl);
  // an encoded path that decodes to the same file is the same file
  assert.equal(trustedSkillImportSender({ ...packaged, frameUrl: `file://${file.replace('App.app', 'App%2Eapp')}` }), 7);
  // without a known renderer file nothing loaded from disk is trusted
  assert.equal(trustedSkillImportSender({ ...packaged, rendererFilePath: null }), null);
  assert.equal(trustedSkillImportSender({ ...packaged, rendererFilePath: '' }), null);
  assert.equal(trustedSkillImportSender({ ...packaged, frameUrl: 'https://evil.example/' }), null);
  assert.equal(trustedSkillImportSender({ ...packaged, frameUrl: 'http://localhost:5173/' }), null);
});

test('sender trust: other origins, subframes, dead windows and bad urls are refused', () => {
  assert.equal(trustedSkillImportSender({ ...base, frameUrl: 'https://evil.example/' }), null);
  assert.equal(trustedSkillImportSender({ ...base, frameUrl: 'http://localhost:5174/' }), null, 'other port');
  assert.equal(trustedSkillImportSender({ ...base, frameUrl: 'http://localhost.evil.example:5173/' }), null);
  assert.equal(trustedSkillImportSender({ ...base, frameUrl: 'file:///tmp/x.html' }), null, 'dev build refuses file:');
  assert.equal(trustedSkillImportSender({ ...base, isMainFrame: false }), null);
  assert.equal(trustedSkillImportSender({ ...base, windowAlive: false }), null);
  assert.equal(trustedSkillImportSender({ ...base, frameUrl: null }), null);
  assert.equal(trustedSkillImportSender({ ...base, frameUrl: 'not a url' }), null);
  assert.equal(trustedSkillImportSender({ ...base, rendererUrl: 'garbage' }), null);
});

test('sender trust: an install path with a literal % still matches its own file only', () => {
  const file = '/Users/x/100%/App.app/Contents/Resources/app.asar/out/renderer/index.html';
  const packaged = { ...base, rendererUrl: null, rendererFilePath: file };
  // Chromium reports the path unescaped; a correctly escaped URL is the same file
  assert.equal(trustedSkillImportSender({ ...packaged, frameUrl: `file://${file}` }), 7);
  assert.equal(trustedSkillImportSender({ ...packaged, frameUrl: `file://${file}?x=1#/skills` }), 7);
  assert.equal(trustedSkillImportSender({ ...packaged, frameUrl: `file://${file.replace('%', '%25')}` }), 7);
  const mixed = '/Users/x/50% off/a%zz/My App/index.html';
  assert.equal(trustedSkillImportSender({ ...packaged, rendererFilePath: mixed, frameUrl: 'file:///Users/x/50%%20off/a%zz/My%20App/index.html' }), 7);
  for (const frameUrl of [
    'file:///Users/x/100%/App.app/Contents/Resources/app.asar/out/renderer/other.html',
    'file:///Users/x/100%/evil/index.html',
    'file:///Users/x/100/App.app/Contents/Resources/app.asar/out/renderer/index.html',
    'file:///Users/x/100%25%/App.app/Contents/Resources/app.asar/out/renderer/index.html',
    `file://evil.example${file}`,
    `file://${file}/../evil.html`,
    'file:///Users/x/100%/App.app/Contents/Resources/app.asar/out/renderer%2Findex.html',
    'file:///%'
  ]) assert.equal(trustedSkillImportSender({ ...packaged, frameUrl }), null, frameUrl);
});
