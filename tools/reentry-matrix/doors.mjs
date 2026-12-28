// Axis A of the re-entry matrix: every door that runs the host's JavaScript
// part-way through, by the place it does so.
//
// A door is given `fire`, and arranges for it to be called from inside the
// operation: by a getter, a Proxy trap, a converter, a `then`. What `fire` does
// is Axis B. The door returns what the operation answered, or its promise.
//
// The generator is the binding's own list of JavaScript it can run, which is
// what `reentry-guarding` in tools/invariants computes: a marker read, an option
// read, a definition object, a value on its way in, a value on its way out, an
// awaited promise, and the write of `status` onto the caller's coroutine.
//
// Values carry a tail of functions and tables after the ambush. If the state has
// gone, or belongs to another thread, it is the tail that touches it.

const TAIL = 300;
const tail = () => Array.from({ length: TAIL }, (_, i) => (i % 2 ? () => i : { i }));
const LUA_TAIL = `(function(first) local r = { first } for i = 2, ${TAIL} do r[i] = i % 2 == 0 and { i = i } or function() return i end end return r end)`;

// An object with a property that runs the ambush, and then answers or throws.
const trapped = (fire, key = 'ambush') => ({ get [key]() { fire(); return 1; } });
const throwing = (fire, key = 'ambush') => ({ get [key]() { fire(); throw new Error('the getter threw'); } });
const payload = (fire) => [trapped(fire), ...tail()];
// A handle's own marker, answered by a trap that runs the ambush first.
const wrapped = (fire, handle) => {
  let done = false;
  return new Proxy(handle, {
    get: (target, key) => {
      if (typeof key === 'string' && key.startsWith('_') && !done) { done = true; fire(); }
      return target[key];
    },
  });
};
const options = (fire) => ({ get chunkName() { fire(); return 'ambushed'; } });

const PLAIN_COROUTINE = 'return function(...) local v = coroutine.yield(1) return v end';

const doors = {
  // --- a value on its way in ---------------------------------------------------
  'set_global: getter': (lua, fire) => { lua.set_global('v', payload(fire)); return lua.execute_script('return #v'); },
  'set_global: getter that throws': (lua, fire) => lua.set_global('v', throwing(fire)),
  'set_global: converter': (lua, fire) => {
    lua.register_type_converter((v) => { if (v?.mark) fire(); return false; }, (v) => v);
    lua.set_global('v', [{ mark: true }, ...tail()]);
    return lua.execute_script('return #v');
  },
  'function call: argument getter': (lua, fire) => lua.execute_script('return function(v) return #v end')(payload(fire)),
  'call: argument getter': (lua, fire) => { lua.execute_script('function f(v) return #v end'); return lua.call('f', payload(fire)); },
  'pcall: argument getter': (lua, fire) => lua.pcall(lua.execute_script('return function(v) return #v end'), payload(fire)),
  'call_async: argument getter': (lua, fire) => lua.call_async(lua.execute_script('return function(v) return #v end'), payload(fire)),
  'resume: argument getter': (lua, fire) => lua.resume(lua.create_coroutine('return function(v) return #v end'), payload(fire)),
  'resume_async: argument getter': (lua, fire) => lua.resume_async(lua.create_coroutine('return function(v) return #v end'), payload(fire)),
  'callback result: getter': (lua, fire) => { lua.set_global('f', () => payload(fire)); return lua.execute_script('return #f()'); },
  'callback result in execute_async: getter': (lua, fire) => { lua.set_global('f', () => payload(fire)); return lua.execute_async('return #f()'); },
  'handle set: getter': (lua, fire) => { const t = lua.create_table(); t.set('v', payload(fire)); return t.length(); },
  'proxy write: getter': (lua, fire) => { const t = lua.execute_script('return setmetatable({}, {})'); t.v = payload(fire); return 'v' in t; },
  'proxy define: descriptor getter': (lua, fire) => {
    const t = lua.execute_script('return setmetatable({}, {})');
    return Reflect.defineProperty(t, 'v', { value: payload(fire), writable: true, enumerable: true, configurable: true });
  },
  'create_table: getter': (lua, fire) => lua.create_table(payload(fire)).length(),
  'create_environment: getter': (lua, fire) => {
    const env = lua.create_environment({ globals: { v: payload(fire) }, get whitelist() { fire(); return ['print']; } });
    return typeof env.release;
  },

  // --- a definition object -------------------------------------------------------
  'set_userdata: options getter': (lua, fire) => {
    lua.set_userdata('u', { a: 1 }, { get readable() { fire(); return true; } });
    return lua.execute_script('return u.a');
  },
  'set_metatable: definition getter': (lua, fire) => {
    lua.execute_script('t = {}');
    lua.set_metatable('t', { get __index() { fire(); return () => 5; } });
    return lua.execute_script('return t.x');
  },
  'register_module: getter': (lua, fire) => {
    lua.register_module('mod', { get v() { fire(); return 5; }, f: () => 1 });
    return lua.execute_script('return require("mod").v');
  },
  'register_class: definition getter': (lua, fire) => {
    lua.register_class('C', { get construct() { fire(); return () => ({ a: 1 }); }, methods: { m: () => 5 } });
    return lua.execute_script('return C.new():m()');
  },
  'set_hook: options getter': (lua, fire) => { lua.set_hook(() => {}, { get count() { fire(); return 1000; } }); return lua.execute_script('return 5'); },

  // --- an option read ---------------------------------------------------------------
  'execute_script: chunkName': (lua, fire) => lua.execute_script('return 5', options(fire)),
  'execute_script_async: chunkName': (lua, fire) => lua.execute_script_async('return 5', options(fire)),
  'execute_async: chunkName': (lua, fire) => lua.execute_async('return 5', options(fire)),
  'create_coroutine: chunkName': (lua, fire) => lua.resume(lua.create_coroutine('return function() return 5 end', options(fire))),
  'compile: chunkName': (lua, fire) => lua.load_bytecode(lua.compile('return 5', options(fire))),
  'execute_script_in: chunkName': (lua, fire) => lua.execute_script_in(lua.create_table(), 'return 5', options(fire)),

  // --- a marker read -----------------------------------------------------------------
  'execute_script_in: marker': (lua, fire) => lua.execute_script_in(wrapped(fire, lua.create_table()), 'return 5'),
  'create_coroutine: marker': (lua, fire) => lua.resume(lua.create_coroutine(wrapped(fire, lua.execute_script('return function() return 5 end')))),
  'call_async: marker': (lua, fire) => lua.call_async(wrapped(fire, lua.execute_script('return function() return 5 end'))),
  'resume: marker': (lua, fire) => lua.resume(wrapped(fire, lua.create_coroutine(PLAIN_COROUTINE))),
  'resume_async: marker': (lua, fire) => lua.resume_async(wrapped(fire, lua.create_coroutine(PLAIN_COROUTINE))),
  'close: marker': (lua, fire) => lua.close(wrapped(fire, lua.create_coroutine(PLAIN_COROUTINE))),
  'release: marker': (lua, fire) => lua.release(wrapped(fire, lua.create_coroutine(PLAIN_COROUTINE))),
  'set_metatable: marker': (lua, fire) => lua.set_metatable(wrapped(fire, lua.create_table()), { __index: () => 5 }),
  'set_global: marker': (lua, fire) => { lua.set_global('v', wrapped(fire, lua.create_table({ a: 5 }))); return lua.execute_script('return v.a'); },
  'set_metatable: marker of the metatable': (lua, fire) => {
    const target = lua.create_table();
    lua.set_metatable(target, wrapped(fire, lua.create_table({ __index: () => 5 })));
    return target.get('missing');
  },
  'create_table: marker': (lua, fire) => lua.create_table(wrapped(fire, lua.create_table({ a: 5 }))).get('a'),
  'register_module: marker': (lua, fire) => {
    lua.register_module('mod', wrapped(fire, lua.create_table({ a: 5 })));
    return lua.execute_script('return require("mod").a');
  },
  'iterator next: marker': (lua, fire) => {
    const co = lua.create_coroutine('return function() coroutine.yield(5) end');
    const it = co[Symbol.iterator]();
    const real = co._coroutine;
    Object.defineProperty(co, '_coroutine', { configurable: true, get: () => { fire(); return real; } });
    return it.next();
  },
  'async iterator next: marker': (lua, fire) => {
    const co = lua.create_coroutine('return function() coroutine.yield(5) end');
    const it = co[Symbol.asyncIterator]();
    const real = co._coroutine;
    Object.defineProperty(co, '_coroutine', { configurable: true, get: () => { fire(); return real; } });
    return it.next();
  },

  // --- a value on its way out -----------------------------------------------------------
  ...Object.fromEntries(Object.entries({
    execute_script: (lua, code) => lua.execute_script(code),
    execute_script_async: (lua, code) => lua.execute_script_async(code),
    execute_async: (lua, code) => lua.execute_async(code),
    call_async: (lua, code) => lua.call_async(lua.execute_script(`return function() ${code} end`)),
    resume: (lua, code) => lua.resume(lua.create_coroutine(`return function() ${code} end`)),
    resume_async: (lua, code) => lua.resume_async(lua.create_coroutine(`return function() ${code} end`)),
    get_global: (lua, code) => { lua.execute_script(`v = (function() ${code} end)()`); return lua.get_global('v'); },
    'callback argument': (lua, code) => { let n; lua.set_global('f', (v) => { n = v.length; }); lua.execute_script(`f((function() ${code} end)())`); return n; },
    'handle get': (lua, code) => { lua.execute_script(`t = { v = (function() ${code} end)() }`); return lua.get_global_ref('t').get('v'); },
    'handle pairs': (lua, code) => { lua.execute_script(`t = (function() ${code} end)()`); return lua.get_global_ref('t').pairs().length; },
  }).map(([name, run]) => [`${name}: result converter`, (lua, fire) => {
    lua.register_from_lua_converter((v) => { if (v?.mark) fire(); return false; }, (v) => v);
    return run(lua, `return ${LUA_TAIL}({ mark = true })`);
  }])),
  'several results: converter': (lua, fire) => {
    lua.register_from_lua_converter((v) => { if (v?.mark) fire(); return false; }, (v) => v);
    return lua.execute_async('return { mark = true }, function() end, {}, function() end');
  },

  // Settling a promise with an object reads the object's `then`. By now the run is
  // over, so it is the caller's own frames that are being pulled out from under.
  ...Object.fromEntries(Object.entries({
    execute_async: (lua, code) => lua.execute_async(code),
    execute_script_async: (lua, code) => lua.execute_script_async(code),
    'call_async with callbacks': (lua, code) => lua.call_async(lua.execute_script(`return function() ${code} end`), ...tail()),
    'execute_async after an await': (lua, code) => { lua.set_global('wait', async () => 1); return lua.execute_async(`wait() ${code}`); },
  }).map(([name, run]) => [`${name}: the result's then`, (lua, fire) => {
    lua.register_from_lua_converter((v) => v?.mark === true, () => ({ get then() { fire(); return undefined; } }));
    return run(lua, 'return { mark = true }');
  }])),

  // --- an awaited promise ------------------------------------------------------------------
  ...Object.fromEntries(['execute_async', 'call_async', 'resume_async', 'async iterator'].flatMap((door) => {
    const start = (lua, promise) => {
      lua.set_global('wait', () => promise());
      const code = 'local v = wait() return type(v)';
      if (door === 'execute_async') return lua.execute_async(code);
      const fn = `return function() ${code} end`;
      if (door === 'call_async') return lua.call_async(lua.execute_script(fn));
      if (door === 'resume_async') return lua.resume_async(lua.create_coroutine(fn));
      return lua.create_coroutine(fn)[Symbol.asyncIterator]().next();
    };
    const settled = (promise, fire) => Object.defineProperty(promise, 'then', { get() { fire(); return Promise.prototype.then; } });
    // The one place user JS runs with no claim held, since a `then` may settle on
    // the spot and that has to be able to drive the run on.
    const called = (promise, fire) => Object.defineProperty(promise, 'then', { value: (...a) => { fire(); return Promise.prototype.then.apply(promise, a); } });
    const immediate = (promise, fire) => Object.defineProperty(promise, 'then', { value: (resolve) => { fire(); resolve(5); } });
    return [
      [`${door} await: value getter`, (lua, fire) => start(lua, async () => payload(fire))],
      [`${door} await: value getter that throws`, (lua, fire) => start(lua, async () => throwing(fire))],
      [`${door} await: rejection's message getter`, (lua, fire) => start(lua, async () => { throw trapped(fire, 'message'); })],
      [`${door} await: rejection's message getter that throws`, (lua, fire) => start(lua, async () => { throw throwing(fire, 'message'); })],
      [`${door} await: reading the promise's then`, (lua, fire) => start(lua, () => settled(Promise.resolve(5), fire))],
      [`${door} await: calling the promise's then`, (lua, fire) => start(lua, () => called(Promise.resolve(5), fire))],
      [`${door} await: a then that settles at once`, (lua, fire) => start(lua, () => immediate(Promise.resolve(5), fire))],
    ];
  })),

  // --- a write onto the caller's object ----------------------------------------------------
  ...Object.fromEntries(['resume', 'resume_async'].map((door) => [`${door}: status setter`, (lua, fire) => {
    const co = lua.create_coroutine('return function() coroutine.yield({ 1 }, function() end) end');
    let status = co.status;
    Object.defineProperty(co, 'status', { get: () => status, set: (v) => { status = v; fire(); } });
    return lua[door](co);
  }])),
};

export const DOORS = Object.entries(doors).map(([id, run]) => ({ id, run }));
