// The conversion-limits sweep: do the limits a host sets hold while a value is
// being copied out of Lua?
//
//   node tools/conversion-limits/run.mjs                  # every door
//   node tools/conversion-limits/run.mjs --control        # just the controls
//   node tools/conversion-limits/run.mjs --door=resume    # the doors whose name has it
//
// **Why this exists.** `maxInstructions` and `timeout` are enforced from a hook
// that fires while Lua runs instructions, and `maxMemory` from Lua's allocator.
// Copying a value out runs no instruction and allocates nothing of Lua's, so
// until December 2026 none of the three saw it. And the copy is not in
// proportion to what the script made: Lua shares a table that is reached twice,
// the copy makes it twice. Twenty-two lines of `t = { t, t }` cost Lua a
// kilobyte and the host 1.2 GB and 14 seconds, under a 100 ms timeout.
//
// **The property**, for every door, limit and shape:
//
//   * a value whose copy is out of all proportion is refused, by the limit that
//     was set and in its own words, before it has cost much time or memory;
//   * a value that shares nothing goes through, however tight the limit, as long
//     as the script could build it;
//   * the context is usable afterwards.
//
// This measures time, like `crossing-cost`, but only to tell milliseconds from
// never: the shapes grow as 2^40, so a door that misses one does not finish late.
// It does not finish.
//
// `conversion-metering` in tools/invariants asks the same question of the source.

import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { childEnv, SANITIZED } from '../sanitizer-env.mjs';
import { DOORS, LIMITS } from './cases.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CELL = join(HERE, 'cell.mjs');
// Fewer than the other harnesses: a door that misses a limit is a process taking
// memory as fast as it can until it is killed.
const JOBS = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)));

// What "before it has cost much" means. A refusal takes the limit's own time and
// some; both figures are far above what one costs and far below what a miss does.
const SLOW = SANITIZED ? 10 : 1;
const MAX_MS = 8_000 * SLOW;
const MAX_MB = 400 * SLOW;
// A case that outlives this is not going to be refused.
const CASE_TIMEOUT_MS = MAX_MS + 1_000;

const argv = process.argv.slice(2);
const controlOnly = argv.includes('--control');
const onlyDoor = argv.find((a) => a.startsWith('--door='))?.slice(7) ?? null;

function runCell(doorIndex, limitId, mode, extra = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CELL, String(doorIndex), limitId, mode, ...extra], {
      cwd: join(HERE, '../..'), stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(),
    });
    const records = [];
    let pending = '';
    let err = '';
    let killed = null;
    const kill = () => { killed = `still running after ${CASE_TIMEOUT_MS} ms`; child.kill('SIGKILL'); };
    let timer = setTimeout(kill, CASE_TIMEOUT_MS);
    child.stdout.on('data', (d) => {
      pending += d;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        try { records.push(JSON.parse(line)); } catch { continue; }
        clearTimeout(timer);
        timer = setTimeout(kill, CASE_TIMEOUT_MS);
      }
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ records, code, signal, killed, stderr: err.trim().split('\n').slice(0, 2).join(' | ').slice(0, 200) });
    });
  });
}

// The single classifier, shared by the run and its controls.
function classify(result, limit) {
  const findings = [];
  for (const r of result.records) {
    if (r.end === undefined) continue;
    if (r.kind === 'shared' && r.threw === null) {
      findings.push({ kind: 'NOT-LIMITED', detail: `${r.end}: the whole copy was made (${r.ms} ms, ${r.mb} MB)` });
    } else if (r.kind === 'shared' && !limit.message.test(r.threw)) {
      findings.push({ kind: 'WRONG-REASON', detail: `${r.end}: ${r.threw}` });
    } else if (r.ms > MAX_MS || (r.kind === 'shared' && r.mb > MAX_MB)) {
      findings.push({ kind: 'TOO-LATE', detail: `${r.end}: it took ${r.ms} ms and ${r.mb} MB` });
    } else if (r.kind === 'honest' && r.threw !== null) {
      findings.push({ kind: 'HONEST-REFUSED', detail: `${r.end}: ${r.threw}` });
    }
    if (r.after !== 42) findings.push({ kind: 'UNUSABLE-AFTER', detail: `${r.end}: afterwards the context answered ${r.after}` });
  }
  if (!result.records.some((r) => r.done)) {
    const at = result.records.filter((r) => r.start !== undefined).pop()?.start ?? 'before its first case';
    findings.push({
      kind: result.killed ? 'NOT-LIMITED' : 'CRASH',
      detail: `${at}: ${result.killed ?? `code=${result.code} signal=${result.signal} ${result.stderr}`}`,
    });
  }
  return findings;
}

// --- controls -----------------------------------------------------------------------

async function runControls() {
  const limit = LIMITS.find((l) => l.id === 'timeout');
  const expects = [
    ['a copy nothing stops is NOT-LIMITED', 'unlimited', (f) => f.some((x) => x.kind === 'NOT-LIMITED')],
    ['a limit that refuses an honest value is a finding', 'strict', (f) => f.some((x) => x.kind === 'HONEST-REFUSED')],
    ['a refusal in the wrong words is a finding', 'other', (f) => f.some((x) => x.kind === 'WRONG-REASON')],
  ];
  console.log('Control (a search that reports clean must first report dirty):\n');
  const verdicts = await Promise.all(expects.map(async ([name, id, test]) => {
    const findings = classify(await runCell(-1, limit.id, 'objects', [`--break=${id}`]), limit);
    return [name, test(findings), findings];
  }));
  for (const [name, ok, got] of verdicts) {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}`);
    if (!ok) console.log(`        got ${JSON.stringify(got.slice(0, 2))}`);
  }
  console.log('');
  return verdicts.every(([, ok]) => ok);
}

// --- the sweep ----------------------------------------------------------------------

if (!await runControls()) {
  console.error('controls failed; refusing to run a search that cannot report dirty.');
  process.exit(1);
}
if (controlOnly) process.exit(0);

const cells = DOORS.flatMap((door, index) => LIMITS.flatMap((limit) => ['objects', 'map'].map((mode) => ({ door, index, limit, mode }))))
  .filter(({ door }) => !onlyDoor || door.id.includes(onlyDoor));
if (cells.length === 0) { console.error(`no door's name has '${onlyDoor}' in it`); process.exit(1); }

const findings = [];
let cases = 0;
let slowest = { ms: 0 };
let largest = { mb: 0 };
const queue = [...cells];
await Promise.all(Array.from({ length: JOBS }, async () => {
  for (let cell = queue.shift(); cell; cell = queue.shift()) {
    const result = await runCell(cell.index, cell.limit.id, cell.mode);
    const name = `${cell.door.id} x ${cell.limit.id} (tables as ${cell.mode})`;
    for (const r of result.records) {
      if (r.end === undefined) continue;
      cases++;
      if (r.ms > slowest.ms) slowest = { ms: r.ms, at: `${name}, ${r.end}` };
      if (r.mb > largest.mb) largest = { mb: r.mb, at: `${name}, ${r.end}` };
    }
    for (const f of classify(result, cell.limit)) findings.push({ name, ...f });
  }
}));

console.log(`Cells: ${cells.length} (${new Set(cells.map((c) => c.door)).size} doors x ${LIMITS.length} limits x 2 table modes), ${cases} conversions`);
console.log(`  slowest             ${slowest.ms} ms   ${slowest.at}`);
console.log(`  largest             ${largest.mb} MB   ${largest.at}`);
console.log(`  FINDINGS            ${findings.length}`);
for (const f of findings) console.log(`\n${f.kind}  ${f.name}\n  ${f.detail}`);
console.log(findings.length ? '\ndirty.' : '\nclean.');
process.exit(findings.length ? 1 : 0);
