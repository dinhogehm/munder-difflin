'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The palette is a token swap, so its legibility is a property of tokens.css
// alone. These are the two floors the file's own comments promise.
const css = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/design/tokens.css'), 'utf8');
const darkAt = css.indexOf(":root[data-cth-theme='dark']");
assert.ok(darkAt > 0, 'no dark block');

function palette(block) {
  const out = {};
  for (const m of block.matchAll(/--cth-([a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})\s*;/g)) out[m[1]] ??= m[2];
  return out;
}
const light = palette(css.slice(0, darkAt));
const dark = { ...light, ...palette(css.slice(darkAt)) };

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ['cream-50', 'cream-100', 'cream-200', 'paper-100', 'paper-200'];
const TEXT = ['ink-900', 'ink-700', 'ink-500'];

for (const [name, p] of [['light', light], ['dark', dark]]) {
  test(`${name}: text is 4.5:1 or more on every surface`, () => {
    for (const ink of TEXT) for (const s of SURFACES) {
      const c = contrast(p[ink], p[s]);
      assert.ok(c >= 4.5, `${ink} ${p[ink]} on ${s} ${p[s]} is ${c.toFixed(2)}:1`);
    }
  });
}

test('dark: the border of every control is 3:1 or more on every surface', () => {
  for (const s of SURFACES) {
    const c = contrast(dark['ink-300'], dark[s]);
    assert.ok(c >= 3, `ink-300 ${dark['ink-300']} on ${s} ${dark[s]} is ${c.toFixed(2)}:1`);
  }
});

test('dark: the divider recedes, and neither end is pure', () => {
  for (const s of SURFACES) assert.ok(contrast(dark['ink-100'], dark[s]) < 2, `ink-100 on ${s} does not recede`);
  assert.ok(luminance(dark['cream-50']) > 0.005, 'the ground is black');
  assert.notEqual(dark['ink-900'].toUpperCase(), '#FFFFFF');
});

test('the accent is not the warning or the error, and its own text reads on it', () => {
  const pick = (block, name) => block.match(new RegExp(`--cth-${name}:\\s*(#[0-9A-Fa-f]{6})`))[1];
  const blocks = [css.slice(0, darkAt), css.slice(darkAt)];
  const accentLight = pick(blocks[0], 'accent');
  const accentDark = pick(blocks[1], 'accent');
  for (const [accent, p] of [[accentLight, light], [accentDark, dark]]) {
    assert.notEqual(accent, p.lemon);
    assert.notEqual(accent, p.coral);
  }
  // White on the fill: body-text contrast in light; in dark the fill is one
  // step lighter (as Nuria has it), so the floor there is the 3:1 of a control.
  assert.ok(contrast(light['on-accent'], accentLight) >= 4.5);
  assert.ok(contrast(light['on-accent'], accentDark) >= 3);
  // The selected fill carries ordinary text.
  assert.ok(contrast(light['ink-900'], pick(blocks[0], 'accent-soft')) >= 4.5);
  assert.ok(contrast(dark['ink-900'], pick(blocks[1], 'accent-soft')) >= 4.5);
});
