// The doors of the out-of-memory sweep: every way an operation can meet a state
// that has almost nothing left.
//
// Two shapes, and a door is one or the other:
//
//   script   Lua fills the state from inside the operation, then finishes it: a
//            return, a yield, an error, a call to the host. What allocates next
//            is the core, carrying that value out.
//   host     The state is already full when the host calls in. What allocates is
//            the core, carrying the host's value or name in.
//
// `run(lua, k)` performs the operation with about `k` bytes to spare and returns
// what it answered; throwing is an answer too. `lua` has the globals of
// `prelude`. `fill` reads back what it left and records it if it is what was
// asked for, which is how the sweep knows the door met a full state: a door that allocates
// nothing answers the same at every k, and so does one that was never full.

export const MAX_MEMORY = 300_000;   // the state, the prelude, and something to fill

// Leaves k bytes, or a call frame more. Everything big goes first, by trying until it is
// refused. The end of it is counted out and not tried: a refused allocation
// leaves garbage, and collecting that is slack the operation would then have had.
//
// Text and not a function, so that a door can do it in its own frame. The frame
// of a call that has returned is kept for the next one and given back when an
// error unwinds, which is enough to hide the allocation being looked for: the
// first version of this sweep passed the bug it was written about.
const FILL = `
    pad = rep('k', k + 3000)
    gc()
    for i = 1, #sizes do size = sizes[i] pcall(big) end
    for i = 1, 6 do pcall(tab) end
    for i = 1, 6 do pcall(small) gc() end
    pad = nil
    -- Twice: the buffer of a long string has a finalizer, and an object with one
    -- is freed by the collection after the one that finds it.
    gc() gc()
    gc('stop')  -- a step finishing now would free frames that have been counted
    while true do
      local spare = floor(room - gc('count') * 1024 - k) - header
      if spare < 41 then break end
      n = n + 1
      -- Short enough for the library to build without a buffer of its own.
      slots[n] = rep('f', spare < 450 and spare or spare < 500 and 250 or 450)
    end
    -- Exact at nearly every k. At a few the last string came with a call frame,
    -- which is 64 bytes, and a door measured there was measured at k + 64.
    local over = room - gc('count') * 1024 - k
    if over > -8 and over < 136 then proof[1] = k end
    gc('restart')
`;

export const prelude = `
  local limit = ${MAX_MEMORY}
  local rep, char, pcall, gc, floor = string.rep, string.char, pcall, collectgarbage, math.floor
  local slots = {} for i = 1, 6000 do slots[i] = false end
  local n, size = 0, 0
  local function big() while true do n = n + 1 slots[n] = rep(char(n % 250 + 1), size) .. n end end
  local function tab() while true do n = n + 1 slots[n] = {} end end
  local function small()
    while true do n = n + 1 slots[n] = char(1 + n % 250, 1 + (n // 250) % 250, 1, 2, 3) end
  end
  local sizes = { 4000, 1000, 300, 100, 60 }
  local pad
  proof = { -1 }  -- the last k that fill proved; the slot is made here, where there is room
  local proof = proof
  -- What the allocator counts and Lua does not: measured once, from outside.
  local room = limit
  local header = 0  -- and what a string costs beyond its characters
  function calibrate(used)
    room = limit - (used - gc('count') * 1024)
    gc() gc('stop')
    local before = gc('count')
    slots[1] = rep('f', 100)
    header = (gc('count') - before) * 1024 - 100
    slots[1] = false
    gc('restart')
  end
  function fill(k)
${FILL}  end
  function drain() for i = 1, #slots do slots[i] = false end n = 0 gc() end
  held = { 1, 2, 3, label = 'held' }
  bare = {}
  long = rep('long enough not to be interned ', 4)
  function finish(k, how, value)
${FILL}
    if how == 'error' then error(value, 0) end
    if how == 'yield' then coroutine.yield(value) end
    return value
  end
  function onto_host(k, value)
${FILL}
    return host(value)
  end
`;

// Values made only for the doors that use them. A string in Lua exists once, so a
// state that already has the word `message` in it does not allocate when the
// core asks a table for its `message`. That read was the bug. A prelude that
// made this table for every door had every door pass.
export const ON_DEMAND = {
  message: "message = { message = 'a table with a message of its own' }",
  meta: "meta = setmetatable({}, { __tostring = function() return 'rendered by its __tostring' end })",
};

// What a script can hand over at the end, by the global that holds it or as
// written. The long number is one whose text is longer than anything the doors
// below leave as garbage: making it is an allocation that has to find room.
const VALUES = ['held', 'message', 'bare', 'meta', 'long', '42', '-1.2345678901234567e-300', 'nil'];
const RETURNED = ['held', 'long', '42'];

const script = (id, run) => ({ id, run });
const host = (id, run) => ({
  id,
  // `fill` by its handle: compiling a chunk to call it would be measured too.
  run: (lua, k, fill) => { fill(k); return run(lua); },
});

const doors = [];

// --- script-shaped: each entry point, for each way out of it ----------------------

const CALLERS = {
  execute_script: (lua, code) => lua.execute_script(code),
  call: (lua, code) => lua.execute_script(`return function() ${code} end`)(),
  pcall: (lua, code) => lua.pcall(lua.execute_script(`return function() ${code} end`)),
  execute_script_async: (lua, code) => lua.execute_script_async(code),
  execute_async: (lua, code) => lua.execute_async(code),
  call_async: (lua, code) => lua.call_async(lua.execute_script(`return function() ${code} end`)),
  resume: (lua, code) => lua.resume(lua.create_coroutine(lua.execute_script(`return function() ${code} end`))),
  resume_async: (lua, code) => lua.resume_async(lua.create_coroutine(lua.execute_script(`return function() ${code} end`))),
};
for (const [name, call] of Object.entries(CALLERS)) {
  for (const value of VALUES) doors.push(script(`${name}: error(${value})`, (lua, k) => call(lua, `return finish(${k}, 'error', ${value})`)));
  for (const value of RETURNED) doors.push(script(`${name}: return ${value}`, (lua, k) => call(lua, `return finish(${k}, 'return', ${value})`)));
}
for (const value of RETURNED) {
  for (const name of ['resume', 'resume_async']) {
    doors.push(script(`${name}: yield ${value}`, (lua, k) => CALLERS[name](lua, `finish(${k}, 'yield', ${value})`)));
  }
}

// A metamethod the host's read or write ran. It fills the state itself, so what
// meets the shortage is the barrier around the host's operation.
const HANDLE_READS = {
  __index: [(t) => t.q, 'get'],
  __newindex: [(t) => { t.q = 1; }, 'set'],
  __len: [(t) => t.length(), 'length'],
};
for (const [event, [use, name]] of Object.entries(HANDLE_READS)) {
  for (const value of VALUES) {
    doors.push(script(`handle ${name}: ${event} error(${value})`, (lua, k) => {
      lua.execute_script(`guarded = setmetatable({}, { ${event} = function() return finish(${k}, 'error', ${value}) end })`);
      return use(event === '__len' ? lua.get_global_ref('guarded') : lua.get_global('guarded'));
    }));
  }
}
for (const value of VALUES) {
  doors.push(script(`get_global: _G.__index error(${value})`, (lua, k) => {
    lua.execute_script(`setmetatable(_G, { __index = function() return finish(${k}, 'error', ${value}) end })`);
    try { return lua.get_global('q'); } finally { lua.execute_script('setmetatable(_G, nil)'); }
  }));
}

// --- the host's callback, called when there is nothing left -------------------------

const CALLBACKS = {
  'returns a string': () => 'a reply long enough to need an allocation of its own, whatever is left',
  'returns a table': () => ({ a: 1, b: [1, 2, 3] }),
  'returns a function': () => () => 1,
  'throws an Error': () => { throw new Error(`refused: ${'because '.repeat(20)}`); },
  'throws a string': () => { throw 'plain'; },
};
for (const [name, reply] of Object.entries(CALLBACKS)) {
  for (const door of ['execute_script', 'resume', 'execute_async']) {
    doors.push(script(`${door}: a callback that ${name}`, (lua, k) => {
      lua.set_global('host', reply);
      return CALLERS[door](lua, `return onto_host(${k}, held)`);
    }));
  }
}
for (const door of ['execute_script', 'call', 'resume']) {   // abort() is for synchronous runs
  for (const [name, reason] of [['no reason', []], ['a reason', ['stopped by the host']]]) {
    doors.push(script(`${door}: abort() with ${name}`, (lua, k) => {
      lua.set_global('host', () => { lua.abort(...reason); });
      return CALLERS[door](lua, `return onto_host(${k}, 1)`);
    }));
  }
}

// --- host-shaped ----------------------------------------------------------------------

// The same failures in a state that was full before the operation began. Not the
// same measurement as above: Lua shrinks a stack as it unwinds one, so an error
// raised by the function that did the filling frees more than any k here.
for (const value of VALUES) {
  const raising = `function() error(${value}, 0) end`;
  const prepared = (id, before, act) => doors.push({
    id, run: (lua, k, fill) => { const ready = before(lua); fill(k); return act(lua, ready); },
  });
  for (const [event, [use, name]] of Object.entries(HANDLE_READS)) {
    prepared(`full, then handle ${name}: ${event} error(${value})`, (lua) => {
      lua.execute_script(`guarded = setmetatable({}, { ${event} = ${raising} })`);
      return event === '__len' ? lua.get_global_ref('guarded') : lua.get_global('guarded');
    }, (_lua, handle) => use(handle));
  }
  prepared(`full, then get_global: _G.__index error(${value})`,
    (lua) => { lua.execute_script(`setmetatable(_G, { __index = ${raising} })`); },
    (lua) => lua.get_global('q'));
  prepared(`full, then call: error(${value})`,
    (lua) => lua.execute_script(`return ${raising}`), (_lua, fn) => fn());
  prepared(`full, then resume: error(${value})`,
    (lua) => lua.create_coroutine(lua.execute_script(`return ${raising}`)), (lua, co) => lua.resume(co));
  prepared(`full, then call_async: error(${value})`,
    (lua) => lua.execute_script(`return ${raising}`), (lua, fn) => lua.call_async(fn));
  prepared(`full, then close: __close error(${value})`, (lua) => {
    const co = lua.create_coroutine(lua.execute_script(
      `return function() local guard <close> = setmetatable({}, { __close = ${raising} }) coroutine.yield(1) end`));
    lua.resume(co);
    return co;
  }, (lua, co) => lua.close(co));
}
for (const door of ['call', 'resume']) {
  for (const [name, reason] of [['no reason', []], ['a reason', ['stopped by the host']]]) {
    doors.push({
      id: `full, then ${door}: abort() with ${name}`,
      run: (lua, k, fill) => {
        lua.set_global('host', () => { lua.abort(...reason); });
        const fn = lua.execute_script('return function() host() end');
        const co = lua.create_coroutine(fn);
        fill(k);
        return door === 'call' ? fn() : lua.resume(co);
      },
    });
  }
}

// And in a state that was full with a run under way, which is the one place where
// an error raised outside a protected call does not end the process: it lands in
// the pcall of the *outer* run, over the C++ and N-API frames in between. The
// recursion is so that nothing on the way out has a stack to shrink.
const nested = (id, before, act) => doors.push({
  id: `nested in a run: ${id}`,
  run: (lua, k) => {
    const ready = before(lua);
    let answer;
    lua.set_global('host', () => {
      try { answer = act(lua, ready); } catch (error) { answer = `threw ${error.message}`; }
    });
    lua.execute_script(`
      local function deep(d) if d > 0 then deep(d - 1) else fill(${k}) host() drain() end return d end
      deep(40)`);
    return answer;
  },
});
for (const value of VALUES) {
  nested(`handle get: __index error(${value})`, (lua) => {
    lua.execute_script(`guarded = setmetatable({}, { __index = function() error(${value}, 0) end })`);
    return lua.get_global('guarded');
  }, (_lua, handle) => handle.q);
  nested(`resume: error(${value})`,
    (lua) => lua.create_coroutine(lua.execute_script(`return function() error(${value}, 0) end`)),
    (lua, co) => lua.resume(co).error);
}
// A stop met too deep under an xpcall is raised as something else and put back
// afterwards (RestoreStopError), in the core and with no script running.
for (const door of ['execute_script', 'resume']) {
  for (const [name, reason] of [['no reason', []], ['a reason', ['stopped by the host']]]) {
    doors.push(script(`${door}: abort() with ${name}, deep under an xpcall`, (lua, k) => {
      lua.set_global('host', () => { lua.abort(...reason); });
      return CALLERS[door](lua, `
        local function deep(d) if d > 0 then deep(d - 1) else fill(${k}) host() end return d end
        return xpcall(deep, print, 400)`);
    }));
  }
}

const VALUE = { text: 'x'.repeat(120), list: [1, 2, 3], fn: () => 1 };
// Given a handle made while there was room for one.
const given = (id, run) => ({
  id,
  run: (lua, k, fill) => { const handle = lua.get_global_ref('held'); fill(k); return run(lua, handle); },
});
doors.push(
  host('set_global: a string', (lua) => lua.set_global('fresh_name', 'y'.repeat(200))),
  host('set_global: an object', (lua) => lua.set_global('fresh_name', VALUE)),
  host('set_global: a function', (lua) => lua.set_global('fresh_name', () => 1)),
  host('set_global: a path', (lua) => lua.set_global('fresh.path.name', 1)),
  host('get_global: a table', (lua) => lua.get_global('held')),
  host('get_global_ref', (lua) => lua.get_global_ref('held')),
  host('create_table', (lua) => lua.create_table(VALUE)),
  given('create_table: a handle', (lua, handle) => lua.create_table(handle).keys()),
  host('create_environment', (lua) => lua.create_environment(VALUE)),
  host('set_metatable', (lua) => lua.set_metatable('held', { __tostring: () => 'x', kind: 'y'.repeat(60) })),
  given('set_metatable: a handle', (lua, handle) => lua.set_metatable('held', handle)),
  given('set_metatable: a handle, of a handle', (lua, handle) => lua.set_metatable(handle, handle)),
  host('set_userdata', (lua) => lua.set_userdata('fresh_name', { a: 1, m: () => 1 }, { readable: true, methods: { run: () => 1 } })),
  host('register_class', (lua) => lua.register_class('Fresh', { construct: () => ({}), methods: { run: () => 1 }, metamethods: { __add: () => 1 } })),
  host('register_module', (lua) => lua.register_module('fresh', { value: 1, run: () => 1 })),
  given('register_module: a handle', (lua, handle) => lua.register_module('fresh_name', handle)),
  host('add_search_path', (lua) => lua.add_search_path(`./${'d'.repeat(80)}/?.lua`)),
  host('add_searcher', (lua) => lua.add_searcher(() => 'return 1')),
  host('set_print_handler', (lua) => lua.set_print_handler(() => {})),
  host('set_read_handler', (lua) => lua.set_read_handler(() => null)),
  host('set_file_reader', (lua) => lua.set_file_reader(() => 'return 1')),
  host('compile', (lua) => lua.compile('local a = "some constant text" return function() return a .. "more" end')),
  host('compile: a syntax error', (lua) => lua.compile('this is not = = lua')),
  host('execute_script', (lua) => lua.execute_script('return { "a table made when there is no room for one" }')),
  host('create_coroutine: source', (lua) => lua.create_coroutine('return function() end')),
  host('call: arguments', (lua) => lua.get_global('drain')(VALUE, 'z'.repeat(200))),
  host('gc: collect', (lua) => lua.gc('collect')),
);

// --- too wide ---------------------------------------------------------------------------

// The other thing a state can have none left of is stack. Lua guarantees a C
// function twenty slots, and aborts, or worse, if it uses more without asking.
// `run(lua, n)` moves n values at once and answers how many arrived. An n that
// Lua or JavaScript cannot carry has to be an error.
const wide = (id, run) => ({ id: `wide: ${id}`, wide: true, run });
const unpacked = (n) => `local t = {} for i = 1, ${n} do t[i] = 1 end`;
const list = (n) => Array.from({ length: n }, () => 1);
const count = (value) => (Array.isArray(value) ? value.length : value === undefined ? 0 : 1);
const COUNTING = 'function(...) return select("#", ...) end';

doors.push(
  wide('io.read formats, with a read handler', (lua, n) => {
    lua.set_read_handler(() => '5');
    return lua.execute_script(`local t = {} for i = 1, ${n} do t[i] = 'n' end return select('#', io.read(table.unpack(t)))`);
  }),
  wide('io.write arguments, with a print handler', (lua, n) => {
    let seen = '';
    lua.set_print_handler((text) => { seen += text; });
    lua.execute_script(`${unpacked(n)} io.write(table.unpack(t))`);
    return seen.length;
  }),
  wide('print arguments, with a print handler', (lua, n) => {
    let seen = '';
    lua.set_print_handler((text) => { seen += text; });
    lua.execute_script(`${unpacked(n)} print(table.unpack(t))`);
    return seen.split('\t').length;
  }),
  wide('callback arguments', (lua, n) => {
    lua.set_global('host', (...args) => args.length);
    return lua.execute_script(`${unpacked(n)} return host(table.unpack(t))`);
  }),
  wide('userdata method arguments', (lua, n) => {
    lua.set_userdata('u', {}, { methods: { m: (_self, ...args) => args.length } });
    return lua.execute_script(`${unpacked(n)} return u:m(table.unpack(t))`);
  }),
  wide('class constructor arguments', (lua, n) => {
    let seen = -1;
    lua.register_class('C', { construct: (...args) => { seen = args.length; return {}; } });
    lua.execute_script(`${unpacked(n)} C.new(table.unpack(t))`);
    return seen;
  }),
  wide('execute_script results', (lua, n) => count(lua.execute_script(`${unpacked(n)} return table.unpack(t)`))),
  wide('execute_async results', async (lua, n) => count(await lua.execute_async(`${unpacked(n)} return table.unpack(t)`))),
  wide('execute_script_async results', async (lua, n) => count(await lua.execute_script_async(`${unpacked(n)} return table.unpack(t)`))),
  wide('yielded values', (lua, n) => {
    const step = lua.resume(lua.create_coroutine(`return function() ${unpacked(n)} coroutine.yield(table.unpack(t)) end`));
    if (step.error) throw new Error(step.error);
    return step.values.length;
  }),
  wide('call arguments', (lua, n) => { lua.execute_script(`f = ${COUNTING}`); return lua.call('f', ...list(n)); }),
  wide('call_async arguments', (lua, n) => lua.call_async(lua.execute_script(`return ${COUNTING}`), ...list(n))),
  wide('resume arguments', (lua, n) => {
    const step = lua.resume(lua.create_coroutine(`return ${COUNTING}`), ...list(n));
    if (step.error) throw new Error(step.error);
    return step.values[0];
  }),
  wide('xpcall arguments', (lua, n) => lua.execute_script(`${unpacked(n)}
    local ok, answer = xpcall(${COUNTING}, function(e) return e end, table.unpack(t))
    if not ok then error(answer, 0) end
    return answer`)),
);

export const DOORS = doors;
