#!/usr/bin/env node
// hud-preview: print the HUD with fixed sample data, so you can compare bar glyphs, display options
// and terminal fonts without waiting for real usage data. It renders through the HUD's own
// renderLines (src/render), outside the cage: it reads only the user's HUD config files (or none
// with --defaults), runs no program, uses no network, and writes nothing.
//
//   node scripts/hud-preview.mjs                        your config, sample data, this terminal's width
//   node scripts/hud-preview.mjs --bar all              the sample once per bar preset
//   node scripts/hud-preview.mjs --bar braille --width 100 --emoji on --glyphs
//   node scripts/hud-preview.mjs --set display.usageCompact=true --set colors.usage=cyan
//
// The terminal font is not set here. Orca 1.4.291 has no CLI or runtime call for its terminal font
// (the desktop app keeps it in its own settings store), so --font only names the font in the header
// and prints where to set it. Run with --help for every option.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderLines } from '../src/render/index.ts';
import { checkValue, loadConfigFiles, mergeConfig, mergeOverrides } from '../src/config.ts';
import { setLanguage } from '../src/i18n/index.ts';
import { claudePaths } from '../collector.mjs';

// colors.barFilled / colors.barEmpty pairs. Each is one cell wide.
export const BARS = {
  blocks: ['█', '░'],
  shades: ['▓', '░'],
  braille: ['⣿', '⣀'],
  ascii: ['#', '-'],
};

const MIN = 60 * 1000;

// Each glyph the HUD can print, by where it shows up. `x|` is the reference cell.
export const GLYPHS = [
  ['bars', '█░▓▒⣿⣀#-'],
  ['marks', '▶▲▸●○◐◑◔◕'],
  ['status', '✓✘⚠↑↓⎇…›·×│─'],
];

const HELP = `Usage: node scripts/hud-preview.mjs [options]

Prints the HUD with fixed sample data: the context line, two Claude account rows
(one served with a window-full forecast, one parked) and two Codex rows (one served,
one unavailable). The Claude account rows replace the usage line.

  --bar <blocks|shades|braille|ascii|all>  bar glyphs (colors.barFilled/barEmpty); all = one sample per preset
  --emoji <on|off>          on shows the session time, the HUD's one emoji (⏱️); default off
  --width <n>               columns to render at (default: this terminal, else 120)
  --accounts <on|off>       the account rows (display.showAccountUsage and showCodexUsage); default on
  --layout <expanded|compact>
  --value <percent|remaining>   usage numbers as used or remaining
  --time <relative|absolute|both>  reset times on the usage line (shows with --accounts off)
  --pace <on|off>           colour and ▲ on the usage line (shows with --accounts off)
  --set key=value           any config key (see: node hud.mjs schema); repeat for more
  --defaults                start from the default config, not your config files
  --glyphs                  add a test row per glyph group: every glyph must sit
                            in one cell, inside its own | |
  --font <name>             name the font under test in the header and say where to set it
  --no-color                print without ANSI colours
  --help`;

/** Parses argv into options. Throws an Error with a message for the user on a bad argument. */
export function parseArgs(argv) {
  const opts = { set: [], accounts: 'on', bar: null, emoji: null, width: null, layout: null, value: null, time: null, pace: null, defaults: false, glyphs: false, font: null, color: true, help: false };
  const take = (i, name) => {
    if (i + 1 >= argv.length) throw new Error(`${name} needs a value`);
    return argv[i + 1];
  };
  const oneOf = (name, value, allowed) => {
    if (!allowed.includes(value)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help': case '-h': opts.help = true; break;
      case '--defaults': opts.defaults = true; break;
      case '--glyphs': opts.glyphs = true; break;
      case '--no-color': opts.color = false; break;
      case '--bar': opts.bar = oneOf(arg, take(i++, arg), [...Object.keys(BARS), 'all']); break;
      case '--emoji': opts.emoji = oneOf(arg, take(i++, arg), ['on', 'off']); break;
      case '--accounts': opts.accounts = oneOf(arg, take(i++, arg), ['on', 'off']); break;
      case '--pace': opts.pace = oneOf(arg, take(i++, arg), ['on', 'off']); break;
      case '--layout': opts.layout = oneOf(arg, take(i++, arg), ['expanded', 'compact']); break;
      case '--value': opts.value = oneOf(arg, take(i++, arg), ['percent', 'remaining']); break;
      case '--time': opts.time = oneOf(arg, take(i++, arg), ['relative', 'absolute', 'both']); break;
      case '--font': opts.font = take(i++, arg); break;
      case '--set': opts.set.push(take(i++, arg)); break;
      case '--width': {
        const width = Number(take(i++, arg));
        if (!Number.isInteger(width) || width < 20 || width > 1000) throw new Error('--width must be a whole number from 20 to 1000');
        opts.width = width;
        break;
      }
      default: throw new Error(`Unknown option ${arg}. See --help.`);
    }
  }
  return opts;
}

// `true`, `42`, `["a"]` and `"quoted"` are JSON; anything else is text, as in `hud set`.
function parseValue(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function setPath(target, key, value) {
  const parts = key.split('.');
  let node = target;
  for (const part of parts.slice(0, -1)) {
    if (typeof node[part] !== 'object' || node[part] === null || Array.isArray(node[part])) node[part] = {};
    node = node[part];
  }
  node[parts.at(-1)] = value;
}

/** The config assignments the options ask for, in order; --set comes last so it wins. */
export function assignments(opts, bar = opts.bar) {
  const out = [['display.showAccountUsage', opts.accounts === 'on'], ['display.showCodexUsage', opts.accounts === 'on']];
  if (bar && bar !== 'all') out.push(['colors.barFilled', BARS[bar][0]], ['colors.barEmpty', BARS[bar][1]]);
  if (opts.emoji) out.push(['display.showDuration', opts.emoji === 'on']);
  if (opts.layout) out.push(['lineLayout', opts.layout]);
  if (opts.value) out.push(['display.usageValue', opts.value]);
  if (opts.time) out.push(['display.timeFormat', opts.time]);
  if (opts.pace) out.push(['display.usagePace', opts.pace === 'on']);
  for (const pair of opts.set) {
    const at = pair.indexOf('=');
    if (at <= 0) throw new Error(`--set ${JSON.stringify(pair)} is not key=value`);
    out.push([pair.slice(0, at).trim(), parseValue(pair.slice(at + 1))]);
  }
  for (const [key, value] of out) {
    const problem = checkValue(key, value);
    if (problem) throw new Error(problem);
  }
  return out;
}

/** The user's config files, found as the HUD finds them (collector.mjs), or nothing with --defaults. */
export function userConfig(defaults, env = process.env) {
  if (defaults) return { base: {}, files: [] };
  const { configPath, overridePath } = claudePaths(env);
  const loaded = loadConfigFiles({ config: configPath, override: overridePath });
  const files = [configPath, overridePath].filter((file) => fs.existsSync(file));
  return { base: mergeOverrides(loaded.base, loaded.override), files };
}

/** A fixed session: every account row type the HUD has. As in src/main.ts, each account source shows only when its display key is on. */
export function sampleContext(config, now) {
  const at = (minutes) => new Date(now + minutes * MIN);
  const win = (percent, resetMin, fullMin = null) => ({ percent, resetAt: at(resetMin), fullAt: fullMin === null ? null : at(fullMin) });
  return {
    stdin: {
      cwd: '/home/user/my-project',
      model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
      context_window: { context_window_size: 200_000, used_percentage: 45 },
      cost: { total_cost_usd: 1.23, total_duration_ms: 75 * MIN },
    },
    transcript: { tools: [], skills: [], mcpServers: [], mcpErrors: [], agents: [], todos: [], sessionStart: at(-75) },
    claudeMdCount: 0, rulesCount: 0, mcpCount: 0, hooksCount: 0,
    costTotals: null, outputSpeed: null, memoryUsage: null, extraLabel: null,
    gitStatus: { branch: 'main', isDirty: true, ahead: 0, behind: 0 },
    usageData: { fiveHour: 62, sevenDay: 48, fiveHourResetAt: at(130), sevenDayResetAt: at(6600) },
    accounts: {
      claude: !config.display.showAccountUsage ? null : [
        { name: 'GAO', at: now, served: true, blockedForS: 0, fiveHour: win(62, 130, 65), sevenDay: win(48, 6600, 2640) },
        { name: 'GAO2', at: now, served: false, blockedForS: 93_600, fiveHour: win(0, 295), sevenDay: win(100, 1560) },
      ],
      codex: !config.display.showCodexUsage ? null : {
        fetchedAt: now,
        accounts: [
          { name: 'gao@example.com', at: now, served: true, fiveHour: win(20, 100), sevenDay: win(46, 6600), limitReached: null, unavailable: null },
          { name: 'gao2@example.com', at: now, served: false, fiveHour: win(0, 100), sevenDay: win(2, 8800), limitReached: null,
            unavailable: { reason: 'no credits', at: now - 15 * MIN } },
        ],
      },
    },
    config,
  };
}

/** One test row per glyph group: `name  x|g|g|…`. A glyph wider than its cell covers a `|`. */
export function glyphRows() {
  const width = Math.max(...GLYPHS.map(([name]) => name.length));
  return GLYPHS.map(([name, glyphs]) => `${name.padEnd(width)}  x|${[...glyphs].join('|')}|`);
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

/** The lines to print for these options. `now` is fixed by the caller so tests are stable. */
export function previewLines(opts, { base = {}, files = [], now = Date.now(), columns = 120 } = {}) {
  const width = opts.width ?? columns;
  const bars = opts.bar === 'all' ? Object.keys(BARS) : [opts.bar];
  const out = [];
  out.push(`# hud-preview  width ${width}  config: ${files.length > 0 ? files.join(', ') : 'defaults'}${opts.font ? `  font under test: ${opts.font}` : ''}`);
  if (opts.font) {
    out.push(`# Set it in Orca: Settings > Terminal > Font family = ${opts.font}. Orca 1.4.291 has no CLI for it.`);
  }
  for (const bar of bars) {
    const raw = structuredClone(base);
    for (const [key, value] of assignments(opts, bar)) setPath(raw, key, value);
    const config = mergeConfig(raw);
    // The labels follow config.language, as in a real render (src/main.ts).
    setLanguage(config.language);
    if (bars.length > 1) out.push('', `## --bar ${bar}  (${BARS[bar].join(' ')})`);
    out.push(...renderLines(sampleContext(config, now), width, now));
  }
  if (opts.glyphs) out.push('', '## glyphs: each must fill one cell, between its own | |', ...glyphRows());
  return opts.color ? out : out.map(stripAnsi);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(HELP);
      return;
    }
    const { base, files } = userConfig(opts.defaults);
    const lines = previewLines(opts, { base, files, columns: process.stdout.columns || 120 });
    process.stdout.write(`${lines.join('\n')}\n`);
  } catch (error) {
    console.error(`hud-preview: ${error.message}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await main();
