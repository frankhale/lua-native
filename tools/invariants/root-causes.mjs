// The three root causes behind the December 2026 audit, each as a question about
// every function that could have it.
//
// Eleven passes over this code had each found something, and the finds were not
// eleven kinds of mistake. They were three, made in new places:
//
//   1. the host's JavaScript runs part-way through an operation that has claimed
//      nothing, and retires or takes over the state underneath it;
//   2. a Lua call that can raise is made where nothing catches, or pushes onto a
//      stack nobody reserved, and Lua aborts the process;
//   3. a value is copied out of Lua by something no limit is counting.
//
// A read of the source finds the ones it looks at. These look at all of them, and
// a new function that has the problem shows up as a new row on the day it is
// written. Each has a harness that runs the same question
// (`reentry-matrix`, `oom-sweep`, `conversion-limits`): the invariant says every
// path is guarded, the harness says the guard works.
//
// **Reading a row.** A name not ruled on reads EXPOSED, and is a defect until
// someone has read it. A ruling is a reason, not a verdict that the row is
// allowed to be there: where the code could be changed to make the question go
// away, it was.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bareName, functionsOf, matchesOf, unguardedPaths } from './guarded-paths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const BINDING = join(ROOT, 'src/lua-native.cpp');
const CORE = join(ROOT, 'src/core/lua-runtime.cpp');

// Rows for a set of unguarded paths: one per hazard site, with the entry points
// that reach it. A ruling is on the site. The entry points are part of the row,
// so a site that was ruled on for the ones it had drifts when it gains one.
function siteRows({ roots, stale }, rulings) {
  const via = new Map();
  for (const [root, sites] of roots) {
    for (const site of sites) via.set(site, [...(via.get(site) ?? []), bareName(root)]);
  }
  const out = {};
  for (const [site, entries] of [...via].sort(([a], [b]) => (a < b ? -1 : 1))) {
    out[site] = `${rulings[site] ? 'RULED' : 'EXPOSED'} via ${[...new Set(entries)].sort().join(', ')}`;
  }
  for (const site of Object.keys(rulings)) if (!via.has(site)) out[`ruling: ${site}`] = 'STALE RULING';
  for (const edge of stale) out[`trusted: ${edge}`] = 'STALE RULING';
  return out;
}

// ---------------------------------------------------------------------------
// 1. Host JavaScript in the middle of an operation
// ---------------------------------------------------------------------------
//
// Everything through which N-API can enter user code. `Resolve` is one: settling a
// promise with an object reads the object's `then`.
const NATIVE_USER_JS = /\.Get\(|\.Has\(|GetPropertyNames\(|\.Call\(|\.New\(|\.Resolve\(|\.InstanceOf\(|\.To(?:String|Number|Object)\(\)/;
// A claim on the state: either one makes `reset()`, `dispose()` and a worker run
// refuse for as long as it is open.
const CLAIM = /\b(?:CallScope|StateHold)\s+\w+\s*[({]/;

// Functions in which no claim is missing, whatever they read.
const NATIVE_COVERED = {
  CreateJsCallbackWrapper: 'Lua is executing: it is the body of a host function call',
  CreateConstructorWrapper: 'Lua is executing: it is the body of a class constructor call',
  InstallRuntimeHandlers: 'Lua is executing: the handlers it defines are called from Lua',
  StageJsError: 'called only from inside a host function call, or under a claim',
  LuaContext: 'construction: no operation can be under way',
  '~LuaContext': 'destruction: nothing can call the context any more',
  SymbolIteratorKey: 'reads `Symbol.iterator`, which is neither writable nor configurable',
  SymbolAsyncIteratorKey: 'reads `Symbol.asyncIterator`, which is neither writable nor configurable',
  DefineHiddenProp: 'defines a property on an object this binding has just made',
};

const AFTER_THE_RUN = 'The run is over: `FinishAsync` has let go of the state, the deferred is '
  + 'a local copy, and every caller returns. A `then` getter on the result can do as it likes.';

export const NATIVE_REENTRY_RULINGS = {
  'LuaContext::AttachToAwaitedPromise -> Call':
    'Must not hold a claim: a `then` may settle on the spot, and that settlement drives the '
    + 'coroutine on from inside this call. What follows asks `AsyncRunSuperseded` first, and the '
    + 'context is rooted by every caller.',
  'LuaContext::SettleConverted -> Resolve': AFTER_THE_RUN,
  'CoroAsyncIteratorNext -> Resolve':
    'Settles with a `{ value, done }` made here, and returns.',
  'CoroAsyncIteratorNext -> Get':
    'The probe of the coroutine is under a claim. This is `then` on the promise of a run that has '
    + 'been started, and nothing after it touches the state.',
  'CoroAsyncIteratorNext -> Call':
    'Calls that `then`, with a mapper that roots the cursor itself, and returns.',
  'CoroAsyncNextMap -> Get': 'Reads the settled result, a JavaScript object. No Lua here at all.',
  'CoroAsyncNextMap -> ToString()': 'As its `Get`.',
  'CreateSharedTable -> New': 'A shared table is a JavaScript object; no context is involved.',
  'LuaContext::RequireStackHeadroom -> Call':
    'Calls `Array.isArray` as the module found it, about `undefined`: the language\'s own code, '
    + 'and none of the host\'s.',
  'InitModule -> Get': 'Module load: there is no context yet.',
  'PrototypeGetter -> Get': 'As `InitModule`, which is its only caller.',
  'PrototypeGetter -> Call': 'As its `Get`.',
  'PrototypeMethod -> Get': 'As `PrototypeGetter`.',
  'ThrownPrimitiveKey -> Get': 'As `InitModule`, which is its only caller.',
  'ThrownPrimitiveKey -> GetPropertyNames': 'As its `Get`.',
  'ThrownValue -> Call':
    'Asks a thrown object about one of its keys, so a Proxy\'s trap runs. The operation has '
    + 'failed by then: every caller raises, rejects with or stores the answer and goes on to '
    + 'nothing that needs the state, but for two. `RaiseInLua` stages it for a run that is '
    + 'under way, and a run is a claim. `reset()` keeps it, holding its own.',
  'ThrownValue -> Get': 'Reads the descriptor that the `Call` answered with, a plain object.',
  'JsThrowMessage -> ToString()':
    'Reached unclaimed from two places. A shared table\'s push, after the subscriber\'s own '
    + '`set_global` has returned. And `CaughtValue`, which asks only when what was thrown is not '
    + 'an object, or is an error of the binding\'s own, and the string form of neither runs any '
    + 'code of the host\'s.',
  'LuaContext::Pcall -> Call':
    'Calls the function it was given, as the host could have. It has read nothing of Lua\'s '
    + 'before and reads nothing after; a Lua function claims the state in its own trampoline.',
  'SharedTable::Get -> Get': 'Reads the host\'s own object. No Lua here at all.',
  'SharedTable::PushValue -> Get':
    'Goes through the context\'s public `set_global`, which does its own claiming. The list of '
    + 'subscribers is copied before the first push.',
  'SharedTable::PushValue -> Call': 'As its `Get`.',
  'TrySetField -> Call':
    'Unclaimed only from a shared table\'s `set`, which writes to the host\'s own object. No Lua '
    + 'here at all; the push that follows is `PushValue`\'s.',
  'TableRefGetTrap -> Get':
    'The proxy\'s own target, which no one else can reach, and a property it was made with.',
};

// The second half: an operation may hold its claim and still be overtaken. A claim
// refuses `reset()` and a worker. It does not refuse `cancel()`, which has to
// work while a run is under way, nor `execute_async`, which only needs the
// context idle. So whatever is about to *start* a run has to look again after the
// last JavaScript it ran, and whatever is about to *end* one has to ask whether
// it is still that one's to end.
const COMMITS = /\bis_busy_ = true\b|\bBeginAsyncRun\s*\(|\bDriveAsync\s*\(|\bFinishAsync\s*\(|\bActiveAsyncDeferred\s*\(/;
const RECHECKS = /\bIsBusy\s*\(\)|\bAsyncRunSuperseded\s*\(/;

// Rulings on `function: what it does after user JS`. There is nothing to rule on.
const COMMIT_RULINGS = {};

export function reentryGuarding({
  fns = functionsOf(BINDING), hazard = NATIVE_USER_JS, foreign = /\.$/,
  covered = NATIVE_COVERED, rulings = NATIVE_REENTRY_RULINGS, commitRulings = COMMIT_RULINGS,
} = {}) {
  const guarded = unguardedPaths({
    fns, hazard, opens: CLAIM, foreign, inherently: (f) => covered[bareName(f.name)] !== undefined,
  });
  const out = {
    'user JS sites': guarded.hazards,
    'user JS sites no claim covers': new Set([...guarded.roots.values()].flatMap((s) => [...s])).size,
    ...siteRows(guarded, rulings),
  };
  const names = new Set(fns.map((f) => bareName(f.name)));
  for (const name of Object.keys(covered)) if (!names.has(name)) out[`covered: ${name}`] = 'STALE RULING';

  // Everything that can end up running user JS, guarded or not.
  const { exposed } = unguardedPaths({ fns, hazard, foreign });
  const runsJs = new Set([...exposed.keys()].map((f) => bareName(f.name)));
  const used = new Set();
  let commits = 0;
  for (const f of fns) {
    const events = [];
    const commitAt = new Set();
    for (const m of matchesOf(f.body, COMMITS)) { events.push([m.index, 'commit', m[0]]); commitAt.add(m.index); }
    if (!commitAt.size) continue;
    for (const m of matchesOf(f.body, RECHECKS)) events.push([m.index, 'recheck']);
    for (const m of matchesOf(f.body, hazard)) events.push([m.index, 'js']);
    for (const m of matchesOf(f.body, /\b([A-Za-z_]\w*)\s*\(/)) {
      if (runsJs.has(m[1]) && !commitAt.has(m.index)
          && !(foreign && foreign.test(f.body.slice(Math.max(0, m.index - 24), m.index)))) events.push([m.index, 'js']);
    }
    for (const m of matchesOf(f.body, /[{}]/)) events.push([m.index, m[0]]);
    events.sort(([a], [b]) => a - b);
    let stale = false;    // user JS has run since anyone looked
    const outside = [];   // what that was at the start of each block still open
    for (const [at, kind, text] of events) {
      if (kind === '{') outside.push(stale);
      else if (kind === '}') {
        // Nothing that ran in a block that returns is on the path past it.
        const before = outside.pop();
        if (/\breturn\b[^;{}]*;\s*$/.test(f.body.slice(0, at))) stale = before;
      } else if (kind === 'js') stale = true;
      else if (kind === 'recheck') stale = false;
      else {
        commits++;
        if (!stale) continue;
        const row = `${f.name}: ${text.replace(/\s*\($/, '')} after user JS`;
        out[row] = commitRulings[row] ? 'RULED' : 'UNCHECKED';
        used.add(row);
      }
    }
  }
  out['runs started, driven or ended'] = commits;
  for (const row of Object.keys(commitRulings)) if (!used.has(row)) out[`ruling: ${row}`] = 'STALE RULING';
  return out;
}

// ---------------------------------------------------------------------------
// 2. A Lua call that can raise, with nothing to catch it
// ---------------------------------------------------------------------------
//
// Anything that allocates can fail under `maxMemory`, and an error outside a
// protected call does not become an exception: Lua calls its panic function and
// aborts. The list is the API calls the manual marks as raising. `lua_gc` and
// `luaL_unref` are on neither: the first runs finalizers with their errors
// caught, the second stores into slots that exist.
const RAISES = /\b(?:lua_push(?:string|lstring|literal|fstring|vfstring|cclosure)|lua_newtable|lua_createtable|lua_newuserdatauv|lua_newthread|lua_(?:get|set)(?:field|table|global|i)|lua_raw(?:set|seti|setp)|luaL_(?:ref|tolstring|newmetatable|setfuncs|requiref|checkstack|setmetatable|getmetafield|callmeta|getsubtable|traceback|error|check\w+|opt\w+|openlibs|openselectedlibs|len|gsub|argerror|add\w+|pushresult\w*|prepbuff\w*|buffinitsize)|lua_concat|lua_next|lua_callk?|lua_len|lua_compare|lua_arith|lua_error|lua_yieldk?|lua_toclose|lua_tolstring|lua_tostring)\s*\(/;
const PROTECTS = /\b(?:RunProtected|StageProtected)\s*\(/;

// A Lua C function, a continuation or a hook: only Lua calls one, and always with
// a protected call somewhere above it.
const isLuaFrame = (f) => /^(?:static\s+)?int\s+[\w:]+\s*\(\s*lua_State\s*\*\s*\w+(?:\s*,\s*int\s*\w*\s*,\s*(?:const\s+)?lua_KContext\s+\w+)?\s*\)/.test(f.signature.trim())
  || (/^(?:static\s+)?void\b/.test(f.signature.trim()) && /lua_Debug\s*\*/.test(f.signature))
  || bareName(f.name) === 'ReadLoadPiece';   // a lua_Reader, called by the parser

// Reading a string never allocates; converting a number to one in place does. So
// a read is harmless where the function has asked what it is reading.
const typeChecked = (f, m) => /\blua_to(?:l)?string\b/.test(m[0]) && /\bLUA_TSTRING\b/.test(f.body.slice(0, m.index));

export const RAISING_RULINGS = {
  'LuaRuntime::OpenState -> lua_tostring': 'Reads why the standard libraries could not be opened: Lua\'s own message, so a string.',
};
export const RAISING_TRUSTED = {
  'ConvertProtected -> ToLuaValue':
    'The unprotected branch is for nil, a boolean, a number or a string, none of which allocates '
    + 'to read; the rest goes through `ProtectedConvertRunner`.',
  'StageArguments -> PushLuaValue':
    'The unprotected branch is taken when `PushAllocates` says no to every argument; the rest '
    + 'goes through `ProtectedStageRunner`.',
};

const PUSHES = /\b(?:lua_push\w+|lua_rawget\w*|lua_get(?:field|table|global|i)|lua_newtable|lua_createtable|lua_next|luaL_tolstring|Push\w+|Stage\w+)\s*\(/;
const CONSUMES = /\b(?:lua_pop|lua_settop|lua_set(?:field|table|global|i)|lua_raw(?:set|seti|setp)|lua_(?:remove|insert|replace|call|callk|pcall|concat)|luaL_(?:ref|addvalue)|SetFieldSized)\s*\(/;
const RESERVES = /\blua(?:L)?_checkstack\s*\(/;

// The body of each loop in a function: `for (...) x;`, `while (...) { ... }`.
function* loopBodies(body) {
  const matching = (at, open, close) => {
    let depth = 0;
    for (let i = at; i < body.length; i++) {
      if (body[i] === open) depth++;
      else if (body[i] === close && --depth === 0) return i;
    }
    return body.length;
  };
  for (const m of matchesOf(body, /\b(?:for|while)\s*\(|\bdo\s*\{/)) {
    let at = m[0].endsWith('{') ? m.index + m[0].length - 1 : matching(m.index + m[0].length - 1, '(', ')') + 1;
    while (/\s/.test(body[at] ?? '')) at++;
    yield { at: m.index, text: body.slice(at, body[at] === '{' ? matching(at, '{', '}') : body.indexOf(';', at)) };
  }
}

export function raisingCalls({
  fns = functionsOf(CORE), rulings = RAISING_RULINGS, trusted = RAISING_TRUSTED,
} = {}) {
  const guarded = unguardedPaths({
    fns, hazard: RAISES, wraps: PROTECTS, inherently: isLuaFrame, foreign: /\.$/, trusted, harmless: typeChecked,
  });
  const out = {
    'raising calls': guarded.hazards,
    'Lua C frames': fns.filter(isLuaFrame).length,
    ...siteRows(guarded, rulings),
  };
  // The other way to abort is to run off the end of the stack. Twenty slots are
  // given; past that, a loop that leaves something behind each time round has to
  // have asked for them.
  let loops = 0;
  for (const f of fns) {
    for (const { at, text } of loopBodies(f.body)) {
      if (!PUSHES.test(text)) continue;
      loops++;
      if (CONSUMES.test(text)) continue;
      const callers = fns.filter((c) => c !== f && new RegExp(`\\b${bareName(f.name)}\\s*\\(`).test(c.body));
      const reservedBy = (c) => {
        const call = c.body.search(new RegExp(`\\b${bareName(f.name)}\\s*\\(`));
        return RESERVES.test(c.body.slice(0, call));
      };
      out[`a loop that leaves values: ${f.name}`] = RESERVES.test(f.body.slice(0, at)) ? 'RESERVED'
        : callers.length && callers.every(reservedBy) ? `RESERVED BY ${callers.map((c) => bareName(c.name)).sort().join(', ')}`
          : 'UNRESERVED';
    }
  }
  out['loops that push'] = loops;
  return out;
}

// ---------------------------------------------------------------------------
// 3. A copy no limit is counting
// ---------------------------------------------------------------------------

const COPIES = /\b(?:ToLuaValue|ConvertProtected)\s*\(/;
const METER = /\bConversionMeter\s+\w+\s*[({]/;
export const METER_COVERED = {
  ProtectedConvertRunner: 'the body of `ConvertProtected`\'s own pcall, so under whatever meter that is under',
};

export function conversionMetering({ fns = functionsOf(CORE), covered = METER_COVERED } = {}) {
  const guarded = unguardedPaths({
    fns, hazard: COPIES, opens: METER, foreign: /\.$/, inherently: (f) => covered[bareName(f.name)] !== undefined,
  });
  const names = new Set(fns.map((f) => bareName(f.name)));
  const out = { 'copies out of Lua': guarded.hazards, 'meters opened': 0, ...siteRows(guarded, {}) };
  for (const f of fns) out['meters opened'] += [...matchesOf(f.body, METER)].length;
  for (const name of Object.keys(covered)) if (!names.has(name)) out[`covered: ${name}`] = 'STALE RULING';
  return out;
}

export const ROOT_CAUSE_INVARIANTS = [
  {
    id: 'reentry-guarding',
    title: 'Every place the host\'s JavaScript can run inside an operation holds a claim on the state',
    compute: () => reentryGuarding(),
    note: 'EXPOSED means user JS runs there with nothing to stop it retiring the state: open a CallScope or a StateHold around it. UNCHECKED means a run is started or ended after user JS without asking again whether that is still right. Extend tools/reentry-matrix with the door.',
  },
  {
    id: 'raising-calls',
    title: 'Every Lua call that can raise is made where something catches it, and every loop that pushes has room',
    compute: () => raisingCalls(),
    note: 'EXPOSED means a Lua error there aborts the process: put it in RunProtected or StageProtected. UNRESERVED means a loop can run off the end of the Lua stack: lua_checkstack before it. Extend tools/oom-sweep with the door.',
  },
  {
    id: 'conversion-metering',
    title: 'Every copy out of Lua is counted against the limits',
    compute: () => conversionMetering(),
    note: 'EXPOSED means a script can hand the host a value of any size there, whatever limits are set: open a ConversionMeter. Extend tools/conversion-limits with the door.',
  },
];
