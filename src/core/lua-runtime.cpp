#include "lua-runtime.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <random>

namespace lua_core {

const char* FailureText(const std::exception& e) noexcept {
  const char* text = e.what();
  // By its text, since the addon is built without RTTI.
  return std::strcmp(text, std::bad_alloc().what()) == 0 ? "not enough memory" : text;
}

namespace {
constexpr std::string_view kEncodedNul = "\xC0\x80";
}  // namespace

std::string EncodeNuls(std::string text) {
  for (size_t at = text.find('\0'); at != std::string::npos; at = text.find('\0', at)) {
    text.replace(at, 1, kEncodedNul);
  }
  return text;
}

std::string RestoreNuls(std::string text) {
  for (size_t at = text.find(kEncodedNul); at != std::string::npos;
       at = text.find(kEncodedNul, at)) {
    text.replace(at, kEncodedNul.size(), 1, '\0');
  }
  return text;
}

std::string FailureMessage(const std::exception& e) { return RestoreNuls(FailureText(e)); }

void RequireArrayRoom(const std::uint32_t count) {
  if (count <= LuaArray().max_size()) return;
  throw std::runtime_error("not enough memory for an array of " + std::to_string(count) +
                           " elements");
}

namespace {
// Its address is the key a registered class's metatable holds the class name
// under: one no script can write, and reading it allocates nothing.
constexpr char kClassMarkerKey = 0;

// Its address is the registry key of a table, weak in its values, from each
// ref_id to the userdata Lua has for it. Lua empties such an entry before it
// finalizes the userdata, so what is found here is alive.
constexpr char kKnownUserdataKey = 0;

// Restores the Lua stack top when it goes out of scope.
//
// **Never declare one inside a RunProtected / ProtectedTableCall thunk.** It is
// redundant there and, on Windows, actively destroys the error being reported.
//
// Redundant, because every protected frame is entered as `lua_pcall(L, n, 0, 0)`
// and a pcall truncates to the called function's slot on *all three* exits: a
// normal return, a C++ throw the trampoline catches and turns into `return 0`,
// and a Lua error. Nothing the thunk leaves on the stack can survive the call.
//
// Destructive, because whether a longjmp runs C++ destructors is
// platform-defined, and the two platforms this project targets disagree. Lua is
// linked as C, so `luaD_throw` is a `longjmp`. Under clang/macOS that jump skips
// destructors — the assumption this file is written against, stated in the
// HostCallOutcome comment in lua-runtime.h and in the field-accessor block
// further down.
// MSVC's `longjmp`, in a translation unit built with /EHsc, unwinds instead and
// runs them. A `lua_settop` firing there lands between the raise and Lua's own
// bookkeeping, and `luaD_seterrorobj` then reads the error from `L->top - 1`:
//
//     setobjs2s(L, oldtop, L->top - 1);  /* error message on current top */
//
// With the stack already truncated, `L->top - 1` is whatever sits lower — in
// practice the trampoline itself, so every raise from a guarded thunk was
// reported to JS as "function: 000001E6FFCDBC30" instead of its real message.
//
// Use it at function scope outside a protected frame, where the restore happens
// during ordinary C++ unwinding and is what you want.
struct StackGuard {
  lua_State* L;
  int top;
  explicit StackGuard(lua_State* s) : L(s), top(lua_gettop(s)) {}
  ~StackGuard() { lua_settop(L, top); }
  StackGuard(const StackGuard&) = delete;
  StackGuard& operator=(const StackGuard&) = delete;
};

// Best-effort write to the process's stdout, for when there is no output handler
// (or it declined). A short write has no caller to report to, hence the cast.
void WriteStdout(const char* data, const size_t len) {
  (void)std::fwrite(data, 1, len, stdout);
}

// The message handler DisarmMessageHandler installs: [message] -> [message].
int PassMessage(lua_State* /*L*/) { return 1; }

// The property name at argument 2 of a userdata metamethod, or nullptr for a key
// that names none. A float with an integer value is spelled as the integer:
// `u[4/2]` is `u[2]` in Lua, and was the property "2.0" here.
const char* PropertyKey(lua_State* L) {
  if (lua_type(L, 2) == LUA_TNUMBER) {
    int exact = 0;
    const lua_Integer integer = lua_tointegerx(L, 2, &exact);
    if (exact != 0) {
      lua_pushinteger(L, integer);
      lua_replace(L, 2);
    }
  }
  return lua_tostring(L, 2);
}

// Runs `push` — which leaves exactly one value on the stack it is given — inside
// a lua_pcall frame. On a failure the pcall's message is there instead, so the
// caller has something to raise either way. Returns the pcall's status.
//
// For staging an error while C++ objects are alive. The text is often a host
// exception's, of any length, and pushing it raises LUA_ERRMEM when `maxMemory`
// has less than that left: a longjmp out of a `catch` block, which freed neither
// the exception nor anything else the frame held. A script could repeat that at
// will, and none of it counted against its limit.
template <typename Push>
int StageProtected(lua_State* L, Push push) {
  lua_pushcfunction(L, [](lua_State* inner) -> int {  // light: never raises
    (*static_cast<Push*>(lua_touserdata(inner, 1)))(inner);
    return 1;
  });
  lua_pushlightuserdata(L, &push);  // a value, not an allocation
  return lua_pcall(L, 1, 1, 0);
}

// Appends the text of an exception (EncodeNuls) or of anything else.
void AddText(luaL_Buffer* buffer, std::string_view text) {
  for (size_t at = text.find(kEncodedNul); at != std::string_view::npos;
       at = text.find(kEncodedNul)) {
    luaL_addlstring(buffer, text.data(), at);
    luaL_addchar(buffer, '\0');
    text.remove_prefix(at + kEncodedNul.size());
  }
  luaL_addlstring(buffer, text.data(), text.size());
}

// lua_pushfstring for a format that has only `%s` in it, one for each of
// `texts`. Those are sized: Lua's own ends each at its first NUL, and an error
// message is made of what scripts and callers wrote.
void PushText(lua_State* L, const char* format, const std::string_view* texts) {
  luaL_Buffer buffer;
  luaL_buffinit(L, &buffer);
  while (*format != '\0') {
    if (format[0] == '%' && format[1] == 's') {
      AddText(&buffer, *texts++);
      format += 2;
    } else {
      luaL_addchar(&buffer, *format++);
    }
  }
  luaL_pushresult(&buffer);
}

// PushText, protected.
template <typename... Args>
void StageMessage(lua_State* L, const char* format, const Args... args) {
  const std::array<std::string_view, sizeof...(Args)> texts{std::string_view(args)...};
  StageProtected(L, [&](lua_State* inner) { PushText(inner, format, texts.data()); });
}

// The same behind luaL_error's "chunk:line: " prefix. Level 2 from inside the
// protected frame is the level 1 its caller would have named.
template <typename... Args>
void StageLocatedMessage(lua_State* L, const char* format, const Args... args) {
  const std::array<std::string_view, sizeof...(Args)> texts{std::string_view(args)...};
  StageProtected(L, [&](lua_State* inner) {
    luaL_where(inner, 2);
    PushText(inner, format, texts.data());
    lua_concat(inner, 2);
  });
}

// Raises `format` with `text` in it, behind luaL_error's prefix if `located`.
// For a frame that holds nothing with a destructor.
int RaiseText(lua_State* L, const bool located, const char* format,
              const std::string_view text) {
  luaL_where(L, located ? 1 : -1);
  PushText(L, format, &text);
  lua_concat(L, 2);
  return lua_error(L);
}

// The string at `index`, whole, while it stays there. Empty for anything else: a
// number would have to be made into a string, which can raise.
std::string_view ViewAt(lua_State* L, const int index) {
  if (lua_type(L, index) != LUA_TSTRING) return {};
  size_t size = 0;
  const char* text = lua_tolstring(L, index, &size);
  return {text, size};
}

std::string TextAt(lua_State* L, const int index) { return std::string(ViewAt(L, index)); }

// Stages an "Error reading property" message on the Lua stack. `with_position`
// reproduces luaL_error's "chunk:line: " location prefix.
void StagePropertyReadError(lua_State* L, const bool with_position,
                            const std::string_view key, const char* what) {
  constexpr const char* kFormat = "Error reading property '%s': %s";
  if (with_position) {
    StageLocatedMessage(L, kFormat, key, what);
  } else {
    StageMessage(L, kFormat, key, what);
  }
}

// True if a table is a dense 1..n integer-keyed sequence. Order-independent:
// counts integer keys in [1, rawlen] and requires every slot to be present, so
// it does not depend on lua_next iteration order (which only tracks insertion
// order for the array part).
bool isSequentialArray(lua_State* L, int index) {
  const int abs_index = lua_absindex(L, index);
  const auto len = static_cast<lua_Integer>(lua_rawlen(L, abs_index));
  lua_Integer int_keys = 0;
  lua_pushnil(L);
  while (lua_next(L, abs_index) != 0) {
    if (!lua_isinteger(L, -2)) {
      lua_pop(L, 2);
      return false;
    }
    if (const lua_Integer k = lua_tointeger(L, -2); k < 1 || k > len) {
      lua_pop(L, 2);
      return false;  // an integer key outside [1, #t] means it's not a sequence
    }
    ++int_keys;
    lua_pop(L, 1);
  }
  return int_keys == len;  // every slot 1..len present and nothing else
}

// Pushes a table key as an integer when it is exactly how that integer is
// written, otherwise as a string. PushFieldKey, below, is what lets a string key
// that looks like an integer be reached as well.
//
// Exactly, because this reads a key JavaScript turned into text, and it writes
// an integer one way only. "007", "-0", "+7", " 7" and "7\0x" are strings: read
// as integers they answered with, and wrote to, some other entry of the table.
// So is a value past int64, rather than being silently clamped.
void PushTableKey(lua_State* L, const std::string& key) {
  const bool may_be_integer =
      !key.empty() && (key[0] == '-' || std::isdigit(static_cast<unsigned char>(key[0])) != 0);
  if (may_be_integer) {
    const long long int_key = strtoll(key.c_str(), nullptr, 10);
    if (std::to_string(int_key) == key) {
      lua_pushinteger(L, static_cast<lua_Integer>(int_key));
      return;
    }
  }
  lua_pushlstring(L, key.data(), key.size());
}

// Pushes the float key whose text is exactly `key`, and returns true; pushes
// nothing and returns false if there is none.
bool PushFloatKey(lua_State* L, const std::string& key) {
  if (key == "inf" || key == "-inf") {
    lua_pushnumber(L, key[0] == '-' ? -HUGE_VAL : HUGE_VAL);
    return true;
  }
  if (lua_stringtonumber(L, key.c_str()) == 0) return false;
  std::array<char, LUA_N2SBUFFSZ> text{};
  (void)lua_numbertocstring(L, -1, text.data());
  if (key == text.data()) return true;
  lua_pop(L, 1);
  return false;
}

// Whether the table at `table` holds an entry for the key on top of the stack.
bool RawHasKey(lua_State* L, const int table) {
  lua_pushvalue(L, -1);
  const bool present = lua_rawget(L, table) != LUA_TNIL;
  lua_pop(L, 1);
  return present;
}

// Pushes the key of the table at `table` that a JavaScript property called `key`
// stands for. A property name is text, so "1" is how the integer 1, the string
// "1" and, for "1.5", a float are all listed. The integer comes first where
// there is one; an entry that is only there under the other spelling is found
// under it. It used to be listed by Object.keys and read as undefined, and a
// write to it made a second entry beside it. A key the table does not have is
// the integer, so that is what a new entry and `__index` get.
void PushFieldKey(lua_State* L, const int table, const std::string& key) {
  PushTableKey(L, key);
  // Not a table when the handle was released: the caller's own access raises.
  if (!lua_istable(L, table) || RawHasKey(L, table)) return;
  if (lua_isinteger(L, -1)) {
    lua_pushlstring(L, key.data(), key.size());
  } else if (!PushFloatKey(L, key)) {
    return;
  }
  if (RawHasKey(L, table)) {
    lua_remove(L, -2);
  } else {
    lua_pop(L, 1);
  }
}

// `lua_setfield` for a key that may contain a NUL: assigns the value on top of
// the stack to `key` of the table just below it, and pops the value.
void SetFieldSized(lua_State* L, const std::string& key) {
  lua_pushlstring(L, key.data(), key.size());
  lua_insert(L, -2);
  lua_settable(L, -3);
}

// Pushes an explicitly-typed table key. Unlike the string overload above, a
// string alternative is always pushed as a Lua string — no numeric coercion —
// so a genuine string key like "123" is reachable and distinct from integer
// key 123. (Lua itself normalizes a float key with an exact integer value to an
// integer key, so `1.0` and `1` address the same slot, matching Lua semantics.)
void PushTableKey(lua_State* L, const lua_core::TableKey& key) {
  std::visit([L](const auto& k) {
    using T = std::decay_t<decltype(k)>;
    if constexpr (std::is_same_v<T, std::string>) {
      lua_pushlstring(L, k.data(), k.size());
    } else if constexpr (std::is_same_v<T, int64_t>) {
      lua_pushinteger(L, static_cast<lua_Integer>(k));
    } else if constexpr (std::is_same_v<T, bool>) {
      lua_pushboolean(L, k ? 1 : 0);
    } else {  // double
      lua_pushnumber(L, static_cast<lua_Number>(k));
    }
  }, key);
}

// Makes `getmetatable` answer `label` instead of the metatable on top of the
// stack. A host object's metatable is shared by every object of its kind and
// carries the finalizer, so a script holding it could call `__gc` by hand — which
// detached the host object from a live userdata — or replace `__index` for all
// of them.
void LockMetatable(lua_State* L, const char* label) {
  lua_pushstring(L, label);
  lua_setfield(L, -2, "__metatable");
}

// Protected trampolines for metamethod-triggering table-ref operations. Each is
// run under lua_pcall (see LuaRuntime::ProtectedTableCall) so a raising
// __index/__newindex/__len is caught instead of aborting the process. They hold
// no C++ locals, so the longjmp on raise has nothing to skip.
// (The former ProtectedTableGet/ProtectedTableSet trampolines are gone: the
// field accessors now do the gettable/settable inside a RunProtected frame that
// also covers staging the key and value, which those trampolines could not.)
int ProtectedTableLen(lua_State* L) {   // [t] -> [len]
  lua_pushinteger(L, luaL_len(L, 1));
  return 1;
}
// [t] -> [flat array: k1, v1, k2, v2, ...]. Snapshots the whole traversal into a
// fresh Lua array so the caller can convert to C++ *after* lua_next is done.
//
// The flattening is what makes TablePairs safe, and it is not an optimization:
// converting a value calls ToLuaValueProtected, which is a lua_pcall, and a
// pcall allocates, and an allocation can drive a GC step whose __gc finalizer is
// arbitrary Lua that can re-enter the host and add a key to the very table under
// iteration — which Lua's manual makes undefined for lua_next. Driven at CR-15
// F2: a 200-entry table yielded 2682 entries. Nothing here allocates per entry
// beyond the array's own growth, and the traversal is over before any user code
// can run. This mirrors what ProtectedTableICollect already does for ipairs, and
// TableIPairs' comment already gave the reason in the neighbouring case.
//
// The second argument is true for a table that becomes a `Map` under
// `strictConversion`, whose caller does not see what was left out: there a
// skipped key is an error.
int ProtectedTablePairsCollect(lua_State* L) {  // [t, refuse] -> [k1,v1,k2,v2,...]
  const bool refuse_dropped = lua_toboolean(L, 2) != 0;
  lua_settop(L, 1);
  lua_newtable(L);
  lua_Integer n = 0;
  lua_pushnil(L);
  while (lua_next(L, 1) != 0) {
    // Skip keys the caller has no way to express, so the snapshot stays a
    // faithful list of what will actually be emitted.
    //
    // **Booleans are emitted (August 7, 2026), and the reason the old rule
    // excluded them is worth keeping.** It read "only string and number keys
    // survive the crossing", which is true of a Lua table converted to a JS
    // *object* — a property name is text — and was inherited from that path.
    // It does not hold here: `TablePairs` has exactly one caller,
    // `handle.pairs()`, which emits `[key, value]` tuples and converts the key
    // as a *value*. A boolean key crosses as a JS boolean with nothing lost.
    // The old rule dropped it silently, which is the §5 loss class appearing in
    // the API `LIMITATIONS.md` §5 nominates as the way *out* of that class.
    //
    // Table/function/userdata keys are still skipped: `get`/`set`/`has` take
    // no such key, so emitting one would produce an entry the caller could not
    // address — an asymmetry worse than the honest omission. That residue is
    // documented on `pairs()` rather than left to be discovered.
    if (const int kt = lua_type(L, -2);
        kt != LUA_TSTRING && kt != LUA_TNUMBER && kt != LUA_TBOOLEAN) {
      if (refuse_dropped) {
        return luaL_error(L,
          "strict conversion: a Lua table key of type '%s' would be dropped "
          "converting this table to a Map, which can only have string, number and "
          "boolean keys here. Read the table in place with get_global_ref() to "
          "keep such keys.", lua_typename(L, kt));
      }
      lua_pop(L, 1);
      continue;
    }
    lua_pushvalue(L, -2);       // key copy (lua_next needs the original kept)
    lua_rawseti(L, 2, ++n);
    lua_rawseti(L, 2, ++n);     // consumes the value, leaving the key on top
  }
  return 1;
}

// [t] -> [k1,k2,...]. The keys-only sibling of ProtectedTablePairsCollect, and
// it exists for the same reason that one does: the traversal has to be over
// before any conversion runs, because converting allocates and an allocation
// can reach a __gc finalizer that adds a key to the very table under a live
// lua_next cursor (CR-15 F2, where a 200-entry table yielded 2682 entries).
//
// **This is what makes a "lazy" table iterator possible at all.** A cursor that
// stayed open across a JS `next()` return would hand that same undefined
// behaviour to any caller who mutated the table mid-loop — a far wider window
// than a finalizer, since arbitrary JS runs between two `next()` calls. So the
// key *set* is snapshotted here, up front, and only the values are read lazily.
// Same key filter as the pairs collector: what the caller can address.
// Converts the snapshotted table key on top of the stack to a LuaValue. One
// function rather than one per collector: TablePairs and TableKeys both need
// it, and a key-type rule split across two sites is this tree's most repeated
// defect shape (CORRECTNESS.md §15.3, "fix classes, not sites").
LuaPtr KeyAtTop(lua_State* L) {
  if (lua_type(L, -1) == LUA_TSTRING) {
    size_t len = 0;
    const char* str = lua_tolstring(L, -1, &len);
    return std::make_shared<LuaValue>(LuaValue::from(std::string(str, len)));
  }
  if (lua_type(L, -1) == LUA_TBOOLEAN) {
    // Checked before the integer branch on purpose: lua_isinteger is false for
    // a boolean, but lua_tonumber would coerce one to 0/1 in the fallthrough,
    // so an unchecked order would report `t[true]` as the number key 1 and
    // collide with a real integer key.
    return std::make_shared<LuaValue>(LuaValue::from(lua_toboolean(L, -1) != 0));
  }
  if (lua_isinteger(L, -1)) {
    return std::make_shared<LuaValue>(LuaValue::from(static_cast<int64_t>(lua_tointeger(L, -1))));
  }
  return std::make_shared<LuaValue>(LuaValue::from(static_cast<double>(lua_tonumber(L, -1))));
}

int ProtectedTableKeysCollect(lua_State* L) {  // [t] -> [k1,k2,...]
  lua_newtable(L);
  lua_Integer n = 0;
  lua_pushnil(L);
  while (lua_next(L, 1) != 0) {
    lua_pop(L, 1);  // drop the value; only the key is wanted
    if (const int kt = lua_type(L, -1);
        kt == LUA_TSTRING || kt == LUA_TNUMBER || kt == LUA_TBOOLEAN) {
      lua_pushvalue(L, -1);     // key copy (lua_next needs the original kept)
      lua_rawseti(L, 2, ++n);
    }
  }
  return 1;
}

// The text an error value has for itself, in the order every door asks: what its
// `__tostring` returns, then a table's own `message`, if that is a string. Pushes
// it and returns true, or pushes nothing. Raises: it runs user Lua and allocates.
bool PushRendering(lua_State* L, const int abs_index) {
  if (!luaL_callmeta(L, abs_index, "__tostring")) return false;
  if (lua_type(L, -1) == LUA_TSTRING) return true;
  lua_pop(L, 1);
  return false;
}

bool PushOwnMessage(lua_State* L, const int abs_index) {
  if (!lua_istable(L, abs_index)) return false;
  lua_pushstring(L, "message");
  lua_rawget(L, abs_index);  // raw: won't fire __index on a user error object
  if (lua_type(L, -1) == LUA_TSTRING) return true;
  lua_pop(L, 1);
  return false;
}

// The text of an error value: [value, whether to ask its __tostring] -> [string].
// Without one of its own it is what `tostring` says, or no string at all where
// that is not to be asked.
//
// Run under lua_pcall, and *both* halves need it. A raising __tostring is the
// obvious one. The key push is the other: interning "message" allocates, and an
// error reported because memory ran out is where that fails. It was made outside
// the pcall until December 2026, where an ERRMEM has no handler and Lua aborts
// the process; a script could arrange it.
int ProtectedErrorText(lua_State* L) {
  const bool ask = lua_toboolean(L, 2) != 0;
  if (ask && PushRendering(L, 1)) return 1;
  if (PushOwnMessage(L, 1)) return 1;
  if (!ask) return 0;
  luaL_tolstring(L, 1, nullptr);
  return 1;
}

// Whether a Lua table key survives becoming a JavaScript property name.
//
// A Lua key is a byte string; a JS property name is text. Anything that is not
// *strictly* valid UTF-8 therefore **loses a whole table entry rather than
// mangling one byte** — which is what makes it a §5 structural loss rather than
// the §2 representation one: each bad byte decodes to U+FFFD, so `"\xFF"` and
// `"\xFE"` become the **same** property and one value is discarded. Which one
// survives depends on lua_next order, the same unpredictability the
// number/string collision has.
//
// An embedded NUL is not such a loss. It used to be, while the binding named
// properties from C strings; it names them from sized ones now, so `"a\0b"`
// arrives whole.
//
// "Strictly" is load-bearing and was settled by driving each case rather than
// by reading the spec: overlong encodings (`C0 AF`) and WTF-8 lone surrogates
// (`ED A0 80`) are *also* replaced with U+FFFD on the way out — the lone
// surrogate becomes three of them — so they are losses too, even though the
// surrogate case survives in the JS->Lua direction and is documented as
// surviving there. Accepting them here would refuse nothing and lose data
// anyway; refusing a sequence that actually round-trips would be worse still,
// so the predicate is exactly the set measured to arrive unchanged.
//
// This asks a different question from `luaL_checkstring`-style validation: not
// "is this text" but "does this survive the crossing byte-for-byte".
bool KeySurvivesCrossing(const std::string& key) {
  const auto* p = reinterpret_cast<const unsigned char*>(key.data());
  const auto* const end = p + key.size();
  while (p < end) {
    if (*p < 0x80) {  // ASCII, the overwhelmingly common case, one branch
      ++p;
      continue;
    }
    int len = 0;
    unsigned int cp = 0;
    if ((*p & 0xE0) == 0xC0) { len = 2; cp = *p & 0x1FU; }
    else if ((*p & 0xF0) == 0xE0) { len = 3; cp = *p & 0x0FU; }
    else if ((*p & 0xF8) == 0xF0) { len = 4; cp = *p & 0x07U; }
    else { return false; }  // a continuation byte or 0xF8+ leads nothing
    if (end - p < len) return false;  // truncated at the end
    for (int i = 1; i < len; ++i) {
      if ((p[i] & 0xC0) != 0x80) return false;
      cp = (cp << 6U) | (p[i] & 0x3FU);
    }
    // Overlong: a code point encoded in more bytes than it needs. Rejected
    // because the decoder does, and because it is the classic way to smuggle a
    // byte past a check that compares encoded forms.
    static constexpr std::array<unsigned int, 5> kMinForLen = {0, 0, 0x80, 0x800, 0x10000};
    if (cp < kMinForLen[len] || cp > 0x10FFFF) return false;
    if (cp >= 0xD800 && cp <= 0xDFFF) return false;  // lone surrogate
    p += len;
  }
  return true;
}

// Where a source file's Lua begins: after a UTF-8 byte order mark, and at the
// end of a first line that starts with '#' (a Unix shebang). What the real
// `dofile` and `loadfile` skip. The newline stays, so line numbers are right —
// except before a binary chunk, which must open with its signature.
size_t SourceStart(const std::string& source) {
  size_t start = source.compare(0, 3, "\xEF\xBB\xBF") == 0 ? 3 : 0;
  if (start >= source.size() || source[start] != '#') return start;
  start = source.find('\n', start);
  if (start == std::string::npos) return source.size();
  const bool binary = source.compare(start + 1, 1, LUA_SIGNATURE, 1) == 0;
  return binary ? start + 1 : start;
}

// The `load` reader: calls the function at stack index 1 for the next piece of
// the chunk. The base library's own, which it does not export.
const char* ReadLoadPiece(lua_State* L, void* first_call, size_t* size) {
  auto* first = static_cast<bool*>(first_call);
  luaL_checkstack(L, 2, "too many nested functions");
  if (*first) {
    *first = false;
  } else {
    lua_pop(L, 1);  // the previous piece
  }
  lua_pushvalue(L, 1);
  lua_call(L, 0, 1);
  if (lua_isnil(L, -1)) {
    *size = 0;
    return nullptr;
  }
  if (!lua_isstring(L, -1)) luaL_error(L, "reader function must return a string");
  return lua_tolstring(L, -1, size);
}

// What `load` and `loadfile` answer with: the chunk, or nil and a message. `env`
// is applied ONLY when the caller gave one. Lua decides "was an env supplied"
// with lua_isnone, so an explicit nil counts as *supplied* and sets the chunk's
// _ENV to nil.
int FinishTextLoad(lua_State* L, const int status, const int env_index) {
  if (status != LUA_OK) {
    luaL_pushfail(L);
    lua_insert(L, -2);  // before the message
    return 2;
  }
  if (env_index != 0) {
    lua_pushvalue(L, env_index);
    if (!lua_setupvalue(L, -2, 1)) lua_pop(L, 1);  // the chunk uses no globals
  }
  return 1;
}

// The mode a loader that accepts source text only passes on. Lua's own mode
// string says which kinds of chunk the caller will take: one without a 't'
// refuses text, and nothing else is on offer here, so it refuses everything.
const char* TextOnlyMode(lua_State* L, const int index) {
  const char* mode = luaL_optstring(L, index, "t");
  return std::strchr(mode, 't') != nullptr ? "t" : "none";
}

// Everything a dofile'd chunk left above its filename argument. Also the
// continuation, so a coroutine may yield from inside the chunk.
int DofileResults(lua_State* L, int /*status*/, lua_KContext /*context*/) {
  return lua_gettop(L) - 1;
}

// The instant `ms` milliseconds from now, saturating at the clock's last one.
//
// `now() + milliseconds(ms)` is only defined while the sum fits the clock's
// signed 64-bit count, and a caller's timeout need not: `timeout: Infinity`
// arrives here as 2^64-1. That value read as a signed count is -1 ms, a
// deadline already in the past, so every script long enough to reach the hook
// was ended at once with "execution timeout" — and anything from roughly 292
// years up overflowed on the way to nanoseconds. A timeout too far off to
// represent is one that never fires, which is what it meant.
std::chrono::steady_clock::time_point DeadlineAfter(const std::uint64_t ms) {
  using Clock = std::chrono::steady_clock;
  const Clock::time_point now = Clock::now();
  const auto room =
      std::chrono::duration_cast<std::chrono::milliseconds>(Clock::time_point::max() - now);
  if (room.count() <= 0 || ms >= static_cast<std::uint64_t>(room.count())) {
    return Clock::time_point::max();
  }
  return now + std::chrono::milliseconds(static_cast<std::chrono::milliseconds::rep>(ms));
}

} // namespace

int LuaRuntime::LibraryMask(const std::vector<std::string>& libraries) {
  // Map from user-facing library name to the Lua 5.5 bitmask constant. Kept as a
  // function-local static to avoid a globally-constructed map.
  static const std::unordered_map<std::string, int> kLibFlags = {
    {"base",      LUA_GLIBK},
    {"package",   LUA_LOADLIBK},
    {"coroutine", LUA_COLIBK},
    {"debug",     LUA_DBLIBK},
    {"io",        LUA_IOLIBK},
    {"math",      LUA_MATHLIBK},
    {"os",        LUA_OSLIBK},
    {"string",    LUA_STRLIBK},
    {"table",     LUA_TABLIBK},
    {"utf8",      LUA_UTF8LIBK},
  };

  int mask = 0;
  for (const auto& lib : libraries) {
    const auto it = kLibFlags.find(lib);
    if (it == kLibFlags.end()) {
      std::string msg = "Unknown Lua library: '";
      msg += lib;
      msg += '\'';
      throw std::runtime_error(EncodeNuls(std::move(msg)));
    }
    mask |= it->second;
  }
  return mask;
}

void* LuaRuntime::LuaAllocator(void* ud, void* ptr, size_t osize, size_t nsize) {
  auto* alloc = static_cast<MemoryAllocator*>(ud);

  if (nsize == 0) {
    // Free: when ptr is non-null, osize is the old block size
    if (ptr) {
      alloc->current -= osize;
      free(ptr);
    }
    return nullptr;
  }

  // For new allocations (ptr == NULL), osize is the Lua type tag, not a size.
  // For reallocations, Lua guarantees osize is the true old block size, so
  // alloc->current >= old_size always holds and the subtraction never wraps.
  const size_t old_size = ptr ? osize : 0;

  // Check limit (0 means unlimited)
  if (alloc->limit > 0 && alloc->current - old_size + nsize > alloc->limit) {
    return nullptr;  // Lua handles this as OOM
  }

  void* new_ptr = realloc(ptr, nsize);
  if (new_ptr) {
    alloc->current = alloc->current - old_size + nsize;
  }
  return new_ptr;
}

void LuaRuntime::InitState() {
  // Store the runtime in registry for callbacks
  lua_pushlightuserdata(L_, this);
  lua_setfield(L_, LUA_REGISTRYINDEX, kRuntimeRegistryKey);

  // Also stash `this` in the main state's extra space so a registry-owner
  // deleter can resolve the runtime without touching the registry (H9c). Set
  // before any ref could be created (refs only cross the boundary during
  // execution, after construction), so the deleter always reads a valid pointer.
  *static_cast<LuaRuntime**>(lua_getextraspace(L_)) = this;

  // Register userdata metatables
  RegisterKnownUserdataTable();
  RegisterUserdataMetatable();
  RegisterProxyUserdataMetatable();
  RegisterHostFnSentinelMetatable();

  // Install the instruction/cancel count-hook if a limit was configured. Must
  // run after the runtime pointer is in the registry (the hook reads it back).
  InstallExecutionHook();
}

// The single lua_sethook entry point, shared by the instruction/cancel budget
// and the user's debug hook.
//
// The budget checks run first and hold no non-trivial C++ locals, so the
// luaL_error longjmp skips nothing (see the H1 discussion in CODE-REVIEW-1).
// The debug dispatch runs afterwards and never raises, so its C++ locals are
// never jumped over. Always fires inside a lua_pcall / lua_resume frame, so a
// raise here is protected rather than a panic.
void LuaRuntime::ExecutionHook(lua_State* L, lua_Debug* ar) {
  // From the extra space and not the registry, which `debug.getregistry` puts
  // within a script's reach: with the entry gone, so were the limits.
  auto* runtime = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  if (!runtime || runtime->unhooked_calls_ > 0) return;

  // A run being stopped is stopped again at every event, ahead of everything
  // else — the user's hook does not fire while it unwinds.
  runtime->RaiseIfStopping(L);

  // Cancellation and the instruction budget are both counted in VM
  // instructions, so they only consult the count event. A debug hook that asks
  // for line/call/return events alone therefore does not change when a cancel
  // is observed — matching the behavior before debug hooks existed.
  const int counted = lua_gethookcount(L);  // this thread's own interval
  if (ar->event == LUA_HOOKCOUNT) {
    runtime->RestoreThreadHook(L);
    // Before the checks: a cancel made while this was paused is seen at once.
    if (runtime->pause_hook_ != nullptr) runtime->pause_hook_();
    if (runtime->count_for_pause_only_) return;
    runtime->EnforceLimits(L, runtime->InstructionsAt(L, counted));
  }

  runtime->DispatchDebugHook(L, ar, counted);
  if (ar->event == LUA_HOOKCOUNT) runtime->WidenThreadHook(L, counted);

  // abort() called from the callback just dispatched, or a limit reached in
  // Lua it called: raise now, on the event that asked for it. DispatchDebugHook
  // has returned, so its C++ locals are gone before this longjmps.
  runtime->RaiseIfStopping(L);
}

// Raises again if this run is being stopped, by abort() or by a limit; returns
// otherwise. Holds no non-trivial C++ local: PushAbortError returns before the
// raise, and a limit's text is a literal.
void LuaRuntime::RaiseIfStopping(lua_State* L) const {
  if (abort_requested_) {
    if (raising_abort_) return;
    ArmForStop(L);
    DisarmMessageHandler(L);
    PushAbortError(L);
    lua_error(L);
  }
  if (stop_reason_ != nullptr) {
    ArmForStop(L);
    DisarmMessageHandler(L);
    luaL_error(L, "%s", stop_reason_);
  }
}

// Replaces the message handler of the innermost live `xpcall` on this thread
// with one that returns the message as it came.
//
// Lua runs a message handler at the point of the error, and for an error raised
// from a hook that is inside the hook, where no further hook fires. A handler
// that looped there could not be stopped by anything. Slot 2 of an xpcall frame
// is where Lua looks the handler up, and it does so when the error is raised.
//
// A `pcall` nearer than the xpcall takes the error itself, and so does the host's
// own protected call where this run entered Lua: the search ends there. It used
// to go on past them, and an xpcall whose handler the error would never have
// reached lost that handler for the errors that came after.
//
// lua_getstack counts from the top each time, so the search is quadratic in the
// depth, and a run being stopped searches again at every pcall it is raised out
// of. It is made only in a state whose script has used xpcall, and once a run
// has spent kHandlerSearchSteps on it the raise is an out-of-memory error, the
// one kind Lua gives to no handler; RestoreStopError puts the reason back.
void LuaRuntime::DisarmMessageHandler(lua_State* L) const {
  if (!xpcall_used_) return;
  lua_Debug ar;
  for (int level = 0; handler_search_steps_ > 0; ++level) {
    handler_search_steps_ -= level + 1;
    if (lua_getstack(L, level, &ar) == 0) return;
    if (L == L_ && ar.i_ci == entry_frame_) return;
    lua_getinfo(L, "f", &ar);
    const lua_CFunction running = lua_tocfunction(L, -1);
    lua_pop(L, 1);
    if (running != nullptr && running == stock_pcall_) return;
    if (running != LuaXpcall) continue;
    // debug.traceback is the usual handler and runs no Lua: it may stay.
    lua_getlocal(L, &ar, 2);
    const lua_CFunction handler = lua_tocfunction(L, -1);
    lua_pop(L, 1);
    if (handler == nullptr || handler != stock_traceback_) {
      lua_pushcfunction(L, PassMessage);
      lua_setlocal(L, &ar, 2);
    }
    return;
  }
  raised_as_oom_ = true;
  lua_pushliteral(L, "not enough memory");
  lua_error(L);
}

// xpcall, noting that there is now a message handler to look for. A tail of the
// same frame: the library's own function runs on these arguments and slots.
int LuaRuntime::LuaXpcall(lua_State* L) {
  auto* runtime = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  runtime->xpcall_used_ = true;
  return runtime->stock_xpcall_(L);
}

// What a count event on `L` is charged to the run.
//
// A thread counts down to its next event across runs, so the first event it has
// in one says only that it got here from somewhere: it may have run a single
// instruction since the run began. That one is free. It was charged in full, and
// under a limit of 1000 every so many runs of `return 1 + 1` failed.
//
// Only so many threads are remembered, so a script cannot collect free events by
// keeping coroutines around; the ones after that are charged as before.
std::uint64_t LuaRuntime::InstructionsAt(const lua_State* L, const int counted) const {
  const auto seen = counted_threads_.begin() + static_cast<std::ptrdiff_t>(counted_threads_size_);
  if (counted_threads_size_ < counted_threads_.size() &&
      std::find(counted_threads_.begin(), seen, L) == seen) {
    counted_threads_[counted_threads_size_++] = L;
    return 0;
  }
  return static_cast<std::uint64_t>(counted);
}

// Charges `instructions` to the run, and raises if a limit has been reached or
// a cancel requested. Returns having allocated nothing otherwise.
void LuaRuntime::EnforceLimits(lua_State* L, const std::uint64_t instructions) const {
  if (max_instructions_ > 0) instruction_count_ += instructions;
  const char* reason = InterruptReason();
  if (reason == nullptr && max_instructions_ > 0 && instruction_count_ >= max_instructions_) {
    reason = "instruction limit exceeded";
  }
  if (reason != nullptr) RaiseLimit(L, reason);
}

// Why the run may not go on, apart from its instruction count: cancel() for a
// compute-bound loop, or the wall-clock deadline of this execution. steady_clock
// is monotonic, so a system clock adjustment can't shorten or extend a running
// script. nullptr if it may.
const char* LuaRuntime::InterruptReason() const {
  if (cancel_requested_.load(std::memory_order_relaxed)) return "execution cancelled";
  if (timeout_ms_ > 0 && std::chrono::steady_clock::now() >= deadline_) {
    return "execution timeout";
  }
  return nullptr;
}

// Raises a limit's error, or cancel()'s.
//
// The first raise is an ordinary error that a `pcall` may catch and act on: the
// script has until its next hook event to finish. If it is still running then,
// the run is stopped the way abort() stops one, and catching no longer helps.
// Raising the ordinary error every time let a script run forever, since `pcall`
// in a loop needs fewer instructions than there are between two events.
void LuaRuntime::RaiseLimit(lua_State* L, const char* reason) const {
  if (limit_raised_ != nullptr) {
    stop_reason_ = reason;
    InstallExecutionHook();  // arms L_ (count, interval 1)
    RaiseIfStopping(L);
  }
  limit_raised_ = reason;
  DisarmMessageHandler(L);
  luaL_error(L, "%s", reason);
}

// Gives the running thread a hook event after every instruction, so a pcall
// that caught the stop is raised out of before the script's next step. A
// coroutine carries its own copy of the hook, so arming L_ does not reach it.
void LuaRuntime::ArmForStop(lua_State* L) const {
  if (L == L_ || lua_gethookcount(L) == 1) return;
  lua_sethook(L, ExecutionHook, lua_gethookmask(L) | LUA_MASKCOUNT, 1);
}

// Gives a thread ArmForStop left armed the main state's hook again, as a newly
// created coroutine has it. Such a thread is normally dead — it was raised out
// of until nothing was left — but a `__close` handler can yield on the way out.
void LuaRuntime::RestoreThreadHook(lua_State* L) const {
  if (L == L_ || lua_gethookcount(L) != 1) return;
  const int count = lua_gethookcount(L_);
  if (count != 1) lua_sethook(L, lua_gethook(L_), lua_gethookmask(L_), count);
}

// Doubles a young coroutine's interval, up to the main state's; see
// NarrowThreadHook. `counted` is the interval that has just run out, and a hook
// changed since then is left as it is.
void LuaRuntime::WidenThreadHook(lua_State* L, const int counted) const {
  if (L == L_ || counted <= 1 || lua_gethookcount(L) != counted) return;
  const int full = lua_gethookcount(L_);
  if (counted >= full) return;
  lua_sethook(L, ExecutionHook, lua_gethookmask(L), std::min(counted * 2, full));
}

// Gives a coroutine just created a short interval to begin with.
//
// The instructions a thread runs before its hook first fires are charged to
// nobody, and a coroutine that ends sooner never is: a script that did its work
// in short ones ran 25 times its `maxInstructions`. The first
// kFirstThreadInterval are charged when the thread is made, and each event then
// doubles the interval, so what a run has been charged is never less than half
// of what it has done, and a long-running coroutine soon costs what the main
// state does.
void LuaRuntime::NarrowThreadHook(lua_State* thread) const {
  if (thread == nullptr || max_instructions_ == 0) return;
  if (lua_gethookcount(thread) <= kFirstThreadInterval) return;
  lua_sethook(thread, ExecutionHook, lua_gethookmask(thread), kFirstThreadInterval);
}

// coroutine.create and coroutine.wrap, with the limits checked first.
//
// The count hook fires every so many instructions *of one thread*, and a new
// coroutine starts its own count. A script that nests coroutines, each running
// fewer instructions than that before creating the next, therefore reached no
// hook event at all, and no limit; and one being stopped could start another
// tree of them from every level it was unwound through.
const LuaRuntime* LuaRuntime::GuardThreadCreation(lua_State* L) {
  // The extra space of every thread starts as a copy of the main state's.
  const auto* runtime = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  runtime->RaiseIfStopping(L);
  runtime->EnforceLimits(L, kFirstThreadInterval);
  return runtime;
}

// Charges one value of a copy out of Lua to the limits, and throws if one has
// been reached.
//
// The copy is C++ and runs no VM instruction, so the count hook never sees it,
// and what it builds is not Lua's memory, so the allocator never sees that. It
// is also not linear in what the script built: a table is copied once per path
// that reaches it, so `t = {t, t}` twenty times over is twenty tables in Lua and
// two million in the copy. Twenty-two of them held the process for 13 seconds
// and 1.2 GB under a 100 ms timeout and a 1 MB maxMemory.
//
// So each conversion is measured at what its values would cost *in Lua*, and may
// not exceed what the state can hold. A value that shares nothing always fits,
// because it is already in there: that is what makes the bound safe to apply to
// every caller that set a limit, and it is why `bytes` must never be more than
// Lua's own cost for the value. The clock and cancel() are polled as the hook
// polls them, which is what bounds a run that converts over and over.
//
// Throws rather than raises: conversions run under a C++ frame (the protected
// trampoline, or a bridge's own try) that carries it to the caller.
void LuaRuntime::ChargeConversion(const size_t bytes) const {
  ++conversion_.values;
  conversion_.bytes += bytes;
  conversion_.ticks += 1 + bytes / 1024;

  if (max_instructions_ > 0 && conversion_.values > max_instructions_ &&
      conversion_.values - max_instructions_ > allocator_.current / kMinValueBytes) {
    StopConversion("instruction limit exceeded");
  }
  if (allocator_.limit > 0 &&
      conversion_.bytes > std::max<std::uint64_t>(allocator_.limit, allocator_.current)) {
    // Not a stop: running out of memory is an ordinary error, as it is when the
    // allocator refuses.
    throw std::runtime_error("not enough memory");
  }

  if (conversion_.ticks < kConversionPollTicks) return;
  conversion_.ticks = 0;
  if (cancel_requested_.load(std::memory_order_relaxed)) StopConversion("execution cancelled");
  if (timeout_ms_ == 0) return;
  // A deadline means something only inside a run, or in a tally that brought its
  // own; at any other time deadline_ is the last run's.
  const auto now = std::chrono::steady_clock::now();
  if (conversion_.deadline ? now >= *conversion_.deadline
                           : (lua_depth_ > 0 && now >= deadline_)) {
    StopConversion("execution timeout");
  }
}

// EnforceLimits' escalation, for a limit reached in C++: the first is an ordinary
// error the script may catch, and a second stops the run.
void LuaRuntime::StopConversion(const char* reason) const {
  if (lua_depth_ > 0) {
    if (limit_raised_ != nullptr) {
      stop_reason_ = reason;
      InstallExecutionHook();
    }
    limit_raised_ = reason;
  }
  throw std::runtime_error(reason);
}

LuaRuntime::ConversionTally LuaRuntime::BeginConversion() const {
  ConversionTally tally;
  if (timeout_ms_ > 0) tally.deadline = lua_depth_ > 0 ? deadline_ : DeadlineAfter(timeout_ms_);
  return tally;
}

// Converts `count` values starting at `first` on `from` into `out`, under one
// scope and one tally: a list is one conversion, or a script could spread over
// its results what a single one may not hold.
void LuaRuntime::CollectValues(lua_State* from, const int first, const int count,
                               std::vector<LuaPtr>& out) const {
  const ExecutionScope exec(this);
  const ConversionMeter meter(this);
  for (int i = 0; i < count; ++i) out.push_back(ConvertProtected(from, first + i));
}

// [t] -> [dense array of values]. Reads through `__index`, so the length is the
// script's to choose, and an `__index` that is a C function runs no instruction
// for the hook to count: the limits are asked here. A list that does not need
// `__index` is never too long for them, since its elements are in Lua already.
int LuaRuntime::ProtectedTableICollect(lua_State* L) {
  constexpr lua_Integer kPollInterval = 1024;
  const auto* runtime = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  const std::uint64_t in_memory = runtime->allocator_.current / kMinValueBytes;
  lua_newtable(L);
  for (lua_Integer i = 1; ; ++i) {
    lua_geti(L, 1, i);  // respects __index
    if (lua_isnil(L, -1)) { lua_pop(L, 1); break; }
    lua_rawseti(L, 2, i);
    if (i % kPollInterval != 0) continue;
    const char* reason = runtime->InterruptReason();
    if (runtime->max_instructions_ > 0 &&
        static_cast<std::uint64_t>(i) > runtime->max_instructions_ + in_memory) {
      reason = "instruction limit exceeded";
    }
    if (reason != nullptr) runtime->RaiseLimit(L, reason);
  }
  return 1;
}

int LuaRuntime::LuaCoroutineCreate(lua_State* L) {
  const LuaRuntime* runtime = GuardThreadCreation(L);
  const int results = runtime->coroutine_create_(L);
  runtime->NarrowThreadHook(lua_tothread(L, -1));
  return results;
}

int LuaRuntime::LuaCoroutineWrap(lua_State* L) {
  const LuaRuntime* runtime = GuardThreadCreation(L);
  const int results = runtime->coroutine_wrap_(L);
  // The function it answers with keeps the thread as its one upvalue.
  if (lua_getupvalue(L, -1, 1) != nullptr) {
    runtime->NarrowThreadHook(lua_tothread(L, -1));
    lua_pop(L, 1);
  }
  return results;
}

// debug.sethook, refused while the host is using the hook. A thread has one, and
// the limits, abort() and set_hook() all live in it: `debug.sethook()` was all a
// script needed to run without them.
int LuaRuntime::LuaSetHook(lua_State* L) {
  const auto* runtime = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  if (runtime->max_instructions_ > 0 || runtime->timeout_ms_ > 0 || runtime->debug_hook_ ||
      runtime->abort_requested_ || runtime->stop_reason_ != nullptr) {
    return luaL_error(L, "debug.sethook is not available: the host is using the debug hook "
                         "for maxInstructions, timeout, abort() or set_hook()");
  }
  return runtime->stock_sethook_(L);
}

int LuaRuntime::LuaNoExit(lua_State* L) {
  return luaL_error(L, "os.exit is not available: there is no process here to end");
}

// Lua's own (lauxlib's warnfon and its siblings, which it keeps to itself): a
// message in one piece that begins with `@` is a command, of which there are two.
// Written to stderr, as Lua does, and not to the output handler, which gets what
// was bound for stdout and calls JavaScript, where a finalizer may be running on
// a worker thread.
void LuaRuntime::LuaWarn(void* ud, const char* message, const int to_be_continued) {
  auto* runtime = static_cast<LuaRuntime*>(ud);
  const bool continues = runtime->warning_continues_;
  runtime->warning_continues_ = to_be_continued != 0;
  if (!continues && to_be_continued == 0 && message[0] == '@') {
    if (std::strcmp(message, "@on") == 0) runtime->warnings_on_ = true;
    if (std::strcmp(message, "@off") == 0) runtime->warnings_on_ = false;
    return;
  }
  if (!runtime->warnings_on_) return;
  (void)std::fprintf(stderr, "%s%s%s", continues ? "" : "Lua warning: ", message,
                     to_be_continued != 0 ? "" : "\n");
  if (to_be_continued == 0) (void)std::fflush(stderr);
}

// Swaps xpcall, debug.sethook and the coroutine library's two creators for the
// ones above. Light C functions, like the originals. Called once, while the
// state is fresh.
void LuaRuntime::InstallLimitGuards(lua_State* L) {
  lua_getglobal(L, "pcall");
  stock_pcall_ = lua_tocfunction(L, -1);
  lua_pop(L, 1);
  lua_getglobal(L, "xpcall");
  stock_xpcall_ = lua_tocfunction(L, -1);
  lua_pop(L, 1);
  if (stock_xpcall_ != nullptr) {
    lua_pushcfunction(L, LuaXpcall);
    lua_setglobal(L, "xpcall");
  }
  if (lua_getglobal(L, "debug") == LUA_TTABLE) {
    lua_getfield(L, -1, "traceback");
    stock_traceback_ = lua_tocfunction(L, -1);
    lua_getfield(L, -2, "sethook");
    stock_sethook_ = lua_tocfunction(L, -1);
    lua_pop(L, 2);
    if (stock_sethook_ != nullptr) {
      lua_pushcfunction(L, LuaSetHook);
      lua_setfield(L, -2, "sethook");
    }
  }
  lua_pop(L, 1);
  if (lua_getglobal(L, "coroutine") == LUA_TTABLE) {
    lua_getfield(L, -1, "create");
    coroutine_create_ = lua_tocfunction(L, -1);
    lua_getfield(L, -2, "wrap");
    coroutine_wrap_ = lua_tocfunction(L, -1);
    lua_pop(L, 2);
    if (coroutine_create_ != nullptr && coroutine_wrap_ != nullptr) {
      lua_pushcfunction(L, LuaCoroutineCreate);
      lua_setfield(L, -2, "create");
      lua_pushcfunction(L, LuaCoroutineWrap);
      lua_setfield(L, -2, "wrap");
    }
  }
  lua_pop(L, 1);
}

// Reports one hook event to the host callback. Never raises: this runs with
// live C++ locals (the event/name strings, the shared_ptr keeping the callback
// alive), which a longjmp would skip over.
void LuaRuntime::DispatchDebugHook(lua_State* L, lua_Debug* ar, const int counted) const {
  // Copy the shared owner before calling: a hook that calls remove_hook() (or
  // set_hook() again) from inside itself would otherwise destroy the
  // std::function currently executing.
  const std::shared_ptr<DebugHookCallback> hook = debug_hook_;
  if (!hook || !*hook) return;

  // A worker thread owns the state during execute_script_async; the host
  // callback bridges to JS, and off-thread N-API is illegal. Same rule the
  // userdata / host-function GC callbacks and the output handler follow.
  if (async_mode_) return;

  const char* event_name = nullptr;
  switch (ar->event) {
    case LUA_HOOKCALL:     event_name = "call"; break;
    case LUA_HOOKTAILCALL: event_name = "tail call"; break;
    case LUA_HOOKRET:      event_name = "return"; break;
    case LUA_HOOKLINE:     event_name = "line"; break;
    case LUA_HOOKCOUNT:    event_name = "count"; break;
    default: return;
  }

  if (ar->event == LUA_HOOKCOUNT) {
    // The installed interval can be finer than the one the caller asked for
    // (an instruction limit shares this hook and may need a tighter one), so
    // tally the firings up to the requested granularity.
    if (debug_count_interval_ <= 0) return;
    debug_count_tally_ += static_cast<size_t>(counted);
    if (debug_count_tally_ < static_cast<size_t>(debug_count_interval_)) return;
    debug_count_tally_ = 0;
  }

  // "n" fills name/namewhat, "l" fills currentline. Deliberately not "S": the
  // source fields are not reported, and skipping them keeps a per-line hook off
  // the more expensive path. Neither pushes onto the stack, so this cannot
  // raise while the locals below are live.
  lua_getinfo(L, "nl", ar);

  // Lua is built as C — a C++ exception must not unwind through its frames.
  // Contain everything, including a std::string allocation failure and anything
  // the host callback throws, the way the output handler does.
  // The readers walk the thread this event fired on (see debug_thread_).
  const DebugThreadScope debug_thread(this, L);
  try {
    (*hook)(event_name, ar->currentline, ar->name ? ar->name : "");
  } catch (...) {
    // A throwing hook is swallowed rather than corrupting the VM.
  }
}

std::vector<LuaRuntime::StackFrame> LuaRuntime::GetStack(const int max_levels) const {
  std::vector<StackFrame> frames;
  // No RunProtected and no ExecutionScope: lua_getstack and lua_getinfo("nSl")
  // read the activation records and push nothing, so neither allocates and
  // neither can raise. That is what makes this callable from *inside* a hook,
  // which is the only place a caller ever wants it.
  //
  // Walks DebugTarget(), not L_: inside a coroutine the frames that matter are
  // the coroutine's, and L_'s stack ends at the resume.
  lua_State* const target = DebugTarget();
  lua_Debug ar;
  for (int level = 0; level < max_levels; ++level) {
    if (lua_getstack(target, level, &ar) == 0) break;
    if (lua_getinfo(target, "nSl", &ar) == 0) break;
    StackFrame f;
    f.level = level;
    f.source = ar.source ? ar.source : "";
    f.short_src = ar.short_src;
    f.current_line = ar.currentline;
    f.line_defined = ar.linedefined;
    f.name = ar.name ? ar.name : "";
    f.name_what = ar.namewhat ? ar.namewhat : "";
    f.what = ar.what ? ar.what : "";
    frames.push_back(std::move(f));
  }
  return frames;
}

std::optional<std::vector<LuaRuntime::DebugVariable>> LuaRuntime::GetLocals(
    const int level) const {
  // DebugTarget(), for the same reason as GetStack. lua_getlocal pushes onto
  // that thread; ConvertProtected already takes a `from` thread other than
  // L_ (host-call arguments arrive on coroutine threads the same way).
  lua_State* const target = DebugTarget();
  lua_Debug ar;
  if (lua_getstack(target, level, &ar) == 0) return std::nullopt;

  std::vector<DebugVariable> locals;
  // `lua_getlocal` *pushes* the value, so unlike GetStack this one allocates
  // and needs the stack discipline the rest of the file uses. Converting is the
  // part that can run user JS (a from-Lua converter), and ConvertProtected is
  // the same door every other read goes through.
  const StackGuard guard(target);
  const ConversionMeter meter(this);  // the variables are one conversion
  if (!lua_checkstack(target, 1)) {
    throw std::runtime_error("Lua stack overflow while reading locals");
  }
  for (int n = 1;; ++n) {
    const char* name = lua_getlocal(target, &ar, n);
    if (!name) break;
    // Lua names compiler temporaries in parentheses — "(temporary)", "(for
    // state)". They are not the caller's variables and reporting them would be
    // noise a debugger UI has to filter anyway.
    if (name[0] == '(') { lua_pop(target, 1); continue; }
    locals.push_back({n, name, ConvertProtected(target, -1)});
    lua_pop(target, 1);
  }
  return locals;
}

std::optional<std::vector<LuaRuntime::DebugVariable>> LuaRuntime::GetUpvalues(
    const int level) const {
  // DebugTarget() and the stack discipline exactly as GetLocals: the function
  // and each upvalue are pushed onto the thread being read.
  lua_State* const target = DebugTarget();
  lua_Debug ar;
  if (lua_getstack(target, level, &ar) == 0) return std::nullopt;

  const StackGuard guard(target);
  // The frame's function and one upvalue at a time. lua_checkstack reports
  // failure by return value rather than raising.
  if (!lua_checkstack(target, 2)) {
    throw std::runtime_error("Lua stack overflow while reading upvalues");
  }
  // "f" pushes the running function and allocates nothing.
  lua_getinfo(target, "f", &ar);
  const int fn_index = lua_gettop(target);

  std::vector<DebugVariable> upvalues;
  const ConversionMeter meter(this);  // the variables are one conversion
  for (int n = 1;; ++n) {
    const char* name = lua_getupvalue(target, fn_index, n);
    if (!name) break;
    if (name[0] == '\0' || name[0] == '(' || std::strcmp(name, "_ENV") == 0) {
      lua_pop(target, 1);
      continue;
    }
    upvalues.push_back({n, name, ConvertProtected(target, -1)});
    lua_pop(target, 1);
  }
  return upvalues;
}

namespace {
CompileResult DumpFunction(lua_State* L, bool strip_debug);

// How the VM treats a variable a debug write could name. The numbers are the
// ones a precompiled chunk records an upvalue's kind with.
enum VariableKind : std::uint8_t {
  kOrdinary = 0,
  kReadOnly = 1,         // <const>, or the control variable of a `for`
  kVarargParameter = 2,  // `t` in `function f(...t)`
};

// Reads the parts of a precompiled chunk ahead of its upvalue list. Every read
// past the end answers 0 and sets `ok` to false.
struct ChunkReader {
  const std::vector<uint8_t>& bytes;
  size_t at = 0;
  bool ok = true;

  std::uint8_t Byte() {
    if (at >= bytes.size()) ok = false;
    return ok ? bytes[at++] : 0;
  }
  void Skip(const std::uint64_t count) {
    if (count > bytes.size() - at) ok = false;
    if (ok) at += static_cast<size_t>(count);
  }
  std::uint64_t Varint() {
    std::uint64_t value = 0;
    std::uint8_t byte = 0;
    do {
      byte = Byte();
      value = (value << 7U) | (byte & 0x7FU);
    } while ((byte & 0x80U) != 0);
    return value;
  }
  void Align(const size_t to) { Skip((to - at % to) % to); }

  void SkipConstant() {
    switch (Byte()) {
      case LUA_TNUMBER | (1U << 4U): Skip(sizeof(lua_Number)); break;
      case LUA_TNUMBER: (void)Varint(); break;
      case LUA_TSTRING:
      case LUA_TSTRING | (1U << 4U):
        // A size with the closing NUL counted, or 0 and the index of an earlier one.
        if (const std::uint64_t size = Varint(); size > 0) Skip(size);
        else (void)Varint();
        break;
      default: break;  // nil, false and true are their tag
    }
  }
};

// The kind of upvalue `index` (from 1) of the function `chunk` was dumped from,
// or nullopt if the chunk is not laid out as Lua 5.5 lays one out.
std::optional<std::uint8_t> UpvalueKind(const std::vector<uint8_t>& chunk, const int index) {
  if (LUA_VERSION_NUM != 505) return std::nullopt;
  ChunkReader in{chunk};
  in.Skip(12);  // the signature, the version, the format, and the check bytes
  size_t instruction_size = 1;
  for (int number = 0; number < 4; ++number) {  // int, Instruction, integer, float
    const std::uint8_t size = in.Byte();
    if (number == 1) instruction_size = size;
    in.Skip(size);
  }
  if (instruction_size == 0) return std::nullopt;
  (void)in.Byte();    // the upvalue count, which is read again below
  (void)in.Varint();  // the first line
  (void)in.Varint();  // the last
  in.Skip(3);         // parameters, flags, stack size
  const std::uint64_t code_size = in.Varint();
  in.Align(instruction_size);
  in.Skip(code_size * instruction_size);
  for (std::uint64_t left = in.Varint(); in.ok && left > 0; --left) in.SkipConstant();
  if (in.Varint() < static_cast<std::uint64_t>(index)) return std::nullopt;
  in.Skip((static_cast<std::uint64_t>(index) - 1) * 3);  // three bytes each
  in.Skip(2);
  const std::uint8_t kind = in.Byte();
  return in.ok ? std::optional(kind) : std::nullopt;
}

// `value` as the kind of number the one on top of the stack is, or null if it is
// not one or cannot become it exactly.
LuaPtr AsSameKindOfNumber(lua_State* L, const LuaPtr& value) {
  const auto* integer = value ? std::get_if<int64_t>(&value->value) : nullptr;
  const auto* number = value ? std::get_if<double>(&value->value) : nullptr;
  if (integer == nullptr && number == nullptr) return nullptr;
  if (lua_isinteger(L, -1) == 0) {
    return integer != nullptr
        ? std::make_shared<LuaValue>(LuaValue::from(static_cast<double>(*integer))) : value;
  }
  if (integer != nullptr) return value;
  int is_exact = 0;
  lua_pushnumber(L, *number);
  const lua_Integer exact = lua_tointegerx(L, -1, &is_exact);
  lua_pop(L, 1);
  if (is_exact == 0) return nullptr;
  return std::make_shared<LuaValue>(LuaValue::from(static_cast<int64_t>(exact)));
}

// What local `index` of the running function `ar` is to the VM. A numeric `for`
// keeps two values of its own in the slots before its control variable; a
// generic one keeps three, and checks what its variable holds.
VariableKind LocalKind(lua_State* L, lua_Debug* ar, const int index) {
  const auto is_loop_state = [&](const int slot) {
    if (slot < 1) return false;
    const char* name = lua_getlocal(L, ar, slot);
    if (name == nullptr) return false;
    lua_pop(L, 1);
    return std::strcmp(name, "(for state)") == 0;
  };
  if (is_loop_state(index - 1) && is_loop_state(index - 2) && !is_loop_state(index - 3)) {
    return kReadOnly;
  }
  // The vararg parameter comes straight after the others. A chunk takes
  // varargs too, but has no variable for them.
  lua_getinfo(L, "Su", ar);
  const bool declared = ar->isvararg != 0 && std::strcmp(ar->what, "main") != 0;
  return declared && index == ar->nparams + 1 ? kVarargParameter : kOrdinary;
}
}  // namespace

// Whether a debug write may put `value` in a variable of kind `kind` that holds
// the value on top of L's stack, replacing `value` with what to store.
//
// The VM reads two kinds of variable without looking at the type of what is in
// them. A numeric loop adds its step to its control variable as the kind of
// number it was started with, and wrote that over whatever a debugger had put
// there: a string's address, for one. A function that uses its vararg table
// takes the variable to be a table. Lua itself assigns to neither.
LuaRuntime::DebugWrite LuaRuntime::CheckDebugWrite(lua_State* L, const int kind,
                                                   LuaPtr& value) {
  if (kind == kVarargParameter) return DebugWrite::kVarargParameter;
  if (kind != kReadOnly || lua_type(L, -1) != LUA_TNUMBER) return DebugWrite::kOk;
  LuaPtr same_kind = AsSameKindOfNumber(L, value);
  if (!same_kind) return DebugWrite::kLoopVariable;
  value = std::move(same_kind);
  return DebugWrite::kOk;
}

LuaRuntime::DebugWrite LuaRuntime::SetLocal(const int level, const int index,
                                             LuaPtr value) const {
  lua_State* const target = DebugTarget();
  // The frame is located *before* RunProtected opens its pcall: when the
  // target is L_ itself that pcall is a new frame, and every level would shift
  // by one under it. `ar` keeps pointing at the right CallInfo either way.
  lua_Debug ar;
  if (lua_getstack(target, level, &ar) == 0) return DebugWrite::kNoFrame;

  const StackGuard guard(target);
  // Two slots for the probes below, one for the value; lua_checkstack reports
  // failure by return value rather than raising.
  if (!lua_checkstack(target, 3)) {
    throw std::runtime_error("Lua stack overflow while writing a local");
  }
  // Probe first, so a bad index is refused before a value is built for it.
  // lua_getlocal pushes the current value and allocates nothing.
  const char* name = lua_getlocal(target, &ar, index);
  if (name == nullptr) return DebugWrite::kNoVariable;
  if (name[0] == '(') return DebugWrite::kNotWritable;
  const VariableKind kind = LocalKind(target, &ar, index);
  if (const DebugWrite check = CheckDebugWrite(target, kind, value); check != DebugWrite::kOk) {
    return check;
  }
  lua_pop(target, 1);

  // Building the value is the one step that allocates, so it happens on L_
  // inside the protected frame; lua_xmove then hands it to the target, which
  // needs no allocation after the lua_checkstack above.
  RunProtected([&]() {
    PushLuaValue(L_, value);
    if (target != L_) lua_xmove(L_, target, 1);
    // Pops the value. The probe proved the slot exists, so this cannot miss.
    lua_setlocal(target, &ar, index);
  });
  return DebugWrite::kOk;
}

LuaRuntime::DebugWrite LuaRuntime::SetUpvalue(const int level, const int index,
                                               LuaPtr value) const {
  lua_State* const target = DebugTarget();
  // Located before RunProtected for the same reason as SetLocal.
  lua_Debug ar;
  if (lua_getstack(target, level, &ar) == 0) return DebugWrite::kNoFrame;

  const StackGuard guard(target);
  // The function, the probed upvalue, and later the value.
  if (!lua_checkstack(target, 3)) {
    throw std::runtime_error("Lua stack overflow while writing an upvalue");
  }
  // Probe with the function pushed by "f" (no allocation), then drop both.
  lua_getinfo(target, "f", &ar);
  const char* name = lua_getupvalue(target, -1, index);
  if (name == nullptr) return DebugWrite::kNoVariable;  // the guard pops the function
  // A C closure's upvalues are unnamed, and a host function's first one is the
  // name it dispatches by: rewriting it would detach the closure from its
  // callback.
  if (name[0] == '\0') return DebugWrite::kNotWritable;
  const DebugWrite check = CheckDebugWrite(target, UpvalueKindOf(target, -2, index), value);
  if (check != DebugWrite::kOk) return check;
  lua_pop(target, 2);

  RunProtected([&]() {
    // Everything here addresses the stack by negative index. When the target
    // is L_ the protected frame sits on top of the frame being written, and a
    // positive index would resolve against *this* frame; `ar` still names the
    // right CallInfo, so "f" pushes the right function either way.
    lua_getinfo(target, "f", &ar);
    PushLuaValue(L_, value);
    if (target != L_) lua_xmove(L_, target, 1);
    // Pops the value. The probe proved the upvalue exists.
    lua_setupvalue(target, -2, index);
    lua_pop(target, 1);  // the function
  });
  return DebugWrite::kOk;
}

// The VariableKind of upvalue `index` of the Lua function at `function` on
// `target`. An upvalue can be a loop's own variable, still in its slot, and the
// one public account of what kind it is is in the function's bytecode.
int LuaRuntime::UpvalueKindOf(lua_State* target, const int function, const int index) const {
  if (!lua_checkstack(target, 1) || !lua_checkstack(L_, 1)) {
    throw std::runtime_error("Lua stack overflow while writing an upvalue");
  }
  const ExecutionScope exec(this);  // dumping allocates
  lua_pushvalue(target, function);
  if (target != L_) lua_xmove(target, L_, 1);
  const CompileResult dumped = DumpFunction(L_, /*strip_debug=*/true);
  lua_pop(L_, 1);
  if (const auto* error = std::get_if<std::string>(&dumped)) {
    throw std::runtime_error(EncodeNuls(*error));
  }
  // One this file cannot read is taken for the kind that needs the most care.
  return UpvalueKind(std::get<std::vector<uint8_t>>(dumped), index).value_or(kReadOnly);
}

void LuaRuntime::RequestAbort(LuaPtr error_value) {
  if (abort_requested_ || !L_) return;  // the first request of a run wins
  lua_State* const target = DebugTarget();

  // Pin and arm the thread the request was made on when it is not the main
  // state: a coroutine has its own hook (copied from L_ when it was created,
  // or none), and the re-raise has to reach it. Pinned so it cannot be
  // collected before OnOutermostExit restores its hook. Done before the flag
  // is set, so a failure here leaves nothing half-armed.
  if (target != L_) {
    if (!lua_checkstack(target, 1)) {
      throw std::runtime_error("Lua stack overflow while arming abort()");
    }
    RunProtected([&]() {
      lua_pushthread(target);        // no allocation
      lua_xmove(target, L_, 1);
      abort_thread_ref_ = luaL_ref(L_, LUA_REGISTRYINDEX);
    });
    abort_saved_hook_ = lua_gethook(target);
    abort_saved_mask_ = lua_gethookmask(target);
    abort_saved_count_ = lua_gethookcount(target);
    lua_sethook(target, ExecutionHook, LUA_MASKCOUNT, 1);
  }

  abort_error_ = std::move(error_value);
  abort_requested_ = true;
  InstallExecutionHook();  // arms L_ (count, interval 1)
}

void LuaRuntime::PushAbortError(lua_State* L) const {
  raising_abort_ = true;
  bool pushed = false;
  try {
    // On a Lua-side failure the pcall leaves its message on top, which is
    // raised instead: still an error, still ends the run.
    if (abort_error_) {
      PushLuaValueProtected(L, abort_error_);
      pushed = true;
    }
  } catch (...) {
    // A C++-side failure building the value: raise the fixed text instead.
    pushed = false;
  }
  raising_abort_ = false;
  // Protected like the value above: RestoreStopError comes here with no pcall
  // below it.
  if (!pushed) StageMessage(L, "%s", "execution aborted");
}

void LuaRuntime::OnOutermostExit() const noexcept {
  debug_thread_ = nullptr;
  limit_raised_ = nullptr;
  raised_as_oom_ = false;
  if (!abort_requested_ && stop_reason_ == nullptr) return;
  abort_requested_ = false;
  stop_reason_ = nullptr;
  abort_error_.reset();
  if (!L_) return;
  if (abort_thread_ref_ != LUA_NOREF) {
    // lua_checkstack reports failure rather than raising; on failure the hook
    // stays armed, which costs that thread speed but not correctness.
    if (lua_checkstack(L_, 1)) {
      lua_rawgeti(L_, LUA_REGISTRYINDEX, abort_thread_ref_);
      if (lua_State* const t = lua_tothread(L_, -1)) {
        lua_sethook(t, abort_saved_hook_, abort_saved_mask_, abort_saved_count_);
      }
      lua_pop(L_, 1);
    }
    luaL_unref(L_, LUA_REGISTRYINDEX, abort_thread_ref_);
    abort_thread_ref_ = LUA_NOREF;
  }
  InstallExecutionHook();  // L_ back to what the limits and set_hook ask for
}

void LuaRuntime::InstallExecutionHook() const {
  // **A closed state has no hook to install** (C2, August 7, 2026). This is the
  // one core method the binding legitimately reaches *after* `dispose()`:
  // `~LuaContext` calls `DetachRuntimeHandlers()` unconditionally, which calls
  // `RemoveDebugHook()`, which re-installs. With `L_` already null that is
  // `lua_sethook(nullptr, ...)` — and it segfaulted every disposed context at
  // its later collection, which only showed up in a full suite run because a
  // short one never got round to collecting.
  //
  // This is exactly the risk `CONTEXT-TEARDOWN-PLAN` §2 named for option (B) —
  // *every core method assumes `L_` is valid* — arriving at the one path C1's
  // census could not see, because C1 ranges over JS-reachable paths and this one
  // is reached from a destructor.
  if (!L_) return;

  // One installation serves every consumer: OR the masks, and when more than
  // one wants the count event use the finest interval (each tallies to its own).
  int mask = debug_hook_ ? debug_hook_mask_ : 0;
  int interval = 0;

  if (max_instructions_ > 0) {
    // Fire at least as often as the limit so a small limit is still enforced,
    // capped at 1000 to keep per-instruction overhead negligible for large ones.
    mask |= LUA_MASKCOUNT;
    interval =
        max_instructions_ < 1000 ? static_cast<int>(max_instructions_) : 1000;
  } else if (timeout_ms_ > 0) {
    // Timeout only: 1000 instructions is frequent enough for millisecond-scale
    // granularity without the clock read dominating.
    mask |= LUA_MASKCOUNT;
    interval = 1000;
  }
  count_for_pause_only_ =
      pause_hook_ != nullptr && interval == 0 && ((mask & LUA_MASKCOUNT) == 0 || debug_count_interval_ <= 0);
  if (pause_hook_ != nullptr && interval == 0) {
    mask |= LUA_MASKCOUNT;
    interval = 1000;
  }
  if ((mask & LUA_MASKCOUNT) && debug_count_interval_ > 0) {
    interval = interval > 0 ? std::min(interval, debug_count_interval_)
                            : debug_count_interval_;
  }
  // A run being stopped needs an event after every instruction, so a pcall
  // that caught the error is raised out of before the script's next step
  // (RequestAbort, EnforceLimits).
  if (abort_requested_ || stop_reason_ != nullptr) {
    mask |= LUA_MASKCOUNT;
    interval = 1;
    count_for_pause_only_ = false;
  }
  // A count hook with no interval would never fire; drop the bit rather than
  // hand lua_sethook a zero count.
  if (interval <= 0) mask &= ~LUA_MASKCOUNT;

  if (mask == 0) {
    lua_sethook(L_, nullptr, 0, 0);
  } else {
    lua_sethook(L_, ExecutionHook, mask, interval);
  }
}

void LuaRuntime::SetMaxInstructions(std::uint64_t limit) {
  max_instructions_ = limit;
  config_.max_instructions = limit;  // keep GetConfig() replayable
  InstallExecutionHook();
}

void LuaRuntime::SetTimeout(std::uint64_t ms) {
  timeout_ms_ = ms;
  config_.timeout_ms = ms;  // keep GetConfig() replayable
  // Start the clock now as well: a timeout armed while something is already
  // running would otherwise be judged against a stale deadline and fire at once.
  if (ms > 0) {
    deadline_ = DeadlineAfter(ms);
  }
  InstallExecutionHook();
}

void LuaRuntime::BeginExecutionBudget() const {
  instruction_count_ = 0;
  counted_threads_size_ = 0;
  handler_search_steps_ = kHandlerSearchSteps;
  if (timeout_ms_ > 0) {
    deadline_ = DeadlineAfter(timeout_ms_);
  }
}

void LuaRuntime::SetDebugHook(DebugHookCallback cb, int mask,
                              int count_interval) {
  if (!cb || mask == 0) {
    RemoveDebugHook();
    return;
  }
  debug_hook_ = std::make_shared<DebugHookCallback>(std::move(cb));
  debug_hook_mask_ = mask;
  debug_count_interval_ = count_interval;
  debug_count_tally_ = 0;
  InstallExecutionHook();
}

void LuaRuntime::RemoveDebugHook() {
  // Reset (not just clear) so a dispatch in flight keeps its own owner alive.
  debug_hook_.reset();
  debug_hook_mask_ = 0;
  debug_count_interval_ = 0;
  debug_count_tally_ = 0;
  // Re-install rather than unhook outright: an instruction limit may still need
  // the count hook.
  InstallExecutionHook();
}

namespace {
// lua_gc answers -1 to *every* option while the collector is internally
// stopped: it is mid-collection (a __gc finalizer that re-entered the host and
// called back in — the manual's "should not be called by a finalizer") or the
// state is closing. Every option this file issues otherwise returns a
// non-negative value, so -1 is an unambiguous "not now" rather than an
// in-band result.
int CheckGCAvailable(const int res, const std::string& command) {
  if (res < 0) {
    std::string msg = "gc('";
    msg += command;
    msg += "') is not available while a collection is in progress";
    throw std::runtime_error(msg);
  }
  return res;
}
} // namespace

LuaRuntime::GCResult LuaRuntime::GarbageCollect(const std::string& command,
                                                const size_t step_size) const {
  // "collect" and "step" run __gc finalizers, which are Lua code and can
  // re-enter the host — the one path into user Lua that reaches no lua_pcall of
  // ours, and so the CR-9 F1 vector that needs no metatable at all: an ordinary
  // finalizer calling a JS callback that calls reset().
  //
  // Only those two are bracketed. Bracketing the whole function also made the
  // read-only commands claim IsExecuting() and restart the per-execution budget
  // (CR-10 F3); scoping each collecting command individually keeps the flag
  // meaning what it says.
  if (command == "collect") {
    const ExecutionScope exec(this);
    (void)CheckGCAvailable(lua_gc(L_, LUA_GCCOLLECT), command);
    return std::monostate{};
  }
  if (command == "stop") {
    (void)CheckGCAvailable(lua_gc(L_, LUA_GCSTOP), command);
    return std::monostate{};
  }
  if (command == "restart") {
    (void)CheckGCAvailable(lua_gc(L_, LUA_GCRESTART), command);
    return std::monostate{};
  }
  if (command == "count") {
    // Lua reports whole KB and the leftover bytes separately; recombine them so
    // the fractional part is preserved (count * 1024 == exact bytes in use).
    const int kb = CheckGCAvailable(lua_gc(L_, LUA_GCCOUNT), command);
    const int rem = CheckGCAvailable(lua_gc(L_, LUA_GCCOUNTB), command);
    return static_cast<double>(kb) + (static_cast<double>(rem) / 1024.0);
  }
  if (command == "step") {
    // The vararg is read as a size_t: the number of bytes to treat as newly
    // allocated. 0 performs one basic step. Bracketed for the same reason as
    // "collect": a step can run __gc finalizers.
    const ExecutionScope exec(this);
    return CheckGCAvailable(lua_gc(L_, LUA_GCSTEP, step_size), command) != 0;
  }
  if (command == "isrunning") {
    return CheckGCAvailable(lua_gc(L_, LUA_GCISRUNNING), command) != 0;
  }
  if (command == "incremental" || command == "generational") {
    // Bracketed for the same reason as "collect"/"step": luaC_changemode drives
    // the collector through a full cycle, which includes the state that runs
    // pending __gc finalizers. CR-10 F3 narrowed this function's scope to the
    // two obviously-collecting commands and took the bracket off these; a probe
    // measured 374 finalizers running here at depth 0 (CR-11 F3).
    const ExecutionScope exec(this);
    const int prev = CheckGCAvailable(
        lua_gc(L_, command == "incremental" ? LUA_GCINC : LUA_GCGEN), command);
    return std::string(prev == LUA_GCGEN ? "generational" : "incremental");
  }

  std::string msg = "Unknown GC command: '";
  msg += command;
  msg += '\'';
  throw std::runtime_error(EncodeNuls(std::move(msg)));
}

// No ExecutionScope. Every command in GarbageCollect that can reach a finalizer
// — "collect", "step", "incremental", "generational" — is bracketed;
// LUA_GCPARAM only reads or writes a collector tuning field and drives no
// collection at all, so no Lua can execute in here. The asymmetry with its
// neighbour is deliberate, not an omission (CR-10 F3, corrected by CR-11 F3
// after the mode switches turned out to run finalizers).
int LuaRuntime::GarbageCollectParam(const std::string& param, const int value) const {
  // Maps the `collectgarbage('param', ...)` names to the LUA_GCP* constants.
  static const std::unordered_map<std::string, int> kGCParams = {
    {"minormul",   LUA_GCPMINORMUL},
    {"majorminor", LUA_GCPMAJORMINOR},
    {"minormajor", LUA_GCPMINORMAJOR},
    {"pause",      LUA_GCPPAUSE},
    {"stepmul",    LUA_GCPSTEPMUL},
    {"stepsize",   LUA_GCPSTEPSIZE},
  };

  const auto it = kGCParams.find(param);
  if (it == kGCParams.end()) {
    std::string msg = "Unknown GC parameter: '";
    msg += param;
    msg += '\'';
    throw std::runtime_error(EncodeNuls(std::move(msg)));
  }
  if (value > kMaxGCParam) {
    std::string msg = "GC parameter '";
    msg += param;
    msg += "' must be at most ";
    msg += std::to_string(kMaxGCParam);
    throw std::runtime_error(msg);
  }
  // A negative value tells Lua to read without writing; the api_check on the
  // parameter index is already satisfied by the lookup above.
  return CheckGCAvailable(lua_gc(L_, LUA_GCPARAM, it->second, value), "param");
}

std::vector<std::string> LuaRuntime::AllLibraries() {
  return {"base", "package", "coroutine", "table", "io", "os", "string", "math", "utf8", "debug"};
}

std::vector<std::string> LuaRuntime::SafeLibraries() {
  return {"base", "package", "coroutine", "table", "string", "math", "utf8"};
}

// `sandbox`: what `safe` is usually assumed to be.
//
// **`safe` is not a sandbox and was not changed into one.** It omits `io`, `os`
// and `debug` — exactly what it documents — but keeps `package`, so `require`
// works and `package.path` is writable from inside; and `base` carries `dofile`
// and `loadfile`. Driven under `safe`, a script executes any readable `.lua`
// file on the host. Tightening `safe` in place would silently break every
// caller that uses `require` under it, so this is an additional preset rather
// than a redefinition.
//
// Two halves, and both are needed — dropping `package` alone leaves `dofile`:
//   * `package` is omitted here, which removes `require` and `package.path`;
//   * `dofile` and `loadfile` are cleared from the globals by the constructor,
//     because they live in `base` and cannot be omitted without losing
//     `pairs`, `type`, `tostring` and the rest.
//
// The binding also defaults `allowBytecode` to false for this preset, since
// `string.dump` + `load` would otherwise reach the bytecode loader.
std::vector<std::string> LuaRuntime::SandboxLibraries() {
  return {"base", "coroutine", "table", "string", "math", "utf8"};
}

// Both return std::string by value on purpose: they are called once per
// info() and callers store the result, so a string_view buys nothing and would
// change the core's public signature.
// NOLINTNEXTLINE(modernize-use-string-view)
std::string LuaRuntime::GetVersion() {
  return LUA_VERSION;
}

// NOLINTNEXTLINE(modernize-use-string-view)
std::string LuaRuntime::GetRelease() {
  return LUA_RELEASE;
}

int LuaRuntime::GetVersionNumber() {
  return LUA_VERSION_NUM;
}

// Monotonic, never reused, and never rewound — see Id(). Relaxed ordering is
// enough: the value is only ever compared for equality, never used to order
// anything.
uint64_t LuaRuntime::NextRuntimeId() {
  static std::atomic<uint64_t> counter{1};
  return counter.fetch_add(1, std::memory_order_relaxed);
}

namespace {
// The seed for the hash of every string a state interns. It was 0, so anyone who
// could choose the keys of a table, or the strings of a script's input, could
// choose ones that all collide. Lua's own choice mixes the clock with a few
// addresses, and those are the same in every run of the WebAssembly build.
unsigned int HashSeed() {
  try {
    std::random_device source;
    return source();
  } catch (const std::exception&) {
    return luaL_makeseed(nullptr);
  }
}
}  // namespace

// Delegating constructors funnel into the RuntimeConfig overload so state
// creation, the null check, library loading, and InitState() live in one place.
LuaRuntime::LuaRuntime() : LuaRuntime(RuntimeConfig{}) {}

LuaRuntime::LuaRuntime(const std::vector<std::string>& libraries)
    : LuaRuntime(RuntimeConfig{libraries, 0}) {}

LuaRuntime::LuaRuntime(const RuntimeConfig& config)
    : config_(config),
      max_instructions_(config.max_instructions),  // installed by InitState()
      timeout_ms_(config.timeout_ms) {             // ditto
  allocator_.limit = config.max_memory;
  // **Everything that can throw runs before lua_newstate.** A constructor that
  // throws never runs its destructor, so a throw after the state exists leaks
  // the whole lua_State. LibraryMask used to be evaluated after it, and every
  // `libraries: ['bogus']` leaked 5.4 KB (measured) — invisible to the sanitizer
  // harnesses, none of which sees a leak. The one throw below this line,
  // OpenState's, closes the state first.
  const int library_mask =
      config.libraries.empty() ? 0 : LibraryMask(config.libraries);
  // In the body rather than the initializer list: it needs allocator_.limit set.
  // NOLINTNEXTLINE(cppcoreguidelines-prefer-member-initializer)
  L_ = lua_newstate(LuaAllocator, &allocator_, HashSeed());
  if (!L_) {
    throw std::runtime_error("Failed to create Lua state");
  }
  OpenState(library_mask);
}

// Populates the fresh state — libraries, metatables, hook — inside a protected
// frame. Every step of it allocates, so a `maxMemory` too small to hold them
// raised LUA_ERRMEM with no pcall anywhere on the stack: the panic handler
// aborted the process for a limit lua_newstate itself had accepted.
//
// The runtime travels as a light-userdata argument because the registry entry
// the other trampolines read is one of the things being created here.
void LuaRuntime::OpenState(const int library_mask) {
  StateSetup setup{this, library_mask};
  lua_pushcfunction(L_, StateSetupRunner);  // light C function: never raises
  lua_pushlightuserdata(L_, &setup);        // a value, not an allocation
  if (lua_pcall(L_, 1, 0, 0) == LUA_OK) return;

  std::string message = "Failed to create Lua state: ";
  const char* reason = lua_tostring(L_, -1);
  message += reason != nullptr ? reason : "unknown error";
  // The destructor will not run, and nothing else owns the state.
  lua_close(L_);
  L_ = nullptr;
  throw std::runtime_error(message);
}

// Trampoline for OpenState: [setup] -> []. No C++ locals, so an ERRMEM longjmp
// has nothing to skip.
int LuaRuntime::StateSetupRunner(lua_State* L) {
  const auto* setup = static_cast<const StateSetup*>(lua_touserdata(L, 1));
  LuaRuntime* runtime = setup->runtime;
  lua_setwarnf(L, LuaWarn, runtime);
  if (!runtime->config_.libraries.empty()) {
    luaL_openselectedlibs(L, setup->library_mask, 0);
    runtime->InstallLimitGuards(L);
    if (!runtime->config_.process_exit && lua_getglobal(L, "os") == LUA_TTABLE) {
      lua_pushcfunction(L, LuaNoExit);
      lua_setfield(L, -2, "exit");
    }
    lua_settop(L, 1);
    runtime->CaptureStockLoaders(L);
    // The second half of the `sandbox` preset (see SandboxLibraries): `dofile`
    // and `loadfile` are filesystem doors that ship inside `base`, so they have
    // to be removed after the library is opened rather than by omitting it.
    // Keyed off the absence of `package` in an otherwise-base set, which is
    // exactly what the preset produces.
    if (runtime->config_.seal_base_filesystem) {
      lua_pushnil(L);
      lua_setglobal(L, "dofile");
      lua_pushnil(L);
      lua_setglobal(L, "loadfile");
    }
  }
  runtime->InitState();
  return 0;
}

// Notes which C functions are the standard library's four routes to the
// undumper, while the state is fresh and nothing can have replaced them. The
// bytecode guard swaps exactly these. Kept here rather than in the wrappers'
// upvalues: `debug.getupvalue(load, 1)` handed the original straight back.
void LuaRuntime::CaptureStockLoaders(lua_State* L) {
  const auto stock_global = [L](const char* name) {
    lua_getglobal(L, name);
    lua_CFunction fn = lua_tocfunction(L, -1);  // null when it was not loaded
    lua_pop(L, 1);
    return fn;
  };
  stock_loaders_.load = stock_global("load");
  stock_loaders_.loadfile = stock_global("loadfile");
  stock_loaders_.dofile = stock_global("dofile");
  if (lua_getglobal(L, "package") == LUA_TTABLE) {
    lua_getfield(L, -1, "searchers");
    lua_geti(L, -1, 2);
    stock_loaders_.lua_searcher = lua_tocfunction(L, -1);
    lua_pop(L, 2);
  }
  lua_pop(L, 1);
}

// C2 (CONTEXT-TEARDOWN-PLAN): end the state now, on request.
//
// **This is the destructor's body, extracted rather than copied.** Every line
// below is ordering that took several review passes to get right — error values
// unref'd while the state is still open, the five bridging handlers cleared
// before `lua_close` fires the `__gc` metamethods that reach them (M2, CR-11
// F5), the count-hook removed so a finalizer cannot trip the instruction limit.
// A second teardown path that reimplemented any of that would be wrong within a
// commit, so `~LuaRuntime` now calls this and does nothing else.
//
// Idempotent: `L_ == nullptr` is the closed state, and every caller of this
// class already guards on it (the `if (L_)` tests below predate this method).
void LuaRuntime::CloseState() {
  if (!L_) return;
  // Before anything else: every outstanding registry-slot owner reads this, and
  // from here their unref must become a no-op (see MakeRegistryOwner).
  if (state_open_) state_open_->store(false);
  // Drop any registry-backed error values while the Lua state is still open;
  // their RAII owners call luaL_unref, which must run before lua_close.
  last_error_value_.reset();
  pending_error_value_.reset();

  // lua_close() below runs __gc metamethods, which can reach the userdata GC
  // callback. Clear it first so teardown never calls back into a (possibly
  // already torn-down) host handler. The binding layer also clears it, but the
  // core must not depend on it. The output handler is kept until the state has
  // closed, because the caller of this is still there to be told; ~LuaRuntime,
  // whose caller may not be, drops it first.
  userdata_gc_callback_ = nullptr;
  // lua_close also fires the host-fn sentinel __gc metamethods; clear the
  // callback so teardown never calls back into a torn-down binding handler (M2).
  host_fn_gc_callback_ = nullptr;
  // Same reasoning for the proxy-userdata property handlers: a __gc metamethod
  // that reads a field off a proxy userdata during teardown reaches them. The
  // binding's DetachRuntimeHandlers clears these too, but as the comment above
  // says, the core must not depend on it — and until CR-11 F5 these were the
  // two of the five bridging handlers where it silently did.
  property_getter_ = nullptr;
  property_setter_ = nullptr;

  // Remove the count-hook before lua_close so a __gc finalizer running during
  // teardown can't trip the instruction limit / cancel raise.
  if (L_) lua_sethook(L_, nullptr, 0, 0);

  // Clean up stored function data
  for (auto& [data, destructor] : stored_function_data_) {
    if (destructor) destructor(data);
  }
  stored_function_data_.clear();

  if (L_) {
    lua_close(L_);
    L_ = nullptr;
  }
  output_handler_.reset();
  // Left for the finalizers lua_close ran; see HostFnSentinelGC.
  ClearHostFunctions();
  userdata_ref_counts_.clear();
  userdata_with_methods_.clear();
}

LuaRuntime::~LuaRuntime() {
  // Every handler CloseState leaves alone. Whoever installed them can be gone
  // already, and lua_close runs finalizers that would call them.
  output_handler_.reset();
  input_handler_.reset();
  file_reader_.reset();
  debug_hook_.reset();
  CloseState();
}

// --- Userdata metatable registration ---

void LuaRuntime::RegisterKnownUserdataTable() const {
  lua_newtable(L_);
  lua_createtable(L_, 0, 1);
  lua_pushliteral(L_, "v");
  lua_setfield(L_, -2, "__mode");
  lua_setmetatable(L_, -2);
  lua_rawsetp(L_, LUA_REGISTRYINDEX, &kKnownUserdataKey);
}

void LuaRuntime::RegisterUserdataMetatable() const {
  luaL_newmetatable(L_, kUserdataMetaName);
  lua_pushcfunction(L_, UserdataGC);
  lua_setfield(L_, -2, "__gc");
  LockMetatable(L_, "userdata");
  lua_pop(L_, 1);
}

void LuaRuntime::RegisterProxyUserdataMetatable() const {
  luaL_newmetatable(L_, kProxyUserdataMetaName);
  lua_pushcfunction(L_, UserdataGC);
  lua_setfield(L_, -2, "__gc");
  lua_pushcfunction(L_, UserdataIndex);
  lua_setfield(L_, -2, "__index");
  lua_pushcfunction(L_, UserdataNewIndex);
  lua_setfield(L_, -2, "__newindex");
  LockMetatable(L_, "userdata");
  lua_pop(L_, 1);
}

// --- Userdata metamethods ---

int LuaRuntime::UserdataGC(lua_State* L) {
  const auto* block = static_cast<int*>(lua_touserdata(L, 1));
  if (!block) return 0;

  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);

  if (runtime) {
    runtime->ReleaseUserdata(L, *block);
  }
  return 0;
}

namespace {
// The registry key of a userdata's method table: [] -> [key]. Built without a
// std::string, which a raise would leak. For a userdata that has methods this
// allocates nothing and cannot raise, since the key is already in the registry.
void PushUserdataMethodsKey(lua_State* L, const int ref_id) {
  std::array<char, 32> key{};
  (void)std::snprintf(key.data(), key.size(), "%s%d", LuaRuntime::kUserdataMethodsPrefix, ref_id);
  lua_pushstring(L, key.data());
}

// Pushes registry[prefix .. name]. The key is built on the Lua stack, because
// interning it can raise and a std::string would be leaked by that.
void PushRegistryEntry(lua_State* L, const char* prefix, const char* name) {
  lua_pushfstring(L, "%s%s", prefix, name);
  lua_rawget(L, LUA_REGISTRYINDEX);
}
}  // namespace

// Looks `key` up in a userdata's method table. On a hit it leaves the method
// closure on the stack and returns true; otherwise it leaves the stack as it
// found it. `has_method_table` reports whether the userdata has methods at all,
// which decides how a refused property read is reported (see StagePropertyRead).
bool LuaRuntime::PushUserdataMethod(lua_State* L, const LuaRuntime* runtime, const int ref_id,
                                    bool& has_method_table) {
  if (runtime->userdata_with_methods_.count(ref_id) == 0) return false;
  PushUserdataMethodsKey(L, ref_id);
  lua_rawget(L, LUA_REGISTRYINDEX);
  if (!lua_istable(L, -1)) {
    lua_pop(L, 1);  // pop the nil: no method table
    return false;
  }
  has_method_table = true;
  // By the key itself, argument 2: a name may contain a NUL.
  lua_pushvalue(L, 2);
  lua_rawget(L, -2);
  if (lua_isfunction(L, -1)) {
    // Cached closure from a previous access: return it (so obj.m == obj.m).
    lua_remove(L, -2);  // remove method table
    return true;
  }
  if (lua_isstring(L, -1)) {
    // First access: the value is the host function name. Build a closure
    // (upvalue 1: name), cache it back into the method table, and return it.
    lua_pushcclosure(L, UserdataMethodCall, 1);  // consumes the name string
    lua_pushvalue(L, 2);
    lua_pushvalue(L, -2);       // dup the closure
    lua_rawset(L, -4);          // method_table[key] = closure
    lua_remove(L, -2);          // remove method table
    return true;
  }
  lua_pop(L, 2);  // pop nil (key not found in method table) and the table
  return false;
}

// The property half of `__index`, shared by UserdataIndex and ClassIndex. It
// always leaves exactly one value on the stack: the property's value (or nil)
// and returns false, or an error message and returns true — for the caller to
// raise once this function's C++ locals (the getter's result, the caught
// exception) have been destroyed by returning.
//
// `with_position` reproduces luaL_error's "chunk:line: " prefix, which the class
// path has and the plain-userdata path never did.
bool LuaRuntime::StagePropertyRead(lua_State* L, const LuaRuntime* runtime,
                                   const int ref_id, const char* key,
                                   const bool has_methods, const bool with_position) {
  if (!runtime->property_getter_) {
    lua_pushnil(L);
    return false;
  }
  if (runtime->async_mode_) {
    // A worker thread owns the state; the getter would call into JS off the
    // main thread. Reject like the host-function path does.
    const std::string_view name = ViewAt(L, 2);
    if (with_position) luaL_where(L, 1);
    PushText(L, "property access is not available in async mode (reading '%s')", &name);
    if (with_position) lua_concat(L, 2);
    return true;
  }
  try {
    LuaPtr result;
    {
      // The readers walk the thread that read the property (see
      // debug_thread_). Closed before the push below, which can allocate.
      const DebugThreadScope debug_thread(runtime, L);
      // Sized: `key` is the frame's argument 2, and may contain a NUL.
      result = runtime->property_getter_(ref_id, std::string(key, lua_rawlen(L, 2)));
    }
    // On ERRMEM mid-push (F6) the frame unwound with the message on top, and
    // that message is what gets raised.
    return PushLuaValueProtected(L, result) != LUA_OK;
  } catch (const PropertyAccessDenied& e) {
    // An object with methods that isn't readable answers nil instead of
    // erroring (methods work independently of readable). Narrowed from
    // `catch (std::exception&)`: a getter — or a named accessor — that
    // genuinely threw must reach the script rather than arriving as an
    // indistinguishable nil. See PropertyAccessDenied.
    if (has_methods) {
      lua_pushnil(L);
      return false;
    }
    StagePropertyReadError(L, with_position, ViewAt(L, 2), FailureText(e));
  } catch (const std::exception& e) {
    StagePropertyReadError(L, with_position, ViewAt(L, 2), FailureText(e));
    NameStagedError(L);
  }
  return true;
}

int LuaRuntime::UserdataIndex(lua_State* L) {
  const auto* block = static_cast<int*>(lua_touserdata(L, 1));
  if (!block) return 0;

  const char* key = PropertyKey(L);
  if (!key) return 0;

  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);

  if (!runtime) {
    lua_pushnil(L);
    return 1;
  }

  // 1. A registered method wins. 2. Otherwise fall through to property access.
  //
  // Both helpers own their C++ locals — the registry-key std::string, the
  // getter's result, the caught exception — and stage any error on the Lua
  // stack, so those locals are gone before this frame longjmps (lua_error).
  bool has_method_table = false;
  if (PushUserdataMethod(L, runtime, *block, has_method_table)) return 1;
  if (StagePropertyRead(L, runtime, *block, key, has_method_table,
                        /*with_position=*/false)) {
    return lua_error(L);
  }
  return 1;
}

int LuaRuntime::UserdataNewIndex(lua_State* L) {
  const auto* block = static_cast<int*>(lua_touserdata(L, 1));
  if (!block) return 0;

  const char* key = PropertyKey(L);
  if (!key) {
    // Read under such a key, the object has nothing. A write went nowhere and
    // said nothing.
    return luaL_error(L, "Error writing property: a %s value cannot be a property name",
                      luaL_typename(L, 2));
  }

  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);

  bool raise = false;
  if (runtime && runtime->property_setter_) {
    if (runtime->async_mode_) {
      // A worker thread owns the state; the setter would call into JS off the
      // main thread. Reject like the host-function path does.
      const std::string_view name = ViewAt(L, 2);
      PushText(L, "property access is not available in async mode (writing '%s')", &name);
      raise = true;
    } else {
      try {
        const ConversionMeter meter(runtime);
        const auto value = ToLuaValue(L, 3);
        // See StagePropertyRead: the thread that wrote the property.
        const DebugThreadScope debug_thread(runtime, L);
        runtime->property_setter_(*block, std::string(key, lua_rawlen(L, 2)), value);
      } catch (const std::exception& e) {
        StageMessage(L, "Error writing property '%s': %s",
                     ViewAt(L, 2), FailureText(e));
        NameStagedError(L);
        raise = true;
      }
    }
  }
  if (raise) return lua_error(L);  // after the exception object is destroyed
  return 0;
}

// --- Userdata support methods ---

void LuaRuntime::SetUserdataGCCallback(UserdataGCCallback cb) {
  userdata_gc_callback_ = std::move(cb);
}

void LuaRuntime::SetPropertyHandlers(PropertyGetter getter, PropertySetter setter) {
  property_getter_ = std::move(getter);
  property_setter_ = std::move(setter);
}

void LuaRuntime::SetPauseHook(const PauseHook hook) {
  pause_hook_ = hook;
  InstallExecutionHook();
}

void LuaRuntime::SetAsyncMode(bool enabled) { async_mode_ = enabled; }
bool LuaRuntime::IsAsyncMode() const { return async_mode_; }

// --- Worker-thread registry-unref deferral (H9c) ---

void LuaRuntime::BeginWorkerUnrefDeferral() {
  const std::scoped_lock lk(deferred_unref_mutex_);
  worker_active_ = true;
}

void LuaRuntime::EndWorkerUnrefDeferral() {
  const std::scoped_lock lk(deferred_unref_mutex_);
  worker_active_ = false;
  // Drain under the lock: any concurrent main-thread finalizer blocks here, so
  // the drain's unrefs never overlap a finalizer's. The worker has finished
  // touching Lua and the main thread is still blocked (is_busy_), so mutating
  // the registry now is safe.
  for (const int ref : deferred_unrefs_) luaL_unref(L_, LUA_REGISTRYINDEX, ref);
  deferred_unrefs_.clear();
}

void LuaRuntime::UnrefOrDefer(int ref) {
  const std::scoped_lock lk(deferred_unref_mutex_);
  if (worker_active_) {
    // A worker is mid-run off-thread; queue the unref for EndWorkerUnrefDeferral
    // rather than mutating the registry concurrently with the worker's Lua.
    deferred_unrefs_.push_back(ref);
  } else {
    luaL_unref(L_, LUA_REGISTRYINDEX, ref);
  }
}

// Free function the registry-owner deleter routes through (declared in the
// header before LuaRuntime is complete). Resolves the runtime from the main
// state's extra space so it can consult the deferral queue without reading the
// registry or taking a Lua lock.
// See the header. Mirrors MakeRegistryOwner's main-thread resolution so that
// "the runtime this ref belongs to" is computed one way everywhere.
LuaRuntime* detail::OwningRuntime(lua_State* L) {
  if (!L) return nullptr;
  lua_rawgeti(L, LUA_REGISTRYINDEX, LUA_RIDX_MAINTHREAD);
  lua_State* main_state = lua_tothread(L, -1);
  lua_pop(L, 1);
  if (!main_state) main_state = L;  // defensive, as in MakeRegistryOwner
  return *static_cast<LuaRuntime**>(lua_getextraspace(main_state));
}

std::shared_ptr<std::atomic<bool>> detail::StateOpenToken(lua_State* L) {
  if (const LuaRuntime* runtime = OwningRuntime(L)) return runtime->StateOpenFlag();
  return nullptr;
}

void detail::RequireStackHeadroom(const int depth) {
  constexpr int kStride = 4;
  if (stack_headroom == nullptr || depth == 0 || depth % kStride != 0) return;
  if (!stack_headroom()) {
    throw std::runtime_error("stack overflow: a value is nested too deeply to convert with the "
                             "stack that is left");
  }
}

void detail::UnrefRegistrySlot(lua_State* main_state, int ref) {
  if (auto* runtime = *static_cast<LuaRuntime**>(lua_getextraspace(main_state))) {
    runtime->UnrefOrDefer(ref);
  } else {
    // No runtime recorded (should not happen once InitState has run): fall back
    // to an immediate unref.
    luaL_unref(main_state, LUA_REGISTRYINDEX, ref);
  }
}

namespace {
// Pushes the userdata Lua has for `ref_id` and returns true, or pushes nothing.
bool PushKnownUserdata(lua_State* L, const int ref_id) {
  if (lua_rawgetp(L, LUA_REGISTRYINDEX, &kKnownUserdataKey) == LUA_TTABLE) {
    lua_rawgeti(L, -1, ref_id);
    lua_remove(L, -2);
  }
  if (lua_isuserdata(L, -1) != 0) return true;
  lua_pop(L, 1);
  return false;
}

// Records the userdata on top of the stack, which stays there. Can raise.
void RememberUserdata(lua_State* L, const int ref_id) {
  if (lua_rawgetp(L, LUA_REGISTRYINDEX, &kKnownUserdataKey) == LUA_TTABLE) {
    lua_pushvalue(L, -2);
    lua_rawseti(L, -2, ref_id);
  }
  lua_pop(L, 1);
}
}  // namespace

void LuaRuntime::CreateUserdataGlobal(const std::string& name, int ref_id) {
  // Protected so an OOM (under maxMemory) allocating the userdata, or a raising
  // __newindex on a _G metatable, throws instead of aborting (M3). The build is
  // self-contained; the pcall frame discards the stack on the way out.
  RunProtected([&]() {
    auto* block = static_cast<int*>(lua_newuserdata(L_, sizeof(int)));
    *block = ref_id;
    luaL_setmetatable(L_, kUserdataMetaName);          // [ud]
    RememberUserdata(L_, ref_id);
    lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // [ud, _G]
    lua_pushlstring(L_, name.data(), name.size());     // [ud, _G, key]
    lua_pushvalue(L_, -3);                             // [ud, _G, key, ud]
    lua_settable(L_, -3);                             // _G[key] = ud (may __newindex)
  });
  IncrementUserdataRefCount(ref_id);
}

void LuaRuntime::CreateProxyUserdataGlobal(const std::string& name, int ref_id) {
  RunProtected([&]() {
    auto* block = static_cast<int*>(lua_newuserdata(L_, sizeof(int)));
    *block = ref_id;
    luaL_setmetatable(L_, kProxyUserdataMetaName);     // [ud]
    RememberUserdata(L_, ref_id);
    lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // [ud, _G]
    lua_pushlstring(L_, name.data(), name.size());     // [ud, _G, key]
    lua_pushvalue(L_, -3);                             // [ud, _G, key, ud]
    lua_settable(L_, -3);                             // _G[key] = ud (may __newindex)
  });
  IncrementUserdataRefCount(ref_id);
}

void LuaRuntime::RemoveGlobalRaw(const std::string& name) const {
  // Raw so no metamethod can fire mid-rollback; protected because the key push
  // allocates and this runs on OOM-failure paths (CR-7 F3).
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // [_G]
    lua_pushlstring(L_, name.data(), name.size());          // [_G, key]
    lua_pushnil(L_);                                        // [_G, key, nil]
    lua_rawset(L_, -3);                                     // _G[key] = nil (raw)
    lua_pop(L_, 1);                                         // pop _G
  });
}

void LuaRuntime::IncrementUserdataRefCount(int ref_id) {
  userdata_ref_counts_[ref_id]++;
}

void LuaRuntime::DecrementUserdataRefCount(const int ref_id) {
  const auto it = userdata_ref_counts_.find(ref_id);
  if (it == userdata_ref_counts_.end()) return;
  if (it->second > 1) {
    --it->second;
    return;
  }
  try {
    RunProtected([&]() { ReleaseUserdata(L_, ref_id); });
  } catch (const std::exception&) {
    // Out of memory before the count was touched: the records stay until reset().
    // This is called from a destructor, which has nobody to tell.
  }
}

// One userdata block for `ref_id` is gone; the last one takes its method table
// and the binding's record with it. `L` is the thread the finalizer runs on, and
// nothing here may raise on it: Lua turns the collector off while it finalizes,
// and an error raised on any other thread jumps past the code that turns it back
// on. This used the main state, so one failed allocation under a coroutine left
// the context without a collector for good.
void LuaRuntime::ReleaseUserdata(lua_State* L, const int ref_id) {
  const auto it = userdata_ref_counts_.find(ref_id);
  if (it == userdata_ref_counts_.end()) return;
  if (--it->second > 0) return;
  userdata_ref_counts_.erase(it);

  // Only for one that has methods: the key is then in the registry already, so
  // neither pushing it nor clearing its entry allocates.
  if (userdata_with_methods_.erase(ref_id) > 0) {
    PushUserdataMethodsKey(L, ref_id);
    lua_pushnil(L);
    lua_rawset(L, LUA_REGISTRYINDEX);
  }

  // The GC callback reaches into the binding layer's N-API state (it frees a
  // Napi::ObjectReference). During worker-thread async that would be an
  // off-thread N-API call, so skip it. The binding entry is reclaimed when
  // the context is destroyed; leaking it for the run is better than a crash.
  //
  // Contained for the same reason DispatchOutput and DispatchDebugHook are:
  // Lua is built as C, this runs inside the UserdataGC `__gc` C frame, and a
  // C++ exception must not unwind through it (CR-15 F6). The binding's
  // handler is a map erase today and effectively non-throwing — but the
  // rule these bridges follow is that the core must not depend on that.
  if (userdata_gc_callback_ && !async_mode_) {
    try {
      userdata_gc_callback_(ref_id);
    } catch (...) {
      // A throwing GC notification is swallowed rather than corrupting the
      // VM mid-collection. There is no caller to report it to: the collector
      // is the caller.
    }
  }
}

void LuaRuntime::SetUserdataMethodTable(
    const int ref_id,
    const std::unordered_map<std::string, std::string>& method_map) {
  // Protected so an OOM building the method table throws instead of aborting (M3).
  RunProtected([&]() {
    PushUserdataMethodsKey(L_, ref_id);
    // Create a table: { method_name = "host_func_name", ... }
    lua_newtable(L_);
    for (const auto& [name, func_name] : method_map) {
      lua_pushlstring(L_, func_name.data(), func_name.size());
      SetFieldSized(L_, name);
    }
    // Store in registry: _ud_methods_<ref_id> = table (consumes both)
    lua_rawset(L_, LUA_REGISTRYINDEX);
  });
  userdata_with_methods_.insert(ref_id);
}

// The wording that differs between the two host-call bridges, as PushText
// formats. Everything else about them is one algorithm
// (RunHostCall), which used to be written out twice — once in LuaCallHostFunction and once
// in UserdataMethodCall — and kept in step by hand.
struct LuaRuntime::HostCallMessages {
  const char* bad_args;       // (name, what)
  const char* threw;          // (name, what)
  const char* threw_unknown;  // (name)
  const char* foreign_await;  // (name)
  const char* bad_result;     // (name, what)
};

int LuaRuntime::UserdataMethodCall(lua_State* L) {
  // upvalue 1: host function name (string)
  // When called as obj:method(a, b), the stack has: obj, a, b
  // Sized, as in LuaCallHostFunction: it ends in the method's own name.
  size_t name_size = 0;
  const char* name_text = lua_tolstring(L, lua_upvalueindex(1), &name_size);
  // For messages, up to the NUL that a global's name is numbered behind.
  const std::string_view func_name = name_text != nullptr ? name_text : "";

  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);

  if (!runtime) {
    lua_pushstring(L, "LuaRuntime not found in registry");
    return lua_error(L);
  }

  const auto it = runtime->host_functions_.find(
      name_text != nullptr ? std::string(name_text, name_size) : std::string());
  if (it == runtime->host_functions_.end()) {
    return RaiseText(L, /*located=*/false, "Method '%s' not found", func_name);
  }

  if (runtime->async_mode_) {
    return RaiseText(L, /*located=*/true,
      "JS callbacks are not available in async mode (called method '%s')", func_name);
  }

  static constexpr HostCallMessages kMessages = {
    "Error converting arguments for method '%s': %s",
    "Method '%s' threw an exception: %s",
    "Method '%s' threw an unknown exception",
    "cannot await a JS Promise from a coroutine this run is not "
    "driving (method '%s'); await at the top level of execute_async / "
    "call_async, or drive the coroutine with resume_async",
    "Error converting return value from method '%s': %s",
  };
  // All arguments are converted, including self at position 1. See
  // LuaCallHostFunction for why this is two statements and why `it` is named
  // exactly once.
  const HostCallOutcome outcome = RunHostCall(
      L, runtime, it->second, func_name, kMessages);
  return FinishHostCall(L, outcome);
}

// --- Class / usertype support ---

// Inherits the base class's metamethods (C4) into the metatable at `mt_idx`.
// Anything the class set itself — its own metamethods and every reserved key
// (__gc, __index, __newindex, __name, the class marker) — is already present,
// so the "absent here" test is all the filtering the copy needs. The values are
// plain Lua closures over a host-function name, so copying the reference is
// enough; the parent's registered callbacks stay the ones that run.
//
// Called from inside RegisterClass's protected frame, and holds no C++ object
// with a destructor for the same reason that function's thunk does not (N2).
void LuaRuntime::InheritClassMetamethods(const int mt_idx, const char* parent_mt_name) const {
  lua_getfield(L_, LUA_REGISTRYINDEX, parent_mt_name);
  const int parent_idx = lua_gettop(L_);
  lua_pushnil(L_);
  while (lua_next(L_, parent_idx) != 0) {
    // [.., parent_mt, key, value]. Only string keys are metamethod names, and
    // testing the type first keeps lua_tostring from rewriting a numeric key
    // in place (which would break lua_next).
    if (lua_type(L_, -2) == LUA_TSTRING) {
      const char* mm_key = lua_tostring(L_, -2);
      lua_getfield(L_, mt_idx, mm_key);
      const bool already_set = !lua_isnil(L_, -1);
      lua_pop(L_, 1);
      if (!already_set) {
        lua_pushvalue(L_, -1);
        lua_setfield(L_, mt_idx, mm_key);
      }
    }
    lua_pop(L_, 1);  // pop value, keep key for the next lua_next
  }
  lua_pop(L_, 1);  // pop parent metatable
}

namespace {
// Can raise (it interns the keys), so only for a protected frame.
void ClearRegistryKeys(lua_State* L, const std::initializer_list<const char*> keys) {
  for (const char* key : keys) {
    lua_pushnil(L);
    lua_setfield(L, LUA_REGISTRYINDEX, key);
  }
}
}  // namespace

void LuaRuntime::RegisterClass(
    const std::string& class_name,
    const std::string& constructor_func_name,
    const std::unordered_map<std::string, std::string>& method_map,
    const std::vector<MetatableEntry>& metamethods,
    const std::string& parent_class_name,
    const std::vector<MetatableEntry>& statics) const {
  // A class is named by C strings throughout: its metatable, its registry
  // entries, its global. A NUL would end each of them early, and "Point\0x"
  // would take over the parts of a class called "Point".
  for (const std::string& name : {class_name, parent_class_name}) {
    if (name.find('\0') != std::string::npos) {
      throw std::runtime_error("a class name cannot contain a NUL character");
    }
  }

  // The whole build (metatable, method table, class global) runs in one
  // protected frame so an OOM under maxMemory, or a raising __newindex on a _G
  // metatable at the final lua_setglobal, throws instead of aborting (M3). Every
  // allocation and _G write below is therefore protected.
  //
  // The key strings live out here, not in the thunk: a Lua ERRMEM longjmp to
  // the pcall skips destructors of thunk-local C++ objects (N2).
  const std::string mt_name = kClassMetaPrefix + class_name;
  const std::string methods_key = kClassMethodsPrefix + class_name;
  const std::string parent_mt_name =
    parent_class_name.empty() ? std::string() : kClassMetaPrefix + parent_class_name;
  const std::string parent_key = kClassParentPrefix + class_name;
  try {
  RunProtected([&]() {
  // 0. A base class must already exist: the method chain and the metamethod
  // copy below both read its registry entries.
  if (!parent_class_name.empty()) {
    lua_getfield(L_, LUA_REGISTRYINDEX, parent_mt_name.c_str());
    const bool ok = lua_istable(L_, -1);
    lua_pop(L_, 1);
    if (!ok) {
      throw std::runtime_error(
        "base class '" + parent_class_name + "' is not registered");
    }
  }

  // 1. Create the shared per-class instance metatable. A new one every time:
  // luaL_newmetatable answers with whatever a failed attempt at this name left
  // behind, and that attempt's metamethods and base class would survive in it.
  ClearRegistryKeys(L_, {mt_name.c_str(), methods_key.c_str(), parent_key.c_str()});
  lua_newtable(L_);
  const int mt_idx = lua_gettop(L_);
  lua_pushvalue(L_, mt_idx);
  lua_setfield(L_, LUA_REGISTRYINDEX, mt_name.c_str());

  lua_pushcfunction(L_, UserdataGC);
  lua_setfield(L_, -2, "__gc");

  // __index closure carries the class name as an upvalue so it can find the
  // shared method table, then falls through to property access.
  lua_pushstring(L_, class_name.c_str());
  lua_pushcclosure(L_, ClassIndex, 1);
  lua_setfield(L_, -2, "__index");

  // __newindex reuses the property-setter path (honors the writable flag).
  lua_pushcfunction(L_, UserdataNewIndex);
  lua_setfield(L_, -2, "__newindex");

  LockMetatable(L_, class_name.c_str());

  // __name aids default tostring() and error messages.
  lua_pushstring(L_, class_name.c_str());
  lua_setfield(L_, -2, "__name");

  // Marker so ToLuaValue recognizes instances as JS-backed class userdata
  // (and recovers the class name) rather than treating them as opaque.
  lua_pushstring(L_, class_name.c_str());
  lua_rawsetp(L_, -2, &kClassMarkerKey);

  // Operator overloads / other metamethods dispatch through the host bridge.
  // Built by the shared helper like every other host-function closure: class
  // names are never reserved as reclaimable (registered_classes_ forbids
  // superseding them), so this is the same one-upvalue closure the bare push
  // produced — routing it through the helper is what keeps the helper's
  // "single place" claim true (CR-12 F2).
  for (const auto& mm : metamethods) {
    PushHostFunctionClosure(L_, mm.func_name);
    SetFieldSized(L_, mm.key);  // the metatable is at mt_idx, the top
  }

  if (!parent_class_name.empty()) {
    InheritClassMetamethods(mt_idx, parent_mt_name.c_str());

    // Record the link so ClassIndex can chain method lookups.
    lua_pushstring(L_, parent_class_name.c_str());
    lua_setfield(L_, LUA_REGISTRYINDEX, parent_key.c_str());
  }

  lua_settop(L_, mt_idx - 1);  // pop metatable

  // 2. Store the shared method table in the registry: { name = host_func_name }.
  lua_newtable(L_);
  for (const auto& [name, func_name] : method_map) {
    lua_pushlstring(L_, func_name.data(), func_name.size());
    SetFieldSized(L_, name);
  }
  lua_setfield(L_, LUA_REGISTRYINDEX, methods_key.c_str());

  // 3. Create the class global table with a `new` constructor function, plus
  // any class-level statics (P2a). Statics go on this table, not the instance
  // metatable, so they are reached as `ClassName.thing` and are invisible to
  // `instance.thing` — which is the whole distinction they exist to draw.
  lua_newtable(L_);
  const int class_idx = lua_gettop(L_);
  PushHostFunctionClosure(L_, constructor_func_name);  // see the metamethod loop
  lua_setfield(L_, class_idx, "new");
  for (const auto& s : statics) {
    if (s.is_function) {
      PushHostFunctionClosure(L_, s.func_name);
    } else if (RequireStored(L_, s.value, s.key); PushLuaValueProtected(L_, s.value) != LUA_OK) {
      // Already inside RunProtected: the failed push left the pcall's message
      // on the stack, so re-raise it rather than inventing one.
      lua_error(L_);
    }
    SetFieldSized(L_, s.key);  // the class table is at class_idx, the top
  }
  lua_setglobal(L_, class_name.c_str());
  });
  } catch (...) {
    // The class does not exist, so nothing may find it: a later class could
    // name it as a base. Best effort — the keys can fail to intern when memory
    // is what ran out, and the next attempt clears them again anyway.
    try {
      RunProtected([&]() {
        ClearRegistryKeys(L_, {mt_name.c_str(), methods_key.c_str(), parent_key.c_str()});
      });
    } catch (...) { /* reported below */ }
    throw;
  }
  ++class_count_;
}

// With a class method table at `methods_idx`, pushes the method closure for the
// key at argument 2 and returns true, or pushes nothing and returns false.
bool LuaRuntime::PushMethodClosure(lua_State* L, const int methods_idx) {
  lua_pushvalue(L, 2);
  lua_rawget(L, methods_idx);
  const int found = lua_type(L, -1);
  // Cached closure (shared across instances of this class).
  if (found == LUA_TFUNCTION) return true;
  if (found == LUA_TSTRING) {
    // First access: the value is the host function name. Build a bound
    // method closure from it.
    lua_pushcclosure(L, UserdataMethodCall, 1);  // consumes name as upvalue 1
    return true;
  }
  lua_pop(L, 1);  // pop nil (key not a method of this class)
  return false;
}

// Looks argument 2 up in the shared class method table, walking up the inheritance
// chain (C4) until it is found or the chain ends. On a hit it leaves the method
// closure on the stack and returns true; otherwise it leaves the stack as it
// found it. `has_methods` reports whether any class on the chain has a method
// table.
bool LuaRuntime::PushClassMethod(lua_State* L, const LuaRuntime* runtime,
                                 const char* class_name, bool& has_methods) {
  // The class's own method table stays at a fixed slot: it is the cache an
  // inherited method is memoized into, so the walk happens once per class
  // rather than once per call. Above it, the name of the class being examined.
  // Everything here is on the Lua stack, since any of it can raise.
  const int own_idx = lua_gettop(L) + 1;
  const int name_idx = own_idx + 1;
  const char* current = class_name;
  if (current == nullptr) return false;
  PushRegistryEntry(L, kClassMethodsPrefix, current);
  lua_pushstring(L, current);

  // A chain is acyclic by construction (a base class must already be
  // registered, and a name cannot be registered twice), so it visits no more
  // classes than there are. Bounded by that count for the sake of a registry
  // someone tampered with from Lua. The bound used to be 32, and a class
  // deeper than that silently lost its oldest ancestors' methods.
  for (int depth = 0; depth < runtime->class_count_ && current != nullptr; ++depth) {
    PushRegistryEntry(L, kClassMethodsPrefix, current);
    const int methods_idx = lua_gettop(L);
    if (lua_istable(L, methods_idx)) {
      has_methods = true;
      if (PushMethodClosure(L, methods_idx)) {
        if (lua_istable(L, own_idx)) {
          lua_pushvalue(L, 2);
          lua_pushvalue(L, -2);        // dup the closure
          lua_rawset(L, own_idx);      // own_methods[key] = closure
        }
        // Collapse [.., own, name, methods, closure] down to just the closure.
        lua_replace(L, own_idx);
        lua_settop(L, own_idx);
        return true;
      }
    }
    lua_pop(L, 1);  // pop this class's method table (or nil)

    // Step to the base class, if this one has any.
    PushRegistryEntry(L, kClassParentPrefix, current);
    lua_replace(L, name_idx);
    current = lua_tostring(L, name_idx);
  }

  lua_settop(L, own_idx - 1);
  return false;
}

int LuaRuntime::ClassIndex(lua_State* L) {
  const auto* block = static_cast<int*>(lua_touserdata(L, 1));
  if (!block) { lua_pushnil(L); return 1; }

  const char* key = PropertyKey(L);
  if (!key) { lua_pushnil(L); return 1; }

  const char* class_name = lua_tostring(L, lua_upvalueindex(1));

  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  if (!runtime) { lua_pushnil(L); return 1; }

  // 1. A method, own or inherited. 2. Otherwise fall through to property
  // access. See UserdataIndex: both helpers own their C++ locals and stage any
  // error on the Lua stack, so nothing is live across the lua_error below.
  bool has_methods = false;
  if (PushClassMethod(L, runtime, class_name, has_methods)) return 1;
  if (StagePropertyRead(L, runtime, *block, key, has_methods,
                        /*with_position=*/true)) {
    return lua_error(L);
  }
  return 1;
}

// --- Metatable support ---

void LuaRuntime::StoreHostFunction(const std::string& name, Function fn) {
  // Assigning a fresh owner rather than into the existing std::function: a
  // bridge that is mid-call on this name holds its own share and keeps running
  // against the callable it started with (CR-11 F2).
  host_functions_[name] = std::make_shared<Function>(std::move(fn));
}

void LuaRuntime::RemoveHostFunction(const std::string& name) {
  host_functions_.erase(name);
}

void LuaRuntime::ClearHostFunctions() {
  // See the header: the binding owner calls this from its destructor, before
  // its own members die, so a __gc finalizer running during a later lua_close
  // can't dispatch into it (CR-10 F2). reclaimable_host_fns_ is cleared too so
  // a sentinel __gc firing during teardown finds no entry to decrement rather
  // than resurrecting one.
  host_functions_.clear();
  reclaimable_host_fns_.clear();
}

void LuaRuntime::RegisterReclaimableHostFunction(const std::string& name, Function fn) {
  host_functions_[name] = std::make_shared<Function>(std::move(fn));
  reclaimable_host_fns_[name] = 0;  // live-closure count, incremented on each push
}

void LuaRuntime::ReserveReclaimableHostFunction(const std::string& name) {
  // See the header: the reservation exists only so a closure materialized by
  // the core call below the caller carries the reclaim sentinel. No
  // host_functions_ entry is created, so the CR-8 F3 ordering — nothing
  // registered until the core call succeeds — is preserved exactly.
  reclaimable_host_fns_.emplace(name, 0);
}

bool LuaRuntime::EraseReclaimableIfUnpushed(const std::string& name) {
  const auto it = reclaimable_host_fns_.find(name);
  if (it == reclaimable_host_fns_.end() || it->second != 0) return false;
  reclaimable_host_fns_.erase(it);
  host_functions_.erase(name);
  return true;
}

void LuaRuntime::SetHostFunctionGCCallback(HostFunctionGCCallback cb) {
  host_fn_gc_callback_ = std::move(cb);
}

void LuaRuntime::RegisterHostFnSentinelMetatable() const {
  luaL_newmetatable(L_, kHostFnSentinelMeta);
  lua_pushcfunction(L_, HostFnSentinelGC);
  lua_setfield(L_, -2, "__gc");
  lua_pop(L_, 1);
  luaL_newmetatable(L_, kHostFnWatchMeta);
  lua_pushliteral(L_, "k");
  lua_setfield(L_, -2, "__mode");
  lua_pop(L_, 1);
}

namespace {
// Whether the closure the sentinel at argument 1 belongs to is still in its
// watch table (see PushHostFunctionClosure). Allocates nothing.
bool ClosureSurvives(lua_State* L) {
  if (lua_getiuservalue(L, 1, 1) != LUA_TTABLE) return false;
  lua_pushnil(L);
  return lua_next(L, -2) != 0;
}
}  // namespace

// __gc for the sentinel userdata carried as a reclaimable closure's upvalue.
// Fires when that closure is collected. Holds no non-trivial C++ locals across
// a raise, so it is safe on any GC path.
//
// Or when it is about to be used once more. Lua finalizes everything it found
// dead in a cycle one by one, in the reverse of the order it was marked in, and
// all of it is alive until then: an object's own `__gc` can call a callback whose
// sentinel has already been here. That callback was gone, and the finalizer got
// "Host function not found". So a closure that some dead object still leads to
// keeps its entry, and the sentinel is marked again and waits for the next cycle.
int LuaRuntime::HostFnSentinelGC(lua_State* L) {
  auto** slot = static_cast<std::string**>(lua_touserdata(L, 1));
  if (!slot || !*slot) return 0;
  // While the state closes there is no next cycle, and CloseState drops the
  // entries once every finalizer has run.
  const auto* owner = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  const bool closing = !owner->state_open_->load();
  if (!closing && ClosureSurvives(L)) {
    lua_settop(L, 1);
    lua_getmetatable(L, 1);
    lua_setmetatable(L, 1);
    return 0;
  }
  const std::string* namep = *slot;
  *slot = nullptr;  // guard against a double __gc

  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  if (runtime && !closing) runtime->OnHostFnClosureCollected(*namep);

  delete namep;
  return 0;
}

void LuaRuntime::OnHostFnClosureCollected(const std::string& name) {
  const auto it = reclaimable_host_fns_.find(name);
  if (it == reclaimable_host_fns_.end()) return;
  if (--it->second <= 0) {
    reclaimable_host_fns_.erase(it);
    host_functions_.erase(name);
    // Drop the binding's paired JS reference. Skip during a worker run — that
    // would be an off-thread N-API call; the entry is then reclaimed with the
    // context instead, matching the userdata GC callback's tradeoff.
    //
    // Contained: this is reached from HostFnSentinelGC, a `__gc` C frame, and a
    // C++ exception must not unwind through Lua's C frames — the same rule
    // DispatchOutput, DispatchDebugHook and DecrementUserdataRefCount follow
    // (CR-15 F6). These four are now the complete set of core→binding bridges
    // that dispatch from inside a Lua frame; a fifth belongs here too.
    if (host_fn_gc_callback_ && !async_mode_) {
      try {
        host_fn_gc_callback_(name);
      } catch (...) {
        // Swallowed rather than corrupting the VM mid-collection; the collector
        // is the caller and has nowhere to report it.
      }
    }
  }
}

// Pushes the table a global names, or throws. Raises too: call it under
// RunProtected.
void LuaRuntime::PushGlobalTable(const std::string& name) const {
  // Read through the protected _G[name] path so a raising __index metamethod
  // on the globals table can't panic.
  PushProtectedGlobal(name);
  if (lua_isnil(L_, -1)) {
    std::string msg = "Global '";
    msg += name;
    msg += "' does not exist";
    throw std::runtime_error(EncodeNuls(std::move(msg)));
  }
  if (!lua_istable(L_, -1)) {
    std::string msg = "Global '";
    msg += name;
    msg += "' is not a table";
    throw std::runtime_error(EncodeNuls(std::move(msg)));
  }
}

// Pushes the table a reference names, or throws.
void LuaRuntime::PushTableRef(const int registry_ref) const {
  lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);
  if (!lua_istable(L_, -1)) {
    throw std::runtime_error("table reference does not name a table");
  }
}

void LuaRuntime::SetGlobalMetatableRef(const std::string& name, const int metatable_ref) const {
  RunProtected([&]() {
    PushGlobalTable(name);
    PushTableRef(metatable_ref);
    lua_setmetatable(L_, -2);
  });
}

void LuaRuntime::SetTableRefMetatableRef(const int registry_ref, const int metatable_ref) const {
  RunProtected([&]() {
    PushTableRef(registry_ref);
    PushTableRef(metatable_ref);
    lua_setmetatable(L_, -2);
  });
}

void LuaRuntime::SetGlobalMetatable(const std::string& name, const std::vector<MetatableEntry>& entries) const {
  // One protected frame covers the read (already protected on its own), the
  // metatable allocation (M3), and lua_setmetatable. Validation throws and
  // PushLuaValue depth throws propagate out of RunProtected unchanged.
  RunProtected([&]() {
    PushGlobalTable(name);

    // Create the metatable
    lua_newtable(L_);

    for (const auto& entry : entries) {
      if (entry.is_function) {
        // One builder for every host-function closure, so a name the binding
        // reserved as reclaimable gets its sentinel here (CR-11 F4).
        PushHostFunctionClosure(L_, entry.func_name);
      } else {
        RequireStored(L_, entry.value, entry.key);
        PushLuaValue(L_, entry.value);
      }
      SetFieldSized(L_, entry.key);
    }

    // Set the metatable on the target table (pops metatable)
    lua_setmetatable(L_, -2);
  });
}

void LuaRuntime::SetTableRefMetatable(const int registry_ref,
                                      const std::vector<MetatableEntry>& entries) const {
  // Same shape as SetGlobalMetatable, minus the global lookup: the target comes
  // out of the registry with a rawget, which cannot run a metamethod and cannot
  // allocate. Everything after it — the metatable table, each entry's closure or
  // pushed value, and lua_setmetatable — allocates, so the whole build stays in
  // one protected frame (M3).
  RunProtected([&]() {
    PushTableRef(registry_ref);

    lua_newtable(L_);

    for (const auto& entry : entries) {
      if (entry.is_function) {
        // See SetGlobalMetatable: one builder, so a reserved name is reclaimable.
        PushHostFunctionClosure(L_, entry.func_name);
      } else {
        RequireStored(L_, entry.value, entry.key);
        PushLuaValue(L_, entry.value);
      }
      SetFieldSized(L_, entry.key);
    }

    lua_setmetatable(L_, -2);
  });
}

// --- Module / require support ---

bool LuaRuntime::HasPackageLibrary() const {
  const StackGuard guard(L_);
  PushProtectedGlobal("package");
  return lua_istable(L_, -1);  // lua_istable already implies non-nil
}

void LuaRuntime::AddSearchPath(const std::string& path) const {
  if (!HasPackageLibrary()) {
    throw std::runtime_error(
      "Cannot add search path: the 'package' library is not loaded. "
      "Include 'package' in the libraries option.");
  }
  // Found by `capability-matrix` the moment `filesystem: 'deny'` existed, and
  // it is the real thing that config caught: with the path searchers denied, a
  // search path can never be consulted, so accepting one and appending it to
  // `package.path` is accept-and-retain — an entry point that "returned
  // normally and had no observable effect" (`LIMITATIONS.md` §8). Refusing is
  // the contract, and it points at the two doors that do still work.
  if (!filesystem_allowed_) {
    throw std::runtime_error(
      "Cannot add search path: this Lua context was created with filesystem "
      "access denied, so require() never consults package.path. Use "
      "register_module() or add_searcher() to serve modules from the host.");
  }

  // `require` reads package.path as a C string, so everything after the NUL,
  // paths added later included, would never be searched.
  if (path.find('\0') != std::string::npos) {
    throw std::runtime_error("a search path cannot contain a NUL character");
  }

  // Protected so the pushstring/setfield allocation (M3) — and a __newindex on
  // a metatabled package table — throw rather than abort.
  //
  // The appended string lives out here so no std::string local sits in the
  // thunk while a raise-capable Lua call executes — an ERRMEM longjmp to the
  // pcall would skip its destructor (N2). The assigns/appends inside the thunk
  // can only throw C++ exceptions, which the trampoline catches normally.
  std::string appended;
  RunProtected([&]() {
    PushProtectedGlobal("package");

    // Get current package.path
    lua_getfield(L_, -1, "path");
    const char* current_raw = lua_tostring(L_, -1);
    appended.assign(current_raw ? current_raw : "");
    lua_pop(L_, 1);  // pop path string

    // Append the new path
    if (!appended.empty()) {
      appended += ';';
    }
    appended += path;

    // Set the updated package.path
    lua_pushstring(L_, appended.c_str());
    lua_setfield(L_, -2, "path");
  });
}

void LuaRuntime::RequireModuleName(const std::string& name) const {
  if (!HasPackageLibrary()) {
    throw std::runtime_error(
      "Cannot register module: the 'package' library is not loaded. "
      "Include 'package' in the libraries option.");
  }

  // `require` reads its argument as a C string, so such a module could never be
  // asked for by name, and used to replace the one its name was cut down to.
  if (name.find('\0') != std::string::npos) {
    throw std::runtime_error("a module name cannot contain a NUL character");
  }
}

void LuaRuntime::RegisterModuleRef(const std::string& name, const int registry_ref) const {
  RequireModuleName(name);
  RunProtected([&]() {
    luaL_getsubtable(L_, LUA_REGISTRYINDEX, LUA_LOADED_TABLE);  // see RegisterModuleTable
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);
    SetFieldSized(L_, name);
  });
}

void LuaRuntime::RegisterModuleTable(const std::string& name,
                                      const std::vector<MetatableEntry>& entries) const {
  RequireModuleName(name);

  // Protected so the table build (M3) and the reads/writes on package.loaded
  // can't abort; validation throws propagate out of RunProtected unchanged.
  RunProtected([&]() {
    // The table `require` reads, which `package.loaded` only starts out as: a
    // script can assign that field, and a module stored through it was then
    // reported as registered and never found.
    luaL_getsubtable(L_, LUA_REGISTRYINDEX, LUA_LOADED_TABLE);

    // Create the module table
    lua_newtable(L_);

    for (const auto& entry : entries) {
      if (entry.is_function) {
        // One builder for every host-function closure, so a name the binding
        // reserved as reclaimable gets its sentinel here (CR-11 F4).
        PushHostFunctionClosure(L_, entry.func_name);
      } else {
        RequireStored(L_, entry.value, entry.key);
        PushLuaValue(L_, entry.value);
      }
      SetFieldSized(L_, entry.key);
    }

    // loaded[name] = module_table
    SetFieldSized(L_, name);
  });
}

// --- Output redirection (E1) ---

void LuaRuntime::SetOutputHandler(OutputHandler handler) {
  if (handler) {
    // Install the redirection before committing the handler: the protected _G
    // writes can throw (OOM under maxMemory), and assigning first would leave
    // a handler set that print/io.write were never rewired to reach (CR-8 F7).
    // The overrides read output_handler_ at call time, so the order is safe.
    InstallOutputRedirection();
    output_handler_ = std::make_shared<OutputHandler>(std::move(handler));
  } else {
    // Reset (not just clear) so a dispatch in flight keeps its own owner alive
    // — a handler that clears itself mid-call must not destroy the running
    // std::function (CR-9 F4).
    output_handler_.reset();
  }
}

bool LuaRuntime::DispatchOutput(lua_State* L, const std::string& text) const {
  // Copy the owner before calling: a handler that calls set_print_handler()
  // from inside itself would otherwise destroy the std::function executing
  // right now (CR-9 F4).
  const std::shared_ptr<OutputHandler> handler = output_handler_;
  if (!handler || !*handler) return false;
  // A worker thread owns the state during execute_script_async; the handler
  // bridges to JS, and off-thread N-API is illegal.
  if (async_mode_) return false;
  // Lua is built as C — a C++ exception must not unwind through its frames.
  // Contain everything the handler throws, the way DispatchDebugHook does.
  // The readers walk the thread that printed (see debug_thread_).
  const DebugThreadScope debug_thread(this, L);
  try {
    (*handler)(text);
  } catch (...) {
    // A throwing output handler is swallowed rather than corrupting the VM.
  }
  return true;
}

void LuaRuntime::InstallOutputRedirection() const {
  // Protected so a __newindex on a _G metatable at the print override can't
  // panic (M3). Light C-function pushes don't allocate, so there's no OOM here.
  RunProtected([&]() {
    // Override the global print().
    lua_pushcfunction(L_, LuaPrint);
    lua_setglobal(L_, "print");
    // Override io.write() when the io library is loaded, and the write method of
    // the file it answers with, or `io.write(a):write(b)` would send its second
    // half somewhere else.
    if (lua_getglobal(L_, "io") != LUA_TTABLE) return;
    lua_getfield(L_, -1, "stdout");
    const int stdout_idx = lua_gettop(L_);
    WrapWrite(L_, stdout_idx - 1, stdout_idx, "output");
    if (luaL_getmetafield(L_, stdout_idx, "__index") == LUA_TTABLE) {
      WrapWrite(L_, lua_gettop(L_), stdout_idx, nullptr);
    }
  });
}

// Replaces the `write` of the table at `table` with LuaIoWrite, once. Its
// upvalues are the function replaced, the file at `stdout_idx`, and the field of
// `table` that says which file a write goes to: nil for the method, which is
// told by its first argument. Raises like the reads and writes it is made of.
void LuaRuntime::WrapWrite(lua_State* L, const int table, const int stdout_idx,
                           const char* current_file) {
  lua_getfield(L, table, "write");
  if (lua_tocfunction(L, -1) == LuaIoWrite) {
    lua_pop(L, 1);
    return;
  }
  lua_pushvalue(L, stdout_idx);
  if (current_file != nullptr) {
    lua_getfield(L, table, current_file);
  } else {
    lua_pushnil(L);
  }
  lua_pushcclosure(L, LuaIoWrite, 3);
  lua_setfield(L, table, "write");
}

int LuaRuntime::LuaPrint(lua_State* L) {
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);

  // Assemble the line with a Lua-side buffer so that if luaL_tolstring fires a
  // raising __tostring, the longjmp skips no live C++ object (the std::string is
  // only built afterward, from the finished Lua string) (M4).
  const int n = lua_gettop(L);
  luaL_Buffer b;
  luaL_buffinit(L, &b);
  for (int i = 1; i <= n; ++i) {
    if (i > 1) luaL_addchar(&b, '\t');
    luaL_tolstring(L, i, nullptr);  // respects __tostring; pushes the string
    luaL_addvalue(&b);              // moves it into the buffer
  }
  luaL_addchar(&b, '\n');
  luaL_pushresult(&b);              // finished line on top of the stack

  size_t len = 0;
  const char* s = lua_tolstring(L, -1, &len);
  // The one remaining allocation in this frame: a bad_alloc must not unwind
  // through the Lua C frame — fall back to raw stdout instead (N5).
  std::string out;
  try {
    out.assign(s ? s : "", s ? len : 0);
  } catch (const std::bad_alloc&) {
    if (s) WriteStdout(s, len);
    lua_pop(L, 1);
    return 0;
  }
  lua_pop(L, 1);

  if (!runtime || !runtime->DispatchOutput(L, out)) {
    WriteStdout(out.data(), out.size());
  }
  return 0;
}

bool LuaRuntime::HasOutputHandler() const {
  // Off the main thread the handler is out of reach; see DispatchOutput.
  return output_handler_ && *output_handler_ && !async_mode_;
}

// io.write, and the write method of a file, with the output handler in the place
// of the process's stdout. What is bound for any other file, and everything
// while there is no handler, is left to the function this replaced. See
// WrapWrite for the upvalues.
//
// One difference from the original remains while the handler is on: arguments
// are stringified with __tostring rather than refused unless string or number.
int LuaRuntime::LuaIoWrite(lua_State* L) {
  const auto* runtime = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  const bool is_method = lua_isnil(L, lua_upvalueindex(3));
  const int n = lua_gettop(L);

  // An `io` that has no `write` of its own is one the read handler made, and
  // has no files either.
  const bool has_original = lua_isfunction(L, lua_upvalueindex(1));
  bool to_stdout = !has_original;
  if (has_original && runtime->HasOutputHandler()) {
    if (is_method) {
      lua_pushvalue(L, n > 0 ? 1 : lua_upvalueindex(3));
    } else {
      lua_pushvalue(L, lua_upvalueindex(3));
      lua_call(L, 0, 1);  // io.output(), the file io.write writes to
    }
    to_stdout = lua_rawequal(L, -1, lua_upvalueindex(2)) != 0;
    lua_settop(L, n);
  }
  if (!to_stdout) {
    lua_pushvalue(L, lua_upvalueindex(1));
    lua_insert(L, 1);
    lua_call(L, n, LUA_MULTRET);
    return lua_gettop(L);
  }

  // See LuaPrint: build the output through a Lua buffer so a raising __tostring
  // can't longjmp over a live std::string (M4).
  luaL_Buffer b;
  luaL_buffinit(L, &b);
  for (int i = is_method ? 2 : 1; i <= n; ++i) {
    luaL_tolstring(L, i, nullptr);
    luaL_addvalue(&b);
  }
  luaL_pushresult(&b);

  size_t len = 0;
  const char* s = lua_tolstring(L, -1, &len);
  // See LuaPrint: trap the final allocation's bad_alloc (N5).
  std::string out;
  try {
    out.assign(s ? s : "", s ? len : 0);
  } catch (const std::bad_alloc&) {
    if (s) WriteStdout(s, len);
    out.clear();
  }
  lua_pop(L, 1);

  if (!runtime->DispatchOutput(L, out)) WriteStdout(out.data(), out.size());
  if (!has_original) return 0;
  lua_pushvalue(L, lua_upvalueindex(2));  // the file, as the original answers
  return 1;
}

// --- Input redirection (P4a) ---

bool LuaRuntime::SetInputHandler(InputHandler handler) {
  if (handler) {
    // Install before committing the handler, for the reason SetOutputHandler
    // gives (CR-8 F7): the protected _G/io writes can throw under maxMemory,
    // and assigning first would leave a handler io.read was never rewired to.
    //
    // The same ordering is what makes the false return honest. It used to be a
    // void call whose early "nothing to redirect" exit still fell through to the
    // assignment below, so a bare state ended up holding a handler that could
    // never fire and telling no one — LIMITATIONS §8's accept-and-retain. The
    // handler is now committed only if io.read actually reaches it.
    if (!InstallInputRedirection()) return false;
    input_handler_ = std::make_shared<InputHandler>(std::move(handler));
    return true;
  }
  // Remove *before* dropping the handler, the ordering SetFileReader uses: in
  // between, an io.read would otherwise find a synthesized wrapper with no
  // handler behind it. Reset rather than clear, so a dispatch in flight keeps
  // its own owner alive (CR-9 F4).
  RemoveInputRedirection();
  input_handler_.reset();
  return true;
}

void LuaRuntime::DropInputHandler() { input_handler_.reset(); }

bool LuaRuntime::HasInputHandler() const {
  const std::shared_ptr<InputHandler> handler = input_handler_;
  // A worker thread owns the state during execute_script_async and the handler
  // bridges to JS, so off-thread it must report "no handler" and let the
  // original io.read run — the same rule DispatchOutput applies.
  return handler && *handler && !async_mode_;
}

std::optional<std::string> LuaRuntime::DispatchInput(lua_State* L,
                                                      const LuaPtr& format) const {
  // Copy the owner before calling: a handler that calls set_read_handler() from
  // inside itself would otherwise destroy the std::function executing right now
  // (CR-9 F4).
  const std::shared_ptr<InputHandler> handler = input_handler_;
  if (!handler || !*handler || async_mode_) return std::nullopt;
  // The readers walk the thread that called io.read (see debug_thread_). A
  // throw unwinds this scope normally; the caller stages the error after.
  const DebugThreadScope debug_thread(this, L);
  return (*handler)(format);
}

bool LuaRuntime::InstallInputRedirection() {
  bool wired = true;
  int synthesized_ref = LUA_NOREF;
  RunProtected([&]() {
    lua_getglobal(L_, "io");
    if (lua_isnil(L_, -1)) {
      // No io library — a bare state, or 'sandbox', which is where a read
      // handler is most useful and where it used to silently do nothing.
      // Synthesize the table with `read` alone: the standard name, so a script
      // written against it still runs on stock Lua, and nothing else from io
      // (no open/lines/write/stdout), so the seal is exactly as wide as the
      // capability the host just granted. See SetInputHandler's doc comment.
      //
      // Upvalue 1 is nil rather than a real io.read: there is no original to
      // fall through to here, and LuaIoRead already answers that case with
      // "io.read is not available" instead of calling a non-function.
      lua_pop(L_, 1);
      lua_createtable(L_, 0, 1);
      lua_pushnil(L_);
      lua_pushcclosure(L_, LuaIoRead, 1);
      lua_setfield(L_, -2, "read");
      // Remember the table *by identity*, not by what is in it (CR-23 F3). The
      // removal below has to answer "is the thing installed now the thing I
      // created", and no property of the contents answers that: a script can
      // replace `io.read` in our table (so the wrapper is absent from a table
      // that is still ours) or build its own table around our wrapper (so the
      // wrapper is present in a table that is not). Both happen, and the
      // function-identity test got both backwards.
      lua_pushvalue(L_, -1);                             // copy to remember by
      synthesized_ref = luaL_ref(L_, LUA_REGISTRYINDEX);  // pops the copy
      lua_setglobal(L_, "io");
      return;
    }
    if (!lua_istable(L_, -1)) {
      // A global `io` that is not a table belongs to the caller — overwriting it
      // would destroy a value this class never created. Refuse instead, and let
      // SetInputHandler report it rather than retaining a handler that could
      // never fire.
      lua_pop(L_, 1);
      wired = false;
      return;
    }
    lua_getfield(L_, -1, "read");
    // Already wrapped: re-installing would nest a wrapper inside a wrapper and
    // make "the original" one level deeper each time — the stacking hazard
    // SetAllowBytecode guards against by the same test. This also covers
    // re-installing over a table synthesized by an earlier call, which must not
    // disturb io_synthesized_ref_ below.
    if (lua_iscfunction(L_, -1) && lua_tocfunction(L_, -1) == LuaIoRead) {
      lua_pop(L_, 2);
      return;
    }
    lua_pushcclosure(L_, LuaIoRead, 1);  // upvalue 1 = the original io.read
    lua_setfield(L_, -2, "read");
    lua_pop(L_, 1);  // pop io
  });
  // Adopted only on the path that actually created a table, and only after
  // RunProtected returned — it throws rather than returning, so reaching here
  // means the ref is real. An install that found the wrapper already present
  // says nothing about who created the table it lives in, so it leaves the
  // existing tracking alone.
  if (synthesized_ref != LUA_NOREF) io_synthesized_ref_ = synthesized_ref;
  return wired;
}

void LuaRuntime::RemoveInputRedirection() {
  // LUA_NOREF = we never created a table here, so there is a real io library and
  // the wrapper stays and falls through to the original io.read.
  if (io_synthesized_ref_ == LUA_NOREF) return;
  RunProtected([&]() {
    // Only take back what is still ours, the rule RemoveFileReaderOverrides
    // states: the caller may have replaced `io` in the meantime, and removing a
    // handler is not a licence to undo that.
    //
    // "Ours" is settled by comparing the installed table with the one this
    // class created — `lua_rawequal`, so a `__eq` metamethod cannot answer the
    // question for us. Testing `io.read == LuaIoRead` instead was wrong in both
    // directions (CR-23 F3): `io = { read = io.read, mine = 1 }` builds the
    // caller's own table around our wrapper and used to be destroyed here, and
    // a script that merely reassigned `io.read` made this decline to remove a
    // table that *was* ours while clearing the flag that tracked it — stranding
    // an `io` table in a sealed context that could never be removed again.
    //
    // A script that added fields to the synthesized table still loses them, and
    // that is still correct — the table's whole reason to exist was the handler
    // being removed here.
    lua_getglobal(L_, "io");
    lua_rawgeti(L_, LUA_REGISTRYINDEX, io_synthesized_ref_);
    const bool ours = lua_rawequal(L_, -1, -2);
    lua_pop(L_, 2);
    if (!ours) return;
    lua_pushnil(L_);
    lua_setglobal(L_, "io");
  });
  // Reached only if RunProtected returned rather than threw, so the decision
  // above was actually made. The ref is dropped either way — whether the table
  // was removed or had already been replaced by the caller, this runtime is done
  // tracking it, and a later install finds `io` nil (or the caller's) and does
  // the right thing from there. A throw leaves the ref in place, which is what
  // keeps a failed removal from being remembered as a completed one.
  luaL_unref(L_, LUA_REGISTRYINDEX, io_synthesized_ref_);
  io_synthesized_ref_ = LUA_NOREF;
}

namespace {
// The handler's view of io.read's `index`-th format argument. `wants_number`
// is set for the "n" format, whose reply is parsed rather than passed through.
LuaPtr IoReadFormat(lua_State* L, const int nargs, const int index, bool& wants_number) {
  if (nargs == 0) {
    return std::make_shared<LuaValue>(LuaValue::from(std::string("l")));
  }
  if (lua_type(L, index) == LUA_TNUMBER) {
    // A byte count. Passed through as a number so the handler can act on it
    // rather than parse it back out of a string.
    return std::make_shared<LuaValue>(LuaValue::from(lua_tonumber(L, index)));
  }
  const char* f = lua_tostring(L, index);
  std::string spec = f ? f : "l";
  // Lua 5.3 and earlier wrote formats as "*l"; 5.4+ accepts both. Strip it
  // so a handler only ever sees one spelling.
  if (!spec.empty() && spec[0] == '*') spec.erase(0, 1);
  wants_number = !spec.empty() && spec[0] == 'n';
  return std::make_shared<LuaValue>(LuaValue::from(spec));
}
} // namespace

// Reads one value per requested format through the input handler and pushes
// each, counting them in `pushed`. Returns true if it staged an error message
// instead — for LuaIoRead to raise once this function's C++ locals (the format,
// the reply, the caught exception) have been destroyed by returning.
bool LuaRuntime::ReadThroughInputHandler(lua_State* L, const LuaRuntime* runtime,
                                         const int nargs, int& pushed) {
  // One value per requested format, matching io.read's own contract. No
  // arguments means one line, which is Lua's default.
  const int nformats = nargs > 0 ? nargs : 1;
  for (int i = 1; i <= nformats; ++i) {
    bool wants_number = false;
    const LuaPtr fmt = IoReadFormat(L, nargs, i, wants_number);

    std::optional<std::string> text;
    try {
      text = runtime->DispatchInput(L, fmt);
    } catch (const std::exception& e) {
      // Contained here rather than allowed to unwind through Lua's C frames.
      StageMessage(L, "io.read handler failed: %s", FailureText(e));
      NameStagedError(L);
      return true;
    } catch (...) {
      lua_pushliteral(L, "io.read handler failed");
      return true;
    }

    if (!text) {
      // End of input. Lua stops at the first failing format, and so do we.
      lua_pushnil(L);
      ++pushed;
      return false;
    }
    if (wants_number) {
      // "n" yields a number or nil (fail), exactly as the real io.read does,
      // and a failed format is the last one read.
      if (lua_stringtonumber(L, text->c_str()) == 0) {
        lua_pushnil(L);
        ++pushed;
        return false;
      }
    } else if (StageProtected(L, [&](lua_State* inner) {
                 lua_pushlstring(inner, text->data(), text->size());
               }) != LUA_OK) {
      return true;  // the reply does not fit in what maxMemory has left
    }
    ++pushed;
  }
  return false;
}

int LuaRuntime::LuaIoRead(lua_State* L) {
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);

  const int nargs = lua_gettop(L);

  if (!runtime || !runtime->HasInputHandler()) {
    // No handler (or a worker thread owns the state): defer to the original
    // io.read, so removing a handler restores real stdin with no unwrap step.
    lua_pushvalue(L, lua_upvalueindex(1));
    if (!lua_isfunction(L, -1)) {
      lua_pop(L, 1);
      return luaL_error(L, "io.read is not available");
    }
    lua_insert(L, 1);
    lua_call(L, nargs, LUA_MULTRET);
    return lua_gettop(L);
  }

  // One result per format, and only the string replies are pushed by a call that
  // makes room for itself. The script chooses how many formats there are, so
  // without this the numbers and nils ran off the end of the stack. Here and not
  // in the helper: this raises, and the helper has C++ locals.
  luaL_checkstack(L, (nargs > 0 ? nargs : 1) + LUA_MINSTACK, "too many formats");

  int pushed = 0;
  if (ReadThroughInputHandler(L, runtime, nargs, pushed)) return lua_error(L);
  return pushed;
}

// --- Virtual file access (P4b) ---

void LuaRuntime::SetFileReader(FileReader reader) {
  if (reader) {
    InstallFileReader();  // see SetOutputHandler for the ordering (CR-8 F7)
    file_reader_ = std::make_shared<FileReader>(std::move(reader));
  } else {
    // Remove the overrides *before* dropping the reader: between the two, a
    // dofile would otherwise find our closure with no reader behind it. The
    // reset itself is a reset rather than a clear so a dispatch in flight keeps
    // its owner alive (CR-9 F4).
    RemoveFileReaderOverrides();
    file_reader_.reset();
  }
}

void LuaRuntime::DropFileReader() { file_reader_.reset(); }

std::optional<std::string> LuaRuntime::DispatchFileRead(lua_State* L,
                                                         const std::string& path) const {
  const std::shared_ptr<FileReader> reader = file_reader_;  // see DispatchInput
  if (!reader || !*reader || async_mode_) return std::nullopt;
  const DebugThreadScope debug_thread(this, L);  // see DispatchInput
  return (*reader)(path);
}

void LuaRuntime::InstallFileReader() const {
  // Protected: the closure pushes allocate, and a metatabled _G runs __newindex
  // on each assignment (M3).
  RunProtected([&]() {
    lua_pushcfunction(L_, LuaLoadFile);
    lua_setglobal(L_, "loadfile");
    lua_pushcfunction(L_, LuaDoFile);
    lua_setglobal(L_, "dofile");
  });
}

void LuaRuntime::RemoveFileReaderOverrides() const {
  RunProtected([&]() {
    // Only clear what is still ours: a caller may have replaced either global
    // in the meantime, and removing a reader is not a licence to undo that.
    //
    // Cleared to nil rather than restored: under 'sandbox' these were already
    // nil before the reader arrived, and outside it the originals were never
    // captured. nil is the state that is correct in both cases and honest in
    // neither direction — see SetFileReader's doc comment.
    lua_getglobal(L_, "loadfile");
    if (lua_iscfunction(L_, -1) && lua_tocfunction(L_, -1) == LuaLoadFile) {
      lua_pushnil(L_);
      lua_setglobal(L_, "loadfile");
    }
    lua_pop(L_, 1);
    lua_getglobal(L_, "dofile");
    if (lua_iscfunction(L_, -1) && lua_tocfunction(L_, -1) == LuaDoFile) {
      lua_pushnil(L_);
      lua_setglobal(L_, "dofile");
    }
    lua_pop(L_, 1);
  });
}

// Shared body for both overrides: resolve `path` through the reader and leave
// the compiled chunk on the stack. Returns LUA_OK, or a status with the message
// on the stack. Every C++ local is destroyed before it returns, so the caller
// may longjmp freely.
int LuaRuntime::LoadFromReader(lua_State* L, const LuaRuntime* runtime,
                               const char* path, const char* mode) {
  if (!runtime) {
    lua_pushliteral(L, "no file reader is installed");
    return LUA_ERRRUN;
  }
  if (!path) {
    // The real loadfile/dofile read stdin when given no name. A virtual reader
    // has no stdin to offer, and silently reading the process's would defeat the
    // point, so require a name rather than invent one.
    lua_pushliteral(L,
      "a filename is required while a file reader is installed "
      "(there is no virtual stdin to read from)");
    return LUA_ERRRUN;
  }
  std::optional<std::string> source;
  std::string chunkname;
  try {
    source = runtime->DispatchFileRead(L, path);
    chunkname = "@" + std::string(path);
  } catch (const std::exception& e) {
    StageMessage(L, "file reader failed for '%s': %s", path, FailureText(e));
    NameStagedError(L);
    return LUA_ERRRUN;
  } catch (...) {
    StageMessage(L, "file reader failed for '%s'", path);
    return LUA_ERRRUN;
  }
  if (!source) {
    StageMessage(L, "cannot open %s", path);
    return LUA_ERRFILE;
  }
  // `mode` never admits bytecode (TextOnlyMode): the reader serves source text,
  // and one handing back bytecode would route around the allowBytecode guard
  // (E3) entirely.
  const size_t start = SourceStart(*source);
  return luaL_loadbufferx(L, source->data() + start, source->size() - start,
                          chunkname.c_str(), mode);
}

int LuaRuntime::LuaLoadFile(lua_State* L) {
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  const char* path = luaL_optstring(L, 1, nullptr);
  const char* mode = TextOnlyMode(L, 2);
  const int env_index = lua_isnone(L, 3) ? 0 : 3;
  // loadfile reports failure as nil + message rather than raising.
  return FinishTextLoad(L, LoadFromReader(L, runtime, path, mode), env_index);
}

int LuaRuntime::LuaDoFile(lua_State* L) {
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  const char* path = luaL_optstring(L, 1, nullptr);
  lua_settop(L, 1);
  if (LoadFromReader(L, runtime, path, "t") != LUA_OK) {
    return lua_error(L);  // dofile raises, as the real one does
  }
  // With a continuation, as the real one: the chunk may yield, and may await.
  lua_callk(L, 0, LUA_MULTRET, 0, DofileResults);
  return DofileResults(L, LUA_OK, 0);
}

// --- Bytecode / untrusted-chunk guard (E3) ---

void LuaRuntime::SetAllowBytecode(bool allow) {
  if (allow == allow_bytecode_) return;  // no transition: don't stack/unwrap wrappers
  allow_bytecode_ = allow;
  // Protected so the closure allocation (M3) and a __newindex on a _G metatable
  // at the reassignments throw rather than abort.
  RunProtected([&]() {
    // Each door is swapped only while it holds what it is being swapped *from*.
    // Going in, that leaves alone a global the host or a script replaced, a
    // file reader's text-only loaders (which are removed again by identity),
    // and a door SetFilesystemAccess closed. Coming back, a script's own
    // replacement keeps its place.
    const auto swap = [this, allow](const char* name, lua_CFunction stock, lua_CFunction safe) {
      if (stock == nullptr) return;  // the library was never loaded
      lua_getglobal(L_, name);
      const bool present = lua_tocfunction(L_, -1) == (allow ? safe : stock);
      lua_pop(L_, 1);
      if (!present) return;
      lua_pushcfunction(L_, allow ? stock : safe);
      lua_setglobal(L_, name);
    };
    swap("load", stock_loaders_.load, SafeLoad);
    swap("loadfile", stock_loaders_.loadfile, SafeLoadFile);
    swap("dofile", stock_loaders_.dofile, SafeDoFile);
    SwapLuaSearcher(allow);
  });
}

// The `require` half: package.searchers[2], the only searcher that compiles Lua.
// The stock one passes mode "bt" with no argument to force, so it is replaced
// outright.
void LuaRuntime::SwapLuaSearcher(const bool allow) const {
  if (stock_loaders_.lua_searcher == nullptr || !HasPackageLibrary()) return;
  PushProtectedGlobal("package");
  lua_getfield(L_, -1, "searchers");
  if (lua_istable(L_, -1)) {
    lua_geti(L_, -1, 2);
    const lua_CFunction current = lua_tocfunction(L_, -1);
    lua_pop(L_, 1);
    if (current == (allow ? SafeLuaSearcher : stock_loaders_.lua_searcher)) {
      lua_pushvalue(L_, -2);  // upvalue 1 = the package table, for either one
      if (allow) {
        lua_pushcclosure(L_, stock_loaders_.lua_searcher, 1);
      } else {
        lua_getfield(L_, -1, "searchpath");  // upvalue 2
        lua_pushcclosure(L_, SafeLuaSearcher, 2);
      }
      lua_seti(L_, -2, 2);
    }
  }
  lua_pop(L_, 2);  // searchers (or the non-table), package
}

// Every denied file door lands here. Upvalue 1 is the door's name, so the
// message says which one rather than "permission denied" — the script author
// reading it is usually not the person who set the option.
int LuaRuntime::DeniedFileDoor(lua_State* L) {
  const char* name = lua_tostring(L, lua_upvalueindex(1));
  return luaL_error(L, "%s is unavailable: this Lua context was created with "
                       "filesystem access denied", name ? name : "this function");
}

// The same denial in the other idiom: `nil, message`.
//
// **Which door gets which shape is Lua's choice, not this option's**, and
// getting it wrong is not cosmetic. `loadfile`, `io.open`, `io.tmpfile`,
// `os.remove`, `os.rename`, `package.searchpath` and `package.loadlib` all report ordinary
// failure as `nil, msg`, so a script that handles a missing file already
// handles this — `local f = loadfile(p); if not f then ...` keeps working, and
// the message says why. Raising there would turn a denied read into a crash in
// code that was written to cope. `dofile`, `io.lines`, `io.input`, `io.output`
// and `os.tmpname` raise on failure, so they raise here.
//
// The first draft raised from all of them, and `capability-matrix` reported it
// as a HARNESS FAULT on `lua:loadfile` — the door returned neither LOADED nor
// REFUSED because it had thrown. The dirt was in the subject, not the
// instrument (`tools/README.md`).
int LuaRuntime::DeniedFileDoorNil(lua_State* L) {
  const char* name = lua_tostring(L, lua_upvalueindex(1));
  lua_pushnil(L);
  lua_pushfstring(L, "%s is unavailable: this Lua context was created with "
                     "filesystem access denied", name ? name : "this function");
  return 2;
}

// The `require` half. A searcher returns a *string* to mean "not me, and here
// is why", which require collects into its final error — so denial arrives as
// part of the ordinary "module not found" report instead of aborting a lookup
// that a preloaded module or a JS searcher might still satisfy. That is the
// difference between closing a door and breaking `require`.
int LuaRuntime::DeniedSearcher(lua_State* L) {
  const char* what = lua_tostring(L, lua_upvalueindex(1));
  lua_pushfstring(L, "no %s searcher (filesystem access denied)",
                  what ? what : "file");
  return 1;
}

// The four text-only stand-ins the bytecode guard installs.
//
// `load` alone was the whole guard until August 6, 2026, and the enumeration
// behind it was one class short: `loadfile`, `dofile` and `require` are stock C
// functions that load with mode "bt", so under `libraries: 'all',
// allowBytecode: false` a script reached the undumper with `string.dump` ->
// `io.write` -> `dofile` — the exact sequence the option's own documentation
// says it prevents.
//
// They load for themselves rather than calling the function they replace. A
// stock loader that is reachable at all is reachable by a script holding
// `debug`: `getupvalue` read it out of a wrapper's upvalue, and `getinfo` would
// name it from the call stack while a reader function or a hook ran.
int LuaRuntime::SafeLoad(lua_State* L) {
  const int env_index = lua_isnone(L, 4) ? 0 : 4;
  const char* mode = TextOnlyMode(L, 3);
  size_t size = 0;
  const char* chunk = lua_tolstring(L, 1, &size);
  if (chunk != nullptr) {
    const char* name = luaL_optstring(L, 2, chunk);
    return FinishTextLoad(L, luaL_loadbufferx(L, chunk, size, name, mode), env_index);
  }
  const char* name = luaL_optstring(L, 2, "=(load)");
  luaL_checktype(L, 1, LUA_TFUNCTION);
  bool first = true;
  return FinishTextLoad(L, lua_load(L, ReadLoadPiece, &first, name, mode), env_index);
}

int LuaRuntime::SafeLoadFile(lua_State* L) {
  const int env_index = lua_isnone(L, 3) ? 0 : 3;
  const char* path = luaL_optstring(L, 1, nullptr);
  return FinishTextLoad(L, luaL_loadfilex(L, path, TextOnlyMode(L, 2)), env_index);
}

// dofile raises on a load error, calls the chunk with no arguments, and returns
// everything it returns.
int LuaRuntime::SafeDoFile(lua_State* L) {
  const char* path = luaL_optstring(L, 1, nullptr);
  lua_settop(L, 1);
  if (luaL_loadfilex(L, path, "t") != LUA_OK) return lua_error(L);
  lua_callk(L, 0, LUA_MULTRET, 0, DofileResults);
  return DofileResults(L, LUA_OK, 0);
}

// The three ways SetFilesystemAccess closes a door. Each is called from inside
// its protected frame and holds no C++ object with a destructor.
//
// `raises` selects the idiom — see DeniedFileDoorNil for why it is per-door.
void LuaRuntime::DenyFileGlobal(const char* name, const bool raises) const {
  lua_getglobal(L_, name);
  const bool present = !lua_isnil(L_, -1);
  lua_pop(L_, 1);
  if (!present) return;  // never loaded: nothing to deny, and no new global
  lua_pushstring(L_, name);
  lua_pushcclosure(L_, raises ? DeniedFileDoor : DeniedFileDoorNil, 1);
  lua_setglobal(L_, name);
}

void LuaRuntime::DenyFileField(const int table_idx, const char* table,
                               const char* field, const bool raises) const {
  lua_getfield(L_, table_idx, field);
  const bool present = !lua_isnil(L_, -1);
  lua_pop(L_, 1);
  if (!present) return;
  lua_pushfstring(L_, "%s.%s", table, field);
  lua_pushcclosure(L_, raises ? DeniedFileDoor : DeniedFileDoorNil, 1);
  lua_setfield(L_, table_idx, field);
}

// Searchers 2 (package.path), 3 (package.cpath) and 4 (the all-in-one root
// loader, also cpath) of the package table at `pkg`. 1 is the preload searcher
// and stays: a preloaded module is host-supplied, which is the point of the
// option.
void LuaRuntime::DenyFileSearchers(const int pkg) const {
  lua_getfield(L_, pkg, "searchers");
  if (lua_istable(L_, -1)) {
    const int searchers = lua_gettop(L_);
    static constexpr std::array<const char*, 5> names = {
        nullptr, nullptr, "Lua file", "C library", "all-in-one"};
    for (int i = 2; i <= 4; ++i) {
      lua_geti(L_, searchers, i);
      const bool present = lua_isfunction(L_, -1);
      lua_pop(L_, 1);
      if (!present) continue;
      lua_pushstring(L_, names[i]);
      lua_pushcclosure(L_, DeniedSearcher, 1);
      lua_seti(L_, searchers, i);
    }
  }
  lua_pop(L_, 1);  // searchers
}

void LuaRuntime::SetFilesystemAccess(const bool allow) {
  if (allow == filesystem_allowed_) return;
  filesystem_allowed_ = allow;
  if (allow) {
    // Deliberately one-way. Re-opening would mean restoring nine originals
    // across three libraries, several of which the caller may have replaced in
    // the meantime — and a security boundary that can be re-opened from the
    // same API that closed it is not much of one. Nothing in the binding calls
    // this with `true` after construction; `reset()` re-applies the *closed*
    // state onto a fresh state instead, which is why the flag is re-armed here.
    filesystem_allowed_ = true;
    return;
  }

  // Protected: every push allocates, and _G / package may carry a __newindex
  // (the reasoning SetAllowBytecode states).
  RunProtected([&]() {
    DenyFileGlobal("dofile", /*raises=*/true);
    DenyFileGlobal("loadfile", /*raises=*/false);

    if (HasPackageLibrary()) {
      PushProtectedGlobal("package");
      const int pkg = lua_gettop(L_);
      DenyFileField(pkg, "package", "loadlib", /*raises=*/false);
      DenyFileField(pkg, "package", "searchpath", /*raises=*/false);
      DenyFileSearchers(pkg);
      lua_pop(L_, 1);  // package
    }

    // io and os are only present when loaded. `io.read`/`io.write` are left
    // alone: they act on the default streams, are the host's own channels
    // (set_read_handler / set_print_handler), and are not filesystem access.
    lua_getglobal(L_, "io");
    if (lua_istable(L_, -1)) {
      const int io = lua_gettop(L_);
      // `tmpfile` names no path but makes a file on disk all the same.
      for (const char* f : {"open", "tmpfile"}) DenyFileField(io, "io", f, /*raises=*/false);
      for (const char* f : {"lines", "input", "output"}) DenyFileField(io, "io", f, /*raises=*/true);
    }
    lua_pop(L_, 1);

    lua_getglobal(L_, "os");
    if (lua_istable(L_, -1)) {
      const int os = lua_gettop(L_);
      for (const char* f : {"remove", "rename"}) DenyFileField(os, "os", f, /*raises=*/false);
      DenyFileField(os, "os", "tmpname", /*raises=*/true);
    }
    lua_pop(L_, 1);
  });
}

// upvalues: 1 = the package table (so package.path is read live — a script may
// assign to it after this closure was built), 2 = package.searchpath.
int LuaRuntime::SafeLuaSearcher(lua_State* L) {
  const char* name = luaL_checkstring(L, 1);
  lua_pushvalue(L, lua_upvalueindex(2));       // searchpath
  lua_pushvalue(L, 1);                         // module name
  lua_getfield(L, lua_upvalueindex(1), "path");
  lua_call(L, 2, 2);                           // -> filename | nil, message
  if (!lua_isstring(L, -2)) {
    // Not found: return the message so require moves to the next searcher.
    lua_remove(L, -2);
    return 1;
  }
  lua_pop(L, 1);                               // drop the (nil) message slot
  const char* filename = lua_tostring(L, -1);
  if (luaL_loadfilex(L, filename, "t") != LUA_OK) {
    return luaL_error(L, "error loading module '%s' from file '%s':\n\t%s",
                      name, filename, lua_tostring(L, -1));
  }
  lua_rotate(L, -2, 1);  // searchers return (loader, filename)
  return 2;
}

// --- Dynamic require via a JS searcher (E2) ---

void LuaRuntime::AddJsSearcher(const std::string& host_func_name) const {
  if (!HasPackageLibrary()) {
    throw std::runtime_error(
      "Cannot add searcher: the 'package' library is not loaded.");
  }
  // Protected so the closure allocation (M3), the __len on package.searchers,
  // and the append (__newindex) throw rather than abort.
  RunProtected([&]() {
    PushProtectedGlobal("package");
    lua_getfield(L_, -1, "searchers");
    if (!lua_istable(L_, -1)) {
      throw std::runtime_error("package.searchers is not available");
    }
    const lua_Integer len = luaL_len(L_, -1);
    lua_pushstring(L_, host_func_name.c_str());
    lua_pushcclosure(L_, JsSearcher, 1);  // upvalue 1 = host function name
    lua_seti(L_, -2, len + 1);            // append to package.searchers
  });
}

int LuaRuntime::JsSearcher(lua_State* L) {
  const char* modname = lua_tostring(L, 1);
  if (!modname) { lua_pushstring(L, "\n\tinvalid module name"); return 1; }

  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  const char* func_name = lua_tostring(L, lua_upvalueindex(1));
  if (!runtime || !func_name) {
    lua_pushstring(L, "searcher unavailable");
    return 1;
  }
  if (runtime->async_mode_) {
    return luaL_error(L, "JS searchers are not available in async mode");
  }

  const auto it = runtime->host_functions_.find(func_name);
  if (it == runtime->host_functions_.end()) {
    lua_pushfstring(L, "no searcher '%s'", func_name);
    return 1;
  }

  // Stage any raised error on the Lua stack while the LuaPtr / std::string locals
  // are alive, then longjmp (lua_error) only after they are destroyed. On the
  // non-raising paths, `nresults` values are already on the stack.
  bool raise = false;
  int nresults = 1;
  {
    // See LuaCallHostFunction: take the owner first and stop naming `it`, so a
    // searcher that re-registers itself can't destroy the callable in flight
    // (CR-11 F2) and no rehash can invalidate a held iterator (CR-12 F1).
    // Nothing allocates between the find and here today; "nothing allocates in
    // between" is exactly the property that changes silently.
    const std::shared_ptr<Function> fn = it->second;
    LuaPtr result;
    bool ok = true;
    try {
      const std::vector<LuaPtr> args{
        std::make_shared<LuaValue>(LuaValue::from(std::string(modname)))};
      // The readers walk the thread that called require (see debug_thread_).
      const DebugThreadScope debug_thread(runtime, L);
      result = (*fn)(args);
    } catch (const std::exception& e) {
      StageLocatedMessage(L, "searcher for '%s' failed: %s", modname, FailureText(e));
      // Takes the structured error a JS searcher that threw left staged
      // (StageJsError), which no later, unrelated host call may raise (M12).
      NameStagedError(L);
      raise = true;
      ok = false;
    }

    // Searchers must be synchronous — a Promise result is not supported.
    if (ok && runtime->await_pending_) {
      runtime->await_pending_ = false;
      StageLocatedMessage(L, "JS searcher for '%s' must be synchronous", modname);
      raise = true;
      ok = false;
    }

    if (ok) {
      if (!result || std::holds_alternative<std::monostate>(result->value)) {
        // nil/absent -> not found by this searcher (try the next one).
        StageMessage(L, "no JS module '%s'", modname);
      } else if (!std::holds_alternative<std::string>(result->value)) {
        StageLocatedMessage(L,
          "JS searcher for '%s' must return a Lua source string or nil", modname);
        raise = true;
      } else {
        const std::string& source = std::get<std::string>(result->value);
        std::string chunkname = "@";
        chunkname += modname;
        // Force text mode so a searcher can never inject bytecode.
        if (luaL_loadbufferx(L, source.c_str(), source.size(),
                             chunkname.c_str(), "t") != LUA_OK) {
          size_t size = 0;
          const char* loaderr = lua_tolstring(L, -1, &size);
          StageLocatedMessage(L, "error loading JS module '%s': %s", modname,
                              loaderr ? std::string_view(loaderr, size) : std::string_view("?"));
          lua_remove(L, -2);  // drop the raw loader error beneath the staged one
          raise = true;
        } else {
          // Return loader + modname (searcher data), per Lua's convention.
          lua_pushvalue(L, 1);
          nresults = 2;
        }
      }
    }
  }  // result, args, source, chunkname destroyed here, before any longjmp

  if (raise) return lua_error(L);
  return nresults;
}

// --- Host function bridge ---

// For a frame that has staged the text of what a host handler threw, and raises
// that: a property's getter or setter, a searcher, the read handler, the file
// reader. A host function raises a table, in which its error can be recognised
// again; these have always raised a string, and scripts match against it. So the
// JavaScript error behind the text on top of the stack is noted beside it, and
// the caller gets that error if the text gets there as it is. Only the latest is
// kept: an error a script held on to while another was raised arrives as a new
// Error with the same message.
//
// Takes the structured value the handler left in any case, so that no later,
// unrelated call can raise it.
void LuaRuntime::NameStagedError(lua_State* L) {
  auto* runtime = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  const LuaPtr pending = runtime->TakePendingErrorValue();
  const auto* fields = pending ? std::get_if<LuaTable>(&pending->value) : nullptr;
  if (fields == nullptr || lua_type(L, -1) != LUA_TSTRING) return;
  const auto field = fields->find(kJsErrorIdField);
  if (field == fields->end() || !field->second) return;
  const auto* id = std::get_if<int64_t>(&field->second->value);
  if (id == nullptr) return;
  try {
    runtime->text_error_ =
        TextError{std::string(lua_tostring(L, -1), static_cast<size_t>(lua_rawlen(L, -1))), *id};
  } catch (const std::bad_alloc&) {
    runtime->text_error_.reset();
  }
}

// Step 1 of a host call: convert the Lua arguments. On failure the message is
// staged on the Lua stack and false is returned.
bool LuaRuntime::CollectHostCallArgs(lua_State* L, const std::string_view func_name,
                                     const HostCallMessages& msgs,
                                     std::vector<LuaPtr>& args) {
  const int argc = lua_gettop(L);
  args.reserve(argc);
  try {
    // One tally for the list, as in CollectValues.
    const ConversionMeter meter(detail::OwningRuntime(L));
    for (int i = 1; i <= argc; ++i) args.push_back(ToLuaValue(L, i));
  } catch (const std::exception& e) {
    StageMessage(L, msgs.bad_args, func_name, FailureText(e));
    return false;
  }
  return true;
}

// Step 2: run the host callable. On a throw the error is staged on the Lua
// stack and false is returned.
bool LuaRuntime::InvokeHostCallable(lua_State* L, LuaRuntime* runtime, const Function& fn,
                                    const std::vector<LuaPtr>& args,
                                    const std::string_view func_name,
                                    const HostCallMessages& msgs, LuaPtr& result) {
  try {
    // A host callable that asks for the stack asks about the thread that
    // called it (see debug_thread_). Scoped to the call alone: the staging
    // below allocates, and an LUA_ERRMEM there must not longjmp over a live
    // scope and leave debug_thread_ naming this thread.
    {
      const DebugThreadScope debug_thread(runtime, L);
      result = fn(args);
    }
    // abort() called from inside the callable: raise it from this frame
    // rather than wait for a hook event the thread may never have.
    if (runtime->abort_requested_) {
      runtime->await_pending_ = false;  // it may have answered with a Promise
      runtime->PushAbortError(L);
      return false;
    }
    // The same for a limit reached in Lua the callable ran, whose error it
    // caught: this thread may be a coroutine whose next event is far off.
    if (runtime->stop_reason_ != nullptr) {
      runtime->await_pending_ = false;
      StageLocatedMessage(L, "%s", runtime->stop_reason_);
      return false;
    }
    return true;
  } catch (const std::exception& e) {
    // If the wrapper staged a structured error (a JS Error object), raise
    // that table so the original error can be reconstructed on the way out.
    if (runtime->HasPendingErrorValue()) {
      const LuaPtr err_val = runtime->TakePendingErrorValue();
      // Protected (F6): an ERRMEM here must not longjmp over err_val/args.
      // On failure the pcall's message is on top and is raised instead.
      try { PushLuaValueProtected(L, err_val); } catch (...) { StageMessage(L, "%s", FailureText(e)); }
    } else {
      StageMessage(L, msgs.threw, func_name, FailureText(e));
    }
  } catch (...) {
    StageMessage(L, msgs.threw_unknown, func_name);
  }
  return false;
}

// Step 3: hand the result to Lua, or suspend for a Promise.
LuaRuntime::HostCallOutcome LuaRuntime::DeliverHostCallResult(
    lua_State* L, LuaRuntime* runtime, const LuaPtr& result, const std::string_view func_name,
    const HostCallMessages& msgs) {
  if (runtime->await_pending_) {
    // The host call returned a JS Promise while in the async driver:
    // suspend the coroutine until it settles (AsyncContinuation delivers
    // the resolved value).
    runtime->await_pending_ = false;
    if (L != runtime->await_driver_thread_) {
      // Awaiting from a coroutine this run is not driving: yielding here
      // would suspend the wrong thread and deliver the settled value to
      // the driver frame instead. Raise rather than silently misbehave
      // (M1). resume_async makes the *caller's* coroutine the driven
      // thread, which is how a user coroutine gets to await at all; one
      // nested inside it still lands here.
      StageMessage(L, msgs.foreign_await, func_name);
      return HostCallOutcome::Raise;
    }
    if (lua_isyieldable(L) == 0) {
      // Under a C function that cannot be suspended: a table.sort comparator,
      // a gsub callback. lua_yieldk would raise this same message, but only
      // after the flag below had been set for a yield that never happened, and
      // a script that caught the error had its next plain yield taken for an
      // await.
      StageMessage(L, "attempt to yield across a C-call boundary");
      return HostCallOutcome::Raise;
    }
    // Record that *this* resume step suspended for a Promise, so the
    // binding does not have to infer it (see AsyncStepResult::awaited).
    runtime->await_yield_issued_ = true;
    return HostCallOutcome::Yield;
  }
  try {
    if (PushLuaValueProtected(L, result) != LUA_OK) {
      // ERRMEM mid-push (F6): the frame unwound with the message on top;
      // the caller raises it after its locals are destroyed.
      return HostCallOutcome::Raise;
    }
  } catch (const std::exception& e) {
    StageMessage(L, msgs.bad_result, func_name, FailureText(e));
    return HostCallOutcome::Raise;
  }
  return HostCallOutcome::Return1;
}

// The body of a host call. It owns every non-trivial C++ local the call needs
// — the callable's owner, the converted arguments, the result — and reports
// what the frame should do next, so that the frame itself holds nothing with a
// destructor when it longjmps. Any error is staged on the Lua stack first.
//
// `fn` is taken **by value, and that is the point**: the copy is made as the
// call's argument, before anything in here can allocate, and the map iterator
// it came from is never named again. Two reasons, one parameter:
//   * the shared_ptr keeps the callable alive for the whole call, so a JS
//     callback that re-registers its own name (`set_global('foo', fn)` from
//     inside `foo`) can't destroy the std::function executing right now
//     (CR-11 F2);
//   * ToLuaValue allocates (luaL_ref per function/thread/userdata argument, a
//     string per numeric key), an allocation can drive a GC step, a __gc
//     finalizer is Lua that can re-enter the host, and a nested registration
//     *inserts* into host_functions_ — which rehashes it and invalidates the
//     iterator (CR-12 F1).
//
// Every message staged while these locals are alive goes through StageMessage,
// so an exhausted maxMemory cannot longjmp past their destructors (this was
// CR-13 F3's recorded window).
LuaRuntime::HostCallOutcome LuaRuntime::RunHostCall(
    lua_State* L, LuaRuntime* runtime,
    // NOLINTNEXTLINE(performance-unnecessary-value-param): see above.
    const std::shared_ptr<Function> fn,
    const std::string_view func_name, const HostCallMessages& msgs) {
  std::vector<LuaPtr> args;
  if (!CollectHostCallArgs(L, func_name, msgs, args)) return HostCallOutcome::Raise;

  LuaPtr result;
  if (!InvokeHostCallable(L, runtime, *fn, args, func_name, msgs, result)) {
    return HostCallOutcome::Raise;
  }
  return DeliverHostCallResult(L, runtime, result, func_name, msgs);
}

// Acts on a host call's outcome. Called with nothing but trivially
// destructible locals in scope anywhere up the C++ stack of this frame:
// lua_error and lua_yieldk longjmp.
int LuaRuntime::FinishHostCall(lua_State* L, const HostCallOutcome outcome) {
  switch (outcome) {
    case HostCallOutcome::Raise:
      return lua_error(L);
    case HostCallOutcome::Yield:
      // The context is how much of the stack is the call's own, so that the
      // continuation can tell the values it was resumed with from the arguments.
      return lua_yieldk(L, 0, static_cast<lua_KContext>(lua_gettop(L)), AsyncContinuation);
    case HostCallOutcome::Return1:
      return 1;
  }
  return 0;  // unreachable
}

int LuaRuntime::LuaCallHostFunction(lua_State* L) {
  // Sized: a module function's name ends in its key, which may contain a NUL.
  size_t name_size = 0;
  const char* name_text = lua_tolstring(L, lua_upvalueindex(1), &name_size);
  // For messages, up to the NUL that a global's name is numbered behind.
  const std::string_view func_name = name_text != nullptr ? name_text : "";

  // Get runtime
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  if (!runtime) {
    lua_pushstring(L, "LuaRuntime not found in registry");
    return lua_error(L);
  }

  const auto it = runtime->host_functions_.find(
      name_text != nullptr ? std::string(name_text, name_size) : std::string());
  if (it == runtime->host_functions_.end()) {
    return RaiseText(L, /*located=*/false, "Host function '%s' not found", func_name);
  }

  if (runtime->async_mode_) {
    return RaiseText(L, /*located=*/true,
      "JS callbacks are not available in async mode (called '%s')", func_name);
  }

  static constexpr HostCallMessages kMessages = {
    "Error converting arguments for '%s': %s",
    "Host function '%s' threw an exception: %s",
    "Host function '%s' threw an unknown exception",
    "cannot await a JS Promise from a coroutine this run is not "
    "driving (called '%s'); await at the top level of execute_async / "
    "call_async, or drive the coroutine with resume_async",
    "Error converting return value from '%s': %s",
  };
  // **Two statements, deliberately.** `it->second` is copied into
  // RunHostCall's by-value parameter here — the only place `it` is named after
  // the lookup — and that copy is destroyed at the end of *this* statement.
  // Folding the call into `return FinishHostCall(L, RunHostCall(...))` would
  // keep it alive across the longjmp inside FinishHostCall on ABIs where the
  // caller destroys arguments.
  const HostCallOutcome outcome = RunHostCall(
      L, runtime, it->second, func_name, kMessages);
  return FinishHostCall(L, outcome);
}

namespace {
// lua_dump's arguments, carried through the pcall. Plain data: the vector lives
// in DumpFunction, so an ERRMEM longjmp skips no destructor.
struct ProtectedDump {
  std::vector<uint8_t>* bytecode;
  int strip_debug;
  int status;
};

// Trampoline for DumpFunction: [function, dump] -> [].
int ProtectedDumpRunner(lua_State* L) {
  auto* dump = static_cast<ProtectedDump*>(lua_touserdata(L, 2));
  lua_settop(L, 1);  // lua_dump reads the function off the top
  dump->status = lua_dump(L, [](lua_State*, const void* p, size_t sz, void* ud) -> int {
    auto* bc = static_cast<std::vector<uint8_t>*>(ud);
    const auto* bytes = static_cast<const uint8_t*>(p);
    // A std::bad_alloc here must not unwind across lua_dump's C frame; trap it
    // and report failure through the writer's status instead (M4).
    try {
      bc->insert(bc->end(), bytes, bytes + sz);
    } catch (...) {
      return 1;
    }
    return 0;
  }, dump->bytecode, dump->strip_debug);
  return 0;
}

// Serializes the function on top of the stack, which stays there.
//
// Protected: lua_dump keeps a table of the strings it has written, and at depth
// 0 there is no other pcall below it, so running out of `maxMemory` while that
// table grew aborted the process.
CompileResult DumpFunction(lua_State* L, const bool strip_debug) {
  std::vector<uint8_t> bytecode;
  ProtectedDump dump{&bytecode, strip_debug ? 1 : 0, 0};
  if (!lua_checkstack(L, 3)) {
    return std::string("Lua stack overflow while serializing bytecode");
  }
  const int function = lua_gettop(L);
  lua_pushcfunction(L, ProtectedDumpRunner);  // light C function: never raises
  lua_pushvalue(L, function);
  lua_pushlightuserdata(L, &dump);            // a value, not an allocation
  if (lua_pcall(L, 2, 0, 0) != LUA_OK) {
    std::string error = TextAt(L, -1);
    if (error.empty()) error = "failed to serialize bytecode";
    lua_pop(L, 1);
    return error;
  }
  if (dump.status != 0) {
    return std::string("failed to serialize bytecode (out of memory?)");
  }
  return bytecode;
}
}  // namespace

CompileResult LuaRuntime::CompileScript(const std::string& script,
                                         bool strip_debug,
                                         const std::string& chunk_name) const {
  const StackGuard guard(L_);
  // Parsing allocates continuously (every interned string, every prototype), so
  // it can drive a GC step whose __gc finalizers re-enter the host — the same
  // reasoning ToLuaValueProtected states for its luaL_ref. Compiling therefore
  // has to be bracketed even though no user Lua "runs" here (CR-10 F1).
  const ExecutionScope exec(this);

  // Always load size-aware (luaL_loadstring stops at the first embedded NUL).
  // With no explicit chunk name, mirror luaL_loadstring by using the source
  // (up to its first NUL) as the display name.
  const int status = luaL_loadbuffer(
      L_, script.data(), script.size(),
      chunk_name.empty() ? script.c_str() : chunk_name.c_str());

  if (status != LUA_OK) {
    return TextAt(L_, -1);
  }

  return DumpFunction(L_, strip_debug);
}

// Trampoline for LoadFileProtected: [load] -> [chunk | message].
int LuaRuntime::ProtectedLoadFileRunner(lua_State* L) {
  auto* load = static_cast<ProtectedLoadFile*>(lua_touserdata(L, 1));
  load->status = luaL_loadfilex(L, load->path, load->mode);
  return 1;
}

namespace {
// Why `filepath` cannot name a file, or null if it can. A NUL ends the name the
// system is given, so "notes.lua\0.txt" opened notes.lua, past any check the
// caller had made of how the path ends.
const char* UnusableFilePath(const std::string& filepath) {
  if (filepath.empty()) return "File path cannot be empty";
  if (filepath.find('\0') != std::string::npos) {
    return "File path cannot contain a NUL character";
  }
  return nullptr;
}
}  // namespace

// luaL_loadfilex under a pcall, leaving the chunk (or the error message) on top
// and returning the load's status.
//
// Unlike luaL_loadbuffer it is not protected all the way through: only the
// parse is. It first pushes the chunk name — "@" plus the whole path — and
// builds its "cannot open" message, both in the caller's frame, so a path
// longer than what `maxMemory` had left aborted the process. No FILE* can leak
// from here: both pushes happen while no file is open.
int LuaRuntime::LoadFileProtected(const std::string& filepath) const {
  ProtectedLoadFile load{filepath.c_str(), allow_bytecode_ ? nullptr : "t", LUA_OK};
  lua_pushcfunction(L_, ProtectedLoadFileRunner);  // light C function: never raises
  lua_pushlightuserdata(L_, &load);                // a value, not an allocation
  const int status = lua_pcall(L_, 1, 1, 0);
  return status != LUA_OK ? status : load.status;
}

// LoadFileProtected under a chunk name of the caller's choosing, which
// luaL_loadfilex has no way to take: it always names the chunk after the path.
int LuaRuntime::LoadNamedFile(const std::string& filepath,
                              const std::string& chunk_name) const {
  std::string source;
  bool complete = false;
  if (std::FILE* file = std::fopen(filepath.c_str(), "rb"); file != nullptr) {
    std::array<char, 4096> piece{};
    while (const size_t got = std::fread(piece.data(), 1, piece.size(), file)) {
      source.append(piece.data(), got);
    }
    complete = std::ferror(file) == 0;  // false for a directory, for one
    (void)std::fclose(file);
  }
  // Lua's own loader words the refusal, so a file that cannot be read reports
  // the same with and without a name.
  if (!complete) return LoadFileProtected(filepath);
  const size_t start = SourceStart(source);
  return luaL_loadbufferx(L_, source.data() + start, source.size() - start,
                          chunk_name.c_str(), allow_bytecode_ ? nullptr : "t");
}

CompileResult LuaRuntime::CompileFile(const std::string& filepath,
                                       const bool strip_debug,
                                       const std::string& chunk_name) const {
  if (const char* problem = UnusableFilePath(filepath)) return std::string(problem);

  const StackGuard guard(L_);
  // See CompileScript: parsing allocates, so a GC step here can run a __gc
  // finalizer that re-enters the host (CR-10 F1).
  const ExecutionScope exec(this);

  // Text-only while the E3 guard is on: recompiling a file that is *already*
  // bytecode undumps it first, which is the memory-unsafe step the guard exists
  // to prevent. A host-side door is still a door — `load_bytecode` refuses here
  // and this refused nothing.
  const int status = chunk_name.empty() ? LoadFileProtected(filepath)
                                        : LoadNamedFile(filepath, chunk_name);
  if (status != LUA_OK) {
    return TextAt(L_, -1);
  }

  return DumpFunction(L_, strip_debug);
}

// Message handler for lua_pcall: appends a Lua traceback to string errors, and to
// the `message` of a table that has one, and leaves structured JS-error tables
// (identified by __jsErrorId) untouched. A `__tostring` answers for itself.
int LuaRuntime::MessageHandler(lua_State* L) {
  if (lua_type(L, 1) == LUA_TTABLE) {
    // Raw probe (no __index): a metatabled error object with a raising __index
    // must not turn this message handler into a nested error (LUA_ERRERR) (L1).
    lua_pushstring(L, kJsErrorIdField);
    lua_rawget(L, 1);
    const bool is_js_error = !lua_isnil(L, -1);
    lua_pop(L, 1);
    if (is_js_error) return 1;  // preserve the structured error object as-is
  }
  // Nor the text that stands for one (NameStagedError): the caller gets the
  // JavaScript error, which has a stack of its own.
  if ((*static_cast<LuaRuntime**>(lua_getextraspace(L)))->NamesTextError(L, 1)) {
    lua_settop(L, 1);
    return 1;
  }
  if (lua_tostring(L, 1) != nullptr) {
    lua_pushvalue(L, 1);
  } else if (PushRendering(L, 1)) {
    return 1;
  } else if (!PushOwnMessage(L, 1)) {
    lua_pushfstring(L, "(error object is a %s value)", luaL_typename(L, 1));
  }
  // Joined here, because luaL_traceback takes the message as a C string and ends
  // it at the first NUL.
  lua_pushliteral(L, "\n");
  luaL_traceback(L, L, nullptr, 1);
  lua_concat(L, 3);
  return 1;
}

// Trampoline for RaiseSwallowedStop. Raises.
int LuaRuntime::StopRunner(lua_State* L) {
  (*static_cast<LuaRuntime**>(lua_getextraspace(L)))->RaiseIfStopping(L);
  return 0;
}

// The outcome of a protected call that is about to go back to the host: `status`,
// or the error the run was stopped with when the script caught it and returned.
//
// An abort, and a limit reached a second time, are raised again at every hook
// event. `return pcall(f)` is a tail call, so nothing runs after it and there is
// no event: abort() ended with the script's own results. On `L`, whose stack is
// cut to `below` to make room for the error, as lua_pcall leaves one.
//
// Not from inside a host callback, which is where a debug thread is recorded:
// the run it belongs to is still going, and raises when the callback returns.
int LuaRuntime::RaiseSwallowedStop(lua_State* L, const int status, const int below,
                                   const int handler) const {
  if (status != LUA_OK || debug_thread_ != nullptr) return status;
  if (!abort_requested_ && stop_reason_ == nullptr) return status;
  lua_settop(L, below);
  lua_pushcfunction(L, StopRunner);  // light C function: never raises
  return lua_pcall(L, 0, 0, handler);
}

// Calls a function already on the stack (with nargs args above it) under the
// traceback message handler.
int LuaRuntime::ProtectedCall(int nargs, int nresults) const {
  // Lua runs inside this frame: mark it so reset() can't retire the state from
  // under it (CR-9 F1), and start the per-execution budget if this is the
  // outermost entry (CR-9 F2). A nested Lua→host→Lua call re-enters here at
  // depth > 0 and deliberately shares the enclosing budget, so re-entry can no
  // longer refresh a limit the outer execution is already spending.
  const ExecutionScope exec(this);
  const int base = lua_gettop(L_) - nargs;  // index of the function
  lua_pushcfunction(L_, MessageHandler);
  lua_insert(L_, base);  // move handler below the function
  const int status =
      RaiseSwallowedStop(L_, lua_pcall(L_, nargs, nresults, base), base, base);
  // While the scope is open: its exit forgets why the run was stopped.
  if (status != LUA_OK) RestoreStopError(L_);
  lua_remove(L_, base);  // remove handler
  return status;
}

// The second half of every door that runs a chunk or a function and returns what
// it returned. The caller has pushed the function and its `nargs` arguments;
// they, and the results, are gone from the stack on return.
ScriptResult LuaRuntime::CallAndCollect(const int nargs) const {
  const int below = lua_gettop(L_) - nargs - 1;  // the top without the call
  if (ProtectedCall(nargs, LUA_MULTRET) != LUA_OK) {
    std::string error = CaptureError(L_);
    lua_pop(L_, 1);
    return error;
  }

  const int nresults = lua_gettop(L_) - below;
  std::vector<LuaPtr> results;
  results.reserve(nresults);
  try {
    CollectValues(L_, below + 1, nresults, results);
  } catch (const std::exception& e) {
    lua_pop(L_, nresults);
    return std::string(FailureText(e));
  }
  lua_pop(L_, nresults);
  return results;
}

// The message for the Lua error value a failed protected call left on top of
// the stack.
//
// `lua_tostring` answers only for a string or number error value. For anything
// else it returns null — and "anything else" includes the table this binding
// stages a thrown JavaScript error into. Each of the four protected barriers
// used to invent a cause at that point: "protected operation failed (out of
// memory?)", "table access error", "global access error", "value conversion
// failed (out of memory?)". So a JS `__index` callback that threw
// `new Error('...')` was reported to the caller as a memory exhaustion, while
// the same callback reached through `execute_script` reported its real message
// — because ExecuteScript goes through CaptureError and these did not
// (CR-18 F1).
//
// The cheap read is kept for the string case rather than routing everything
// through ErrorValueToString, and that is deliberate: a genuine LUA_ERRMEM
// leaves the string "not enough memory", and ErrorValueToString interns a key
// and runs a protected `__tostring`, neither of which is a good idea on a state
// that has just failed to allocate. The expensive path therefore runs only for
// the non-string values, which are exactly the ones that were being
// misreported.
std::string LuaRuntime::ProtectedFailureMessage() const {
  // A string only: lua_tostring converts a number in place, which allocates, and
  // nothing here is protected.
  if (lua_type(L_, -1) == LUA_TSTRING) return TextAt(L_, -1);
  return ErrorValueToString(L_);
}

namespace {
// Trampoline for RaisedErrorId: [error] -> [id, or nil]. Raw, so no
// metamethod of the error object's runs.
int JsErrorIdOf(lua_State* L) {
  if (lua_type(L, 1) != LUA_TTABLE) return 0;
  lua_pushstring(L, LuaRuntime::kJsErrorIdField);
  lua_rawget(L, 1);
  return 1;
}
}  // namespace

// Whether the value at `index` is the text that NameStagedError noted last.
bool LuaRuntime::NamesTextError(lua_State* L, const int index) const {
  return text_error_ && lua_type(L, index) == LUA_TSTRING &&
      text_error_->text ==
        std::string_view(lua_tostring(L, index), static_cast<size_t>(lua_rawlen(L, index)));
}

// The id of the JavaScript error that the Lua error on top of L's stack stands
// for: the table a host function raised, or the text noted by NameStagedError.
std::optional<int64_t> LuaRuntime::RaisedErrorId(lua_State* L) const {
  if (NamesTextError(L, -1)) return text_error_->id;
  if (lua_type(L, -1) != LUA_TTABLE || !lua_checkstack(L, 2)) return std::nullopt;
  std::optional<int64_t> id;
  lua_pushcfunction(L, JsErrorIdOf);
  lua_pushvalue(L, -2);
  if (lua_pcall(L, 1, 1, 0) == LUA_OK && lua_isinteger(L, -1)) {
    id = static_cast<int64_t>(lua_tointeger(L, -1));
  }
  lua_pop(L, 1);
  return id;
}

// Pops the error a failed protected call left on top of the stack and throws it.
// One that stands for a JavaScript error is thrown as a RaisedJsError, so that
// the binding can hand the caller the object that was thrown rather than a new
// Error with the same message.
void LuaRuntime::ThrowProtectedFailure() const {
  const std::string message = EncodeNuls(ProtectedFailureMessage());
  const std::optional<int64_t> id = RaisedErrorId(L_);
  lua_pop(L_, 1);
  if (id) throw RaisedJsError(message, *id);
  throw std::runtime_error(message);
}

// Runs the pre-pushed trampoline + nargs under lua_pcall; on failure pops the
// error and throws std::runtime_error so the binding layer surfaces it as a JS
// exception (rather than the Lua panic handler aborting the process).
void LuaRuntime::ProtectedTableCall(int nargs, int nresults) const {
  // The trampoline can fire __index/__newindex/__len, i.e. arbitrary Lua and
  // from there a host callback — so this is an execution like any other.
  const ExecutionScope exec(this);
  const int below = lua_gettop(L_) - nargs - 1;
  if (RaiseSwallowedStop(L_, lua_pcall(L_, nargs, nresults, 0), below, 0) != LUA_OK) {
    ThrowProtectedFailure();
  }
}

// Trampoline for RunProtected (M5). A light C function (0 upvalues), so pushing
// it never allocates. It resolves the runtime from the registry, runs the active
// thunk's operation, and captures any C++ exception so it can't unwind across the
// lua_pcall C frame — a Lua OOM instead longjmps straight to the pcall and is
// reported via its status code.
int LuaRuntime::ProtectedThunkRunner(lua_State* L) {
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  if (!runtime || !runtime->active_thunk_) return 0;
  ProtectedThunk* thunk = runtime->active_thunk_;
  try {
    (*thunk->op)();
  } catch (...) {
    thunk->error = std::current_exception();
  }
  return 0;
}

// Runs `op` inside a lua_pcall frame so a Lua memory error (or a metamethod
// raise) becomes a caught std::runtime_error rather than an unprotected panic
// (M5). See the header for the stack-self-containment contract.
void LuaRuntime::RunProtected(const std::function<void()>& op) const {
  ProtectedThunk thunk{&op, nullptr};
  ProtectedThunk* prev = active_thunk_;
  active_thunk_ = &thunk;
  // `op` performs the table/global reads and writes that fire __index /
  // __newindex, so Lua can run in here — bracket it (CR-9 F1/F2). This is the
  // helper most of the metamethod-capable surface funnels through: the table
  // handles, the Proxy traps, metatabled _G access, and environments.
  const ExecutionScope exec(this);
  // Light C function (0 upvalues) — Lua guarantees this push never raises a
  // memory error, so the protected frame is established before any allocation.
  const int below = lua_gettop(L_);
  lua_pushcfunction(L_, ProtectedThunkRunner);
  int status = lua_pcall(L_, 0, 0, 0);
  active_thunk_ = prev;
  if (!thunk.error) status = RaiseSwallowedStop(L_, status, below, 0);

  // A C++ exception thrown by `op` was caught in the trampoline: rethrow it here,
  // in normal C++ control flow, now that the pcall frame has been left.
  if (thunk.error) std::rethrow_exception(thunk.error);
  if (status != LUA_OK) {
    // A Lua error (typically LUA_ERRMEM under maxMemory). pcall left the message
    // on top and unwound the stack; surface it as a catchable C++ exception.
    ThrowProtectedFailure();
  }
}

// Trampoline for ToLuaValueProtected. Like ProtectedThunkRunner it is a light C
// function (0 upvalues), but the value to convert is passed as its single
// argument: a pcall frame cannot address the caller's stack slots, so the value
// has to enter the frame the way any argument does.
int LuaRuntime::ProtectedConvertRunner(lua_State* L) {
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  if (!runtime || !runtime->active_convert_) return 0;
  ProtectedConvert* convert = runtime->active_convert_;
  try {
    convert->result = ToLuaValue(L, 1);
  } catch (...) {
    convert->error = std::current_exception();
  }
  return 0;
}

// Reads a value out of Lua under protection (M5 residual). See the header for
// why only aggregates take the protected path and why it runs on the main state.
LuaPtr LuaRuntime::ToLuaValueProtected(lua_State* from, const int index) const {
  const ConversionMeter meter(this);
  return ConvertProtected(from, index);
}

// ToLuaValueProtected for a caller that holds the tally, because this value is
// one of several making up a single conversion.
LuaPtr LuaRuntime::ConvertProtected(lua_State* from, const int index) const {
  const int abs_index = lua_absindex(from, index);
  switch (lua_type(from, abs_index)) {
    case LUA_TTABLE:
    case LUA_TFUNCTION:
    case LUA_TTHREAD:
    case LUA_TUSERDATA:
      break;
    default:
      // nil / boolean / number / string: ToLuaValue performs no Lua allocation
      // for these, so there is nothing an ERRMEM could interrupt.
      return ToLuaValue(from, abs_index);
  }
  // ToLuaValue traverses raw, so no metamethod runs in here — but its luaL_ref
  // and table allocations can drive a GC step, and a __gc finalizer is Lua code
  // that can re-enter the host. Bracket it for the same reason as the rest
  // (CR-9 F1). Opened before the lua_checkstack below rather than after,
  // because growing the stack is itself an allocation (CR-11 F3).
  const ExecutionScope exec(this);
  // Reserve the trampoline + argument slots before the frame is set up, so the
  // setup itself can't be the thing that fails (lua_checkstack reports failure
  // by return value rather than raising).
  if (!lua_checkstack(L_, 2) || (from != L_ && !lua_checkstack(from, 1))) {
    throw std::runtime_error("Lua stack overflow while reading a value");
  }
  ProtectedConvert convert;
  ProtectedConvert* prev = active_convert_;
  active_convert_ = &convert;
  // Light C function (0 upvalues) — its push never allocates, so the protected
  // frame is established before anything inside it can raise.
  lua_pushcfunction(L_, ProtectedConvertRunner);
  if (from == L_) {
    lua_pushvalue(L_, abs_index);
  } else {
    lua_pushvalue(from, abs_index);
    lua_xmove(from, L_, 1);
  }
  const int status = lua_pcall(L_, 1, 0, 0);
  active_convert_ = prev;

  // A C++ exception thrown by ToLuaValue (depth/stack limits) was caught in the
  // trampoline: rethrow it now that the pcall frame has been left.
  if (convert.error) std::rethrow_exception(convert.error);
  if (status != LUA_OK) {
    // Typically LUA_ERRMEM under maxMemory. pcall left the message on top and
    // unwound the stack; surface it as a catchable C++ exception.
    ThrowProtectedFailure();
  }
  if (!convert.result) {
    throw std::runtime_error("value conversion failed");
  }
  return convert.result;
}

// Trampoline for PushLuaValueProtected: [desc] -> [value]. The descriptor
// arrives as a light-userdata argument rather than via a runtime member
// because the bridges run on whichever thread called them and a pcall frame
// can't see the caller's stack — and a light userdata is a value, so pushing
// it never allocates. A C++ exception from PushLuaValue is captured so it
// can't unwind across the pcall's C frame; a Lua ERRMEM longjmps to the pcall
// and is reported via its status code.
int LuaRuntime::ProtectedPushRunner(lua_State* L) {
  auto* push = static_cast<ProtectedPush*>(lua_touserdata(L, 1));
  if (!push) return 0;
  try {
    PushLuaValue(L, *push->value);
    return 1;
  } catch (...) {
    push->error = std::current_exception();
    return 0;
  }
}

// Pushes a bridge result under protection (CR-8 F6); see the header. The
// two-slot setup (trampoline + descriptor) is reserved via lua_checkstack,
// which reports failure by return value rather than raising.
int LuaRuntime::PushLuaValueProtected(lua_State* L, const LuaPtr& value) {
  if (!lua_checkstack(L, 2)) {
    throw std::runtime_error("Lua stack overflow while pushing a result");
  }
  ProtectedPush push{&value, nullptr};
  lua_pushcfunction(L, ProtectedPushRunner);  // light C function: never raises
  lua_pushlightuserdata(L, &push);            // a value, not an allocation
  const int status = lua_pcall(L, 1, 1, 0);
  if (push.error) {
    // The conversion threw C++-side; the runner returned 0 results and the
    // pcall pushed a nil to satisfy nresults = 1. Drop it and rethrow now, in
    // normal control flow.
    if (status == LUA_OK) lua_pop(L, 1);
    std::rethrow_exception(push.error);
  }
  return status;
}

// Whether pushing `value` can allocate from Lua. Everything else is a plain
// write to a stack slot, which cannot raise.
bool LuaRuntime::PushAllocates(const LuaPtr& value) {
  return value && (std::holds_alternative<std::string>(value->value) ||
                   std::holds_alternative<LuaArray>(value->value) ||
                   std::holds_alternative<LuaTable>(value->value) ||
                   std::holds_alternative<LuaUserdataRef>(value->value) ||
                   std::holds_alternative<HostFunctionName>(value->value));
}

// Trampoline for StageArguments: [stage] -> [args...]. The mirror of
// ProtectedPushRunner for a whole argument list.
int LuaRuntime::ProtectedStageRunner(lua_State* L) {
  auto* stage = static_cast<ProtectedStage*>(lua_touserdata(L, 1));
  try {
    const int count = static_cast<int>(stage->args->size());
    if (!lua_checkstack(L, count + LUA_MINSTACK)) {
      throw std::runtime_error("Lua stack overflow: too many arguments");
    }
    for (const auto& arg : *stage->args) PushLuaValue(L, arg);
    return count;
  } catch (...) {
    stage->error = std::current_exception();
    return 0;
  }
}

// Pushes `args` onto the main state under protection; see the header.
void LuaRuntime::StageArguments(const std::vector<LuaPtr>& args) const {
  if (std::none_of(args.begin(), args.end(), PushAllocates)) {
    for (const auto& arg : args) PushLuaValue(L_, arg);
    return;
  }
  ProtectedStage stage{&args, nullptr};
  lua_pushcfunction(L_, ProtectedStageRunner);  // light C function: never raises
  lua_pushlightuserdata(L_, &stage);            // a value, not an allocation
  const int status = lua_pcall(L_, 1, LUA_MULTRET, 0);
  if (stage.error) std::rethrow_exception(stage.error);  // the runner left nothing
  if (status != LUA_OK) {
    ThrowProtectedFailure();
  }
}

// StageArguments for a coroutine: staged on the main state, because a
// suspended thread cannot be called into, then moved across. A failure
// therefore leaves the coroutine's own stack exactly as it was.
void LuaRuntime::StageResumeValues(lua_State* thread,
                                   const std::vector<LuaPtr>& args) const {
  const int count = static_cast<int>(args.size());
  if (!lua_checkstack(L_, count + LUA_MINSTACK)) {
    throw std::runtime_error("Lua stack overflow: too many arguments");
  }
  StageArguments(args);
  lua_xmove(L_, thread, count);  // the caller reserved `count` slots on `thread`
}

// Undoes the stand-in DisarmMessageHandler raises for a stop it met too deep in
// the stack: puts the stop's own error back in place of the one on top.
void LuaRuntime::RestoreStopError(lua_State* L) const {
  if (!raised_as_oom_) return;
  if (lua_type(L, -1) != LUA_TSTRING ||
      std::strcmp(lua_tostring(L, -1), "not enough memory") != 0) {
    return;
  }
  lua_pop(L, 1);
  if (abort_requested_) {
    PushAbortError(L);
  } else {
    StageMessage(L, "%s", stop_reason_ != nullptr ? stop_reason_ : limit_raised_);
  }
}

// What CaptureError records of the error on top of L's stack. For one that stands
// for a JavaScript error that is the field saying which: the rest of its table
// would be a copy of what the binding is about to give back, and under
// `tableAs: 'map'` the conversion answered with a reference, in which nobody
// looked for the field. Of the others only a table has anything to add to the
// message. A string would be copied for nothing, and it can be a very long one.
LuaPtr LuaRuntime::StructuredError(lua_State* L) const {
  if (const std::optional<int64_t> id = RaisedErrorId(L)) {
    LuaTable fields;
    fields.emplace(kJsErrorIdField, std::make_shared<LuaValue>(LuaValue::from(*id)));
    return std::make_shared<LuaValue>(LuaValue::from(std::move(fields)));
  }
  return lua_type(L, -1) == LUA_TTABLE ? ToLuaValueProtected(L, -1) : nullptr;
}

// Captures the error object at the top of L's stack: records the structured
// value (for JS-Error reconstruction) and returns a display string.
//
// This runs on unprotected paths (coroutine resume / async step have no message
// handler), so it must never invoke a user metamethod without a protected frame:
// ToLuaValue does only raw traversal, the "message" lookup uses lua_rawget (no
// __index), and `__tostring` goes through a protected trampoline.
std::string LuaRuntime::CaptureError(lua_State* L) const {
  last_error_value_.reset();
  try {
    last_error_value_ = StructuredError(L);
  } catch (const std::exception&) {
    // A pathological error object (nested past kMaxDepth, or a stack overflow
    // while reading it) must not throw out of the error path — every execution
    // path funnels its failures through here, and a throw would unwind across
    // the N-API boundary and terminate the process (H1). Leave the structured
    // value absent; LuaErrorToJsValue already falls back to the display string.
    last_error_value_.reset();
  }
  return ErrorValueToString(L);
}

namespace {

// Copies an error's message out of Lua. A long one can be refused the memory,
// and the paths that report an error have nowhere to throw another.
std::string CopyMessage(const char* text, const size_t len) {
  try {
    return {text ? text : "", text ? len : 0};
  } catch (const std::bad_alloc& e) {
    return FailureText(e);
  }
}

}  // namespace

// The display string for the error value on top of L's stack, without
// recording it as the structured last error.
//
// Split out of CaptureError for the protected barriers (CR-18 F1). They need
// the message and must *not* have the side effect: they surface their failure
// as a plain `Napi::Error` rather than through `LuaErrorToJsValue`, so a
// recorded value would be left unconsumed for some later `ThrowLuaError` to
// pick up and attribute to the wrong failure.
std::string LuaRuntime::ErrorValueToString(lua_State* L) const {
  // One scope covers the function. It brackets the protected read below, whose
  // __tostring is user Lua and so is an execution like any other (CR-9 F1), and
  // whose allocations can drive a GC step with the same consequence (CR-12 F3).
  const ExecutionScope exec(this);
  // A number's text can be made without Lua's memory, so it always is.
  if (char text[LUA_N2SBUFFSZ]; lua_numbertocstring(L, -1, text) != 0) return text;
  // Everything that can raise is inside the pcall (see ProtectedErrorText);
  // lua_checkstack reports failure by return value, and the three pushes that set
  // the call up are a light C function, a copy and a boolean. The second try is
  // for a value whose __tostring raised: it may still have a message.
  for (const bool ask : {true, false}) {
    if (!lua_checkstack(L, 3)) break;
    lua_pushcfunction(L, ProtectedErrorText);
    lua_pushvalue(L, -2);  // the error value
    lua_pushboolean(L, ask ? 1 : 0);
    if (lua_pcall(L, 2, 1, 0) == LUA_OK && lua_type(L, -1) == LUA_TSTRING) {
      size_t len = 0;
      const char* s = lua_tolstring(L, -1, &len);
      std::string msg = CopyMessage(s, len);
      lua_pop(L, 1);
      return msg;
    }
    lua_pop(L, 1);  // pop the failed pcall result / non-string
  }
  // Fallback that never runs user code (the error value is still at -1).
  // A string is its own message: the protected call above can fail on one only
  // for want of C stack, right where a "C stack overflow" is being reported.
  if (lua_type(L, -1) == LUA_TSTRING) {
    size_t len = 0;
    const char* s = lua_tolstring(L, -1, &len);
    return CopyMessage(s, len);
  }
  std::string result = "(error object is a ";
  result += luaL_typename(L, -1);
  result += " value)";
  return result;
}

ScriptResult LuaRuntime::LoadBytecode(const std::vector<uint8_t>& bytecode,
                                       const std::string& chunk_name) const {
  if (bytecode.empty()) {
    return std::string("Bytecode cannot be empty");
  }
  if (!allow_bytecode_) {
    return std::string("bytecode loading is disabled in this context");
  }

  last_error_value_.reset();

  struct ReaderData {
    const uint8_t* data;
    size_t size;
    bool consumed;
  };
  ReaderData reader{bytecode.data(), bytecode.size(), false};

  // See ExecuteScript: undumping allocates (the prototypes, the interned
  // strings), so bracket the load — tightly, so the execution budget still
  // starts at ProtectedCall (CR-10 F1).
  int status = LUA_OK;
  {
    const ExecutionScope exec(this);
    status = lua_load(L_,
      [](lua_State*, void* ud, size_t* sz) -> const char* {
        auto* r = static_cast<ReaderData*>(ud);
        if (r->consumed) {
          *sz = 0;
          return nullptr;
        }
        *sz = r->size;
        r->consumed = true;
        return reinterpret_cast<const char*>(r->data);
      },
      &reader, chunk_name.c_str(), "b");
  }

  if (status != LUA_OK) {
    std::string error = TextAt(L_, -1);
    lua_pop(L_, 1);
    return error;
  }

  return CallAndCollect(0);
}

ScriptResult LuaRuntime::ExecuteScript(const std::string& script,
                                       const std::string& chunk_name) const {
  last_error_value_.reset();

  // Size-aware load so scripts with embedded NULs aren't silently truncated.
  // Bracketed (see CompileScript): the parse allocates and so can run a __gc
  // finalizer that re-enters the host. Scoped to the load alone, so the
  // execution budget still starts at ProtectedCall rather than folding in the
  // compile (CR-10 F1).
  int load_status = LUA_OK;
  {
    const ExecutionScope exec(this);
    load_status = luaL_loadbuffer(L_, script.data(), script.size(),
                                 chunk_name.empty() ? script.c_str() : chunk_name.c_str());
  }
  if (load_status != LUA_OK) {
    std::string error = CaptureError(L_);
    lua_pop(L_, 1);
    return error;
  }
  return CallAndCollect(0);
}

ScriptResult LuaRuntime::ExecuteFile(const std::string& filepath) const {
  if (const char* problem = UnusableFilePath(filepath)) return std::string(problem);

  last_error_value_.reset();

  // See ExecuteScript: the parse allocates, so bracket it — tightly, so the
  // execution budget still starts at ProtectedCall (CR-10 F1).
  int load_status = LUA_OK;
  {
    const ExecutionScope exec(this);
    // Text-only while the guard is on; see CompileFile for why a host-side door
    // still counts.
    load_status = LoadFileProtected(filepath);
  }
  if (load_status != LUA_OK) {
    std::string error = CaptureError(L_);
    lua_pop(L_, 1);
    return error;
  }
  return CallAndCollect(0);
}

void LuaRuntime::SetGlobal(const std::string& name, const LuaPtr& value) const {
  // One protected frame covers the key-string allocation, the (arbitrarily
  // large) value the caller is assigning, and the store itself — so both a
  // __newindex metamethod on the globals table (M4) and an OOM building the
  // key or value (M5) surface as a std::runtime_error instead of an
  // unprotected panic. Staging the value in the caller, as this used to, left
  // the whole of PushLuaValue outside the frame. A partially-built value left by
  // a throwing PushLuaValue is discarded by the pcall itself; see StackGuard for
  // why the thunk must not carry one of its own.
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // globals table
    lua_pushlstring(L_, name.data(), name.size());          // key
    PushLuaValue(L_, value);                                // value
    lua_settable(L_, -3);                                   // may fire __newindex
  });
}

void LuaRuntime::RegisterFunction(const std::string& name, Function fn) {
  (void)RegisterFunction(name, name, std::move(fn));
}

bool LuaRuntime::RegisterFunction(const std::string& name, const std::string& key,
                                  Function fn) {
  // Reserved before the closure is built, so that it carries the sentinel that
  // reclaims the entry. A name registered twice is counted twice under one key.
  ReserveReclaimableHostFunction(key);
  // Install _G[name] = <closure> inside a protected frame so BOTH a __newindex
  // metamethod on the globals table (M4) AND an OOM allocating the key string /
  // closure (M5) surface as a std::runtime_error instead of an unprotected panic.
  try {
    RunProtected([&]() {
      lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // globals table
      lua_pushlstring(L_, name.data(), name.size());          // key (size-aware)
      PushHostFunctionClosure(L_, key);                       // value = closure
      lua_settable(L_, -3);                                   // _G[name]=closure (may __newindex)
      lua_pop(L_, 1);                                         // pop globals table
    });
  } catch (...) {
    // Stored only after the protected _G write succeeds, so a raising
    // __newindex leaves nothing behind but the reservation (N5) — and that goes
    // here, or with the closure if the metamethod kept it.
    if (host_functions_.count(key) == 0) (void)EraseReclaimableIfUnpushed(key);
    throw;
  }
  // A __newindex that did not keep the closure has let it be collected already.
  if (reclaimable_host_fns_.count(key) == 0) return false;
  // Fresh owner, so re-registering a name that is mid-call doesn't destroy the
  // running callable (CR-11 F2).
  host_functions_[key] = std::make_shared<Function>(std::move(fn));
  return true;
}

// Trampoline for PushProtectedGlobal: [] -> [value]. Light C function (0
// upvalues) so its own push can't allocate; it then pushes the key string and
// reads _G[key] from *inside* the frame, which is the point — staging the key
// in the caller would leave that allocation unprotected.
int LuaRuntime::ProtectedGlobalGetRunner(lua_State* L) {
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  const auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);
  if (!runtime || !runtime->active_global_name_) {
    lua_pushnil(L);
    return 1;
  }
  const std::string& name = *runtime->active_global_name_;
  lua_rawgeti(L, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // globals table
  lua_pushlstring(L, name.data(), name.size());          // key (may allocate)
  lua_gettable(L, -2);                                   // may fire __index
  return 1;
}

// Reads _G[name] under protection, leaving the value on top of the stack.
// Callers manage stack cleanup (typically via StackGuard).
void LuaRuntime::PushProtectedGlobal(const std::string& name) const {
  // Reads _G[name] through lua_gettable, so a metatabled _G runs its __index
  // here — arbitrary Lua, and from there a host callback (CR-9 F1/F2). Opened
  // before lua_checkstack, since growing the stack allocates (CR-11 F3).
  const ExecutionScope exec(this);
  if (!lua_checkstack(L_, 2)) {
    throw std::runtime_error("Lua stack overflow while reading a global");
  }
  const std::string* prev = active_global_name_;
  active_global_name_ = &name;
  const int below = lua_gettop(L_);
  lua_pushcfunction(L_, ProtectedGlobalGetRunner);
  const int status = lua_pcall(L_, 0, 1, 0);
  active_global_name_ = prev;
  if (RaiseSwallowedStop(L_, status, below, 0) != LUA_OK) {
    ThrowProtectedFailure();
  }
}

LuaPtr LuaRuntime::GetGlobal(const std::string& name) const {
  // Read through a protected _G[name] so a __index metamethod on the globals
  // table surfaces as a std::runtime_error instead of an unprotected panic.
  const StackGuard guard(L_);
  PushProtectedGlobal(name);
  return ToLuaValueProtected(L_, -1);
}

void LuaRuntime::SetGlobalPath(const std::vector<std::string>& path, const LuaPtr& value) const {
  // One protected frame covers the whole traversal: an __index/__newindex
  // metamethod raise, an OOM building a key/table/value, or an attempt to index
  // a non-table intermediate all surface as a std::runtime_error. The traversal
  // leaves its working containers on the stack; the pcall truncates them on
  // every exit, which is why no StackGuard belongs in here (see StackGuard).
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // current container

    // Walk every segment but the last, descending into (or creating) tables.
    for (size_t i = 0; i + 1 < path.size(); ++i) {
      const std::string& seg = path[i];
      lua_pushlstring(L_, seg.data(), seg.size());  // key
      lua_gettable(L_, -2);                          // current[seg] (fires __index)

      if (lua_isnil(L_, -1)) {
        // Missing intermediate: create a fresh table, store it under the key,
        // and descend into it. pushvalue keeps a copy so the stored table
        // becomes the working container regardless of the store's mechanics.
        lua_pop(L_, 1);                                // drop nil
        lua_newtable(L_);                              // [current, newtable]
        lua_pushlstring(L_, seg.data(), seg.size());   // [current, newtable, key]
        lua_pushvalue(L_, -2);                         // [current, newtable, key, newtable]
        lua_settable(L_, -4);                          // current[seg]=newtable (fires __newindex)
        lua_remove(L_, -2);                            // drop current -> [newtable]
      } else if (lua_istable(L_, -1)) {
        lua_remove(L_, -2);                            // drop current -> [table]
      } else {
        const std::string type = lua_typename(L_, lua_type(L_, -1));
        std::string msg = "cannot set global path: intermediate '";
        msg += seg;
        msg += "' is a ";
        msg += type;
        msg += ", not a table";
        throw std::runtime_error(EncodeNuls(std::move(msg)));
      }
    }

    // Assign the leaf: container[last] = value.
    const std::string& last = path.back();
    lua_pushlstring(L_, last.data(), last.size());  // key
    PushLuaValue(L_, value);                         // value (may allocate / recurse)
    lua_settable(L_, -3);                            // fires __newindex
  });
}

LuaPtr LuaRuntime::GetGlobalPath(const std::vector<std::string>& path) const {
  LuaPtr result;
  const ConversionMeter meter(this);
  // Protected for the same reasons as GetGlobal, extended across each hop.
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // current container

    for (const auto & seg : path) {
      lua_pushlstring(L_, seg.data(), seg.size());  // key
      lua_gettable(L_, -2);                          // current[seg] (fires __index)
      lua_remove(L_, -2);                            // drop container, keep value
      // A nil anywhere short-circuits the whole path to nil, and stops us from
      // trying to index that nil on the next hop (which would raise). A non-nil,
      // non-indexable intermediate instead falls through and the next
      // lua_gettable raises "attempt to index a <type> value" — reported as an
      // error, matching what `config.db.host` would do in a Lua script.
      if (lua_isnil(L_, -1)) break;
    }

    // Convert the leaf (an aggregate is converted here under protection, the
    // same pattern GetTableField uses).
    result = ToLuaValue(L_, -1);
  });
  return result;
}

ScriptResult LuaRuntime::CallFunction(const LuaFunctionRef& func_ref,
                                      const std::vector<LuaPtr>& args) const {
  last_error_value_.reset();
  const int stack_before = lua_gettop(L_);

  // Staging the arguments allocates — a table, a string per key, a closure and
  // a sentinel per nested JS function — and lua_checkstack can grow the stack.
  // Any of that can drive a GC step whose __gc finalizers re-enter the host, so
  // it is bracketed on the "can allocate from Lua" rule (CR-11 F3). Scoped to
  // the staging alone, so the ProtectedCall below still starts the budget.
  {
    const ExecutionScope exec(this);
    if (!lua_checkstack(L_, static_cast<int>(args.size()) + LUA_MINSTACK)) {
      return std::string("stack overflow: too many arguments to Lua function");
    }
    lua_rawgeti(L_, LUA_REGISTRYINDEX, func_ref.ref);

    // Staging throws on depth/stack overflow and on an exhausted maxMemory; if it
    // does, restore the stack and return a string error rather than letting the
    // exception unwind out of this method (and, via the function-handle
    // trampoline, past N-API) (H1).
    try {
      StageArguments(args);
    } catch (const std::exception& e) {
      lua_settop(L_, stack_before);
      std::string msg = "Error converting argument to Lua function: ";
      msg += FailureText(e);
      return msg;
    }
  }

  return CallAndCollect(static_cast<int>(args.size()));
}

// --- Value conversion ---

bool LuaRuntime::StrictConversion(lua_State* L) {
  const LuaRuntime* runtime = detail::OwningRuntime(L);
  return runtime != nullptr && runtime->config_.strict_conversion;
}

// `tableAs: 'map'` (T1). Read the same way as StrictConversion, and used at the
// same site, because the loss it removes happens *there* — in the core, before
// the binding sees anything.
//
// **This is where T1's design had to move to.** The option was drafted as a
// binding-layer rendering switch: build a `Map` instead of an object. It cannot
// be. `LuaTable` is a `std::map<std::string, LuaPtr>`, so the number
// key `1` and the string key `"1"` have already merged, and a boolean key has
// already been dropped, by the time `CoreToNapiBuiltin` runs. Rendering a Map
// from that would have produced a faithful-looking container holding data that
// was already lossy — the worst possible outcome for an option whose entire
// purpose is fidelity.
//
// So the flag is read here instead, and its effect is to *not convert*: a plain
// table is kept as a registry reference, exactly as a metatabled one already
// was. The binding then materializes the Map by walking the real table with
// `TablePairs`, whose keys are typed (D1) and byte-exact under `binaryStrings`
// (T4's `keys()` shares the path). Nothing in `LuaValue::Variant` changed.
bool LuaRuntime::PreserveTableKeys(lua_State* L) {
  const LuaRuntime* runtime = detail::OwningRuntime(L);
  return runtime != nullptr && runtime->preserve_table_keys_;
}

bool LuaRuntime::IsNil(const LuaPtr& value) {
  return !value || std::holds_alternative<std::monostate>(value->value);
}

namespace {
// What a value costs *in Lua*, never overstated: ChargeConversion's bound holds
// only while a value that shares nothing is charged no more than it occupies.
// Strings up to LUAI_MAXSHORTLEN are interned, so a thousand uses of one are one
// string in memory; only the slot is charged for those. The table figure is the
// pointers in its header, less than the whole on either word size.
constexpr size_t kMaxInternedString = 40;
constexpr size_t kTableHeaderBytes = 5 * sizeof(void*);

size_t StringBytes(const size_t len) { return len > kMaxInternedString ? len : 0; }

size_t ConversionBytes(lua_State* L, const int index) {
  switch (lua_type(L, index)) {
    case LUA_TSTRING:
      return LuaRuntime::kMinValueBytes + StringBytes(lua_rawlen(L, index));
    case LUA_TTABLE:
      return LuaRuntime::kMinValueBytes + kTableHeaderBytes;
    default:
      return LuaRuntime::kMinValueBytes;
  }
}
} // namespace

namespace {
// The three refusals `strictConversion` makes while a plain table is flattened
// to a string-keyed map. Each is the throw path of a loss LIMITATIONS §5
// documents; they are functions so the loop that reaches them reads as a loop.
//
// `[[noreturn]]` sits on its own line because tools/cpp-scan.mjs recognises a
// definition by a column-0 line that starts with an identifier; with the
// attribute in front, these two were invisible to every invariant.

[[noreturn]]
void ThrowDroppedKeyType(const char* type_name) {
  throw std::runtime_error(
    std::string("strict conversion: a Lua table key of type '")
    + type_name
    + "' would be dropped converting this table to JavaScript, which "
      "can only key an object by string or number. Read the table in "
      "place with get_global_ref() to keep such keys.");
}

void RefuseLossyKeyBytes(const std::string& key) {
  if (KeySurvivesCrossing(key)) return;
  throw std::runtime_error(
    std::string("strict conversion: a Lua table key containing "
                "bytes that are not valid UTF-8 has each of them replaced "
                "with U+FFFD")
    + " when it becomes a JavaScript property name, so two distinct "
      "keys can collapse into one and a value would be lost. Read the "
      "table in place with get_global_ref() — handle.pairs() converts "
      "keys as values, so with binaryStrings they arrive as exact "
      "bytes.");
}

[[noreturn]]
void ThrowKeyCollision(const std::string& key) {
  // Built by append rather than a `+` chain: `key` appears three times,
  // so the chain allocates five temporaries to say one sentence.
  // Nothing here is hot — it is the throw path of a collision — but it
  // is the one message in this file that concatenates the same string
  // more than twice, which is why clang-tidy singles it out.
  std::string message = "strict conversion: the Lua table keys ";
  message.append(key).append(" (number) and \"");
  message.append(key).append("\" (string) both become the JavaScript property \"");
  message.append(key).append("\", so one value would be lost. Read the table "
                             "in place with get_global_ref() to keep both.");
  throw std::runtime_error(EncodeNuls(std::move(message)));
}

// Two keys of a table can come to the same property name, the integer 1 and the
// string "1" (LIMITATIONS §5). The number's value is the one that stays: a table's
// order differs from context to context, so it is not left to that.
void AddEntry(LuaTable& map, const std::string& key, const LuaPtr& value,
              const bool is_number, const bool strict) {
  const auto [entry, added] = map.emplace(key, value);
  if (added) return;
  if (strict) ThrowKeyCollision(key);
  if (is_number) entry->second = value;
}
} // namespace

// Trampoline for RefValue: [value] -> [ref].
int LuaRuntime::ProtectedRefRunner(lua_State* L) {
  lua_pushinteger(L, luaL_ref(L, LUA_REGISTRYINDEX));
  return 1;
}

// luaL_ref for the value at `abs_index`, which stays where it is. Throws where
// luaL_ref would raise.
//
// It raises when the registry has to grow and maxMemory will not let it, and a
// raise from inside a conversion jumps over every C++ frame above it: the parts
// already copied were never freed, nor were the registry slots they held.
int LuaRuntime::RefValue(lua_State* L, const int abs_index) {
  if (!lua_checkstack(L, 2)) {
    throw std::runtime_error("Lua stack overflow while reading a value");
  }
  LuaRuntime* const runtime = detail::OwningRuntime(L);
  lua_pushcfunction(L, ProtectedRefRunner);  // light C function: never raises
  lua_pushvalue(L, abs_index);
  // Not a call the script made. A call hook told of it could change the table
  // being walked, and lua_next raises on one that was.
  if (runtime != nullptr) ++runtime->unhooked_calls_;
  const int status = lua_pcall(L, 1, 1, 0);
  if (runtime != nullptr) --runtime->unhooked_calls_;
  if (status != LUA_OK) {
    const std::string reason =
        lua_type(L, -1) == LUA_TSTRING ? lua_tostring(L, -1) : "not enough memory";
    lua_pop(L, 1);
    throw std::runtime_error(reason);
  }
  const int ref = static_cast<int>(lua_tointeger(L, -1));
  lua_pop(L, 1);
  return ref;
}

// A plain table (no metatable, not a sequence) as a string-keyed map. Called
// under TableToLuaValue's StackGuard.
LuaPtr LuaRuntime::PlainTableToMap(lua_State* L, const int abs_index, const int depth) {
  LuaTable map;
  lua_pushnil(L);
  while (lua_next(L, abs_index) != 0) {
    std::string key;
    const int key_type = lua_type(L, -2);
    if (key_type == LUA_TSTRING) {
      size_t len = 0;
      const char* str = lua_tolstring(L, -2, &len);
      ChargeConversion(L, StringBytes(len));
      key.assign(str, len);
    } else if (key_type == LUA_TNUMBER) {
      // Not lua_tostring, which makes a Lua string and so can raise: see RefValue.
      std::array<char, LUA_N2SBUFFSZ> text{};
      (void)lua_numbertocstring(L, -2, text.data());
      key = text.data();
    } else {
      // LIMITATIONS §5: a boolean, table or function key has no JavaScript
      // object-key equivalent, so the entry is dropped. StrictConversion
      // makes that refusable; the check is here rather than before the loop
      // so an unaffected table pays nothing for it.
      if (StrictConversion(L)) ThrowDroppedKeyType(luaL_typename(L, -2));
      ChargeConversion(L, kMinValueBytes);  // dropped, but still walked
      lua_pop(L, 1);
      continue;
    }
    // A key whose *bytes* cannot become a JS property name (CR-23 F1). The
    // check is here rather than at the binding's decode for the reason the
    // two checks around it are here: this is the one place that knows the
    // key is a key, and refusing before the map is built means nothing has
    // been lost yet. It is reached only for string keys — a number key is
    // rendered by lua_tostring above and is ASCII by construction — and it
    // pays a scan per string key only under the mode, since StrictConversion
    // is asked first.
    //
    // Deliberately *not* extended to string **values**. A lossy value is
    // §2's representation question and it has a remedy — `binaryStrings`
    // hands back the exact bytes — whereas a key has no such switch, because
    // a JS property name is a string in every mode. So the two halves of the
    // same byte problem get the two different answers their situations
    // allow: values get a mode that carries them, keys get a refusal that
    // names them. With both options on there is no silent loss left in
    // either direction, which is the property §5 now states.
    if (key_type == LUA_TSTRING && StrictConversion(L)) RefuseLossyKeyBytes(key);
    AddEntry(map, key, ToLuaValue(L, -1, depth + 1), key_type == LUA_TNUMBER,
             StrictConversion(L));
    lua_pop(L, 1);
  }
  return std::make_shared<LuaValue>(LuaValue::from(std::move(map)));
}

void LuaRuntime::ChargeConversion(lua_State* L, const size_t bytes) {
  if (const LuaRuntime* runtime = detail::OwningRuntime(L)) runtime->ChargeConversion(bytes);
}

// LUA_TTABLE: a registry reference when the table must stay a table, a deep
// copy otherwise.
LuaPtr LuaRuntime::TableToLuaValue(lua_State* L, const int abs_index, const int depth) {
  const StackGuard guard(L);
  // Metatabled tables are kept as registry references to preserve metamethods
  if (lua_getmetatable(L, abs_index)) {
    lua_pop(L, 1);  // pop metatable
    return std::make_shared<LuaValue>(LuaValue::from(LuaTableRef(RefValue(L, abs_index), L)));
  }
  // `tableAs: 'map'`: keep plain tables by reference too, so the binding
  // can materialize them with their real keys. Checked before the sequence
  // branch on purpose — a sequence is a table whose keys happen to be
  // 1..n, and under this mode those keys are part of what the caller asked
  // to see, so it becomes a Map keyed 1..n rather than a JS array. Making
  // the shape depend on whether the table *happened* to be a sequence is
  // exactly the data-dependent return type LIMITATIONS §2 and §5 both
  // refuse.
  if (PreserveTableKeys(L)) {
    return std::make_shared<LuaValue>(LuaValue::from(LuaTableRef(RefValue(L, abs_index), L)));
  }

  // Plain tables (no metatable) are deep-copied as before
  if (isSequentialArray(L, abs_index)) {
    LuaArray arr;
    const int len = static_cast<int>(lua_rawlen(L, abs_index));
    arr.reserve(len);
    for (int i = 1; i <= len; ++i) {
      lua_rawgeti(L, abs_index, i);
      arr.push_back(ToLuaValue(L, -1, depth + 1));
      lua_pop(L, 1);
    }
    return std::make_shared<LuaValue>(LuaValue::from(std::move(arr)));
  }
  return PlainTableToMap(L, abs_index, depth);
}

// LUA_TUSERDATA: one of ours (proxy, opaque, or a registered class instance),
// or a Lua-created one kept as an opaque registry reference.
//
// One of ours is held by the registry as well, for as long as the value lives.
// Its id finds the JS object only while the binding has a record of it, and the
// record goes with the last userdata: a converter that ran the collector while
// an earlier result was being converted turned a later one into null.
LuaPtr LuaRuntime::UserdataToLuaValue(lua_State* L, const int abs_index) {
  const bool proxy = luaL_testudata(L, abs_index, kProxyUserdataMetaName) != nullptr;
  bool ours = proxy || luaL_testudata(L, abs_index, kUserdataMetaName) != nullptr;
  std::string class_name;
  if (!ours && lua_getmetatable(L, abs_index)) {
    // A registered class's metatable carries its name. Raw, because a script can
    // give a library's metatable a metatable, whose __index would run here.
    lua_rawgetp(L, -1, &kClassMarkerKey);
    if (lua_type(L, -1) == LUA_TSTRING) {
      class_name = lua_tostring(L, -1);
      ours = true;
    }
    lua_pop(L, 2);  // marker + metatable
  }
  const int ref = RefValue(L, abs_index);
  if (!ours) {
    return std::make_shared<LuaValue>(LuaValue::from(LuaUserdataRef(-1, L, true, ref)));
  }
  const int ref_id = *static_cast<const int*>(lua_touserdata(L, abs_index));
  return std::make_shared<LuaValue>(LuaValue::from(
    LuaUserdataRef(ref_id, L, false, ref, proxy, std::move(class_name))));
}

LuaPtr LuaRuntime::ToLuaValue(lua_State* L, const int index, const int depth) {
  if (depth > kMaxDepth) {
    std::string msg = "Value nesting depth exceeds the maximum of ";
    msg += std::to_string(kMaxDepth);
    msg += " levels";
    throw std::runtime_error(msg);
  }
  detail::RequireStackHeadroom(depth);
  // Reserve headroom for this level's working set (metatable probe, key/value
  // during traversal). Lua only guarantees LUA_MINSTACK free slots and the raw
  // push APIs do not grow the stack, so deep/wide tables would otherwise overrun.
  if (!lua_checkstack(L, 4)) {
    throw std::runtime_error("Lua stack overflow while reading a value");
  }
  const int abs_index = lua_absindex(L, index);
  ChargeConversion(L, ConversionBytes(L, abs_index));
  switch (lua_type(L, abs_index)) {
    case LUA_TNIL:
      return std::make_shared<LuaValue>(LuaValue::nil());
    case LUA_TNUMBER:
      if (lua_isinteger(L, abs_index)) {
        return std::make_shared<LuaValue>(LuaValue::from(static_cast<int64_t>(lua_tointeger(L, abs_index))));
      }
      return std::make_shared<LuaValue>(LuaValue::from(static_cast<double>(lua_tonumber(L, abs_index))));
    case LUA_TBOOLEAN:
      return std::make_shared<LuaValue>(LuaValue::from(static_cast<bool>(lua_toboolean(L, abs_index))));
    case LUA_TSTRING: {
      size_t len = 0;
      const char* str = lua_tolstring(L, abs_index, &len);
      return std::make_shared<LuaValue>(LuaValue::from(std::string(str, len)));
    }
    case LUA_TTABLE:
      return TableToLuaValue(L, abs_index, depth);
    case LUA_TFUNCTION:
      return std::make_shared<LuaValue>(LuaValue::from(LuaFunctionRef(RefValue(L, abs_index), L)));
    case LUA_TTHREAD: {
      lua_State* thread = lua_tothread(L, abs_index);
      return std::make_shared<LuaValue>(
        LuaValue::from(LuaThreadRef(RefValue(L, abs_index), L, thread)));
    }
    case LUA_TUSERDATA:
      return UserdataToLuaValue(L, abs_index);
    default:
      return std::make_shared<LuaValue>(LuaValue::nil());
  }
}

// Materializes a registered host function as a Lua closure (upvalue 1 = the
// host function name), the same shape RegisterFunction installs.
//
// Factored out of PushLuaValue's HostFunctionName branch so that every closure
// the core builds over a host-function name goes through one place and picks up
// the reclaim accounting: the metatable, module and searcher builders used to
// push their own bare closure, which is why their names could never be
// reclaimed (CR-11 F4).
//
// Holds no non-trivial C++ local across a raise-capable call: `name` is the
// caller's, and the sentinel's string is heap-allocated and owned by the
// sentinel from the moment it is stored (N1/N2).
void LuaRuntime::PushHostFunctionClosure(lua_State* L, const std::string& name) {
  lua_pushlstring(L, name.c_str(), name.size());
  auto* rt = *static_cast<LuaRuntime**>(lua_getextraspace(L));
  if (rt == nullptr || rt->reclaimable_host_fns_.count(name) == 0) {
    lua_pushcclosure(L, LuaCallHostFunction, 1);
    return;
  }

  // The name is reclaimable (an anonymous nested callback, or a metatable /
  // module entry that a later registration can supersede), so the closure gets a
  // sentinel userdata as upvalue 2, whose __gc reclaims the registry entry once
  // this closure is collected, and the live-closure count goes up.
  // LuaCallHostFunction only reads upvalue 1, so the extra upvalue is inert to
  // the call path (M2).
  //
  // The sentinel's own user value is a table with the closure as a weak key,
  // which is how the sentinel can tell that the closure is about to be used once
  // more (see HostFnSentinelGC). Lua clears a weak key ahead of the finalizers
  // unless something being finalized still leads to it.
  //
  // Build the sentinel fully before touching the live count: if an allocation
  // below raises LUA_ERRMEM, no accounting has happened, so no phantom +1 can
  // strand the entry (N1). The slot stays null (its __gc no-ops) until the count
  // owns a decrement.
  auto** slot = static_cast<std::string**>(
      lua_newuserdatauv(L, sizeof(std::string*), 1));  // [name, sentinel]
  *slot = nullptr;
  luaL_setmetatable(L, kHostFnSentinelMeta);
  lua_createtable(L, 0, 1);                            // [name, sentinel, watch]
  luaL_setmetatable(L, kHostFnWatchMeta);
  lua_pushvalue(L, -1);
  lua_setiuservalue(L, -3, 1);
  lua_rotate(L, -3, 1);                                // [watch, name, sentinel]
  // Re-find after the raise-capable allocations: a GC step inside them can
  // collect this name's last live closure and erase the entry (the count is
  // not pinned yet). If that happened, the host function is gone — leave the
  // sentinel inert; the closure raises the missing-function error if it is
  // ever called.
  const auto it = rt->reclaimable_host_fns_.find(name);
  if (it != rt->reclaimable_host_fns_.end()) {
    // Arm, then count: a bad_alloc from the string copy leaves the slot
    // null and the count untouched (still balanced), and once armed the
    // increment cannot fail. If the closure push below raises, the unwound
    // sentinel's __gc performs the matching decrement.
    *slot = new std::string(name);
    ++it->second;
  }
  lua_pushcclosure(L, LuaCallHostFunction, 2);         // [watch, closure]
  lua_pushvalue(L, -1);
  lua_pushboolean(L, 1);
  lua_rawset(L, -4);  // in the slot lua_createtable made for it
  lua_remove(L, -2);                                   // [closure]
}

// Refuses, under `strictConversion`, a nil that is to be stored under `key`.
//
// LIMITATIONS §5: assigning nil to a Lua table key removes it, so `{a: null}`
// arrives with no key `a` at all — not a key holding nil. Whatever builds a Lua
// table out of host entries asks here, a metatable, a module and a class's
// statics included.
void LuaRuntime::RequireStored(lua_State* L, const LuaPtr& value, const std::string& key) {
  if (!IsNil(value) || !StrictConversion(L)) return;
  throw std::runtime_error(EncodeNuls(
    "strict conversion: null/undefined at key \"" + key
    + "\" becomes a Lua nil, which removes the key rather than "
      "storing a value — the key would be absent, not nil. Omit it, "
      "or use false."));
}

// The same for element `index`, from 0, of an array.
//
// LIMITATIONS §5: a nil at index i ends the sequence there, so `[1, null, 3, 4]`
// gives a table whose `#t` is 1 and whose ipairs yields one element — while
// `t[3]` and `t[4]` still hold their values. Nothing looks missing if you index
// and almost everything does if you iterate, which is what makes it worth
// refusing.
void LuaRuntime::RequireStored(lua_State* L, const LuaPtr& value, const size_t index) {
  if (!IsNil(value) || !StrictConversion(L)) return;
  throw std::runtime_error(
    "strict conversion: null/undefined at array index "
    + std::to_string(index)
    + " becomes a Lua nil, which ends the sequence there — #t and "
      "ipairs would stop before the later elements. Filter the array, "
      "or use false as a present placeholder.");
}

// A LuaArray as a Lua sequence.
void LuaRuntime::PushArrayValue(lua_State* L, const LuaArray& array, const int depth) {
  lua_newtable(L);
  for (size_t i = 0; i < array.size(); ++i) {
    RequireStored(L, array[i], i);
    PushLuaValue(L, array[i], depth + 1);
    lua_rawseti(L, -2, static_cast<lua_Integer>(i) + 1);
  }
}

// A LuaTable as a string-keyed Lua table.
void LuaRuntime::PushMapValue(lua_State* L, const LuaTable& map, const int depth) {
  lua_newtable(L);
  for (const auto& [k, val] : map) {
    RequireStored(L, val, k);
    lua_pushlstring(L, k.c_str(), k.size());
    PushLuaValue(L, val, depth + 1);
    lua_settable(L, -3);
  }
}

// A userdata reference: the original Lua object for a Lua-created one, or a
// fresh block carrying the same ref_id for a JS-backed one.
void LuaRuntime::PushUserdataValue(lua_State* L, const LuaUserdataRef& ref) {
  if (ref.opaque) {
    // Lua-created userdata - push from registry
    lua_rawgeti(L, LUA_REGISTRYINDEX, ref.registry_ref);
    return;
  }
  // One of the host's objects. While Lua still has a userdata for it that is the
  // value, or the same object would not equal itself: `a:me() == a`.
  if (PushKnownUserdata(L, ref.ref_id)) return;
  auto* block = static_cast<int*>(lua_newuserdata(L, sizeof(int)));
  *block = ref.ref_id;
  if (!ref.class_name.empty()) {
    PushRegistryEntry(L, kClassMetaPrefix, ref.class_name.c_str());
  } else {
    luaL_getmetatable(L, ref.proxy ? kProxyUserdataMetaName : kUserdataMetaName);
  }
  lua_setmetatable(L, -2);
  // Counted before anything else can raise, so that its __gc has something to
  // take back.
  (*static_cast<LuaRuntime**>(lua_getextraspace(L)))->IncrementUserdataRefCount(ref.ref_id);
  RememberUserdata(L, ref.ref_id);
}

void LuaRuntime::PushLuaValue(lua_State* L, const LuaPtr& value, const int depth) {
  if (!value) {
    lua_pushnil(L);
    return;
  }
  if (depth > kMaxDepth) {
    std::string msg = "Value nesting depth exceeds the maximum of ";
    msg += std::to_string(kMaxDepth);
    msg += " levels";
    throw std::runtime_error(msg);
  }
  detail::RequireStackHeadroom(depth);
  // Reserve headroom before pushing (raw push APIs don't grow the stack). Each
  // recursion level ensures its own additional slots, so nested containers
  // accumulate the space they need instead of overrunning a full stack.
  if (!lua_checkstack(L, 4)) {
    throw std::runtime_error("Lua stack overflow while pushing a value");
  }
  std::visit(
      [&](const auto& v) {
        using T = std::decay_t<decltype(v)>;
        if constexpr (std::is_same_v<T, std::monostate>) {
          lua_pushnil(L);
        } else if constexpr (std::is_same_v<T, bool>) {
          lua_pushboolean(L, v);
        } else if constexpr (std::is_same_v<T, int64_t>) {
          lua_pushinteger(L, static_cast<lua_Integer>(v));
        } else if constexpr (std::is_same_v<T, double>) {
          lua_pushnumber(L, static_cast<lua_Number>(v));
        } else if constexpr (std::is_same_v<T, std::string>) {
          lua_pushlstring(L, v.c_str(), v.size());
        } else if constexpr (std::is_same_v<T, LuaArray>) {
          PushArrayValue(L, v, depth);
        } else if constexpr (std::is_same_v<T, LuaTable>) {
          PushMapValue(L, v, depth);
        } else if constexpr (std::is_same_v<T, LuaFunctionRef> ||
                             std::is_same_v<T, LuaThreadRef> ||
                             std::is_same_v<T, LuaTableRef>) {
          lua_rawgeti(L, LUA_REGISTRYINDEX, v.ref);
        } else if constexpr (std::is_same_v<T, LuaUserdataRef>) {
          PushUserdataValue(L, v);
        } else if constexpr (std::is_same_v<T, HostFunctionName>) {
          PushHostFunctionClosure(L, v.name);
        }
      },
      value->value);
}

// --- Table reference operations ---

// The six field accessors below all run key staging, value staging, the table
// operation itself and (for the getters) the result conversion inside ONE
// protected frame. Staging the key/value in the caller — as these used to —
// left PushTableKey's string push and the whole of PushLuaValue outside any
// pcall, so an OOM there under an exhausted maxMemory panicked (M5). Only PODs
// live in the thunks; the C++ results are declared outside, so an ERRMEM
// longjmp has no destructor of consequence to skip.
//
// That last sentence is the rule, and each of these thunks used to break it with
// a StackGuard — harmless where a longjmp skips destructors, fatal to the error
// message where it runs them (MSVC). See StackGuard. The pcall already truncates
// whatever the thunk leaves behind, so nothing was lost in removing them.

LuaPtr LuaRuntime::GetTableField(int registry_ref, const std::string& key) const {
  LuaPtr result;
  const ConversionMeter meter(this);
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
    PushFieldKey(L_, lua_gettop(L_), key);             // key
    lua_gettable(L_, -2);                              // may trigger __index
    result = ToLuaValue(L_, -1);
  });
  return result;
}

void LuaRuntime::SetTableField(int registry_ref, const std::string& key, const LuaPtr& value) const {
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
    PushFieldKey(L_, lua_gettop(L_), key);             // key
    PushLuaValue(L_, value);                           // value
    lua_settable(L_, -3);                              // may trigger __newindex
  });
}

bool LuaRuntime::HasTableField(int registry_ref, const std::string& key) const {
  bool present = false;
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
    PushFieldKey(L_, lua_gettop(L_), key);             // key
    lua_gettable(L_, -2);                              // may trigger __index
    present = !lua_isnil(L_, -1);
  });
  return present;
}

bool LuaRuntime::RefHasMetatable(const int registry_ref) const {
  const StackGuard guard(L_);
  lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);
  if (!lua_istable(L_, -1)) return false;
  if (!lua_getmetatable(L_, -1)) return false;
  lua_pop(L_, 1);
  return true;
}

LuaPtr LuaRuntime::RawGetTableFieldKeyed(int registry_ref, const TableKey& key) const {
  LuaPtr result;
  const ConversionMeter meter(this);
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
    if (!lua_istable(L_, -1)) return;                  // released/stale ref: nil
    PushTableKey(L_, key);                             // key
    lua_rawget(L_, -2);                                // raw: no __index
    result = ToLuaValue(L_, -1);
  });
  return result;
}

LuaPtr LuaRuntime::GetTableFieldKeyed(int registry_ref, const TableKey& key) const {
  LuaPtr result;
  const ConversionMeter meter(this);
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
    PushTableKey(L_, key);                             // key
    lua_gettable(L_, -2);                              // may trigger __index
    result = ToLuaValue(L_, -1);
  });
  return result;
}

void LuaRuntime::SetTableFieldKeyed(int registry_ref, const TableKey& key, const LuaPtr& value) const {
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
    PushTableKey(L_, key);                             // key
    PushLuaValue(L_, value);                           // value
    lua_settable(L_, -3);                              // may trigger __newindex
  });
}

bool LuaRuntime::HasTableFieldKeyed(int registry_ref, const TableKey& key) const {
  bool present = false;
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
    PushTableKey(L_, key);                             // key
    lua_gettable(L_, -2);                              // may trigger __index
    present = !lua_isnil(L_, -1);
  });
  return present;
}

std::vector<std::string> LuaRuntime::GetTableKeys(int registry_ref) const {
  // Nothing in the walk may allocate in Lua: that can run a `__gc` finalizer, and
  // one that adds to this table moves its entries under the cursor. Making a Lua
  // string of each number key did, and keys went missing from the listing.
  std::vector<std::string> keys;
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);
    // A stale/released ref (or a non-table slot) must not reach lua_next: raw
    // traversal of a non-table is an API violation. Bail out with no keys.
    if (!lua_istable(L_, -1)) {
      return;
    }

    lua_pushnil(L_);
    while (lua_next(L_, -2) != 0) {
      if (lua_type(L_, -2) == LUA_TSTRING) {
        // Length-aware so keys containing embedded NULs aren't truncated.
        size_t len = 0;
        const char* str = lua_tolstring(L_, -2, &len);
        keys.emplace_back(str, len);
      } else if (lua_type(L_, -2) == LUA_TNUMBER) {
        std::array<char, LUA_N2SBUFFSZ> text{};
        (void)lua_numbertocstring(L_, -2, text.data());
        keys.emplace_back(text.data());
      }
      lua_pop(L_, 1);  // pop value, keep key
    }
  });
  return keys;
}

int64_t LuaRuntime::GetTableLength(int registry_ref) const {
  const StackGuard guard(L_);
  lua_pushcfunction(L_, ProtectedTableLen);
  lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
  ProtectedTableCall(1, 1);                          // -> len (may trigger __len)
  return static_cast<int64_t>(lua_tointeger(L_, -1));
}

// --- Table reference API ---

int LuaRuntime::CreateTable() const {
  // Protected so an OOM (under maxMemory) in lua_newtable/luaL_ref throws instead
  // of aborting (M5). The table is created and ref'd entirely inside the frame.
  int ref = LUA_NOREF;
  RunProtected([&]() {
    lua_newtable(L_);
    ref = luaL_ref(L_, LUA_REGISTRYINDEX);
  });
  return ref;
}

int LuaRuntime::CreateTableFrom(const LuaTable& initial) const {
  // Build and ref the whole table inside a protected frame so an OOM anywhere in
  // the build throws rather than aborting (M5). PushLuaValue may also throw a C++
  // exception (depth/stack); RunProtected captures and rethrows it. On any error
  // the pcall unwinds the partially-built table, so no StackGuard is needed.
  int ref = LUA_NOREF;
  RunProtected([&]() {
    lua_newtable(L_);
    for (const auto& [key, value] : initial) {
      RequireStored(L_, value, key);
      PushLuaValue(L_, value);
      SetFieldSized(L_, key);
    }
    ref = luaL_ref(L_, LUA_REGISTRYINDEX);
  });
  return ref;
}

int LuaRuntime::CreateTableFrom(const LuaArray& initial) const {
  int ref = LUA_NOREF;
  RunProtected([&]() {
    lua_createtable(L_, static_cast<int>(initial.size()), 0);
    for (size_t i = 0; i < initial.size(); ++i) {
      RequireStored(L_, initial[i], i);
      PushLuaValue(L_, initial[i]);
      lua_seti(L_, -2, static_cast<lua_Integer>(i) + 1);
    }
    ref = luaL_ref(L_, LUA_REGISTRYINDEX);
  });
  return ref;
}

int LuaRuntime::CreateTableCopy(const int registry_ref) const {
  int ref = LUA_NOREF;
  RunProtected([&]() {
    // Made first: it can run a finalizer, and one that adds to the table being
    // read moves its entries under lua_next (see GetTableKeys). The raw writes
    // below allocate too, but start no collection that runs one.
    lua_newtable(L_);
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);
    lua_pushnil(L_);
    while (lua_next(L_, -2) != 0) {  // copy, table, key, value
      lua_pushvalue(L_, -2);
      lua_insert(L_, -2);            // copy, table, key, key, value
      lua_rawset(L_, -5);
    }
    lua_pop(L_, 1);
    ref = luaL_ref(L_, LUA_REGISTRYINDEX);
  });
  return ref;
}

std::variant<int, std::string> LuaRuntime::GetGlobalRef(const std::string& name) const {
  // Read _G[name] and ref it inside one protected frame so both a raising
  // __index metamethod (M4) and an OOM in the lua_gettable/luaL_ref allocation
  // (M5) surface as a caught error instead of a panic. The value must be fetched
  // inside the frame (a pcall frame can't reach a value left by the caller).
  int ref = LUA_NOREF;
  int got_type = LUA_TNIL;
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);  // globals table
    lua_pushlstring(L_, name.data(), name.size());          // key
    lua_gettable(L_, -2);                                   // _G[name] (may __index)
    lua_remove(L_, -2);                                     // drop globals table
    got_type = lua_type(L_, -1);
    if (got_type == LUA_TTABLE) {
      ref = luaL_ref(L_, LUA_REGISTRYINDEX);                // pops the value
    } else {
      lua_pop(L_, 1);
    }
  });
  if (got_type != LUA_TTABLE) {
    std::string msg = "global '";
    msg += name;
    msg += "' is not a table (got ";
    msg += lua_typename(L_, got_type);
    msg += ')';
    return msg;
  }
  return ref;
}

namespace {

// Human-readable form of a table key, for error messages only.
std::string DescribeTableKey(lua_State* L, const TableKey& key) {
  if (const auto* text = std::get_if<std::string>(&key)) return *text;
  if (const auto* flag = std::get_if<bool>(&key)) return *flag ? "true" : "false";
  // A number, as Lua writes it.
  std::array<char, LUA_N2SBUFFSZ> text{};
  if (lua_checkstack(L, 1)) {
    if (const auto* integer = std::get_if<int64_t>(&key)) {
      lua_pushinteger(L, static_cast<lua_Integer>(*integer));
    } else {
      lua_pushnumber(L, static_cast<lua_Number>(std::get<double>(key)));
    }
    (void)lua_numbertocstring(L, -1, text.data());
    lua_pop(L, 1);
  }
  return text.data();
}

} // namespace

std::variant<int, std::string> LuaRuntime::GetTableFieldRef(
    const int registry_ref, const TableKey& key) const {
  // Same shape as GetGlobalRef, one level down: the read and the ref happen in
  // one protected frame, so a raising __index (M4) and an OOM in the
  // lua_gettable/luaL_ref allocation (M5) both surface as caught errors rather
  // than a panic. The message is built after the frame unwinds, so no
  // std::string local is live across a possible longjmp (N2).
  int ref = LUA_NOREF;
  int got_type = LUA_TNIL;
  RunProtected([&]() {
    lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);  // table
    PushTableKey(L_, key);                             // key
    lua_gettable(L_, -2);                              // may trigger __index
    lua_remove(L_, -2);                                // drop the table
    got_type = lua_type(L_, -1);
    if (got_type == LUA_TTABLE) {
      ref = luaL_ref(L_, LUA_REGISTRYINDEX);           // pops the value
    } else {
      lua_pop(L_, 1);
    }
  });
  if (got_type != LUA_TTABLE) {
    std::string msg = "field '";
    msg += DescribeTableKey(L_, key);
    msg += "' is not a table (got ";
    msg += lua_typename(L_, got_type);
    msg += ')';
    return msg;
  }
  return ref;
}

std::vector<LuaPtr> LuaRuntime::TableKeys(const int registry_ref) const {
  const StackGuard guard(L_);
  std::vector<LuaPtr> result;

  lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);
  if (!lua_istable(L_, -1)) {
    return result;
  }

  // Snapshot first, convert after — ProtectedTableKeysCollect states why, and
  // it is load-bearing here in a second way: this snapshot is what lets the JS
  // iterator be lazy in its *values* without ever holding a lua_next cursor
  // across a return into JavaScript.
  lua_pushcfunction(L_, ProtectedTableKeysCollect);
  lua_pushvalue(L_, -2);     // the table
  ProtectedTableCall(1, 1);  // -> flat array k1,k2,...

  const auto n = static_cast<int>(lua_rawlen(L_, -1));
  result.reserve(static_cast<size_t>(n));
  for (int i = 1; i <= n; ++i) {
    lua_rawgeti(L_, -1, i);
    result.push_back(KeyAtTop(L_));
    lua_pop(L_, 1);
  }
  return result;
}

bool LuaRuntime::SurvivesAsText(const std::string& bytes) { return KeySurvivesCrossing(bytes); }

std::vector<std::pair<LuaPtr, LuaPtr>> LuaRuntime::TablePairs(
    const int registry_ref, ConversionTally* carried) const {
  const StackGuard guard(L_);
  const ExecutionScope exec(this);  // one budget for the whole list
  const ConversionMeter meter(this, carried);
  std::vector<std::pair<LuaPtr, LuaPtr>> result;

  lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);
  if (!lua_istable(L_, -1)) {
    return result;
  }

  // Snapshot the traversal into a flat Lua array first, then convert (CR-15 F2).
  // The old form ran ToLuaValueProtected — a lua_pcall, therefore an allocation,
  // therefore a possible GC step and a possible __gc finalizer — with a live
  // lua_next cursor into the user's table. A finalizer that re-enters the host
  // and adds a key to that table makes lua_next undefined; driven, a 200-entry
  // table returned 2682 entries. TableIPairs below already collects first for
  // the neighbouring reason, and ProtectedTablePairsCollect states the rule.
  lua_pushcfunction(L_, ProtectedTablePairsCollect);
  lua_pushvalue(L_, -2);     // the table
  // `carried` is what sets a `Map` being built apart from handle.pairs().
  lua_pushboolean(L_, carried != nullptr && config_.strict_conversion ? 1 : 0);
  ProtectedTableCall(2, 1);  // -> flat array k1,v1,k2,v2,...

  const auto n = static_cast<int>(lua_rawlen(L_, -1));
  result.reserve(static_cast<size_t>(n) / 2);
  for (int i = 1; i + 1 <= n; i += 2) {
    lua_rawgeti(L_, -1, i);  // key
    // Many tables can share one long key, as they can one long value. The entry
    // is charged for its value: a list has no keys in Lua's memory, and charging
    // for them as well refused an ordinary one.
    if (lua_type(L_, -1) == LUA_TSTRING) ChargeConversion(StringBytes(lua_rawlen(L_, -1)));
    LuaPtr key = KeyAtTop(L_);
    lua_pop(L_, 1);

    lua_rawgeti(L_, -1, i + 1);  // value
    LuaPtr value = ConvertProtected(L_, -1);
    lua_pop(L_, 1);

    result.emplace_back(std::move(key), std::move(value));
  }

  return result;
}

std::vector<std::pair<int64_t, LuaPtr>> LuaRuntime::TableIPairs(int registry_ref) const {
  const StackGuard guard(L_);
  const ExecutionScope exec(this);  // one budget for the whole list
  const ConversionMeter meter(this);
  std::vector<std::pair<int64_t, LuaPtr>> result;

  // Collect the dense-sequence values into a plain Lua array under protection
  // (lua_geti can trigger __index), then convert that array to C++ afterwards so
  // no C++ locals are live across a potential metamethod raise.
  lua_pushcfunction(L_, ProtectedTableICollect);
  lua_rawgeti(L_, LUA_REGISTRYINDEX, registry_ref);
  if (!lua_istable(L_, -1)) {
    return result;  // StackGuard drops the function + non-table value
  }
  ProtectedTableCall(1, 1);  // -> array of values

  const int n = static_cast<int>(lua_rawlen(L_, -1));
  result.reserve(n);
  for (int i = 1; i <= n; ++i) {
    lua_rawgeti(L_, -1, i);
    result.emplace_back(i, ConvertProtected(L_, -1));
    lua_pop(L_, 1);
  }
  return result;
}

void LuaRuntime::ReleaseTableRef(int registry_ref) {
  if (registry_ref != LUA_NOREF && registry_ref != LUA_REFNIL) {
    // Route through the deferral queue so a caller invoking this while a worker
    // owns the state doesn't mutate the registry concurrently (H9c) (L5).
    UnrefOrDefer(registry_ref);
  }
}

// --- Environment tables ---

int LuaRuntime::CreateEnvironment(const std::vector<std::string>& whitelist,
                                  const bool inherit) const {
  // One protected frame covers the whole build: the table and metatable
  // allocations can hit an exhausted maxMemory (M5), and the whitelist lookups
  // go through lua_gettable, which can fire a hostile __index on _G (M4).
  // Either way the pcall unwinds the half-built table, so no StackGuard is
  // needed — nothing is committed until luaL_ref succeeds.
  int ref = LUA_NOREF;
  RunProtected([&]() {
    lua_createtable(L_, 0, static_cast<int>(whitelist.size()));  // [env]
    lua_rawgeti(L_, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);        // [env, _G]

    for (const auto& name : whitelist) {
      lua_pushlstring(L_, name.data(), name.size());  // [env, _G, key]
      lua_pushvalue(L_, -1);                          // [env, _G, key, key]
      lua_gettable(L_, -3);                           // [env, _G, key, _G[key]]
      // rawset: the environment has no metatable yet, so this is only about not
      // paying for a lookup that cannot fire anything. A nil value (an unset
      // global) stores nothing, which is exactly the intent.
      lua_rawset(L_, -4);                             // env[key] = value
    }

    if (inherit) {
      lua_createtable(L_, 0, 1);      // [env, _G, mt]
      lua_pushvalue(L_, -2);          // [env, _G, mt, _G]
      lua_setfield(L_, -2, "__index");
      lua_setmetatable(L_, -3);       // setmetatable(env, mt) -> [env, _G]
    }

    lua_pop(L_, 1);                              // [env]
    ref = luaL_ref(L_, LUA_REGISTRYINDEX);       // pops env
  });
  return ref;
}

ScriptResult LuaRuntime::ExecuteScriptInEnvironment(const int env_ref,
                                                    const std::string& script,
                                                    const std::string& chunk_name) const {
  if (env_ref == LUA_NOREF || env_ref == LUA_REFNIL) {
    return std::string("invalid environment reference");
  }

  last_error_value_.reset();

  // Size-aware load so scripts with embedded NULs aren't silently truncated
  // (mirrors ExecuteScript, chunk name and the load's ExecutionScope included —
  // the parse allocates and so can run a __gc finalizer, CR-10 F1).
  int load_status = LUA_OK;
  {
    const ExecutionScope exec(this);
    load_status = luaL_loadbuffer(L_, script.data(), script.size(),
                                 chunk_name.empty() ? script.c_str() : chunk_name.c_str());
  }
  if (load_status != LUA_OK) {
    std::string error = CaptureError(L_);
    lua_pop(L_, 1);
    return error;
  }

  lua_rawgeti(L_, LUA_REGISTRYINDEX, env_ref);  // [chunk, env]
  if (!lua_istable(L_, -1)) {
    lua_pop(L_, 2);
    return std::string("environment reference is not a table");
  }
  // Upvalue 1 of a Lua chunk is always _ENV. lua_setupvalue pops the value on
  // success and pops *nothing* when the index is out of range, so the failure
  // branch drops both slots itself.
  if (lua_setupvalue(L_, -2, 1) == nullptr) {
    lua_pop(L_, 2);
    return std::string("chunk has no _ENV upvalue");
  }

  return CallAndCollect(0);
}

// --- Coroutine support ---

std::variant<LuaThreadRef, std::string> LuaRuntime::CreateCoroutine(const LuaFunctionRef& func_ref) const {
  // Build and anchor the thread inside a protected frame so an OOM under
  // maxMemory in lua_newthread/luaL_ref throws instead of aborting (M3).
  lua_State* thread = nullptr;
  int thread_ref = LUA_NOREF;
  try {
    RunProtected([&]() {
      thread = lua_newthread(L_);                     // [thread]
      thread_ref = luaL_ref(L_, LUA_REGISTRYINDEX);    // anchors it (pops thread)
      lua_rawgeti(L_, LUA_REGISTRYINDEX, func_ref.ref);  // push the function
      lua_xmove(L_, thread, 1);                        // move it onto the thread
    });
  } catch (const std::exception& e) {
    return std::string(FailureText(e));
  }
  if (!thread) {
    return std::string("Failed to create coroutine thread");
  }

  return LuaThreadRef(thread_ref, L_, thread);
}

namespace {
// True while `thread` has live frames: it is executing, or it is waiting on a
// coroutine it resumed. The same test Lua's own coroutine.status uses —
// lua_status alone says LUA_OK for a thread that has not started, one that has
// finished, and one that is running right now.
bool HasLiveFrames(lua_State* thread) {
  lua_Debug ar;
  return lua_status(thread) == LUA_OK && lua_getstack(thread, 0, &ar) != 0;
}

constexpr const char* kCannotResumeRunning = "cannot resume non-suspended coroutine";
}  // namespace

// Anchors a coroutine on the main state's stack for the length of a resume or a
// close; the caller's StackGuard on L_ drops it. The registry slot is not
// enough: a host function called from inside the coroutine can release() it,
// and a collection after that freed the thread whose frames were still on the
// C stack. Allocates nothing unless the stack has to grow, which
// lua_checkstack reports rather than raises.
bool LuaRuntime::AnchorThread(const LuaThreadRef& thread_ref) const {
  if (!lua_checkstack(L_, 1)) return false;
  lua_rawgeti(L_, LUA_REGISTRYINDEX, thread_ref.ref);
  return true;
}

std::optional<std::string> LuaRuntime::CloseCoroutine(const LuaThreadRef& thread_ref) const {
  if (!thread_ref.thread) return std::string("Invalid coroutine thread");

  // Idempotent by design (see the header): a thread that already finished
  // normally has nothing left to close, and a caller closing defensively should
  // not have to ask first. `lua_closethread` is safe on such a thread, but
  // answering here keeps the no-op free of an ExecutionScope and a stack reset.
  //
  // Copied out: a __close handler can reach the host, which can release() this
  // very ref and null its `thread`.
  lua_State* const thread = thread_ref.thread;
  // Closing a thread resets its call stack, so one with live frames would have
  // them pulled out from under the C function that is still returning through
  // them. Lua's own coroutine.close refuses both cases. Thrown rather than
  // returned because a returned message means "closed, and a __close raised".
  if (HasLiveFrames(thread)) {
    throw std::runtime_error("cannot close a running coroutine");
  }
  if (lua_status(thread) == LUA_OK && lua_gettop(thread) == 0) return std::nullopt;

  // A __close handler is ordinary Lua and can reach a host callback, so this is
  // an executing frame like a resume — same bracketing, same reason (CR-9 F1),
  // and it starts a fresh instruction/wall-clock budget so a __close that loops
  // is bounded by the same limits the rest of the API is.
  const StackGuard anchor(L_);
  if (!AnchorThread(thread_ref)) {
    throw std::runtime_error("Lua stack overflow while closing a coroutine");
  }
  {
    const ExecutionScope exec(this);
    if (!CloseThreadRaised(thread) &&
        RaiseSwallowedStop(thread, LUA_OK, 0, 0) == LUA_OK) {
      return std::nullopt;
    }
  }

  // On failure the error object is on the coroutine's stack. Reuse the shared
  // extraction so a table/object error gets the same __tostring treatment it
  // would anywhere else, rather than a bare "(error object is a ...)".
  std::string message = CaptureError(thread);
  lua_settop(thread, 0);
  return message;
}

CoroutineResult LuaRuntime::ResumeCoroutine(const LuaThreadRef& thread_ref,
                                             const std::vector<LuaPtr>& args) const {
  CoroutineResult result;

  if (!thread_ref.thread) {
    result.status = CoroutineStatus::Dead;
    result.error = "Invalid coroutine thread";
    return result;
  }

  // Copied out: a host function the coroutine calls can release() this very
  // ref, which nulls its `thread`.
  lua_State* const thread = thread_ref.thread;

  // Check if coroutine is already dead
  const int status = lua_status(thread);
  if (status != LUA_OK && status != LUA_YIELD) {
    result.status = CoroutineStatus::Dead;
    result.error = "Coroutine is dead";
    return result;
  }

  // Executing already, or waiting on a coroutine it resumed. lua_resume refuses
  // this too, but by building its message on the running thread's own stack.
  // Ahead of the finished check, which an empty running frame also satisfies.
  if (HasLiveFrames(thread)) {
    result.status = CoroutineStatus::Running;
    result.error = kCannotResumeRunning;
    return result;
  }

  // Also check if it's finished (stack is empty and status is OK)
  if (status == LUA_OK && lua_gettop(thread) == 0) {
    result.status = CoroutineStatus::Dead;
    result.error = "Coroutine has finished";
    return result;
  }

  // Every refusal from here to the resume leaves the coroutine where it was, so
  // it is still suspended and the caller may resume it again.
  result.status = CoroutineStatus::Suspended;

  const StackGuard anchor(L_);
  if (!AnchorThread(thread_ref)) {
    result.error = "stack overflow: cannot enter the coroutine";
    return result;
  }

  // Push arguments onto the coroutine's stack. Bracketed for the same reason as
  // CallFunction's staging: the pushes allocate, and an allocation can run a
  // __gc finalizer that re-enters the host (CR-11 F3).
  {
    const ExecutionScope exec(this);
    if (!lua_checkstack(thread, static_cast<int>(args.size()) + LUA_MINSTACK)) {
      result.error = "stack overflow: too many coroutine arguments";
      return result;
    }
    try {
      StageResumeValues(thread, args);
    } catch (const std::exception& e) {
      std::string msg = "Error converting coroutine arguments: ";
      msg += FailureText(e);
      result.error = msg;
      return result;
    }
  }

  // Resume the coroutine. The scope marks the state as executing (CR-9 F1) and,
  // at the outermost entry, starts a fresh instruction + wall-clock budget for
  // this step (CR-9 F2). Scoped tightly around the resume so the result
  // conversion below runs at the depth it would otherwise have.
  int nresults = 0;
  int resume_status = LUA_OK;
  {
    const ExecutionScope exec(this);
    resume_status =
      lua_resume(thread, L_, static_cast<int>(args.size()), &nresults);
    resume_status = RaiseSwallowedStop(thread, resume_status, 0, 0);
    if (resume_status > LUA_YIELD) RestoreStopError(thread);
  }

  if (resume_status == LUA_YIELD) {
    result.status = CoroutineStatus::Suspended;
    // Collect yielded values
    try {
      CollectValues(thread, 1, nresults, result.values);
    } catch (const std::exception& e) {
      // The values are lost, the coroutine is not: it yielded, and can go on.
      result.values.clear();
      lua_pop(thread, nresults);
      result.error = FailureText(e);
      return result;
    }
    lua_pop(thread, nresults);
  } else if (resume_status == LUA_OK) {
    result.status = CoroutineStatus::Dead;
    // Collect return values
    try {
      CollectValues(thread, 1, nresults, result.values);
    } catch (const std::exception& e) {
      result.values.clear();
      lua_pop(thread, nresults);
      result.error = FailureText(e);
      return result;
    }
    lua_pop(thread, nresults);
  } else {
    result.status = CoroutineStatus::Dead;
    // Use CaptureError: the error object may be a table (e.g. error({code=1}) or
    // a structured JS-error) for which lua_tostring returns NULL — constructing a
    // std::string from NULL is undefined behavior. This also records the
    // structured value for JS-error reconstruction, matching the other paths.
    // The error stays on the dead thread's stack: closing it needs it. A thread
    // that is not dead was refused before it ran, for want of C stack, or had
    // returned past the error that was to stop it and has nothing left.
    result.error = CaptureError(thread);
    if (lua_status(thread) <= LUA_YIELD) {
      lua_pop(thread, 1);
      result.status = GetCoroutineStatus(thread_ref);
    }
  }

  return result;
}

// Reports Suspended or Dead only. CoroutineStatus::Running is never returned:
// with the single-threaded driver a coroutine is never observed mid-execution
// from here (a resume runs to its next yield or completion before returning).
CoroutineStatus LuaRuntime::GetCoroutineStatus(const LuaThreadRef& thread_ref) {
  if (!thread_ref.thread) {
    return CoroutineStatus::Dead;
  }

  const int status = lua_status(thread_ref.thread);
  if (status == LUA_YIELD) {
    return CoroutineStatus::Suspended;
  }
  if (HasLiveFrames(thread_ref.thread)) return CoroutineStatus::Running;
  if (status == LUA_OK) {
    // Check if coroutine has any code to run
    if (lua_gettop(thread_ref.thread) == 0) {
      return CoroutineStatus::Dead;
    }
    return CoroutineStatus::Suspended;
  }
  return CoroutineStatus::Dead;
}

// --- Coroutine-driven async execution ---

void LuaRuntime::SetAwaitDriverMode(bool enabled) { await_driver_mode_ = enabled; }
bool LuaRuntime::IsAwaitDriverMode() const { return await_driver_mode_; }
void LuaRuntime::SetAwaitDriverThread(lua_State* thread) { await_driver_thread_ = thread; }
void LuaRuntime::RequestAwaitYield() { await_pending_ = true; }
void LuaRuntime::RequestCancel() { cancel_requested_ = true; }
bool LuaRuntime::IsCancelRequested() const { return cancel_requested_; }
void LuaRuntime::ClearCancel() { cancel_requested_ = false; }

std::variant<LuaThreadRef, std::string> LuaRuntime::CreateCoroutineFromScript(
    const std::string& script, const std::string& chunk_name) const {
  const StackGuard guard(L_);

  // Load the script chunk as a function on the main stack (size-aware so
  // embedded NULs aren't truncated). Bracketed for the same reason as
  // ExecuteScript's load: parsing allocates, so a GC step here can run a __gc
  // finalizer that re-enters the host — and execute_async reaches this before
  // it sets is_busy_, so nothing else was guarding it (CR-10 F1).
  int load_status = LUA_OK;
  {
    const ExecutionScope exec(this);
    load_status = luaL_loadbuffer(L_, script.data(), script.size(),
                                 chunk_name.empty() ? script.c_str() : chunk_name.c_str());
  }
  if (load_status != LUA_OK) {
    // Not one of the four barriers CR-18 F1 swept, and the difference is worth
    // stating rather than leaving a reader to re-derive it (CR-19 F5a): a
    // `luaL_loadbuffer` failure always leaves a *string* — a syntax-error
    // message, or "not enough memory" — so there is always a text here. The
    // barriers' fallbacks were reachable because a thrown JS error is staged as a *table*, which only
    // happens once user code is running, which loading is not.
    return TextAt(L_, -1);
  }
  // Stack: [chunk]. Create + anchor the thread inside a protected frame so an OOM
  // in lua_newthread / luaL_ref throws instead of aborting (M5). These run in the
  // pcall frame (above the chunk), so they don't touch the chunk left below.
  lua_State* thread = nullptr;
  int thread_ref = LUA_NOREF;
  RunProtected([&]() {
    thread = lua_newthread(L_);
    thread_ref = luaL_ref(L_, LUA_REGISTRYINDEX);  // pops the thread, anchors it
  });
  if (!thread) {
    return std::string("Failed to create coroutine thread");
  }
  // Stack: [chunk] again (pcall restored it). Move the chunk onto the thread.
  lua_xmove(L_, thread, 1);

  return LuaThreadRef(thread_ref, L_, thread);
}

// Continuation resumed after a host call suspended to await a JS promise. The
// call's own arguments are the first `ctx` slots; what is above them is what it
// was resumed with. From the async driver that is one value: the resolved one,
// or the rejection to raise.
//
// The driver is not the only thing that can resume it. cancel() leaves a
// resume_async coroutine suspended in here, and resume() may then pass it any
// number of values, or none. Those are the call's results, as they would be a
// coroutine.yield's.
int LuaRuntime::AsyncContinuation(lua_State* L, int /*status*/, const lua_KContext ctx) {
  lua_getfield(L, LUA_REGISTRYINDEX, kRuntimeRegistryKey);
  auto* runtime = static_cast<LuaRuntime*>(lua_touserdata(L, -1));
  lua_pop(L, 1);

  // Consumed, not just read: the flag belongs to the resume that set it.
  if (runtime && runtime->await_is_error_) {
    runtime->await_is_error_ = false;
    return lua_error(L);  // the rejection is on top of the stack
  }
  return lua_gettop(L) - static_cast<int>(ctx);
}

// Replaces the error object on top of `L`, a thread that has just failed, with
// the report MessageHandler makes of it: exactly what the three `lua_pcall`
// doors get (CR-21 F1).
//
// `lua_resume` has no message-handler slot, so this path used to traceback
// *string* errors only and hand everything else straight to
// ErrorValueToString — which stringifies a table to its address, and made
// `execute_async` the one door reporting a bare `table: 0x...` for
// `error({code=7})`. **Running the same handler rather than mirroring its rule
// is the point**: a mirror is what left this short.
//
// It runs under its own `lua_pcall` because that is the environment it was
// written for: it calls `__tostring`, which is user Lua, and a raising
// `__tostring` reaching this otherwise-unprotected frame would panic the state.
// The caller holds an ExecutionScope: the traceback and the metamethod
// allocate, and a __gc finalizer is Lua re-entering the host (CR-12 F3).
//
// `error(nil)` is deliberately *not* converged: Lua replaces a nil error object
// with the string "<no error object>" before returning from lua_resume.
// Ledgered in tools/exec-parity/accepted.mjs with that reason.
void LuaRuntime::ReportThreadError(lua_State* L) {
  if (!lua_checkstack(L, 2)) return;
  const int err_idx = lua_gettop(L);
  lua_pushcfunction(L, MessageHandler);
  lua_pushvalue(L, err_idx);
  if (lua_pcall(L, 1, 1, 0) == LUA_OK) {
    // A copy over the raw value and a pop, not lua_settop below it: this frame
    // may own to-be-closed variables, and shrinking past one would run it here.
    lua_replace(L, err_idx);
  } else {
    // Formatting failed (OOM, or a __tostring that raised). Keep the original
    // error: a failure to describe an error must not replace it.
    lua_pop(L, 1);
  }
}

// lua_closethread, for a thread that may have died with an error. True if a
// `__close` handler raised, with its error on top of `thread`; false if none
// did, and the thread is then empty.
//
// Lua reports the thread's *own* error from here as well, and hands it to each
// handler as the second argument — which is why the resume functions leave it
// where lua_resume put it. The caller has already been told about that one.
bool LuaRuntime::CloseThreadRaised(lua_State* thread) const {
  const int died_of = lua_status(thread);
  const bool had_error = died_of > LUA_YIELD && lua_gettop(thread) > 0;
  const StackGuard guard(L_);
  // Two slots on L_ to compare in; the closing itself may need the C stack only.
  const bool comparable = had_error && lua_checkstack(L_, 2) && lua_checkstack(thread, 1);
  if (comparable) {
    lua_pushvalue(thread, -1);
    lua_xmove(thread, L_, 1);
  }
  const int status = lua_closethread(thread, L_);
  if (status == LUA_OK) return false;
  RestoreStopError(thread);
  // Out of memory is out of memory: Lua reports it with a fixed string, whatever
  // the thread's error had become by then.
  bool same = status == died_of && status == LUA_ERRMEM;
  if (!same && comparable && status == died_of && lua_checkstack(thread, 1)) {
    lua_pushvalue(thread, -1);
    lua_xmove(thread, L_, 1);
    same = lua_rawequal(L_, -1, -2) != 0;
  }
  if (same) lua_settop(thread, 0);
  return !same;
}

// The message for the error `thread` just died of, recorded as the last error.
//
// `close` is for a run that owns its thread (execute_async, call_async). It
// ends here, so its to-be-closed variables are closed as a pcall would close
// them: with the reported error as their argument, and with an error of their
// own taking its place. A resume_async coroutine is the caller's, and dies
// unclosed, as it does under coroutine.resume; close() finishes it.
std::string LuaRuntime::AsyncStepError(lua_State* thread, const bool close) const {
  if (!close) {
    // The report on a copy, so that the raw error stays for close().
    if (!lua_checkstack(thread, 1)) return CaptureError(thread);
    lua_pushvalue(thread, -1);
    ReportThreadError(thread);
    std::string message = CaptureError(thread);
    // Not dead: refused before it ran, for want of C stack. Nothing to keep.
    lua_pop(thread, lua_status(thread) <= LUA_YIELD ? 2 : 1);
    return message;
  }
  ReportThreadError(thread);
  std::string message = CaptureError(thread);
  if (CloseThreadRaised(thread)) {
    ReportThreadError(thread);
    message = CaptureError(thread);
    lua_settop(thread, 0);
  }
  return message;
}

AsyncStepResult LuaRuntime::ResumeAsyncStep(const LuaThreadRef& thread_ref,
    const std::vector<LuaPtr>& args, const bool arg_is_error, const char* arg_role,
    const bool close_on_error) {
  AsyncStepResult result;

  if (!thread_ref.thread) {
    result.state = AsyncStepResult::State::Error;
    result.error = "invalid coroutine thread";
    return result;
  }

  lua_State* const thread = thread_ref.thread;  // copied out, as ResumeCoroutine

  // Don't resume a coroutine that has already finished or errored; resuming a
  // dead thread corrupts it. (The binding state machine should never do this,
  // but the core API must not depend on its caller for validity.)
  const int thread_status = lua_status(thread);
  if (thread_status != LUA_OK && thread_status != LUA_YIELD) {
    result.state = AsyncStepResult::State::Error;
    result.error = "cannot resume a dead coroutine";
    return result;
  }
  // Its frames are live — a host function inside it asked to drive it. Refused
  // before the resume because the error path below empties the thread's stack.
  if (HasLiveFrames(thread)) {
    result.state = AsyncStepResult::State::Error;
    result.error = kCannotResumeRunning;
    return result;
  }

  // A finished coroutine has status LUA_OK with an empty stack (exactly the
  // state this function leaves behind via lua_settop(co, 0)). Resuming it would
  // call below the stack base — reject it like ResumeCoroutine does.
  if (thread_status == LUA_OK && lua_gettop(thread) == 0) {
    result.state = AsyncStepResult::State::Error;
    result.error = "cannot resume a finished coroutine";
    return result;
  }

  const StackGuard anchor(L_);
  if (!AnchorThread(thread_ref)) {
    result.state = AsyncStepResult::State::Error;
    result.error = "stack overflow: cannot enter the coroutine";
    return result;
  }

  last_error_value_.reset();
  await_yield_issued_ = false;

  // See CallFunction / ResumeCoroutine: staging the resume values allocates, so
  // it is bracketed too. This one had no binding-side guard at all either — the
  // async driver reaches it from DriveAsync, which opens no CallScope
  // (CR-11 F3).
  {
    const ExecutionScope exec(this);
    if (!lua_checkstack(thread, static_cast<int>(args.size()) + LUA_MINSTACK)) {
      result.state = AsyncStepResult::State::Error;
      result.error = "stack overflow: too many resume values";
      return result;
    }
    try {
      StageResumeValues(thread, args);
    } catch (const std::exception& e) {
      result.state = AsyncStepResult::State::Error;
      std::string msg = "Error converting ";
      msg += arg_role;  // "argument" on call_async's first step; see the header
      msg += ": ";
      msg += FailureText(e);
      result.error = msg;
      return result;
    }
  }

  // Marks the state as executing (CR-9 F1) and, at the outermost entry, starts
  // a fresh instruction + wall-clock budget for this resume step (CR-9 F2).
  // Time spent suspended awaiting a JS promise therefore does not count against
  // the timeout — it bounds Lua compute per step, not the round trip.
  int nresults = 0;
  int status = LUA_OK;
  {
    const ExecutionScope exec(this);
    await_is_error_ = arg_is_error;
    status = lua_resume(thread, L_,
                        static_cast<int>(args.size()), &nresults);
    await_is_error_ = false;
    status = RaiseSwallowedStop(thread, status, 0, 0);
    if (status > LUA_YIELD) {
      RestoreStopError(thread);
      // Inside the same scope, and so on the same budget: a `__close` handler
      // is part of the run that failed.
      result.error = AsyncStepError(thread, close_on_error);
    }
  }

  if (status == LUA_YIELD) {
    // Two different yields arrive here and the core cannot tell them apart:
    // the host bridge's `lua_yieldk` for an awaited Promise (which yields no
    // values), and a plain `coroutine.yield` from the script (which may yield
    // several). Only the *binding* knows which — it holds the pending promise —
    // so the values are collected rather than discarded and the caller decides.
    //
    // They used to be dropped, which was harmless while execute_async was the
    // only driver and treated a plain yield as an error. resume_async (P1b)
    // resolves a plain yield as a normal suspension, and needs the values.
    try {
      CollectValues(thread, 1, nresults, result.values);
    } catch (const std::exception& e) {
      result.values.clear();
      lua_pop(thread, nresults);
      result.state = AsyncStepResult::State::Error;
      result.error = FailureText(e);
      return result;
    }
    if (nresults > 0) lua_pop(thread, nresults);
    result.state = AsyncStepResult::State::Awaiting;
    result.awaited = await_yield_issued_;
  } else if (status == LUA_OK) {
    try {
      CollectValues(thread, 1, nresults, result.values);
    } catch (const std::exception& e) {
      result.values.clear();
      lua_settop(thread, 0);
      result.state = AsyncStepResult::State::Error;
      result.error = FailureText(e);
      return result;
    }
    lua_settop(thread, 0);
    result.state = AsyncStepResult::State::Finished;
  } else {
    result.state = AsyncStepResult::State::Error;
  }

  return result;
}

} // namespace lua_core
