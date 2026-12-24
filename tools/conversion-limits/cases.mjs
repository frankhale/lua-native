// What the conversion-limits sweep converts, where, and under which limit.

// --- Axis A: values that are small in Lua and enormous as a copy ------------------
//
// Lua shares; a copy does not. A table reached by two paths is copied twice, and
// a string held in a thousand slots is a thousand strings. So the cost of the
// copy is not a function of what the script built, and none of the limits that
// watch the script can see it.
//
// `budget` names the limits that are meant to stop it. A long string held many
// times is few values and is copied quickly, so only `maxMemory` has anything to
// say about it. Those two are sized to be harmless if nothing does: a copy that
// is not refused is half a gigabyte, where the other shapes never end.
export const SHAPES = [
  { id: 'a table of itself twice, forty deep', budget: ['maxInstructions', 'maxMemory', 'timeout'],
    code: 'local t = { 1 } for i = 1, 40 do t = { t, t } end' },
  { id: 'the same under string keys', budget: ['maxInstructions', 'maxMemory', 'timeout'],
    code: 'local t = { a = 1 } for i = 1, 40 do t = { a = t, b = t } end' },
  { id: 'a wide table in every slot of another, four deep', budget: ['maxInstructions', 'maxMemory', 'timeout'],
    code: 'local t = 1 for i = 1, 4 do local w = {} for j = 1, 300 do w[j] = t end t = w end' },
  { id: 'one long string in many slots', budget: ['maxMemory'],
    code: "local s = string.rep('x', 200000) local t = {} for i = 1, 1500 do t[i] = s end" },
  { id: 'one long string as the key of many tables', budget: ['maxMemory'],
    code: "local s = string.rep('k', 200000) local t = {} for i = 1, 1500 do t[i] = { [s] = 1 } end" },
];

// The same size honestly come by: nothing shared, so the copy is what Lua holds.
// A limit that refused one of these would be wrong.
export const HONEST = [
  { id: 'an array of numbers', code: 'local t = {} for i = 1, 6000 do t[i] = i end' },
  { id: 'tables of tables', code: 'local t = {} for i = 1, 700 do t[i] = { i, { i } } end' },
  { id: 'string keys', code: "local t = {} for i = 1, 1500 do t['key' .. i] = i end" },
  { id: 'different long strings', code: "local t = {} for i = 1, 200 do t[i] = string.rep('y', 2000) .. i end" },
];

// --- Axis B: the limits -------------------------------------------------------------
//
// Each is large enough for every honest value above and says how it reads when
// it is the one that stopped the copy.
export const LIMITS = [
  { id: 'maxInstructions', options: { maxInstructions: 200_000 }, message: /instruction limit exceeded/ },
  { id: 'maxMemory', options: { maxMemory: 3_000_000 }, message: /not enough memory/ },
  { id: 'timeout', options: { timeout: 300 }, message: /execution timeout/ },
];

// --- Axis C: the doors a value leaves by -----------------------------------------------
//
// `run(lua, build)` builds the value `t` and carries it out. `async` ones return
// a promise. The generator is every caller of a conversion in the core, which
// `conversion-metering` in tools/invariants lists.
//
// `repeats` marks a door that carries the value out many times over, which makes
// an honest value into a shared one: only the shared shapes are run through it.
const inFunction = (lua, body) => lua.execute_script(`return function() ${body} end`);
const inCoroutine = (lua, body) => lua.create_coroutine(`return function() ${body} end`);

export const DOORS = [
  { id: 'execute_script: a result', run: (lua, b) => lua.execute_script(`${b} return t`) },
  { id: 'execute_script: many results', repeats: true, run: (lua, b) => lua.execute_script(`${b} local l = {} for i = 1, 200 do l[i] = t end return table.unpack(l)`) },
  { id: 'call: a result', run: (lua, b) => inFunction(lua, `${b} return t`)() },
  { id: 'pcall', run: (lua, b) => { const r = lua.pcall(inFunction(lua, `${b} return t`)); if (!r.ok) throw r.error; return r; } },
  { id: 'execute_script_async: a result', run: (lua, b) => lua.execute_script_async(`${b} return t`) },
  { id: 'execute_async: a result', run: (lua, b) => lua.execute_async(`${b} return t`) },
  { id: 'call_async: a result', run: (lua, b) => lua.call_async(inFunction(lua, `${b} return t`)) },
  { id: 'resume: a yield', run: (lua, b) => checked(lua.resume(inCoroutine(lua, `${b} coroutine.yield(t)`))) },
  { id: 'resume: a return', run: (lua, b) => checked(lua.resume(inCoroutine(lua, `${b} return t`))) },
  { id: 'resume_async: a yield', run: async (lua, b) => checked(await lua.resume_async(inCoroutine(lua, `${b} coroutine.yield(t)`))) },
  { id: 'callback: an argument', run: (lua, b) => { lua.set_global('f', () => 1); return lua.execute_script(`${b} return f(t)`); } },
  { id: 'callback: many arguments', repeats: true, run: (lua, b) => { lua.set_global('f', () => 1); return lua.execute_script(`${b} local l = {} for i = 1, 200 do l[i] = t end return f(table.unpack(l))`); } },
  // Caught and tried again: the first refusal is an error like any other, and
  // the second has to be the end of it. An out-of-memory error is not a stop,
  // so there the loop is short, and what is bounded is each turn of it.
  { id: 'callback: an argument, in a pcall loop', repeats: true, run: (lua, b, limit) => {
    lua.set_global('f', () => 1);
    return lua.execute_script(`${b} local ok, e for i = 1, ${limit === 'maxMemory' ? 3 : 1e6} do ok, e = pcall(f, t) end error(e, 0)`);
  } },
  { id: 'a userdata property write', run: (lua, b) => { lua.set_userdata('u', { v: 1 }, { readable: true, writable: true }); return lua.execute_script(`${b} u.v = t`); } },
  { id: 'a class method argument', run: (lua, b) => { lua.register_class('C', { construct: () => ({}), methods: { m: () => 1 } }); return lua.execute_script(`${b} return C.new():m(t)`); } },
  { id: 'get_global', run: (lua, b) => { lua.execute_script(`${b} v = t`); return lua.get_global('v'); } },
  { id: 'get_global: a path', run: (lua, b) => { lua.execute_script(`${b} o = { v = t }`); return lua.get_global('o.v'); } },
  { id: 'handle get', run: (lua, b) => { lua.execute_script(`${b} o = { v = t }`); return lua.get_global_ref('o').get('v'); } },
  { id: 'handle pairs', run: (lua, b) => { lua.execute_script(`${b} o = { v = t }`); return lua.get_global_ref('o').pairs(); } },
  { id: 'handle ipairs', run: (lua, b) => { lua.execute_script(`${b} o = { t }`); return lua.get_global_ref('o').ipairs(); } },
  { id: 'handle pairs: many values', repeats: true, run: (lua, b) => { lua.execute_script(`${b} o = {} for i = 1, 200 do o[i] = t end`); return lua.get_global_ref('o').pairs(); } },
  { id: 'handle iterator', run: (lua, b) => { lua.execute_script(`${b} o = { v = t }`); return [...lua.get_global_ref('o')]; } },
  { id: 'proxy read', run: (lua, b) => lua.execute_script(`${b} return setmetatable({ v = t }, {})`).v },
  { id: 'get_locals', run: (lua, b) => fromHost(lua, `${b} probe()`, () => lua.get_locals(1)) },
  { id: 'get_upvalues', run: (lua, b) => fromHost(lua, `${b} local function g() local _ = t probe() end g()`, () => lua.get_upvalues(1)) },
];

// A resume reports a failure in its result.
function checked(result) {
  if (result.error) throw new Error(result.error);
  return result;
}

// Reads from inside a callback, where the debug API is, and hands the failure out
// as the host saw it.
function fromHost(lua, code, read) {
  let outcome;
  lua.set_global('probe', () => { try { outcome = { value: read() }; } catch (error) { outcome = { error }; } });
  lua.execute_script(code);
  if (outcome.error) throw outcome.error;
  return outcome.value;
}
