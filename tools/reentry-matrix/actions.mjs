// Axis B of the re-entry matrix: what the host's JavaScript does when it finds
// itself in the middle of somebody else's operation.
//
// Each is ordinary API use. None is an attack on the binding's internals, and
// most are what a host reaches for when it wants out: stop the run, start over,
// get rid of the context. What they have in common is that they retire the Lua
// state or hand it to someone else, which the operation underneath is still
// using.
//
// `apply(lua, started)` pushes any promise it starts onto `started`; the cell
// waits for those too. `retires` marks the ones that end the context.

// Long enough to overlap whatever the interrupted operation does next.
const BUSY = 'local t = {} for i = 1, 300000 do t[i % 1000] = { i } end return 6 * 7';
const suspended = (lua) => { lua.set_global('later', () => new Promise((r) => { setTimeout(r, 5); })); return lua.execute_async('later() return 6 * 7'); };

export const ACTIONS = [
  { id: 'none', apply: () => {} },
  { id: 'cancel', apply: (lua) => lua.cancel() },
  { id: 'reset', apply: (lua) => lua.reset() },
  { id: 'dispose', retires: true, apply: (lua) => lua.dispose() },
  { id: 'run', apply: (lua) => { lua.execute_script('return 1'); } },
  { id: 'execute_async', apply: (lua, started) => started.push(suspended(lua)) },
  { id: 'worker', apply: (lua, started) => started.push(lua.execute_script_async(BUSY)) },
  { id: 'cancel, reset', apply: (lua) => { lua.cancel(); lua.reset(); } },
  { id: 'cancel, dispose', retires: true, apply: (lua) => { lua.cancel(); lua.dispose(); } },
  { id: 'cancel, worker', apply: (lua, started) => { lua.cancel(); started.push(lua.execute_script_async(BUSY)); } },
  { id: 'cancel, execute_async', apply: (lua, started) => { lua.cancel(); started.push(suspended(lua)); } },
  { id: 'collect', apply: (lua) => { lua.gc('collect'); globalThis.gc?.(); } },
];
