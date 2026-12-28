# Feature Implementation Details

> **What this does *not* do** — the sandbox's actual reach, binary-string
> fidelity, and the documented conversion losses — is
> [`LIMITATIONS.md`](LIMITATIONS.md), verified August 4, 2026.

This document describes every feature in lua-native with architecture details and design decisions. The codebase is organized into two layers: a pure C++ Lua runtime wrapper (`src/core/lua-runtime.h/cpp`) and an N-API binding layer (`src/lua-native.h/cpp`) that bridges the runtime to Node.js.

---

## Architecture Overview

### Two-Layer Design

The codebase is split into two distinct layers with a clear boundary between them:

**Core layer (`lua_core` namespace):** A standalone C++ wrapper around the Lua C API. It has no knowledge of Node.js, N-API, or JavaScript types. All values flow through `LuaValue`, a tagged union (`std::variant`) supporting nil, bool, int64, double, string, array, table, function ref, thread ref, userdata ref, and table ref. The core layer owns the `lua_State*` and provides methods for script execution, global management, function calling, coroutine control, userdata lifecycle, metatable attachment, and table operations.

**N-API layer:** Bridges the core layer to Node.js via `Napi::ObjectWrap<LuaContext>`. Converts between `Napi::Value` and `lua_core::LuaValue`, manages JavaScript object lifetimes (`Napi::Reference`, `Napi::Persistent`), and exposes the API as `LuaContext` instance methods. Each `new lua_native.init()` call creates one `LuaContext` which owns one `shared_ptr<LuaRuntime>`.

**Why two layers:** The core layer is testable independently (the C++ test suite uses it directly without Node.js). It also means the Lua interop logic is not coupled to any particular JS runtime — the N-API layer could theoretically be replaced with a different binding (e.g., for embedding in a game engine). The core layer never `#include`s `<napi.h>`.

### The `LuaValue` Type System

All data crossing the Lua/JS boundary passes through `LuaValue`, a struct wrapping a `std::variant`:

```cpp
using Variant = std::variant<
    std::monostate,      // nil
    bool,
    int64_t,
    double,
    std::string,
    LuaArray,            // vector<shared_ptr<LuaValue>>
    LuaTable,            // unordered_map<string, shared_ptr<LuaValue>>
    LuaFunctionRef,      // Lua registry ref to a function
    LuaThreadRef,        // Lua registry ref to a coroutine thread
    LuaUserdataRef,      // JS object handle or Lua-created userdata ref
    LuaTableRef>;        // Lua registry ref to a metatabled table
```

Factory functions (`LuaValue::from(...)`) construct values. `LuaPtr` (`shared_ptr<LuaValue>`) is used throughout for shared ownership.

**Why `shared_ptr`:** Lua values frequently appear in multiple places simultaneously — as function arguments, return values, table entries, and callback parameters. Shared ownership avoids premature destruction and complex lifetime tracking. The overhead is acceptable since value conversions are not on a hot path (they happen at the JS/Lua boundary, not inside tight Lua loops).

### Registry Reference Pattern

Lua functions, coroutine threads, userdata, and metatabled tables all use the same pattern for cross-boundary lifetime management:

1. Push the Lua object onto the stack
2. Call `luaL_ref(L, LUA_REGISTRYINDEX)` to get a stable integer reference
3. Store the ref in a typed struct (`LuaFunctionRef`, `LuaThreadRef`, `LuaUserdataRef`, `LuaTableRef`)
4. When done, call `luaL_unref(L, LUA_REGISTRYINDEX, ref)` via the struct's `release()` method

Each ref struct supports default copy (shares the ref — only one copy should call `release()`), move (transfers ownership, invalidates the source), and explicit `release()`. The N-API layer wraps these in `*Data` structs (`LuaFunctionData`, `LuaThreadData`, `LuaUserdataData`, `LuaTableRefData`) that call `release()` in their destructors, stored in vectors on `LuaContext` for automatic cleanup.

### Stack Safety

All core layer methods that touch the Lua stack use `StackGuard` — a RAII helper that records `lua_gettop()` on construction and calls `lua_settop()` on destruction, ensuring the stack is always balanced even if an exception is thrown. This prevents stack leaks which are a common source of subtle bugs in Lua C API code.

### Conversion Functions

Four conversion functions handle the boundary:

| Function | Direction | Layer | Purpose |
|----------|-----------|-------|---------|
| `ToLuaValue` | Lua stack → `LuaValue` | Core | Reads a Lua stack slot, produces a `LuaPtr` |
| `PushLuaValue` | `LuaValue` → Lua stack | Core | Pushes a `LuaPtr` onto the Lua stack |
| `CoreToNapi` | `LuaValue` → `Napi::Value` | N-API | Converts core values to JS values |
| `NapiToCoreInstance` | `Napi::Value` → `LuaValue` | N-API | Converts JS values to core values |

There is also a static `NapiToCore` which does the same as `NapiToCoreInstance` but without access to the `LuaContext` instance (cannot handle round-trip detection for userdata/table refs). `NapiToCoreInstance` is the preferred path for all conversions that might involve reference types.

Both `ToLuaValue` and `NapiToCoreInstance` enforce a maximum nesting depth of 100 levels to prevent stack overflow from deeply nested or circular structures.

---

## Script Execution

### Overview

`execute_script()` accepts a Lua source string and returns the result(s). Lua scripts can return zero, one, or multiple values via `return`.

### Architecture

**Core layer:** `ExecuteScript` uses `luaL_loadstring` to compile the script, then `lua_pcall` with `LUA_MULTRET` to execute it. The stack delta (top after vs. before) determines how many values were returned. Each is converted via `ToLuaValue` and collected into a `vector<LuaPtr>`. Errors from compilation or execution are returned as a `string` variant of `ScriptResult`.

**N-API layer:** Single return values are converted directly via `CoreToNapi`. Multiple return values are wrapped in a `Napi::Array`. Zero return values produce `undefined`. Errors become JS exceptions via `Napi::Error::New(...).ThrowAsJavaScriptException()`.

**Why `LUA_MULTRET`:** Lua natively supports multiple return values. Using `LUA_MULTRET` preserves this behavior rather than forcing single-value semantics. On the JS side, multiple returns are destructured with `const [a, b] = lua.execute_script("return 1, 2")`.

---

## Host Function Bridge (JS Callbacks in Lua)

### Overview

JavaScript functions registered via the constructor callbacks object, `set_global()`, or internally via `set_metatable()` become callable from Lua. This is the primary mechanism for JS-to-Lua interop.

### Architecture

**Registration:** Each JS callback is stored in two places:
1. `js_callbacks` map on `LuaContext` (a `Napi::FunctionReference` keyed by name)
2. `host_functions_` map on `LuaRuntime` (a `std::function<LuaPtr(vector<LuaPtr>)>` keyed by name)

`RegisterFunction` pushes the function name as a string upvalue and creates a `lua_pushcclosure` with `LuaCallHostFunction` as the C function, then sets it as a Lua global.

**Dispatch (`LuaCallHostFunction`):** This single static C function handles all host function calls from Lua:
1. Reads the function name from `lua_upvalueindex(1)`
2. Retrieves the `LuaRuntime*` from the Lua registry (`_lua_core_runtime` key)
3. Looks up the matching `std::function` in `host_functions_`
4. Converts all Lua arguments to `LuaPtr` via `ToLuaValue`
5. Calls the function
6. Converts the return value back via `PushLuaValue`

**The JS callback wrapper (`CreateJsCallbackWrapper`):** The `std::function` stored in `host_functions_` is a lambda that:
1. Converts `LuaPtr` args to `napi_value` via `CoreToNapi`
2. Calls the stored `Napi::FunctionReference`
3. Converts the JS return value back via `NapiToCoreInstance`

**Why upvalue-based dispatch:** Each Lua closure carries the function name as an upvalue. This avoids needing a separate C function per callback. A single `LuaCallHostFunction` handles all registered callbacks — the upvalue tells it which one to invoke. This is the standard Lua pattern for C function factories.

**Why two maps:** The core layer stores `std::function` (no N-API types). The N-API layer stores `Napi::FunctionReference` (prevents GC of the JS function). The wrapper lambda bridges them. This maintains the layer separation.

---

## Global Variable Management

### Overview

`set_global(name, value)` sets a Lua global from JS. `get_global(name)` reads one back.

### Architecture

**`set_global`:** Functions go through the callback registration path (stored in both maps, registered as closures). Non-function values are converted via `NapiToCoreInstance` and pushed with `PushLuaValue` + `lua_setglobal`.

**`get_global`:** Calls `lua_getglobal` + `ToLuaValue` in the core layer, then `CoreToNapi` in the N-API layer. Uses `StackGuard` so the global read is stack-safe.

**Constructor callbacks:** The callbacks object passed to `new lua_native.init({...})` is iterated in `RegisterCallbacks`. Functions and non-function values are handled identically to `set_global` — the constructor is just syntactic sugar for bulk registration.

**Dotted paths (July 2026):** When `name` contains a `.`, both methods treat it
as a path into nested tables (`config.db.host`). `SplitGlobalPath` (N-API layer)
validates the name and splits it into segments — rejecting empty segments from a
leading, trailing, or doubled dot — then routes to the core's `SetGlobalPath` /
`GetGlobalPath`. Those walk the path with `lua_gettable`/`lua_settable`, so each
hop fires `__index`/`__newindex`, inside one `RunProtected` frame (a metamethod
raise or OOM becomes a catchable error). `SetGlobalPath` auto-creates missing
intermediate tables and throws on a non-table intermediate; `GetGlobalPath`
short-circuits to nil when any intermediate is nil (optional-chaining) and lets
a non-nil, non-indexable intermediate raise the natural "attempt to index"
error. A name with no dot keeps the exact single-key behavior above (so a
literal key that contains a dot is still reachable by round-tripping through
`create_table`/handles or by never using the dotted form). A function value at a
dotted path is materialized as a nested closure via `NapiToCoreInstance`, not
the named-persistent top-level registration.

---

## Lua Function Returns

### Overview

Lua functions returned from `execute_script()` or passed to JS callbacks become callable JavaScript functions. Closures, upvalues, and Lua state are preserved.

### Architecture

**Core layer:** When `ToLuaValue` encounters `LUA_TFUNCTION`, it pushes a copy of the function and calls `luaL_ref` to anchor it in the registry, returning a `LuaFunctionRef`. When `CallFunction` is called later, it pushes the function from the registry via `lua_rawgeti`, pushes arguments, and calls `lua_pcall`.

**N-API layer:** `CoreToNapi` wraps `LuaFunctionRef` in a `LuaFunctionData` struct (holding the runtime, func ref, and context pointer) and creates a `Napi::Function` with `LuaFunctionCallbackStatic` as the C callback and `LuaFunctionData*` as the function data.

**`LuaFunctionCallbackStatic`:** When the JS function is called:
1. Extracts the `LuaFunctionData*` from `info.Data()`
2. Converts JS arguments to `LuaPtr` via `NapiToCoreInstance`
3. Calls `CallFunction` on the runtime
4. Converts results back via `CoreToNapi`
5. Single return → direct value; multiple returns → `Napi::Array`

**Why `NapiToCoreInstance` (not `NapiToCore`):** `LuaFunctionCallbackStatic` uses the instance method so that round-trip detection works. If a Lua function receives a metatabled table Proxy or a userdata handle as an argument, `NapiToCoreInstance` detects the `_tableRef` or `_userdata` markers and reconstructs the original `LuaTableRef` or `LuaUserdataRef` instead of deep-copying the object.

---

## Coroutines

### Overview

`create_coroutine(script)` creates a pausable Lua coroutine. `resume(coro, ...args)` resumes it, returning yielded or final values along with the coroutine status.

### Architecture

**Core layer:**
- `CreateCoroutine`: Creates a new Lua thread via `lua_newthread`, anchors it in the registry, moves the function onto the thread's stack via `lua_xmove`.
- `ResumeCoroutine`: Pushes arguments onto the thread's stack, calls `lua_resume`. Collects yielded/returned values from the thread's stack. Returns a `CoroutineResult` with status, values, and optional error.
- `GetCoroutineStatus`: Checks `lua_status` — `LUA_YIELD` means suspended, `LUA_OK` with an empty stack means dead, otherwise suspended.

**N-API layer:**
- `CreateCoroutine`: Executes the script to get a function, creates a coroutine from it, wraps the `LuaThreadRef` in a `LuaThreadData`, returns a JS object with `{ _coroutine: External, status: "suspended" }`.
- `ResumeCoroutine`: Extracts the `LuaThreadData` from the coroutine object's `_coroutine` external, converts JS arguments, resumes, builds a result object with `{ status, values, error? }`, and updates the coroutine object's status.

**Why a separate thread:** Lua coroutines run on their own `lua_State` (thread). This is how Lua implements cooperative multitasking — each coroutine has its own stack but shares the global state with the main thread. The registry reference prevents GC of the thread while JS holds a handle to it.

---

## Error Handling

### Overview

Errors from Lua scripts, host function callbacks, and value conversion are all propagated as JavaScript exceptions with descriptive messages.

### Architecture

**Lua script errors:** `luaL_loadstring` (compile) and `lua_pcall` (execute) both return error codes. On failure, the error message is on top of the Lua stack. The core layer returns it as a `string` variant of `ScriptResult`. The N-API layer converts it to a `Napi::Error`.

**Host function errors:** `LuaCallHostFunction` wraps the call in try/catch. `std::exception` and unknown exceptions are caught and converted to Lua errors via `lua_pushfstring` + `lua_error`. The error message includes the function name for debugging (e.g., `"Host function 'riskyOperation' threw an exception: ..."`).

**Argument conversion errors:** If `ToLuaValue` fails while converting arguments for a host function call, the error is caught and reported with context (e.g., `"Error converting arguments for 'funcName': ..."`). Same for return value conversion.

**Nesting depth:** Both `ToLuaValue` and `NapiToCoreInstance` check a depth counter against `kMaxDepth` (100). Exceeding it throws a `std::runtime_error` which propagates up as a JS exception. This prevents stack overflow from circular or deeply nested structures.

**Why `lua_pcall` (not `lua_call`):** `lua_pcall` runs in protected mode — Lua errors are caught and returned as error codes instead of longjumping past C++ destructors. This is critical for correct RAII behavior (destructors must run) and for clean error propagation to JavaScript.

---

## Bidirectional Data Conversion

### Overview

Values are automatically converted between JavaScript and Lua types when crossing the boundary. The conversion is symmetric — a value that round-trips (JS → Lua → JS) should arrive as the same JS type.

### Type Mapping

| Lua Type | Core Type | JS Type | Notes |
|----------|-----------|---------|-------|
| `nil` | `monostate` | `null` | `undefined` also maps to nil |
| `boolean` | `bool` | `boolean` | |
| `number` (integer) | `int64_t` | `number` | Lua integers are preserved as int64 internally |
| `number` (float) | `double` | `number` | |
| `string` | `std::string` | `string` | Binary-safe via `lua_tolstring`/`lua_pushlstring` |
| `table` (array) | `LuaArray` | `Array` | Sequential integer keys starting from 1, no metatable |
| `table` (map) | `LuaTable` | `Object` | String or mixed keys, no metatable |
| `table` (metatabled) | `LuaTableRef` | `Proxy` | Registry reference, metamethods preserved |
| `function` | `LuaFunctionRef` | `Function` | Registry reference, callable from JS |
| `thread` | `LuaThreadRef` | `Object` | `{ _coroutine, status }` |
| `userdata` (JS-created) | `LuaUserdataRef` | `Object` | Original JS object returned by reference |
| `userdata` (Lua-created) | `LuaUserdataRef` | `Object` | Opaque `{ _userdata: External }` for round-trip |

### Design Decisions

**Array detection (`isSequentialArray`):** Before converting a plain Lua table, the code iterates with `lua_next` to check if all keys are consecutive integers starting from 1. If so, it becomes a JS `Array`; otherwise a JS `Object`. This matches user expectations — Lua uses tables for both arrays and maps, but JS distinguishes them.

**Integer preservation:** JS has only `number` (IEEE 754 double). When converting JS → Lua, whole numbers within int64 range become Lua integers (via `lua_pushinteger`). When converting Lua → JS, integers become `Number` (which can represent integers exactly up to 2^53). The core layer preserves the distinction (`int64_t` vs `double`) for accurate round-tripping within the C++ layer.

**Binary-safe strings:** `lua_tolstring` with explicit length and `lua_pushlstring` are used instead of `lua_tostring`/`lua_pushstring`. This preserves strings containing embedded null bytes, which are valid in Lua.

---

## Userdata (February 2026)

### Overview

JavaScript objects can be passed into Lua as userdata — Lua holds a reference to the original object, not a copy. Three modes are supported: opaque handles, property-access-enabled handles, and Lua-created userdata passthrough.

### Architecture

**Core layer:**
- `LuaUserdataRef` struct with `ref_id` (JS object map key), `registry_ref` (for Lua-created passthrough), `opaque` flag, and `proxy` flag
- Two metatables registered at runtime construction:
  - `lua_native_userdata` — `__gc` only (opaque handles)
  - `lua_native_proxy_userdata` — `__gc`, `__index`, `__newindex` (property access)
- Reference counting via `IncrementUserdataRefCount` / `DecrementUserdataRefCount` with a GC callback to notify the N-API layer when Lua releases a reference
- `UserdataGC`, `UserdataIndex`, `UserdataNewIndex` static C functions as metamethod handlers
- `PropertyGetter` / `PropertySetter` callback types set by the N-API layer

**N-API layer:**
- `UserdataEntry` struct with `Napi::ObjectReference`, `readable`, `writable` flags
- `js_userdata_` map (`int` ref_id → `UserdataEntry`) for JS object storage
- GC callback clears entries from `js_userdata_` when Lua releases a reference
- Property handlers bridge Lua `__index`/`__newindex` to `obj.Get(key)` / `obj.Set(key, value)` on the original JS object

**Lua-created userdata passthrough:** Userdata from Lua libraries (e.g., `io.open()` file handles) are detected by metatable check — if the userdata doesn't match either of our metatables, it's foreign. It's stored in the registry and wrapped as `{ _userdata: External }` on the JS side. `NapiToCoreInstance` detects this marker for round-trip back to Lua.

### Design Decisions

**Two metatables instead of one:** Opaque userdata uses `lua_native_userdata` (only `__gc`), while property-access-enabled userdata uses `lua_native_proxy_userdata` (`__gc` + `__index` + `__newindex`). This prevents accidental property dispatch on opaque handles and makes the metatable check in `ToLuaValue` unambiguous about the proxy flag.

**Reference counting for `__gc`:** When `PushLuaValue` creates a new userdata block (e.g., during round-trip through a host function), it increments the ref count for that ref_id. Each `__gc` decrements it. The JS object is only released from `js_userdata_` when the count reaches zero. This handles the case where multiple Lua userdata blocks share the same ref_id.

**Property handlers as callbacks:** The core layer doesn't know about N-API types. Property access is bridged via `PropertyGetter` / `PropertySetter` callbacks (`std::function`) set by the N-API layer during `LuaContext` construction. The `__index` C function extracts the ref_id from the userdata, retrieves the runtime from the registry, and calls the registered handler.

**Safe destructor ordering:** `~LuaContext` explicitly nulls out the GC callback and property handlers before member destruction begins. This prevents the `__gc` metamethods (which fire during `lua_close()` in `~LuaRuntime`) from accessing `js_userdata_` or calling property handlers on a partially destroyed `LuaContext`.

---

## Explicit Metatable Support (February 2026)

### Overview

`set_metatable()` attaches Lua metatables to global tables from JavaScript, enabling operator overloading, custom indexing, `__tostring`, `__call`, and other metamethods.

### Architecture

**Core layer:**
- `MetatableEntry` struct: `key` (string), `is_function` (bool), `func_name` (string), `value` (LuaPtr)
- `StoreHostFunction(name, fn)`: stores in `host_functions_` without creating a Lua global
- `SetGlobalMetatable(name, entries)`: validates the global exists and is a table, creates a new metatable via `lua_newtable`, pushes each entry as either a C closure or a value, then attaches with `lua_setmetatable`

**N-API layer:**
- `SetMetatable` iterates JS metatable properties, generates unique function names (`__mt_<id>_<key>`) for function entries, stores JS callbacks via `StoreHostFunction` + `CreateJsCallbackWrapper`, converts non-function values via `NapiToCoreInstance`, builds `vector<MetatableEntry>`, and delegates to `SetGlobalMetatable`
- `next_metatable_id_` counter ensures unique function names across multiple `set_metatable` calls

All standard Lua metamethods work: `__tostring`, `__add`, `__sub`, `__mul`, `__div`, `__mod`, `__unm`, `__concat`, `__len`, `__eq`, `__lt`, `__le`, `__call`, `__index` (as function or table), `__newindex`.

### Design Decisions

**Closures, not global functions:** JS metamethod functions are stored as host functions with unique generated names (`__mt_1___add`, etc.) rather than registered as globals. This avoids polluting the Lua global namespace with internal metamethod closures. The existing `LuaCallHostFunction` bridge is reused — the same upvalue-based dispatch mechanism that powers `RegisterFunction` works identically for metamethod closures.

**`set_metatable()` only works for global tables.** To set metatables on non-global tables, use `setmetatable()` in Lua code directly. This is a deliberate simplification — the API takes a global name string, which is unambiguous. Supporting arbitrary table references would require the Proxy-based table ref system (which was built later).

> **Superseded (July 24, 2026).** The table-reference system this decision was waiting on has existed since February 2026, so `set_metatable` now takes a global name *or* a live table reference — see "Metatables on non-global tables (F1)" under [Interop Completeness](#interop-completeness-july-2026). The caveat that remained after F1 was narrower, and was no longer about `set_metatable` at all — it was the *table-reference API's* reach. `set_metatable` can target anything you can hold a live reference to, but there was no way to obtain a live reference to a plain (metatable-less) table that is not a global, because `ToLuaValue` deep-copies those. `outer.inner` was out of reach one level down, while a *metatabled* `outer.tagged` was reachable, arriving as a live Proxy — a circularity in which the way to make a plain nested table reachable from JS was to give it a metatable from Lua first. `LuaTableHandle.get_ref()` closes that; see [Live References to Nested Tables](#live-references-to-nested-tables-july-2026).

---

## Reference-Based Tables with Proxy (February 2026)

### Overview

Metatabled Lua tables are kept as Lua registry references and wrapped in JS Proxy objects, preserving metamethods (`__index`, `__newindex`, `__tostring`, `__add`, etc.) across the Lua/JS boundary. Plain tables (no metatable) continue to deep-copy as before — fully backward compatible.

### Architecture

**Core layer:**
- `LuaTableRef` struct: `int ref` (Lua registry reference), `lua_State* L`. Same pattern as `LuaFunctionRef`.
- `ToLuaValue` LUA_TTABLE case: checks `lua_getmetatable()` before deep-copy. If metatable exists, creates `LuaTableRef` via `luaL_ref`. Otherwise falls through to existing deep-copy logic.
- `PushLuaValue` handles `LuaTableRef`: `lua_rawgeti(L, LUA_REGISTRYINDEX, ref)` to push the original table.
- Five table operation methods on `LuaRuntime`:
  - `GetTableField(registry_ref, key)` — uses `lua_getfield` (triggers `__index`), with integer key detection (below)
  - `SetTableField(registry_ref, key, value)` — uses `lua_setfield` (triggers `__newindex`), with integer key detection for `lua_seti`
  - `HasTableField(registry_ref, key)` — `lua_getfield` + nil check
  - `GetTableKeys(registry_ref)` — iterates with `lua_next`
  - `GetTableLength(registry_ref)` — uses `luaL_len` (triggers `__len`)

**N-API layer:**
- `LuaTableRefData` struct: holds `shared_ptr<LuaRuntime>`, `LuaTableRef`, and `LuaContext*` pointer
- `CoreToNapi` handler for `LuaTableRef`: creates a JS Proxy with a target object, a non-enumerable `_tableRef` external for round-trip detection, and a handler with eight traps
- Eight static trap functions (`TableRefGetTrap`, `TableRefSetTrap`, `TableRefHasTrap`, `TableRefOwnKeysTrap`, `TableRefGetOwnPropertyDescriptorTrap`, and since December 2026 `TableRefDeletePropertyTrap`, `TableRefDefinePropertyTrap` and `TableRefPreventExtensionsTrap`) each receive `LuaTableRefData*` via N-API function data
- `NapiToCoreInstance` round-trip: detects `_tableRef` external on incoming objects (before the existing `_userdata` check) and reconstructs the `LuaTableRef`

### Design Decisions

**Only metatabled tables become refs:** The `lua_getmetatable()` check in `ToLuaValue` is the sole decision point. No opt-in flag needed — metatabled tables get Proxy wrappers, plain tables deep-copy. Fully backward compatible.

**Proxy traps go through the Lua C API:** `lua_getfield`/`lua_setfield` are used (not `lua_rawget`/`lua_rawset`) so that `__index` and `__newindex` metamethods fire naturally on property access.

**"then" suppression:** The `get` trap returns `undefined` for `prop === "then"` to prevent JS from treating the Proxy as a thenable/Promise (which would break `await` and other async patterns).

**`_tableRef` non-enumerable:** Hidden from `Object.keys()` / `for...in` but detectable for round-trip reconstruction. Same pattern as the `_userdata` external used for userdata passthrough.

**Integer key detection:** `GetTableField` and `SetTableField` address a string key as an integer when it is exactly how that integer is written (`"1"`, `"42"`, `"-3"`), for correct Lua sequence access. Any other spelling is a string key: `"007"`, `"-0"` and `"+7"` do not reach entries 7 and 0.

---

## Module Loading

### Overview

`index.js` handles locating and loading the native `.node` binary across different build configurations and platforms.

### Architecture

The loader tries multiple paths in priority order:

1. **node-gyp output** (`build/Debug/`, `build/Release/`) — for standard builds
2. **CMake output** (`build/Debug/<os>/`, `build/Release/<os>/`) — for the alternative build path
3. **Prebuilds** (`prebuilds/<platform>-<arch>/lua-native.node`) — what a distributed package ships
4. **`node-gyp-build` fallback** — resolves a prebuild that follows `node-gyp-build`'s own naming, such as the `node.napi.node` older `prebuildify` releases produced. Current `prebuildify` output is `lua-native.node`, which step 3 already finds

**Local build output deliberately wins over a prebuild.** The order used to be
the other way around, and the effect was that the test suite silently exercised
a checked-in prebuild instead of the binary just compiled (CODE-REVIEW-2 P2).
A consumer installing from the registry has no `build/` directory, so for them
the first two groups simply don't exist and resolution falls through to
`prebuilds/`.

The loader uses `createRequire(import.meta.url)` for ESM compatibility. A
candidate that is missing (`MODULE_NOT_FOUND`) or unloadable
(`ERR_DLOPEN_FAILED`, e.g. a prebuild for another arch) is skipped rather than
fatal; any other error surfaces immediately.

If nothing loads, the error depends on which of three very different people hit
it, read off the `prebuilds/` directory: a **source checkout** with no build
output is told to run `npm run build-debug`; a **consumer on an unshipped
platform** is given their platform, the list of shipped ones and the issue
tracker, because the published tarball contains no source and cannot be
compiled there; a **consumer whose binary is present but won't load** gets the
path and the underlying `dlopen` error as a corruption/ABI report.

**Why this complexity:** The native binary can end up in different locations depending on the build system (node-gyp vs CMake), build type (Debug vs Release), and platform. Rather than requiring users to copy binaries to a fixed location, the loader searches all reasonable paths.

---

## File Execution (February 2026)

### Overview

`execute_file()` executes a Lua file directly from a filesystem path, mirroring `execute_script()` but using `luaL_loadfile` instead of `luaL_loadstring`. Return values, globals, callbacks, and error handling all work identically.

### Architecture

**Core layer:** `ExecuteFile` validates the filepath is non-empty (returning an early error string), then follows the exact same pattern as `ExecuteScript`: `luaL_loadfile` to compile, `lua_pcall` with `LUA_MULTRET` to execute, stack delta to count results, `ToLuaValue` to convert each result. Lua handles file-not-found errors naturally — `luaL_loadfile` returns a descriptive error string.

**N-API layer:** `ExecuteFile` accepts a single string argument, delegates to `runtime_->ExecuteFile(path)`, and converts results identically to `ExecuteScript` — single value returned directly, multiple values as `Napi::Array`, zero values as `undefined`, errors as JS exceptions.

### Design Decisions

**Empty path guard:** The core layer rejects empty paths before calling `luaL_loadfile`. This provides a clear error message rather than Lua's generic "cannot open" message for an empty string.

**No path normalization:** File paths are passed directly to `luaL_loadfile` without normalization or resolution. This keeps the implementation simple and lets the caller control path handling. Relative paths resolve against the process working directory, matching standard filesystem behavior.

---

## Opt-In Standard Library Loading (February 2026)

### Overview

Standard library loading is now opt-in. The default `LuaRuntime()` constructor creates a bare Lua state with no standard libraries loaded. Users choose what to load via preset strings (`'all'`, `'safe'`) or an explicit array of library names. This is the primary mechanism for sandboxing untrusted scripts.

### Architecture

**Core layer:** The `LuaRuntime()` default constructor creates a bare state (no libraries). The `LuaRuntime(bool openStdLibs)` constructor was removed. Two static helpers provide named library lists:

- `LuaRuntime::AllLibraries()` — returns a `vector<string>` of all 10 standard library names
- `LuaRuntime::SafeLibraries()` — returns a `vector<string>` of all libraries except `io`, `os`, and `debug`

The `LuaRuntime(const std::vector<std::string>& libraries)` constructor loads the specified libraries. All constructors share common initialization via a private `InitState()` method that stores the runtime in the registry and registers userdata metatables.

A static map (`kLibFlags`) maps user-facing library names to Lua 5.5's bitmask constants (`LUA_GLIBK`, `LUA_LOADLIBK`, etc.). The static `LibraryMask()` method OR's the requested library flags into a single integer. The constructor calls `luaL_openselectedlibs(L_, mask, 0)` — a Lua 5.5 API that loads exactly the specified libraries in a single call.

Unknown library names throw `std::runtime_error` with a descriptive message including the bad name.

**N-API layer:** The `LuaContext` constructor checks for a second argument (options object). The `options.libraries` field accepts:

- A preset string `'all'` — resolved to `LuaRuntime::AllLibraries()`
- A preset string `'safe'` — resolved to `LuaRuntime::SafeLibraries()`
- An array of library name strings — passed directly to the `vector<string>` constructor
- Omitted or empty array — creates a bare state via the default `LuaRuntime()` constructor

Non-string elements in the array produce a `TypeError`. Unknown preset strings produce a `TypeError`.

**TypeScript types:** `LuaLibraryPreset = 'all' | 'safe'` is a new type alias. `LuaInitOptions.libraries` accepts `LuaLibrary[] | LuaLibraryPreset`.

**Available libraries:** `base`, `package`, `coroutine`, `table`, `io`, `os`, `string`, `math`, `utf8`, `debug`.

### Design Decisions

**`luaL_openselectedlibs` over `luaL_requiref`:** Lua 5.5 provides `luaL_openselectedlibs(L, load, preload)` which handles all library name registration internally. This is cleaner than calling `luaL_requiref` in a loop and avoids the special-case handling of the base library (which registers under `"_G"` rather than `"base"`).

**Bare by default:** The default constructor creates a bare state to encourage explicit library selection. This is safer for sandboxing — users must opt in to potentially dangerous libraries like `io`, `os`, and `debug` rather than remembering to opt out. The `'all'` preset provides a convenient one-word escape hatch for scripts that need everything.

**Static helpers over enum:** `AllLibraries()` and `SafeLibraries()` return plain vectors rather than using an enum or bitfield. This keeps the API consistent — both presets and manual lists use the same `vector<string>` constructor path.

**Preset strings in the N-API layer:** Preset resolution (`'all'` and `'safe'`) happens in the N-API layer, not the core layer. The core layer only knows about `vector<string>`. This keeps the core layer simple and testable — presets are a convenience feature for the JS API.

**Validation at construction:** Unknown library names throw immediately during `LuaRuntime` construction rather than silently ignoring them. This catches typos early.

---

## Async Execution (February 2026)

### Overview

`execute_script_async()` and `execute_file_async()` run Lua scripts on worker threads of the addon's own, returning Promises. This keeps the Node.js event loop free during CPU-heavy Lua computation. JS callbacks are disallowed in async mode — scripts that call registered JS functions get a clear error.

**Cross-context values.** A table handle, environment or coroutine belonging to a *different* context is rejected by `set_global`, `create_table`, `register_module`, `set_metatable`, `release`, `resume` and `execute_script_in` alike — its registry index addresses an unrelated state. A Lua function is a JavaScript function, and as a *value* it crosses like any other: the second context takes it as a host callback, and calling it runs it in the context that made it, for as long as that one is open and has not been reset. Only the doors that need the Lua function itself, `create_coroutine`, `call_async` and `release`, reject one. To copy data between contexts, read it by value: `b.set_global('cfg', a.get_global('cfg'))`, not `a.get_global_ref('cfg')`. Plain objects (including registered class instances and JS-created userdata) are deep-copied across as ordinary data; a table handle is a Proxy whose own keys are its API, so before CR-17 the same "deep copy" policy silently produced a table of method names instead of the data.

**Starting one requires that this thread is not already inside the Lua state.** Handing the `lua_State` to a worker thread is only safe if nobody else holds it, and a Lua state may be touched by one thread at a time. Both launchers therefore refuse, synchronously, on three of the four conditions that make `reset()` refuse: another async run in flight, Lua executing on this thread (a host callback, a metamethod, a `__gc` finalizer), or another lua-native call on the stack running your JavaScript (a type converter, a definition-object getter, a `Proxy` trap). (`reset()`'s fourth is its own re-entrancy, which does not apply here.) All three are declared as one shared policy, `lua_occupancy::kExclusive` — see `src/lua-native.h`. Before CR-15 only the first was checked, and a registered callback calling `execute_script_async()` put two threads in one `lua_State` — a deterministic segfault. Use `execute_async()` to start work from inside a callback: it is coroutine-driven and stays on the main thread, so it is not restricted this way.

### Architecture

**AsyncWorker pattern:** Two classes (`LuaScriptAsyncWorker`, `LuaFileAsyncWorker`) extend `LuaAsyncWorker` (`src/lua-async-worker.{h,cpp}`), which stands where `Napi::AsyncWorker` did until December 24, 2026. That one uses libuv's thread pool, which Node waits for before it ends a process or a Worker, so a script that did not return kept `process.exit()` from ever finishing (see `ASYNC.md`, "The threads, and how a process ends"). The worker thread calls `Execute()`, which is pure C++ (no N-API). The main thread calls `OnOK()`, where N-API conversions happen.

- `Execute()`: Sets `async_mode_` on the runtime, calls `ExecuteScript`/`ExecuteFile`, clears `async_mode_`. The result is stored in a `ScriptResult` member.
- `OnOK()`: Clears the busy flag, converts the `ScriptResult` to N-API values via `CoreToNapi`, resolves or rejects the deferred Promise.
- `OnError()`: Clears the busy flag, rejects the deferred Promise.

**Busy flag:** `LuaContext` has an `is_busy_` flag that is set to `true` when an async operation starts and cleared in `OnOK()`/`OnError()`. All 8 sync methods (`execute_script`, `execute_file`, `set_global`, `get_global`, `set_userdata`, `set_metatable`, `create_coroutine`, `resume`) check this flag and throw if set. The async methods also check it, preventing concurrent async operations on the same context.

**Callback guard:** `LuaRuntime::async_mode_` is checked in `LuaCallHostFunction` right after the host function lookup. If set, the function returns a Lua error (`luaL_error`) with a message including "async mode" and the function name. This is caught by `lua_pcall` and propagated through the `ScriptResult` error path.

### Design Decisions

**Why a busy flag instead of a mutex:** A mutex would allow queuing sync operations behind an async one, which would still block the event loop (defeating the purpose). The busy flag provides a clear, immediate error: "you started an async operation, wait for it to complete before touching this context." This is simpler and more predictable.

**Why disallow JS callbacks in async mode:** N-API calls (`Napi::Function::Call`, `Napi::Value` construction) are only safe on the main thread. The `Execute()` method runs on a worker thread. Rather than adding complex marshalling to bounce callbacks back to the main thread (which would negate the async benefit for callback-heavy scripts), Phase 1 takes the simple approach: callbacks are blocked with a clear error. Users can set up globals before the async call and read results after.

**Why one operation per context:** Lua states are not thread-safe — a single `lua_State*` must not be accessed from multiple threads simultaneously. The busy flag enforces this invariant. For true concurrency, users should create multiple `LuaContext` instances (each with its own `lua_State`).

**Result conversion on the main thread:** `OnOK()` runs on the main thread, where N-API calls are safe. The `ScriptResult` (a `variant<vector<LuaPtr>, string>`) is a pure C++ type that was populated on the worker thread. The conversion to `Napi::Value` via `CoreToNapi` mirrors the existing sync path exactly.

---

## Module / Require Integration (February 2026)

### Overview

`add_search_path()` appends filesystem search paths to Lua's `package.path`, enabling `require()` to find `.lua` module files. `register_module()` pre-loads a JavaScript object into `package.loaded`, making it available via `require(name)` without any filesystem search. Functions within the module object become callable from Lua.

### Architecture

**Core layer:**
- `HasPackageLibrary()` (private helper): Checks that the `package` global is a table. Used by both methods to validate the prerequisite.
- `AddSearchPath(path)`: Uses `StackGuard`. Gets `package.path`, appends the new path with `;` separator, sets it back.
- `RegisterModuleTable(name, entries)`: Uses `StackGuard`. Gets the registry's loaded table (the one `require` reads, whatever a script has assigned to `package.loaded`), creates a new Lua table, iterates the entries vector — for function entries, pushes a `lua_pushcclosure` with `LuaCallHostFunction` (function name as upvalue); for value entries, pushes via `PushLuaValue`. Sets the table there under `name`.
- `RegisterModuleRef(name, registry_ref)`: The same for a module that is a table already, given as a handle: that table goes into the loaded table itself.

**N-API layer:**
- `AddSearchPath`: Busy check, string validation, `?` placeholder validation, delegates to core.
- `RegisterModule`: Busy check, argument validation (string + object), iterates JS object properties. Functions are stored via `StoreHostFunction` + `CreateJsCallbackWrapper` with generated names (`__module_<id>_<key>`). Non-function values are converted via `NapiToCoreInstance`. Builds a `vector<MetatableEntry>` and delegates to `RegisterModuleTable`.
- `next_module_id_` counter ensures unique function names across multiple `register_module` calls.

Both methods require the `package` library to be loaded. The `'safe'` and `'all'` presets include `package` by default.

### Design Decisions

**Approach C — Build the module table directly in Lua:** Three approaches were considered (see `docs/REQUIRE.md` for the full comparison). The chosen approach builds the Lua table directly on the Lua stack inside `RegisterModuleTable`, pushing closures for functions inline. This avoids creating temporary Lua globals (Approach A's global-then-nil pattern) and cleanly separates concerns between the N-API and core layers.

**Reuses `MetatableEntry`:** The `MetatableEntry` struct has exactly the right shape for module entries (key + is_function flag + func_name or value). Rather than creating a duplicate struct, it's reused directly. The name is semantically off but the structure is identical.

**`StoreHostFunction` over `RegisterFunction`:** Module functions are stored via `StoreHostFunction` (same as `set_metatable`), which places them in `host_functions_` without creating Lua globals. The closures are pushed directly into the module table. This prevents namespace pollution — internal function names like `__module_1_clamp` never appear as Lua globals.

**`?` placeholder validation in N-API layer:** The core layer doesn't validate path format — it just manipulates `package.path`. The `?` check is a user-facing concern handled at the N-API boundary.

**JS modules win over filesystem modules:** If a JS-registered module and a filesystem module share the same name, the JS module wins because `package.loaded` is checked before any searcher runs. This is standard Lua behavior for pre-loaded modules.

---

## Table Reference API (February 2026)

### Overview

`create_table()` creates a new Lua table and returns a live handle for direct manipulation from JavaScript. `get_global_ref()` returns a live handle to an existing global table. Both return `LuaTableHandle` objects that support `get`, `set`, `has`, `length`, `pairs`, `ipairs`, and `release` operations. Unlike `get_global()` which deep-copies plain tables, table handles maintain a live reference — mutations from either side are immediately visible to the other.

### Architecture

**Core layer:**
- `CreateTable()`: Creates an empty table via `lua_newtable`, stores it in the Lua registry via `luaL_ref`, returns the registry reference integer.
- `CreateTableFrom(LuaTable)`: Creates a table and populates it with string-keyed entries using `lua_setfield` for each entry.
- `CreateTableFrom(LuaArray)`: Creates a table with `lua_createtable` (pre-sized for the array length) and populates it using `lua_seti` for 1-indexed entries, matching Lua's sequence convention.
- `CreateTableCopy(registry_ref)`: Creates a table with the entries of another, copied raw inside Lua, so every key keeps its type and every value its identity.
- `GetGlobalRef(name)`: Gets the named global, checks that it's a table (returning an error string if not), stores it in the registry, and returns the reference. Returns `std::variant<int, std::string>` — the int is the registry ref on success, the string is an error message on failure.
- `TablePairs(registry_ref)`: Pushes the table from the registry, iterates with `lua_next()`, and returns all key-value pairs as `vector<pair<LuaPtr, LuaPtr>>`. Keys are converted directly to string or int64 types (not through `ToLuaValue` which would consume the key and break `lua_next` iteration).
- `TableIPairs(registry_ref)`: Iterates from index 1 with `lua_geti`, stopping at the first nil value. Returns `vector<pair<int64_t, LuaPtr>>`.
- `ReleaseTableRef(registry_ref)`: Guards against `LUA_NOREF` and `LUA_REFNIL`, then calls `luaL_unref` to free the registry slot.

All methods that touch the Lua stack use `StackGuard` for automatic stack balancing.

**N-API layer:**
- Seven static table handle functions (`TableHandleGet`, `TableHandleSet`, `TableHandleHas`, `TableHandleLength`, `TableHandlePairs`, `TableHandleIPairs`, `TableHandleRelease`) are registered as methods on the handle object.
- `CreateTableHandle(handle_env, registry_ref)`: Creates a `LuaTableRefData` struct (pairing the registry ref with `shared_ptr<LuaRuntime>` and `LuaContext*`), stores it in the `lua_table_ref_data_` vector for lifetime management, and creates a plain JS object with:
  - A non-enumerable `_tableRef` property containing a `Napi::External<LuaTableRefData>` for round-trip detection
  - Seven method functions attached via `DefineProperties`, each receiving the `LuaTableRefData*` as function data
- `CreateTableMethod`: Handles four cases — no arguments (empty table), array argument (`CreateTableFrom(LuaArray)`), object argument (`CreateTableFrom(LuaTable)`), and a table reference (`CreateTableCopy`), whose own properties are its methods and not the table's contents
- `GetGlobalRef`: Validates the string argument, calls `runtime_->GetGlobalRef()`, and on success creates a handle via `CreateTableHandle`
- Both methods are registered as instance methods (`create_table`, `get_global_ref`) in `LuaContext::Init()`

**Round-trip support:** Table handles carry a `_tableRef` external marker (same pattern as metatabled table Proxy objects). When a handle is passed back to Lua via `NapiToCoreInstance`, the marker is detected and the original `LuaTableRef` is reconstructed, pushing the actual Lua table rather than creating a copy.

### Design Decisions

**Plain JS objects with closures, not ObjectWrap:** Table handles are plain JS objects with closure-based methods rather than `Napi::ObjectWrap` instances. This matches the pattern used by coroutine handles (`{ _coroutine, status }`) and keeps the implementation simple. Each method function receives the `LuaTableRefData*` through N-API's function data mechanism.

**Released state tracked by `ref == LUA_NOREF`:** After `release()`, the `LuaTableRef.ref` field is set to `LUA_NOREF`. All handle methods check this value and throw "table handle has been released" if set. Double release is a no-op. This avoids needing a separate boolean flag.

**`pairs()` key conversion avoids `ToLuaValue`:** During `lua_next` iteration, keys must remain on the stack for the next iteration. Using `ToLuaValue` on the key would consume it. Instead, `TablePairs` reads key type directly (`lua_type`) and converts to string or int64 without popping, then converts the value via `ToLuaValue`.

**`ipairs()` stops at first nil:** Matches Lua's `ipairs()` semantics — iterates from index 1 and stops at the first nil gap. This is the expected behavior for Lua sequences.

**`get_global_ref` validates table type:** Returns an error if the global is not a table (including nil). This is a deliberate choice — the API is specifically for table manipulation. Non-table globals should use `get_global()` instead.

**Metamethod support through existing infrastructure:** `get`, `set`, `has`, and `length` all use the existing `GetTableField`, `SetTableField`, `HasTableField`, and `GetTableLength` methods on `LuaRuntime`, which use `lua_getfield`/`lua_setfield`/`luaL_len` (not raw operations). This means metatabled tables accessed through `get_global_ref` will fire `__index`, `__newindex`, and `__len` metamethods naturally.

---

## Memory Limits (February 2026)

### Overview

`maxMemory` caps the total memory a Lua state can allocate. A custom allocator (`lua_Alloc`) tracks every allocation and returns `NULL` when the limit would be exceeded, which Lua handles gracefully as an out-of-memory error. `get_memory_usage()` reports current memory consumption even without a limit set.

### Architecture

**Core layer:**
- `MemoryAllocator` struct with `current` (bytes in use) and `limit` (0 = unlimited). Declared as a member of `LuaRuntime` **before** `L_` so the allocator outlives the Lua state during destruction.
- `LuaAllocator` static function matching the `lua_Alloc` signature. All Lua states are created with `lua_newstate(LuaAllocator, &allocator_, 0)` — even without a limit, the allocator tracks usage with negligible overhead.
- `RuntimeConfig` struct with `libraries` and `max_memory` fields. A new constructor `LuaRuntime(const RuntimeConfig& config)` accepts it, setting the allocator limit before creating the state.
- `GetMemoryUsage()` and `GetMemoryLimit()` inline getters return the allocator's current and limit values.

**Allocator logic:**
- `nsize == 0`: free the block, subtract `osize` from `current`.
- `ptr == NULL` (new allocation): `osize` is a Lua type tag (not a size), treated as 0.
- Otherwise: check `limit > 0 && current - old_size + nsize > limit`. If exceeded, return `NULL`. On success, `realloc` and update `current`.

**N-API layer:**
- `LuaContext` constructor parses `options.maxMemory` (number). Negative values throw a `TypeError`. When present, a `RuntimeConfig` is built and passed to the new core constructor.
- `get_memory_usage()` instance method returns `runtime_->GetMemoryUsage()` as a JS number.

### Design Decisions

**Always use custom allocator:** Rather than conditionally switching between `luaL_newstate` (default allocator) and `lua_newstate` (custom allocator), all states use the custom allocator. With `limit=0`, it just tracks usage — the overhead is a single size_t addition per allocation. This makes `get_memory_usage()` universally available.

**`RuntimeConfig` struct:** Instead of adding more constructor overloads for each new option, a config struct groups them. This is future-proof for Execution Time Limits (the next Tier 1 feature).

**Member ordering:** `allocator_` is declared before `L_` in the class definition. C++ destroys members in reverse declaration order, so `L_` (and thus `lua_close`, which calls the allocator during teardown) is destroyed before `allocator_`. This prevents use-after-free during destruction.

**OOM recovery:** After an OOM error, the Lua state remains usable — Lua catches the `NULL` return from the allocator and raises a recoverable error via `lua_pcall`. The context can continue running smaller scripts.

**Conversions are counted too (December 2026).** The allocator sees what Lua allocates, and the copy made for JavaScript is not that. A table reached twice is held once and copied twice, so a script could hand the host a value of any size from inside every limit. `ConversionMeter` counts a copy as it is made: values against `maxInstructions`, bytes against `maxMemory`, and the clock and `cancel()` as it goes. Each limit still allows a copy of whatever the state holds, so a value that shares nothing is never refused by it. The rules are in [`LIMITATIONS.md`](LIMITATIONS.md) §1.

---

## Type-System Fidelity (July 2026)

### Overview

The JS→Lua conversion path (`NapiToCoreInstance`) previously handled only
primitives, arrays, plain objects, and functions. Every other JS type silently
degraded — `BigInt`/`Symbol` became `nil`, and `Date`/`Map`/`Set`/`Buffer`/
`TypedArray`/`RegExp` became empty tables. Two features close this gap:

- **B1 — Built-in type handling:** common JS built-ins now convert to their
  natural Lua representation, and 64-bit integer precision is preserved in both
  directions.
- **B2 — Custom type converters:** `register_type_converter(match, convert)`
  lets applications control how their own types cross into Lua (and override the
  built-in handling).

### Type Mapping (JS → Lua)

| JS type | Lua result | Notes |
|---|---|---|
| `BigInt` | integer | Throws if outside signed 64-bit range |
| `Symbol` | — | Rejected with a descriptive error (cannot cross) |
| `Buffer` | string | Binary-safe (embedded nulls preserved) |
| `TypedArray` (any), `DataView` | string | Raw bytes, honoring `byteOffset`/`byteLength` |
| `ArrayBuffer` | string | Raw bytes |
| `Date` | number | Epoch milliseconds (`getTime()`) |
| `Map` | table | Keys stringified, matching plain-object behavior; values recurse |
| `Set` | array | Values recurse |
| `RegExp` | string | The `.source` pattern (flags dropped) |

Reverse direction (`CoreToNapi`): a Lua integer whose magnitude exceeds
`2^53 - 1` is returned as a JS `BigInt` (rather than a lossy `Number`), so 64-bit
integers round-trip exactly. Smaller integers remain `Number`.

### Architecture

**Binding layer (`lua-native.cpp`):**

- Two free helpers: `IsInstanceOfGlobal` (uses `napi_instanceof` against a named
  global constructor — robust for `Map`/`Set`/`RegExp`, which have no dedicated
  N-API predicate) and `BinaryBytesToString` (copies Buffer/TypedArray/
  DataView/ArrayBuffer bytes into a binary-safe `std::string`, guarding zero-length
  views).
- `ConvertBuiltinType(value, depth, recurse)` centralizes the built-in
  conversions and takes a `recurse` callback so nested `Map`/`Set` elements pass
  back through the caller's conversion path (preserving markers and converters).
  It is shared by both `NapiToCoreInstance` and the static `NapiToCore`.
- `NapiToCoreInstance` gains `napi_bigint` and `napi_symbol` cases, and inside
  the object branch runs (in order): internal round-trip markers → user
  converters → `ConvertBuiltinType` → array → plain object.
- `CoreToNapi` emits `Napi::BigInt::New` for out-of-safe-range `int64_t`.

**Converter registry:** `type_converters_` on `LuaContext` is an ordered vector
of `{match, convert}` `Napi::FunctionReference` pairs. During conversion, each
`match` is called with the value; the first truthy match's `convert` produces a
JS value that is then converted normally (via `NapiToCoreInstance`, so a
converter may return any Lua-convertible value, including nested structures).

### Design Decisions

**Converters run after internal markers, before built-ins.** Metatabled-table
Proxies (`_tableRef`) and userdata handles (`_userdata`) are detected *before*
converters so reference round-tripping is never hijacked by a catch-all
converter. Converters then take precedence over the built-in `Date`/`Map`/etc.
handling, so an application can override those if desired.

**Converters see objects only.** The converter loop lives in the `napi_object`
branch, so primitives, functions, `BigInt`, and `Symbol` bypass it. This keeps
primitive conversion fast and predictable; the registry targets the reference
types where custom handling is actually needed.

**BigInt only on overflow (out).** Returning `BigInt` for *every* Lua integer
would be a broad breaking change and awkward for the common case. Emitting it
only above `2^53 - 1` changes behavior solely for values that were already being
corrupted by precision loss — a pure improvement.

**Symbol rejects rather than nils.** A silent `nil` hides bugs. Since a JS
`Symbol` has no meaningful Lua representation, conversion throws with a clear
message (surfaced as a JS error by the existing `set_global`/callback try/catch
wrappers).

**Map/Set via `Array.from`.** Rather than reimplementing Map/Set iteration
through the N-API, the helper calls the global `Array.from` to materialize
entries/values, then walks the resulting array — simple and spec-correct.

---

## Class / Usertype Binding (July 2026)

### Overview

`register_class(name, definition)` lets Lua **construct and drive** JavaScript
objects, going beyond `set_userdata` (which only exposes a *pre-existing*
instance). A registered class produces a global constructor table so Lua can
write `local p = Player.new("Link", 100)`, call methods (`p:take_damage(10)`),
read/write properties (`p.health`), and use overloaded operators (`a + b`,
`a == b`, `tostring(a)`).

Three capabilities, per the roadmap:

- **C1 — Constructor binding:** `Class.new(...)` invokes the JS `construct`
  function and returns a fresh instance bound to the class.
- **C2 — Shared per-class metatable:** one metatable per class carries the
  methods, `__index`/`__newindex` (property access), and `__gc`, rather than
  wiring each instance individually.
- **C3 — Operator overloading:** `metamethods` (e.g. `__add`, `__eq`, `__lt`,
  `__len`, `__concat`, `__unm`, `__tostring`, `__call`) dispatch to JS.

### Architecture

**Core layer (`lua-runtime.cpp`):**

- `RegisterClass(class_name, constructor_func_name, method_map, metamethods)`
  builds three things:
  1. A shared instance metatable `_class_mt_<class_name>` with `__gc`
     (`UserdataGC`), `__index` (a new `ClassIndex` closure carrying the class
     name), `__newindex` (reuses `UserdataNewIndex` → the property setter),
     `__name`, the class name under a light-userdata key as a marker (a script
     can neither read nor write it), and one `LuaCallHostFunction`
     closure per metamethod (the same bridge `set_metatable` uses).
  2. A shared method table in the registry at `_class_methods_<class_name>`
     mapping method name → host function name.
  3. A global table `<class_name>` whose `new` field is a `LuaCallHostFunction`
     closure over the constructor host function.
- `ClassIndex` resolves `instance.key` by first checking the shared class
  method table (returning a bound `UserdataMethodCall` closure) and then falling
  through to the property getter — mirroring `UserdataIndex` but class-scoped
  rather than per-instance.
- `LuaUserdataRef` gained a `class_name` field. When non-empty, `PushLuaValue`
  materializes the instance with the class metatable (instead of the opaque/
  proxy metatables). `ToLuaValue` recognizes a class instance by the marker on
  its metatable and reconstructs a JS-backed
  (`opaque = false`) `LuaUserdataRef` carrying the class name — so `self` and
  operands arrive in JS as the original instance object, not an opaque handle.

**Binding layer (`lua-native.cpp`):**

- `RegisterClass` validates the definition, then registers three kinds of host
  functions via the existing bridge: the constructor (`__class_ctor_<id>`),
  each method (`__class_method_<id>_<name>`), and each metamethod
  (`__class_mm_<id>_<key>`). Methods and metamethods reuse
  `CreateJsCallbackWrapper`; the constructor uses a dedicated
  `CreateConstructorWrapper`.
- `CreateConstructorWrapper` calls the JS `construct` function, requires an
  object result, allocates a `ref_id`, stores the instance in `js_userdata_`
  (with the class's `readable`/`writable` flags), records it in `known_objects_`,
  and returns a class-bound `LuaUserdataRef`. `LuaCallHostFunction` then pushes it
  as class userdata.
- `NapiToCoreInstance` looks an object up in `known_objects_` (after the
  `_tableRef`/`_userdata`/`_coroutine` markers) so that a class instance passed
  *back* into Lua is the same class userdata rather than a table of its fields.
  `set_userdata` records its object there as well.

### Design Decisions

**Reuses the userdata/host-function machinery.** Instances are ordinary
JS-backed userdata (an `int ref_id` block in `js_userdata_`), method dispatch
reuses `UserdataMethodCall`, property access reuses the existing
getter/setter callbacks, and operators reuse `LuaCallHostFunction` — exactly the
bridge behind `set_metatable`. The only genuinely new pieces are the per-class
metatable, `ClassIndex`, and the constructor wrapper.

**Shared metatable, shared method table.** Methods live once per class in the
registry (not per instance), so constructing many instances is cheap. `__gc`
still balances the per-instance ref count.

**Identity is recorded in the context, not on the object.** `known_objects_` is a
`WeakMap` from the object to its userdata id, one per context and replaced by
`reset()`. Until December 2026 an instance carried its class and id in hidden
properties. A script that could write to any JS object could set those itself and
so get an instance no constructor had made, and one object could not be an
instance in two contexts. The record outlives the userdata: if Lua collected it
and the object comes back, `ReadmitObject` puts the entry back under the same id.
A constructor that returns an object which is an instance of its class already
gives that instance.

**Instance identity round-trips; freshly built JS objects do not.** An instance
created by `Class.new` is recorded, so passing it out to JS and back (or returning
`self`/an operand from a method) preserves its identity and class binding.
However, an object a JS handler constructs *itself* (e.g. `return new Vec(...)`
inside `__add`) is **not**, so it arrives in Lua as a plain table.
Metamethods/methods that must yield a usable instance should mutate and return
`self`, or the instance should be built via `Class.new` in Lua. This matches the
library's existing userdata round-trip model (JS objects are userdata only when
the library created the binding).

**`construct` must return an object.** Returning a primitive, array, or function
throws a descriptive error — an instance needs property/method storage. So does
returning a Promise, there and from an accessor: neither place can wait for one.

**An inherited `constructor` or `__proto__` reads as `nil`.** With `readable`,
`obj.constructor.constructor` was `Function`, which made any readable object a way
to run JavaScript of the script's choosing. An object's *own* property of either
name is still readable.

---

## Coroutine-Driven Async Execution (July 2026)

### Overview

`execute_async(script)` runs Lua as a coroutine **on the main thread** and
transparently awaits JavaScript Promises returned by host functions. This is
distinct from `execute_script_async` (which runs on a worker thread and
forbids callbacks). When a host function returns a Promise, the Lua coroutine
suspends until it settles and resumes with the resolved value — so Lua code reads
naturally:

```lua
local user = fetchUser(42)   -- fetchUser is `async () => ...`; suspends here
return user.name
```

`cancel()` aborts an in-flight run. This closes gaps A1 (await promises), A2
(callbacks work during async, since we are on the main thread), and A3
(cancellation) from the gap analysis. A4 (coroutine-as-async-iterator) and A5
(worker pool) remain deferred.

### Architecture

The mechanism is a **main-thread coroutine driver** built on `lua_yieldk`:

**Core layer (`lua-runtime.cpp`):**

- `CreateCoroutineFromScript` loads the script chunk as a function on a fresh
  Lua thread (coroutine) and anchors it in the registry.
- The host dispatchers (`LuaCallHostFunction` and `UserdataMethodCall`), after
  invoking the JS function, check `await_pending_`. If set, they suspend the
  coroutine with `lua_yieldk(L, 0, 0, AsyncContinuation)` instead of pushing a
  return value.
- `AsyncContinuation` is the `lua_KFunction` resumed when the promise settles.
  It returns the resume argument (the resolved value) as the awaited call's
  result, or — when `await_is_error_` is set — raises it as a Lua error via
  `lua_error` (so rejections are catchable with `pcall`).
- `ResumeAsyncStep` performs one `lua_resume` and reports whether the coroutine
  **Finished** (with return values), is **Awaiting** (yielded to await a
  promise), or **Errored**. It sets `await_is_error_` before resuming so the
  continuation knows whether the resume value is a result or a rejection.

**Binding layer (`lua-native.cpp`):**

- `CreateJsCallbackWrapper` inspects each host call's result with `IsPromise()`.
  In async-driver mode it stashes the promise (`async_pending_promise_`), calls
  `RequestAwaitYield()`, and returns nil (the continuation supplies the real
  value later). Outside the driver, a returned Promise throws a descriptive
  error.
- `ExecuteAsync` creates the coroutine, enters driver mode, and calls
  `DriveAsync` for the initial resume. `DriveAsync` inspects the step result:
  **Finished** → resolve the JS Promise; **Errored** → reject it; **Awaiting** →
  attach `then(onResolve, onReject)` to the stashed promise. The `then`
  callbacks (`OnAwaitResolveStatic`/`OnAwaitRejectStatic`, carrying the context
  as function data) call back into `DriveAsync` with the settled value, driving
  the coroutine forward one await at a time.
- `Cancel` abandons the suspended coroutine, tears down driver state, and
  rejects the run's Promise; a later settlement of the outstanding promise
  becomes a no-op (the drive state is gone). A coroutine the run created is
  closed first (`CloseAbandonedThread`), so its pending `<close>` variables are;
  one the caller passed to `resume_async` stays the caller's to resume or close.

### Design Decisions

**Main thread, not a worker.** Awaiting a JS Promise and running JS callbacks
both require the main thread (N-API is not thread-safe). Running the coroutine on
the main thread makes both work; the event loop stays free during the `await`
gaps because control returns to it while the promise is pending.

**`lua_yieldk` for transparent await.** Suspending from *inside* a C host call
(rather than requiring an explicit Lua `await(...)`) needs a yield across the
C-call boundary, which `lua_yieldk` provides via a continuation. The result: any
host function returning a Promise suspends automatically — no special Lua syntax.

**Rejections become Lua errors.** A rejected promise is raised inside Lua via
`lua_error`, so scripts can `pcall` around awaited calls; an uncaught rejection
propagates out and rejects the JS Promise. This mirrors how synchronous host
exceptions already surface.

**One run per context, guarded by `is_busy_`.** A single `lua_State` is not
reentrant, so `execute_async` sets `is_busy_` for the whole run (including await
gaps). Concurrent async/sync calls on the same context throw; true concurrency
uses multiple contexts (each its own `lua_State`).

**Cancellation is settle-time, not preemptive.** Because JavaScript is
single-threaded, `cancel()` can only run while the coroutine is suspended
awaiting a promise (never mid-CPU-loop). It therefore rejects immediately and
abandons the suspended coroutine rather than needing an interrupt hook.

**Promise-returning host calls are rejected in sync mode.** Calling such a
function from `execute_script` throws (there is no coroutine to suspend),
pointing the user at `execute_async`.

---

## Error Fidelity (July 2026)

### Overview

Three related improvements to how errors cross the Lua/JS boundary:

- **D2 — Stack traces:** every Lua error now carries a `stack traceback`,
  produced by a message handler installed on all protected calls.
- **D1 — JS Error fidelity:** a JavaScript `Error` thrown by a host function is
  preserved. Inside Lua it appears as a readable table
  (`err.message`, `err.name`, `err.stack`); if it propagates uncaught back to
  JS, the **original `Error` instance** is re-thrown — same type, message,
  stack, and custom properties — not a flattened string.
- **D3 — Protected calls from JS:** `pcall(fn, ...args)` calls a function and
  returns `{ ok, value }` / `{ ok, error }` instead of throwing.

### Architecture

**Core layer (`lua-runtime.cpp`):**

- `MessageHandler` is a `lua_pcall` message handler that appends a traceback via
  `luaL_traceback` (which works even when the `debug` library is not loaded). It
  deliberately leaves structured JS-error tables (identified by a `__jsErrorId`
  field) untouched, so they are not flattened to strings. Any other table is named
  by what its `__tostring` returns, or else by its own `message` string, which gets
  the traceback; `ErrorValueToString`, for the doors that run without the handler,
  asks in the same order (`PushRendering`, `PushOwnMessage`).
- `ProtectedCall` installs `MessageHandler` beneath the target function and runs
  `lua_pcall`; it replaces the bare `lua_pcall` in `ExecuteScript`,
  `ExecuteFile`, `CallFunction`, and `LoadBytecode`. The async path appends a
  traceback to string errors via `luaL_traceback` on the coroutine thread.
- `CaptureError` records the raw error **value** (`last_error_value_`) alongside
  a display string, so the binding layer can inspect the structured error. It is
  cleared at the entry of every execution method to avoid stale reads.
- The host dispatchers (`LuaCallHostFunction`, `UserdataMethodCall`), when a
  wrapper stages a structured error (`HasPendingErrorValue()`), raise that Lua
  table instead of a formatted string.

**Binding layer (`lua-native.cpp`):**

- `StageJsError` handles a thrown `Napi::Value`: for object errors it stores the
  original in `js_error_registry_` under an integer id and stages a plain Lua
  table `{ message, name, stack, __jsErrorId }` (via `SetPendingErrorValue`);
  non-object throws fall back to a string.
- `LuaErrorToJsValue` inspects the captured error value: if it is a table with a
  known `__jsErrorId`, it returns the original `Error` from the registry (and
  erases it); otherwise it builds a plain `Error` from the (traceback-bearing)
  string. `ThrowLuaError` throws the result. These run at every error-surfacing
  point — `execute_script/file`, `load_bytecode`, returned-Lua-function calls,
  and async rejection.
- `CallScope` (RAII) clears the registry when the outermost Lua call begins,
  bounding its lifetime to a single call tree; the async path clears it in
  `execute_async`/`FinishAsync`.
- Every other place where user JS runs with Lua below it (property access,
  searchers, the read handler, the file reader) goes through `RaiseInLua`, and
  there the script gets **text**, as it always has: `NameStagedError` remembers
  which JS error the text of the latest one stands for, and `CaptureError` gives
  that error back if exactly this text is what reaches the host. A script that
  rewrites it, and `coroutine.wrap`, which puts a position in front, has made a
  new error.
- `CaughtValue` is the way out to JavaScript: what user JS threw comes back as it
  was, and an error of the binding's own is told what it interrupted.
- `Pcall` calls the function inside a C++ try/catch and packages the outcome as
  `{ ok, value }` or `{ ok, error }`, where `error` is whatever
  `LuaFunctionCallbackStatic` threw (a reconstructed original error when
  applicable).

### Design Decisions

**Plain table, not a marker string.** JS errors become a plain (metatable-free)
Lua table, so: Lua code reads `err.message`/`err.name`/`err.stack` naturally; the
value deep-copies cleanly for capture (no registry-ref leak); and no marker
characters ever appear in a user-visible message. The message handler skips
these tables so a traceback is not spliced into them.

**Re-throw the original object.** Rather than reconstructing an Error from parsed
fields, the exact `Error` instance is kept alive and re-thrown, giving 100%
fidelity (subclass, `name`, `stack`, custom properties). This is a behavior
change: object errors surface **unwrapped** (no "Host function 'x' threw…"
prefix). Non-object throws (`throw "str"`, `throw 42`) still surface as a
message string.

**Tracebacks via `luaL_traceback`, not the `debug` library.** Using the C
function directly means tracebacks work in sandboxed contexts that never load
`debug`.

**`pcall` is a thin, honest convenience.** It does not re-implement Lua's
`pcall`; it calls the JS-facing function under try/catch. Its value is not
throwing and surfacing the fidelity-preserved error as data.

---

## I/O, Output & Module Resolution (July 2026)

### Overview

Three capabilities for controlling how a Lua context talks to the outside world:

- **E1 — Output redirection:** `set_print_handler(fn)` (and the `print` init
  option) route `print()` and `io.write()` to a JS handler that receives the
  formatted output text, rather than the process stdout.
- **E2 — Dynamic `require`:** `add_searcher(fn)` installs a `package.searchers`
  entry backed by JavaScript, so modules can be resolved lazily/virtually
  (bundles, DB, in-memory) instead of only from the filesystem
  (`add_search_path`) or a static preload (`register_module`).
- **E3 — Bytecode guard:** the `allowBytecode: false` init option makes a context
  refuse binary chunks at **every** door — `load_bytecode()` throws;
  `execute_file`/`compile_file` refuse a binary chunk; and Lua's `load`,
  `loadfile`, `dofile` and both `require` search paths are forced to text-only
  mode — for safely running untrusted scripts. (The file doors were added
  August 6, 2026: this bullet used to name `load_bytecode` and `load` only, and
  the five it omitted were open. See `docs/reviews/UNSEARCHED-REGIONS-PLAN.md` §2.1.)

### Architecture

**Core layer (`lua-runtime.cpp`):**

- `SetOutputHandler` stores a `std::function<void(const std::string&)>` and
  installs `LuaPrint`/`LuaIoWrite` C functions over the `print` global and
  `io.write` field. `LuaPrint` reproduces Lua's own `print` (each argument via
  `luaL_tolstring`, tab-separated, trailing newline); `LuaIoWrite` writes
  arguments verbatim, and stands in for the `write` method of files too. Only
  what is bound for the process's stdout goes to the handler; for any other file
  it calls the function it replaced. Both fall back to `stdout` when no handler is set, and
  **skip the handler while `async_mode_` is active** (the worker-thread path)
  since JS calls are only safe on the main thread.
- `SetAllowBytecode(false)` records the flag (checked at the top of
  `LoadBytecode`) and replaces the four functions through which a script can
  load a chunk: `load` with `SafeLoad`, `loadfile` with `SafeLoadFile`, `dofile`
  with `SafeDoFile`, and `package.searchers[2]` with `SafeLuaSearcher`. Each
  loads with mode `"t"` itself. `ExecuteFile` and `CompileFile` pass `"t"`
  directly. Until December 2026 the first two were closures over the originals,
  and `debug.getupvalue(load, 1)` handed the original back; now nothing a script
  can reach refers to one. The originals' C pointers are noted when the libraries
  are opened (`CaptureStockLoaders`), and a door is swapped **only while it holds
  its original**: a file reader owns two of the same names and removes its
  overrides by identity, `SetFilesystemAccess` may have closed one, and a global
  the host or script replaced is not ours to touch.
- `AddJsSearcher` appends `JsSearcher` (carrying the host function name as an
  upvalue) to `package.searchers`. `JsSearcher` calls the host function with the
  module name; a returned string is compiled with `luaL_loadbufferx(..., "t")`
  (text-only, so a searcher can never inject bytecode) and returned as the
  module loader; `nil` yields a "not found" message so the next searcher runs.
  It rejects Promise results (searchers must be synchronous) and is disabled in
  worker-thread async mode.

**Binding layer (`lua-native.cpp`):**

- `InstallPrintHandler` persists the JS function and sets a core output handler
  that forwards each chunk as a `Napi::String`. `set_print_handler(null)` clears
  it (output returns to stdout). The `print` option applies the same after
  callbacks are registered, so it wins over a callback-provided `print`.
- `add_searcher` registers the JS function as a host function (reusing
  `CreateJsCallbackWrapper`) and calls `AddJsSearcher`.
- The constructor reads `allowBytecode` and `print` from the options object
  after libraries are loaded and callbacks registered.
- The destructor clears the output handler alongside the GC/property handlers so
  a `print` during teardown can't reach a half-destroyed context.

### Design Decisions

**Handlers receive formatted text, not raw arguments.** The point of E1 is
"capture what would have gone to stdout," so `print` formatting (tabs,
`__tostring`, newline) happens in C before the handler runs. This differs from
the pre-existing trick of passing `print` in the callbacks object, which hands
the callback the raw Lua values; the dedicated handler is faithful stdout
capture and takes precedence.

**Searchers return source, not values.** A searcher returns Lua *source*, which
`require` compiles and runs — giving real modules with their own scope. Returning
a JS value/object is what `register_module` already does; E2 complements it for
the dynamic case.

**Text-only enforcement is defense-in-depth.** E3 gates both the explicit
`load_bytecode()` entry point and the in-Lua `load()` path (the vector an
untrusted script would actually use). `loadfile`/`dofile` remain gated by simply
not loading the `io`/`os` libraries (the `safe` preset excludes them).

---

## Reference Lifecycle — `release()` (July 2026)

### Overview

Every Lua value that crosses to JS as a *reference* (a function, a coroutine, a
table handle, or a metatabled-table Proxy) pins a Lua registry slot until its JS
wrapper is garbage-collected. For long-lived contexts that mint many references,
that accumulation is Lua-side memory the JS GC has no pressure to reclaim.
`lua.release(value)` drops the registry reference immediately;
`LuaTableHandle.release()` remains as the handle-local equivalent.

### Architecture

`LuaContext::Release` (binding layer only — no core changes) recognizes the
wrapper kind by its marker property and calls `release()` on the ref inside the
wrapper's `*Data` struct:

| Wrapper | Marker | Ref struct |
|---|---|---|
| Lua function (JS callable) | `__luaFnOwner` External | `LuaFunctionData.func_ref` |
| Coroutine object | `_coroutine` External | `LuaThreadData.thread_ref` |
| Table handle / metatabled Proxy | `_tableRef` External | `LuaTableRefData.table_ref` |

The ref structs use shared ownership (`MakeRegistryOwner`), so `release()`
drops this wrapper's share and the slot is unref'd exactly once. The released
state is observable as `ref == LUA_NOREF`, which every consumer checks:

- The function trampoline (`LuaFunctionCallbackStatic`) throws
  `"Lua function has been released"` — covering direct calls, `pcall`, and a
  released function round-tripped into Lua and called from there.
- `resume()` throws `"coroutine has been released"` (a released `LuaThreadRef`
  carries a null thread pointer, so this check also prevents resuming a freed
  thread).
- The table-handle methods and all seven Proxy traps (get/set/has/ownKeys/
  getOwnPropertyDescriptor/deleteProperty/defineProperty) throw `"table handle has been released"`, as does
  passing a released table reference back into Lua.

### Design Decisions

**Double release is a no-op.** Matches `LuaTableHandle.release()`; release-heavy
cleanup code shouldn't need try/catch.

**Foreign wrappers are rejected.** A wrapper minted by another context is
refused (`"value belongs to a different Lua context"`), mirroring the round-trip
identity checks in `NapiToCoreImpl` — a registry index is only meaningful in the
registry that issued it.

**Non-reference values throw a `TypeError`.** A plain JS function or object
holds no registry slot; silently succeeding would mask bugs in cleanup paths.

**Release is rejected while busy.** Like other sync entry points,
`release()` throws while an async operation is in flight — the unref mutates the
registry, which the worker thread may be using.

---

## GC Control — `gc()` (July 2026)

### Overview

`lua.gc(command, ...)` exposes `lua_gc` so JavaScript can trigger, pause, and
tune Lua's collector. It pairs with the memory limits: users who care about
`maxMemory` want `gc('count')` for monitoring and `gc('collect')` for
deterministic cleanup, and latency-sensitive code wants to pause collection
across a batch.

```typescript
lua.gc('collect');                    // full cycle
lua.gc('stop'); /* batch */ lua.gc('restart');
const kb = lua.gc('count');           // 19.07
const wasRunning = lua.gc('isrunning');
const done = lua.gc('step', 1024);    // incremental slice
const prev = lua.gc('generational');  // 'incremental'
const oldPause = lua.gc('param', 'pause', 400);
```

### Architecture

Core: `LuaRuntime::GarbageCollect(command, step_size)` returning
`GCResult = variant<monostate, double, bool, string>`, plus
`GarbageCollectParam(name, value)` returning the previous value. Binding:
`LuaContext::GC` parses the JS arguments and `std::visit`s the result into the
matching JS type.

The command vocabulary deliberately mirrors Lua's own `collectgarbage` names —
`collect`, `stop`, `restart`, `count`, `step`, `isrunning`, `incremental`,
`generational`, `param` — so anything a user knows from Lua transfers directly.

`lua_gc` is documented `[-0, +0, –]`: it never raises a Lua error, so unlike the
allocating operations elsewhere in the core it needs no `RunProtected` frame.

### Lua 5.5 specifics

The plan in `FEATURE-HISTORY.md` was written against 5.4's `lua_gc`. In 5.5:

- `LUA_GCSTEP` takes a `size_t` vararg (bytes to treat as newly allocated; 0 =
  one basic step) and returns whether the step finished a cycle.
- `LUA_GCGEN` / `LUA_GCINC` take **no** varargs and return the previous mode.
- `LUA_GCSETPAUSE` / `LUA_GCSETSTEPMUL` are gone, replaced by `LUA_GCPARAM`
  with `(int param, int value)`, where a negative value reads without writing.

Passing the wrong number of varargs to a `...` function is undefined behavior,
so each option's arity was taken from `lapi.c` rather than assumed.

### Design Decisions

**`-1` is translated into a thrown error.** `lua_gc` answers -1 to *every*
option while the collector is internally stopped — mid-collection or during
state close. The manual states the function "should not be called by a
finalizer", and that is exactly the reachable case here: a Lua `__gc` metamethod
can call a host function that calls back into `lua.gc()`. Every option we issue
otherwise returns a non-negative value, so -1 is unambiguous and becomes
`"gc('...') is not available while a collection is in progress"` rather than a
nonsensical in-band result (a -1 KB count).

**No reentrancy guard beyond the busy check.** Unlike `reset()`, `lua_gc` is
safe with Lua frames live on the C stack — it is what the VM does implicitly on
any allocation. `RejectIfBusy` is still required: a worker thread owns the state
during async execution, and a finalizer reaching the userdata GC callback would
be an off-thread N-API call.

**`gc('count')` and `get_memory_usage()` measure different things.** `count` is
Lua's own GC accounting (`gettotalbytes`) in KB, verified to agree with
`collectgarbage('count')` run inside Lua. `get_memory_usage()` is this binding's
allocator tally in bytes, and it is the larger of the two: `luaL_Buffer` scratch
memory (used by `string.rep`, `table.concat`, `string.format`, …) is obtained by
calling the allocator function directly, bypassing `luaM_*` and therefore Lua's
GC accounting, until the buffer's box userdata is collected. The allocator tally
is what `maxMemory` enforces against, so it stays the authoritative figure;
`count` is the right number for reasoning about collector behavior.

**Stopping the collector cannot defeat `maxMemory`.** Lua's user stop flag
(`gcstp`) is distinct from its emergency-collection flag (`gcstopem`), so an
allocation that would exceed the cap still triggers a full emergency collection
before failing. `gc('stop')` is therefore a safe latency knob rather than a way
to turn a soft limit into a hard one.

**`reset()` does not preserve a stopped collector.** A paused collector is a
transient tuning knob, not context configuration; a fresh state inheriting one
would be a memory leak waiting to happen. The replacement state starts with
collection running. The mode and the parameters are configuration, and `reset()`
does carry those over (December 2026).

---

## Context Reset — `reset()` (July 2026)

### Overview

`lua.reset()` discards the Lua state and replaces it with a fresh one carrying
the same options, without creating a new `LuaContext`. It targets long-lived
server processes that run many independent scripts: without it, the only way to
get a clean state is a new context, which means re-registering every callback,
module, search path, and userdata binding.

```typescript
const lua = new lua_native.init({ log: console.log }, { libraries: 'safe' });
lua.execute_script('x = expensive_computation()');
lua.reset();                     // fresh state — same callbacks, same options
lua.execute_script('return x');  // null
lua.execute_script('log("hi")'); // callbacks still work
```

### Architecture

Reset is implemented almost entirely in the binding layer. The core contributes
only `LuaRuntime::GetConfig()` — the `RuntimeConfig` a runtime was constructed
from, kept verbatim so a caller can build an identically-configured replacement
(`max_instructions` tracks `SetMaxInstructions`; the rest is fixed at
construction).

`LuaContext::Reset` runs this sequence:

1. **Reject if busy, or if Lua is on the C stack.** An in-flight async op
   (worker-thread or coroutine-driven) owns the state. A non-zero `call_depth_`
   — the counter `CallScope` maintains at every synchronous Lua entry point —
   means a host callback, metamethod, or table trap has re-entered JS from a
   live Lua frame; retiring the state there would free the `lua_State` those
   frames are still executing on.
2. **Build the replacement first.** `make_shared<LuaRuntime>(runtime_->GetConfig())`
   runs before anything is torn down, so a construction failure leaves the
   context with its current, working state rather than no state at all. It is
   sealed here too (`allowBytecode`, `filesystem`): step 6 runs the old state's
   finalizers, and one that called back in found the stock libraries.
3. **Detach the outgoing runtime** (`DetachStateHandlers`) — the userdata GC,
   host-function GC and property handlers all close over `this`, and
   `lua_close` fires `__gc` metamethods that must not reach members this call is
   about to clear. The print handler stays, so what a finalizer prints does not
   end up on the real stdout.
4. **Drop `async_co_`**, the one registry ref the context holds directly rather
   than through a handle, while its state is still guaranteed open.
5. **Invalidate outstanding handles**: flip `alive_` and mint a fresh flag.
6. **Swap** `runtime`, closing the old state unless a handle still holds it. A
   finalizer that calls a method of the context meanwhile is refused. Then clear the bookkeeping that described the old state's
   contents (`js_callbacks_`, `js_userdata_`, `js_error_registry_`,
   `registered_classes_`).
7. **Replay** the context-level configuration onto the new state, in the
   constructor's order: search paths, callbacks, print handler.
   A step that fails does not stop the ones after it, and the first failure is
   what `reset()` throws. The old state is gone by then, and stopping part way
   left a context whose scripts printed to the real stdout.

What is replayed versus what must be re-applied:

| Replayed automatically | Not replayed (rebind after reset) |
|---|---|
| Constructor callbacks object | `set_global` |
| Print handler (option or `set_print_handler`) | `set_userdata` |
| `allowBytecode` guard | `set_metatable` |
| `add_search_path` paths | `register_module` |
| Libraries, `maxMemory`, `maxInstructions` | `register_class` |
| Type converters (JS-side, never touched) | |
| `add_searcher` searchers, shared tables | |
| `gc()` mode and parameters | a stopped collector |

### Design Decisions

**The retired state is not closed — it is orphaned.** Every handle that crossed
the boundary (`LuaFunctionData`, `LuaThreadData`, `LuaUserdataData`,
`LuaTableRefData`) holds a `shared_ptr<LuaRuntime>`, so the old state stays open
for exactly as long as some handle can still reach it. Closing it out from under
them would dangle both their registry refs and the raw `lua_State*` their unref
deleters captured (`MakeRegistryOwner` resolves the runtime from the main
state's extra space — a use-after-free on a closed state). With no outstanding
handles, the old runtime is destroyed synchronously inside `reset()`, which is
the common case and the one the feature exists for.

This is why the FEATURE-HISTORY.md sketch's `LuaRuntime::Reset()` (close + recreate
in place) was **not** implemented: it would hand every ref-holding wrapper a
dangling state with no way to detect it.

**Stale handles are invalidated, not silently repointed.** `alive_` is flipped
and re-minted, so pre-reset function handles and table Proxies throw. Coroutines
and opaque userdata are covered by the existing `data->runtime.get() ==
runtime_.get()` identity checks in `resume()`, `release()`, and the
`NapiToCoreImpl` round-trip markers — after the swap those simply stop matching,
so a pre-reset value is treated as foreign rather than indexing an unrelated
slot in the new registry.

**Reentrancy is rejected, not deferred.** `reset()` from inside a host callback
could in principle be queued and applied once the Lua call unwinds, but the
callback's own return value would then be pushed onto a state that no longer
exists. Failing loudly at the call site is both simpler and easier to diagnose.

**Id counters stay monotonic across a reset.** `next_userdata_id_`,
`next_js_callback_id_`, and friends are deliberately *not* rewound: a name or
`ref_id` minted before the reset must never collide with one minted after, since
the old runtime may still be alive and its GC callbacks reference those names.

**Search paths are replayed but modules are not.** A search path is a plain
string with no Lua-side identity, so replaying it is free. `register_module`,
`register_class`, `set_metatable`, and `set_userdata` all mint generated
host-function names bound to objects in the old state; replaying them would mean
rebuilding that graph, so they are documented as the caller's job instead.

---

## Environment Tables (July 2026)

### Overview

`create_environment()` builds a Lua table intended as a script's global namespace, and `execute_script_in(env, script)` runs a chunk with that table installed as its `_ENV`. Since Lua 5.2, a chunk's free variables are sugar for fields of the `_ENV` upvalue — `print(x)` compiles to `_ENV.print(_ENV.x)` — so swapping upvalue 1 of a freshly loaded chunk redirects every global read and write into the environment table. This gives per-script permission levels within a single context, where the `libraries` option only gives one level per context.

The environment is returned as an ordinary `LuaTableHandle`, not a distinct opaque type: an environment *is* a table, and the whole handle surface (`get`, `set`, `pairs`, `release`) is exactly what a caller wants for seeding helpers and reading back what a script defined.

### Architecture

**Core layer:**
- `CreateEnvironment(whitelist, inherit)`: Creates a table inside a `RunProtected` frame, seeds it by reading each whitelisted name from `_G` with `lua_gettable` (metamethod-capable) and storing it with `lua_rawset`, optionally attaches a metatable whose `__index` is the globals table, then `luaL_ref`s the result and returns the registry reference. The whole build is in one protected frame: the table and metatable allocations can hit an exhausted `maxMemory` (M5) and a whitelist read can fire a hostile `__index` on `_G` (M4). On any failure the pcall unwinds the half-built table, so nothing needs a `StackGuard` — nothing is committed until `luaL_ref` succeeds.
- `ExecuteScriptInEnvironment(env_ref, script)`: `luaL_loadbuffer`s the chunk (size-aware, same as `ExecuteScript`), pushes the environment from the registry, and installs it with `lua_setupvalue(L_, -2, 1)`. Then the same `CallAndCollect` tail as `ExecuteScript` (`ProtectedCall`, error capture, result conversion), so instruction limits, memory limits, tracebacks, and structured JS-error round-tripping all apply unchanged.

**N-API layer:**
- `CreateEnvironment`: Validates the options object (`whitelist` must be an array of strings; `inherit` is coerced to boolean), calls the core, and wraps the ref with the existing `CreateTableHandle` — so environments get the table-handle methods, the `_tableRef` round-trip marker, and the finalizer-owned `LuaTableRefData` for free.
- `ExecuteScriptIn`: Resolves the first argument through `TableRefDataFrom`, a small accessor that reads the `_tableRef` External off either a table handle or a metatabled-table Proxy (the Proxy's `has`/`get` traps answer for that key explicitly), then applies the standard guards — busy check, runtime-identity check, released-handle check — before delegating to the core.

### Design Decisions

**An environment is a table handle, not a new opaque type.** The original plan called for an opaque `LuaEnvironment`. Reusing the table-reference machinery is strictly more useful and adds no code: seeding an environment with a host helper is `env.set('log', fn)`, inspecting what a sandboxed script left behind is `env.pairs()`, and lifecycle is the `release()` that already exists (both `env.release()` and `lua.release(env)`). `LuaEnvironment` is declared as an interface extending `LuaTableHandle` purely for documentation.

**Any table reference is accepted as an environment.** `execute_script_in` takes anything carrying a live `_tableRef` from this context — including a `create_table()` handle or a `get_global_ref()` reference. There is no reason to reject them: an environment is only "the table a chunk resolves globals against", and running a chunk against an existing config table is a legitimate use.

**Whitelisted globals are copied by value, not deep-copied.** `env.math` is the very table `_G.math` names. Deep-copying would be expensive, would break identity comparisons, and would silently diverge from a library the host later patches. The sharing hazard (a sandboxed script doing `math.floor = nil` affects everyone) is documented rather than engineered around, because the caller is better placed to decide whether to hand out private copies.

**`inherit` uses `__index` only, never `__newindex`.** Reads fall through to `_G`; writes have no metamethod to follow, so an assignment always lands in the environment and shadows the global instead of overwriting it. That asymmetry is the useful one: `inherit: true` becomes "scope this script's globals" without becoming an escape hatch. It also means `__index` is a live link — a global added to `_G` after the environment was built is visible through it, unlike the whitelist's one-time copy.

**A missing whitelist entry is skipped, not an error.** `env[name] = nil` stores nothing, so whitelisting a name that is unset in `_G` (a library that wasn't loaded, say) yields an environment simply lacking it. Erroring would make a whitelist shared across contexts with different `libraries` presets unusable.

**No extra restriction beyond the namespace.** `ExecuteScriptInEnvironment` deliberately mirrors `ExecuteScript`, including its use of `luaL_loadbuffer` in default (`"bt"`) mode. An environment restricts which globals a chunk can name; it is not a second implementation of the sandbox. Resource exhaustion stays the job of `maxMemory` / `maxInstructions`, and keeping a dangerous library out of the state entirely stays the job of the `libraries` preset — a library that was never loaded cannot be whitelisted by mistake.

---

## Execution Timeout (Wall Clock) — `timeout` (July 2026)

### Overview

`timeout` caps the real elapsed time a single execution may run, in milliseconds, aborting it with `"execution timeout"`. It is the intuitive counterpart to `maxInstructions`: instruction counts are deterministic and reproducible, wall time is what a user actually has an opinion about. Both may be set, and whichever is reached first aborts the script.

### Architecture

**Core layer:**
- `RuntimeConfig::timeout_ms`, mirrored into `timeout_ms_`, with `deadline_` (a `steady_clock::time_point`) holding the instant the current execution must finish by. `SetTimeout(ms)` writes both the member and the config (so `reset()` inherits it) and re-runs `InstallExecutionHook()`.
- `BeginExecutionBudget()` — new helper — clears `instruction_count_` and, when a timeout is set, stamps `deadline_ = now() + timeout_ms_`. The three sites that previously reset the instruction tally by hand (`ProtectedCall`, `ResumeCoroutine`, `ResumeAsyncStep`) now call it, so the two budgets can't drift apart.
- `InstallExecutionHook()` installs `LUA_MASKCOUNT` when *either* limit is set; with a timeout alone the interval is 1000 instructions.
- `ExecutionHook` checks the deadline in the same count-event branch as cancellation and the instruction budget.

**N-API layer:** the `LuaContext` constructor reads `options.timeout` (non-negative number, milliseconds) alongside `maxMemory` / `maxInstructions` and routes into the `RuntimeConfig` branch. `info()` reports it.

### Design Decisions

**One helper resets both budgets.** The instruction tally was reset at three call sites by direct assignment. Adding a second, parallel reset at each would have been three chances to update one and forget the other — a bug that shows up as a timeout that silently never fires from coroutines. `BeginExecutionBudget()` makes "start one execution" a single named operation, and the new limit inherits every existing entry point for free.

**Per-execution-call, matching `maxInstructions`.** The deadline resets at each entry point rather than bounding a context's lifetime. That keeps one rule to document for both limits, and it makes the interaction with `execute_async` sane: time spent suspended awaiting a JS Promise is not charged to the script, because each resume starts a fresh deadline. A whole-session budget would need a different mechanism and is a different feature.

**`steady_clock`, not `system_clock`.** A monotonic clock means an NTP correction or a user changing the system time mid-script cannot shorten a deadline (aborting valid work) or extend it indefinitely.

**Checked only on the count event, alongside the other budget checks.** The timeout could also be checked on line/call events when a debug hook happens to be installed, which would tighten granularity — but then timeout precision would depend on whether someone attached a profiler. The count hook is the feature's own mechanism; the interval is 1000 instructions when a timeout is the only reason for the hook, which is frequent enough for millisecond-scale deadlines without the clock read mattering.

**The hook-driven limitation is documented, not worked around.** Because the deadline is only examined between VM instructions, a single long-running C call — a huge `string.rep`, a blocking host callback — is not interrupted. Interrupting those would need a watchdog thread that can't safely touch the `lua_State`, or signal-based interruption; both are out of proportion to a Tier 3 convenience over an existing limit that already prevents true hangs.

**Raised once as an ordinary Lua error, then enforced.** A script's own `pcall` can observe the timeout, or the instruction limit, or a cancel, and return what it has. The budget is not refreshed by being caught: at the next count event the run is stopped the way `abort()` stops one, raised again at every instruction until the outermost call has unwound (`EnforceLimits`, `RaiseIfStopping`; December 2026). Until then each event raised one more catchable error, and `while true do pcall(f) end` needed fewer instructions than an interval to carry on, so it ran forever.

**Three routes around the count hook are closed.** The hook counts per coroutine, so a script nesting short-lived coroutines reached no event at all: `coroutine.create` and `coroutine.wrap` check the limits themselves. Lua runs an `xpcall` handler inside the hook that raised, where no further hook fires, so a handler that loops could not be stopped: the innermost `xpcall`'s handler is replaced before the raise (`DisarmMessageHandler`), unless it is `debug.traceback`. And a coroutine that carries its own copy of the hook is armed when the error is raised in it. A `__gc` finalizer that never returns stays out of reach: Lua disables hooks for the whole of it.

---

## Debug Hooks — `set_hook()` (July 2026)

### Overview

`set_hook(callback, options)` installs a `lua_sethook` hook that reports execution events to a JS callback: `'line'` per source line, `'call'` / `'tail call'` on function entry, `'return'` on exit, and `'count'` every N VM instructions. `remove_hook()` takes it back off. The callback receives `(event, line, name)`.

The interesting part is not the hook itself but the fact that `lua_sethook` was already taken: instruction limits and `cancel()` have used it since Tier 1. Lua allows exactly **one** hook function, one mask, and one count interval per state, so this feature had to merge into that installation rather than sit beside it.

### Architecture

**Core layer:**
- `SetDebugHook(cb, mask, count_interval)` / `RemoveDebugHook()` store the callback (behind a `shared_ptr`) plus the requested mask and interval, then re-run `InstallExecutionHook()`.
- `InstallExecutionHook()` is now the single install point for both consumers. It ORs the debug mask with `LUA_MASKCOUNT` (if `maxInstructions` is set), picks the *finer* of the two count intervals, drops a `LUA_MASKCOUNT` with no positive interval, and records the chosen interval in `instruction_hook_interval_` — the value each firing represents.
- `ExecutionHook` (formerly `InstructionCountHook`) is the one hook function. On a count event it runs the cancel check and the instruction budget first — both may `luaL_error`, and neither has non-trivial C++ locals live when it does — then calls `DispatchDebugHook`.
- `DispatchDebugHook` maps `ar->event` to a name, tallies count firings up to the caller's requested granularity, calls `lua_getinfo(L, "nl", ar)`, and invokes the callback. It never raises.

**N-API layer:** `SetHook` validates the callback and options, builds the `LUA_MASK*` bits, and installs a lambda that calls the stored `Napi::FunctionReference` inside a `HandleScope`. `RemoveHook` clears both sides. `InstallDebugHook` is shared with `Reset()`, which re-arms the hook on the replacement state; `DetachRuntimeHandlers` removes it from the outgoing one.

### Design Decisions

**One hook function, masks OR'd, finer interval wins.** Lua permits a single hook per state, so a naive `lua_sethook` for debugging would silently disable `maxInstructions` and `cancel()` — turning on a profiler would turn off the sandbox. Instead both consumers share one installation. When both want the count event the finer interval is installed and each tallies to its own granularity: the instruction budget adds `instruction_hook_interval_` per firing, and the debug dispatch accumulates into `debug_count_tally_` until the caller's interval is reached. So `{ count: 7 }` alongside `maxInstructions: 200000` gives the caller an event every 7 instructions *and* an accurate budget.

**`debug.sethook` is refused while the host uses the hook.** It is the same one hook, so a script with the `debug` library could remove `maxInstructions` and `timeout` with one call, or replace the host's tracing. The library's function is wrapped (`LuaSetHook`): it raises an error while the host has anything installed and behaves as in stock Lua otherwise.

**Budget checks run before the debug dispatch, and the dispatch never raises.** The safety consumers can `luaL_error`, which longjmps past C++ destructors — the H1 hazard the code reviews track. They run first, while the only locals are a pointer and a `size_t`. The debug dispatch runs afterwards and holds a `shared_ptr`, two `std::string`s and N-API handles, so it is written to never raise: `lua_getinfo` is called with `"nl"` (neither pushes to the stack, so it cannot error), and everything the callback might throw is caught.

**The callback lives behind a `shared_ptr`, copied before dispatch.** "Trace until X, then stop" means calling `remove_hook()` *from inside the hook* — which would destroy the `std::function` currently executing. Copying the shared owner before the call keeps it alive for the duration; the same protection covers a hook that replaces itself with `set_hook()`. A bare `std::function` copy would usually be small-buffer-optimized, but "usually" is not a guarantee the core can make about a caller's callback.

**A throwing callback is swallowed, not converted to a Lua error.** Raising from the dispatch would longjmp over the live locals described above. Turning it into a script error would also make the hook a control channel — a diagnostic that can abort the program it is observing. Contained-and-continue matches the output handler's precedent. Stopping a script from the hook is `abort()`'s job (below), which is a request the callback makes rather than an exception it throws.

**Cancellation and the instruction budget stay tied to the count event.** They could plausibly be checked on line events too, which would make `cancel()` more responsive whenever a line hook happens to be installed. That was deliberately not done: cancellation semantics should not depend on whether someone attached a profiler.

**No JS dispatch on a worker thread.** A hook fires wherever Lua runs, including the worker thread of `execute_script_async`, where calling into JavaScript is illegal. `DispatchDebugHook` returns early under `async_mode_`, the same rule the userdata / host-function GC callbacks and the output handler follow. Documented rather than papered over: worker-thread async is simply not traced.

**`lua_getinfo` fetches `"nl"`, not the plan's `"nSl"`.** The reported tuple is `(event, line, name)`, so the `"S"` source fields would be gathered and discarded on every line event — the hottest path in the feature.

**The hook is replayed by `reset()` and removed by `DetachRuntimeHandlers`.** It is a JS callback plus a mask and interval, exactly like the print handler, so replaying it costs one call. Removing it on teardown matters more: `lua_close` fires `__gc` metamethods, which run Lua code, which would fire a line hook into a context that is being destroyed.

---

## State Introspection — `info()` (July 2026)

### Overview

`info()` returns a plain object describing the context: the Lua version it runs (`version`, `release`, `versionNumber`), the memory it currently holds (`memoryBytes`, `memoryKB`), the limits it was created with (`memoryLimit`, `maxInstructions`), the standard libraries loaded into it (`libraries`), and — since August 2026 — how many JS values the binding is holding on its behalf (`bindingRefs`). It is the "what is this context, and how close is it to its limits" snapshot that memory monitoring and bug reports need.

### Architecture

**Core layer:** three static accessors — `GetVersion()` (`LUA_VERSION`), `GetRelease()` (`LUA_RELEASE`), `GetVersionNumber()` (`LUA_VERSION_NUM`). Everything else `info()` reports already existed: `GetMemoryUsage()`, `GetMemoryLimit()`, `GetMaxInstructions()`, and `GetConfig().libraries`.

**N-API layer:** `LuaContext::Info` assembles the object from those accessors behind the same `RejectIfBusy` guard `get_memory_usage()` uses — a worker thread mutates the allocator counter during async execution, so reading it concurrently would be a data race. No Lua API call is made at all.

### Design Decisions

**`memoryKB` is derived from `memoryBytes`, not read from `gc('count')`.** The plan offered either source. Deriving means the two memory fields can never disagree with each other or with `get_memory_usage()` — they are one counter presented in two units. Lua's own `LUA_GCCOUNT` is a separate accounting of the same heap and would drift from `get_memory_usage()` in ways a reader of a single snapshot could not explain. `gc('count')` remains available for the Lua-side view.

**Version accessors are static.** They are compile-time constants of the linked Lua, not per-state properties, so they are answerable without a `lua_State` — the same reasoning that made `GetCoroutineStatus` static in CR-1. The plan wrote `GetVersion() const`; static is the more honest signature and still callable through an instance.

**`info()` performs no Lua call, so it cannot fail or perturb the state.** That is what makes it safe to poll on a monitoring timer: no allocation, no collection, no metamethod, no chance of an `LUA_ERRMEM` mid-snapshot. Reading the version through `lua_getglobal(L, "_VERSION")` instead would have given a script the ability to lie about it — `_VERSION` is a writable global — and would have needed a protected frame.

**Reported fields go beyond the plan's two.** The plan's example showed `{ version, memoryKB }`, both of which duplicate existing API (`get_memory_usage()` and a build constant). The limits and library list are what make the memory number actionable — a `memoryBytes` with no `memoryLimit` beside it cannot answer "how close am I?" — and all four come from getters the runtime already exposes, so the cost is a few `Set` calls.

**`libraries` reflects the resolved names, not the preset.** `RuntimeConfig` keeps the library list verbatim, and presets are expanded at construction, so `'safe'` reads back as the seven names it opened. That is what a diagnostic wants: the actual reachable surface, not the label someone passed.

### `bindingRefs` — the other side of the memory number (August 2026)

`memoryBytes` measures the **Lua** heap. `bindingRefs` measures the other side: the JS values the addon retains as `Napi::Reference`s so Lua can reach them — host callbacks, userdata wrappers, the type converters, `require` searchers, class property accessors, the redirection handlers, and the staged-error registry. Thirteen counts plus a `total`, each counting *entries* rather than references (a class property with a getter and a setter is one entry), with `total` summed natively for the same reason `memoryKB` is divided natively: the parts and the whole cannot disagree.

The practical reading: **a context whose `bindingRefs.total` climbs while `memoryBytes` stays flat is leaking on the JS side**, which no other number here would show.

**Why it ships rather than living behind a debug build.** It was added to make a search possible — `tools/binding-balance` had nothing to read, so roughly half the addon's retained memory was unmeasurable by any instrument, on a platform where LeakSanitizer does not exist. A debug-only counter would have left the *released* binary — the configuration users actually run — exactly as unmeasurable as before. `CORRECTNESS.md` §15.10 records the decision and the search's result.

**The counters are diagnostics, not a contract.** The set of containers reflects how the binding is currently built and may change with it. What is stable is the intent, and it is enforced: `surface-census`'s census F derives every member that transitively retains a JS value and requires each to carry a declared lifetime policy, so a container added to the product without one turns the suite red.

---

## Shared State Between Contexts (July 2026)

### Overview

`lua_native.createSharedTable(initial)` returns a `SharedTable`: a JavaScript object plus a subscriber list. Contexts subscribe through the `shared` init option (`{ shared: { settings: sharedTable } }`), which publishes the value as that global. `set(key, value)` updates the object and immediately re-pushes it to every subscriber; `sync()` re-pushes after a direct mutation.

Lua states cannot share memory — two `lua_State*`s have no common heap, and there is no cross-state reference a table could live in. So this is not shared memory but **synchronized copies**: one authoritative JS-side value, pushed into each state's global namespace. That framing is what the whole design follows from, and the docs say it plainly rather than maintaining an illusion.

### Architecture

**Core layer:** unchanged. Each `LuaRuntime` remains fully independent — nothing about sharing reaches below the binding layer.

**N-API layer:**
- `SharedTable` (`Napi::ObjectWrap`): holds `value_` (a strong `Napi::ObjectReference` to the shared object) and `subscribers_` — a vector of (weak `Napi::ObjectReference` to a context's JS wrapper, global name).
- `Subscribe(context, name)` pushes the value, *then* records the subscriber, so a context whose initial push failed is never left in the list.
- `PushValue(context, name, value)` calls the target context's own public `set_global` through JS rather than reaching into `LuaContext` internals.
- `Propagate()` snapshots the live subscribers, prunes collected ones, then pushes to each; failures are collected and thrown as one aggregate error afterwards.
- `AddonData` (instance data) holds persistent references to both class constructors. The `SharedTable` constructor is deliberately *not* exported — `createSharedTable` is the only way to mint one, which makes `InstanceOf` against the stored constructor a sound identity check for `shared` entries.
- `LuaContext`'s constructor parses `shared` last (subscribing pushes through this context's own `set_global`, which needs the runtime, handlers and converters all in place) and retains each SharedTable in `shared_tables_` so `Reset()` can re-publish.

### Design Decisions

**Propagation reuses the target context's `set_global`, called through JS.** `PushValue` does `context.Get("set_global").Call(...)` instead of calling a C++ method. One extra JS hop buys a shared value exactly the same treatment as any other JS value crossing into that state: registered type converters, nested-callback materialization, the async busy guard, and the protected write that turns an OOM into a catchable error. Reaching into `LuaContext` directly would mean duplicating (and then maintaining) all of it.

**Subscribers are weak references; the context's reference to the SharedTable is strong.** A SharedTable must not keep a context alive — that would turn a module-level shared config into a leak of every context that ever used it. The reverse direction is strong, because the subscription is context configuration and a SharedTable is a small JS object. Weak one way, strong the other: no cycle, and a collected context is pruned at the next propagation.

**Propagation snapshots the subscriber list before pushing.** A push runs user JS (a type converter, a `__newindex` host callback on the target global), which can construct another context that subscribes to the same table — mutating `subscribers_` mid-iteration. Snapshotting the targets first (and pruning in the same pass, before any JS runs) makes that reentrancy harmless.

**A failed push is aggregated, not fatal to the rest.** If one subscriber is busy with an async operation, its `set_global` throws. Aborting there would leave the remaining contexts silently un-updated, which is worse than the failure itself. Every context is attempted, then one error names the ones that failed and says the JS value was still updated and `sync()` retries. The alternative — skipping busy contexts silently — would let contexts drift apart with no signal.

**The initial object is held, not deep-copied.** The original plan called for a deep copy on construction. But `sync()` only earns its place if the object can be mutated outside `set()`, and the natural way to do that is to mutate the object you passed in (or a nested one from `get()`). Copying would break exactly that workflow while preventing nothing — a caller can reach the state through `get()` regardless.

**Whole-value pushes, not per-key.** `set('n', 1)` re-pushes the entire table rather than issuing a targeted `set_global('settings.n', 1)`. The dotted-path form would be cheaper but silently wrong for a key containing a dot, and it would fail if a script replaced the global with a non-table. Whole-value is predictable and self-healing — it restores the global no matter what the script did to it. The cost on large tables is real and documented.

**`reset()` re-publishes shared globals.** Everything else `reset()` declines to replay (modules, classes, metatables, userdata) is bound to Lua-side objects that die with the state. A shared table's value lives in JS, so replaying it is just another push — and leaving it out would silently break sharing until the next `set()`. The subscription itself needs nothing: the SharedTable's weak reference is to the JS wrapper, which `reset()` does not replace.

**Passing a SharedTable directly as `shared` is rejected.** `{ shared: sharedTable }` (instead of `{ shared: { name: sharedTable } }`) is a plausible mistake, and a SharedTable has no own enumerable keys — so it would subscribe nothing, silently. The constructor detects that shape and names the error.

---

## Interop Completeness (July 2026)

The five items below closed the last of the interop gaps tracked in
`BRIDGE-COMPARISON.md`. They are small and independent, and each removes a
place where the API forced a round-trip through `execute_script`.

### Calling a Lua global by name — `call()` (F2)

`lua.call('greet', 'world')` invokes a Lua function by global name, accepting a
dotted path (`lua.call('handlers.on.tick', 21)`) exactly as `get_global` does.

**Architecture:** binding layer only. `LuaContext::Call` resolves the name
through `GetGlobal`/`GetGlobalPath`, checks that the result is a
`LuaFunctionRef`, and hands it to the existing `CallFunction`.

**Why not just `get_global(name)(...)`?** That is the documented workaround, and
it works — but `get_global` on a function mints a JS wrapper backed by its own
Lua registry slot, freed only when the wrapper is collected. In a per-frame or
per-request call loop that is one wrapper and one registry slot per iteration.
`call()` keeps the function a core `LuaFunctionRef` that is used and dropped, so
the steady state is flat.

**A callable table is not accepted.** A table with `__call` arrives as a
`LuaTableRef`, not a function ref, and calling it would need a different core
entry point. Rather than silently handling one and not the other, `call()`
requires a genuine function and says so; `get_global` still returns the Proxy for
the callable-table case.

### Metatables on non-global tables (F1)

`set_metatable` now takes either a global name or a live table reference — a
`create_table()` / `get_global_ref()` / `create_environment()` handle, or the
Proxy a metatabled table round-trips as.

**Architecture:** `LuaRuntime::SetTableRefMetatable(registry_ref, entries)`
mirrors `SetGlobalMetatable` minus the global lookup — the target comes out of
the registry with a `lua_rawgeti`, which cannot run a metamethod and cannot
allocate. Everything after it stays inside the same `RunProtected` frame. The
binding layer resolves the target first and then runs the *same* entry-building,
deferred-registration and rollback path for both forms.

**A metatable that is a table reference is attached itself** (December 2026):
`SetGlobalMetatableRef` and `SetTableRefMetatableRef` take a second registry
reference and build nothing, so tables can share a metatable and a later change to
it shows. Until then the definition was always read as a JavaScript object, and a
handle's own properties are its methods, so the metatable got `get`, `set` and the
rest while the table's `__index` was ignored.

**The target is resolved before any callback name is minted.** The global form
can only validate its target inside the core call (after every entry has been
converted), so a bad name discards the whole build — that is what the
`JsCallbackCollectorScope` is there to sweep. The reference form can check
identity and released-ness up front, so a bad handle is rejected without minting
anything at all.

**A metatable on a handle is a metatable on the table.** The handle's own
`get`/`set` go through `lua_gettable`/`lua_settable`, so they trigger
`__index`/`__newindex` like any Lua access — `t.get('missing')` returns what
`__index` says. That is the point: the handle is a view of a Lua table, not a
JS-side dictionary.

### Coroutines as iterators, and from an existing function (A4)

A coroutine object is now iterable: `for (const v of coro)` drives it, one
iteration per `yield`. `create_coroutine` also accepts a `LuaFunction` the JS
side already holds, not only a script string that returns one.

**Architecture:** `CreateCoroutineObject` is the single place a coroutine object
is built (both `create_coroutine` and `CoreToNapi`'s thread branch go through
it), and it attaches a `[Symbol.iterator]` factory carrying a
`LuaContextBinding` — the `context` + `contextAlive` pair the `*Data` structs
use, so a callback surviving its context fails cleanly. Each factory call mints a
`LuaCoroIterState` holding the coroutine object and delegating to
`ResumeCoroutineObject`, the body of `resume()` factored out so both paths drive
a coroutine identically. `create_coroutine`'s function form reads the
`__luaFnOwner` External off the wrapper and *copies* the `LuaFunctionRef`, which
shares the registry slot's ownership rather than minting a second owner for it.

**A yield is an iteration step; the final `return` is not.** It arrives with
`done: true`, which `for..of` discards — the JS generator contract, and the right
reading of Lua's own distinction between yielding and returning.

**An exhausted coroutine iterates empty rather than raising.** `next()` checks
`GetCoroutineStatus` before resuming, so a second loop over a dead coroutine
yields nothing instead of surfacing Lua's "cannot resume dead coroutine". A
for..of over a finished sequence should be empty, not an exception.

**Each `[Symbol.iterator]()` is a cursor, not a copy.** There is one Lua thread;
two cursors over it interleave, and a loop that `break`s leaves the coroutine
suspended where it stopped so a later loop resumes from there. Snapshotting was
never an option — a coroutine has no copy operation — so the semantics are
stated rather than hidden.

**~~`for await` needs nothing extra.~~** **Superseded August 5, 2026.** True as
far as it went — JS does wrap a sync iterable when `Symbol.asyncIterator` is
absent — but the fallback drives the *synchronous* cursor, which is exactly why
a yield that needed a host Promise could not work. Coroutines now carry
`Symbol.asyncIterator`, stepping through `resume_async`; see "Uniform Async
Doors" below. The same conclusion carries the same supersession note in
`LIMITATIONS.md`'s "Checked and *not* limitations" table.

### Lua → JS type converters (B3)

`register_from_lua_converter(match, convert)` is the mirror of
`register_type_converter`: it rebuilds application types out of the Lua values
that encode them, completing the bidirectional converter registry.

**Architecture:** `CoreToNapi` is now the built-in conversion
(`CoreToNapiBuiltin`) plus a converter pass. Because every recursive conversion
goes through `CoreToNapi`, converters reach values nested inside tables and
arrays, and values arriving as callback arguments — not only top-level results.

**The converter sees the natural conversion result, not the `LuaValue`.** A JS
predicate cannot inspect a `std::variant`, so matching has to happen on
something expressible in JS: a plain object for a Lua table, a Proxy for a
metatabled one. Matching against a Proxy runs the Lua `__index` path, which is
documented rather than prevented — a predicate is free to be defensive.

**The converter's return value is used verbatim.** The JS → Lua direction
re-converts its result because that result still has to *become* a Lua value.
Here it is already a JS value, so re-running the converters would buy nothing and
would let a converter matching its own output loop forever.

**Only object-valued results are offered.** This mirrors the JS → Lua rule that
converters do not see primitives, and it keeps the common path — every number and
string crossing out of Lua — free of a JS call per value.

### Class inheritance (C4)

`register_class(name, { extends: 'Base', ... })` chains method lookup through the
base class and inherits its metamethods.

**Architecture:** the base's name is recorded in the registry under
`_class_parent_<class>`. `ClassIndex` walks that chain when a key is absent from
the class's own method table, and memoizes what it finds back into the derived
class's table — so an inherited method costs one chain walk per class, not one
per call. At registration, the base's metamethods are copied into the derived
metatable; everything the derived class set for itself (its own metamethods and
every reserved key — `__gc`, `__index`, `__newindex`, `__name`, the class marker)
is already present, so "absent here" is all the filtering the copy needs.

**Each class supplies its own `construct`.** The JS class hierarchy already
decides how an instance is built; `extends` only describes how Lua resolves names
on it. Inheriting the constructor would mean a derived class silently
constructing base instances.

**Property access is not inherited.** `readable`/`writable` are per-instance
flags set by the constructor wrapper, not metatable state, so each class states
its own. Making them inherit would have meant a derived class widening its base's
access surface by accident.

**The base must already be registered.** Both the method chain and the metamethod
copy read the base's registry entries, so a forward reference cannot work — and
since a class name cannot be registered twice, requiring the base first makes
cycles impossible by construction. The walk visits at most as many classes as are
registered, which only bounds a registry someone edited from Lua via
`debug.getregistry()`. (It stopped at 32 until December 2026, and a class deeper
than that lost its oldest ancestors' methods and accessors without a word.)

---

## Live References to Nested Tables (July 2026)

### Overview

`LuaTableHandle.get_ref(key)` returns a live handle to the table stored at `key`, where `get(key)` would return a detached deep copy. It is `get_global_ref()` one level down, and it composes: `a.get_ref('b').get_ref('c')` reaches any depth.

### Why it was needed

`ToLuaValue` preserves a table by reference only when it has a metatable; a plain table becomes a deep copy. That policy is deliberate and worth keeping — it is what makes "return a config table to JS" ergonomic — but it left plain *nested* tables unreachable. Concretely, after F1 made `set_metatable` accept a table reference, this was still impossible:

```javascript
lua.execute_script('outer = { inner = { v = 1 } }');
const inner = lua.get_global_ref('outer').get('inner');  // a copy
inner.v = 99;                       // does nothing to Lua
lua.set_metatable(inner, { ... });  // rejected — not a table reference
```

The result was a circularity: **to attach a metatable to a plain nested table from JS you needed a live reference to it, and to get a live reference to it, it needed a metatable.** The only exit was `setmetatable()` in Lua, after which the table was reachable from JS forever.

### Architecture

**Core layer:** `GetTableFieldRef(registry_ref, key)` mirrors `GetGlobalRef` — read the field and `luaL_ref` it in a single `RunProtected` frame, so a raising `__index` (M4) and an OOM in the `lua_gettable`/`luaL_ref` allocation (M5) both surface as caught errors rather than a panic. Returns `variant<int, string>` on the same contract as `GetGlobalRef`: the new ref, or a message when the field is not a table. The message is built after the frame unwinds, so no `std::string` local is live across a possible longjmp (N2).

**N-API layer:** `TableHandleGetRef` validates the key with the existing `NapiToTableKey`, calls the core under a `CallScope` (the read runs `__index`, so it carries the same discipline as `get()`), and wraps the result with `CreateTableHandle` — which moved from private to public so this free function can reach it.

### Design Decisions

**A method on the handle, not dotted paths on `get_global_ref`.** Dotted paths were the obvious alternative and would have matched `set_global` / `get_global` / `call`. Two things decided against it. A dotted string path cannot distinguish `t[1]` from `t["1"]` — a distinction this codebase takes seriously enough to carry a `TableKey` variant and a whole `*Keyed` family of table operations — nor can it address an array element at all. And a handle method composes to arbitrary depth for free, where a path parser would be a second traversal implementation to keep correct. The dotted-path forms elsewhere accept that ambiguity because their keys are conventionally identifiers; a table-reference API should not.

**It throws rather than returning null for a non-table field.** `get_ref` exists to hand back something you can write through, so "the field is a number" is a caller error, not a value. The message mirrors `GetGlobalRef`'s (`field 'n' is not a table (got number)`) including for nil, so a typo'd key reads the same as a wrongly-typed one.

**The returned handle is independent of its parent.** It owns its own registry slot and needs its own `release()`; releasing the parent does not invalidate it. Anything else would mean tracking a parent/child graph in the binding layer to answer a question — "is my ancestor still alive?" — that the registry already answers per-slot.

**The read honors `__index`.** `get_ref` is the reference-returning form of `get`, so it resolves the key the same way. A table reached through an `__index` fallback is a real table and referencing it is well-defined; making `get_ref` raw would have been a second, silently different lookup rule on the same object.

**Not added to the Proxy surface.** A metatabled table's Proxy answers arbitrary keys from Lua, so a `get_ref` trap would shadow any Lua table with a `get_ref` field — a real hazard, unlike the two names the traps already special-case (`_tableRef`, `then`), which are internal or protocol. A Proxy is already a live reference; to descend from one, `set_global` it and take a `get_global_ref`, or reach the nested table from a handle instead.

---

## Sealed Sandbox Preset — `libraries: 'sandbox'` (August 2026)

`'safe'` omits `io`, `os` and `debug` — exactly what it documents — but that is
**not** a sandbox: `base` still carries `dofile`/`loadfile` and `package` still
provides `require` with a writable `package.path`, so untrusted Lua can execute
any readable `.lua` file on the host.

`'sandbox'` is the sealed preset:

```js
const lua = new lua_native.init({}, {
  libraries: 'sandbox',
  maxMemory: 256 * 1024,
  maxInstructions: 1_000_000,
});
```

| | `'all'` | `'safe'` | `'sandbox'` |
|---|---|---|---|
| `io`, `os`, `debug` | ✅ | — | — |
| `package` / `require` | ✅ | ✅ | — |
| `dofile`, `loadfile` | ✅ | ✅ | — (cleared from `base`) |
| bytecode loading | ✅ | ✅ | off by default |
| `base`, `coroutine`, `table`, `string`, `math`, `utf8` | ✅ | ✅ | ✅ |

`dofile` and `loadfile` are cleared after the libraries open, because they live
in `base` and cannot be dropped by omitting a library without also losing
`pairs`, `type` and `tostring`. `allowBytecode` defaults to `false` under this
preset since `string.dump` + `load` would otherwise reach the bytecode loader;
an explicit `allowBytecode: true` still wins. **The seal survives `reset()`** —
it is part of the runtime config, not a constructor-only step.

`'safe'` was deliberately not tightened in place: that would break every caller
using `require` under it. See `LIMITATIONS.md` §1.

---

## Byte-Faithful Strings — `binaryStrings` (August 2026)

Lua strings are **byte** strings; JavaScript strings are UTF-16. By default a
string crossing out of Lua is decoded as UTF-8, so any byte sequence that is not
valid UTF-8 comes back with U+FFFD in place of each bad byte:

```js
lua.execute_script('return string.pack("i4", -2)');
// default        → "\uFFFD\uFFFD\uFFFD\uFFFD"   (bytes lost)
```

With `binaryStrings: true`, every Lua string is a `Uint8Array` of its exact
bytes:

```js
const lua = new lua_native.init({}, { libraries: 'all', binaryStrings: true });
lua.execute_script('return string.pack("i4", -2)');
// → Uint8Array(4) [254, 255, 255, 255]
new TextDecoder().decode(lua.execute_script('return "caf\\xC3\\xA9"'));  // 'café'
```

**Use it for** `string.pack`/`unpack`, compression, crypto, image data, or any
binary protocol. The default path is fine for text and is unchanged.

Notes:

- **All-or-nothing per context.** Returning bytes only when the decode would
  have been lossy would make the return type depend on the data — the failure
  mode that is hardest to write correct code against. Either every string is
  text or every string is bytes.
- **Table keys are unaffected.** A JS property key is a string either way.
- **Values round-trip.** A `Uint8Array` passed back into Lua was already
  converted to a byte string, so `#b` and `string.byte(b, i)` see the original
  bytes.
- The default remains lossy and is ledgered as O1 in
  `tools/diff-oracle/accepted.mjs`. See `LIMITATIONS.md` §2.

---

## Uniform Async Doors — `call_async` / `resume_async` (August 2026)

### Overview

Awaiting a host Promise used to be reachable through exactly one entry point.
`LuaCallHostFunction` gates all Promise handling on `IsAwaitDriverMode()`, and
only `execute_async` ever set it, so `call()`, a held `LuaFunction`, `pcall()`,
`resume()`, `execute_script_in()` and `load_bytecode()` all answered a
Promise-returning callback with *"call it inside execute_async() to await it"*.

That was a **uniformity** gap rather than a capability gap, and it is the shape
the correctness programme kept finding: something that works through one door and
not its siblings looks complete on a feature list and is not. Two doors close it.

### `call_async(nameOrFn, ...args)`

The awaiting counterpart to `call()`. It is `execute_async` with the coroutine
seeded from a function reference instead of a compiled chunk, so the driver, the
M1 guard, `cancel()` and the one-run-per-context rule are the existing ones,
unchanged. `CreateCoroutine(LuaFunctionRef)` already existed (shipped for A4), so
the core needed no change at all.

It closes two things:

- **A capability hole.** A `LuaFunction` held only on the JS side — never stored
  as a global — could not await at all, because the documented workaround
  (re-source the call as script text for `execute_async`) needs a *name*.
- **A cost.** Where the workaround did apply it compiled a fresh chunk per call,
  which is strictly worse than the `get_global` route `call()` was added to
  replace.

### `resume_async(coro, ...args)`

The awaiting counterpart to `resume()`, and the harder half: it drives a thread
the binding does **not** own.

Under `execute_async` the driven coroutine is created for the run and released by
`FinishAsync`. Here it belongs to a coroutine object the caller still holds, so
the binding keeps a *borrowed* pointer (`async_borrowed_`) with `async_co_`
disengaged, roots the coroutine object for the run's duration, and releases
nothing when the run ends. `cancel()` therefore leaves the caller's coroutine
**suspended and resumable** at the point it reached — the same end state breaking
out of a `for..of` loop already produced.

Three consequences worth stating:

- The M1 guard now admits awaits *from this coroutine*, because it is the driven
  thread. A coroutine created inside it still cannot await, and the message says
  so rather than naming `execute_async` alone.
- A plain `coroutine.yield` means something different per door. For
  `execute_async` and `call_async` nothing can resume it and it is an error; for
  `resume_async` it is an ordinary suspension that resolves with the yielded
  values. The core reports **which kind of yield happened**
  (`AsyncStepResult::awaited`) rather than leaving the binding to infer it from
  whether a promise is stashed — an inference that could go stale, and did:
  the stash is written before the core decides whether the thread is the driven
  one, so a *refused* nested await left a promise that the next plain yield was
  misread as.
- `resume_async` resolves with the same `{ status, values, error? }` object
  `resume()` returns, **including for a Lua error**, which it reports in the
  result rather than throwing. Diverging on error handling alone would be the
  same defect this work exists to remove.

`Symbol.asyncIterator` on a coroutine steps through `resume_async`. Before it,
`for await` worked only through JS's sync-iterable fallback — which drove the
*synchronous* cursor, and was precisely why a yield needing a Promise could not
work. `LIMITATIONS.md` recorded that fallback as a "checked and not a
limitation"; it was true, and it was the mechanism of the gap.

### Design Decisions

**One place arms the driver.** `BeginAsyncRun` is the single function every
main-thread async door goes through. Three doors that each armed the driver
themselves is how they would drift apart again.

**Borrowed threads are never released.** `FinishAsync` releases `async_co_` only.
Releasing a caller's coroutine on cancel would free a registry slot the caller
still holds a handle to.

**`AsyncRunSuperseded` asks whether a run is engaged, not whether `async_co_` is.**
It tested `async_co_` directly, which is disengaged for the whole of a borrowed
run — so every settle site reported the run as already superseded and none of
them fired. The symptom was a promise that never settled and a context stuck
busy.

---

## Coroutine Close — `close()` (August 2026)

### Overview

`close(coro)` runs a suspended coroutine's pending to-be-closed variables
(`local x <close> = …`) and marks the thread dead, over `lua_closethread`.
Mirrors Lua's own `coroutine.close`.

Before it existed there was no way to run those handlers from JS at all:
`release()` frees the registry slot without executing anything, and collecting
the thread runs `__gc` but not `__close`.

### Why it mattered more here than in most bridges

Two shipped features conspire to make an abandoned suspended coroutine ordinary
rather than exceptional:

- `MetatableDefinition` **specifically advertises** `__close`, and calls it out
  because "it is easy to assume Lua 5.4+ scoping features stop at the binding".
- The A4 iterator contract deliberately leaves a coroutine suspended when the
  loop `break`s.

So the binding invited you to use `<close>` and provided a normal path that
silently skipped it.

### Design Decisions

**`release()` still does not close.** Folding a close into it would make a "free
this slot" call run arbitrary Lua — and from there JS — re-entrantly, and give it
a way to throw. `release()` is called from teardown paths where neither is
acceptable. The two stay orthogonal, exactly as `coroutine.close` and letting a
thread be collected are orthogonal in Lua.

**Idempotent.** A close is a statement about the end state, so closing an
already-closed, finished or released coroutine succeeds and does nothing — which
is what lets a caller close defensively.

**A failing `__close` still leaves the thread dead**, and the status is updated
before the error is raised: a failed close still closed everything it reached.

**The error a coroutine died of is not raised again.** `resume()` has reported it
by then, so closing a failed coroutine succeeds unless a `__close` handler raises
an error of its own (December 2026).

**A coroutine with live frames is refused** (December 2026), as Lua's own
`coroutine.close` refuses one. `lua_closethread` resets the thread's call stack,
so closing a coroutine from a host function it had called pulled that function's
frame out from under it and corrupted memory.

---

## Class Statics and Property Accessors (August 2026)

### Overview

`register_class` gained the two pieces that separated it from the sol2 /
LuaBridge / kaguya bar its own design was measured against.

**`statics`** — class-level members on the class *table* rather than on
instances: `Player.count()`, `Player.VERSION`. Functions become host-function
closures; other values are converted **once, at registration**, so a static is a
class-level constant rather than a live view of the JS property. `new` is
reserved and rejected.

**`properties`** — named accessors, `{ get?, set? }` per name. This is what makes
a computed property, a validated setter, and a read-only field on an otherwise
writable instance expressible. Reading a set-only property and writing a get-only
one are refused with a message naming the class, rather than silently answering
`nil` or doing nothing.

### Architecture

Accessors are held in the binding (`class_accessors_`), not pushed into Lua.
There is nothing to put in a Lua table but a host-function name, and routing
through one would mean a Lua closure call plus a registry lookup per property
access to reach the same JS function the map holds directly. The property
handlers installed by `InstallRuntimeHandlers` consult them, so `UserdataEntry`
carries its class name — accessors are per-class while `readable`/`writable` are
per-instance.

Precedence is **methods, then accessors, then `readable`/`writable`**. Methods
win because `ClassIndex` resolves the method table before it ever reaches a
property handler. Accessors beat the blanket flags, which is what lets a class
with `readable: false` expose exactly the properties it declares.

### Design Decisions

**Accessors inherit; statics do not.** The rule is the one `extends` already
states — it governs how Lua resolves names *on an instance*. A named accessor is
instance-name resolution, the same question `methods` answers. `readable` /
`writable` are set per instance by the constructor, and statics live on the class
table, which has no metatable and therefore no lookup chain to extend.

**A handle is refused where a definition is wanted** (December 2026). The parts of
a class definition, and `set_userdata`'s `methods`, are read as JavaScript objects.
The own properties of a table handle are its methods, so `statics: handle` put
`get`, `set` and the rest on the class, and `methods: handle` gave a userdata
methods that were the handle's. `RefuseHandle` throws a `TypeError` for a table
handle, a coroutine or a Lua userdata, without reading what it refers to. The Proxy
of a metatabled table is still accepted: its properties are the table's.

**`PropertyAccessDenied` was added to the core**, and the swallow in
`UserdataIndex` / `ClassIndex` narrowed to it. Both used to catch *every* getter
exception and answer `nil` when the object had methods — so a host getter that
genuinely threw was reported as an absent field, and only on objects that
happened to have methods. Named accessors made that unacceptable; the fix
narrowed the swallow to exactly the case its own comment always claimed.

---

## Input Redirection and Virtual Files (August 2026)

### Overview

Two asymmetries left over from E1 and E2.

**`set_read_handler`** routes `io.read` to a JS handler — the input counterpart
to `set_print_handler`, which has redirected output since July 2026 while input
still reached the process's real stdin. A prompting script under a print handler
had its output captured and then blocked on a stdin nothing was writing to.

The handler receives the format as Lua passes it (a string, or a **number** for a
byte count), with the Lua 5.3 `*` prefix stripped so only one spelling is ever
seen. `null` means end-of-input; an empty string is a valid empty line. The `"n"`
format converts to a number or `nil`, matching real `io.read("n")`.

**`set_file_reader`** resolves `dofile` and `loadfile` through a JS callback.
`add_searcher` (E2) already covered `require`; this covers the other two ways Lua
reaches a file. It matters most under `libraries: 'sandbox'`, where both globals
are *cleared* precisely because they reach the real filesystem.

### Design Decisions

**The reader is exclusive, never a fallback.** With a reader installed the real
filesystem is not consulted at all. "The reader, or the disk if the reader
declines" would make the meaning of a path depend on the reader's answer — the
data-dependent-behaviour defect `binaryStrings` also refused to introduce. A
reader that wants disk access can read the disk itself.

**Source only.** Chunks from the reader load in text-only mode, so a reader
cannot hand back bytecode and route around `allowBytecode`.

**The read wrapper falls through; the file overrides are removed.** Clearing the
read handler needs no unwrap step because the installed `io.read` wrapper defers
to the original whenever no handler is set. The file overrides are cleared to
`nil` instead, because under `'sandbox'` that is what they were and there is no
captured original to restore.

**`io.read` only, and only with the `io` library.** There is no base-library
input function to override the way `print` gave output a home, so a bare or
`'sandbox'` state has nothing to redirect. Inventing a non-standard global to
fill the gap would be worse than the gap.

**Both handlers replay across `reset()`**, like the print handler — a sandbox
context that reset would otherwise silently lose its virtual filesystem while
still holding the JS callback.

---

## Chunk Names on Every Source Door (August 2026)

### Overview

`compile()` had a `chunkName` option; the doors that *run* source did not, so a
runtime error from an ordinary `execute_script` read
`[string "local cfg = nil..."]` — the source quoted back at you, which
identifies nothing when the script came from a file, a database row or a user.

`chunkName` now reaches every door that loads Lua source: `execute_script`,
`execute_script_async`, `execute_async`, `execute_script_in`,
`create_coroutine(body)` and `compile`.

### Architecture

The enumeration is derived rather than listed: *every `luaL_loadbuffer` call
reachable from a door that takes a JS string*, which is four core methods —
`ExecuteScript`, `ExecuteScriptInEnvironment`, `CreateCoroutineFromScript` and
`CompileScript`. Each gained an optional `chunk_name`, defaulting to empty,
which means "mirror `luaL_loadstring`: use the source as the display name". The
default is therefore bit-identical to the old behaviour.

Lua's own prefix conventions decide formatting and are the caller's to choose:
`@name` renders as a file (`name:1:`), `=name` renders verbatim, anything else
renders as a source string (`[string "name"]:1:`).

### Design Decisions

**A non-string is rejected, not ignored.** `compile()` read the key leniently
until August 2026 — a mistyped value silently produced the default name. For an
option whose entire purpose is a legible error, failing quietly is the failure
it exists to prevent, so all six doors share one `ParseChunkName` that refuses a
non-string and a non-object options bag.

**The options read happens before `is_busy_` is set** on the worker door. It can
run an accessor — user JS — and a throwing getter must leave the context idle
rather than wedged busy with no worker queued to clear it.

---

## Lazy Table Iteration (August 2026)

### Overview

`pairs()` and `ipairs()` return arrays, so iterating a large table materialized
every value before the first was read. A `LuaTableHandle` is now directly
iterable, and `keys()` returns the key set without converting a single value.

Measured on a 200-entry table of tables: `pairs()` runs 200 value conversions,
a `for...of` that breaks after one runs one, and `keys()` runs none.

### Architecture

**Eager keys, lazy values**, and the split is forced rather than chosen. A
`lua_next` cursor left open across a return into JavaScript makes any mutation
of the table mid-loop undefined in Lua's traversal — the CR-15 F2 hazard, where
a `__gc` finalizer adding a key made a 200-entry table yield 2682 entries — and
arbitrary JS runs between every two steps of a `for...of`. So `TableKeys`
snapshots the key set up front and each step does an independent **raw** read
(`RawGetTableFieldKeyed`), raw so the cursor reports what `pairs()` reports
rather than what an `__index` metamethod would answer.

### Design Decisions

**The observable consequences are documented rather than hidden:** a key added
after iteration begins is not visited, a key deleted before its turn is skipped
rather than yielded as nil, a replaced value yields the new one, releasing the
handle mid-loop ends iteration, and `reset()` mid-loop makes the next step throw
rather than read the retired state. Each call mints an independent cursor.

**Boolean keys are emitted (and addressable).** `pairs()` skipped every key that
was not a string or number, under a rule inherited from the object-conversion
path where a key becomes a property name. `handle.pairs()` emits tuples and
converts the key as a *value*, so the rule never applied; `get`/`set`/`has`/
`get_ref` take booleans too, because a key the caller can see and cannot read
back would be worse than the drop it replaced. Table, function and userdata keys
are still skipped, and `pairs()` says so.

---

## Filesystem Policy — `filesystem: 'deny'` (August 2026)

### Overview

Closing Lua's access to the disk took three calls and a caveat: `set_file_reader`
covered `dofile`/`loadfile`, `add_searcher` covered `require`, and
`package.path` stayed writable from inside the sandbox regardless. One option
now closes every door.

### Architecture

The door list was derived from the source, and was four longer than
`LIMITATIONS.md` §1 had recorded:

| Library | Denied |
|---------|--------|
| `base` | `dofile`, `loadfile` |
| `package` | `searchers[2]` (path), `searchers[3]`/`[4]` (cpath → **native code**), `loadlib`, `searchpath` |
| `io` | `open`, `lines`, `input`, `output`, `tmpfile` |
| `os` | `remove`, `rename`, `tmpname` |

`package.loadlib` and the cpath searchers link an arbitrary shared library into
the process, which is a stronger capability than executing a readable `.lua`
file and was the bound §1 had wrong.

`require` keeps working for `register_module` modules and `add_searcher`
searchers — only the searchers that read the disk are closed. That configuration
had no expression before: `'safe'` reaches the disk and `'sandbox'` has no
`require` at all.

### Design Decisions

**Each door refuses in its own idiom.** `loadfile`, `io.open`, `io.tmpfile`,
`os.remove`, `os.rename`, `loadlib` and `searchpath` return `nil, message`; `dofile`,
`io.lines`, `io.input`, `io.output` and `os.tmpname` raise — the shapes the real
functions use for failure, so a script that already handles a missing file keeps
working.

**`add_search_path` refuses rather than accepting a dead path.** With the path
searchers denied a search path can never be consulted, so appending one would be
accept-and-retain (`LIMITATIONS.md` §8).

**It governs Lua, not the host.** `execute_file`, `compile_file` and a
`set_file_reader` handler keep working — the host asking for a file by name is
the caller's own decision, and a reader re-opens `dofile`/`loadfile` backed by
the host rather than by the disk. Process execution (`os.execute`, `io.popen`)
is not filesystem access and is untouched. The seal is re-applied across
`reset()` and cannot be lifted for the life of the context.

---

## Tables as Maps — `tableAs: 'map'` (August 2026)

### Overview

A Lua table's keys can be numbers, strings and booleans, and `1` is not `"1"`.
A JavaScript object cannot hold that, so `{[1]="int", ["1"]="str"}` arrived as
`{ "1": "int" }` — two entries, one value gone. `tableAs: 'map'` returns a `Map`
instead, turning three of the four Lua→JS key losses in `LIMITATIONS.md` §5 from
losses into representations. What a `Map` cannot hold either, `strictConversion`
refuses.

### Architecture

**The option could not live where it was designed to.** `LuaTable` is a
`std::unordered_map<std::string, LuaPtr>`, so the number key `1` and the string
key `"1"` have already merged, and a boolean key has already been dropped,
before any binding-layer renderer sees a table. Rendering a Map from that would
have produced a faithful-looking container full of already-lossy data.

So the mode changes what the **core** produces: `ToLuaValue` keeps a plain table
by reference — the branch metatabled tables always used — and the binding
materializes the Map by walking the real table with `TablePairs`, whose keys are
typed and byte-exact under `binaryStrings`. `LuaValue::Variant` is unchanged.

The inbound direction is the mirror: a JS `Map` becomes a real Lua table built
with `SetTableFieldKeyed`, which takes typed keys, so the mode round-trips
instead of being one-way.

### Design Decisions

**Every table becomes a Map, including sequences.** `{"a","b"}` arrives as
`Map { 1 => "a", 2 => "b" }`. Making the shape depend on whether the table
*happened* to be a sequence is the data-dependent return type `binaryStrings`
and `strictConversion` both refuse.

**A metatabled table is unaffected** — still a live Proxy in both modes. The
option governs conversion by value, and a metatabled table deliberately is not
converted.

**The default is untouched inbound.** "A Map's keys are stringified, matching
plain-object behaviour" is documented, and a caller relying on it would break.

---

## Debug Introspection (August 2026; writes November 2026)

### Overview

`set_hook` reports *where* execution is. `get_stack()`, `get_locals(level)` and
`get_upvalues(level)`
report what the stack looks like there and what its variables hold — the
difference between building a profiler and building a debugger.

```
frame  : work.lua:3
locals : [ { name: 'n', value: 5 }, { name: 'doubled', value: 10 } ]
```

### Architecture

`lua_getstack` / `lua_getinfo("nSl")` / `lua_getlocal`, plus `lua_getinfo("f")`
/ `lua_getupvalue` for upvalues, and nothing else. Frames carry `level`,
`source`, `shortSource`, `currentLine`, `lineDefined`, `name`, `nameWhat` and
`what`; locals and upvalues carry name, converted value and `index` (Lua's own
slot or upvalue number), so `tableAs` and `binaryStrings` apply.

`GetStack` needs no protected call: `lua_getstack` and `lua_getinfo` read the
activation records and push nothing, so neither allocates and neither can raise.
`GetLocals` does push, so it uses the same stack discipline and protected
conversion as every other read.

### Design Decisions

**Read-only until November 30, 2026; now read and write, still not a stack
API.** The section shipped read-only and said so as a design decision. A
debugger that can show a variable but not edit it is half a debugger, so
`set_local` / `set_upvalue` were added — but `LIMITATIONS.md` §7's "no raw Lua
C API" holds unchanged: JavaScript names a frame by level and a variable by
Lua's own index, and never sees a `lua_State`, a stack slot or a push.

**Writes are probed, then protected.** Each locates the frame *before*
`RunProtected` opens its pcall (on the main state that pcall is itself a frame
and would shift every level by one), probes the index with `lua_getlocal` /
`lua_getupvalue` so a bad one is refused before any value is built, builds the
value on `L_` inside the protected frame, and `lua_xmove`s it to the target
thread. Inside the frame the stack is addressed by negative index only: when the
target is `L_`, a positive index would resolve against the protected frame.

**Only named variables are writable.** A slot Lua names in parentheses is a
compiler temporary (a numeric `for` loop's control state) or a C function's
stack, and a C closure's upvalues are unnamed — a host function keeps its
dispatch name in the first. Writing any of them hands the VM or C code a value
it never put there, so each is a `RangeError` of its own. `_ENV` is a named
upvalue and is writable, though `get_upvalues` does not list it.

**A refused function value is swept.** The value is converted before the core
call, so a function mints a reclaimable callback; a method-level
`JsCallbackCollectorScope` sweeps it when the write is refused.

**Refused only while a worker-thread run holds the state.** `RejectIfBusy` marks
an `execute_script_async` run, where the state belongs to another thread and
reading its stack would be a data race. A hook callback on the main thread is
not that case: the state is ours and Lua has disabled the hook for the duration.

**The thread that reached the host, not the main state** (November 30, 2026).
Lua keeps a call stack per thread and has no public "which thread is running"
query, so every place a host callback is reached from inside Lua records the
`lua_State*` it was invoked on in `debug_thread_`, and the readers walk
`DebugTarget()`. The places are the debug hook, `InvokeHostCallable` (host
functions, metamethods, class and userdata methods), the output, input and
file-reader dispatches, `JsSearcher`, and the userdata property getter and
setter. The record is an RAII bracket that restores the previous value, because
the windows nest: a hook callback can run Lua whose own hook opens an inner one.
Each bracket encloses the callback alone, never the error staging after it,
which allocates — an LUA_ERRMEM longjmp must not skip a live bracket. Before
this, a hook inside a coroutine reported the resumer's frames and none of the
coroutine's locals.

**Addressed by Lua's index, not by name or position** (November 30, 2026). A
shadowed local has the same name twice in one frame, and skipped temporaries
leave gaps, so neither the name nor the array position identifies a variable.
`index` is the `n` Lua itself used, which is what a later write would need.

**`_ENV` is skipped by `get_upvalues`.** Every function that touches a global
captures it, and its value is the global table: reporting it would deep-convert
`_G` on every call. Upvalues Lua leaves unnamed (a C closure's) or names in
parentheses (stripped bytecode) are skipped for the same reason temporaries are.

**An absent frame is a `RangeError`, not an empty array** — "no such frame" and
"a frame with no named locals" are different answers. Compiler temporaries (the
slots Lua names in parentheses) are skipped: bookkeeping, not the caller's
variables. Outside execution the stack is `[]`, which is the honest answer to
"is Lua running right now".

---

## Stopping a Run From Inside It — `abort()` (November 2026)

### Overview

`abort(message?)`, called from a `set_hook` callback or a host function, makes
the run in flight throw an `Error` whose message is exactly `message`. Before it
the only ways to end a synchronous run from inside were `maxInstructions` and
`timeout`: a throwing hook is swallowed by design, and `cancel()` reaches only
the two async families.

### Architecture

The binding builds the `Error`, stages it through `StageJsError` — the
`js_error_registry_` path a throwing host function uses — and hands the
resulting structured error table to `LuaRuntime::RequestAbort`. The core raises
that table, so `LuaErrorToJsValue` finds the original object on the way out: no
position prefix, no traceback, and a JavaScript stack pointing at the call.

Three places raise it, and none of them while C++ locals are live:

- `ExecutionHook`, after `DispatchDebugHook` returns — the hook event that
  called `abort()`.
- `InvokeHostCallable`, after the callable returns — the host function that
  called it. Its result is discarded and the frame raises instead.
- `ExecutionHook`, at the top of **every** later event — the re-raise.

### Design Decisions

**Re-raised until the outermost call has unwound.** A `pcall` in the script
would otherwise catch the error and carry on. `RequestAbort` arms a count hook
at interval 1 on the main state, and on the thread the request came from when
that is a coroutine — which has its own hook, copied at creation or absent — so
the next instruction on either raises again. The coroutine is pinned in the
registry with its previous hook saved; the outermost `ExecutionScope`'s exit
(`OnOutermostExit`) ends the abort, restores that hook and re-installs the main
state's. A coroutine *between* the two that catches the error with `pcall` and
keeps running is not re-armed; `maxInstructions` / `timeout` still bound it.

**The user's hook does not fire while the run unwinds.** The re-raise check is
first in `ExecutionHook`, ahead of the budget and the dispatch.

**A separate method, not `cancel()`.** `cancel()` is reached from outside a run
(a timer, an abort signal) and is a no-op when nothing is in flight, so code
that cancels on a timer need not know whether the run already ended. `abort()`
is called from inside one, so calling it with nothing executing is a mistake,
and it throws. It also carries a message, which `cancel()` cannot.

**Refused inside `execute_async`,** like every synchronous method (`kSyncApi`),
rather than given an occupancy policy of its own. `cancel()` already stops that
run, re-entrantly from a host callback.

**The first request of a run wins**, and a second call returns before staging,
so it leaves no registry entry for nothing to claim.

---

## Browser Target — WebAssembly (November 2026)

The package ships a second target for browsers: the same core and the same Lua
5.5 compiled to WebAssembly with Emscripten, behind the same API. A page writes
`import lua_native from 'lua-native'` and gets it through the `browser`
condition of `package.json`'s `exports` map; Node still gets the native addon
from the same line. [`WASM.md`](WASM.md) is the reference; this section is the
design in brief.

**A second binding, not a recompilation.** The architecture overview above
says the core never includes `<napi.h>` and that the N-API layer could be
replaced with a different binding. This is that: `src/wasm/lua-wasm.{h,cpp}`
is the binding rewritten against Embind's `emscripten::val`, with a thin layer
(`js.{h,cpp}`) standing where `node-addon-api` stands natively and a
JavaScript shell (`shell.js`) for what has to be JavaScript — the class
objects, the handles' finalizers, the Proxy. No N-API is in it, real or
emulated. The core is compiled unchanged.

**Why not emulate N-API.** It was the first plan, and the owner ruled it out:
the browser build should carry nothing whose only job is to imitate Node. The
cost is permanent and was accepted knowingly — two bindings to keep the same —
and it is the reason for the machinery below.

**One rule carries the design: a JavaScript exception never unwinds through a
WASM frame.** Every operation that can run user JavaScript goes through a
function in the shell that catches and returns, and arrives in C++ as an
ordinary exception. Lua's `longjmp` and C++ exceptions are both WASM-native,
on every object including Lua's, because the other mode loses Lua's error
value when it jumps through a C++ frame.

**How the two are kept the same.** Not by sharing code, and not by review.
The existing suite and every instrument run against the WASM binding under
Node, judged against a ledger of differences that may cite only a closed list
(`npm run verify-wasm`); the source invariants are asked of the second binding
under their own ids; and a census requires the public surface — methods,
options, handle methods, exports — to be equal in `types.d.ts`, the native
binding and this one (`binding-parity`). The build that ships is then run in a
browser with a fixed smoke set (`npm run smoke-wasm`).

**What differs** is ten rows in [`WASM.md`](WASM.md), and nothing else is
allowed to. The three a user meets first: bytecode is a `Uint8Array`; a
running script holds its thread, so the two worker doors keep their signatures
and run in a later task on the calling thread; and files are virtual.

**Porting it found defects in the native target**, because every entry point
was read beside its copy: a use-after-free in the table iterator, three in the
async doors, and `timeout: Infinity` ending scripts at once. All are fixed in
both.

---

## Implementation Timeline

| Feature | Complexity | Date |
|---------|------------|------|
| Script execution, data conversion, host functions | Foundation | January 2026 |
| Lua function returns to JS | Moderate | January 2026 |
| Coroutine support | Moderate | January 2026 |
| Expose `get_global` | Low | February 2026 |
| Opaque userdata + passthrough | Moderate | February 2026 |
| Full userdata with properties | High | February 2026 |
| Explicit metatables | Moderate | February 2026 |
| Reference-based tables with Proxy | High | February 2026 |
| File execution | Low | February 2026 |
| Opt-in standard library loading with presets | Low | February 2026 |
| Async execution (Phase 1) | Moderate | February 2026 |
| Module / require integration | Moderate | February 2026 |
| Table reference API | Moderate | February 2026 |
| Memory limits | Low | February 2026 |
| Type-system fidelity (built-in types + converter registry) | Moderate | July 2026 |
| Class / usertype binding (constructor, methods, operators) | High | July 2026 |
| Coroutine-driven async (await JS promises, callbacks, cancel) | High | July 2026 |
| Error fidelity (stack traces, JS Error round-trip, pcall) | Moderate | July 2026 |
| I/O redirection, JS require searcher, bytecode guard | Moderate | July 2026 |
| Reference lifecycle (`release()` for function/coroutine/table refs) | Low | July 2026 |
| Dotted path globals (`set_global`/`get_global` nested field access) | Low | July 2026 |
| Context reset (`reset()` — fresh state, replayed configuration) | Moderate | July 2026 |
| GC control (`gc()` — collect, stop/restart, step, count, mode, params) | Low | July 2026 |
| Environment tables (`create_environment()` / `execute_script_in()`) | Moderate | July 2026 |
| Shared state between contexts (`createSharedTable()` + `shared` option) | Moderate | July 2026 |
| State introspection (`info()` — version, memory, limits, libraries) | Low | July 2026 |
| Debug hooks (`set_hook()` — line/call/return/count tracing) | Moderate | July 2026 |
| Execution timeout (`timeout` — wall-clock limit per execution) | Low | July 2026 |
| Call a Lua global by name (`call()`) | Low | July 2026 |
| Metatables on non-global tables (`set_metatable` on a table reference) | Low | July 2026 |
| Coroutines as iterators, and from an existing `LuaFunction` | Moderate | July 2026 |
| Lua → JS type converters (`register_from_lua_converter()`) | Low | July 2026 |
| Class inheritance (`register_class({ extends })`) | Moderate | July 2026 |
| Live references to nested tables (`LuaTableHandle.get_ref()`) | Low | July 2026 |
| Sealed sandbox preset (`libraries: 'sandbox'`) | Low | August 2026 |
| Byte-faithful strings (`binaryStrings`) | Moderate | August 2026 |
| Class statics and property accessors (`statics` / `properties`) | Moderate | August 2026 |
| Awaiting through every door (`call_async`, `resume_async`, `Symbol.asyncIterator`) | High | August 2026 |
| Coroutine close (`close()` — runs pending `<close>` variables) | Low | August 2026 |
| Input redirection (`set_read_handler`) and virtual files (`set_file_reader`) | Moderate | August 2026 |
| Chunk names on every source door (`chunkName`) | Low | August 2026 |
| Lazy table iteration (`handle[Symbol.iterator]`, `keys()`) | Moderate | August 2026 |
| Filesystem policy (`filesystem: 'deny'`) | Moderate | August 2026 |
| Tables as Maps (`tableAs: 'map'`) | High | August 2026 |
| Read-only debug introspection (`get_stack()` / `get_locals()`) | Moderate | August 2026 |
| Upvalues and variable indices (`get_upvalues()`, `index`) | Low | November 2026 |
| Writing locals and upvalues (`set_local()` / `set_upvalue()`) | Moderate | November 2026 |
| Stopping a synchronous run from inside it (`abort()`) | Moderate | November 2026 |
| Browser target (WebAssembly build, second binding, same API) | High | November 2026 |
