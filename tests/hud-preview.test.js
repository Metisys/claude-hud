// scripts/hud-preview.mjs: the sample HUD for comparing bar glyphs, display options and fonts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BARS, GLYPHS, assignments, glyphRows, parseArgs, previewLines, userConfig } from '../scripts/hud-preview.mjs';

process.env.TZ = 'UTC';
const NOW = Date.UTC(2026, 11, 8, 12, 0);
const script = fileURLToPath(new URL('../scripts/hud-preview.mjs', import.meta.url));
const plain = (argv, extra = {}) => previewLines(parseArgs([...argv, '--no-color']), { now: NOW, columns: 200, ...extra });

test('the sample shows every account row type', () => {
  const out = plain([]);
  assert.match(out[0], /^# hud-preview {2}width 200 {2}config: defaults$/);
  assert.match(out.find((l) => l.startsWith('Context')), /45%$/);
  assert.match(out.find((l) => l.startsWith('Claude ▶ GAO ')), /62% ▲ \(2h 10m, full in 1h 5m\)/, 'served row with a forecast');
  assert.match(out.find((l) => l.startsWith('Claude   GAO2')), /│ parked 1d 2h$/, 'parked row');
  assert.match(out.find((l) => l.startsWith('Codex  ▶')), /gao@example\.com/, 'served Codex row');
  assert.match(out.find((l) => l.startsWith('Codex    ')), /unavailable: no credits 15m ago$/, 'unavailable Codex row');
});

test('each bar preset sets the filled and the empty glyph', () => {
  for (const [name, [filled, empty]] of Object.entries(BARS)) {
    const context = plain(['--bar', name]).find((l) => l.startsWith('Context'));
    assert.equal(context, `Context ${filled.repeat(5)}${empty.repeat(5)} 45%`, name);
  }
});

test('--bar all prints one sample per preset', () => {
  const out = plain(['--bar', 'all']);
  assert.deepEqual(out.filter((l) => l.startsWith('## --bar')).map((l) => l.split(' ')[2]), Object.keys(BARS));
  assert.equal(out.filter((l) => l.startsWith('Context')).length, Object.keys(BARS).length);
});

test('the option switches map to config keys, and --set wins', () => {
  const pairs = Object.fromEntries(assignments(parseArgs(['--emoji', 'on', '--layout', 'compact', '--value', 'remaining', '--time', 'both', '--pace', 'off', '--set', 'colors.usage=cyan', '--set', 'lineLayout=expanded'])));
  assert.equal(pairs['display.showDuration'], true);
  assert.equal(pairs['display.usageValue'], 'remaining');
  assert.equal(pairs['display.timeFormat'], 'both');
  assert.equal(pairs['display.usagePace'], false);
  assert.equal(pairs['colors.usage'], 'cyan');
  assert.equal(pairs.lineLayout, 'expanded', '--set comes after --layout');
  assert.ok(plain(['--emoji', 'on'])[1].includes('⏱️'), 'the emoji shows');
  assert.ok(!plain(['--emoji', 'off'])[1].includes('⏱️'));
});

test('the labels follow config.language, as in a real render', () => {
  assert.ok(!plain(['--set', 'language=zh']).some((l) => l.startsWith('Context')), 'zh has no English Context label');
  assert.ok(plain([]).some((l) => l.startsWith('Context')), 'en is back for the next render');
});

test('--width wraps or cuts the rows to that width', () => {
  const out = plain(['--width', '80']).slice(1);
  for (const line of out) assert.ok([...line].length <= 80, line);
});

test('--glyphs adds one test row per glyph group', () => {
  const out = plain(['--glyphs']);
  const rows = glyphRows();
  assert.equal(rows.length, GLYPHS.length);
  assert.deepEqual(out.slice(-rows.length), rows);
  assert.equal(rows[0].replace(/^\S+\s+/, ''), `x|${[...GLYPHS[0][1]].join('|')}|`);
});

test('--font names the font and says where to set it', () => {
  const out = plain(['--font', 'JetBrains Mono']);
  assert.match(out[0], /font under test: JetBrains Mono$/);
  assert.match(out[1], /Settings > Terminal > Font family = JetBrains Mono/);
});

test('bad arguments fail with a message and exit code 2', () => {
  assert.throws(() => parseArgs(['--bar', 'dots']), /--bar must be one of/);
  assert.throws(() => parseArgs(['--width', '5']), /--width must be/);
  assert.throws(() => parseArgs(['--width']), /--width needs a value/);
  assert.throws(() => parseArgs(['--colour']), /Unknown option --colour/);
  assert.throws(() => assignments(parseArgs(['--set', 'display.nope=1'])), /not a config key/);
  assert.throws(() => assignments(parseArgs(['--set', 'colors.barFilled=██'])), /colors\.barFilled must be/);
  const run = spawnSync(process.execPath, [script, '--bar', 'dots'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /^hud-preview: --bar must be one of/);
});

test('the script runs as a command and reads no config with --defaults', () => {
  const out = execFileSync(process.execPath, [script, '--defaults', '--no-color', '--width', '120'], { encoding: 'utf8', env: { ...process.env, HOME: '/nonexistent' } });
  assert.match(out, /config: defaults/);
  assert.match(out, /^Claude ▶ GAO/m);
});

test('the account display keys hide their rows, as in a real render; --accounts off shows the usage line', () => {
  const noClaude = plain(['--set', 'display.showAccountUsage=false']);
  assert.ok(!noClaude.some((l) => l.startsWith('Claude')), 'no Claude rows');
  assert.ok(noClaude.some((l) => l.startsWith('Codex')), 'Codex rows stay');
  assert.ok(noClaude.some((l) => l.includes('Usage')), 'the usage line is back');
  const off = plain(['--accounts', 'off']);
  assert.ok(!off.some((l) => l.startsWith('Claude') || l.startsWith('Codex')));
});

test('--time and --pace change the usage line', () => {
  const usage = (argv) => plain(['--accounts', 'off', ...argv]).filter((l) => l.includes('Usage')).join('\n');
  assert.notEqual(usage(['--time', 'absolute']), usage(['--time', 'relative']));
  assert.match(usage(['--pace', 'on']), /▲/);
  assert.doesNotMatch(usage(['--pace', 'off']), /▲/);
});

test('the config files are found as the HUD finds them: CLAUDE_CONFIG_DIR is trimmed and ~ expands', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-preview-'));
  try {
    fs.mkdirSync(path.join(home, 'cfg'));
    fs.writeFileSync(path.join(home, 'cfg', 'claude-hud.json'), JSON.stringify({ colors: { barFilled: '#' } }));
    const found = userConfig(false, { HOME: home, CLAUDE_CONFIG_DIR: ' ~/cfg ' });
    assert.deepEqual(found.files, [path.join(home, 'cfg', 'claude-hud.json')]);
    assert.equal(found.base.colors.barFilled, '#');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
