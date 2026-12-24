// The re-entry matrix: what happens to an operation when the host's own
// JavaScript, running part-way through it, retires the state it is using?
//
//   node tools/reentry-matrix/run.mjs                     # the whole matrix
//   node tools/reentry-matrix/run.mjs --control           # just the controls
//   node tools/reentry-matrix/run.mjs --door=await        # doors whose name has it
//   node tools/reentry-matrix/run.mjs --action=reset      # actions whose name has it
//
// **Why this exists.** Nearly every operation here runs JavaScript in the middle
// of itself: a getter on a value being converted, a Proxy trap on a handle, a
// converter, a promise's `then`. That code is free to call the context back, and
// what it calls may be `cancel()`, `reset()` or a worker run. The December 2026
// audit found eight doors where it could, and the operation went on to use a
// state that had been freed or was running on another thread. All eight had been
// read before, by people and by instruments: `lifecycle-matrix` retires a state
// *between* operations, and `exception-matrix` throws from inside one, but
// nothing retired a state from inside one.
//
// **The property.** Whatever the interruption does, each of these holds:
//
//   * the process survives, and everything that was started settles;
//   * the interrupted operation answers as it does uninterrupted, or fails with
//     one of the reasons in `REASONS`;
//   * an action that is refused says why, and one that is allowed does its work;
//   * the context is usable afterwards.
//
// `reentry-guarding` in tools/invariants asks the same question of the source.
// It covers every door but trusts the claim it looks for; this watches the claim
// work.
//
// **One process per cell**: what is being looked for is a use-after-free, or two
// threads in one state. Run it under `test-harness-asan` for the ones that would
// survive by luck.

import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { childEnv } from '../sanitizer-env.mjs';
import { DOORS } from './doors.mjs';
import { ACTIONS } from './actions.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CELL = join(HERE, 'cell.mjs');
const MARKER = '##REENTRY##';
const CELL_TIMEOUT_MS = Number(process.env.LUA_NATIVE_CELL_TIMEOUT_MS ?? 20_000);
const JOBS = Math.max(1, Math.floor(availableParallelism() / 2));

const argv = process.argv.slice(2);
const controlOnly = argv.includes('--control');
const only = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;

// Why an interrupted operation may fail. The run was cancelled, or the
// interruption started a run of its own and the state is that one's now.
const REASONS = [
  /execution cancelled/,
  /Lua context is busy with an async operation/,
];
// Why an interruption may be refused.
const REFUSALS = [
  /Lua context is busy with an async operation/,
  /cannot be called from inside another lua-native call/,
  /cannot be called while Lua is executing/,
];

function runCell(door, action, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--expose-gc', CELL, door, action, ...extra], {
      cwd: join(HERE, '../..'), stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(),
    });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, CELL_TIMEOUT_MS);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const at = out.indexOf(MARKER);
      const record = at < 0 ? null : JSON.parse(out.slice(at + MARKER.length).split('\n')[0]);
      resolve({ record, code, signal, timedOut, stderr: err.trim().split('\n').slice(0, 4).join(' | ').slice(0, 400) });
    });
  });
}

const outcome = (r) => (r.threw !== undefined ? `threw ${r.threw}` : r.answer);

// The single classifier, shared by the run and its controls. `calm` is the same
// door's cell with the action that does nothing.
function classify(result, calm, action) {
  const { record } = result;
  if (record === null) {
    // 13: the event loop ran dry with a top-level await still waiting.
    const kind = result.timedOut || result.code === 13 ? 'HANG' : 'CRASH';
    return [{ kind, detail: `code=${result.code} signal=${result.signal} ${result.stderr}` }];
  }
  if (record.fired === 0) return [{ kind: 'VACUOUS', detail: `the interruption never ran; the door answered ${outcome(record)}` }];
  const findings = [];
  if (outcome(record) !== outcome(calm) && !(record.threw && REASONS.some((r) => r.test(record.threw)))) {
    findings.push({ kind: 'WRONG-ANSWER', detail: `answered ${outcome(record)}\n  uninterrupted: ${outcome(calm)}` });
  }
  if (!record.allowed && !REFUSALS.some((r) => r.test(record.refusal))) {
    findings.push({ kind: 'OPAQUE-REFUSAL', detail: `the interruption was refused with: ${record.refusal}` });
  }
  for (const s of record.started) {
    if (s !== '42') findings.push({ kind: 'WRONG-ANSWER', detail: `the run the interruption started answered ${s}` });
  }
  if (record.after !== 42 && !(action.retires && record.allowed)) {
    findings.push({ kind: 'UNUSABLE-AFTER', detail: `afterwards the context answered ${record.after}` });
  }
  return findings;
}

// --- controls ----------------------------------------------------------------------

const NONE = ACTIONS.find((a) => a.id === 'none');
const has = (kind) => (findings) => findings.some((f) => f.kind === kind);

async function runControls() {
  const calm = { fired: 1, allowed: true, answer: '5', started: [], after: 42 };
  const broken = [
    ['a process that dies is a CRASH', 'crash', has('CRASH')],
    ['a promise that never settles is a HANG', 'hang', has('HANG')],
    ['a door that never runs the interruption is VACUOUS', 'silent', has('VACUOUS')],
    ['an answer that differs from the uninterrupted one is a finding', 'wrong', has('WRONG-ANSWER')],
    ['failing with a reason nobody ruled on is a finding', 'opaque', has('WRONG-ANSWER')],
    ['a context left busy for good is a finding', 'stuck', has('UNUSABLE-AFTER')],
  ];
  const verdicts = await Promise.all(broken.map(async ([name, id, test]) => {
    const findings = classify(await runCell('control', 'none', [`--break=${id}`]), calm, NONE);
    return [name, test(findings), findings];
  }));
  // Every action has to do its work when nothing is in its way. Otherwise a
  // matrix full of refusals says nothing about what was refused.
  verdicts.push(...await Promise.all(ACTIONS.map(async (action) => {
    const { record } = await runCell('control', action.id, ['--break=idle']);
    const ok = record !== null && record.allowed === true && record.started.every((s) => s === '42')
      && (action.retires ? record.after !== 42 : record.after === 42);
    return [`on an idle context, '${action.id}' is allowed and works`, ok, record];
  })));
  console.log('Control (a search that reports clean must first report dirty):\n');
  for (const [name, ok, got] of verdicts) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}`);
    if (!ok) console.log(`        got ${JSON.stringify(got)}`);
  }
  console.log('');
  return verdicts.every(([, ok]) => ok);
}

// --- the matrix ---------------------------------------------------------------------

if (!await runControls()) {
  console.error('controls failed; refusing to run a search that cannot report dirty.');
  process.exit(1);
}
if (controlOnly) process.exit(0);

const doors = DOORS.filter((d) => !only('door') || d.id.includes(only('door')));
const actions = ACTIONS.filter((a) => a !== NONE && (!only('action') || a.id.includes(only('action'))));
if (doors.length === 0 || actions.length === 0) { console.error('nothing matches that filter'); process.exit(1); }

const findings = [];
let refused = 0;
let allowed = 0;
async function each(items, visit) {
  const queue = [...items];
  await Promise.all(Array.from({ length: JOBS }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) await visit(item);
  }));
}

const calm = new Map();
await each(doors, async (door) => {
  const result = await runCell(door.id, NONE.id);
  const own = classify(result, result.record ?? {}, NONE);
  if (own.length === 0) calm.set(door.id, result.record);
  for (const f of own) findings.push({ door: door.id, action: NONE.id, ...f });
});
const cells = doors.filter((d) => calm.has(d.id)).flatMap((door) => actions.map((action) => ({ door, action })));
await each(cells, async ({ door, action }) => {
  const result = await runCell(door.id, action.id);
  if (result.record?.allowed === true) allowed++;
  if (result.record?.allowed === false) refused++;
  for (const f of classify(result, calm.get(door.id), action)) findings.push({ door: door.id, action: action.id, ...f });
});

console.log(`Cells: ${cells.length} (${doors.length} doors x ${actions.length} actions), one process each`);
console.log(`  the interruption was allowed ${allowed} times and refused ${refused}`);
console.log(`  FINDINGS            ${findings.length}`);
for (const f of findings) console.log(`\n${f.kind}  ${f.door} x ${f.action}\n  ${f.detail}`);
console.log(findings.length ? '\ndirty.' : '\nclean.');
process.exit(findings.length ? 1 : 0);
