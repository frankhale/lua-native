// One door of the conversion-limits sweep under one limit and one table mode:
// every shape that must be stopped, and every honest value that must not be.
//
//   node tools/conversion-limits/cell.mjs <doorIndex> <limitId> <objects|map> [--break=<control>]
//
// One JSON line as each case starts and one as it ends, so that a parent which
// has to kill the process knows what it was doing.

import { writeSync } from 'node:fs';
import lua_native from '../target.mjs';
import { DOORS, HONEST, LIMITS, SHAPES } from './cases.mjs';

const [doorIndex, limitId, mode, flag = ''] = process.argv.slice(2);
const broken = flag.startsWith('--break=') ? flag.slice(8) : '';
const say = (record) => writeSync(1, `${JSON.stringify(record)}\n`);

// How each way of getting this wrong looks from outside.
const CONTROLS = {
  // No limit set, which is the defect: the copy runs until something kills it.
  unlimited: { run: (lua, b) => lua.execute_script(`${b} return t`) },
  // A limit that also refuses what it should let through.
  strict: { run: () => { throw new Error('execution timeout, instruction limit exceeded, not enough memory'); } },
  // Stopped, for the wrong reason.
  other: { run: () => { throw new Error('something else'); } },
};
const door = broken ? CONTROLS[broken] : DOORS[Number(doorIndex)];
const limit = LIMITS.find((l) => l.id === limitId);

async function measure(kind, value) {
  say({ start: `${kind}: ${value.id}` });
  const lua = new lua_native.init({}, {
    libraries: 'all',
    ...(broken === 'unlimited' ? {} : limit.options),
    ...(mode === 'map' ? { tableAs: 'map' } : {}),
  });
  const before = process.memoryUsage.rss();
  const began = performance.now();
  let threw = null;
  try {
    await door.run(lua, value.code, limit.id);
  } catch (error) {
    threw = String(error?.message ?? error).split('\n')[0].slice(0, 200);
  }
  const ms = Math.round(performance.now() - began);
  const mb = Math.round((process.memoryUsage.rss() - before) / 1e6);
  let after;
  try { after = lua.execute_script('return 6 * 7'); } catch (error) { after = String(error.message).split('\n')[0]; }
  lua.dispose();
  say({ end: `${kind}: ${value.id}`, kind, threw, ms, mb, after });
}

for (const shape of SHAPES) if (shape.budget.includes(limit.id)) await measure('shared', shape);
if (!door.repeats) for (const value of HONEST) await measure('honest', value);
say({ done: true });
