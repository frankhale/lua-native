#pragma once

#include <lua.hpp>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <exception>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <variant>
#include <vector>
#include <map>
#include <memory>
#include <stdexcept>

namespace lua_core {

struct LuaValue;
using LuaPtr = std::shared_ptr<LuaValue>;

// `e.what()` for a message: running out of memory in C++ reads as it does in
// Lua, and not as the name of a C++ class.
const char* FailureText(const std::exception& e) noexcept;

// `text` as the message of an exception, for text a script or a caller can put a
// NUL in. what() is a C string and would end at it, so each is written as the
// bytes C0 80 on the way, which no valid text contains. RestoreNuls undoes it.
std::string EncodeNuls(std::string text);
std::string RestoreNuls(std::string text);

// FailureText with its NULs back, for a caller that keeps the text.
std::string FailureMessage(const std::exception& e);

using LuaArray = std::vector<LuaPtr>;
// Ordered, so that a converted table's keys arrive in one order on every target:
// a hash map's order is the platform's string hash, which is not the same on a
// 64-bit build and a 32-bit one.
using LuaTable = std::map<std::string, LuaPtr>;

// A table key whose Lua type is carried explicitly, so a caller that knows the
// intended type (e.g. the JS `LuaTableHandle` methods, which see whether the
// argument was a JS number or string) can reach an integer key and a genuine
// string key with the same textual form independently — `t[123]` vs `t["123"]`.
// Contrast the plain std::string key overloads, which coerce a numeric-looking
// string to an integer key (used by the Proxy path, where JS property keys are
// always strings and `obj[1]` must address the array part).
// `bool` is last, and the ordering is documented because it is a trap the
// standard defuses rather than one that is absent: with a `bool` alternative
// present, `TableKey k = "text"` would historically have selected `bool` over
// `std::string`. P0608R3 (a C++17 DR, implemented by libc++ and MSVC's STL)
// excludes a boolean conversion from a non-bool source, so the string wins. Do
// not assume that on an older toolchain — every construction site here passes an
// already-typed value, and it should stay that way.
using TableKey = std::variant<std::string, int64_t, double, bool>;

class LuaRuntime;

// How many elements a conversion makes room for before it has read any. The
// length of an array is a number, and one of a Proxy any number at all.
constexpr std::uint32_t kMaxReservedElements = std::uint32_t{1} << 16;

// Throws if an array of `count` elements could not be held however much memory
// there was. Only a 32-bit target has such arrays.
void RequireArrayRoom(std::uint32_t count);

namespace detail {
// Asked every few levels by the conversions that recurse once per level of
// nesting. Null natively, where kMaxDepth alone bounds them; the WASM binding
// sets it, because its frames are on a stack whose size it does not choose.
// Set once, before any context exists.
// NOLINTNEXTLINE(cppcoreguidelines-avoid-non-const-global-variables): see above
inline bool (*stack_headroom)() = nullptr;
// Throws when `depth` is a level that asks and there is no room for more.
void RequireStackHeadroom(int depth);

// Unrefs `ref` from main_state's registry, unless a worker thread is mid-run
// on that state — in which case it defers the unref to a queue drained after
// the worker finishes (H9c). Defined in lua-runtime.cpp, where LuaRuntime is
// complete; the runtime is resolved from main_state's extra space (set in
// InitState), so this reads no registry and takes no Lua lock. Always runs on the main (JS) thread at GC /
// value-destruction time.
void UnrefRegistrySlot(lua_State* main_state, int ref);

// Produces a shared owner whose deleter unrefs `ref` from the registry when the
// last copy is destroyed. Returns null for the no-op refs (LUA_NOREF/LUA_REFNIL)
// so those never touch the registry.
//
// The registry is shared by every thread of a global Lua state, so any thread
// can perform the unref — but the captured state must still be alive when the
// deleter runs. A value can be converted on a *coroutine thread* (e.g. a value
// yielded or errored out of a coroutine), and that thread may be garbage
// collected while a ref taken on it is still held by JS. Capturing it directly
// would leave the deleter dereferencing a freed lua_State. Resolve and capture
// the main thread instead: it stays valid until lua_close. Refs stored on the
// runtime itself must still be dropped before lua_close (see the destructor).
// The LuaRuntime that owns the state a ref was taken on, or nullptr if it
// cannot be determined. Resolves the main thread exactly the way
// MakeRegistryOwner does and reads the same extraspace pointer
// UnrefRegistrySlot reads, so all three agree on what "this ref's runtime"
// means.
//
// **This is what lets a caller ask whether a ref belongs to the state it is
// about to be paired with, without the caller knowing how it got there.** A
// value can reach the binding from a runtime the context no longer holds — the
// retiring state's __gc finalizers run *after* reset() has swapped the member —
// and pairing such a ref with the current runtime aliases one state's registry
// index into another's (CR-17 F1). Deriving the answer from the ref covers
// every conversion path rather than the ones someone remembered to annotate.
LuaRuntime* OwningRuntime(lua_State* L);

// The owning runtime's "state still open" flag, captured while it certainly is.
// Shared, so it stays readable after the LuaRuntime itself is gone.
std::shared_ptr<std::atomic<bool>> StateOpenToken(lua_State* L);

inline std::shared_ptr<void> MakeRegistryOwner(lua_State* L, int ref) {
  if (!L || ref == LUA_NOREF || ref == LUA_REFNIL) return nullptr;
  lua_rawgeti(L, LUA_REGISTRYINDEX, LUA_RIDX_MAINTHREAD);
  lua_State* main_state = lua_tothread(L, -1);
  lua_pop(L, 1);
  if (!main_state) main_state = L;  // defensive: LUA_RIDX_MAINTHREAD is always populated
  // **The token is what makes `close()` survivable, and the sentence above is
  // why it had to exist** (C2, August 7, 2026). "The main thread stays valid
  // until lua_close" was true when `lua_close` ran only from `~LuaRuntime` —
  // which cannot happen while a handle lives, because every handle holds a
  // share of the runtime. `CloseState()` broke that: the state can now end
  // while handles are outstanding, and the first build without this segfaulted
  // (exit 139) the moment one was finalized afterwards — `luaL_unref` into a
  // freed state. The slot died with the state, so the deleter's job is to
  // notice and do nothing.
  const auto token = StateOpenToken(main_state);
  return {nullptr, [main_state, ref, token](void*) {
    if (token && !token->load()) return;
    UnrefRegistrySlot(main_state, ref);
  }};
}
}  // namespace detail

// Holds a reference to a Lua function in the registry.
//
// The registry slot is owned by a shared control block: copies share ownership
// and the slot is unref'd exactly once, when the last copy is destroyed. This
// makes the refs safe to copy freely (e.g. round-tripping through JS) without
// leaking slots or double-unref'ing. `release()` drops this copy's share early.
struct LuaFunctionRef {
  int ref;
  lua_State* L;

  LuaFunctionRef(int r, lua_State* state)
      : ref(r), L(state), owner_(detail::MakeRegistryOwner(state, r)) {}

  LuaFunctionRef(const LuaFunctionRef&) = default;
  LuaFunctionRef& operator=(const LuaFunctionRef&) = default;
  LuaFunctionRef(LuaFunctionRef&&) noexcept = default;
  LuaFunctionRef& operator=(LuaFunctionRef&&) noexcept = default;
  ~LuaFunctionRef() = default;

  void release() {
    owner_.reset();  // unrefs iff this was the last owner
    ref = LUA_NOREF;
    L = nullptr;
  }

 private:
  std::shared_ptr<void> owner_;
};

// Holds a reference to a Lua coroutine thread in the registry. See LuaFunctionRef
// for the shared-ownership semantics.
struct LuaThreadRef {
  int ref;
  lua_State* L;        // Main state
  lua_State* thread;   // The coroutine thread

  LuaThreadRef(int r, lua_State* main_state, lua_State* thread_state)
      : ref(r), L(main_state), thread(thread_state),
        owner_(detail::MakeRegistryOwner(main_state, r)) {}

  LuaThreadRef(const LuaThreadRef&) = default;
  LuaThreadRef& operator=(const LuaThreadRef&) = default;
  LuaThreadRef(LuaThreadRef&&) noexcept = default;
  LuaThreadRef& operator=(LuaThreadRef&&) noexcept = default;
  ~LuaThreadRef() = default;

  void release() {
    owner_.reset();
    ref = LUA_NOREF;
    L = nullptr;
    thread = nullptr;
  }

 private:
  std::shared_ptr<void> owner_;
};

// Holds a reference to userdata.
// For JS-created userdata: ref_id maps to a JS object. registry_ref holds the
// userdata it was read from, or LUA_NOREF if the host built this one.
// For Lua-created userdata (opaque passthrough): ref_id is -1, registry_ref holds
// the Lua registry reference (owned via the shared control block below).
struct LuaUserdataRef {
  int ref_id;           // JS object map key (-1 if opaque/Lua-created)
  int registry_ref;     // Lua registry ref (for opaque/Lua-created passthrough)
  lua_State* L;
  bool opaque;          // true = Lua-created userdata (can't inspect internals)
  bool proxy;           // true = property access enabled (__index/__newindex)
  std::string class_name;  // non-empty => instance bound to a registered class metatable

  LuaUserdataRef(int id, lua_State* state, bool is_opaque = false,
                 int reg_ref = LUA_NOREF, bool is_proxy = false,
                 std::string cls = "")
      : ref_id(id), registry_ref(reg_ref), L(state),
        opaque(is_opaque), proxy(is_proxy), class_name(std::move(cls)),
        owner_(detail::MakeRegistryOwner(state, reg_ref)) {}

  // Ties something of the host's to this value: it is released with the last copy.
  void KeepAlive(std::shared_ptr<void> held) { host_hold_ = std::move(held); }

  LuaUserdataRef(const LuaUserdataRef&) = default;
  LuaUserdataRef& operator=(const LuaUserdataRef&) = default;
  LuaUserdataRef(LuaUserdataRef&&) noexcept = default;
  LuaUserdataRef& operator=(LuaUserdataRef&&) noexcept = default;
  ~LuaUserdataRef() = default;

  void release() {
    owner_.reset();
    registry_ref = LUA_NOREF;
    L = nullptr;
  }

 private:
  std::shared_ptr<void> owner_;
  std::shared_ptr<void> host_hold_;
};

// Holds a reference to a Lua table in the registry (metatabled tables preserved
// as refs). See LuaFunctionRef for the shared-ownership semantics.
struct LuaTableRef {
  int ref;
  lua_State* L;

  LuaTableRef(int r, lua_State* state)
      : ref(r), L(state), owner_(detail::MakeRegistryOwner(state, r)) {}

  LuaTableRef(const LuaTableRef&) = default;
  LuaTableRef& operator=(const LuaTableRef&) = default;
  LuaTableRef(LuaTableRef&&) noexcept = default;
  LuaTableRef& operator=(LuaTableRef&&) noexcept = default;
  ~LuaTableRef() = default;

  void release() {
    owner_.reset();
    ref = LUA_NOREF;
    L = nullptr;
  }

 private:
  std::shared_ptr<void> owner_;
};

struct MemoryAllocator {
  size_t current = 0;
  // 64 bits on every target, like the two execution limits below: a limit is
  // a number the caller chose, not a size of anything in this address space,
  // and `size_t` made the three of them 32 bits wide on a 32-bit target.
  std::uint64_t limit = 0;  // 0 = unlimited
};

struct RuntimeConfig {
  std::vector<std::string> libraries;
  std::uint64_t max_memory = 0;        // 0 = unlimited
  std::uint64_t max_instructions = 0;  // 0 = unlimited (VM instructions per execution)
  std::uint64_t timeout_ms = 0;        // 0 = no wall-clock timeout (per execution)
  // Clear `dofile`/`loadfile` after opening the libraries. They live in `base`,
  // so a caller who wants them gone cannot get there by omitting a library.
  // Set by the `sandbox` preset; see SandboxLibraries.
  bool seal_base_filesystem = false;

  /// Refuse a conversion that would silently lose data, instead of performing it.
  ///
  /// The four losses in `docs/LIMITATIONS.md` §5 that are *silent* — the two
  /// table-key losses on the way out of Lua, and the two nil-in-a-container
  /// losses on the way in — become `std::runtime_error`s naming what would have
  /// been lost. The two entries in §5 that are already loud (a circular
  /// reference, nesting past kMaxDepth) throw regardless, and the BigInt
  /// widening is a type change rather than a loss, so neither is affected.
  ///
  /// **All-or-nothing per context, deliberately** — the rule `binaryStrings`
  /// states and for the same reason: a mode that refused only *some* lossy
  /// conversions would make the behavior depend on the data, which is the defect
  /// class these reviews keep finding. Either every lossy conversion is silent or
  /// every one is refused, and the caller knows which.
  ///
  /// Default false, because turning it on would make previously-working programs
  /// throw. It is an opt-in diagnostic for embedders who would rather find out.
  bool strict_conversion = false;

  /// Whether `os.exit` may end the process. False where there is none to end: it
  /// raises an ordinary error there.
  bool process_exit = true;
};

struct MetatableEntry {
  std::string key;
  bool is_function = false;
  std::string func_name;  // Used when is_function == true
  LuaPtr value;           // Used when is_function == false
};

/// Thrown by a host property handler to mean **"this object does not expose
/// properties"** — as distinct from "the property handler ran and failed".
///
/// The distinction is load-bearing. `UserdataIndex` and `ClassIndex` swallow a
/// refusal to `nil` when the object has methods, because methods are documented
/// to work independently of `readable`. Before this type existed they swallowed
/// *every* getter exception, so a host getter that genuinely threw was reported
/// to Lua as `nil` — indistinguishable from an absent field, and only on objects
/// that happened to have methods. Named property accessors made that
/// unacceptable (a throwing accessor must reach the script), so the swallow was
/// narrowed to exactly the case its comment always claimed.
///
/// Host handlers must therefore throw this type for an access-policy refusal and
/// anything else for a real failure.
class PropertyAccessDenied : public std::runtime_error {
 public:
  using std::runtime_error::runtime_error;
};

/// A Lua error that stands for a JavaScript one, thrown by the operations that
/// report failure as an exception. `id` is the `kJsErrorIdField` the binding
/// stamped on the error value when it raised it.
class RaisedJsError : public std::runtime_error {
 public:
  RaisedJsError(const std::string& message, const std::int64_t error_id)
      : std::runtime_error(message), id(error_id) {}
  std::int64_t id;
};

enum class CoroutineStatus {
  Suspended,
  Running,
  Dead
};

struct CoroutineResult {
  // What the coroutine is *now*, which an `error` does not settle: one refused
  // before it ran (an argument that would not convert) is still Suspended.
  CoroutineStatus status = CoroutineStatus::Dead;
  std::vector<LuaPtr> values;
  std::optional<std::string> error;
};

// Result of one step of the coroutine-driven async executor.
struct AsyncStepResult {
  enum class State { Finished, Awaiting, Error };
  State state = State::Error;  // fail-safe default: treated as an error unless set
  // Return values when Finished; the *yielded* values when Awaiting. Awaiting
  // covers both an awaited host Promise (which yields nothing) and a plain
  // `coroutine.yield`. See ResumeAsyncStep.
  std::vector<LuaPtr> values;
  std::string error;           // message when Error
  // Which kind of yield produced an Awaiting result: true when the host bridge
  // yielded for a Promise, false for a plain `coroutine.yield`.
  //
  // The binding used to infer this from "is a pending promise stashed?", which
  // is a side channel and could go stale: the stash happens in the binding
  // before the core decides whether this thread is the one being driven, so a
  // *refused* await (M1) left a promise behind that the next plain yield was
  // then misread as. Reporting what actually happened removes the inference.
  bool awaited = false;
};

// Names a registered host function so PushLuaValue can materialize it as a Lua
// closure. Lets JS functions nested inside objects/arrays cross into Lua as real
// callables (not as their internal registry-name string).
struct HostFunctionName {
  std::string name;
};

struct LuaValue {
  using Variant = std::variant<
      std::monostate,  // nil
      bool,
      int64_t,
      double,
      std::string,
      LuaArray,
      LuaTable,
      LuaFunctionRef,
      LuaThreadRef,
      LuaUserdataRef,
      LuaTableRef,
      HostFunctionName>;
  Variant value;

  LuaValue() = default;
  explicit LuaValue(Variant v) : value(std::move(v)) {}

  // Convenience factory functions
  static LuaValue nil() { return LuaValue{Variant{std::monostate{}}}; }
  static LuaValue from(bool b) { return LuaValue{Variant{b}}; }
  static LuaValue from(int64_t i) { return LuaValue{Variant{i}}; }
  static LuaValue from(double d) { return LuaValue{Variant{d}}; }
  static LuaValue from(std::string s) { return LuaValue{Variant{std::move(s)}}; }
  static LuaValue from(LuaArray arr) { return LuaValue{Variant{std::move(arr)}}; }
  static LuaValue from(LuaTable tbl) { return LuaValue{Variant{std::move(tbl)}}; }
  static LuaValue from(LuaFunctionRef&& ref) { return LuaValue{Variant{std::move(ref)}}; }
  static LuaValue from(LuaThreadRef&& ref) { return LuaValue{Variant{std::move(ref)}}; }
  static LuaValue from(LuaUserdataRef&& ref) { return LuaValue{Variant{std::move(ref)}}; }
  static LuaValue from(LuaTableRef&& ref) { return LuaValue{Variant{std::move(ref)}}; }
  static LuaValue from(HostFunctionName fn) { return LuaValue{Variant{std::move(fn)}}; }
};

using ScriptResult = std::variant<std::vector<LuaPtr>, std::string>;
using CompileResult = std::variant<std::vector<uint8_t>, std::string>;

class LuaRuntime {
public:
  using Function = std::function<LuaPtr(const std::vector<LuaPtr>&)>;
  using UserdataGCCallback = std::function<void(int)>;
  using PropertyGetter = std::function<LuaPtr(int, const std::string&)>;
  using PropertySetter = std::function<void(int, const std::string&, const LuaPtr&)>;

  LuaRuntime();
  explicit LuaRuntime(const std::vector<std::string>& libraries);
  explicit LuaRuntime(const RuntimeConfig& config);
  ~LuaRuntime();

  static std::vector<std::string> AllLibraries();
  static std::vector<std::string> SafeLibraries();

  // The library set for `libraries: 'sandbox'` — 'safe' minus `package`, and
  // the constructor additionally clears `dofile`/`loadfile` from `base`. See
  // the definition for why 'safe' could not simply be tightened.
  static std::vector<std::string> SandboxLibraries();

  // The configuration this runtime was constructed from, kept verbatim so a
  // caller can build an identically-configured replacement state — the way the
  // binding layer implements reset(). max_instructions tracks
  // SetMaxInstructions; the remaining fields are fixed at construction.
  [[nodiscard]] const RuntimeConfig& GetConfig() const { return config_; }

  // A process-wide monotonic identity for this state — deliberately NOT its
  // address.
  //
  // The binding layer stamps class instances with the runtime that minted them
  // so an instance from another context can't alias a same-numbered userdata
  // slot (CR-2 M6). That stamp used to be the raw `LuaRuntime*`, which is a
  // unique token only while the object is alive: once a context is collected,
  // the allocator hands the same block to the next `make_shared<LuaRuntime>`,
  // and a retained instance from the dead context then passed the live one's
  // ownership check (CR-14 F2, reproduced). Ids are never reused, so there is
  // no ABA — and unlike an owning share, carrying one pins nothing.
  [[nodiscard]] uint64_t Id() const { return id_; }

  LuaRuntime(const LuaRuntime&) = delete;
  LuaRuntime& operator=(const LuaRuntime&) = delete;
  LuaRuntime(LuaRuntime&&) = delete;
  LuaRuntime& operator=(LuaRuntime&&) = delete;

  // `chunk_name` is what Lua prints in an error or traceback for this chunk.
  // Empty means "mirror luaL_loadstring": use the source itself (to its first
  // NUL) as the display name, which is what every caller got before the doors
  // gained the option, so the default is bit-identical to the old behaviour.
  // Lua's own prefix conventions apply and are the caller's to choose —
  // `@name` renders as a file (`name:1:`), `=name` renders verbatim, anything
  // else renders as a source string (`[string "name"]:1:`).
  [[nodiscard]] ScriptResult ExecuteScript(const std::string& script,
                                           const std::string& chunk_name = "") const;
  [[nodiscard]] ScriptResult ExecuteFile(const std::string& filepath) const;

  [[nodiscard]] CompileResult CompileScript(const std::string& script,
                                             bool strip_debug = false,
                                             const std::string& chunk_name = "") const;
  [[nodiscard]] CompileResult CompileFile(const std::string& filepath,
                                           bool strip_debug = false,
                                           const std::string& chunk_name = "") const;
  [[nodiscard]] ScriptResult LoadBytecode(const std::vector<uint8_t>& bytecode,
                                           const std::string& chunk_name = "bytecode") const;

  void SetGlobal(const std::string& name, const LuaPtr& value) const;
  void RegisterFunction(const std::string& name, Function fn);
  // The same, for a function that answers to `key` rather than to its global's
  // name, so that registering the name again leaves references to the earlier
  // function calling the earlier function. Messages show `key` up to a NUL. The
  // entry goes when Lua collects the last reference; false if that has happened
  // already, because a `__newindex` on `_G` did not keep the closure.
  [[nodiscard]] bool RegisterFunction(const std::string& name, const std::string& key,
                                      Function fn);

  [[nodiscard]] LuaPtr GetGlobal(const std::string& name) const;

  // Dotted-path variants of the two above. `path` addresses a nested field
  // (e.g. {"config","db","host"} for config.db.host), traversing through
  // __index/__newindex like real Lua field access. `path` must be non-empty.
  //
  // SetGlobalPath auto-creates missing intermediate tables and throws if an
  // existing intermediate is a non-table value. GetGlobalPath returns nil if
  // any intermediate is nil (optional-chaining semantics) and throws if an
  // intermediate is a non-nil, non-indexable value.
  void SetGlobalPath(const std::vector<std::string>& path, const LuaPtr& value) const;
  [[nodiscard]] LuaPtr GetGlobalPath(const std::vector<std::string>& path) const;

  [[nodiscard]] ScriptResult CallFunction(const LuaFunctionRef& func_ref,
                                          const std::vector<LuaPtr>& args) const;

  // Coroutine support
  [[nodiscard]] std::variant<LuaThreadRef, std::string> CreateCoroutine(const LuaFunctionRef& func_ref) const;
  [[nodiscard]] CoroutineResult ResumeCoroutine(const LuaThreadRef& thread_ref,
                                                 const std::vector<LuaPtr>& args) const;
  [[nodiscard]] static CoroutineStatus GetCoroutineStatus(const LuaThreadRef& thread_ref);

  // Coroutine-driven async execution (main thread; awaits JS promises).
  // Loads `script` as a chunk on a fresh coroutine thread.
  // `chunk_name` as in ExecuteScript.
  [[nodiscard]] std::variant<LuaThreadRef, std::string> CreateCoroutineFromScript(
      const std::string& script, const std::string& chunk_name = "") const;
  // Resumes the async coroutine one step. `args` are the values to resume with
  // (the resolved promise value, or the rejection message when arg_is_error).
  //
  // `arg_role` names those values in the one error message that can mention
  // them, and exists because this method is the shared floor under three doors
  // that call their inputs different things (CR-23 F5). The *first* step of a
  // `call_async` is resuming a coroutine with what the caller passed as call
  // **arguments**, and reporting a conversion failure there as a bad "resume
  // value" attributed it to an operation the caller never performed. Every
  // later step really is a resume — the awaited promise's result — so the
  // default is the right answer for all but the opening call.
  //
  // `close_on_error` says the thread belongs to this run and dies with it, so a
  // failure closes its to-be-closed variables, as the pcall doors do.
  [[nodiscard]] AsyncStepResult ResumeAsyncStep(const LuaThreadRef& thread_ref,
      const std::vector<LuaPtr>& args, bool arg_is_error,
      const char* arg_role = "resume value", bool close_on_error = false);
  /// Close a coroutine (P3): run its pending to-be-closed variables
  /// (`local x <close> = …`) and mark the thread dead, over `lua_closethread`.
  ///
  /// Returns nullopt on success, or the error message if a `__close` handler
  /// raised. A `__close` handler is ordinary Lua and can call back into the
  /// host, so this is a Lua C frame like any other and is bracketed by an
  /// ExecutionScope.
  ///
  /// The gap it fills: releasing a coroutine's registry slot frees the *slot*,
  /// and collecting the thread runs `__gc` — but a suspended coroutine's
  /// to-be-closed variables were never run at a point the caller could observe
  /// or handle. Since `for..of` over a coroutine deliberately leaves it
  /// suspended when the loop breaks, producing an unclosed thread is a normal
  /// outcome of the documented API rather than an edge case.
  ///
  /// Closing an already-dead or already-closed coroutine is a no-op that
  /// succeeds — a close is a statement about the end state, so making it
  /// idempotent is what lets a caller close defensively. One that died with an
  /// error still has handlers to run, and only an error of *theirs* is returned:
  /// the caller has already been given the coroutine's own.
  ///
  /// Throws std::runtime_error if the coroutine is running, or is waiting on
  /// one it resumed: it has live frames and is not closed.
  [[nodiscard]] std::optional<std::string> CloseCoroutine(const LuaThreadRef& thread_ref) const;

  void SetAwaitDriverMode(bool enabled);
  [[nodiscard]] bool IsAwaitDriverMode() const;
  // Records (or clears, with nullptr) the coroutine thread execute_async drives,
  // so the host-call bridge can tell a top-level await from one attempted inside
  // a user coroutine (M1).
  void SetAwaitDriverThread(lua_State* thread);
  void RequestAwaitYield();
  void RequestCancel();
  [[nodiscard]] bool IsCancelRequested() const;
  void ClearCancel();

  // --- abort(): stopping a synchronous run from inside it -------------------
  //
  // `error_value` is what the run raises: the binding passes the structured
  // JS-error table (kJsErrorIdField) it stages for the Error it just built, so
  // the caller gets that Error object back unchanged — no position prefix, no
  // traceback appended — exactly as a throwing host function's is delivered.
  //
  // The request is raised at the first of: the end of the hook dispatch it was
  // made from, the return of the host callable it was made from, the next
  // coroutine created, or the next hook event on the main state or on the
  // thread it was made on. It is **re-raised** at every later event on those
  // threads — both are armed with a count hook at interval 1 — so a `pcall` in
  // the script cannot swallow it. A limit and cancel() stop a run the same way
  // (EnforceLimits).
  // It ends when the outermost ExecutionScope exits, which is when the run the
  // caller made has fully unwound; the hooks are then restored. The first
  // request of a run wins; later ones are ignored.
  //
  // Only meaningful while Lua is executing (IsExecuting()); the binding refuses
  // the call otherwise. Throws std::runtime_error if pinning the thread fails.
  void RequestAbort(LuaPtr error_value);
  [[nodiscard]] bool IsAbortRequested() const { return abort_requested_; }

  // Userdata support
  void SetUserdataGCCallback(UserdataGCCallback cb);
  void SetPropertyHandlers(PropertyGetter getter, PropertySetter setter);

  // Called from the execution hook, every thousand VM instructions or sooner,
  // while one is set; null for none. The WASM binding sets one for a run it can
  // suspend, so that the thread it is sharing gets a turn. It must not touch
  // this runtime and must return.
  using PauseHook = void (*)();
  void SetPauseHook(PauseHook hook);

  void SetAsyncMode(bool enabled);
  bool IsAsyncMode() const;

  // Worker-thread registry-unref deferral (H9c). A worker (execute_script_async
  // / execute_file_async) runs Lua off-thread; a GC finalizer freeing a registry
  // slot on the main thread meanwhile would mutate the registry concurrently.
  // Begin/End bracket the worker run; between them, main-thread unrefs are queued
  // and drained (on the main state) by End. UnrefOrDefer is the queue-or-unref
  // entry point the registry-owner deleter routes through.
  void BeginWorkerUnrefDeferral();
  void EndWorkerUnrefDeferral();
  void UnrefOrDefer(int ref);
  // Metatable support
  void StoreHostFunction(const std::string& name, Function fn);
  // Drops a host function stored via StoreHostFunction. Used to roll back a
  // partially-registered binding operation whose later step failed (e.g. an
  // OOM building a userdata method table) so a rejected call strands nothing.
  // Only removes the C++ entry; the caller is responsible for any Lua-side
  // reference (there is none for a build that failed before installing it).
  void RemoveHostFunction(const std::string& name);
  // Drops *every* host function at once, unbinding the JS-callback bridge.
  //
  // For a binding layer whose owner object is about to be destroyed: the
  // wrappers stored here capture that owner, and lua_close (which may run much
  // later, since any outstanding handle keeps this runtime alive) fires __gc
  // metamethods that can call them. The owner must therefore unbind itself
  // *before* its members die — the same contract SetUserdataGCCallback and
  // friends satisfy by being reset to nullptr, which this map had no equivalent
  // of (CR-10 F2). A finalizer that calls a cleared name degrades to the
  // ordinary "Host function '<name>' not found" raise, which Lua reports as a
  // finalizer warning.
  //
  // Deliberately *not* called from ~LuaRuntime: a runtime being retired by
  // reset() must still let its own __gc finalizers reach the (still live)
  // binding owner.
  void ClearHostFunctions();
  // Like StoreHostFunction, but the registry entry (and the binding's paired JS
  // reference, via the host-function GC callback) is reclaimed once every Lua
  // closure materialized from this name is garbage-collected. Used for the
  // anonymous JS callbacks nested inside values crossing JS→Lua, which would
  // otherwise accumulate for the life of the context (M2).
  void RegisterReclaimableHostFunction(const std::string& name, Function fn);
  // Marks `name` reclaimable *before* its Function exists, so a closure built
  // for it during a core call carries the reclaim sentinel — while the caller
  // still registers the Function (and its paired JS reference) only after that
  // core call succeeds.
  //
  // This is what lets set_metatable / register_module keep the CR-8 F3 ordering
  // and still be reclaimable (CR-11 F4). Nothing is added to host_functions_,
  // so a failed core call strands no callable; the reservation itself is swept
  // by EraseReclaimableIfUnpushed, whose live count is still 0.
  void ReserveReclaimableHostFunction(const std::string& name);
  // Erases a reclaimable entry that was registered but never materialized as a
  // closure (live count still 0), so a conversion discarded before its value
  // was pushed doesn't strand the entry for the context's lifetime (N4).
  // Returns true if erased (the binding should drop its paired JS reference).
  // Safe on pushed names: a non-zero count (or missing entry) is untouched.
  bool EraseReclaimableIfUnpushed(const std::string& name);
  // Invoked when a reclaimable host function's last live closure is collected,
  // so the binding layer can drop its paired js_callbacks_ reference. Runs on
  // the thread the GC fires on; skipped during worker-thread async (off-thread
  // N-API is illegal), same as the userdata GC callback.
  using HostFunctionGCCallback = std::function<void(const std::string&)>;
  void SetHostFunctionGCCallback(HostFunctionGCCallback cb);
  void SetGlobalMetatable(const std::string& name, const std::vector<MetatableEntry>& entries) const;

  // Same, for a table that has no global name: `registry_ref` is a table
  // reference minted by CreateTable/CreateTableFrom/GetGlobalRef/CreateEnvironment
  // (F1). The target is read straight out of the registry, so it needs neither a
  // name nor a protected _G read — but the metatable build and lua_setmetatable
  // are protected exactly as the global variant's are.
  //
  // Replaces any metatable the table already had, matching setmetatable() and
  // the global variant. Throws if the reference does not name a table.
  void SetTableRefMetatable(int registry_ref, const std::vector<MetatableEntry>& entries) const;

  // The same two, for a metatable that is a table already: that very table is
  // attached, as setmetatable() would.
  void SetGlobalMetatableRef(const std::string& name, int metatable_ref) const;
  void SetTableRefMetatableRef(int registry_ref, int metatable_ref) const;

  // Error fidelity: a host wrapper stages a structured error value (a plain
  // Lua table describing the JS error) that LuaCallHostFunction raises instead
  // of a string. The last captured error value is exposed so the binding layer
  // can reconstruct the original JS Error on the way out.
  void SetPendingErrorValue(LuaPtr value) { pending_error_value_ = std::move(value); }
  [[nodiscard]] bool HasPendingErrorValue() const { return static_cast<bool>(pending_error_value_); }
  LuaPtr TakePendingErrorValue() { return std::move(pending_error_value_); }
  // Non-const deliberately: it empties the object. `last_error_value_` is
  // `mutable` (CaptureError is const and records into it), so a `const` version
  // compiles — 805d6a9 made it one, and a mutating operation that reads as a
  // query is exactly the shape CR-11 warned about. Reverted at CR-15 F6.
  LuaPtr TakeLastErrorValue() const { return std::move(last_error_value_); }

  // Module / require support
  void AddSearchPath(const std::string& path) const;
  void RegisterModuleTable(const std::string& name, const std::vector<MetatableEntry>& entries) const;
  // Same, for a module that is a table already: `require` returns that table.
  void RegisterModuleRef(const std::string& name, int registry_ref) const;

  // Output redirection (E1): route print()/io.write() to a JS handler.
  using OutputHandler = std::function<void(const std::string&)>;
  void SetOutputHandler(OutputHandler handler);

  /// Input redirection (P4a): route `io.read` to a JS handler — the missing
  /// counterpart to the output handler, which has redirected print/io.write
  /// since E1 while input still went to the process's real stdin. In a server or
  /// an Electron embedding that meant a prompting script had its output captured
  /// and then blocked on a stdin nothing was writing to.
  ///
  /// The handler receives the requested format exactly as Lua passes it (a
  /// string like `"l"`/`"a"`/`"n"`, or a number of bytes) and returns the text,
  /// or nullopt for end-of-input, which reaches Lua as `nil`.
  ///
  /// **`io.read` only** — there is no base-library input function to override
  /// the way `print` gave output a home. When the `io` library *is* loaded the
  /// wrapper keeps the original `io.read` as an upvalue and falls through to it
  /// whenever no handler is set, so removing the handler restores real stdin
  /// without an unwrap step.
  ///
  /// **When `io` is absent — a bare or `'sandbox'` state — a minimal `io` table
  /// holding only `read` is synthesized**, so the capability works in exactly
  /// the contexts that need it most. This is not the "invent a non-standard
  /// global" move the earlier doc ruled out and the LIMITATIONS §8 entry
  /// described: `io.read` is the *standard* name, so a script written against a
  /// sealed context still runs on stock Lua. It is the same move `SetFileReader`
  /// already makes for `dofile`/`loadfile` (which are likewise cleared under
  /// `'sandbox'` and likewise come back host-backed), and it does not widen the
  /// seal — the synthesized table has no `open`, `lines`, `write` or `stdout`,
  /// only the one function the host just supplied.
  ///
  /// Returns **true if `io.read` is now wired to the handler**. The one false
  /// case is a global `io` that exists and is not a table: that value belongs to
  /// the caller, so it is left alone rather than overwritten, and the handler is
  /// not committed. Before the synthesis above, a bare state returned false the
  /// same way — the accept-and-retain that LIMITATIONS §8 recorded, where the
  /// handler was stored but `io.read` was never rewired to reach it and nothing
  /// said so.
  ///
  /// `SetInputHandler(nullptr)` removes a synthesized `io` (see
  /// `DropInputHandler` for the teardown variant) and always returns true.
  using InputHandler = std::function<std::optional<std::string>(const LuaPtr& format)>;
  bool SetInputHandler(InputHandler handler);
  [[nodiscard]] bool HasInputHandler() const;

  /// Drop the input handler **without touching Lua** — the non-throwing
  /// counterpart to `SetInputHandler(nullptr)`, and the exact analogue of
  /// `DropFileReader` (whose comment carries the full reasoning): the removal of
  /// a synthesized `io` goes through RunProtected, which throws under an
  /// exhausted maxMemory or a raising `__newindex` on `_G`, and on the
  /// reset/teardown path that exception reaches N-API — the CR-6 F1 abort class.
  void DropInputHandler();

  /// Virtual file access (P4b): resolve `dofile` and `loadfile` through a JS
  /// callback instead of the filesystem.
  ///
  /// `add_searcher` (E2) already covers `require`; this covers the other two
  /// ways Lua reaches a file. It matters most under `libraries: 'sandbox'`,
  /// where both globals are cleared precisely because they reach the real
  /// filesystem — with a reader installed they come back, backed only by what
  /// the host chooses to serve.
  ///
  /// **When a reader is installed, `dofile`/`loadfile` resolve through it
  /// exclusively; the filesystem is never consulted.** Deliberately not a
  /// fallback chain: "the reader, or the disk if the reader declines" makes the
  /// meaning of a path depend on the reader's answer, which is the
  /// data-dependent-behavior defect this codebase keeps out. A reader that wants
  /// disk access can read the disk itself.
  ///
  /// The reader returns Lua *source* for a path, or nullopt for "no such file",
  /// which `loadfile` reports as `nil, msg` and `dofile` raises — the same shapes
  /// the real ones use.
  using FileReader = std::function<std::optional<std::string>(const std::string& path)>;
  void SetFileReader(FileReader reader);

  /// Drop the reader **without touching Lua** — no `dofile`/`loadfile` removal,
  /// no protected write, and therefore nothing that can throw.
  ///
  /// Exists for teardown. `SetFileReader(nullptr)` removes the overrides through
  /// RunProtected, which throws under an exhausted maxMemory or a raising
  /// `__newindex` on `_G`; from a detach path that runs before `lua_close` (or
  /// from a destructor) that exception has nowhere to go and reaches N-API,
  /// which is the CR-6 F1 process-abort class. The invariants' core-call-guarding
  /// check flagged exactly that when the file reader was first added.
  ///
  /// Safe to skip the removal there because the state those globals live on is
  /// about to be destroyed or replaced: there is nothing left to remove them
  /// from.
  void DropFileReader();

  // Bytecode / untrusted-chunk guard (E3): when disabled, load_bytecode() is
  // rejected and Lua's load() is forced to text-only mode (binary chunks fail).
  void SetAllowBytecode(bool allow);

  // Closes every door from Lua to the host filesystem, in one call.
  //
  // **The door list is derived from the source, not from the docs, and it was
  // larger than the docs said** (T2, August 7, 2026). `LIMITATIONS.md` §1
  // named five; driving `libraries: 'safe'` found nine, and the two the list
  // had no row for are the strongest: `package.loadlib` links an arbitrary
  // shared library into the process, and `package.searchers[3]`/`[4]` reach it
  // through `require` — native code, where §1 claimed the worst case was
  // executing a readable `.lua` file.
  //
  //   base     dofile, loadfile
  //   package  searchers[2] (path), searchers[3]/[4] (cpath -> native),
  //            loadlib, searchpath
  //   io       open, lines, input, output   (only when `io` is loaded)
  //   os       remove, rename, tmpname      (only when `os` is loaded)
  //
  // Every one refuses loudly — `LIMITATIONS.md` §8's contract, never
  // accept-and-do-nothing. `require` keeps working for preloaded modules and
  // for JS searchers, which is the configuration that had no expression before:
  // `safe` reaches the disk and `sandbox` has no `require` at all.
  //
  // **What it deliberately does not close**, so the bound is stated rather than
  // assumed: process execution (`os.execute`, `io.popen`) is not filesystem
  // access and is not touched. Omit `os`/`io` if you need that gone.
  // Ends the Lua state now instead of at destruction (C2). Idempotent; after it
  // returns, `IsClosed()` is true and **no method on this object may be called**
  // — the binding is responsible for that, and `liveness-guarding` is the census
  // that says which paths could still try.
  void CloseState();
  [[nodiscard]] std::shared_ptr<std::atomic<bool>> StateOpenFlag() const { return state_open_; }
  [[nodiscard]] bool IsClosed() const { return L_ == nullptr; }

  void SetFilesystemAccess(bool allow);

  // `tableAs: 'map'` (T1). Must be set before any conversion; the binding sets
  // it at construction and re-applies it across reset().
  void SetPreserveTableKeys(const bool on) { preserve_table_keys_ = on; }
  [[nodiscard]] bool PreserveTableKeysEnabled() const { return preserve_table_keys_; }
  // Does the table behind `registry_ref` carry a metatable? The binding needs
  // it to tell a plain table (materialize as a Map) from a metatabled one
  // (still a live Proxy, in every mode).
  [[nodiscard]] bool RefHasMetatable(int registry_ref) const;

  // Whether a Lua string becomes a JavaScript string with nothing replaced, which
  // is what `strictConversion` asks of a table key.
  [[nodiscard]] static bool SurvivesAsText(const std::string& bytes);
  [[nodiscard]] bool FilesystemAllowed() const { return filesystem_allowed_; }

  // Dynamic require (E2): append a package.searchers entry that resolves an
  // unknown module by calling the named host function (returning Lua source).
  void AddJsSearcher(const std::string& host_func_name) const;

  void CreateUserdataGlobal(const std::string& name, int ref_id);
  void CreateProxyUserdataGlobal(const std::string& name, int ref_id);
  // Raw removal of _G[name] (rawset, so no __newindex fires — a hostile _G
  // metatable can't re-raise during a rollback). Used to undo a userdata global
  // whose later build step failed, so a rejected set_userdata doesn't leave the
  // name bound to an inert proxy (CR-7 F3). Runs inside RunProtected because
  // the key push can itself fail under an exhausted maxMemory; that surfaces as
  // a throw the caller may treat as best-effort.
  void RemoveGlobalRaw(const std::string& name) const;
  void IncrementUserdataRefCount(int ref_id);

  // Dropping the last count clears the userdata's method table and the binding's
  // record of it. UserdataGC does the same on the thread its finalizer runs on
  // (see ReleaseUserdata). Does not throw.
  void DecrementUserdataRefCount(int ref_id);

  /// Register a method table for a userdata ref_id.
  /// method_map: maps Lua-facing method name -> host function name
  void SetUserdataMethodTable(int ref_id,
      const std::unordered_map<std::string, std::string>& method_map);

  /// Register a class/usertype. Creates a global table `class_name` with a
  /// `new` function that invokes the constructor host function, plus a shared
  /// per-class instance metatable (methods, property access, metamethods).
  /// constructor_func_name: host function that builds+registers an instance and
  ///   returns a class-bound LuaUserdataRef.
  /// method_map: instance method name -> host function name (obj:method()).
  /// metamethods: operator/metamethod entries (all is_function == true).
  /// parent_class_name: optional base class (C4). It must already be registered
  ///   on this state. Two things follow from it:
  ///   * method lookup chains — a key missing from this class's method table is
  ///     searched up the parent chain by ClassIndex, and memoized on the derived
  ///     class once found;
  ///   * the parent's metamethods are copied into this class's metatable unless
  ///     this definition supplies its own, so an inherited `__tostring` or
  ///     `__add` keeps working on derived instances.
  ///   Property access (readable/writable) is per-instance and set by the
  ///   constructor, so it is not inherited — each class states its own.
  /// statics: class-level entries placed on the class *table* rather than the
  ///   instance metatable — `ClassName.count`, `ClassName.from_json(...)`.
  ///   Functions (is_function) become host-function closures; other entries are
  ///   set as plain values. They are deliberately **not** inherited: `extends`
  ///   is documented as governing how Lua resolves names on an *instance*, and
  ///   the class table has no metatable, so there is no lookup chain on it to
  ///   extend. `new` is reserved and rejected by the binding.
  void RegisterClass(const std::string& class_name,
      const std::string& constructor_func_name,
      const std::unordered_map<std::string, std::string>& method_map,
      const std::vector<MetatableEntry>& metamethods,
      const std::string& parent_class_name = "",
      const std::vector<MetatableEntry>& statics = {}) const;

  // HasClass was removed (CR-12 F5): it had no callers, and the one caller
  // proposed for it — register_class's duplicate check — is wrong. A
  // registration that failed after luaL_newmetatable leaves the class metatable
  // behind, so the probe reports a name as taken that the binding has already
  // rolled back and must let the caller retry (CR-8 F3). A future caller wanting
  // "is this class usable" needs a test that distinguishes that residue from a
  // completed registration; the registry probe alone does not.

  // --- What a copy out of Lua costs ---
  //
  // The running cost of one conversion, which the limits are applied to; see
  // ChargeConversion. Every conversion the core makes keeps its own. The one a
  // caller sees is for a conversion it assembles itself out of several core
  // calls, which would otherwise each start again from nothing: take one from
  // BeginConversion and pass it to each.
  struct ConversionTally {
    std::uint64_t values = 0;
    std::uint64_t bytes = 0;
    std::uint64_t ticks = 0;  // since the clock was last read
    std::optional<std::chrono::steady_clock::time_point> deadline;
  };
  [[nodiscard]] ConversionTally BeginConversion() const;
  // The least any value occupies in Lua: an array slot.
  static constexpr size_t kMinValueBytes = 8;

  // Table reference operations (for metatabled tables preserved as refs).
  // The plain-string variants coerce a numeric-looking key to an integer key
  // (Proxy path, where JS property keys are always strings); the *Keyed variants
  // honor the caller's explicit key type so a genuine string key like "123" is
  // distinct from integer key 123.
  [[nodiscard]] LuaPtr GetTableField(int registry_ref, const std::string& key) const;
  void SetTableField(int registry_ref, const std::string& key, const LuaPtr& value) const;
  [[nodiscard]] bool HasTableField(int registry_ref, const std::string& key) const;
  [[nodiscard]] LuaPtr GetTableFieldKeyed(int registry_ref, const TableKey& key) const;
  // Raw read — no `__index`, so it sees what a `pairs()` traversal would see
  // rather than what a metatable would answer. Backs the lazy JS iterator,
  // whose whole contract is "the same entries `pairs()` reports". A released or
  // non-table ref reads as nil rather than raising.
  [[nodiscard]] LuaPtr RawGetTableFieldKeyed(int registry_ref, const TableKey& key) const;
  void SetTableFieldKeyed(int registry_ref, const TableKey& key, const LuaPtr& value) const;
  [[nodiscard]] bool HasTableFieldKeyed(int registry_ref, const TableKey& key) const;
  [[nodiscard]] std::vector<std::string> GetTableKeys(int registry_ref) const;
  [[nodiscard]] int64_t GetTableLength(int registry_ref) const;

  // Table reference API — create and manage live table references
  [[nodiscard]] int CreateTable() const;
  [[nodiscard]] int CreateTableFrom(const LuaTable& initial) const;
  [[nodiscard]] int CreateTableFrom(const LuaArray& initial) const;
  // A new table with the entries of the one `registry_ref` names: a shallow copy,
  // without its metatable.
  [[nodiscard]] int CreateTableCopy(int registry_ref) const;
  [[nodiscard]] std::variant<int, std::string> GetGlobalRef(const std::string& name) const;

  // Takes a live reference to the table at `key` inside the table `registry_ref`
  // names — GetGlobalRef one level down, and the explicit opt-in to a reference
  // where GetTableField would hand back a deep copy.
  //
  // It exists because ToLuaValue only preserves a table by reference when it has
  // a metatable; a plain nested table otherwise reads back as a copy, leaving it
  // unreachable for anything that needs the real table (SetTableRefMetatable,
  // in-place mutation). The read honors `__index`, like GetTableField.
  //
  // Returns the new registry ref, or an error message if the field is not a
  // table (including nil), matching GetGlobalRef's contract.
  [[nodiscard]] std::variant<int, std::string> GetTableFieldRef(
      int registry_ref, const TableKey& key) const;
  // The key set alone, snapshotted. Cheaper than TablePairs by exactly the
  // values — which is the expensive half, since converting one can mint a
  // handle or run a registered converter — and it is the basis of the lazy JS
  // iterator: keys up front (no cursor may outlive the traversal), values read
  // one at a time as the caller advances.
  [[nodiscard]] std::vector<LuaPtr> TableKeys(int registry_ref) const;
  // `carried` is for a caller reading a table of tables one level at a time
  // (tableAs: 'map'): every level's cost goes to the one tally. See ConversionTally.
  [[nodiscard]] std::vector<std::pair<LuaPtr, LuaPtr>> TablePairs(
      int registry_ref, ConversionTally* carried = nullptr) const;
  [[nodiscard]] std::vector<std::pair<int64_t, LuaPtr>> TableIPairs(int registry_ref) const;
  void ReleaseTableRef(int registry_ref);

  // Environment tables — per-script global isolation via Lua's `_ENV`.
  //
  // CreateEnvironment builds a fresh table seeded with the named globals, refs
  // it in the registry, and returns the ref (the same kind of ref the table
  // reference API hands out, so it is read/written and released the same way).
  // Each whitelisted name is copied by *value*: `math` in the environment is
  // the very table `_G.math` names, not a copy of it, so a script that mutates
  // it mutates the shared one. A name that is nil in `_G` is simply absent.
  //
  // With `inherit`, the environment gets a metatable whose `__index` is the
  // globals table, so unlisted globals stay *readable*. Writes never have a
  // `__newindex` to follow, so an assignment always lands in the environment
  // and shadows the global rather than overwriting it.
  [[nodiscard]] int CreateEnvironment(const std::vector<std::string>& whitelist,
                                      bool inherit = false) const;

  // Loads `script` and runs it with the registry table `env_ref` installed as
  // its `_ENV` — upvalue 1 of every Lua chunk — so the chunk's free-variable
  // reads and writes resolve against that table instead of `_G`. Same result /
  // error contract as ExecuteScript, and subject to the same memory and
  // instruction limits.
  // `chunk_name` as in ExecuteScript.
  [[nodiscard]] ScriptResult ExecuteScriptInEnvironment(
      int env_ref, const std::string& script,
      const std::string& chunk_name = "") const;

  [[nodiscard]] size_t GetMemoryUsage() const { return allocator_.current; }
  [[nodiscard]] std::uint64_t GetMemoryLimit() const { return allocator_.limit; }

  // Version identity of the linked Lua, for diagnostics:
  //
  //   GetVersion()        "Lua 5.5"   — LUA_VERSION, major.minor
  //   GetRelease()        "Lua 5.5.1" — LUA_RELEASE, including the patch level
  //   GetVersionNumber()  505         — LUA_VERSION_NUM (major * 100 + minor)
  //
  // Static: these are compile-time constants of the build, not per-state
  // properties, so they are answerable without a live lua_State.
  [[nodiscard]] static std::string GetVersion();
  [[nodiscard]] static std::string GetRelease();
  [[nodiscard]] static int GetVersionNumber();

  // Garbage-collector control (lua_gc). The command vocabulary deliberately
  // mirrors Lua's own `collectgarbage` names:
  //
  //   "collect"       full collection cycle              -> monostate
  //   "step"          one step; step_size is the number  -> bool: true if the
  //                   of bytes to act as if allocated,      step finished a
  //                   0 for one basic step                  cycle
  //   "stop"          pause automatic collection         -> monostate
  //   "restart"       resume automatic collection        -> monostate
  //   "count"         memory in use, in KB (fractional)  -> double
  //   "isrunning"     is automatic collection on         -> bool
  //   "incremental"   switch mode, returns previous mode -> string
  //   "generational"  switch mode, returns previous mode -> string
  //
  // Throws std::runtime_error for an unrecognized command, and for any command
  // issued while a collection is in progress (see the GCUnavailable note in the
  // implementation). step_size is consulted only by "step".
  //
  // lua_gc never raises a Lua error, so these need no protected frame — but
  // "collect"/"step" do run __gc finalizers, which can re-enter the host via
  // the userdata GC callback and Lua __gc metamethods.
  using GCResult = std::variant<std::monostate, double, bool, std::string>;
  [[nodiscard]] GCResult GarbageCollect(const std::string& command,
                                        size_t step_size = 0) const;

  // Reads (value < 0) or sets a collector tuning parameter, returning its
  // previous value. Parameter names mirror `collectgarbage('param', ...)`:
  // "minormul", "majorminor", "minormajor", "pause", "stepmul", "stepsize".
  // Throws for an unrecognized name, a value above kMaxGCParam, or while a
  // collection is in progress.
  [[nodiscard]] int GarbageCollectParam(const std::string& param, int value) const;

  // Upper bound Lua documents for a collector parameter value.
  static constexpr int kMaxGCParam = 100000;

  // Execution time limits: cap the number of VM instructions a single execution
  // may run before it is aborted with "instruction limit exceeded".
  // 0 = unlimited. The count-hook that enforces this also honors a pending
  // cancel() request, so a compute-bound loop can be interrupted cooperatively.
  // Best set at construction; a post-construction change applies to threads
  // created after. See SetTimeout for what "a single execution" means.
  void SetMaxInstructions(std::uint64_t limit);
  [[nodiscard]] std::uint64_t GetMaxInstructions() const { return max_instructions_; }

  // Wall-clock execution timeout: abort an execution that has been running for
  // more than `ms` real milliseconds with "execution timeout". 0 = no timeout.
  //
  // Enforced from the same count-hook as the instruction limit, and with the
  // same per-execution budget. "One execution" is every *outermost* entry into
  // Lua on this runtime — not just the obvious ones. The budget is started by
  // ExecutionScope, which brackets every path that can run Lua code *or
  // allocate from Lua*: ProtectedCall (execute_script/file, load_bytecode, a
  // Lua-function call), both lua_resume sites, the protected-frame helpers
  // (RunProtected, ProtectedTableCall, PushProtectedGlobal,
  // ToLuaValueProtected) that back the table handles, the Proxy traps,
  // metatabled _G access and environments, lua_gc's collecting commands, and
  // the chunk loaders (see IsExecuting for why parsing counts). Before CR-9 F2
  // only the first three started a budget, so a metamethod reached through a
  // table handle ran against whatever deadline and tally the previous execution
  // left behind and could abort spuriously.
  //
  // A chunk load's scope is opened and closed around the load alone, so it does
  // not fold parse time into the execution budget the ProtectedCall below it
  // then starts — the deadline still bounds the run, not the compile.
  //
  // Nested entries do NOT restart the budget: a host callback that re-enters
  // Lua shares the enclosing execution's budget, so the limit bounds the whole
  // call tree rather than being reset by each re-entry.
  //
  // Three consequences of being hook-driven: the check happens between VM
  // instructions, so a single long-running C call (a huge string.rep, a host
  // callback that blocks) is not interrupted; granularity is the hook's
  // sampling interval; and a __gc finalizer is not interruptible at all, since
  // Lua clears allowhook around one, so neither this timeout nor
  // maxInstructions nor cancel() can abort a runaway finalizer (CR-11 F3). It
  // is a complement to maxInstructions, not a replacement — real time is the
  // more intuitive budget, instruction counts the more deterministic one.
  void SetTimeout(std::uint64_t ms);
  [[nodiscard]] std::uint64_t GetTimeout() const { return timeout_ms_; }

  // True while Lua code may be executing on this runtime's C stack — i.e.
  // inside any ExecutionScope (see SetTimeout for the full list of bracketed
  // paths), including a metamethod, a host-function bridge, a __gc finalizer
  // reached from lua_gc, and a __gc finalizer reached from a GC step *inside a
  // chunk load*.
  //
  // The trigger for opening a scope is deliberately "**can allocate from
  // Lua**", not the narrower "runs Lua" (CR-10 F1). Any allocation can drive a
  // GC step, a GC step runs pending __gc finalizers, and a finalizer is Lua
  // code that can re-enter the host. The chunk loaders are the case that makes
  // the distinction matter: luaL_loadbuffer/luaL_loadfile/lua_load only parse,
  // yet they allocate continuously and so are as re-entrant as any metamethod.
  //
  // A caller that would free or replace the lua_State must consult this first:
  // retiring the state under live frames frees the very lua_State those frames
  // are running on. The binding layer's reset() does exactly that (CR-9 F1).
  // Deliberately owned by the core rather than by a binding-side counter, so a
  // new binding method cannot forget to arm it — it never has to know it
  // exists.
  //
  // The enumeration below is the whole of it, recorded here so a later pass can
  // check the class is closed by reading one list instead of re-deriving it
  // (CR-12 F3). Every allocating call in the core is in exactly one bucket:
  //
  //   bracketed by an ExecutionScope: the seven chunk loaders; both lua_resume
  //     sites; all three argument stagings; RunProtected, ProtectedTableCall,
  //     PushProtectedGlobal, ToLuaValueProtected; lua_gc's four collecting
  //     commands; CaptureError (the "message" key push and the __tostring
  //     pcall); ResumeAsyncStep's luaL_traceback.
  //
  //   correct without a scope, by construction: everything reached from inside
  //     a Lua C frame, where the enclosing entry already holds a scope — the
  //     three host bridges, LuaPrint/LuaIoWrite, JsSearcher, the userdata and
  //     class metamethods, MessageHandler, AsyncContinuation, the debug hook;
  //     everything inside a RunProtected thunk; PushLuaValueProtected
  //     (documented static precondition); StageArguments and LoadFileProtected
  //     (their callers open it); the constructor's InitState and
  //     library opening, where the state is fresh and no finalizable object can
  //     exist yet; and the non-allocating reads (lua_rawgeti, lua_next,
  //     lua_sethook, luaL_unref, lua_setupvalue).
  //
  //   unbracketed: nothing.
  //
  // A new allocating call belongs in the first bucket unless it is provably in
  // the second. "Provably" means naming the enclosing scope, not asserting that
  // a finalizer is unlikely — CR-12 F3's two sites were unreachable in practice
  // and still wrong in kind.
  //
  // One documented consequence of the broader trigger (CR-14 F5). Raw
  // `lua_next` traversals that allocate from inside the loop are exposed: by
  // the rule above such an allocation can run a __gc finalizer, and Lua's
  // contract forbids *adding a key* to a table while it is being traversed, so
  // a finalizer that mutates the specific table under iteration makes lua_next
  // undefined. Still not driven — several attempts at CR-15 failed to get a
  // finalizer to fire inside the cursor — so this remains bounded, and it is
  // the same exposure Lua's own `pairs()` has.
  //
  // The enumeration itself was wrong on arrival, which is the part worth
  // remembering. CR-14 F5 recorded two sites and TablePairs was the third and
  // by far the worst: it ran ToLuaValueProtected — a full lua_pcall, not a
  // string intern — per value with a live cursor, while its own sibling
  // TableIPairs already collected under protection first and said why. CR-15 F2
  // moved TablePairs to the sibling's shape (ProtectedTablePairsCollect).
  //
  // It was then wrong a second time, and the second time is the reason there is
  // no list here any more. The corrected list named four members, two of which
  // (TablePairs, TableIPairs) no longer contain a `lua_next` at all — they
  // traverse through the collectors — and it missed RegisterClass's
  // metamethod-inheritance copy, which does `lua_getfield` / `lua_setfield` /
  // `lua_tostring` inside a live cursor over the parent metatable. Two passes
  // wrote "re-derive this by grepping `lua_next`" and two passes did not.
  //
  // So the derivation is mechanical now: `tools/invariants.mjs` finds every
  // `lua_next` loop in this file, records which allocating or metamethod-firing
  // calls appear inside each cursor, and `tests/ts/invariants.spec.ts` fails if
  // that answer moves. Run `node tools/check-invariants.mjs` for the current
  // one; a new raw-lua_next loop shows up there as a new row rather than as a
  // line somebody has to remember to add here.
  //
  // Reachability, for the exposed loops: the finalizer has to add a key to *the
  // specific table under traversal*. For GetTableKeys and ToLuaValue that table
  // is the caller's, so it is reachable in principle and still undriven after
  // several attempts at CR-15. For RegisterClass it is a class metatable held
  // only in the registry, which nothing outside this file can name — bounded
  // more tightly than the other two, and recorded rather than fixed for that
  // reason.
  [[nodiscard]] bool IsExecuting() const { return lua_depth_ > 0; }

  // --- R1: read-only debug introspection ------------------------------------
  //
  // One Lua activation record, flattened. What `lua_getinfo` fills for "nSl",
  // and nothing else: this is a *reader*, and it stays one. There is no stack
  // manipulation, no pushing, no `lua_State` handed out — `LIMITATIONS.md` §7
  // ("no raw Lua C API") is a deliberate design decision and R1 is scoped to
  // stay on this side of it. What it enables is the difference between a
  // profiler (already possible with set_hook) and a debugger (not), which is
  // showing a caller which frames are live and what their locals hold.
  struct StackFrame {
    int level = 0;
    std::string source;      // "@file", "=name", or the chunk text
    std::string short_src;   // what an error message would print
    int current_line = -1;
    int line_defined = -1;
    std::string name;        // "" when Lua cannot infer one
    std::string name_what;   // "global" / "local" / "method" / "field" / ""
    std::string what;        // "Lua" / "C" / "main"
  };

  // Frames of the current call stack, innermost first, capped at `max_levels`.
  // Empty when nothing is executing — which is the honest answer rather than an
  // error, because "is Lua running right now" is exactly what a caller asking
  // for a stack wants to find out.
  [[nodiscard]] std::vector<StackFrame> GetStack(int max_levels) const;

  // One local or upvalue as the readers report it. `index` is the `n` Lua's
  // own lua_getlocal / lua_getupvalue used, *not* the position in the result:
  // skipped entries leave gaps, and a shadowed local has the same name twice,
  // so the index is the only stable address for a variable in its frame.
  struct DebugVariable {
    int index = 0;
    std::string name;
    LuaPtr value;
  };

  // Named locals visible at `level` (0 = the innermost frame), in Lua's own
  // order. Temporaries — the `(temporary)` slots Lua names in parentheses — are
  // skipped: they are compiler bookkeeping, not the caller's variables.
  // Returns nullopt when the level does not exist, which the binding turns into
  // a refusal rather than an empty result, so "no such frame" and "a frame with
  // no locals" stay distinguishable.
  [[nodiscard]] std::optional<std::vector<DebugVariable>> GetLocals(int level) const;

  // The upvalues of the function running at `level`, in Lua's own order, with
  // the same conventions as GetLocals. Skipped: a C function's (Lua names them
  // ""), stripped bytecode's (named in parentheses, like temporaries), and
  // `_ENV`, which every function that touches a global has and whose value is
  // the whole global table — converting it by value on every call would cost
  // the caller a deep copy of `_G` they almost never asked for.
  [[nodiscard]] std::optional<std::vector<DebugVariable>> GetUpvalues(int level) const;

  // What a debug write did. The binding turns each refusal into its own
  // RangeError, so "no such frame", "no such slot" and "a slot you may not
  // write" stay distinguishable.
  enum class DebugWrite {
    kOk,
    kNoFrame,      // no frame at `level`
    kNoVariable,   // `index` names no local / upvalue in that frame
    kNotWritable,  // a compiler temporary, or a C function's slot or upvalue
    kLoopVariable,     // a numeric `for`'s variable, and not a number of its kind
    kVarargParameter,  // `t` in `function f(...t)`, which the VM takes for a table
  };

  // Assigns `value` to local `index` of the frame at `level` (the `index`
  // GetLocals reports). Only named locals are writable: a slot Lua names in
  // parentheses is a compiler temporary or a C function's stack, and writing
  // one would hand C code or the VM's loop bookkeeping a value it never put
  // there. Two kinds of named variable are the VM's as well and are refused, or
  // take only what it can use: see CheckDebugWrite. Reads the same thread as
  // GetLocals.
  //
  // Throws std::runtime_error when building the value fails (an OOM under
  // maxMemory): the push runs inside RunProtected.
  DebugWrite SetLocal(int level, int index, LuaPtr value) const;

  // Assigns `value` to upvalue `index` of the function running at `level` (the
  // `index` GetUpvalues reports). `_ENV` is writable — it is skipped by the
  // reader, not protected — but a C closure's upvalues are not: host functions
  // keep their dispatch name in one. Same thread and failure rules as SetLocal.
  DebugWrite SetUpvalue(int level, int index, LuaPtr value) const;

  // Debug hooks (lua_sethook): line / call / return / count tracing, for
  // profilers and debugger integrations.
  //
  // The callback receives the event name ("call", "tail call", "return",
  // "line", or "count"), the current line (-1 where Lua has no line info), and
  // the function's name if Lua can determine one (empty otherwise).
  using DebugHookCallback = std::function<void(const std::string& event,
                                               int line,
                                               const std::string& name)>;

  // `mask` is Lua's own LUA_MASKCALL / LUA_MASKRET / LUA_MASKLINE /
  // LUA_MASKCOUNT bit set. `count_interval` is the instruction granularity for
  // LUA_MASKCOUNT and is ignored otherwise; a LUA_MASKCOUNT with no positive
  // interval is dropped, since a count hook that never fires is not a hook.
  //
  // The debug hook shares one lua_sethook installation with the instruction
  // limit — the masks are OR'd and, when both want the count event, the finer
  // interval wins and each consumer tallies up to its own granularity. So
  // installing a debug hook never disables `maxInstructions` or `cancel()`, and
  // removing one never disables them either.
  //
  // Like the instruction limit, this is installed on the main state and
  // inherited by coroutine threads created *afterwards* (lua_newthread copies
  // the parent's hook), so set it before creating the coroutines you want
  // traced.
  void SetDebugHook(DebugHookCallback cb, int mask, int count_interval = 0);
  void RemoveDebugHook();
  [[nodiscard]] bool HasDebugHook() const { return debug_hook_ != nullptr; }

  [[nodiscard]] lua_State* RawState() const { return L_; }

  static LuaPtr ToLuaValue(lua_State* L, int index, int depth = 0);
  static void PushLuaValue(lua_State* L, const LuaPtr& value, int depth = 0);

  /// Is `RuntimeConfig::strict_conversion` set for the state `L` belongs to?
  ///
  /// Both conversion routines are static and neither carries a runtime, so the
  /// answer is fetched from the state — but only **after** a loss has already
  /// been detected, never as a precondition. A table with no boolean key and no
  /// colliding key, or an array with no hole, therefore pays nothing at all for
  /// the mode existing: this is called once per loss, not once per value.
  static bool StrictConversion(lua_State* L);

  /// A LuaPtr that will push as nil — the null pointer PushLuaValue already
  /// treats as nil, or a held `std::monostate`. This is what `null` and
  /// `undefined` become on the way in, and inside a container it is a removal
  /// rather than a stored value.
  static bool IsNil(const LuaPtr& value);
  // The single place a host-function name becomes a Lua closure. Public so the
  // metatable / module / searcher builders share the reclaim accounting rather
  // than each pushing its own bare lua_pushcclosure (CR-11 F4).
  //
  // "Single place" is a claim, so it is written to be checkable: every closure
  // over LuaCallHostFunction is built here, and the invariant is verifiable with
  // `grep -n 'lua_pushcclosure(.*LuaCallHostFunction' src/core/lua-runtime.cpp`
  // returning exactly the one hit inside this function. CR-11 F4 left three
  // builders pushing their own — RegisterClass's metamethod loop and class
  // `new`, and RegisterFunction — so the comment asserted a property the code
  // did not have; all three now route through here (CR-12 F2). Names that are
  // not reclaimable (class metamethods, class constructors, `set_global`
  // functions) get the identical one-upvalue closure the bare push produced, so
  // routing them through costs nothing and cannot silently miss the accounting
  // if they ever do become reclaimable.
  static void PushHostFunctionClosure(lua_State* L, const std::string& name);

  void StoreFunctionData(void* data, void (*destructor)(void*)) {
    stored_function_data_.emplace_back(data, destructor);
  }

  static constexpr int kMaxDepth = 100;
  static constexpr const char* kUserdataMetaName = "lua_native_userdata";
  static constexpr const char* kProxyUserdataMetaName = "lua_native_proxy_userdata";
  static constexpr const char* kHostFnSentinelMeta = "lua_native_hostfn_sentinel";
  static constexpr const char* kHostFnWatchMeta = "lua_native_hostfn_watch";

  // Registry keys / markers shared between the core and binding layers.
  static constexpr const char* kRuntimeRegistryKey = "_lua_core_runtime";
  static constexpr const char* kUserdataMethodsPrefix = "_ud_methods_";
  static constexpr const char* kClassMetaPrefix = "_class_mt_";
  static constexpr const char* kClassMethodsPrefix = "_class_methods_";
  static constexpr const char* kClassParentPrefix = "_class_parent_";
  static constexpr const char* kJsErrorIdField = "__jsErrorId";

private:
  // allocator_ must be declared before L_ so it outlives the Lua state
  // (C++ destroys members in reverse declaration order, and lua_close calls the allocator).
  // The destructor also runs an explicit teardown sequence — reset the
  // registry-backed error values, run stored_function_data_ destructors, then
  // lua_close — because lua_close fires __gc metamethods that can call back into
  // host_functions_ and read these members while the state is still open.
  MemoryAllocator allocator_;
  lua_State* L_ { nullptr };
  RuntimeConfig config_;  // see GetConfig()
  // See Id(). Assigned once per constructed state; the delegating constructors
  // funnel into one target, so a default member initializer runs exactly once.
  static uint64_t NextRuntimeId();
  const uint64_t id_ = NextRuntimeId();
  // Every registered JS callback, keyed by the name its Lua closure carries as
  // an upvalue.
  //
  // Held behind a shared_ptr for the same reason output_handler_ and
  // debug_hook_ are (CR-9 F4, extended to this map by CR-11 F2): the three
  // bridges below invoke an entry while user JS runs inside it, and that JS can
  // replace the entry — `set_global('foo', fn)` from inside `foo` is an
  // ordinary hot-swap — which would destroy the std::function currently
  // executing and leave its captures (a LuaContext*, the name string, the
  // liveness flag) dangling. Each bridge therefore copies the owner out of the
  // map before calling, so a replaced entry stays alive until the call returns.
  //
  // The indirection also makes erasure safe: ClearHostFunctions() and the
  // reclaim path can drop an entry that is mid-call without freeing it.
  std::unordered_map<std::string, std::shared_ptr<Function>> host_functions_;
  std::vector<std::pair<void*, void (*)(void*)>> stored_function_data_;

  // Userdata support
  UserdataGCCallback userdata_gc_callback_;
  std::unordered_map<int, int> userdata_ref_counts_;
  std::unordered_set<int> userdata_with_methods_;  // have a method table in the registry
  PropertyGetter property_getter_;
  PropertySetter property_setter_;

  // Reclaimable host functions (M2). reclaimable_host_fns_ maps a name to the
  // number of live Lua closures materialized from it; each closure carries a
  // sentinel userdata whose __gc decrements the count and, at zero, drops the
  // host_functions_ entry and notifies the binding via host_fn_gc_callback_.
  std::unordered_map<std::string, int> reclaimable_host_fns_;
  HostFunctionGCCallback host_fn_gc_callback_;
  // True only while a worker thread (execute_script_async / execute_file_async)
  // owns the Lua state. Read from the main thread (e.g. binding-layer guards) to
  // reject concurrent access, so it must be atomic. Note: the main-thread
  // coroutine driver (execute_async) uses await_driver_mode_, not this flag.
  std::atomic<bool> async_mode_{false};
  PauseHook pause_hook_ = nullptr;
  // The count event is installed for pause_hook_ and nobody else. It must then
  // change nothing but the pausing: without a limit or a counting debug hook, a
  // run is one cancel() cannot reach, and that is the contract (types.d.ts).
  mutable bool count_for_pause_only_ = false;

  // H9c: guards the registry-unref deferral queue. worker_active_ is true only
  // between BeginWorkerUnrefDeferral / EndWorkerUnrefDeferral (a worker run).
  // Every registry unref (finalizer path and the End drain) and every flag flip
  // happens under this mutex, so no two luaL_unref calls — and no unref and the
  // worker's own registry mutation — race. Accessed from the main thread
  // (finalizers) and the worker thread (Begin/End).
  std::mutex deferred_unref_mutex_;
  bool worker_active_ = false;
  std::vector<int> deferred_unrefs_;

  // Error fidelity state (mutable: set while capturing errors in const methods)
  mutable LuaPtr last_error_value_;     // structured value of the last error
  LuaPtr pending_error_value_;          // staged by a host wrapper to be raised
  // The JavaScript error behind an error a script sees as text; NameStagedError.
  struct TextError {
    std::string text;
    int64_t id;
  };
  std::optional<TextError> text_error_;
  static void NameStagedError(lua_State* L);

  // I/O and chunk-loading control.
  //
  // The handler lives behind a shared_ptr for the same reason debug_hook_ does:
  // a print handler that calls set_print_handler() from inside itself — to
  // silence further output, the obvious use — would otherwise destroy the
  // std::function currently executing. That was benign only because the
  // capture list fits libc++'s small-buffer optimization, which is an
  // implementation detail rather than a guarantee (CR-9 F4).
  std::shared_ptr<OutputHandler> output_handler_;  // null = stdout
  // Held behind shared_ptr for the same reason output_handler_ is: a handler
  // that clears itself mid-call must not destroy the std::function executing
  // right now (CR-9 F4).
  std::shared_ptr<InputHandler> input_handler_;    // null = real stdin
  // A registry ref to the `io` table InstallInputRedirection created itself (a
  // bare or 'sandbox' state), or LUA_NOREF when there was a real io library to
  // wrap. Gates the removal, so clearing the handler only ever takes back a
  // table this class put there — the "only clear what is still ours" rule
  // RemoveFileReaderOverrides states.
  //
  // **A ref rather than a bool, because the question is identity** (CR-23 F3).
  // The bool version had to re-derive "is this still ours" from the contents,
  // and the only available test — is `io.read` still our C function — answers a
  // different question: a caller can wrap our function in their own table, and a
  // script can overwrite the field in ours. Holding the table itself makes the
  // comparison exact and independent of anything the script does to it.
  //
  // A fresh LuaRuntime starts at LUA_NOREF and reset() builds a fresh one, so it
  // cannot survive a state it does not describe; the ref dies with the registry
  // it indexes.
  int io_synthesized_ref_ = LUA_NOREF;
  // Classes registered so far, which bounds a walk up any inheritance chain.
  mutable int class_count_ = 0;
  std::shared_ptr<FileReader> file_reader_;        // null = real filesystem
  bool allow_bytecode_ = true;          // false = reject binary chunks
  bool filesystem_allowed_ = true;      // false = every host file door refuses
  // `tableAs: 'map'`: keep plain tables as registry references instead of
  // deep-copying them into a string-keyed LuaTable, so their real keys survive
  // for the binding to render. See PreserveTableKeys in the .cpp.
  bool preserve_table_keys_ = false;
  // Flipped by CloseState() before lua_close. Registry-slot owners capture it
  // so a handle finalized after the state ended unrefs nothing.
  std::shared_ptr<std::atomic<bool>> state_open_ =
      std::make_shared<std::atomic<bool>>(true);

  // Hands `text` to the output handler, if one is installed and this is not a
  // worker-thread run. Returns false when the caller should write to stdout
  // instead. Copies the owner before calling and contains anything the handler
  // throws — Lua is built as C, so an exception must not unwind through the
  // print/io.write C frame (CR-9 F4; the debug hook's DispatchDebugHook has
  // done both since it was written).
  // `L` is the thread the print / io.write ran on, recorded for the debug
  // readers while the handler runs (debug_thread_).
  [[nodiscard]] bool DispatchOutput(lua_State* L, const std::string& text) const;

  // Coroutine-driven async (main-thread promise awaiting) state
  bool await_driver_mode_ = false;  // true while execute_async is driving
  // Set at the exact site that issues an await-yield, cleared at the start of
  // each ResumeAsyncStep. Reported as AsyncStepResult::awaited — see there for
  // why the binding must not infer this instead.
  bool await_yield_issued_ = false;
  bool await_pending_ = false;      // set by a host call that returned a promise
  bool await_is_error_ = false;     // next resume delivers a rejection to raise
  // The specific coroutine thread execute_async drives. A host call that returns
  // a Promise may only suspend when it runs on THIS thread; awaiting from inside
  // a user-created coroutine would yield the wrong state, so the bridge raises
  // instead (M1). nullptr when not driving.
  lua_State* await_driver_thread_ = nullptr;
  // execute_async was cancelled; also polled by the instruction count-hook so a
  // compute-bound loop can be aborted. Atomic because a worker-thread run reads
  // it (in the hook) while the JS thread may set it via cancel().
  std::atomic<bool> cancel_requested_{false};

  // Execution time limits (see SetMaxInstructions). instruction_count_ tallies
  // the VM instructions run in the current execution and resets at each entry
  // point; the hook adds the firing thread's own interval to it, and a new
  // coroutine adds its first (NarrowThreadHook). See EnforceLimits.
  std::uint64_t max_instructions_ = 0;           // 0 = unlimited
  mutable std::uint64_t instruction_count_ = 0;  // instructions run this execution
  // The threads whose first count event of this execution has been seen; see
  // InstructionsAt.
  mutable std::array<const lua_State*, 8> counted_threads_{};
  mutable size_t counted_threads_size_ = 0;
  std::uint64_t InstructionsAt(const lua_State* L, int counted) const;

  // Wall-clock timeout (see SetTimeout). deadline_ is the instant the current
  // execution must finish by; it is only read when timeout_ms_ > 0.
  std::uint64_t timeout_ms_ = 0;            // 0 = no timeout
  mutable std::chrono::steady_clock::time_point deadline_;

  // Debug hook state (see SetDebugHook). The callback lives behind a shared_ptr
  // so a dispatch in flight can hold it alive: a hook that calls set_hook or
  // remove_hook from inside itself — "stop tracing after this event" is the
  // obvious use — would otherwise destroy the std::function mid-call.
  std::shared_ptr<DebugHookCallback> debug_hook_;
  int debug_hook_mask_ = 0;                 // LUA_MASK* bits requested
  int debug_count_interval_ = 0;            // requested "count" granularity
  mutable size_t debug_count_tally_ = 0;    // instructions since the last one

  // Nesting depth of ExecutionScope — how many frames of this runtime's C
  // stack may currently be running Lua. See IsExecuting().
  mutable int lua_depth_ = 0;

  // RAII bracket for "Lua may run inside here". Every path that can execute Lua
  // code — *or merely allocate from Lua*, since an allocation can drive a GC
  // step and a __gc finalizer is Lua (CR-10 F1) — opens one; the outermost also
  // starts the per-execution budget, so the two facts that depend on knowing
  // Lua is running — the reentrancy guard (CR-9 F1) and the instruction/
  // wall-clock budget (CR-9 F2) — are maintained in one place instead of at
  // each caller's discretion.
  //
  // Non-throwing and allocation-free, so it is safe to open immediately before
  // a longjmp-capable Lua call: a Lua error unwinds through the enclosing
  // lua_pcall, which returns normally to the scope's owner, and the destructor
  // then runs as usual.
  class ExecutionScope {
   public:
    explicit ExecutionScope(const LuaRuntime* rt) noexcept
        : rt_(rt), outer_frame_(rt->entry_frame_) {
      rt_->entry_frame_ = CurrentFrame(rt_->L_);
      if (rt_->lua_depth_++ == 0) rt_->BeginExecutionBudget();
    }
    ~ExecutionScope() {
      rt_->entry_frame_ = outer_frame_;
      if (--rt_->lua_depth_ == 0) rt_->OnOutermostExit();
    }
    ExecutionScope(const ExecutionScope&) = delete;
    ExecutionScope& operator=(const ExecutionScope&) = delete;

   private:
    const LuaRuntime* rt_;
    const void* outer_frame_;
  };

  // The frame running on the main state when the innermost ExecutionScope was
  // opened, or nullptr when there was none: where DisarmMessageHandler's search
  // leaves what this entry into Lua runs.
  mutable const void* entry_frame_ = nullptr;
  static const void* CurrentFrame(lua_State* L) noexcept {
    lua_Debug ar;
    return L != nullptr && lua_getstack(L, 0, &ar) != 0 ? ar.i_ci : nullptr;
  }

  // abort() state (see RequestAbort). Mutable because the outermost
  // ExecutionScope — which holds a const runtime — is what ends it.
  mutable bool abort_requested_ = false;
  mutable bool raising_abort_ = false;  // PushAbortError's own pcall must not re-enter it
  mutable LuaPtr abort_error_;
  // The non-main thread armed for the abort, pinned in the registry so it
  // cannot be collected before its hook is restored, and the hook it had.
  mutable int abort_thread_ref_ = LUA_NOREF;
  lua_Hook abort_saved_hook_ = nullptr;
  int abort_saved_mask_ = 0;
  int abort_saved_count_ = 0;

  // A limit's or cancel()'s state (see EnforceLimits). `limit_raised_` is
  // the one catchable error this run has been given, or nullptr. `stop_reason_` is set
  // when it carried on regardless: raised again at every event until the
  // outermost ExecutionScope exits, like an abort. A literal, because it is
  // raised from frames that may hold nothing with a destructor.
  mutable const char* limit_raised_ = nullptr;
  mutable const char* stop_reason_ = nullptr;
  // The error in flight is DisarmMessageHandler's out-of-memory stand-in.
  mutable bool raised_as_oom_ = false;
  void RaiseIfStopping(lua_State* L) const;
  void EnforceLimits(lua_State* L, std::uint64_t instructions) const;
  [[nodiscard]] const char* InterruptReason() const;
  void RaiseLimit(lua_State* L, const char* reason) const;
  static int StopRunner(lua_State* L);
  int RaiseSwallowedStop(lua_State* L, int status, int below, int handler) const;
  void ArmForStop(lua_State* L) const;
  void DisarmMessageHandler(lua_State* L) const;
  void RestoreStopError(lua_State* L) const;
  void RestoreThreadHook(lua_State* L) const;

  // The coroutine library's own create and wrap, behind LuaCoroutineCreate and
  // LuaCoroutineWrap. nullptr when that library is not loaded.
  lua_CFunction coroutine_create_ = nullptr;
  lua_CFunction coroutine_wrap_ = nullptr;
  void InstallLimitGuards(lua_State* L);
  static const LuaRuntime* GuardThreadCreation(lua_State* L);
  // The interval a new coroutine's hook starts at; see NarrowThreadHook. About
  // what creating and resuming one costs the script in instructions anyway.
  static constexpr int kFirstThreadInterval = 16;
  void NarrowThreadHook(lua_State* thread) const;
  void WidenThreadHook(lua_State* L, int counted) const;
  static int LuaCoroutineCreate(lua_State* L);
  static int LuaCoroutineWrap(lua_State* L);

  // The base library's xpcall, behind LuaXpcall, and whether a script has
  // called it since this state was made (DisarmMessageHandler). What a run may
  // spend looking for a handler is counted in frames walked: about 20 ms.
  static constexpr std::int64_t kHandlerSearchSteps = 20'000'000;
  mutable std::int64_t handler_search_steps_ = kHandlerSearchSteps;
  lua_CFunction stock_xpcall_ = nullptr;
  lua_CFunction stock_pcall_ = nullptr;
  lua_CFunction stock_traceback_ = nullptr;
  // debug.sethook, behind LuaSetHook. nullptr when that library is not loaded.
  lua_CFunction stock_sethook_ = nullptr;
  static int LuaSetHook(lua_State* L);
  // os.exit where the host has said there is no process (RuntimeConfig).
  static int LuaNoExit(lua_State* L);

  // What `warn` calls, and Lua itself for an error in a finalizer: Lua's own
  // way with a warning, which a state from lua_newstate does not come with. Off
  // until the script says `warn("@on")`.
  static void LuaWarn(void* ud, const char* message, int to_be_continued);
  bool warnings_on_ = false;
  bool warning_continues_ = false;
  bool xpcall_used_ = false;
  // Above zero while the core calls a function of its own that no debug hook is
  // to hear of (RefValue).
  int unhooked_calls_ = 0;
  static int LuaXpcall(lua_State* L);

  // Run by the outermost ExecutionScope on exit: ends an abort or a limit's
  // stop, and restores the hooks it armed, and drops the debug-thread record, which can only be
  // stale once no Lua is running. Allocation-free and non-raising.
  void OnOutermostExit() const noexcept;
  // Pushes the abort's error value onto L, protected; falls back to a fixed
  // string if building it fails. Returns before its caller raises, so the
  // caller's frame holds nothing a longjmp would skip.
  void PushAbortError(lua_State* L) const;

  // The thread whose call stack the debug readers (GetStack / GetLocals) walk.
  // Lua has no public "running thread" query, so every place a host callback
  // can be reached from inside Lua records the `lua_State*` it was invoked on,
  // and the readers prefer it over L_: the debug hook, a host callable (host
  // functions, metamethods, class and userdata methods), the output, input and
  // file-reader handlers, JS searchers, and userdata property get / set. Each
  // opens a DebugThreadScope around the callback alone. Without this a hook firing inside a coroutine reported the
  // *resumer's* frames (the main state's) and none of the coroutine's locals.
  // nullptr outside those two windows, where L_ is the right answer.
  mutable lua_State* debug_thread_ = nullptr;

  // RAII bracket for debug_thread_. Restores the previous value rather than
  // clearing it, because the windows nest: a hook callback can call back into
  // Lua, whose own hook or host call opens an inner one. Trivially
  // destructible state only, and the owner always *returns* before its Lua C
  // frame longjmps, so nothing here is skipped by a longjmp.
  class DebugThreadScope {
   public:
    DebugThreadScope(const LuaRuntime* rt, lua_State* L) noexcept
        : rt_(rt), prev_(rt->debug_thread_) {
      rt_->debug_thread_ = L;
    }
    ~DebugThreadScope() { rt_->debug_thread_ = prev_; }
    DebugThreadScope(const DebugThreadScope&) = delete;
    DebugThreadScope& operator=(const DebugThreadScope&) = delete;

   private:
    const LuaRuntime* rt_;
    lua_State* prev_;
  };

  // The state the debug readers inspect: the thread that reached the host, or
  // the main state when nothing did.
  [[nodiscard]] lua_State* DebugTarget() const {
    return debug_thread_ != nullptr ? debug_thread_ : L_;
  }

  void InitState();
  // Opens the libraries and runs InitState under a pcall; see the definition.
  struct StateSetup {
    LuaRuntime* runtime;
    int library_mask;
  };
  void OpenState(int library_mask);
  static int StateSetupRunner(lua_State* L);
  // Starts a fresh per-execution budget: clears the instruction tally and, when
  // a timeout is configured, sets the wall-clock deadline. Called only by
  // ExecutionScope, at the outermost entry into Lua, so the two limits stay in
  // lockstep and a nested re-entry cannot refresh an enclosing budget.
  void BeginExecutionBudget() const;
  // Installs or removes the hook on L_ to reflect max_instructions_ and the
  // debug hook together — see SetDebugHook for how the two share one
  // installation. Newly created coroutine threads inherit the hook from L_
  // (lua_newthread copies the parent's hook), so a single install covers every
  // thread created after it.
  void InstallExecutionHook() const;
  // The single lua_sethook entry point: enforces the instruction budget and
  // cancellation, then dispatches to the user's debug hook.
  static void ExecutionHook(lua_State* L, lua_Debug* ar);
  // `counted` is how many instructions a count event stands for.
  void DispatchDebugHook(lua_State* L, lua_Debug* ar, int counted) const;
  // SetLocal's and SetUpvalue's check on what the VM relies on.
  static DebugWrite CheckDebugWrite(lua_State* L, int kind, LuaPtr& value);
  [[nodiscard]] int UpvalueKindOf(lua_State* target, int function, int index) const;
  static int LibraryMask(const std::vector<std::string>& libraries);
  bool HasPackageLibrary() const;
  void RequireModuleName(const std::string& name) const;
  void PushGlobalTable(const std::string& name) const;
  void PushTableRef(int registry_ref) const;
  static void* LuaAllocator(void* ud, void* ptr, size_t osize, size_t nsize);

  void RegisterKnownUserdataTable() const;
  void RegisterUserdataMetatable() const;
  void RegisterProxyUserdataMetatable() const;
  void RegisterHostFnSentinelMetatable() const;

  // Reclaims a reclaimable host function's entries once its last closure dies.
  void OnHostFnClosureCollected(const std::string& name);
  static int HostFnSentinelGC(lua_State* L);

  static int LuaCallHostFunction(lua_State* L);
  static int UserdataGC(lua_State* L);
  void ReleaseUserdata(lua_State* L, int ref_id);
  static int UserdataIndex(lua_State* L);
  static int UserdataNewIndex(lua_State* L);
  static int UserdataMethodCall(lua_State* L);
  static int ClassIndex(lua_State* L);
  static int AsyncContinuation(lua_State* L, int status, lua_KContext ctx);
  static void ReportThreadError(lua_State* L);
  bool CloseThreadRaised(lua_State* thread) const;
  std::string AsyncStepError(lua_State* thread, bool close) const;

  // Outcome of a host-function bridge body, decided while C++ objects are still
  // alive and acted on only after they have been destroyed. lua_error/lua_yieldk
  // longjmp (skipping C++ destructors), so any error value must be staged on the
  // Lua stack by a function that then *returns*, and the jump performed from a
  // scope with no non-trivial locals.
  enum class HostCallOutcome { Return1, Raise, Yield };
  struct HostCallMessages;

  // The host-call bridge shared by LuaCallHostFunction and UserdataMethodCall:
  // RunHostCall is the body, the three below it are its steps, and
  // FinishHostCall performs the longjmp. See lua-runtime.cpp.
  static HostCallOutcome RunHostCall(lua_State* L, LuaRuntime* runtime,
                                     std::shared_ptr<Function> fn,
                                     std::string_view func_name,
                                     const HostCallMessages& msgs);
  static bool CollectHostCallArgs(lua_State* L, std::string_view func_name,
                                  const HostCallMessages& msgs,
                                  std::vector<LuaPtr>& args);
  static bool InvokeHostCallable(lua_State* L, LuaRuntime* runtime, const Function& fn,
                                 const std::vector<LuaPtr>& args,
                                 std::string_view func_name,
                                 const HostCallMessages& msgs, LuaPtr& result);
  static HostCallOutcome DeliverHostCallResult(lua_State* L, LuaRuntime* runtime,
                                               const LuaPtr& result,
                                               std::string_view func_name,
                                               const HostCallMessages& msgs);
  static int FinishHostCall(lua_State* L, HostCallOutcome outcome);

  // The two halves of `__index`: a method (own table, or the class chain), then
  // a host property. Each returns having destroyed its own C++ locals.
  static bool PushUserdataMethod(lua_State* L, const LuaRuntime* runtime, int ref_id,
                                 bool& has_method_table);
  static bool PushMethodClosure(lua_State* L, int methods_idx);
  static bool PushClassMethod(lua_State* L, const LuaRuntime* runtime,
                              const char* class_name, bool& has_methods);
  static bool StagePropertyRead(lua_State* L, const LuaRuntime* runtime, int ref_id,
                                const char* key, bool has_methods, bool with_position);

  // Error handling: message handler that appends a Lua traceback (leaving
  // structured JS-error tables untouched), a protected-call helper that installs
  // it, and a capture helper that records the structured error value + a display
  // string.
  static int MessageHandler(lua_State* L);
  int ProtectedCall(int nargs, int nresults) const;
  // Calls the function and `nargs` arguments on top of the stack, and returns its
  // results or its error message. Pops all of it either way.
  [[nodiscard]] ScriptResult CallAndCollect(int nargs) const;
  std::string CaptureError(lua_State* L) const;
  LuaPtr StructuredError(lua_State* L) const;
  bool NamesTextError(lua_State* L, int index) const;
  std::optional<int64_t> RaisedErrorId(lua_State* L) const;
  // CaptureError's display-string half, without the side effect of recording
  // the structured value. See the definition.
  std::string ErrorValueToString(lua_State* L) const;
  // The message for the error value a failed protected call left on the stack.
  // Used by all four protected barriers so none of them can invent a cause
  // again (CR-18 F1).
  [[nodiscard]] std::string ProtectedFailureMessage() const;
  [[noreturn]] void ThrowProtectedFailure() const;

  // Runs a pre-pushed C trampoline (function + nargs already on the stack) under
  // lua_pcall so a raising metamethod becomes a std::runtime_error rather than a
  // panic/abort. Used by the table-reference operations, whose refs preserve
  // metatables and can therefore trigger __index/__newindex/__len.
  void ProtectedTableCall(int nargs, int nresults) const;

  // Runs `op` inside a lua_pcall frame so a Lua memory error (LUA_ERRMEM under
  // maxMemory) — or a metamethod raise — becomes a caught std::runtime_error
  // instead of an unprotected panic/abort (M5). `op` may perform Lua allocations
  // and may throw a C++ exception (captured and rethrown after the frame
  // unwinds). It must be self-contained on the Lua stack: a pcall frame can't see
  // the caller's stack slots, so any value `op` needs must be created inside it.
  // The light C-function trampoline is pushed without allocating, so the setup
  // itself can never OOM.
  void RunProtected(const std::function<void()>& op) const;
  // The operation + captured C++ exception for the active RunProtected call.
  struct ProtectedThunk {
    const std::function<void()>* op;
    std::exception_ptr error;
  };
  mutable ProtectedThunk* active_thunk_ = nullptr;
  static int ProtectedThunkRunner(lua_State* L);

  // Converts the value at `index` on `from` inside a lua_pcall frame, so the
  // luaL_ref / table allocations ToLuaValue performs when it materializes a
  // function, thread, userdata or metatabled-table *result* can't raise
  // LUA_ERRMEM (exhausted maxMemory) outside any protected frame — the CR-2 M5
  // documented residual, pinned to a concrete instance by CR-7. Scalars allocate
  // nothing and are converted directly, so the pcall is off the common path.
  // The frame always runs on the main state (a suspended coroutine can't be
  // called into); a value living on another thread is copied across first, which
  // is equivalent because the registry the refs land in is shared.
  LuaPtr ToLuaValueProtected(lua_State* from, int index) const;
  LuaPtr ConvertProtected(lua_State* from, int index) const;
  void CollectValues(lua_State* from, int first, int count, std::vector<LuaPtr>& out) const;

  // The tally of the conversion in progress, and how it is charged.
  mutable ConversionTally conversion_;
  static constexpr std::uint64_t kConversionPollTicks = 1024;
  void ChargeConversion(size_t bytes) const;
  static void ChargeConversion(lua_State* L, size_t bytes);
  [[noreturn]] void StopConversion(const char* reason) const;

  // RAII: one conversion's tally. Everything that converts a value, or a list of
  // them, out of Lua holds one across the whole of it; `conversion-metering` in
  // tools/invariants checks that. They nest (a finalizer or a metamethod can
  // start a conversion inside another), so the outer tally is put back.
  //
  // Skipping the destructor is harmless, and a longjmp out of a bridge's
  // argument list does: the next meter starts from nothing whatever it finds.
  class ConversionMeter {
   public:
    explicit ConversionMeter(const LuaRuntime* rt, ConversionTally* carried = nullptr) noexcept
        : rt_(rt), carried_(carried) {
      if (rt_ == nullptr) return;
      outer_ = rt_->conversion_;
      rt_->conversion_ = carried_ != nullptr ? *carried_ : ConversionTally{};
    }
    ~ConversionMeter() {
      if (rt_ == nullptr) return;
      if (carried_ != nullptr) *carried_ = rt_->conversion_;
      rt_->conversion_ = outer_;
    }
    ConversionMeter(const ConversionMeter&) = delete;
    ConversionMeter& operator=(const ConversionMeter&) = delete;

   private:
    const LuaRuntime* rt_;
    ConversionTally* carried_;
    ConversionTally outer_;
  };
  // The result + captured C++ exception for the active ToLuaValueProtected call.
  struct ProtectedConvert {
    LuaPtr result;
    std::exception_ptr error;
  };
  mutable ProtectedConvert* active_convert_ = nullptr;
  static int ProtectedConvertRunner(lua_State* L);

  // Pushes a value onto `L` inside its own lua_pcall frame (CR-8 F6). The
  // host-call bridges (LuaCallHostFunction, UserdataMethodCall, UserdataIndex,
  // ClassIndex) run inside the caller's pcall, but an LUA_ERRMEM raised by
  // PushLuaValue's allocations would longjmp straight to that pcall, skipping
  // the destructors of the bridge's live C++ locals — the args vector, the
  // result holder, and any registry slots they own. This turns the raise into
  // a status code: returns LUA_OK with the pushed value on top, or the pcall
  // error status with the error message on top (Lua's preallocated
  // memory-error string for ERRMEM), so control returns normally and the
  // bridge's locals are destroyed before it re-raises via lua_error. A C++
  // exception from the conversion (depth/stack limits) is rethrown in normal
  // control flow. Static, and the descriptor travels as a light-userdata
  // argument (pushing one never allocates), so it works on whichever thread
  // the bridge was invoked on without a registry read.
  //
  // Precondition: being static, this is the one protected-frame helper that
  // cannot open an ExecutionScope. It does not need to — every call site is a
  // host bridge already running inside an enclosing scope, so the depth is
  // never 0 here. A future caller reaching this from depth 0 would push its
  // allocations (and any GC step they drive) outside the reentrancy guard, so
  // it must open a scope itself (CR-10 F3).
  struct ProtectedPush {
    const LuaPtr* value;
    std::exception_ptr error;
  };
  static int PushLuaValueProtected(lua_State* L, const LuaPtr& value);
  static int ProtectedPushRunner(lua_State* L);

  // Pushes a call's arguments onto the main state inside a lua_pcall frame.
  // CallFunction and both resumes stage their arguments at depth 0, with no
  // pcall anywhere below them, so an argument larger than what `maxMemory` had
  // left was an unprotected LUA_ERRMEM: the panic handler aborted the process.
  // A script could arrange that by filling its memory and waiting for the host
  // to pass it anything. Throws std::runtime_error, having pushed nothing.
  //
  // Arguments that cannot allocate are pushed directly, which keeps the pcall
  // off the common path — and keeps a `call` debug hook from seeing a C frame
  // the script did not make. The caller holds the ExecutionScope and has
  // reserved the stack.
  struct ProtectedStage {
    const std::vector<LuaPtr>* args;
    std::exception_ptr error;
  };
  void StageArguments(const std::vector<LuaPtr>& args) const;
  void StageResumeValues(lua_State* thread, const std::vector<LuaPtr>& args) const;
  static bool PushAllocates(const LuaPtr& value);
  static int ProtectedStageRunner(lua_State* L);

  // Keeps a coroutine alive while it runs, whatever happens to its ref.
  [[nodiscard]] bool AnchorThread(const LuaThreadRef& thread_ref) const;

  // luaL_loadfilex under protection; see the definition.
  struct ProtectedLoadFile {
    const char* path;
    const char* mode;
    int status;
  };
  [[nodiscard]] int LoadFileProtected(const std::string& filepath) const;
  [[nodiscard]] int LoadNamedFile(const std::string& filepath,
                                  const std::string& chunk_name) const;
  static int ProtectedLoadFileRunner(lua_State* L);

  // Reads _G[name] inside a lua_pcall frame — so both an __index metamethod
  // installed via setmetatable(_G, ...) (M4) and the allocation of the key
  // string (M5) surface as a std::runtime_error instead of an unprotected panic
  // — and leaves the resulting value on top of the stack. The name is handed to
  // the trampoline out-of-band via `active_global_name_` rather than pushed as
  // an argument, because pushing it is itself the allocation being protected.
  void PushProtectedGlobal(const std::string& name) const;
  mutable const std::string* active_global_name_ = nullptr;
  static int ProtectedGlobalGetRunner(lua_State* L);

  // I/O redirection and chunk-loading guards
  void InstallOutputRedirection() const;
  static void WrapWrite(lua_State* L, int table, int stdout_idx, const char* current_file);
  [[nodiscard]] bool HasOutputHandler() const;
  static int ProtectedTableICollect(lua_State* L);
  static int LuaPrint(lua_State* L);
  static int LuaIoWrite(lua_State* L);
  // io.read wrapper (P4a). Upvalue 1 is the original io.read, used whenever no
  // handler is installed.
  static int LuaIoRead(lua_State* L);
  static bool ReadThroughInputHandler(lua_State* L, const LuaRuntime* runtime,
                                      int nargs, int& pushed);
  // Returns false only when a non-table global `io` blocks the install; see
  // SetInputHandler. Sets io_synthesized_ when it creates the table itself.
  bool InstallInputRedirection();
  void RemoveInputRedirection();
  // `L` as for DispatchOutput.
  [[nodiscard]] std::optional<std::string> DispatchInput(lua_State* L,
                                                       const LuaPtr& format) const;
  // dofile / loadfile over the file reader (P4b).
  static int LuaLoadFile(lua_State* L);
  static int LuaDoFile(lua_State* L);
  void InstallFileReader() const;
  void RemoveFileReaderOverrides() const;
  // `L` as for DispatchOutput.
  [[nodiscard]] std::optional<std::string> DispatchFileRead(lua_State* L,
                                                          const std::string& path) const;
  // Shared body of both overrides; a member so it can reach DispatchFileRead.
  static int LoadFromReader(lua_State* L, const LuaRuntime* runtime, const char* path,
                            const char* mode);
  // Text-only stand-ins for the standard library's four routes to the undumper
  // (E3). Each loads with mode "t" itself; none can reach the function it
  // replaces, so neither can a script holding `debug`.
  static int SafeLoad(lua_State* L);
  static int SafeLoadFile(lua_State* L);
  static int SafeDoFile(lua_State* L);
  static int SafeLuaSearcher(lua_State* L);
  // The two shapes a denied filesystem door takes: raise (a function a script
  // called directly) or report (a `require` searcher, whose contract is to
  // return a reason string so the next searcher still gets its turn).
  static bool PreserveTableKeys(lua_State* L);

  // ToLuaValue and PushLuaValue, one function per kind of value that needs
  // more than a line. They recurse through the two public entry points, so the
  // depth and stack-headroom checks there cover every level.
  static LuaPtr TableToLuaValue(lua_State* L, int abs_index, int depth);
  static LuaPtr PlainTableToMap(lua_State* L, int abs_index, int depth);
  static LuaPtr UserdataToLuaValue(lua_State* L, int abs_index);
  static int RefValue(lua_State* L, int abs_index);
  static int ProtectedRefRunner(lua_State* L);
  static void RequireStored(lua_State* L, const LuaPtr& value, const std::string& key);
  static void RequireStored(lua_State* L, const LuaPtr& value, size_t index);
  static void PushArrayValue(lua_State* L, const LuaArray& array, int depth);
  static void PushMapValue(lua_State* L, const LuaTable& map, int depth);
  static void PushUserdataValue(lua_State* L, const LuaUserdataRef& ref);
  static int DeniedFileDoor(lua_State* L);
  static int DeniedFileDoorNil(lua_State* L);
  static int DeniedSearcher(lua_State* L);
  // The stock functions those replace, noted when the libraries are opened. Null
  // for one whose library was not loaded.
  struct StockLoaders {
    lua_CFunction load = nullptr;
    lua_CFunction loadfile = nullptr;
    lua_CFunction dofile = nullptr;
    lua_CFunction lua_searcher = nullptr;  // package.searchers[2]
  };
  StockLoaders stock_loaders_;
  void CaptureStockLoaders(lua_State* L);
  void SwapLuaSearcher(bool allow) const;
  // SetFilesystemAccess's three ways of closing a door.
  void DenyFileGlobal(const char* name, bool raises) const;
  void DenyFileField(int table_idx, const char* table, const char* field,
                     bool raises) const;
  void DenyFileSearchers(int pkg) const;
  // RegisterClass's copy of the base class's metamethods (C4).
  void InheritClassMetamethods(int mt_idx, const char* parent_mt_name) const;
  static int JsSearcher(lua_State* L);
};

} // namespace lua_core
