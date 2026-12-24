// Does every path to a hazard pass through its guard?
//
// Three of the invariants that came out of the December 2026 audit are that one
// question, asked of different hazards (`root-causes.mjs`):
//
//   a read that can run the host's JavaScript  <- a claim on the Lua state
//   a Lua call that can raise                  <- a protected call
//   a copy out of Lua                          <- a conversion meter
//
// `core-call-guarding` asks it of C++ exceptions and `try`, and found out why it
// has to be asked of a *path*: a call can be unguarded where it is written and
// guarded one frame up, and the reverse. Reading one function at a time gets
// both wrong.
//
// **The rule.** A function is *exposed* if it contains a hazard, or a call to an
// exposed function, that no guard covers. A guard covers from where it is opened
// to the end of the block it is opened in, which is what an RAII object does and
// is not what "appears earlier in the function" means: a claim scoped to the
// probe above does not reach the read below it.
//
// What is reported is the exposed functions at the *top* of a path: the ones the
// outside calls, which are those whose address is handed out and those nothing
// here calls. Everything between is that row's explanation, not a row.

import { readSource, topLevelFunctions, stripCommentsAndStrings } from '../cpp-scan.mjs';

export const bareName = (n) => (n.includes('::') ? n.slice(n.lastIndexOf('::') + 2) : n);

// The offset just past the `}` that closes the block `at` sits in.
function blockEnd(text, at) {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth < 0) return i;
  }
  return text.length;
}

// The offset just past the `)` that closes the `(` at or after `at`.
function parenEnd(text, at) {
  let depth = 0;
  for (let i = text.indexOf('(', at); i >= 0 && i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i + 1;
  }
  return text.length;
}

const globalRe = (re) => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);

export function* matchesOf(text, re) {
  const g = globalRe(re);
  let m;
  while ((m = g.exec(text)) !== null) {
    yield m;
    if (m[0].length === 0) g.lastIndex++;
  }
}

// `opens`  a guard that lasts to the end of its block (an RAII object).
// `wraps`  a guard that covers its own argument list (a call taking a lambda).
export function coveredRanges(body, { opens = null, wraps = null }) {
  const ranges = [];
  if (opens) for (const m of matchesOf(body, opens)) ranges.push([m.index, blockEnd(body, m.index)]);
  if (wraps) for (const m of matchesOf(body, wraps)) ranges.push([m.index, parenEnd(body, m.index)]);
  return ranges;
}
const covers = (ranges, at) => ranges.some(([from, to]) => from <= at && at < to);

export const functionsOf = (path) => functionsIn(readSource(path));

// Separate so that a control can hand over source of its own.
export function functionsIn(src) {
  const lines = stripCommentsAndStrings(src).split('\n');
  return topLevelFunctions(src).map((f) => ({
    ...f,
    signature: lines.slice(f.startLine - 1, f.bodyStartLine).join(' '),
    // `body` starts at the signature, where the function's own name looks like a
    // call to it. Blanked, so that offsets stay what they were.
    body: f.body.replace(bareName(f.name), (name) => ' '.repeat(name.length)),
  }));
}

// `hazard`     what must be guarded.
// `opens`/`wraps`  the guard, as above.
// `inherently` functions guarded whatever is in them (a Lua C frame, say).
// `foreign`    as in `liveness-guarding`: a call whose preceding text it accepts
//              is some other object's method of the same name, and draws no edge.
// `trusted`    calls ruled safe by reading them, `caller -> callee` to a reason.
//              One that draws no edge any more is returned in `stale`.
// `harmless`   `(function, match) => bool`: a hazard the text around it disarms.
//
// Returns `{ roots, hazards, exposed, stale }`: `roots` maps each exposed top to
// the hazard sites reachable from it unguarded, as `where -> what`.
export function unguardedPaths({
  fns, hazard, opens = null, wraps = null,
  inherently = () => false, foreign = null, trusted = {}, harmless = () => false,
}) {
  const ranges = new Map(fns.map((f) => [f, coveredRanges(f.body, { opens, wraps })]));

  const calls = new Map(fns.map((f) => [f, []]));   // caller -> [{callee, at}]
  const called = new Set();
  const handedOut = new Set();
  const usedTrust = new Set();
  // Overloads share a bare name, and a call cannot be told apart by one: it is
  // drawn to every function that has it.
  const byName = new Map();
  for (const f of fns) {
    const n = bareName(f.name);
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(f);
  }
  for (const f of fns) {
    for (const m of matchesOf(f.body, /\b([A-Za-z_]\w*)\b/)) {
      const targets = byName.get(m[1]);
      if (!targets) continue;
      if (foreign && foreign.test(f.body.slice(Math.max(0, m.index - 24), m.index))) continue;
      // A name without a `(` is a function handed to someone else to call: N-API,
      // Embind, Lua. That is what an entry point is.
      const isCall = /^\s*\(/.test(f.body.slice(m.index + m[1].length));
      for (const t of targets) {
        if (t === f) continue;
        const edge = `${bareName(f.name)} -> ${bareName(t.name)}`;
        if (isCall) called.add(t);
        if (isCall && trusted[edge]) usedTrust.add(edge);
        else if (isCall) calls.get(f).push({ callee: t, at: m.index });
        else handedOut.add(t);
      }
    }
  }

  let hazards = 0;
  const own = new Map(fns.map((f) => [f, []]));
  for (const f of fns) {
    for (const m of matchesOf(f.body, hazard)) {
      hazards++;
      if (!inherently(f) && !covers(ranges.get(f), m.index) && !harmless(f, m)) {
        own.get(f).push(m[0].replace(/[\s(]+$/, '').replace(/^[.\s]+/, ''));
      }
    }
  }

  const exposed = new Map();   // fn -> Set of 'where -> what'
  for (const f of fns) if (own.get(f).length) exposed.set(f, new Set(own.get(f).map((w) => `${f.name} -> ${w}`)));
  for (let changed = true; changed;) {
    changed = false;
    for (const f of fns) {
      if (inherently(f)) continue;
      for (const { callee, at } of calls.get(f)) {
        const below = exposed.get(callee);
        if (!below || covers(ranges.get(f), at)) continue;
        if (!exposed.has(f)) exposed.set(f, new Set());
        const mine = exposed.get(f);
        for (const site of below) if (!mine.has(site)) { mine.add(site); changed = true; }
      }
    }
  }

  const roots = new Map();
  for (const [f, sites] of exposed) {
    if (handedOut.has(f) || !called.has(f)) roots.set(f.name, new Set([...(roots.get(f.name) ?? []), ...sites]));
  }
  const stale = Object.keys(trusted).filter((edge) => !usedTrust.has(edge));
  return { roots, hazards, exposed, stale };
}
