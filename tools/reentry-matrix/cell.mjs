// One cell of the re-entry matrix: one door, interrupted by one action.
//
//   node --expose-gc tools/reentry-matrix/cell.mjs <doorId> <actionId> [--break=<control>]
//
// Prints one JSON line when everything it started has settled. Whether it gets
// that far is half of what is being asked.

import { writeSync } from 'node:fs';
import lua_native from '../target.mjs';
import { DOORS } from './doors.mjs';
import { ACTIONS } from './actions.mjs';

const [doorId, actionId, flag = ''] = process.argv.slice(2);
const broken = flag.startsWith('--break=') ? flag.slice(8) : '';

const CONTROLS = {
  crash: (_lua, fire) => { fire(); process.abort(); },
  hang: (_lua, fire) => { fire(); return new Promise(() => {}); },
  silent: () => 5,
  idle: (_lua, fire) => { fire(); return 5; },
  wrong: (_lua, fire) => { fire(); return 6; },
  opaque: (_lua, fire) => { fire(); throw new Error('Invalid argument'); },
  stuck: (lua, fire) => { fire(); lua.set_global('never', () => new Promise(() => {})); lua.execute_async('never()'); return 5; },
};

const door = broken ? { run: CONTROLS[broken] } : DOORS.find((d) => d.id === doorId);
const action = ACTIONS.find((a) => a.id === actionId);
if (!door?.run || !action) process.exit(2);

// What a door threw may be the object it was given, with a getter that throws.
const text = (error) => {
  try {
    return String(error?.message ?? error).split('\n')[0].slice(0, 220);
  } catch {
    return 'something thrown whose message cannot be read';
  }
};
const render = (value) => JSON.stringify(value, (_k, v) => {
  if (typeof v === 'function') return 'a function';
  if (Array.isArray(v) && v.length > 5) return `${v.length} items`;
  return v;
}) ?? 'undefined';

const lua = new lua_native.init({}, { libraries: 'all' });
const started = [];
const record = { fired: 0, allowed: null };

const fire = () => {
  // Once: the action's own API calls can run the same getter.
  if (record.fired++ > 0) return;
  try {
    action.apply(lua, started);
    record.allowed = true;
  } catch (error) {
    record.allowed = false;
    record.refusal = text(error);
  }
};

try {
  record.answer = render(await door.run(lua, fire));
} catch (error) {
  record.threw = text(error);
}

// What the action started has to come to an end of its own, right or refused.
record.started = [];
for (const promise of started) {
  record.started.push(await promise.then(render, (error) => `threw ${text(error)}`));
}

// And the context has to be usable, unless the action was allowed to end it.
try {
  record.after = lua.execute_script('return 6 * 7');
} catch (error) {
  record.after = text(error);
}
writeSync(1, `\n##REENTRY##${JSON.stringify(record)}\n`);
process.exit(0);
