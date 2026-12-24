// The out-of-memory sweep: what does each door do when the state is full?
//
//   node tools/oom-sweep/run.mjs                  # every door
//   node tools/oom-sweep/run.mjs --control        # just the controls
//   node tools/oom-sweep/run.mjs --door=resume    # the doors whose name has it
//
// **Why this exists.** `maxMemory` is a limit a script can reach on purpose, and
// Lua reports it by raising an error from whatever allocated. Raised where no
// protected call is on the C stack, that error has no handler and Lua aborts the
// process. So one allocation on the wrong side of a `lua_pcall` is a way for a
// script to end the host, and it works only at the few sizes where every
// allocation before it still fits. The December 2026 audit found one in the
// function that turns an error into text, on the path taken for a coroutine: a
// place the exception matrix reaches with plenty of memory, and passes.
//
// **The search.** Every door is run with the state filled to within k bytes of
// its limit, for k from nothing up to more than it needs, eight bytes apart
// where it matters. At each k the door must do one of two things:
//
//   * answer exactly as it does with room to spare; or
//   * fail with "not enough memory".
//
// Dying, hanging, answering something else, or leaving the context unable to
// run anything once the memory is given back is a finding.
//
// **And the other shortage.** Lua's stack is as easy for a script to use up, and
// running off the end of it is not an error either. The `wide` doors move up to
// 900,000 values at once, and must carry them or refuse. The audit found
// `io.read` writing past the end at 100,000.
//
// `raising-calls` in tools/invariants asks the same question of the source. It
// covers doors nobody listed here; this covers what that analysis has to take on
// trust.
//
// **One process per door**: the failure being looked for ends the process.

import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { childEnv } from '../sanitizer-env.mjs';
import { DOORS } from './doors.mjs';
import { ACCEPTED, acceptedEntry } from './expected.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CELL = join(HERE, 'cell.mjs');
const CELL_TIMEOUT_MS = Number(process.env.LUA_NATIVE_CELL_TIMEOUT_MS ?? 60_000);
// Half the machine: a process here holds one small state.
const JOBS = Math.max(1, Math.floor(availableParallelism() / 2));

const argv = process.argv.slice(2);
const controlOnly = argv.includes('--control');
const onlyDoor = argv.find((a) => a.startsWith('--door='))?.slice(7) ?? null;

function runCell(index, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CELL, String(index), ...extra], {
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
      const records = [];
      for (const line of out.split('\n')) {
        // A script's own output shares the pipe, and is not a record.
        try { records.push(JSON.parse(line)); } catch { /* not ours */ }
      }
      resolve({ records, code, signal, timedOut, stderr: err.trim().split('\n').slice(-3).join(' | ').slice(0, 300) });
    });
  });
}

const isShortage = (answer) => /not enough memory/.test(answer);
// What Lua and JavaScript say when there are more values than they can carry.
const isTooWide = (answer) => /^threw .*(stack|too many|not enough memory)/.test(answer);

// The single classifier, shared by the run and its controls.
function classify(door, result) {
  const { records } = result;
  const steps = records.filter((r) => r.end !== undefined);
  if (!records.some((r) => r.done)) {
    const at = records.filter((r) => r.start !== undefined).pop()?.start;
    // Exit code 13 is Node's "the event loop is empty and a top-level await is
    // still waiting": a promise that will never settle.
    const kind = result.timedOut || result.code === 13 ? 'HANG' : 'CRASH';
    return [{ kind, detail: `${door.wide ? `with ${at} values` : `with ${at} bytes left`}: code=${result.code} signal=${result.signal} ${result.stderr}` }];
  }
  const findings = [];
  if (door.wide) {
    for (const { end: n, answer, after } of steps) {
      if (after !== 42) findings.push({ kind: 'UNUSABLE-AFTER', detail: `after ${n} values the context answered ${after}` });
      if (answer !== n && !isTooWide(answer)) findings.push({ kind: 'DIFFERENT-ANSWER', detail: `${n} values: ${answer}` });
    }
    if (steps[1].answer !== steps[1].end) findings.push({ kind: 'VACUOUS', detail: `it cannot carry even ${steps[1].end} values: ${steps[1].answer}` });
    return findings;
  }
  const roomy = steps[steps.length - 1].answer;
  for (const { end: k, answer, after } of steps) {
    if (after !== 42) findings.push({ kind: 'UNUSABLE-AFTER', detail: `with ${k} bytes left it answered ${answer}, and then the context answered ${after}` });
    if (answer === roomy || isShortage(answer)) continue;
    const entry = acceptedEntry(door.id, answer);
    if (entry) { entry.used = true; continue; }
    findings.push({ kind: 'DIFFERENT-ANSWER', detail: `with ${k} bytes left: ${answer}\n  with room to spare: ${roomy}` });
  }
  if (isShortage(roomy)) findings.push({ kind: 'VACUOUS', detail: 'it never succeeded, even with room to spare' });
  const unfilled = steps.filter((s) => s.after === 42 && !s.full).length;
  if (unfilled > 0) findings.push({ kind: 'VACUOUS', detail: `the state was never proven full at ${unfilled} sizes, so nothing was measured there` });
  return findings;
}

// --- controls ---------------------------------------------------------------------

async function runControls() {
  const expects = [
    ['a process that aborts part-way is a CRASH, and says how much was left', 'abort', (f) => f.length === 1 && f[0].kind === 'CRASH' && /with 64 bytes/.test(f[0].detail)],
    ['a promise nobody settles is a HANG', 'hang', (f) => f.length === 1 && f[0].kind === 'HANG'],
    ['a door that never filled the state is VACUOUS', 'roomy', (f) => f.some((x) => x.kind === 'VACUOUS')],
    ['an answer that changes with the memory left is a finding', 'wrong', (f) => f.some((x) => x.kind === 'DIFFERENT-ANSWER')],
    ['a context left unusable is a finding', 'dead', (f) => f.some((x) => x.kind === 'UNUSABLE-AFTER')],
    ['a door that loses values when there are many is a finding', 'narrow', (f) => f.some((x) => x.kind === 'DIFFERENT-ANSWER'), true],
  ];
  console.log('Control (a search that reports clean must first report dirty):\n');
  const verdicts = await Promise.all(expects.map(async ([name, id, test, wide]) => {
    const findings = classify({ id: 'control', wide }, await runCell(-1, [`--break=${id}`]));
    return [name, test(findings), findings];
  }));
  for (const [name, ok, findings] of verdicts) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}`);
    if (!ok) console.log(`        got ${JSON.stringify(findings.slice(0, 2))}`);
  }
  console.log('');
  return verdicts.every(([, ok]) => ok);
}

// --- the sweep --------------------------------------------------------------------

if (!await runControls()) {
  console.error('controls failed; refusing to run a search that cannot report dirty.');
  process.exit(1);
}
if (controlOnly) process.exit(0);

const cells = DOORS.map((door, index) => ({ door, index })).filter(({ door }) => !onlyDoor || door.id.includes(onlyDoor));
if (cells.length === 0) { console.error(`no door's name has '${onlyDoor}' in it`); process.exit(1); }

const findings = [];
let steps = 0;
let shortages = 0;
const queue = [...cells];
await Promise.all(Array.from({ length: JOBS }, async () => {
  for (let cell = queue.shift(); cell; cell = queue.shift()) {
    const result = await runCell(cell.index);
    const ended = result.records.filter((r) => r.end !== undefined);
    steps += ended.length;
    if (!cell.door.wide) shortages += ended.filter((r) => isShortage(r.answer)).length;
    for (const f of classify(cell.door, result)) findings.push({ door: cell.door.id, ...f });
  }
}));

// Between them the doors have to have met the shortage, or every one of those
// answers was given with room to spare.
if (!onlyDoor && shortages === 0) findings.push({ door: 'the whole sweep', kind: 'VACUOUS', detail: 'no door ever ran out of memory' });

console.log(`Doors: ${cells.length}, one process each; ${steps} runs, ${shortages} of which ran out of memory`);
console.log(`  FINDINGS            ${findings.length}`);
// One door fails the same way at many sizes. The first says it.
const shown = new Set();
for (const f of findings) {
  const key = `${f.door}#${f.kind}`;
  if (shown.has(key)) continue;
  shown.add(key);
  const more = findings.filter((x) => x.door === f.door && x.kind === f.kind).length - 1;
  console.log(`\n${f.kind}  ${f.door}${more ? `  (and at ${more} more sizes)` : ''}\n  ${f.detail}`);
}
let stale = 0;
if (!onlyDoor) {
  for (const e of ACCEPTED) {
    if (e.used) continue;
    stale++;
    console.log(`\nUNUSED ledger entry: ${e.door} answering ${e.answer} — remove or explain it.`);
  }
}
const dirty = findings.length > 0 || stale > 0;
console.log(dirty ? '\ndirty.' : '\nclean.');
process.exit(dirty ? 1 : 0);
