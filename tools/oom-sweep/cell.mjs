// One door of the out-of-memory sweep, at every amount of memory left.
//
//   node tools/oom-sweep/cell.mjs <doorIndex> [--break=<control>]
//
// Writes a line as each step starts and another as it ends, so that a parent
// watching a process die knows how much memory it had left at the time.

import { writeSync } from 'node:fs';
import lua_native from '../target.mjs';
import { DOORS, MAX_MEMORY, ON_DEMAND, prelude } from './doors.mjs';

// Close together where one allocation is decided, further apart beyond that.
export const STEPS = [];
for (let k = 0; k < 256; k += 8) STEPS.push(k);
for (let k = 256; k < 1200; k += 24) STEPS.push(k);
for (let k = 1200; k < 4000; k += 400) STEPS.push(k);
STEPS.push(20_000);
// How many values the doors that move many at once move.
const WIDTHS = [10, 200, 5_000, 100_000, 900_000];

const say = (record) => writeSync(1, `${JSON.stringify(record)}\n`);
const broken = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice(8);

const CONTROLS = {
  // A process that dies the way an unprotected allocation makes it die.
  abort: { id: 'control', run: (_lua, k, fill) => { fill(k); if (k === 64) process.abort(); return 1; } },
  // A promise nobody settles.
  hang: { id: 'control', run: (_lua, k, fill) => { fill(k); return k === 64 ? new Promise(() => {}) : 1; } },
  // A door that never fills the state.
  roomy: { id: 'control', run: () => 1 },
  // An answer that changes with the memory left and does not say so.
  wrong: {
    id: 'control',
    run: (lua, k, fill) => { fill(k); return k < 400 ? 'half' : lua.get_global('held'); },
  },
  // A context left unusable.
  // A door that moves many values and loses some.
  narrow: { id: 'control', wide: true, run: (_lua, n) => Math.min(n, 5_000) },
  dead: { id: 'control', run: (lua, k, fill) => { fill(k); if (k === 64) lua.dispose(); return 1; } },
};

const door = broken ? CONTROLS[broken] : DOORS[Number(process.argv[2])];

// The first line is the outcome; the traceback under it says where, and where
// moves with what the traceback itself had room for.
// An address is `0x...` from most C libraries and sixteen bare digits from MSVC's.
const firstLine = (text) => String(text).split('\n')[0].replace(/0x[0-9a-f]+|\b[0-9A-F]{16}\b/g, '0x…').slice(0, 160);

function render(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'function') return 'a function';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `${value.length} bytes`;
  if (value && typeof value === 'object') {
    const shape = Object.entries(value).map(([k, v]) => `${k}: ${k === 'error' ? firstLine(v) : render(v)}`);
    return `{${shape.join(', ')}}`;
  }
  return typeof value === 'string' ? JSON.stringify(firstLine(value)) : JSON.stringify(value);
}

if (door.wide) {
  for (const n of WIDTHS) {
    say({ start: n });
    const lua = new lua_native.init({}, { libraries: 'all' });
    let answer;
    try { answer = await door.run(lua, n); } catch (error) { answer = `threw ${firstLine(error?.message ?? error)}`; }
    let after;
    try { after = lua.execute_script('return 6 * 7'); } catch (error) { after = firstLine(error.message); }
    lua.dispose();
    say({ end: n, answer, after });
  }
  say({ done: true });
  process.exit(0);
}

for (const k of STEPS) {
  say({ start: k });
  const lua = new lua_native.init({}, { libraries: 'all', maxMemory: MAX_MEMORY });
  lua.execute_script(prelude);
  for (const [name, code] of Object.entries(ON_DEMAND)) {
    if (door.id.includes(`(${name})`)) lua.execute_script(code);
  }
  lua.get_global('calibrate')(lua.get_memory_usage());
  const fill = lua.get_global('fill');
  const drain = lua.get_global('drain');
  let answer;
  try {
    answer = render(await door.run(lua, k, fill));
  } catch (error) {
    answer = `threw ${firstLine(error?.message ?? error)}`;
  }
  // The context has to come through it: give the memory back and ask it
  // something.
  let after;
  let proof;
  try {
    drain();
    [after, proof] = lua.execute_script('return 6 * 7, proof[1]');
  } catch (error) {
    after = firstLine(error.message);
  }
  try { lua.dispose(); } catch { /* the "dead" control has done it */ }
  say({ end: k, answer, after, full: proof === k });
}
say({ done: true });
