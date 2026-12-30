import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import vm from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import lua_native, { observed } from '../../tools/target.mjs';
import { childEnv } from '../../tools/sanitizer-env.mjs';
import { notRunOn, testKey } from '../../tools/wasm-ledger.mjs';

/** This spec is an ES module: derive paths from import.meta.url, never CJS
 *  __dirname, and never URL.pathname (which yields "/C:/..." on Windows). */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Load all standard libraries (opt-in since bare state is the default) */
const ALL_LIBS = { libraries: 'all' as const };

/** The null device, named per platform: `NUL` on Windows, `/dev/null` elsewhere.
 *  Tests that need a *Lua-created userdata* open it with `io.open` — the file is
 *  incidental, the handle is the point — so it has to be a path that exists on
 *  the platform running the suite. `/dev/null` does not on Windows, where
 *  `io.open` then returns nil and the test reads a non-handle. */
const NULL_DEVICE = os.platform() === 'win32' ? 'NUL' : '/dev/null';

/**
 * Process-global leak guard (NEXT-STEPS A2).
 *
 * A test that patches shared state and forgets to restore it corrupts every
 * test after it, and in a single-file suite this size that is the whole run.
 * It has happened: CR-15 F5 patched `Symbol.hasInstance` on the `SharedTable`
 * constructor and never restored it, so `AsSharedTable`'s filter accepted every
 * object for the remainder of the run. It stayed latent for **five passes**
 * because that test happened to be the last one to construct a shared context —
 * the leak was real from the moment it landed and simply had nothing after it
 * to break.
 *
 * CR-20 restored it in a `finally`. This asserts the restoration rather than
 * trusting it, and — the point of a suite-level check — it also covers the
 * *next* test to try the same trick, which is the one nobody has written yet.
 *
 * The constructor is reachable exactly the way user code reaches it, which is
 * the same route CR-15 F5 used to defeat the filter in the first place.
 */
const SHARED_TABLE_CTOR = Object.getPrototypeOf(
  (lua_native as any).createSharedTable({}),
).constructor;

afterEach(() => {
  expect(
    Object.getOwnPropertyDescriptor(SHARED_TABLE_CTOR, Symbol.hasInstance),
    'a test patched Symbol.hasInstance on the SharedTable constructor and did not '
    + 'restore it — this is process-global and silently corrupts every later test '
    + '(CR-15 F5 / CR-20 F5). Restore it in a `finally`.',
  ).toBeUndefined();
});

/**
 * Tests that cannot be *run* on the binding under test.
 *
 * Empty on the native target, where this hook does nothing. On the WASM
 * target (`LUA_NATIVE_TARGET=wasm`) three tests start `while true do end`
 * through a deferred door and cancel it from a timer; there the script has the
 * only thread, so the timer never fires and each test would hold the run for
 * a minute before failing (`docs/reviews/WASM-TARGET-PLAN.md` D3).
 *
 * The list is not kept here. It is `tools/wasm-ledger.mjs`'s `not-run`
 * entries, each with its reason, and `npm run verify-wasm` requires that the
 * tests skipped are exactly those — a test skipped here for any other reason
 * is a red run there. Every other difference on that target is left to fail,
 * and is judged against the same ledger.
 */
const NOT_RUN_HERE = notRunOn(observed);

beforeEach((ctx) => {
  if (NOT_RUN_HERE.size === 0) return;
  const chain: string[] = [];
  for (let s = ctx.task.suite; s && s !== ctx.task.file; s = s.suite) chain.unshift(s.name);
  const why = NOT_RUN_HERE.get(testKey(chain, ctx.task.name));
  if (why) ctx.skip(why);
});

describe('lua-native Node adapter', () => {
  // ============================================
  // BASIC FUNCTIONALITY
  // ============================================
  describe('basic functionality', () => {
    it('creates a Lua context with no arguments (bare state)', () => {
      const lua = new lua_native.init();
      const result = lua.execute_script('return 1 + 2');
      expect(result).toBe(3);
    });

    it('creates a Lua context with options only (no callbacks)', () => {
      const lua = new lua_native.init(undefined, ALL_LIBS);
      const result = lua.execute_script('return math.floor(3.7)');
      expect(result).toBe(3);
    });

    it('creates a Lua context and returns a number', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script('return 42');
      expect(result).toBe(42);
    });

    it('calls a JS function from Lua', () => {
      const lua = new lua_native.init({
        add: (...args) => {
          if (typeof args[0] === 'number' && typeof args[1] === 'number') {
            return args[0] + args[1];
          }
          throw new Error('add expects two numbers');
        }
      }, ALL_LIBS);
      const result = lua.execute_script('return add(2, 3)');
      expect(result).toBe(5);
    });

    it('modify JS variable from Lua', () => {
      let b = 42;
      const lua = new lua_native.init({
        setVar: (...args) => {
          if (typeof args[0] === 'number') {
            b = args[0];
          } else {
            throw new Error('setVar expects a number');
          }
        }
      }, ALL_LIBS);
      lua.execute_script('setVar(1999)');
      expect(b).toBe(1999);
    });

    it('sets globals and uses them in Lua', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('x', 7);
      lua.set_global('times2', (...args) => {
        if (typeof args[0] === 'number') {
          return args[0] * 2;
        }
        throw new Error('times2 expects a number');
      });
      lua.set_global('table', { a: 1, b: 42, c: "Hello,World!" })
      const result = lua.execute_script('return x, times2(x), table.b, table.c');
      if (!Array.isArray(result)) {
        throw new Error('Expected result to be an array');
      }
      const [a, b, c, d] = result;
      expect(a).toBe(7);
      expect(b).toBe(14);
      expect(c).toBe(42);
      expect(d).toBe("Hello,World!");
    });

    it('returns nested table structures to JS', () => {
      const lua = new lua_native.init({
        greet: (...args) => {
          if (typeof args[0] === 'string') {
            return `Hello, ${args[0]}!`;
          }
          throw new Error('greet expects a string');
        }
      }, ALL_LIBS);
      const result = lua.execute_script(`
        local t = {
          numbers = {1, 2, 3},
          flags = { on = true, off = false },
          msg = greet('World')
        }
        return t
      `);
      expect(result).toBeTypeOf('object');
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('Expected result to be a table object');
      }
      expect(result.msg).toBe('Hello, World!');
      const flags = result.flags;
      if (flags === null || typeof flags !== 'object' || Array.isArray(flags)) {
        throw new Error('Expected flags to be a table object');
      }
      expect(flags.on).toBe(true);
      expect(flags.off).toBe(false);
      expect(Array.isArray(result.numbers)).toBe(true);
      expect(result.numbers).toEqual([1, 2, 3]);
    });

    it('returns multiple values from script', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script('return 1, "hello", true');
      if (!Array.isArray(result)) {
        throw new Error('Expected result to be an array');
      }
      const [a, b, c] = result;
      expect(a).toBe(1);
      expect(b).toBe("hello");
      expect(c).toBe(true);
    });

    it('returns undefined when script returns nothing', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script('local x = 1');
      expect(result).toBeUndefined();
    });
  });

  // ============================================
  // DATA TYPE EDGE CASES
  // ============================================
  describe('data type edge cases', () => {
    describe('strings', () => {
      it('handles empty string', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = lua.execute_script('return ""');
        expect(result).toBe('');
      });

      it('handles very long strings', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const longStr = 'a'.repeat(10000);
        lua.set_global('longStr', longStr);
        const result = lua.execute_script('return longStr');
        expect(result).toBe(longStr);
        if (typeof result !== 'string') {
          throw new Error('Expected result to be a string');
        }
        expect(result.length).toBe(10000);
      });

      it('handles unicode characters', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const unicode = '你好世界 🌍 émojis';
        lua.set_global('unicode', unicode);
        const result = lua.execute_script('return unicode');
        expect(result).toBe(unicode);
      });

      it('handles strings with special characters', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const special = 'line1\nline2\ttab\\backslash"quote';
        lua.set_global('special', special);
        const result = lua.execute_script('return special');
        expect(result).toBe(special);
      });

      it('handles null bytes in strings', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = lua.execute_script('return "hello\\0world"');
        expect(result).toBe('hello\0world');
      });
    });

    describe('numbers', () => {
      it('handles zero', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return 0')).toBe(0);
      });

      it('handles negative numbers', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return -42')).toBe(-42);
        expect(lua.execute_script('return -3.14')).toBeCloseTo(-3.14);
      });

      it('handles large integers', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const big = lua.execute_script('return 9007199254740991');  // MAX_SAFE_INTEGER
        expect(big).toBe(9007199254740991);
      });

      it('handles floating point numbers', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return 3.14159265359')).toBeCloseTo(3.14159265359);
        expect(lua.execute_script('return 0.1 + 0.2')).toBeCloseTo(0.3);
      });

      it('handles very small numbers', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const tiny = lua.execute_script('return 0.0000000001');
        expect(tiny).toBeCloseTo(0.0000000001);
      });

      it('handles infinity', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const inf = lua.execute_script('return math.huge');
        expect(inf).toBe(Infinity);
      });

      it('handles negative infinity', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const negInf = lua.execute_script('return -math.huge');
        expect(negInf).toBe(-Infinity);
      });
    });

    describe('booleans', () => {
      it('handles true', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return true')).toBe(true);
      });

      it('handles false', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return false')).toBe(false);
      });

      it('handles boolean from comparison', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return 1 > 0')).toBe(true);
        expect(lua.execute_script('return 1 < 0')).toBe(false);
      });
    });

    describe('nil/null', () => {
      it('handles nil return', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = lua.execute_script('return nil');
        expect(result).toBeNull();
      });

      it('handles nil in callback argument', () => {
        const lua = new lua_native.init({
          checkNil: (...args) => args[0] === null
        }, ALL_LIBS);
        const result = lua.execute_script('return checkNil(nil)');
        expect(result).toBe(true);
      });

      it('passes null from JS to Lua as nil', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('nullVal', null);
        const result = lua.execute_script('return nullVal == nil');
        expect(result).toBe(true);
      });
    });

    describe('arrays', () => {
      it('handles empty array', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('arr', []);
        const result = lua.execute_script('return #arr');
        expect(result).toBe(0);
      });

      it('handles array with single element', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = lua.execute_script('return {42}');
        expect(result).toEqual([42]);
      });

      it('handles large arrays', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const arr = Array.from({ length: 1000 }, (_, i) => i);
        lua.set_global('arr', arr);
        const result = lua.execute_script('return arr');
        expect(result).toEqual(arr);
      });

      it('handles nested arrays', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = lua.execute_script('return {{1, 2}, {3, 4}, {5, 6}}');
        expect(result).toEqual([[1, 2], [3, 4], [5, 6]]);
      });

      it('handles mixed type arrays', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        // Note: Lua tables don't preserve trailing nil - {1, "two", true, nil} only has 3 elements
        const result = lua.execute_script('return {1, "two", true, nil}');
        expect(result).toEqual([1, "two", true]);
      });
    });

    describe('tables/objects', () => {
      it('handles empty table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('obj', {});
        const result = lua.execute_script('return obj');
        // Empty Lua tables can't distinguish array vs object, defaults to array
        expect(result).toEqual([]);
      });

      it('handles deeply nested structures', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = lua.execute_script(`
          return {
            level1 = {
              level2 = {
                level3 = {
                  level4 = {
                    value = "deep"
                  }
                }
              }
            }
          }
        `);
        if (result === null || typeof result !== 'object' || Array.isArray(result)) {
          throw new Error('Expected result to be a table object');
        }
        const level1 = result.level1;
        if (level1 === null || typeof level1 !== 'object' || Array.isArray(level1)) {
          throw new Error('Expected level1 to be a table object');
        }
        const level2 = level1.level2;
        if (level2 === null || typeof level2 !== 'object' || Array.isArray(level2)) {
          throw new Error('Expected level2 to be a table object');
        }
        const level3 = level2.level3;
        if (level3 === null || typeof level3 !== 'object' || Array.isArray(level3)) {
          throw new Error('Expected level3 to be a table object');
        }
        const level4 = level3.level4;
        if (level4 === null || typeof level4 !== 'object' || Array.isArray(level4)) {
          throw new Error('Expected level4 to be a table object');
        }
        if (typeof level4.value !== 'string') {
          throw new Error('Expected level4.value to be a string');
        }
        expect(level4.value).toBe("deep");
      });

      it('throws error when nesting depth exceeds limit', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => {
          lua.execute_script(`
            local function nest(n)
              if n == 0 then return {} end
              return { child = nest(n-1) }
            end
            return nest(105)
          `);
        }).toThrow(/nesting depth/);
      });

      it('throws error when JS value nesting depth exceeds limit on set_global', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        // Build a deeply nested JS object
        let obj: any = { value: 'deep' };
        for (let i = 0; i < 105; i++) {
          obj = { child: obj };
        }
        expect(() => {
          lua.set_global('deep', obj);
        }).toThrow(/nesting depth/);
      });

      it('handles table with numeric string keys', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = lua.execute_script('return {["1"] = "a", ["2"] = "b"}');
        if (result === null || typeof result !== 'object' || Array.isArray(result)) {
          throw new Error('Expected result to be a table object');
        }
        expect(result["1"]).toBe("a");
        expect(result["2"]).toBe("b");
      });

      it('handles table with special key names', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = lua.execute_script('return {["with space"] = 1, ["with-dash"] = 2}');
        if (result === null || typeof result !== 'object' || Array.isArray(result)) {
          throw new Error('Expected result to be a table object');
        }
        expect(result["with space"]).toBe(1);
        expect(result["with-dash"]).toBe(2);
      });
    });
  });

  // ============================================
  // ERROR HANDLING
  // ============================================
  describe('error handling', () => {
    it('propagates Lua errors as JS exceptions', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_script("error('boom')")).toThrowError(/boom/);
    });

    it('handles Lua syntax errors', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_script('this is not valid lua!')).toThrow(/syntax error/);
    });

    it('handles undefined variable access', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      // Accessing undefined variable returns nil in Lua, doesn't error
      const result = lua.execute_script('return undefinedVar');
      expect(result).toBeNull();
    });

    it('handles calling nil as function', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_script('local x = nil; return x()')).toThrow(/attempt to call a nil value \(local 'x'\)/);
    });

    it('propagates JS callback errors, preserving the original Error', () => {
      // Error fidelity (D1): a thrown JS Error object is surfaced back to JS as
      // the same Error instance, not a wrapped string.
      const original = new Error('JS error message');
      const lua = new lua_native.init({
        failingFunc: () => { throw original; }
      }, ALL_LIBS);
      expect(() => lua.execute_script('failingFunc()')).toThrowError(/JS error message/);
      try {
        lua.execute_script('failingFunc()');
      } catch (e) {
        expect(e).toBe(original); // same instance — full fidelity
      }
    });

    it('handles type errors in Lua operations', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_script('return "string" + 5')).toThrow(/attempt to add/);
    });

    it('handles errors in returned Lua functions', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const errorFunc = lua.execute_script('return function() error("func error") end');
      if (typeof errorFunc !== 'function') {
        throw new Error('Expected errorFunc to be a function');
      }
      expect(() => errorFunc()).toThrowError(/func error/);
    });

    it('handles pcall for protected calls', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script(`
        return pcall(function() error("caught error") end)
      `);
      if (!Array.isArray(result)) {
        throw new Error('Expected result to be an array');
      }
      const [success, err] = result;
      expect(success).toBe(false);
      expect(err).toContain("caught error");
    });
  });

  // ============================================
  // LUA FUNCTION RETURNS
  // ============================================
  describe('Lua function returns', () => {
    it('returns Lua functions that can be called from JS', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const add = lua.execute_script('return function(a, b) return a + b end');
      expect(typeof add).toBe('function');
      if (typeof add !== 'function') {
        throw new Error('Expected add to be a function');
      }
      expect(add(5, 3)).toBe(8);
      expect(add(10, 20)).toBe(30);
    });

    it('Lua functions can call JS callbacks', () => {
      const lua = new lua_native.init({
        jsDouble: (...args) => {
          if (typeof args[0] === 'number') {
            return args[0] * 2;
          }
          throw new Error('jsDouble expects a number');
        }
      }, ALL_LIBS);
      const luaFunc = lua.execute_script(`
        return function(n)
          return jsDouble(n) + 10
        end
      `);
      expect(typeof luaFunc).toBe('function');
      if (typeof luaFunc !== 'function') {
        throw new Error('Expected luaFunc to be a function');
      }
      expect(luaFunc(5)).toBe(20);
    });

    it('Lua functions can return multiple values', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const multiReturn = lua.execute_script(`
        return function(a, b)
          return a + b, a - b, a * b
        end
      `);
      expect(typeof multiReturn).toBe('function');
      if (typeof multiReturn !== 'function') {
        throw new Error('Expected multiReturn to be a function');
      }
      const results = multiReturn(10, 3);
      expect(results).toEqual([13, 7, 30]);
    });

    it('supports closures and nested function returns', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const makeCounter = lua.execute_script(`
        return function(start)
          local count = start or 0
          return function()
            count = count + 1
            return count
          end
        end
      `);
      expect(typeof makeCounter).toBe('function');
      if (typeof makeCounter !== 'function') {
        throw new Error('Expected makeCounter to be a function');
      }
      const counter = makeCounter(10);
      expect(typeof counter).toBe('function');
      if (typeof counter !== 'function') {
        throw new Error('Expected counter to be a function');
      }
      expect(counter()).toBe(11);
      expect(counter()).toBe(12);
      expect(counter()).toBe(13);
    });

    it('handles function with no arguments', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const getFortyTwo = lua.execute_script('return function() return 42 end');
      if (typeof getFortyTwo !== 'function') {
        throw new Error('Expected getFortyTwo to be a function');
      }
      expect(getFortyTwo()).toBe(42);
    });

    it('handles function with many arguments', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const sum = lua.execute_script(`
        return function(a, b, c, d, e, f, g, h, i, j)
          return a + b + c + d + e + f + g + h + i + j
        end
      `);
      if (typeof sum !== 'function') {
        throw new Error('Expected sum to be a function');
      }
      expect(sum(1, 2, 3, 4, 5, 6, 7, 8, 9, 10)).toBe(55);
    });

    it('handles function returning nil', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const returnNil = lua.execute_script('return function() return nil end');
      if (typeof returnNil !== 'function') {
        throw new Error('Expected returnNil to be a function');
      }
      expect(returnNil()).toBeNull();
    });

    it('handles function with no return value', () => {
      let sideEffect = 0;
      const lua = new lua_native.init({
        setSideEffect: (...args) => {
          if (typeof args[0] === 'number') {
            sideEffect = args[0];
          } else {
            throw new Error('setSideEffect expects a number');
          }
        }
      }, ALL_LIBS);
      const noReturn = lua.execute_script(`
        return function(val)
          setSideEffect(val)
        end
      `);
      if (typeof noReturn !== 'function') {
        throw new Error('Expected noReturn to be a function');
      }
      const result = noReturn(42);
      expect(result).toBeUndefined();
      expect(sideEffect).toBe(42);
    });

    it('can call same function multiple times', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const double = lua.execute_script('return function(x) return x * 2 end');
      for (let i = 0; i < 100; i++) {
        if (typeof double !== 'function') {
          throw new Error('Expected double to be a function');
        }
        expect(double(i)).toBe(i * 2);
      }
    });

    it('multiple functions can coexist', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script(`
        return
          function(a, b) return a + b end,
          function(a, b) return a - b end,
          function(a, b) return a * b end
      `);
      if (!Array.isArray(result)) {
        throw new Error('Expected result to be an array');
      }
      const [add, sub, mul] = result;
      if (typeof add !== 'function' || typeof sub !== 'function' || typeof mul !== 'function') {
        throw new Error('Expected all functions to be callable');
      }
      expect(add(10, 5)).toBe(15);
      expect(sub(10, 5)).toBe(5);
      expect(mul(10, 5)).toBe(50);
    });
  });

  // ============================================
  // GLOBAL VARIABLES
  // ============================================
  describe('global variables', () => {
    it('can overwrite existing globals', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('x', 10);
      expect(lua.execute_script('return x')).toBe(10);
      lua.set_global('x', 20);
      expect(lua.execute_script('return x')).toBe(20);
    });

    it('can set null as global value', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('x', 10);
      lua.set_global('x', null);
      const result = lua.execute_script('return x == nil');
      expect(result).toBe(true);
    });

    it('handles setting function as global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('greet', (...args) => {
        if (typeof args[0] === 'string') {
          return `Hello, ${args[0]}!`;
        }
        throw new Error('greet expects a string');
      });
      const result = lua.execute_script('return greet("World")');
      expect(result).toBe('Hello, World!');
    });

    it('handles setting complex object as global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('config', {
        debug: true,
        settings: {
          timeout: 1000,
          retries: 3
        },
        tags: ['a', 'b', 'c']
      });
      expect(lua.execute_script('return config.debug')).toBe(true);
      expect(lua.execute_script('return config.settings.timeout')).toBe(1000);
      expect(lua.execute_script('return config.tags[2]')).toBe('b');
    });

    it('globals persist across multiple execute_script calls', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('globalVar = 100');
      const result = lua.execute_script('return globalVar');
      expect(result).toBe(100);
    });

    it('handles many globals', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      for (let i = 0; i < 100; i++) {
        lua.set_global(`var${i}`, i);
      }
      for (let i = 0; i < 100; i++) {
        expect(lua.execute_script(`return var${i}`)).toBe(i);
      }
    });
  });

  // ============================================
  // LUA STANDARD LIBRARY
  // ============================================
  describe('Lua standard library', () => {
    it('string library is available', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(lua.execute_script('return string.upper("hello")')).toBe('HELLO');
      expect(lua.execute_script('return string.len("hello")')).toBe(5);
      expect(lua.execute_script('return string.sub("hello", 2, 4)')).toBe('ell');
    });

    it('table library is available', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script(`
        local t = {3, 1, 4, 1, 5}
        table.sort(t)
        return t
      `);
      expect(result).toEqual([1, 1, 3, 4, 5]);
    });

    it('math library is available', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(lua.execute_script('return math.abs(-5)')).toBe(5);
      expect(lua.execute_script('return math.floor(3.7)')).toBe(3);
      expect(lua.execute_script('return math.ceil(3.2)')).toBe(4);
      expect(lua.execute_script('return math.max(1, 5, 3)')).toBe(5);
      expect(lua.execute_script('return math.min(1, 5, 3)')).toBe(1);
    });

    it('os.time is available', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const luaTime = lua.execute_script('return os.time()');
      const jsTime = Math.floor(Date.now() / 1000);
      if (typeof luaTime !== 'number') {
        throw new Error('Expected luaTime to be a number');
      }
      expect(Math.abs(luaTime - jsTime)).toBeLessThan(2);
    });

    it('pairs iteration works', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script(`
        local t = {a = 1, b = 2, c = 3}
        local sum = 0
        for k, v in pairs(t) do
          sum = sum + v
        end
        return sum
      `);
      expect(result).toBe(6);
    });

    it('ipairs iteration works', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script(`
        local t = {10, 20, 30}
        local sum = 0
        for i, v in ipairs(t) do
          sum = sum + v
        end
        return sum
      `);
      expect(result).toBe(60);
    });
  });

  // ============================================
  // STRESS TESTS
  // ============================================
  describe('stress tests', () => {
    it('handles many script executions', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      for (let i = 0; i < 1000; i++) {
        const result = lua.execute_script(`return ${i} * 2`);
        expect(result).toBe(i * 2);
      }
    });

    it('handles creating many contexts', () => {
      const contexts = [];
      for (let i = 0; i < 50; i++) {
        const lua = new lua_native.init({ index: i });
        contexts.push(lua);
      }
      for (let i = 0; i < 50; i++) {
        expect(contexts[i].execute_script('return index')).toBe(i);
      }
    });

    it('handles large data transfer from Lua', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_script(`
        local t = {}
        for i = 1, 1000 do
          t[i] = {index = i, value = i * 2}
        end
        return t
      `);
      if (!Array.isArray(result)) {
        throw new Error('Expected result to be an array');
      }
      expect(result.length).toBe(1000);
      const first = result[0];
      if (first === null || typeof first !== 'object' || Array.isArray(first)) {
        throw new Error('Expected first element to be a table object');
      }
      if (typeof first.index !== 'number') {
        throw new Error('Expected first.index to be a number');
      }
      expect(first.index).toBe(1);
      const last = result[999];
      if (last === null || typeof last !== 'object' || Array.isArray(last)) {
        throw new Error('Expected last element to be a table object');
      }
      if (typeof last.value !== 'number') {
        throw new Error('Expected last.value to be a number');
      }
      expect(last.value).toBe(2000);
    });

    it('handles large data transfer to Lua', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const largeArray = Array.from({ length: 1000 }, (_, i) => ({ index: i, value: i * 2 }));
      lua.set_global('data', largeArray);
      expect(lua.execute_script('return #data')).toBe(1000);
      expect(lua.execute_script('return data[500].index')).toBe(499);  // Lua 1-indexed
    });

    it('handles recursive function calls', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const factorial = lua.execute_script(`
        local function fact(n)
          if n <= 1 then return 1 end
          return n * fact(n - 1)
        end
        return fact
      `);
      if (typeof factorial !== 'function') {
        throw new Error('Expected factorial to be a function');
      }
      expect(factorial(10)).toBe(3628800);
    });
  });

  // ============================================
  // CALLBACK EDGE CASES
  // ============================================
  describe('callback edge cases', () => {
    it('callback can return undefined', () => {
      const lua = new lua_native.init({
        noReturn: () => { /* returns undefined */ }
      }, ALL_LIBS);
      const result = lua.execute_script('return noReturn()');
      expect(result).toBeNull();
    });

    it('callback receives correct number of arguments', () => {
      let receivedArgs: unknown[] = [];
      const lua = new lua_native.init({
        capture: (...args: unknown[]) => { receivedArgs = args; }
      }, ALL_LIBS);
      lua.execute_script('capture(1, 2, 3)');
      expect(receivedArgs).toEqual([1, 2, 3]);
    });

    it('callback receives correct types', () => {
      let receivedTypes: string[] = [];
      const lua = new lua_native.init({
        captureTypes: (...args: unknown[]) => {
          receivedTypes = args.map(a => a === null ? 'null' : typeof a);
        }
      }, ALL_LIBS);
      lua.execute_script('captureTypes(1, "str", true, nil, {})');
      expect(receivedTypes).toEqual(['number', 'string', 'boolean', 'null', 'object']);
    });

    it('callback can modify external state multiple times', () => {
      let counter = 0;
      const lua = new lua_native.init({
        increment: () => { counter++; }
      }, ALL_LIBS);
      lua.execute_script(`
        for i = 1, 100 do
          increment()
        end
      `);
      expect(counter).toBe(100);
    });

    it('callbacks with same name in different contexts are independent', () => {
      let value1 = 0, value2 = 0;
      const lua1 = new lua_native.init({
        setValue: (...args) => {
          if (typeof args[0] === 'number') {
            value1 = args[0];
          } else {
            throw new Error('setValue expects a number');
          }
        }
      }, ALL_LIBS);
      const lua2 = new lua_native.init({
        setValue: (...args) => {
          if (typeof args[0] === 'number') {
            value2 = args[0];
          } else {
            throw new Error('setValue expects a number');
          }
        }
      }, ALL_LIBS);

      lua1.execute_script('setValue(10)');
      lua2.execute_script('setValue(20)');

      expect(value1).toBe(10);
      expect(value2).toBe(20);
    });
  });

  // ============================================
  // COROUTINES
  // ============================================
  describe('coroutines', () => {
    it('creates a coroutine from a function', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          return 42
        end
      `);
      expect(coro).toBeDefined();
      expect(coro.status).toBe('suspended');
    });

    it('resumes a coroutine and gets return value', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          return 42
        end
      `);
      const result = lua.resume(coro);
      expect(result.status).toBe('dead');
      expect(result.values).toEqual([42]);
    });

    it('passes arguments on first resume', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function(x, y)
          return x + y
        end
      `);
      const result = lua.resume(coro, 10, 20);
      expect(result.status).toBe('dead');
      expect(result.values).toEqual([30]);
    });

    it('handles yield and resume cycle', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function(x)
          coroutine.yield(x * 2)
          coroutine.yield(x * 3)
          return x * 4
        end
      `);

      let result = lua.resume(coro, 10);
      expect(result.status).toBe('suspended');
      expect(result.values).toEqual([20]);

      result = lua.resume(coro);
      expect(result.status).toBe('suspended');
      expect(result.values).toEqual([30]);

      result = lua.resume(coro);
      expect(result.status).toBe('dead');
      expect(result.values).toEqual([40]);
    });

    it('passes values through yield', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          local a = coroutine.yield("first")
          local b = coroutine.yield("second")
          return a + b
        end
      `);

      let result = lua.resume(coro);
      expect(result.values).toEqual(["first"]);

      result = lua.resume(coro, 10);
      expect(result.values).toEqual(["second"]);

      result = lua.resume(coro, 20);
      expect(result.status).toBe('dead');
      expect(result.values).toEqual([30]);
    });

    it('handles multiple yield values', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          coroutine.yield(1, 2, 3)
          return 4, 5
        end
      `);

      let result = lua.resume(coro);
      expect(result.status).toBe('suspended');
      expect(result.values).toEqual([1, 2, 3]);

      result = lua.resume(coro);
      expect(result.status).toBe('dead');
      expect(result.values).toEqual([4, 5]);
    });

    it('coroutine status updates correctly', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          coroutine.yield()
          return "done"
        end
      `);

      expect(coro.status).toBe('suspended');

      lua.resume(coro);
      expect(coro.status).toBe('suspended');

      lua.resume(coro);
      expect(coro.status).toBe('dead');
    });

    it('handles errors in coroutine', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          error("coroutine error")
        end
      `);

      const result = lua.resume(coro);
      expect(result.status).toBe('dead');
      expect(result.error).toContain('coroutine error');
    });

    it('cannot resume dead coroutine', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          return 1
        end
      `);

      lua.resume(coro);
      expect(coro.status).toBe('dead');

      const result = lua.resume(coro);
      expect(result.status).toBe('dead');
      expect(result.error).toBeDefined();
    });

    it('coroutine can call JS callbacks', () => {
      let callCount = 0;
      const lua = new lua_native.init({
        increment: () => { callCount++; return callCount; }
      }, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          local a = increment()
          coroutine.yield(a)
          local b = increment()
          return b
        end
      `);

      let result = lua.resume(coro);
      expect(result.values).toEqual([1]);
      expect(callCount).toBe(1);

      result = lua.resume(coro);
      expect(result.values).toEqual([2]);
      expect(callCount).toBe(2);
    });

    it('multiple coroutines are independent', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro1 = lua.create_coroutine(`
        return function()
          coroutine.yield("a")
          return "b"
        end
      `);
      const coro2 = lua.create_coroutine(`
        return function()
          coroutine.yield("x")
          return "y"
        end
      `);

      expect(lua.resume(coro1).values).toEqual(["a"]);
      expect(lua.resume(coro2).values).toEqual(["x"]);
      expect(lua.resume(coro1).values).toEqual(["b"]);
      expect(lua.resume(coro2).values).toEqual(["y"]);
    });

    it('coroutine with closure preserves state', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function()
          local counter = 0
          while true do
            counter = counter + 1
            coroutine.yield(counter)
          end
        end
      `);

      expect(lua.resume(coro).values).toEqual([1]);
      expect(lua.resume(coro).values).toEqual([2]);
      expect(lua.resume(coro).values).toEqual([3]);
      expect(lua.resume(coro).values).toEqual([4]);
    });

    it('generator pattern with coroutine', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(`
        return function(n)
          for i = 1, n do
            coroutine.yield(i * i)
          end
        end
      `);

      const squares: number[] = [];
      let result = lua.resume(coro, 5);
      while (result.status === 'suspended') {
        if (typeof result.values[0] === 'number') {
          squares.push(result.values[0]);
        }
        result = lua.resume(coro);
      }
      // Last value comes from final yield
      if (result.values.length > 0 && result.values[0] !== undefined) {
        if (typeof result.values[0] === 'number') {
          squares.push(result.values[0]);
        }
      }

      expect(squares).toEqual([1, 4, 9, 16, 25]);
    });

    it('throws error for invalid script', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => {
        lua.create_coroutine('invalid lua syntax @@@@');
      }).toThrow(/syntax error/);
    });

    it('throws error for non-function return', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => {
        lua.create_coroutine('return 42');
      }).toThrow(/function/);
    });
  });

  // ============================================
  // GET GLOBAL
  // ============================================
  describe('get_global', () => {
    it('gets a number global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('x', 42);
      expect(lua.get_global('x')).toBe(42);
    });

    it('gets a string global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('name', 'hello');
      expect(lua.get_global('name')).toBe('hello');
    });

    it('gets a boolean global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('flag', true);
      expect(lua.get_global('flag')).toBe(true);
    });

    it('gets a table global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('config', { a: 1, b: 'two' });
      const result = lua.get_global('config');
      expect(result).toEqual({ a: 1, b: 'two' });
    });

    it('gets a global set from Lua script', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('myVar = 999');
      expect(lua.get_global('myVar')).toBe(999);
    });

    it('returns null for non-existent global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(lua.get_global('doesNotExist')).toBeNull();
    });

    it('reflects updated global value', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('x', 10);
      expect(lua.get_global('x')).toBe(10);
      lua.set_global('x', 20);
      expect(lua.get_global('x')).toBe(20);
    });

    it('gets a global modified by Lua script', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('counter', 0);
      lua.execute_script('counter = counter + 1');
      expect(lua.get_global('counter')).toBe(1);
    });
  });

  // ============================================
  // DOTTED PATH GLOBALS
  // ============================================
  describe('dotted path globals', () => {
    describe('set_global with a dotted path', () => {
      it('creates missing intermediate tables', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('config.db.host', 'localhost');
        expect(lua.execute_script('return config.db.host')).toBe('localhost');
        expect(lua.execute_script('return type(config)')).toBe('table');
        expect(lua.execute_script('return type(config.db)')).toBe('table');
      });

      it('writes into an existing intermediate table without clobbering siblings', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('config = { db = { host = "a", port = 1 } }');
        lua.set_global('config.db.host', 'b');
        expect(lua.execute_script('return config.db.host')).toBe('b');
        expect(lua.execute_script('return config.db.port')).toBe(1); // sibling intact
      });

      it('supports a two-segment path', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('settings.debug', true);
        expect(lua.execute_script('return settings.debug')).toBe(true);
      });

      it('sets non-string leaf values (number, boolean, table, array)', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('a.n', 42);
        lua.set_global('a.flag', false);
        lua.set_global('a.nested', { x: 1 });
        lua.set_global('a.list', [10, 20, 30]);
        expect(lua.execute_script('return a.n')).toBe(42);
        expect(lua.execute_script('return a.flag')).toBe(false);
        expect(lua.execute_script('return a.nested.x')).toBe(1);
        expect(lua.execute_script('return a.list[2]')).toBe(20);
      });

      it('sets a function at a dotted path, callable from Lua', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('handlers.double', (x: number) => x * 2);
        expect(lua.execute_script('return handlers.double(21)')).toBe(42);
      });

      it('overwrites an existing leaf value', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('a.b', 1);
        lua.set_global('a.b', 2);
        expect(lua.execute_script('return a.b')).toBe(2);
      });

      it('throws when an existing intermediate is not a table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('config', 5); // a number, not a table
        expect(() => lua.set_global('config.db.host', 'x')).toThrow(/not a table/);
      });

      it('fires __newindex on a metatabled intermediate', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script(`
          _writes = {}
          target = setmetatable({}, {
            __newindex = function(_, k, v) _writes[k] = v end
          })
        `);
        lua.set_global('target.x', 99);
        expect(lua.execute_script('return _writes.x')).toBe(99);
        expect(lua.execute_script('return rawget(target, "x")')).toBeNull();
      });
    });

    describe('get_global with a dotted path', () => {
      it('reads a nested field', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('config = { db = { host = "localhost", port = 5432 } }');
        expect(lua.get_global('config.db.host')).toBe('localhost');
        expect(lua.get_global('config.db.port')).toBe(5432);
      });

      it('round-trips with set_global', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('config.db.host', 'localhost');
        expect(lua.get_global('config.db.host')).toBe('localhost');
      });

      it('returns null when the leaf is missing', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('config = { db = {} }');
        expect(lua.get_global('config.db.host')).toBeNull();
      });

      it('returns null when an intermediate is nil (optional chaining)', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.get_global('nope.db.host')).toBeNull();
        lua.execute_script('config = {}');
        expect(lua.get_global('config.db.host')).toBeNull();
      });

      it('returns a nested table when the path points at one', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('config = { db = { host = "h", port = 1 } }');
        expect(lua.get_global('config.db')).toEqual({ host: 'h', port: 1 });
      });

      it('fires __index on a metatabled intermediate', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script(`
          config = setmetatable({}, { __index = function() return { host = "fallback" } end })
        `);
        expect(lua.get_global('config.anything.host')).toBe('fallback');
      });

      it('throws when a non-nil intermediate is not indexable', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('config = { db = 5 }'); // db is a number
        expect(() => lua.get_global('config.db.host')).toThrow(/index a number/);
      });
    });

    describe('malformed paths', () => {
      it('rejects leading, trailing, and doubled dots', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.set_global('.a', 1)).toThrow(/Invalid global path/);
        expect(() => lua.set_global('a.', 1)).toThrow(/Invalid global path/);
        expect(() => lua.set_global('a..b', 1)).toThrow(/Invalid global path/);
        expect(() => lua.get_global('.a')).toThrow(/Invalid global path/);
        expect(() => lua.get_global('a..b')).toThrow(/Invalid global path/);
      });
    });

    describe('single-key backward compatibility', () => {
      it('a name with no dot is still a single global key', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('plain', 7);
        expect(lua.get_global('plain')).toBe(7);
        expect(lua.execute_script('return plain')).toBe(7);
      });
    });
  });

  // ============================================
  // USERDATA - OPAQUE HANDLES (Phase 1)
  // ============================================
  describe('userdata - opaque handles', () => {
    it('stores a JS object as userdata and receives it back in a callback', () => {
      let received: any = null;
      const original = { data: [1, 2, 3], name: 'test' };
      const lua = new lua_native.init({
        capture: (...args: any[]) => { received = args[0]; }
      }, ALL_LIBS);
      lua.set_userdata('handle', original);
      lua.execute_script('capture(handle)');
      expect(received).toBe(original); // Same reference, not a copy
    });

    it('userdata preserves object identity', () => {
      const obj = { id: 42 };
      let received: any = null;
      const lua = new lua_native.init({
        check: (...args: any[]) => { received = args[0]; }
      }, ALL_LIBS);
      lua.set_userdata('obj', obj);
      lua.execute_script('check(obj)');
      expect(received === obj).toBe(true);
    });

    it('userdata can be passed between Lua variables', () => {
      const original = { value: 'hello' };
      let received: any = null;
      const lua = new lua_native.init({
        capture: (...args: any[]) => { received = args[0]; }
      }, ALL_LIBS);
      lua.set_userdata('handle', original);
      lua.execute_script(`
        local copy = handle
        local another = copy
        capture(another)
      `);
      expect(received).toBe(original);
    });

    it('userdata returned from execute_script maps back to original object', () => {
      const original = { x: 10, y: 20 };
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_userdata('point', original);
      const result = lua.execute_script('return point');
      expect(result).toBe(original);
    });

    it('multiple userdata handles are independent', () => {
      const obj1 = { id: 1 };
      const obj2 = { id: 2 };
      let r1: any = null, r2: any = null;
      const lua = new lua_native.init({
        capture1: (...args: any[]) => { r1 = args[0]; },
        capture2: (...args: any[]) => { r2 = args[0]; }
      }, ALL_LIBS);
      lua.set_userdata('a', obj1);
      lua.set_userdata('b', obj2);
      lua.execute_script('capture1(a); capture2(b)');
      expect(r1).toBe(obj1);
      expect(r2).toBe(obj2);
    });

    it('userdata works with class instances', () => {
      class MyClass {
        value: number;
        constructor(v: number) { this.value = v; }
        double() { return this.value * 2; }
      }
      const instance = new MyClass(21);
      let received: any = null;
      const lua = new lua_native.init({
        process: (...args: any[]) => {
          received = args[0];
          return args[0].double();
        }
      }, ALL_LIBS);
      lua.set_userdata('obj', instance);
      const result = lua.execute_script('return process(obj)');
      expect(received).toBe(instance);
      expect(result).toBe(42);
    });

    it('userdata survives multiple callback round-trips', () => {
      const original = { count: 0 };
      const lua = new lua_native.init({
        increment: (...args: any[]) => {
          args[0].count++;
        }
      }, ALL_LIBS);
      lua.set_userdata('counter', original);
      lua.execute_script(`
        increment(counter)
        increment(counter)
        increment(counter)
      `);
      expect(original.count).toBe(3);
    });

    it('userdata cleanup on GC', () => {
      const obj = { data: 'test' };
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_userdata('handle', obj, { readable: true });
      // A second reference keeps the underlying JS object reachable after the
      // first global is dropped, so the refcount (not just the global) is what
      // this exercises.
      lua.execute_script('alias = handle; handle = nil; collectgarbage()');
      expect(lua.execute_script('return handle == nil')).toBe(true);
      // The surviving alias must still resolve to the same JS object: a
      // premature release (refcount dropping to zero on the first collection)
      // would leave a dangling entry and fail this read.
      expect(lua.execute_script('return alias.data')).toBe('test');
      // Dropping the last reference and collecting must not corrupt the state.
      lua.execute_script('alias = nil; collectgarbage(); collectgarbage()');
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });
  });

  // ============================================
  // METATABLE SUPPORT
  // ============================================
  describe('metatable support', () => {
    it('__tostring metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('vec = {x = 1, y = 2}');
      lua.set_metatable('vec', {
        __tostring: () => 'custom_tostring'
      });
      const result = lua.execute_script('return tostring(vec)');
      expect(result).toBe('custom_tostring');
    });

    it('__tostring receives the table as argument', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('vec = {x = 10, y = 20}');
      lua.set_metatable('vec', {
        __tostring: (...args: any[]) => {
          const t = args[0];
          return `(${t.x}, ${t.y})`;
        }
      });
      const result = lua.execute_script('return tostring(vec)');
      expect(result).toBe('(10, 20)');
    });

    it('__add metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 10}; b = {value = 20}');
      lua.set_metatable('a', {
        __add: (...args: any[]) => {
          return (args[0] as any).value + (args[1] as any).value;
        }
      });
      const result = lua.execute_script('return a + b');
      expect(result).toBe(30);
    });

    it('__sub metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 30}; b = {value = 10}');
      lua.set_metatable('a', {
        __sub: (...args: any[]) => (args[0] as any).value - (args[1] as any).value
      });
      const result = lua.execute_script('return a - b');
      expect(result).toBe(20);
    });

    it('__mul metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 5}; b = {value = 6}');
      lua.set_metatable('a', {
        __mul: (...args: any[]) => (args[0] as any).value * (args[1] as any).value
      });
      const result = lua.execute_script('return a * b');
      expect(result).toBe(30);
    });

    it('__div metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 20}; b = {value = 4}');
      lua.set_metatable('a', {
        __div: (...args: any[]) => (args[0] as any).value / (args[1] as any).value
      });
      const result = lua.execute_script('return a / b');
      expect(result).toBe(5);
    });

    it('__unm metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 42}');
      lua.set_metatable('a', {
        __unm: (...args: any[]) => -(args[0] as any).value
      });
      const result = lua.execute_script('return -a');
      expect(result).toBe(-42);
    });

    it('__mod metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 17}; b = {value = 5}');
      lua.set_metatable('a', {
        __mod: (...args: any[]) => (args[0] as any).value % (args[1] as any).value
      });
      const result = lua.execute_script('return a % b');
      expect(result).toBe(2);
    });

    it('__concat metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {text = "hello"}; b = {text = " world"}');
      lua.set_metatable('a', {
        __concat: (...args: any[]) => (args[0] as any).text + (args[1] as any).text
      });
      const result = lua.execute_script('return a .. b');
      expect(result).toBe('hello world');
    });

    it('__len metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {items = 5}');
      lua.set_metatable('a', {
        __len: (...args: any[]) => (args[0] as any).items
      });
      const result = lua.execute_script('return #a');
      expect(result).toBe(5);
    });

    it('__eq metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {id = 1}; b = {id = 1}');
      // Both tables need the same metatable for __eq to fire
      const mt = {
        __eq: (...args: any[]) => (args[0] as any).id === (args[1] as any).id
      };
      lua.set_metatable('a', mt);
      lua.set_metatable('b', mt);
      const result = lua.execute_script('return a == b');
      expect(result).toBe(true);
    });

    it('__lt metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 1}; b = {value = 2}');
      const mt = {
        __lt: (...args: any[]) => (args[0] as any).value < (args[1] as any).value
      };
      lua.set_metatable('a', mt);
      lua.set_metatable('b', mt);
      const result = lua.execute_script('return a < b');
      expect(result).toBe(true);
    });

    it('__le metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 3}; b = {value = 3}');
      const mt = {
        __le: (...args: any[]) => (args[0] as any).value <= (args[1] as any).value
      };
      lua.set_metatable('a', mt);
      lua.set_metatable('b', mt);
      const result = lua.execute_script('return a <= b');
      expect(result).toBe(true);
    });

    it('__call metamethod', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('obj = {factor = 10}');
      lua.set_metatable('obj', {
        __call: (...args: any[]) => {
          const self = args[0] as any;
          const x = args[1] as number;
          return self.factor * x;
        }
      });
      const result = lua.execute_script('return obj(5)');
      expect(result).toBe(50);
    });

    it('__index as function', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('obj = {}');
      lua.set_metatable('obj', {
        __index: (...args: any[]) => {
          const key = args[1] as string;
          return 'default_' + key;
        }
      });
      const result = lua.execute_script('return obj.foo');
      expect(result).toBe('default_foo');
    });

    it('__index as table', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('obj = {}');
      lua.set_metatable('obj', {
        __index: { fallback_key: 99 }
      });
      const result = lua.execute_script('return obj.fallback_key');
      expect(result).toBe(99);
    });

    it('__newindex as function', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('obj = {}; intercepted = {}');
      lua.set_metatable('obj', {
        __newindex: (...args: any[]) => {
          // Store in a different table via rawset
          // args: table, key, value - we return the key/value for testing
          return null;
        }
      });
      // __newindex fires for new keys; the function intercepts assignment
      // Verify it doesn't throw and the metamethod is called
      lua.execute_script('obj.newkey = 42');
      // Since __newindex intercepts, rawget should show nil
      const result = lua.execute_script('return rawget(obj, "newkey")');
      expect(result).toBeNull();
    });

    it('multiple metamethods on one table', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {value = 10}; b = {value = 3}');
      lua.set_metatable('a', {
        __add: (...args: any[]) => (args[0] as any).value + (args[1] as any).value,
        __tostring: (...args: any[]) => 'val:' + (args[0] as any).value,
        __unm: (...args: any[]) => -(args[0] as any).value,
      });
      expect(lua.execute_script('return a + b')).toBe(13);
      expect(lua.execute_script('return tostring(a)')).toBe('val:10');
      expect(lua.execute_script('return -a')).toBe(-10);
    });

    it('error: non-existent global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => {
        lua.set_metatable('nonexistent', { __tostring: () => 'x' });
      }).toThrow(/does not exist/);
    });

    it('error: non-table global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('num', 42);
      expect(() => {
        lua.set_metatable('num', { __tostring: () => 'x' });
      }).toThrow(/not a table/);
    });

    it('metatable on Lua-created global table', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('myTable = {x = 5, y = 10}');
      lua.set_metatable('myTable', {
        __tostring: (...args: any[]) => {
          const t = args[0] as any;
          return `(${t.x}, ${t.y})`;
        }
      });
      const result = lua.execute_script('return tostring(myTable)');
      expect(result).toBe('(5, 10)');
    });
  });

  // ============================================
  // REFERENCE-BASED TABLES (Metatabled tables as Proxy)
  // ============================================
  describe('reference-based tables', () => {
    it('metatabled table returns as Proxy, not plain object', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {x = 1, y = 2}');
      lua.set_metatable('t', {
        __tostring: () => 'custom'
      });
      const result = lua.execute_script('return t') as any;
      expect(typeof result).toBe('object');
      expect(result).not.toBeNull();
      // Proxy allows live access to table fields
      expect(result.x).toBe(1);
      expect(result.y).toBe(2);
    });

    it('__index metamethod flows through Proxy get', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {}');
      lua.set_metatable('t', {
        __index: (...args: any[]) => {
          return 'default_' + args[1];
        }
      });
      const result = lua.execute_script('return t') as any;
      expect(result.missingKey).toBe('default_missingKey');
    });

    it('__newindex metamethod flows through Proxy set', () => {
      let interceptedKey = '';
      let interceptedValue: any = null;
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {}');
      lua.set_metatable('t', {
        __newindex: (...args: any[]) => {
          interceptedKey = args[1];
          interceptedValue = args[2];
        }
      });
      const result = lua.execute_script('return t') as any;
      result.newProp = 42;
      expect(interceptedKey).toBe('newProp');
      expect(interceptedValue).toBe(42);
    });

    it('direct property read and write on metatabled table', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {x = 10}');
      lua.set_metatable('t', { __tostring: () => 'T' });
      const result = lua.execute_script('return t') as any;
      expect(result.x).toBe(10);
      result.x = 20;
      // Verify change is visible in Lua
      expect(lua.execute_script('return t.x')).toBe(20);
    });

    it('plain table still deep-copies (backward compat)', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      // Bind the table to a global so the copy semantics can actually be
      // observed from Lua after mutating the JS side.
      lua.execute_script('t = {a = 1, b = 2}');
      const result = lua.execute_script('return t') as any;
      expect(result.a).toBe(1);
      expect(result.b).toBe(2);
      // Modifying the JS copy must NOT write through to Lua (unlike the
      // metatabled case above, which returns a live proxy).
      result.a = 999;
      expect(lua.execute_script('return t.a')).toBe(1);
    });

    it('round-trip through JS callback preserves metatabled table', () => {
      let received: any = null;
      const lua = new lua_native.init({
        capture: (...args: any[]) => {
          received = args[0];
          return args[0]; // Pass it back
        }
      }, ALL_LIBS);
      lua.execute_script('t = {x = 5, y = 10}');
      lua.set_metatable('t', {
        __tostring: (...args: any[]) => {
          return `(${args[0].x}, ${args[0].y})`;
        }
      });
      // Pass table through JS and back to Lua
      const result = lua.execute_script('return capture(t)');
      expect(received).not.toBeNull();
      expect((received as any).x).toBe(5);
      // The returned value should still work with metamethods in Lua
      const str = lua.execute_script('return tostring(t)');
      expect(str).toBe('(5, 10)');
    });

    it('integer keys work through Proxy', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {10, 20, 30}');
      lua.set_metatable('t', { __tostring: () => 'array-like' });
      const result = lua.execute_script('return t') as any;
      expect(result['1']).toBe(10);
      expect(result['2']).toBe(20);
      expect(result['3']).toBe(30);
    });

    it('Object.keys() works via ownKeys trap', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {a = 1, b = 2, c = 3}');
      lua.set_metatable('t', { __tostring: () => 'T' });
      const result = lua.execute_script('return t') as any;
      const keys = Object.keys(result);
      expect(keys.sort()).toEqual(['a', 'b', 'c'].sort());
    });

    it('"key" in obj works via has trap', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {x = 1}');
      lua.set_metatable('t', { __tostring: () => 'T' });
      const result = lua.execute_script('return t') as any;
      expect('x' in result).toBe(true);
      expect('nonexistent' in result).toBe(false);
    });

    it('__len via Lua works on round-tripped table', () => {
      const lua = new lua_native.init({
        getLen: (...args: any[]) => {
          return args[0]; // pass back to Lua
        }
      }, ALL_LIBS);
      lua.execute_script('t = {items = 5}');
      lua.set_metatable('t', {
        __len: (...args: any[]) => (args[0] as any).items
      });
      const result = lua.execute_script('local ref = getLen(t); return #ref');
      expect(result).toBe(5);
    });

    it('__tostring via Lua works on round-tripped table', () => {
      const lua = new lua_native.init({
        passThrough: (...args: any[]) => args[0]
      }, ALL_LIBS);
      lua.execute_script('t = {name = "hello"}');
      lua.set_metatable('t', {
        __tostring: (...args: any[]) => 'name:' + (args[0] as any).name
      });
      const result = lua.execute_script('return tostring(passThrough(t))');
      expect(result).toBe('name:hello');
    });

    it('__add via Lua works on round-tripped table', () => {
      const lua = new lua_native.init({
        passThrough: (...args: any[]) => args[0]
      }, ALL_LIBS);
      lua.execute_script('a = {value = 10}; b = {value = 20}');
      lua.set_metatable('a', {
        __add: (...args: any[]) => (args[0] as any).value + (args[1] as any).value
      });
      const result = lua.execute_script('return passThrough(a) + b');
      expect(result).toBe(30);
    });

    it('__call via Lua works on round-tripped table', () => {
      const lua = new lua_native.init({
        passThrough: (...args: any[]) => args[0]
      }, ALL_LIBS);
      lua.execute_script('obj = {factor = 10}');
      lua.set_metatable('obj', {
        __call: (...args: any[]) => {
          return (args[0] as any).factor * (args[1] as number);
        }
      });
      const result = lua.execute_script('return passThrough(obj)(5)');
      expect(result).toBe(50);
    });

    it('nested metatabled table is also a Proxy', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(`
        inner = {val = 42}
        outer = {child = inner}
      `);
      lua.set_metatable('inner', { __tostring: () => 'inner' });
      lua.set_metatable('outer', { __tostring: () => 'outer' });
      const result = lua.execute_script('return outer') as any;
      // outer is a Proxy
      expect(typeof result).toBe('object');
      // outer.child should return inner, which is also metatabled
      const child = result.child;
      // child is the inner table - since inner has a metatable, it should be a Proxy
      expect(typeof child).toBe('object');
      expect(child.val).toBe(42);
    });

    it('multiple independent Proxies', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = {x = 1}; b = {x = 2}');
      lua.set_metatable('a', { __tostring: () => 'a' });
      lua.set_metatable('b', { __tostring: () => 'b' });
      const ra = lua.execute_script('return a') as any;
      const rb = lua.execute_script('return b') as any;
      expect(ra.x).toBe(1);
      expect(rb.x).toBe(2);
      // Modifying one doesn't affect the other
      ra.x = 100;
      expect(ra.x).toBe(100);
      expect(rb.x).toBe(2);
    });

    it('not treated as thenable', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {x = 1}');
      lua.set_metatable('t', { __tostring: () => 'T' });
      const result = lua.execute_script('return t') as any;
      // "then" should return undefined, preventing Promise-like behavior
      expect(result.then).toBeUndefined();
    });
  });

  // ============================================
  // USERDATA - LUA-CREATED PASSTHROUGH (Phase 2)
  // ============================================
  describe('userdata - Lua-created passthrough', () => {
    it('Lua-created userdata can pass through JS callbacks', () => {
      let received: any = null;
      const lua = new lua_native.init({
        passThrough: (...args: any[]) => {
          received = args[0];
          return args[0]; // Pass it back
        }
      }, ALL_LIBS);
      // io.open returns userdata (a file handle)
      const result = lua.execute_script(`
        local f = io.tmpfile()
        if f then
          local returned = passThrough(f)
          f:close()
          return true
        end
        return false
      `);
      expect(result).toBe(true);
      expect(received).toBeDefined();
      expect(received).not.toBeNull();
    });

    it('opaque userdata round-trips correctly', () => {
      const lua = new lua_native.init({
        identity: (...args: any[]) => args[0]
      }, ALL_LIBS);
      const result = lua.execute_script(`
        local f = io.tmpfile()
        if f then
          local returned = identity(f)
          -- returned should be the same file handle
          returned:write("hello")
          returned:seek("set")
          local content = returned:read("*a")
          returned:close()
          return content
        end
        return "no file"
      `);
      expect(result).toBe("hello");
    });
  });

  // ============================================
  // USERDATA - PROPERTY ACCESS (Phase 3)
  // ============================================
  describe('userdata - property access', () => {
    describe('readable', () => {
      it('reads properties from Lua', () => {
        const obj = { x: 10, y: 20, name: 'point' };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('point', obj, { readable: true });
        expect(lua.execute_script('return point.x')).toBe(10);
        expect(lua.execute_script('return point.y')).toBe(20);
        expect(lua.execute_script('return point.name')).toBe('point');
      });

      it('non-existent property returns nil', () => {
        const obj = { x: 10 };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true });
        const result = lua.execute_script('return obj.nonexistent == nil');
        expect(result).toBe(true);
      });

      it('reads boolean properties correctly', () => {
        const obj = { active: true, deleted: false };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true });
        expect(lua.execute_script('return obj.active')).toBe(true);
        expect(lua.execute_script('return obj.deleted')).toBe(false);
      });

      it('reads nested object properties as tables', () => {
        const obj = { nested: { a: 1, b: 2 } };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true });
        // nested is returned as a Lua table (one level deep)
        const result = lua.execute_script('return obj.nested');
        expect(result).toEqual({ a: 1, b: 2 });
      });

      it('reads array properties', () => {
        const obj = { items: [10, 20, 30] };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true });
        const result = lua.execute_script('return obj.items');
        expect(result).toEqual([10, 20, 30]);
      });

      it('reads null properties as nil', () => {
        const obj = { value: null };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true });
        const result = lua.execute_script('return obj.value == nil');
        expect(result).toBe(true);
      });
    });

    describe('writable', () => {
      it('writes properties from Lua', () => {
        const obj: any = { x: 10, y: 20 };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('point', obj, { readable: true, writable: true });
        lua.execute_script('point.x = 100; point.y = 200');
        expect(obj.x).toBe(100);
        expect(obj.y).toBe(200);
      });

      it('creates new properties from Lua', () => {
        const obj: any = {};
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true, writable: true });
        lua.execute_script('obj.newProp = 42');
        expect(obj.newProp).toBe(42);
      });

      it('writes different types', () => {
        const obj: any = {};
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true, writable: true });
        lua.execute_script(`
          obj.num = 42
          obj.str = "hello"
          obj.bool = true
        `);
        expect(obj.num).toBe(42);
        expect(obj.str).toBe('hello');
        expect(obj.bool).toBe(true);
      });

      it('write then read reflects the change', () => {
        const obj: any = { value: 0 };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true, writable: true });
        lua.execute_script('obj.value = 99');
        const result = lua.execute_script('return obj.value');
        expect(result).toBe(99);
        expect(obj.value).toBe(99);
      });
    });

    describe('access control', () => {
      it('read-only: writes throw a Lua error', () => {
        const obj = { x: 10 };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: true, writable: false });
        expect(() => {
          lua.execute_script('obj.x = 20');
        }).toThrow(/not writable/);
        expect(obj.x).toBe(10); // Unchanged
      });

      it('write-only: reads throw a Lua error', () => {
        const obj: any = { x: 10 };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: false, writable: true });
        expect(() => {
          lua.execute_script('return obj.x');
        }).toThrow(/not readable/);
      });

      it('write-only: writes succeed', () => {
        const obj: any = { x: 10 };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj, { readable: false, writable: true });
        lua.execute_script('obj.x = 99');
        expect(obj.x).toBe(99);
      });

      it('opaque userdata (no options) cannot be indexed', () => {
        const obj = { x: 10 };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('obj', obj);
        // Accessing properties on opaque userdata should error
        expect(() => {
          lua.execute_script('return obj.x');
        }).toThrow(/attempt to index/);
      });
    });

    describe('property access with callbacks', () => {
      it('callback receives userdata with properties still accessible', () => {
        const player = { name: 'Alice', health: 100 };
        let receivedName: any = null;
        const lua = new lua_native.init({
          getName: (...args: any[]) => {
            receivedName = args[0].name;
          }
        }, ALL_LIBS);
        lua.set_userdata('player', player, { readable: true });
        lua.execute_script('getName(player)');
        expect(receivedName).toBe('Alice');
      });

      it('mutations through userdata are visible in JS', () => {
        const state: any = { score: 0 };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('state', state, { readable: true, writable: true });
        lua.execute_script(`
          for i = 1, 10 do
            state.score = state.score + 1
          end
        `);
        expect(state.score).toBe(10);
      });

      it('multiple proxy userdata objects are independent', () => {
        const obj1: any = { value: 'a' };
        const obj2: any = { value: 'b' };
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('o1', obj1, { readable: true, writable: true });
        lua.set_userdata('o2', obj2, { readable: true, writable: true });
        lua.execute_script('o1.value = "x"; o2.value = "y"');
        expect(obj1.value).toBe('x');
        expect(obj2.value).toBe('y');
      });
    });
  });

  // ============================================
  // USERDATA - METHOD BINDING
  // ============================================
  describe('userdata - method binding', () => {
    it('calls a method with : syntax', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { value: 0 };
      lua.set_userdata('obj', obj, {
        methods: {
          set_value: (self: any, v: any) => { self.value = v; },
        }
      });
      lua.execute_script('obj:set_value(42)');
      expect(obj.value).toBe(42);
    });

    it('receives the original JS object as self', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const original = { x: 10, y: 20 };
      let receivedSelf: any = null;
      lua.set_userdata('obj', original, {
        methods: {
          check: (self: any) => { receivedSelf = self; },
        }
      });
      lua.execute_script('obj:check()');
      expect(receivedSelf).toBe(original);
    });

    it('mutates self and JS sees the change', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const player = { hp: 100, x: 0, y: 0 };
      lua.set_userdata('player', player, {
        methods: {
          move: (self: any, dx: any, dy: any) => {
            self.x += dx;
            self.y += dy;
          },
          take_damage: (self: any, amount: any) => {
            self.hp -= amount;
          },
        }
      });
      lua.execute_script(`
        player:move(10, 20)
        player:take_damage(25)
      `);
      expect(player.x).toBe(10);
      expect(player.y).toBe(20);
      expect(player.hp).toBe(75);
    });

    it('returns a value from a method', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { x: 3, y: 4 };
      lua.set_userdata('vec', obj, {
        methods: {
          length: (self: any) => Math.sqrt(self.x ** 2 + self.y ** 2),
        }
      });
      const result = lua.execute_script('return vec:length()');
      expect(result).toBe(5);
    });

    it('returns multiple values from a method', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { x: 10, y: 20 };
      lua.set_userdata('obj', obj, {
        readable: true,
        methods: {
          get_pos: (self: any) => [self.x, self.y],
        }
      });
      // The array return from JS becomes a Lua table, returned as a single value
      const result = lua.execute_script('return obj:get_pos()') as any;
      expect(Array.isArray(result)).toBe(true);
      expect(result[0]).toBe(10);
      expect(result[1]).toBe(20);
    });

    it('methods and readable properties coexist', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { name: 'Alice', score: 0 };
      lua.set_userdata('obj', obj, {
        readable: true,
        writable: true,
        methods: {
          add_score: (self: any, points: any) => { self.score += points; },
          describe: (self: any) => `${self.name}: ${self.score}`,
        }
      });
      // Read a property
      const name = lua.execute_script('return obj.name');
      expect(name).toBe('Alice');
      // Call a method
      lua.execute_script('obj:add_score(100)');
      expect(obj.score).toBe(100);
      // Method that reads properties
      const desc = lua.execute_script('return obj:describe()');
      expect(desc).toBe('Alice: 100');
      // Write a property
      lua.execute_script('obj.name = "Bob"');
      expect(obj.name).toBe('Bob');
    });

    it('methods work without readable/writable', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { secret: 42 };
      lua.set_userdata('obj', obj, {
        methods: {
          get_secret: (self: any) => self.secret,
        }
      });
      // Method works
      const result = lua.execute_script('return obj:get_secret()');
      expect(result).toBe(42);
      // Property access returns nil (not readable)
      const prop = lua.execute_script('return obj.secret');
      expect(prop).toBeNull();
    });

    it('method takes precedence over property with same name', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { value: 'property' };
      lua.set_userdata('obj', obj, {
        readable: true,
        methods: {
          value: (self: any) => 'method',
        }
      });
      // Since 'value' is a method, calling it as a function should work
      const result = lua.execute_script('return obj:value()');
      expect(result).toBe('method');
    });

    it('non-existent key returns nil when readable', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { x: 1 };
      lua.set_userdata('obj', obj, {
        readable: true,
        methods: {
          foo: (self: any) => 'bar',
        }
      });
      const result = lua.execute_script('return obj.nonexistent');
      expect(result).toBeNull();
    });

    it('non-existent key returns nil when not readable', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { x: 1 };
      lua.set_userdata('obj', obj, {
        methods: {
          foo: (self: any) => 'bar',
        }
      });
      const result = lua.execute_script('return obj.nonexistent');
      expect(result).toBeNull();
    });

    it('error in method produces a Lua error', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = {};
      lua.set_userdata('obj', obj, {
        methods: {
          fail: () => { throw new Error('method failed'); },
        }
      });
      expect(() => lua.execute_script('obj:fail()')).toThrow(/method failed/);
    });

    it('multiple userdata with shared method definitions', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const a = { val: 10 };
      const b = { val: 20 };
      const methods = {
        get_val: (self: any) => self.val,
        set_val: (self: any, v: any) => { self.val = v; },
      };
      lua.set_userdata('a', a, { methods });
      lua.set_userdata('b', b, { methods });

      expect(lua.execute_script('return a:get_val()')).toBe(10);
      expect(lua.execute_script('return b:get_val()')).toBe(20);

      lua.execute_script('a:set_val(99)');
      expect(a.val).toBe(99);
      expect(b.val).toBe(20);  // b unchanged
    });

    it('method receives additional arguments correctly', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { items: [] as string[] };
      lua.set_userdata('obj', obj, {
        methods: {
          add: (self: any, item: any) => { self.items.push(item); },
          add_many: (self: any, ...args: any[]) => {
            for (const arg of args) self.items.push(arg);
          },
        }
      });
      lua.execute_script('obj:add("first")');
      lua.execute_script('obj:add_many("second", "third", "fourth")');
      expect(obj.items).toEqual(['first', 'second', 'third', 'fourth']);
    });

    it('method can return a table', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const obj = { data: { a: 1, b: 2 } };
      lua.set_userdata('obj', obj, {
        methods: {
          get_data: (self: any) => self.data,
        }
      });
      const result = lua.execute_script('return obj:get_data()') as any;
      expect(result.a).toBe(1);
      expect(result.b).toBe(2);
    });

    it('method with no return value', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let called = false;
      const obj = {};
      lua.set_userdata('obj', obj, {
        methods: {
          ping: () => { called = true; },
        }
      });
      const result = lua.execute_script('return obj:ping()');
      expect(called).toBe(true);
      expect(result).toBeNull();
    });
  });

  // ============================================
  // FILE EXECUTION
  // ============================================
  describe('file execution', () => {
    const fixturesDir = fileURLToPath(new URL('../fixtures/', import.meta.url));

    it('executes a Lua file that returns multiple values', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_file(fixturesDir + 'return-values.lua');
      expect(result).toEqual([42, 'hello', true]);
    });

    it('executes a Lua file that returns a table', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_file(fixturesDir + 'return-table.lua');
      expect(result).toEqual({ name: 'lua-native', version: 1 });
    });

    it('executes a Lua file that sets and returns a global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = lua.execute_file(fixturesDir + 'set-global.lua');
      expect(result).toBe('hello from file');
      expect(lua.get_global('greeting')).toBe('hello from file');
    });

    it('executes a Lua file that uses JS callbacks', () => {
      const lua = new lua_native.init({
        add: (...args: any[]) => (args[0] as number) + (args[1] as number),
      }, ALL_LIBS);
      const result = lua.execute_file(fixturesDir + 'use-callback.lua');
      expect(result).toBe(30);
    });

    it('throws on file not found', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_file('/nonexistent/path/to/file.lua')).toThrow(/cannot open/);
    });

    it('throws on syntax error in file', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_file(fixturesDir + 'syntax-error.lua')).toThrow(/syntax error/);
    });

    it('throws on empty file path', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_file('')).toThrow('File path cannot be empty');
    });

    it('returns undefined for a file with no return value', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      // no-return.lua has side effects only; execute_file must yield undefined.
      const result = lua.execute_file(fixturesDir + 'no-return.lua');
      expect(result).toBeUndefined();
      // The side effect still happened.
      expect(lua.execute_script('return sideEffect')).toBe('ran');
    });
  });

  // ============================================
  // STANDARD LIBRARY LOADING
  // ============================================
  describe('standard library loading', () => {
    it('creates bare state by default (no options)', () => {
      const lua = new lua_native.init({});
      // Basic Lua works without any libraries
      expect(lua.execute_script('return 1 + 2')).toBe(3);
      expect(lua.execute_script('return "hello"')).toBe('hello');
      // Standard library functions are not available
      expect(() => lua.execute_script('return type(math)')).toThrow(/attempt to call a nil value \(global 'type'\)/);
      expect(() => lua.execute_script('return print("hi")')).toThrow(/attempt to call a nil value \(global 'print'\)/);
    });

    it('loads all libraries with preset "all"', () => {
      const lua = new lua_native.init({}, { libraries: 'all' });
      expect(lua.execute_script('return math.floor(3.7)')).toBe(3);
      expect(lua.execute_script('return string.upper("hello")')).toBe('HELLO');
      expect(lua.execute_script('return type(io)')).toBe('table');
      expect(lua.execute_script('return type(os)')).toBe('table');
      expect(lua.execute_script('return type(debug)')).toBe('table');
    });

    it('loads safe libraries with preset "safe"', () => {
      const lua = new lua_native.init({}, { libraries: 'safe' });
      // Safe libs should be available
      expect(lua.execute_script('return math.floor(3.7)')).toBe(3);
      expect(lua.execute_script('return string.upper("hello")')).toBe('HELLO');
      expect(lua.execute_script('return type(table)')).toBe('table');
      expect(lua.execute_script('return type(coroutine)')).toBe('table');
      // Dangerous libs should NOT be available
      expect(lua.execute_script('return type(io)')).toBe('nil');
      expect(lua.execute_script('return type(os)')).toBe('nil');
      expect(lua.execute_script('return type(debug)')).toBe('nil');
    });

    it('throws on unknown preset string', () => {
      expect(() => new lua_native.init({}, { libraries: 'invalid' as any })).toThrow(
        /libraries must be 'all', 'safe', 'sandbox', or an array/
      );
    });

    it('loads only selected libraries', () => {
      const lua = new lua_native.init({}, { libraries: ['base', 'string', 'math'] });
      expect(lua.execute_script('return math.floor(3.7)')).toBe(3);
      expect(lua.execute_script('return string.upper("hello")')).toBe('HELLO');
      expect(lua.execute_script('return type(print)')).toBe('function');
    });

    it('omitted libraries are not available', () => {
      const lua = new lua_native.init({}, { libraries: ['base', 'string'] });
      expect(lua.execute_script('return type(math)')).toBe('nil');
      expect(lua.execute_script('return type(io)')).toBe('nil');
      expect(lua.execute_script('return type(os)')).toBe('nil');
      expect(lua.execute_script('return type(debug)')).toBe('nil');
    });

    it('empty libraries array creates a bare Lua state', () => {
      const lua = new lua_native.init({}, { libraries: [] });
      expect(() => lua.execute_script('return type(math)')).toThrow(/attempt to call a nil value \(global 'type'\)/);
      expect(() => lua.execute_script('return print("hi")')).toThrow(/attempt to call a nil value \(global 'print'\)/);
      expect(lua.execute_script('return 1 + 2')).toBe(3);
      expect(lua.execute_script('return "hello"')).toBe('hello');
    });

    it('throws on unknown library name', () => {
      expect(() => new lua_native.init({}, { libraries: ['nonexistent'] })).toThrow(
        "Unknown Lua library: 'nonexistent'"
      );
    });

    it('can load individual libraries', () => {
      const lua = new lua_native.init({}, { libraries: ['base', 'math'] });
      expect(lua.execute_script('return math.pi')).toBeCloseTo(3.14159, 4);
      expect(lua.execute_script('return type(string)')).toBe('nil');
    });

    it('callbacks work with selective libraries', () => {
      const lua = new lua_native.init(
        { double: (x: any) => (x as number) * 2 },
        { libraries: ['base'] }
      );
      expect(lua.execute_script('return double(21)')).toBe(42);
    });

    it('coroutine library can be loaded selectively', () => {
      const lua = new lua_native.init({}, { libraries: ['base', 'coroutine'] });
      expect(lua.execute_script('return type(coroutine)')).toBe('table');
      expect(lua.execute_script('return type(coroutine.yield)')).toBe('function');
    });

    it('table library can be loaded selectively', () => {
      const lua = new lua_native.init({}, { libraries: ['base', 'table'] });
      const result = lua.execute_script(`
        local t = {3, 1, 2}
        table.sort(t)
        return t[1], t[2], t[3]
      `);
      expect(result).toEqual([1, 2, 3]);
    });

    it('utf8 library can be loaded selectively', () => {
      const lua = new lua_native.init({}, { libraries: ['base', 'utf8'] });
      expect(lua.execute_script('return type(utf8)')).toBe('table');
    });
  });

  // ============================================
  // ASYNC EXECUTION
  // ============================================
  describe('async execution', () => {
    it('resolves with correct value', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = await lua.execute_script_async('return 6 * 7');
      expect(result).toBe(42);
    });

    it('resolves with multiple return values', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = await lua.execute_script_async("return 1, 'two', true");
      expect(result).toEqual([1, 'two', true]);
    });

    it('resolves with undefined for no return', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = await lua.execute_script_async('local x = 1');
      expect(result).toBeUndefined();
    });

    it('rejects on Lua errors', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      await expect(lua.execute_script_async("error('boom')")).rejects.toThrow('boom');
    });

    it('rejects on syntax errors', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      await expect(lua.execute_script_async('return %%%')).rejects.toThrow(/unexpected symbol/);
    });

    it('rejects when calling JS callbacks', async () => {
      const lua = new lua_native.init({
        greet: () => 'hello',
      }, ALL_LIBS);
      await expect(lua.execute_script_async('return greet()')).rejects.toThrow('async mode');
    });

    it('works with stdlib functions', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = await lua.execute_script_async("return string.upper('hello')");
      expect(result).toBe('HELLO');
    });

    it('returns tables correctly', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const result = await lua.execute_script_async("return {a = 1, b = 'two'}");
      expect(result).toEqual({ a: 1, b: 'two' });
    });

    it('is_busy returns false after completion', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      await lua.execute_script_async('return 1');
      expect(lua.is_busy()).toBe(false);
    });

    it('allows sync calls after async completes', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      await lua.execute_script_async('return 1');
      const result = lua.execute_script('return 2 + 3');
      expect(result).toBe(5);
    });

    it('execute_file_async works', async () => {
      const fs = await import('fs');
      const path = await import('path');
      const os = await import('os');
      const tmpFile = path.join(os.tmpdir(), `lua-async-test-${Date.now()}.lua`);
      fs.writeFileSync(tmpFile, 'return 6 * 7');
      try {
        const lua = new lua_native.init({}, ALL_LIBS);
        const result = await lua.execute_file_async(tmpFile);
        expect(result).toBe(42);
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it('execute_file_async rejects on file not found', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      await expect(lua.execute_file_async('/nonexistent/file.lua')).rejects.toThrow(/cannot open/);
    });

    it('concurrent execution across contexts', async () => {
      const contexts = Array.from({ length: 4 }, () =>
        new lua_native.init({}, ALL_LIBS)
      );
      const results = await Promise.all(
        contexts.map((lua, i) =>
          lua.execute_script_async(`return ${i + 1} * 10`)
        )
      );
      expect(results).toEqual([10, 20, 30, 40]);
    });
  });

  // ============================================
  // MODULE / REQUIRE INTEGRATION
  // ============================================
  describe('module / require integration', () => {
    describe('add_search_path', () => {
      it('loads a Lua module from a search path', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-modules-'));
        const modPath = path.join(tmpDir, 'mymod.lua');
        fs.writeFileSync(modPath, `
          local M = {}
          function M.greet(name)
            return "Hello, " .. name
          end
          M.version = 42
          return M
        `);

        try {
          const lua = new lua_native.init({}, ALL_LIBS);
          lua.add_search_path(path.join(tmpDir, '?.lua'));
          const result = lua.execute_script(`
            local mymod = require('mymod')
            return mymod.greet('World'), mymod.version
          `);
          expect(result).toEqual(['Hello, World', 42]);
        } finally {
          fs.unlinkSync(modPath);
          fs.rmdirSync(tmpDir);
        }
      });

      it('loads a module from a fixture directory', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fixtureDir = path.resolve(__dirname, '../fixtures/modules');
        lua.add_search_path(path.join(fixtureDir, '?.lua'));
        const result = lua.execute_script(`
          local testmod = require('testmod')
          return testmod.add(3, 4), testmod.name
        `);
        expect(result).toEqual([7, 'testmod']);
      });

      it('supports multiple search paths', () => {
        const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-mods1-'));
        const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-mods2-'));
        fs.writeFileSync(path.join(dir1, 'mod_a.lua'), 'return { x = 1 }');
        fs.writeFileSync(path.join(dir2, 'mod_b.lua'), 'return { y = 2 }');

        try {
          const lua = new lua_native.init({}, ALL_LIBS);
          lua.add_search_path(path.join(dir1, '?.lua'));
          lua.add_search_path(path.join(dir2, '?.lua'));

          expect(lua.execute_script("return require('mod_a').x")).toBe(1);
          expect(lua.execute_script("return require('mod_b').y")).toBe(2);
        } finally {
          fs.unlinkSync(path.join(dir1, 'mod_a.lua'));
          fs.unlinkSync(path.join(dir2, 'mod_b.lua'));
          fs.rmdirSync(dir1);
          fs.rmdirSync(dir2);
        }
      });

      it('throws when package library is not loaded', () => {
        const lua = new lua_native.init({}, { libraries: ['base'] });
        expect(() => lua.add_search_path('./?.lua')).toThrow(/package/);
      });

      it('throws when path has no ? placeholder', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.add_search_path('./modules/foo.lua')).toThrow(/\?/);
      });

      it('throws on non-string argument', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).add_search_path(42)).toThrow(/Expected string argument/);
      });

      it('require caches the module (loaded once)', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-cache-'));
        fs.writeFileSync(path.join(tmpDir, 'counter.lua'), `
          local M = { count = 0 }
          M.count = M.count + 1
          return M
        `);

        try {
          const lua = new lua_native.init({}, ALL_LIBS);
          lua.add_search_path(path.join(tmpDir, '?.lua'));
          lua.execute_script(`
            local c1 = require('counter')
            local c2 = require('counter')
            assert(c1 == c2, "require should cache modules")
          `);
        } finally {
          fs.unlinkSync(path.join(tmpDir, 'counter.lua'));
          fs.rmdirSync(tmpDir);
        }
      });
    });

    describe('register_module', () => {
      it('registers a module with plain values', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('config', {
          debug: true,
          version: '1.0.0',
          maxRetries: 3,
        });
        expect(lua.execute_script("return require('config').debug")).toBe(true);
        expect(lua.execute_script("return require('config').version")).toBe('1.0.0');
        expect(lua.execute_script("return require('config').maxRetries")).toBe(3);
      });

      it('registers a module with functions', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('math_utils', {
          clamp: (...args: any[]) => {
            const [x, min, max] = args as number[];
            return Math.min(Math.max(x, min), max);
          },
          lerp: (...args: any[]) => {
            const [a, b, t] = args as number[];
            return a + (b - a) * t;
          },
        });
        expect(lua.execute_script("return require('math_utils').clamp(15, 0, 10)")).toBe(10);
        expect(lua.execute_script("return require('math_utils').clamp(-5, 0, 10)")).toBe(0);
        expect(lua.execute_script("return require('math_utils').lerp(0, 100, 0.5)")).toBe(50);
      });

      it('registers a module with mixed functions and values', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('utils', {
          version: '2.0',
          double: (...args: any[]) => (args[0] as number) * 2,
        });
        expect(lua.execute_script("return require('utils').version")).toBe('2.0');
        expect(lua.execute_script("return require('utils').double(21)")).toBe(42);
      });

      it('module is cached by require', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('singleton', { id: 1 });
        lua.execute_script(`
          local a = require('singleton')
          local b = require('singleton')
          assert(a == b, "require should return the same table")
        `);
      });

      it('overwrites existing module on re-register', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('mymod', { value: 1 });
        expect(lua.execute_script("return require('mymod').value")).toBe(1);

        // Re-register overwrites package.loaded directly
        lua.register_module('mymod', { value: 2 });
        expect(lua.execute_script("return require('mymod').value")).toBe(2);
      });

      it('throws when package library is not loaded', () => {
        const lua = new lua_native.init({}, { libraries: ['base'] });
        expect(() => lua.register_module('mod', { x: 1 })).toThrow(/package/);
      });

      it('throws on invalid arguments', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).register_module(42, {})).toThrow(/Expected \(string, object\)/);
        expect(() => (lua as any).register_module('mod')).toThrow(/Expected \(string, object\)/);
      });

      it('module functions receive correct arguments from Lua', () => {
        let receivedArgs: any[] = [];
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('capture', {
          capture: (...args: any[]) => {
            receivedArgs = [...args];
            return null;
          },
        });
        lua.execute_script("require('capture').capture(1, 'hello', true)");
        expect(receivedArgs).toEqual([1, 'hello', true]);
      });

      it('requiring an unknown module still errors', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.execute_script("require('nonexistent')")).toThrow(/module 'nonexistent' not found/);
      });

      it('registered module does not pollute global namespace', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('secret', { value: 42 });
        expect(lua.execute_script("return type(secret)")).toBe('nil');
        expect(lua.execute_script("return require('secret').value")).toBe(42);
      });

      it('works alongside add_search_path', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-mixed-'));
        fs.writeFileSync(path.join(tmpDir, 'filemod.lua'),
          "return { source = 'file' }");

        try {
          const lua = new lua_native.init({}, ALL_LIBS);
          lua.add_search_path(path.join(tmpDir, '?.lua'));
          lua.register_module('jsmod', { source: 'js' });

          expect(lua.execute_script("return require('filemod').source")).toBe('file');
          expect(lua.execute_script("return require('jsmod').source")).toBe('js');
        } finally {
          fs.unlinkSync(path.join(tmpDir, 'filemod.lua'));
          fs.rmdirSync(tmpDir);
        }
      });
    });

    describe('busy state', () => {
      it('add_search_path works after async completes', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        await lua.execute_script_async("return 1");
        lua.add_search_path('./?.lua');
      });

      it('register_module works after async completes', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        await lua.execute_script_async("return 1");
        lua.register_module('mod', { x: 1 });
      });
    });
  });

  // ============================================
  // CONTEXT CLOSE (C2, CONTEXT-TEARDOWN-PLAN, August 7, 2026)
  // ============================================
  describe('dispose() — ending a context', () => {
    it('ends the state and refuses every subsequent call', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(lua.execute_script('return 6 * 7')).toBe(42);
      lua.dispose();

      expect(() => lua.execute_script('return 1')).toThrow(/context has been closed/);
      expect(() => lua.info()).toThrow(/context has been closed/);
      expect(() => lua.reset()).toThrow(/context has been closed/);
      expect(() => lua.gc('collect')).toThrow(/context has been closed/);
      expect(() => lua.set_global('x', 1)).toThrow(/context has been closed/);
    });

    it('invalidates every outstanding handle, naming the close', () => {
      // Not "replaced by reset()", which the first draft said — that is another
      // state's story, and the third liveness flag exists to tell them apart.
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = { a = 1 }');
      const handle = lua.get_global_ref('t');
      const fn = lua.execute_script('return function() return 1 end') as () => unknown;
      lua.dispose();

      expect(() => handle.get('a')).toThrow(/has been closed/);
      expect(() => fn()).toThrow(/has been closed/);
    });

    it('is idempotent', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.dispose();
      expect(() => lua.dispose()).not.toThrow();
      expect(() => lua.dispose()).not.toThrow();
    });

    it('leaves close(coroutine) alone', () => {
      // close(coroutine) is unaffected: dispose() is the context verb.
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine('return function() coroutine.yield(1) end');
      lua.resume(coro);
      expect(() => lua.close(coro)).not.toThrow();
      // ...and the context is still alive after closing a coroutine.
      expect(lua.execute_script('return 1')).toBe(1);
    });

    it('releases the Lua memory without waiting for a collection', () => {
      // The point of the feature. No global.gc() anywhere in this test.
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = {} for i = 1, 20000 do t[i] = ("x"):rep(50) end');
      expect(lua.info().memoryBytes).toBeGreaterThan(1_000_000);
      lua.dispose();
      expect(() => lua.info()).toThrow(/context has been closed/);
    });

    it('survives the collection of a disposed context', async () => {
      // The C2 defect this pins: ~LuaContext calls DetachRuntimeHandlers on
      // every context, which re-installs the execution hook — and after
      // dispose() that was lua_sethook(nullptr, ...), a segfault at whatever
      // later moment the context happened to be collected.
      for (let i = 0; i < 30; i += 1) {
        const doomed = new lua_native.init({}, ALL_LIBS);
        doomed.execute_script('t = {} for j = 1, 100 do t[j] = j end');
        const handle = doomed.get_global_ref('t');
        doomed.dispose();
        expect(() => handle.get(1)).toThrow(/has been closed/);
      }
      // Give the collector a chance to run the finalizers for all of them.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const survivor = new lua_native.init({}, ALL_LIBS);
      expect(survivor.execute_script('return 1 + 1')).toBe(2);
    });

    it('treats cancel() on a closed context as a no-op', () => {
      // cancel() is deliberately outside the occupancy guards so it can work
      // mid-run, which makes it the one path close() must guard by hand.
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.dispose();
      expect(() => lua.cancel()).not.toThrow();
    });

    it('is refused while an async run holds the state', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const running = lua.execute_script_async('local s = 0 for i = 1, 200000 do s = s + i end return s');
      expect(() => lua.dispose()).toThrow(/async|in flight|busy/i);
      await running;
      expect(() => lua.dispose()).not.toThrow();
    });

    it('is refused from inside a host callback, where Lua holds the state', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let inner: string | null = null;
      lua.set_global('tryClose', () => {
        try { lua.dispose(); inner = 'no throw'; } catch (e) { inner = (e as Error).message; }
      });
      lua.execute_script('tryClose()');
      expect(inner).toMatch(/dispose\(\)/);
      // ...and the context survived the attempt.
      expect(lua.execute_script('return 1')).toBe(1);
    });
  });

  // ============================================
  // DEBUG INTROSPECTION (R1, FIDELITY-AND-REACH-PLAN, August 7, 2026)
  // ============================================
  describe('get_stack / get_locals', () => {
    it('reports an empty stack when nothing is executing', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(lua.get_stack()).toEqual([]);
    });

    it('reports the live frames from inside a host callback', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let frames: ReturnType<typeof lua.get_stack> = [];
      lua.set_global('inspect', () => { frames = lua.get_stack({ maxLevels: 5 }); });
      lua.execute_script(
        'function outer(a) local secret = a * 2 inspect() return secret end',
        { chunkName: '@demo.lua' }
      );
      lua.execute_script('return outer(21)');

      expect(frames.length).toBeGreaterThanOrEqual(2);
      expect(frames[0].what).toBe('C');           // the host callback itself
      const lua_frame = frames.find((f) => f.what === 'Lua');
      expect(lua_frame).toBeDefined();
      // The chunk name from T3 is what makes this legible.
      expect(lua_frame!.shortSource).toBe('demo.lua');
      expect(lua_frame!.currentLine).toBeGreaterThan(0);
    });

    it('reads the values of a running function\'s locals', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let locals: Array<{ name: string; value: unknown }> = [];
      lua.set_global('inspect', () => { locals = lua.get_locals(1); });
      lua.execute_script('function outer(a) local secret = a * 2 local tag = "hi" inspect() end');
      lua.execute_script('outer(21)');

      expect(locals).toEqual([
        { name: 'a', value: 21, index: 1 },
        { name: 'secret', value: 42, index: 2 },
        { name: 'tag', value: 'hi', index: 3 },
      ]);
    });

    it('works from inside a debug hook, which is the breakpoint case', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let snapshot: { frame: string; locals: Array<{ name: string; value: unknown }> } | null = null;
      lua.set_hook((_event, line) => {
        if (line === 3 && !snapshot) {
          const st = lua.get_stack({ maxLevels: 3 });
          snapshot = { frame: `${st[0].shortSource}:${st[0].currentLine}`, locals: lua.get_locals(0) };
          lua.remove_hook();
        }
      }, { line: true });
      lua.execute_script(
        'local function f(n)\n  local doubled = n * 2\n  local tag = "row"\n  return doubled\nend\nreturn f(5)',
        { chunkName: '@work.lua' }
      );

      expect(snapshot).not.toBeNull();
      expect(snapshot!.frame).toBe('work.lua:3');
      // `tag` is declared on the line that has not run yet, so it is not in
      // scope — Lua's scoping, not an omission.
      expect(snapshot!.locals).toEqual([
        { name: 'n', value: 5, index: 1 },
        { name: 'doubled', value: 10, index: 2 },
      ]);
    });

    // The readers walk the thread that reached the host, not the main state.
    // Before this they reported the resumer's frames inside a coroutine, with
    // none of the coroutine's locals.
    const COROUTINE_SCRIPT =
      'local co = coroutine.create(function(n)\n' +
      '  local inside = n + 1\n' +
      '  return inside\n' +
      'end)\n' +
      'local ok, v = coroutine.resume(co, 41)\n' +
      'return v';

    it('reads a coroutine\'s own frames and locals from a hook that fires in it', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let frames: ReturnType<typeof lua.get_stack> | null = null;
      let locals: Array<{ name: string; value: unknown }> = [];
      lua.set_hook((_event, line) => {
        if (line === 3 && !frames) {
          frames = lua.get_stack();
          locals = lua.get_locals(0);
        }
      }, { line: true });
      expect(lua.execute_script(COROUTINE_SCRIPT, { chunkName: '@co.lua' })).toBe(42);

      expect(frames).not.toBeNull();
      // The coroutine's stack is its one function; the main chunk that resumed
      // it is on another thread and must not appear.
      expect(frames!.map((f) => `${f.shortSource}:${f.currentLine}:${f.what}`))
        .toEqual(['co.lua:3:Lua']);
      expect(locals).toEqual([
        { name: 'n', value: 41, index: 1 },
        { name: 'inside', value: 42, index: 2 },
      ]);
    });

    it('reads a coroutine\'s frames from a host callback it calls, and nests', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let outer: Array<{ name: string; value: unknown }> = [];
      let nested: ReturnType<typeof lua.get_stack> = [];
      let after: Array<{ name: string; value: unknown }> = [];
      lua.set_global('probe', () => { nested = lua.get_stack(); });
      lua.set_global('inspect', () => {
        outer = lua.get_locals(1);
        // A re-entrant run on the main state opens its own window...
        lua.execute_script('probe()');
        // ...and closing it hands the coroutine back.
        after = lua.get_locals(1);
      });
      const result = lua.execute_script(
        'local co = coroutine.wrap(function(n)\n' +
        '  local inside = n + 1\n' +
        '  inspect()\n' +
        '  return inside\n' +
        'end)\n' +
        'return co(41)',
      );

      expect(result).toBe(42);
      expect(outer).toEqual([
        { name: 'n', value: 41, index: 1 },
        { name: 'inside', value: 42, index: 2 },
      ]);
      expect(after).toEqual(outer);
      // probe ran on the main state, so its stack is the main state's: probe,
      // the nested chunk, then the coroutine.wrap function and the outer chunk
      // that called it. The coroutine's own function is not among them.
      expect(nested.map((f) => f.what)).toEqual(['C', 'main', 'C', 'main']);
    });

    it('gives each local Lua\'s own index, which tells shadowed names apart', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let locals: Array<{ name: string; value: unknown; index: number }> = [];
      lua.set_global('inspect', () => { locals = lua.get_locals(1); });
      lua.execute_script(
        'local x = 1\n' +
        'for i = 1, 1 do\n' +
        '  local x = 2\n' +
        '  inspect()\n' +
        'end',
      );
      const xs = locals.filter((l) => l.name === 'x');
      expect(xs.map((l) => l.value)).toEqual([1, 2]);
      // Same name, different slots — and the numeric for loop's hidden
      // control slots sit between them, so the indices are not 1 and 2.
      expect(xs[0].index).toBe(1);
      expect(xs[1].index).toBeGreaterThan(2);
      expect(locals.find((l) => l.name === 'i')!.index).toBe(xs[1].index - 1);
    });

    // The issue's repro: `score` is an upvalue of `_update`, so get_locals
    // never reported it.
    const UPDATE_SCRIPT =
      'local score = 7\n' +
      'function _update()\n' +
      '  local dx = 1\n' +
      '  score = score + dx\n' +
      '  return score\n' +
      'end';

    it('reports a frame\'s upvalues, which get_locals does not', () => {
      const lua = new lua_native.init({}, { libraries: 'sandbox' });
      lua.execute_script(UPDATE_SCRIPT, { chunkName: '@main.lua' });
      let locals: unknown[] = [];
      let upvalues: unknown[] = [];
      lua.set_hook((_e, line) => {
        if (line === 4) {
          locals = lua.get_locals(0);
          upvalues = lua.get_upvalues(0);
        }
      }, { line: true });
      expect(lua.call('_update')).toBe(8);

      expect(locals).toEqual([{ name: 'dx', value: 1, index: 1 }]);
      expect(upvalues).toEqual([{ name: 'score', value: 7, index: 1 }]);
    });

    it('skips _ENV but keeps Lua\'s numbering for what follows it', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let upvalues: Array<{ name: string; value: unknown; index: number }> = [];
      lua.set_global('inspect', () => { upvalues = lua.get_upvalues(1); });
      // `print` is a global, so _ENV is captured first; `a` and `b` after it.
      lua.execute_script(
        'local a, b = 10, "z"\n' +
        'local function f()\n' +
        '  local _ = print\n' +
        '  inspect()\n' +
        '  return a, b\n' +
        'end\n' +
        'f()',
      );
      expect(upvalues.map((u) => u.name)).toEqual(['a', 'b']);
      expect(upvalues.map((u) => u.value)).toEqual([10, 'z']);
      expect(upvalues.map((u) => u.index)).toEqual([2, 3]);
    });

    it('reports no upvalues for a C frame, and refuses a missing one', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let at_c: unknown = null;
      lua.set_global('inspect', () => { at_c = lua.get_upvalues(0); });
      lua.execute_script('inspect()');
      // Level 0 is the host function: a C closure whose upvalue Lua leaves
      // unnamed.
      expect(at_c).toEqual([]);

      expect(() => lua.get_upvalues(99)).toThrow(/no stack frame at level 99/);
      expect(() => lua.get_upvalues(-1)).toThrow(/non-negative/);
      expect(() => (lua as any).get_upvalues()).toThrow(/requires a stack level/);
    });

    it('reads a coroutine\'s upvalues from a hook that fires in it', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let upvalues: unknown = null;
      lua.set_hook((_e, line) => {
        if (line === 3 && upvalues === null) upvalues = lua.get_upvalues(0);
      }, { line: true });
      lua.execute_script(
        'local base = 100\n' +
        'local co = coroutine.wrap(function()\n' +
        '  return base + 1\n' +
        'end)\n' +
        'return co()',
      );
      expect(upvalues).toEqual([{ name: 'base', value: 100, index: 1 }]);
    });

    describe('set_local / set_upvalue', () => {
      const SCRIPT =
        'local score = 7\n' +
        'function _update()\n' +
        '  local dx = 1\n' +
        '  score = score + dx\n' +
        '  return score\n' +
        'end';
      const setup = () => {
        const lua = new lua_native.init({}, { libraries: 'sandbox' });
        lua.execute_script(SCRIPT, { chunkName: '@main.lua' });
        return lua;
      };

      it('writes a local by the index get_locals reports', () => {
        const lua = setup();
        lua.set_hook((_e, line) => {
          if (line === 4) {
            const dx = lua.get_locals(0).find((v) => v.name === 'dx')!;
            lua.set_local(0, dx.index, 10);
          }
        }, { line: true });
        expect(lua.call('_update')).toBe(17);
      });

      it('writes an upvalue, which every later call then sees', () => {
        const lua = setup();
        lua.set_hook((_e, line) => {
          if (line === 3) {
            lua.set_upvalue(0, lua.get_upvalues(0)[0].index, 100);
            lua.remove_hook();
          }
        }, { line: true });
        expect(lua.call('_update')).toBe(101);
        // The variable itself changed, not a copy in one frame.
        expect(lua.call('_update')).toBe(102);
      });

      it('tells shadowed locals apart by index', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('poke', () => {
          const inner = lua.get_locals(1).filter((v) => v.name === 'x')[1];
          lua.set_local(1, inner.index, 'inner');
        });
        const out = lua.execute_script(
          'local x = "outer"\n' +
          'local seen\n' +
          'do\n' +
          '  local x = 0\n' +
          '  poke()\n' +
          '  seen = x\n' +
          'end\n' +
          'return x, seen',
        );
        expect(out).toEqual(['outer', 'inner']);
      });

      it('converts the value as set_global does, functions included', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('poke', () => {
          const f = lua.get_locals(1).find((v) => v.name === 'f')!;
          lua.set_local(1, f.index, (n: number) => n * 3);
        });
        expect(lua.execute_script('local f = 0\npoke()\nreturn f(14)')).toBe(42);
      });

      it('writes _ENV, which get_upvalues skips but its numbering leaves room for', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('poke', () => {
          // f's upvalues: _ENV (1, skipped by the reader), then nothing else.
          expect(lua.get_upvalues(1)).toEqual([]);
          lua.set_upvalue(1, 1, { answer: 42 });
        });
        expect(lua.execute_script(
          'local function f()\n  poke()\n  return answer\nend\nreturn f()',
        )).toBe(42);
      });

      it('writes a coroutine\'s locals from a hook that fires in it', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_hook((_e, line) => {
          if (line === 3) {
            const n = lua.get_locals(0).find((v) => v.name === 'n')!;
            lua.set_local(0, n.index, 1000);
            lua.remove_hook();
          }
        }, { line: true });
        expect(lua.execute_script(
          'local co = coroutine.wrap(function(n)\n' +
          '  local unused = 0\n' +
          '  return n + 1\n' +
          'end)\n' +
          'return co(41)',
        )).toBe(1001);
      });

      it('refuses a missing frame, a missing slot, a temporary and a C function\'s slots', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.set_local(0, 1, 1)).toThrow(/no stack frame at level 0/);
        expect(() => lua.set_upvalue(0, 1, 1)).toThrow(/no stack frame at level 0/);

        const errors: string[] = [];
        const attempt = (fn: () => void) => {
          try { fn(); errors.push('ok'); } catch (e) {
            errors.push(`${(e as Error).name}: ${(e as Error).message}`);
          }
        };
        lua.set_global('poke', () => {
          // Level 0 is this host function: a C closure, called with one argument.
          attempt(() => lua.set_local(0, 1, 5));
          attempt(() => lua.set_upvalue(0, 1, 5));
          // Level 1 is the loop body; the slot before `i` is the loop's own state.
          const i = lua.get_locals(1).find((v) => v.name === 'i')!;
          attempt(() => lua.set_local(1, i.index - 1, 5));
          attempt(() => lua.set_local(1, 99, 5));
          attempt(() => lua.set_upvalue(1, 99, 5));
        });
        expect(lua.execute_script('local n = 0\nfor i = 1, 1 do poke(i) n = n + i end\nreturn n')).toBe(1);

        expect(errors).toEqual([
          'RangeError: set_local(): local 1 at level 0 belongs to a C function or is a compiler temporary, and cannot be written',
          'RangeError: set_upvalue(): upvalue 1 at level 0 belongs to a C function or is a compiler temporary, and cannot be written',
          expect.stringMatching(/^RangeError: set_local\(\): local \d+ at level 1 belongs to a C function or is a compiler temporary/),
          'RangeError: set_local(): no local 99 at level 1; call get_locals() to see the indices',
          'RangeError: set_upvalue(): no upvalue 99 at level 1; call get_upvalues() to see the indices',
        ]);
      });

      it('validates its arguments', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).set_local(0, 1)).toThrow(/requires a stack level, an index and a value/);
        expect(() => (lua as any).set_upvalue('0', 1, 1)).toThrow(/requires a stack level, an index and a value/);
        expect(() => lua.set_local(-1, 1, 1)).toThrow(/level must be a non-negative integer/);
        expect(() => lua.set_local(0, 0, 1)).toThrow(/index must be a positive integer/);
        expect(() => lua.set_upvalue(0, 1.5, 1)).toThrow(/index must be a positive integer/);
      });

      it('sweeps the callback a refused function value minted', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let after = -1;
        lua.set_global('poke', () => {
          const before = lua.info().bindingRefs.callbacks;
          expect(() => lua.set_local(1, 99, () => 1)).toThrow(/no local 99/);
          after = lua.info().bindingRefs.callbacks - before;
        });
        lua.execute_script('poke()');
        expect(after).toBe(0);
      });

      it('is refused while a worker-thread run holds the state', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const running = lua.execute_script_async('local s = 0 for i = 1, 200000 do s = s + i end return s');
        expect(() => lua.set_local(0, 1, 1)).toThrow(/async operation|in flight|busy/i);
        expect(() => lua.set_upvalue(0, 1, 1)).toThrow(/async operation|in flight|busy/i);
        await running;
      });
    });

    // Every callback Lua can reach, not only hooks and host functions, reads
    // the coroutine it was called from. Each case runs `body` inside a
    // coroutine whose own local is `marker`; level 1 is the coroutine body
    // (level 0 being the C function that called the callback).
    describe('every callback reads the coroutine it was called from', () => {
      const inCoroutine = (body: string) =>
        'local co = coroutine.wrap(function()\n' +
        '  local marker = 1\n' +
        '  ' + body + '\n' +
        'end)\n' +
        'local outer = 2\n' +
        'co()';
      const seen = (lua: any) => ({
        what: lua.get_stack().map((f: any) => f.what),
        locals: lua.get_locals(1).map((v: any) => v.name),
      });
      const EXPECTED = { what: ['C', 'Lua'], locals: ['marker'] };

      it('print and io.write', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const got: unknown[] = [];
        lua.set_print_handler(() => { got.push(seen(lua)); });
        lua.execute_script(inCoroutine('print("p") io.write("w")'));
        expect(got).toEqual([EXPECTED, EXPECTED]);
      });

      it('io.read', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let got: unknown = null;
        lua.set_read_handler(() => { got = seen(lua); return 'line'; });
        lua.execute_script(inCoroutine('local _ = io.read("l")'));
        expect(got).toEqual(EXPECTED);
      });

      it('the file reader', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let got: unknown = null;
        lua.set_file_reader((path) => {
          if (path !== '/m.lua') return null;
          got = seen(lua);
          return 'return 1';
        });
        lua.execute_script(inCoroutine('dofile("/m.lua")'));
        expect(got).toEqual(EXPECTED);
      });

      it('a JS searcher', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let got: unknown = null;
        lua.add_searcher((name) => {
          if (name !== 'virt') return null;
          got = seen(lua);
          return 'return {}';
        });
        lua.execute_script(inCoroutine('require("virt")'));
        // The searcher runs under require's own C frames, so level 1 is not
        // the body here; the stack still ends at the coroutine's body rather
        // than reaching the main chunk.
        const st = got as { what: string[] };
        expect(st.what[st.what.length - 1]).toBe('Lua');
        expect(st.what).not.toContain('main');
      });

      it('a userdata property getter and setter', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const got: unknown[] = [];
        const obj = {
          get x() { got.push(seen(lua)); return 1; },
          set x(_v: number) { got.push(seen(lua)); },
        };
        lua.set_userdata('obj', obj, { readable: true, writable: true });
        lua.execute_script(inCoroutine('local _ = obj.x obj.x = 5'));
        // By the write, `_` from the read is in scope too.
        expect(got).toEqual([EXPECTED, { what: ['C', 'Lua'], locals: ['marker', '_'] }]);
      });
    });

    it('refuses a level that does not exist rather than returning nothing', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.get_locals(99))
        .toThrow(/no stack frame at level 99/);
      expect(() => lua.get_locals(-1)).toThrow(/non-negative/);
      expect(() => (lua as any).get_locals()).toThrow(/requires a stack level/);
      expect(() => lua.get_stack({ maxLevels: -1 })).toThrow(/non-negative/);
    });

    it('is refused while a worker-thread run holds the state', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const running = lua.execute_script_async('local s = 0 for i = 1, 200000 do s = s + i end return s');
      expect(() => lua.get_stack()).toThrow(/async operation|in flight|busy/i);
      expect(() => lua.get_upvalues(0)).toThrow(/async operation|in flight|busy/i);
      await running;
      expect(lua.get_stack()).toEqual([]);
    });
  });

  // ============================================
  // abort(message?) — stopping a synchronous run from inside it (November 2026)
  // ============================================
  describe('abort()', () => {
    const SCRIPT =
      'local score = 7\n' +
      'function _update()\n' +
      '  local dx = 1\n' +
      '  score = score + dx\n' +
      '  return score\n' +
      'end';
    const setup = () => {
      const lua = new lua_native.init({}, { libraries: 'sandbox', maxInstructions: 10_000_000, timeout: 2000 });
      lua.execute_script(SCRIPT, { chunkName: '@main.lua' });
      return lua;
    };
    const thrown = (fn: () => unknown): unknown => {
      try { fn(); } catch (e) { return e; }
      return undefined;
    };

    it('stops the run from a line hook, which throws the message exactly', () => {
      const lua = setup();
      lua.set_hook((_e, line) => { if (line === 3) lua.abort('stop'); }, { line: true });
      const e = thrown(() => lua.call('_update')) as Error;
      expect(e).toBeInstanceOf(Error);
      expect(e.message).toBe('stop');
      // The Error built by abort() itself, so its stack is the JS one at the
      // call site — this test file — not a Lua traceback.
      expect(e.stack).toMatch(/lua-native\.spec\.ts/);
      expect(e.stack).not.toMatch(/stack traceback/);
      lua.remove_hook();
      // Stopped before line 4 ran, and the context is usable afterwards.
      expect(lua.call('_update')).toBe(8);
    });

    it('defaults the message, and the first request of a run wins', () => {
      const lua = setup();
      lua.set_hook((_e, line) => {
        if (line === 3) { lua.abort(); lua.abort('second'); }
      }, { line: true });
      expect(() => lua.call('_update')).toThrow(/^execution aborted$/);
    });

    it('cannot be swallowed by a pcall in the script, from a hook or a host function', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let reached = false;
      lua.set_global('mark', () => { reached = true; });
      lua.set_global('stopit', () => { lua.abort('halt'); return 1; });
      expect(() => lua.execute_script(
        'local ok, err = pcall(stopit)\n' +
        'mark()\n' +
        'return "swallowed"',
      )).toThrow(/^halt$/);
      expect(reached).toBe(false);

      lua.set_hook((_e, line) => { if (line === 2) lua.abort('from hook'); }, { line: true });
      expect(() => lua.execute_script(
        'local ok = pcall(function()\n' +
        '  local x = 1\n' +
        'end)\n' +
        'mark()\n' +
        'return ok',
      )).toThrow(/^from hook$/);
      expect(reached).toBe(false);
    });

    it('reaches a coroutine that catches it, even one created with no hook', () => {
      // No limits and no set_hook: the coroutine is created hookless.
      const lua = new lua_native.init({}, ALL_LIBS);
      let survived = false;
      lua.set_global('stopit', () => { lua.abort('in coroutine'); });
      lua.set_global('mark', () => { survived = true; });
      expect(() => lua.execute_script(
        'local co = coroutine.create(function()\n' +
        '  pcall(stopit)\n' +
        '  mark()\n' +
        'end)\n' +
        'local ok, err = coroutine.resume(co)\n' +
        'mark()\n' +
        'return ok',
      )).toThrow(/^in coroutine$/);
      expect(survived).toBe(false);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('restores the hooks and limits it armed', () => {
      const lua = new lua_native.init({}, { libraries: 'all', maxInstructions: 200_000 });
      lua.set_global('stopit', () => { lua.abort(); });
      expect(() => lua.execute_script(
        'local co = coroutine.wrap(function() stopit() end)\nco()',
      )).toThrow(/^execution aborted$/);
      // The instruction budget counts as it did before: a short loop fits,
      // a long one is still stopped by the limit rather than by abort.
      expect(lua.execute_script('local s = 0 for i = 1, 1000 do s = s + i end return s')).toBe(500500);
      expect(() => lua.execute_script('while true do end')).toThrow(/instruction limit exceeded/);
      // A count hook fires at its own interval again.
      let events = 0;
      lua.set_hook(() => { events++; }, { count: 1000 });
      lua.execute_script('local s = 0 for i = 1, 5000 do s = s + i end');
      expect(events).toBeGreaterThan(5);
      expect(events).toBeLessThan(40);
    });

    it('is refused inside execute_async, like every synchronous method; cancel() stops that run', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('stopit', () => { lua.abort('async stop'); });
      await expect(lua.execute_async('stopit()\nreturn 1'))
        .rejects.toThrow(/busy with an async operation/);
      lua.set_global('cancelit', () => { lua.cancel(); });
      await expect(lua.execute_async('cancelit()\nreturn 1')).rejects.toThrow(/execution cancelled/);
      expect(lua.execute_script('return 3')).toBe(3);
    });

    it('refuses a call with no run to stop, a non-string message, and a worker run', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.abort()).toThrow(/no run to stop/);
      lua.set_global('bad', () => (lua as any).abort({ toString: () => 'x' }));
      expect(() => lua.execute_script('bad()')).toThrow(/requires a string message, or none/);
      const running = lua.execute_script_async('local s = 0 for i = 1, 200000 do s = s + i end return s');
      expect(() => lua.abort()).toThrow(/async operation|in flight|busy/i);
      await running;
    });
  });

  // ============================================
  // tableAs: 'map' (T1, FIDELITY-AND-REACH-PLAN, August 7, 2026)
  // ============================================
  describe("tableAs: 'map'", () => {
    const mapCtx = (extra: Record<string, unknown> = {}) =>
      new lua_native.init({}, { libraries: 'all', tableAs: 'map', ...extra });

    it('keeps a number key and a string key with the same text distinct', () => {
      // The headline: this table loses a value in the default mode.
      const lua = mapCtx();
      const t = lua.execute_script('return {[1]="int", ["1"]="str"}') as Map<unknown, unknown>;
      expect(t).toBeInstanceOf(Map);
      expect(t.size).toBe(2);
      expect(t.get(1)).toBe('int');
      expect(t.get('1')).toBe('str');

      const plain = new lua_native.init({}, { libraries: 'all' });
      expect(plain.execute_script('return {[1]="int", ["1"]="str"}')).toEqual({ '1': 'int' });
    });

    it('carries boolean and float keys', () => {
      const lua = mapCtx();
      const t = lua.execute_script('return {[true]="yes", [false]="no", [3.5]="f"}') as Map<unknown, unknown>;
      expect(t.get(true)).toBe('yes');
      expect(t.get(false)).toBe('no');
      expect(t.get(3.5)).toBe('f');
    });

    it('renders a sequence as a Map keyed 1..n, not as an array', () => {
      // Deliberate: the shape must not depend on whether the table happened to
      // be a sequence.
      const lua = mapCtx();
      const t = lua.execute_script('return {"a","b"}') as Map<unknown, unknown>;
      expect(t).toBeInstanceOf(Map);
      expect([...t]).toEqual([[1, 'a'], [2, 'b']]);
    });

    it('recurses into nested tables', () => {
      const lua = mapCtx();
      const t = lua.execute_script('return {outer={inner=1}}') as Map<string, Map<string, unknown>>;
      expect(t.get('outer')).toBeInstanceOf(Map);
      expect(t.get('outer')!.get('inner')).toBe(1);
    });

    it('gives byte-exact keys under binaryStrings', () => {
      const lua = mapCtx({ binaryStrings: true });
      lua.execute_script('t = {["\\xFF"]=1, ["\\xFE"]=2}');
      const keys = [...(lua.execute_script('return t') as Map<Uint8Array, unknown>).keys()];
      expect(keys.length).toBe(2);
      expect(keys.every((k) => k instanceof Uint8Array)).toBe(true);
    });

    it('round-trips a Map back into Lua with its key types intact', () => {
      // The inbound half — a silent loss LIMITATIONS §5 had no row for until T1.
      const lua = mapCtx();
      const out = lua.execute_script('return {[1]="int", ["1"]="str", [true]="bool"}');
      lua.set_global('rt', out);
      expect(lua.execute_script(
        'return tostring(rt[1]) .. "/" .. tostring(rt["1"]) .. "/" .. tostring(rt[true])'
      )).toBe('int/str/bool');
    });

    it('leaves the default mode stringifying Map keys, as documented', () => {
      const plain = new lua_native.init({}, { libraries: 'all' });
      plain.set_global('m', new Map<unknown, unknown>([[1, 'int'], [true, 'bool']]));
      expect(plain.execute_script('return type(next(m))')).toBe('string');
    });

    it('refuses a Map key that cannot be a Lua table key', () => {
      const lua = mapCtx();
      expect(() => lua.set_global('m', new Map([[{}, 'v']])))
        .toThrow(/cannot be a Lua table key/);
    });

    it('composes with strictConversion, which then has nothing to refuse', () => {
      const lua = mapCtx({ strictConversion: true });
      const t = lua.execute_script('return {[1]="a", ["1"]="b", [true]="c"}') as Map<unknown, unknown>;
      expect(t.size).toBe(3);
    });

    it('still returns a metatabled table as a live Proxy', () => {
      const lua = mapCtx();
      const p = lua.execute_script(
        'return setmetatable({}, { __index = function() return 7 end })'
      ) as Record<string, unknown>;
      expect(p).not.toBeInstanceOf(Map);
      expect(p.anything).toBe(7);
    });

    it('refuses a self-referencing table instead of recursing forever', () => {
      const lua = mapCtx();
      expect(() => lua.execute_script('local t = {} t.self = t return t'))
        .toThrow(/nesting depth exceeds the maximum/);
    });

    it("defaults to 'object', and rejects anything that is neither", () => {
      const plain = new lua_native.init({}, { libraries: 'all', tableAs: 'object' });
      expect(plain.execute_script('return {a=1}')).toEqual({ a: 1 });
      expect(() => new lua_native.init({}, { libraries: 'all', tableAs: 'dict' as never }))
        .toThrow("tableAs must be 'object' or 'map', got 'dict'");
      expect(() => new lua_native.init({}, { libraries: 'all', tableAs: 1 as never }))
        .toThrow("tableAs must be 'object' or 'map'");
    });

    it('survives reset()', () => {
      const lua = mapCtx();
      lua.reset();
      expect(lua.execute_script('return {a=1}')).toBeInstanceOf(Map);
    });
  });

  // ============================================
  // FILESYSTEM POLICY (T2, FIDELITY-AND-REACH-PLAN, August 7, 2026)
  // ============================================
  describe("filesystem: 'deny'", () => {
    const deny = (libraries: 'all' | 'safe' = 'all') =>
      new lua_native.init({}, { libraries, filesystem: 'deny' });

    // The door list is derived from the source, not from LIMITATIONS §1 — which
    // named five and missed the two strongest (package.loadlib and the cpath
    // searchers reach *native* code, not a .lua file).
    it.each([
      ['dofile', 'dofile("/etc/hosts")', 'raises'],
      ['io.lines', 'io.lines("/etc/hosts")', 'raises'],
      ['io.input', 'io.input("/etc/hosts")', 'raises'],
      ['io.output', 'io.output("/tmp/x")', 'raises'],
      ['os.tmpname', 'os.tmpname()', 'raises'],
    ])('denies %s', (_name, expr, _shape) => {
      const lua = deny();
      expect(() => lua.execute_script(expr)).toThrow(/filesystem access denied/);
    });

    it.each([
      ['loadfile', 'loadfile("/tmp/x.lua")'],
      ['package.loadlib', 'package.loadlib("/usr/lib/libSystem.B.dylib", "*")'],
      ['package.searchpath', 'package.searchpath("x", "/?.lua")'],
      ['io.open', 'io.open("/etc/hosts")'],
      ['os.remove', 'os.remove("/tmp/x")'],
      ['os.rename', 'os.rename("/tmp/a", "/tmp/b")'],
    ])('denies %s in its own nil-plus-message idiom', (_name, expr) => {
      // Refusing the way the real function reports failure keeps scripts that
      // already handle a missing file working — and is what the real ones do.
      const lua = deny();
      const [value, message] = lua.execute_script(
        `local a, b = ${expr}; return a, b`
      ) as [unknown, string];
      expect(value).toBeNull();
      expect(message).toMatch(/filesystem access denied/);
    });

    it('denies every filesystem require searcher but keeps require working', () => {
      const lua = deny();
      // Preload and JS searchers still resolve — the configuration that had no
      // expression before: 'safe' reaches the disk, 'sandbox' has no require.
      lua.register_module('hostmod', { answer: 42 });
      expect(lua.execute_script('return require("hostmod").answer')).toBe(42);

      lua.add_searcher((name) => (name === 'jsmod' ? 'return { via = "searcher" }' : null));
      expect(lua.execute_script('return require("jsmod").via')).toBe('searcher');

      // ...and the file searchers report denial rather than searching.
      expect(() => lua.execute_script('return require("nosuchmodule")'))
        .toThrow(/filesystem access denied/);
    });

    it('refuses add_search_path instead of accepting a path it can never consult', () => {
      // capability-matrix found this the moment the config existed: appending to
      // package.path with the path searchers denied is accept-and-retain.
      const lua = deny();
      expect(() => lua.add_search_path('/tmp/?.lua'))
        .toThrow(/filesystem access denied.*register_module\(\) or add_searcher\(\)/s);
    });

    it('holds under the safe preset, where the doors are otherwise open', () => {
      const lua = deny('safe');
      expect(() => lua.execute_script('dofile("/etc/hosts")')).toThrow(/filesystem access denied/);
      expect(lua.execute_script('local lib = package.loadlib("/usr/lib/libSystem.B.dylib", "*"); return lib')).toBeNull();
      expect(lua.execute_script('return type(require)')).toBe('function');
    });

    it('survives reset(), which builds a fresh state with stock libraries', () => {
      const lua = deny();
      lua.reset();
      expect(() => lua.execute_script('dofile("/etc/hosts")')).toThrow(/filesystem access denied/);
      expect(lua.execute_script('local lib = package.loadlib("/x", "y"); return lib')).toBeNull();
    });

    it('lets a file reader serve host content without re-opening the disk', () => {
      // The documented interaction: the option denies the *host filesystem*, not
      // the host. A reader is the host choosing to serve content itself.
      const lua = deny();
      lua.set_file_reader((p) => (p === '/v/x.lua' ? 'return 99' : null));
      expect(lua.execute_script('return dofile("/v/x.lua")')).toBe(99);
      expect(() => lua.execute_script('return dofile("/etc/hosts")')).toThrow(/cannot open/);
    });

    it('leaves process execution alone, which is the documented bound', () => {
      const lua = deny();
      expect(lua.execute_script('return type(os.execute)')).toBe('function');
      expect(lua.execute_script('return type(io.popen)')).toBe('function');
      // ...and the non-file parts of io/os are untouched.
      expect(lua.execute_script('return type(io.write) .. type(os.time)')).toBe('functionfunction');
    });

    it("defaults to 'allow', and rejects anything that is neither", () => {
      const open = new lua_native.init({}, { libraries: 'all' });
      expect(open.execute_script('return type(dofile)')).toBe('function');
      const explicit = new lua_native.init({}, { libraries: 'all', filesystem: 'allow' });
      expect(explicit.execute_script('return type(dofile)')).toBe('function');

      expect(() => new lua_native.init({}, { libraries: 'all', filesystem: 'nope' as never }))
        .toThrow("filesystem must be 'allow' or 'deny', got 'nope'");
      expect(() => new lua_native.init({}, { libraries: 'all', filesystem: true as never }))
        .toThrow("filesystem must be 'allow' or 'deny'");
    });
  });

  // ============================================
  // CHUNK NAMES (T3, FIDELITY-AND-REACH-PLAN, August 7, 2026)
  // ============================================
  describe('chunkName on the source-loading doors', () => {
    // A chunk with a runtime error on line 2, so the name and the line are both
    // visible in the message.
    const FAILS = 'local x = nil\nreturn x.y';

    it('names the chunk in execute_script errors', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_script(FAILS)).toThrow(/\[string "local x = nil/);
      expect(() => lua.execute_script(FAILS, { chunkName: '@config.lua' }))
        .toThrow(/^config\.lua:2:/);
    });

    it("honours Lua's @ and = prefix conventions", () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      // No prefix: still a "source string", so Lua decorates it.
      expect(() => lua.execute_script(FAILS, { chunkName: 'plain' }))
        .toThrow(/\[string "plain"\]:2:/);
      // '=' means print verbatim.
      expect(() => lua.execute_script(FAILS, { chunkName: '=literal' }))
        .toThrow(/^literal:2:/);
    });

    it('names the chunk through execute_script_async (worker thread)', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      await expect(lua.execute_script_async(FAILS, { chunkName: '@worker.lua' }))
        .rejects.toThrow(/^worker\.lua:2:/);
    });

    it('names the chunk through execute_async', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      await expect(lua.execute_async(FAILS, { chunkName: '@async.lua' }))
        .rejects.toThrow(/^async\.lua:2:/);
    });

    it('names the chunk through execute_script_in', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const env = lua.create_environment({});
      expect(() => lua.execute_script_in(env, FAILS, { chunkName: '@env.lua' }))
        .toThrow(/^env\.lua:2:/);
      env.release();
    });

    it('names the chunk of a coroutine body', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const coro = lua.create_coroutine(
        'return function() local x = nil; return x.y end',
        { chunkName: '@co.lua' }
      );
      expect(lua.resume(coro).error).toMatch(/^co\.lua:1:/);
    });

    it('refuses a non-string chunkName and a non-object options bag', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.execute_script('return 1', { chunkName: 42 } as never))
        .toThrow('execute_script() chunkName must be a string');
      expect(() => lua.execute_script('return 1', 'nope' as never))
        .toThrow('execute_script() options must be an object');
      // Absent, undefined and null all mean "no name" rather than an error.
      expect(lua.execute_script('return 1')).toBe(1);
      expect(lua.execute_script('return 2', undefined)).toBe(2);
      expect(lua.execute_script('return 3', null as never)).toBe(3);
    });

    it('leaves the context idle when the options read throws', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      // A getter that throws is user JS running before the worker is queued;
      // is_busy_ must not be left set by it.
      const hostile = { get chunkName(): string { throw new Error('from getter'); } };
      expect(() => lua.execute_script_async('return 1', hostile as never)).toThrow('from getter');
      expect(lua.is_busy()).toBe(false);
      await expect(lua.execute_script_async('return 7')).resolves.toBe(7);
    });
  });

  // ============================================
  // BYTECODE PRECOMPILATION
  // ============================================
  describe('bytecode precompilation', () => {
    describe('compile()', () => {
      it('compiles a script to a bytecode buffer', () => {
        const lua = new lua_native.init();
        const bytecode = lua.compile('return 42');
        expect(bytecode).toBeInstanceOf(Buffer);
        expect(bytecode.length).toBeGreaterThan(0);
      });

      it('throws on syntax error', () => {
        const lua = new lua_native.init();
        expect(() => lua.compile('return +')).toThrow(/unexpected symbol/);
      });

      it('supports stripDebug option', () => {
        const lua = new lua_native.init();
        // Use a chunk with locals and several lines so there is real debug info
        // to strip; a strict inequality means a no-op option fails the test.
        const src = 'local a = 1\nlocal b = 2\nlocal function f(x) return x + a + b end\nreturn f(3)';
        const full = lua.compile(src);
        const stripped = lua.compile(src, { stripDebug: true });
        expect(stripped.length).toBeLessThan(full.length);
        // Stripped bytecode must still run.
        expect(lua.load_bytecode(stripped)).toBe(6);
      });

      it('supports chunkName option (visible in error messages)', () => {
        const lua = new lua_native.init();
        const bytecode = lua.compile('error("test")', { chunkName: '@my-script' });
        expect(() => lua.load_bytecode(bytecode)).toThrow(/my-script/);
      });

      it('compiles without executing', () => {
        const lua = new lua_native.init();
        // If compile executed the code, the global would be set
        lua.compile('x = 999');
        expect(lua.get_global('x')).toBeNull();
      });

      // T3: chunkName was read leniently here — a non-string was ignored and
      // the caller got the default name with no hint why.
      it('refuses a non-string chunkName instead of ignoring it', () => {
        const lua = new lua_native.init();
        expect(() => lua.compile('return 1', { chunkName: 42 } as never))
          .toThrow('compile() chunkName must be a string');
      });
    });

    describe('load_bytecode()', () => {
      it('loads and executes bytecode with correct result', () => {
        const lua = new lua_native.init();
        const bytecode = lua.compile('return 42');
        const result = lua.load_bytecode(bytecode);
        expect(result).toBe(42);
      });

      it('produces identical results to execute_script', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const source = `
          local t = {}
          for i = 1, 5 do t[i] = i * 10 end
          return t
        `;
        const direct = lua.execute_script(source);
        const bytecode = lua.compile(source);
        const loaded = lua.load_bytecode(bytecode);
        expect(loaded).toEqual(direct);
      });

      it('returns functions from bytecode', () => {
        const lua = new lua_native.init();
        const bytecode = lua.compile('return function(x) return x * 2 end');
        const fn = lua.load_bytecode(bytecode) as Function;
        expect(fn(21)).toBe(42);
      });

      it('returns multiple values from bytecode', () => {
        const lua = new lua_native.init();
        const bytecode = lua.compile('return 1, "two", true');
        const result = lua.load_bytecode(bytecode);
        expect(result).toEqual([1, 'two', true]);
      });

      it('throws on invalid bytecode', () => {
        const lua = new lua_native.init();
        const garbage = Buffer.from([0x00, 0x01, 0x02, 0x03]);
        expect(() => lua.load_bytecode(garbage)).toThrow(/attempt to load a text chunk/);
      });

      it('throws on empty bytecode', () => {
        const lua = new lua_native.init();
        expect(() => lua.load_bytecode(Buffer.alloc(0))).toThrow(/Bytecode cannot be empty/);
      });

      it('rejects raw source text (binary-only mode)', () => {
        const lua = new lua_native.init();
        const source = Buffer.from('return 42');
        expect(() => lua.load_bytecode(source)).toThrow(/attempt to load a text chunk/);
      });

      it('loads the same bytecode multiple times', () => {
        const lua = new lua_native.init();
        const bytecode = lua.compile('return 99');
        expect(lua.load_bytecode(bytecode)).toBe(99);
        expect(lua.load_bytecode(bytecode)).toBe(99);
        expect(lua.load_bytecode(bytecode)).toBe(99);
      });

      it('supports custom chunk name via compile option', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        // Chunk name is embedded at compile time; load_bytecode uses the embedded name
        const bytecode = lua.compile('error("boom")', { chunkName: 'my-chunk' });
        expect(() => lua.load_bytecode(bytecode)).toThrow(/my-chunk/);
      });

      it('works with callbacks registered on the context', () => {
        const lua = new lua_native.init({
          double: (...args: any[]) => (args[0] as number) * 2
        });
        const bytecode = lua.compile('return double(21)');
        expect(lua.load_bytecode(bytecode)).toBe(42);
      });

      it('interacts with globals set before loading', () => {
        const lua = new lua_native.init();
        lua.set_global('multiplier', 10);
        const bytecode = lua.compile('return multiplier * 5');
        expect(lua.load_bytecode(bytecode)).toBe(50);
      });

      it('allows bytecode compiled on one context to run on another', () => {
        const lua1 = new lua_native.init();
        const lua2 = new lua_native.init();
        const bytecode = lua1.compile('return 123');
        expect(lua2.load_bytecode(bytecode)).toBe(123);
      });

      it('returns undefined when bytecode has no return value', () => {
        const lua = new lua_native.init();
        const bytecode = lua.compile('local x = 1');
        expect(lua.load_bytecode(bytecode)).toBeUndefined();
      });
    });

    describe('compile_file()', () => {
      it('compiles a file to bytecode', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const bytecode = lua.compile_file('./tests/fixtures/return-values.lua');
        expect(bytecode).toBeInstanceOf(Buffer);
        expect(bytecode.length).toBeGreaterThan(0);
      });

      it('produces identical results to execute_file when loaded', () => {
        const lua1 = new lua_native.init({}, ALL_LIBS);
        const lua2 = new lua_native.init({}, ALL_LIBS);
        const fromFile = lua1.execute_file('./tests/fixtures/return-values.lua');
        const bytecode = lua2.compile_file('./tests/fixtures/return-values.lua');
        const fromBytecode = lua2.load_bytecode(bytecode);
        expect(fromBytecode).toEqual(fromFile);
      });

      it('throws on nonexistent file', () => {
        const lua = new lua_native.init();
        expect(() => lua.compile_file('./nonexistent.lua')).toThrow(/cannot open/);
      });

      it('supports stripDebug option', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const full = lua.compile_file('./tests/fixtures/return-values.lua');
        const stripped = lua.compile_file('./tests/fixtures/return-values.lua', { stripDebug: true });
        // Strict: a no-op stripDebug would leave the sizes equal.
        expect(stripped.length).toBeLessThan(full.length);
      });
    });
  });

  // ============================================
  // TABLE REFERENCE API
  // ============================================
  describe('table reference API', () => {
    describe('create_table', () => {
      it('creates an empty table handle', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        expect(t).toBeDefined();
        expect(typeof t.get).toBe('function');
        expect(typeof t.set).toBe('function');
        expect(typeof t.has).toBe('function');
        expect(typeof t.length).toBe('function');
        expect(typeof t.pairs).toBe('function');
        expect(typeof t.ipairs).toBe('function');
        expect(typeof t.release).toBe('function');
        t.release();
      });

      it('creates a table with object initializer', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ name: 'Alice', age: 30 });
        expect(t.get('name')).toBe('Alice');
        expect(t.get('age')).toBe(30);
        t.release();
      });

      it('creates a table with array initializer (1-indexed)', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table([10, 20, 30]);
        expect(t.get(1)).toBe(10);
        expect(t.get(2)).toBe(20);
        expect(t.get(3)).toBe(30);
        expect(t.length()).toBe(3);
        t.release();
      });

      it('creates an empty table when called with no args', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        expect(t.length()).toBe(0);
        expect(t.pairs()).toEqual([]);
        t.release();
      });
    });

    describe('handle.get and handle.set', () => {
      it('sets and gets string-keyed values', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        t.set('x', 42);
        t.set('y', 'hello');
        t.set('z', true);
        expect(t.get('x')).toBe(42);
        expect(t.get('y')).toBe('hello');
        expect(t.get('z')).toBe(true);
        t.release();
      });

      it('sets and gets numeric-keyed values', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        t.set(1, 'first');
        t.set(2, 'second');
        expect(t.get(1)).toBe('first');
        expect(t.get(2)).toBe('second');
        t.release();
      });

      it('returns null for missing keys', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        expect(t.get('nonexistent')).toBeNull();
        t.release();
      });

      it('distinguishes a string key "123" from integer key 123', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        // A numeric string key and the matching integer key are two distinct
        // slots in Lua; the handle API must reach each independently.
        t.set('123', 'string-key');
        t.set(123, 'integer-key');
        expect(t.get('123')).toBe('string-key');
        expect(t.get(123)).toBe('integer-key');
        expect(t.has('123')).toBe(true);
        expect(t.has(123)).toBe(true);

        // Verify against Lua's own view: t["123"] vs t[123].
        lua.set_global('t', t);
        expect(lua.execute_script('return t["123"]')).toBe('string-key');
        expect(lua.execute_script('return t[123]')).toBe('integer-key');
        t.release();
      });

      it('does not coerce a large numeric string key to an integer', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        t.set('99999999999999999999', 'big-string-key');
        expect(t.get('99999999999999999999')).toBe('big-string-key');
        lua.set_global('t', t);
        expect(lua.execute_script('return t["99999999999999999999"]')).toBe('big-string-key');
        t.release();
      });

      it('preserves a fractional numeric key instead of truncating it', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        // 1.5 used to be truncated to integer key 1 via Int64Value().
        t.set(1.5, 'half');
        t.set(1, 'whole');
        expect(t.get(1.5)).toBe('half');
        expect(t.get(1)).toBe('whole');
        lua.set_global('t', t);
        expect(lua.execute_script('return t[1.5]')).toBe('half');
        expect(lua.execute_script('return t[1]')).toBe('whole');
        t.release();
      });

      it('overwrites existing values', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ x: 1 });
        expect(t.get('x')).toBe(1);
        t.set('x', 99);
        expect(t.get('x')).toBe(99);
        t.release();
      });

      it('can set null to remove a field', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ x: 1 });
        expect(t.has('x')).toBe(true);
        t.set('x', null);
        expect(t.has('x')).toBe(false);
        t.release();
      });
    });

    describe('handle.has', () => {
      it('returns true for existing keys', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1, b: 'x' });
        expect(t.has('a')).toBe(true);
        expect(t.has('b')).toBe(true);
        t.release();
      });

      it('returns false for missing keys', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1 });
        expect(t.has('missing')).toBe(false);
        t.release();
      });

      it('works with numeric keys', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table([10, 20]);
        expect(t.has(1)).toBe(true);
        expect(t.has(2)).toBe(true);
        expect(t.has(3)).toBe(false);
        t.release();
      });
    });

    // T4 (FIDELITY-AND-REACH-PLAN, August 7, 2026): iterate without
    // materializing every value first.
    describe('handle iteration', () => {
      const bigTable = () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = {} for i = 1, 200 do t["k" .. i] = { v = i } end');
        let converted = 0;
        lua.register_from_lua_converter(() => { converted += 1; return false; }, (v) => v);
        return { lua, handle: lua.get_global_ref('t'), converted: () => converted };
      };

      it('yields exactly what pairs() yields', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = { a = 1, b = 2, [3] = "three", [true] = "yes" }');
        const t = lua.get_global_ref('t');

        expect([...t]).toEqual(t.pairs());
        t.release();
      });

      it('converts values one at a time rather than all up front', () => {
        // The whole point of the feature, and the only claim here a reader
        // cannot check by eye: a from-Lua converter fires once per value
        // converted, so its call count *is* the laziness.
        const eager = bigTable();
        eager.handle.pairs();
        expect(eager.converted()).toBe(200);

        const lazy = bigTable();
        for (const _entry of lazy.handle) break;
        expect(lazy.converted()).toBe(1);

        const partial = bigTable();
        let n = 0;
        for (const _entry of partial.handle) { if (++n === 10) break; }
        expect(partial.converted()).toBe(10);
      });

      it('keys() converts no values at all', () => {
        const { handle, converted } = bigTable();
        expect(handle.keys().length).toBe(200);
        expect(converted()).toBe(0);
      });

      it('reads values raw, so __index cannot invent entries', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script(`
          t = { real = 1 }
          setmetatable(t, { __index = function() return "PHANTOM" end })
        `);
        const t = lua.get_global_ref('t');

        expect([...t]).toEqual([['real', 1]]);
        t.release();
      });

      it('mints independent cursors', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1, b: 2 });

        const first = t[Symbol.iterator]();
        const second = t[Symbol.iterator]();
        expect(first.next().value).toEqual(second.next().value);
        t.release();
      });

      it('skips a key deleted between the snapshot and its turn', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1, b: 2, c: 3 });

        const iter = t[Symbol.iterator]();
        const [firstKey] = iter.next().value as [string, unknown];
        // Remove the two not yet visited.
        for (const k of ['a', 'b', 'c']) if (k !== firstKey) t.set(k, null);

        expect(iter.next().done).toBe(true);
        t.release();
      });

      it('is iterable with spread, Object.fromEntries and destructuring', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1, b: 2 });

        expect(Object.fromEntries([...t])).toEqual({ a: 1, b: 2 });
        const iter = t[Symbol.iterator]();
        expect(iter[Symbol.iterator]()).toBe(iter);
        t.release();
      });

      it('ends the loop when the handle is released mid-iteration', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1, b: 2, c: 3 });

        const iter = t[Symbol.iterator]();
        iter.next();
        t.release();
        expect(iter.next().done).toBe(true);
      });

      // The cursor used to borrow the handle's data and keep it valid only by
      // holding `this` — which is the handle only when `[Symbol.iterator]` is
      // called as a method. Called detached, nothing rooted the data, and
      // `next()` after the handle was collected read freed memory: a segfault
      // on the debug build, three runs of three. Found by the WASM port, which
      // answered where native crashed. The cursor now owns a share.
      describe('a cursor outlives the handle it came from', () => {
        const gcSettle = async () => {
          expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');
          for (let i = 0; i < 4; i++) {
            await new Promise((r) => setTimeout(r, 10));
            global.gc!();
          }
        };
        // Mints the cursor in a frame that returns, so no local keeps the
        // handle or its method reachable across the collection.
        const detached = (lua: any, thisArg: unknown) => {
          const t = lua.create_table([7, 8, 9]);
          return t[Symbol.iterator].call(thisArg);
        };

        for (const [label, thisArg] of [
          ['undefined', undefined],
          ['a foreign object', {}],
        ] as const) {
          it(`when [Symbol.iterator] was called with ${label} as this`, async () => {
            const lua = new lua_native.init({}, ALL_LIBS);
            const iter = detached(lua, thisArg);
            await gcSettle();
            // Churn the Lua heap so a freed slot would be reused, not just read.
            lua.execute_script('for i = 1, 500 do local _ = { i } end collectgarbage()');
            await gcSettle();

            expect(iter.next().value).toEqual([1, 7]);
            expect([...iter]).toEqual([[2, 8], [3, 9]]);
          });
        }

        it('when it was called as a method and the handle was then dropped', async () => {
          const lua = new lua_native.init({}, ALL_LIBS);
          const iter = (() => lua.create_table([7, 8, 9])[Symbol.iterator]())();
          await gcSettle();
          expect([...iter]).toEqual([[1, 7], [2, 8], [3, 9]]);
        });

        it('and still releases the table once the cursor is gone too', async () => {
          const lua = new lua_native.init({}, ALL_LIBS);
          const kb = () => lua.execute_script<number>(
            'collectgarbage() collectgarbage() return collectgarbage("count")');
          const base = kb();
          let cursors: unknown[] | null = [];
          for (let i = 0; i < 300; i++) {
            const t = lua.create_table(new Array(200).fill(1));
            cursors.push(t[Symbol.iterator].call(undefined));
          }
          const held = kb();
          cursors = null;
          await gcSettle();
          // A share that was never dropped would leave all 300 tables alive.
          expect(held - base).toBeGreaterThan(500);
          expect(kb() - base).toBeLessThan((held - base) / 10);
        });
      });

      it('refuses after reset() rather than reading the retired state', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = { a = 1, b = 2 }');
        const t = lua.get_global_ref('t');

        const iter = t[Symbol.iterator]();
        iter.next();
        lua.reset();
        expect(() => iter.next()).toThrow(/replaced by reset|not usable/);
      });

      it('refuses to start on a released handle', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1 });
        t.release();
        expect(() => [...t]).toThrow('table handle has been released');
        expect(() => t.keys()).toThrow('table handle has been released');
      });

      it('handles an empty table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        expect([...t]).toEqual([]);
        expect(t.keys()).toEqual([]);
        t.release();
      });
    });

    // The other half of D1: a key pairs() emits must be addressable, or the
    // emission is a worse limitation than the drop it replaced.
    describe('handle boolean keys', () => {
      it('round-trips through get, set and has', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();

        t.set(true, 'yes');
        t.set(false, 'no');
        expect(t.get(true)).toBe('yes');
        expect(t.get(false)).toBe('no');
        expect(t.has(true)).toBe(true);
        expect(t.has(false)).toBe(true);

        // Lua sees genuine boolean keys, not the strings "true"/"false".
        lua.set_global('bt', t);
        expect(lua.execute_script('return bt[true], bt["true"]')).toEqual(['yes', null]);
        t.release();
      });

      it('does not alias integer key 1 or the string "true"', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();

        t.set(true, 'bool');
        t.set(1, 'int');
        t.set('true', 'str');
        expect(t.get(true)).toBe('bool');
        expect(t.get(1)).toBe('int');
        expect(t.get('true')).toBe('str');
        t.release();
      });

      it('removes a boolean-keyed entry when set to null', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();

        t.set(true, 'present');
        expect(t.has(true)).toBe(true);
        t.set(true, null);
        expect(t.has(true)).toBe(false);
        t.release();
      });

      it('still refuses a key type no accessor can express', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();

        expect(() => t.get({} as never)).toThrow('key must be a string, number, or boolean');
        expect(() => t.set([] as never, 1)).toThrow('key must be a string, number, or boolean');
        expect(() => t.has(null as never)).toThrow('key must be a string, number, or boolean');
        t.release();
      });
    });

    describe('handle.length', () => {
      it('returns sequence length for array-like tables', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table([1, 2, 3, 4, 5]);
        expect(t.length()).toBe(5);
        t.release();
      });

      it('returns 0 for empty tables', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        expect(t.length()).toBe(0);
        t.release();
      });

      it('returns 0 for hash-only tables', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1, b: 2 });
        expect(t.length()).toBe(0);
        t.release();
      });
    });

    describe('handle.pairs', () => {
      it('returns all key-value pairs', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ x: 1, y: 2, z: 3 });
        const p = t.pairs();
        expect(p.length).toBe(3);

        const map = new Map(p);
        expect(map.get('x')).toBe(1);
        expect(map.get('y')).toBe(2);
        expect(map.get('z')).toBe(3);
        t.release();
      });

      it('returns empty array for empty table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        expect(t.pairs()).toEqual([]);
        t.release();
      });

      // D1 (FIDELITY-AND-REACH-PLAN, August 7, 2026). pairs() skipped every key
      // that was not a string or number, so a boolean key was neither
      // enumerable nor readable — LIMITATIONS.md §5's silent-loss class inside
      // the API §5 offers as the way out of it.
      it('emits boolean keys, which stay distinct from integer key 1', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = { [true] = "yes", [false] = "no", [1] = "one" }');
        const t = lua.get_global_ref('t');

        const map = new Map(t.pairs());
        expect(map.get(true)).toBe('yes');
        expect(map.get(false)).toBe('no');
        expect(map.get(1)).toBe('one');
        expect(map.size).toBe(3);
        t.release();
      });

      it('skips table/function keys, which no accessor could address', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = { [{}] = "tbl", [print] = "fn", ok = 1 }');
        const t = lua.get_global_ref('t');

        expect(t.pairs()).toEqual([['ok', 1]]);
        t.release();
      });

      // D2: the declared key type omitted Uint8Array, which this mode returns.
      it('emits exact bytes for string keys under binaryStrings', () => {
        const lua = new lua_native.init({}, { ...ALL_LIBS, binaryStrings: true });
        lua.execute_script('t = { ["\\xFF"] = 1, ["\\xFE"] = 2 }');
        const t = lua.get_global_ref('t');

        const keys = t.pairs().map(([k]) => k) as Uint8Array[];
        expect(keys.length).toBe(2);
        expect(keys.every((k) => k instanceof Uint8Array)).toBe(true);
        // Distinct bytes, where a JS property name would collapse both to U+FFFD.
        expect(keys.map((k) => k[0]).sort()).toEqual([0xfe, 0xff]);
        t.release();
      });

      it('returns numeric keys for array tables', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table(['a', 'b', 'c']);
        const p = t.pairs();
        expect(p.length).toBe(3);

        // Sort by key for consistent comparison
        p.sort((a, b) => (a[0] as number) - (b[0] as number));
        expect(p[0][0]).toBe(1);
        expect(p[0][1]).toBe('a');
        expect(p[1][0]).toBe(2);
        expect(p[1][1]).toBe('b');
        expect(p[2][0]).toBe(3);
        expect(p[2][1]).toBe('c');
        t.release();
      });

      it('supports for..of iteration', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1, b: 2 });
        const collected: [string | number, unknown][] = [];
        for (const [k, v] of t.pairs()) {
          collected.push([k, v]);
        }
        expect(collected.length).toBe(2);
        t.release();
      });
    });

    describe('handle.ipairs', () => {
      it('iterates sequential integer keys', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table([10, 20, 30]);
        const ip = t.ipairs();
        expect(ip.length).toBe(3);
        expect(ip[0]).toEqual([1, 10]);
        expect(ip[1]).toEqual([2, 20]);
        expect(ip[2]).toEqual([3, 30]);
        t.release();
      });

      it('returns empty array for hash-only tables', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ a: 1, b: 2 });
        expect(t.ipairs()).toEqual([]);
        t.release();
      });

      it('stops at first nil', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = {}; t[1] = 10; t[2] = 20; t[4] = 40');
        const ref = lua.get_global_ref('t');
        const ip = ref.ipairs();
        expect(ip.length).toBe(2);
        expect(ip[0]).toEqual([1, 10]);
        expect(ip[1]).toEqual([2, 20]);
        ref.release();
      });
    });

    describe('handle.release', () => {
      it('methods throw after release', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ x: 1 });
        t.release();
        expect(() => t.get('x')).toThrow('released');
        expect(() => t.set('x', 2)).toThrow('released');
        expect(() => t.has('x')).toThrow('released');
        expect(() => t.length()).toThrow('released');
        expect(() => t.pairs()).toThrow('released');
        expect(() => t.ipairs()).toThrow('released');
      });

      it('double release is a no-op', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        t.release();
        expect(() => t.release()).not.toThrow();
      });
    });

    describe('get_global_ref', () => {
      it('returns a live reference to a global table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script("config = { host = 'localhost', port = 5432 }");
        const ref = lua.get_global_ref('config');
        expect(ref.get('host')).toBe('localhost');
        expect(ref.get('port')).toBe(5432);
        ref.release();
      });

      it('throws for non-table globals', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('mynum = 42');
        expect(() => lua.get_global_ref('mynum')).toThrow('not a table');
      });

      it('throws for nil globals', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.get_global_ref('nonexistent')).toThrow('not a table');
      });

      it('throws for string globals', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script("mystr = 'hello'");
        expect(() => lua.get_global_ref('mystr')).toThrow('not a table');
      });
    });

    describe('live mutations', () => {
      it('JS mutations are visible in Lua', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('data = { x = 1 }');
        const ref = lua.get_global_ref('data');
        ref.set('x', 99);
        const result = lua.execute_script<number>('return data.x');
        expect(result).toBe(99);
        ref.release();
      });

      it('Lua mutations are visible via handle', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('data = { x = 1 }');
        const ref = lua.get_global_ref('data');
        lua.execute_script('data.x = 200');
        expect(ref.get('x')).toBe(200);
        ref.release();
      });

      it('new fields from JS are visible in Lua', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('data = {}');
        const ref = lua.get_global_ref('data');
        ref.set('name', 'test');
        const result = lua.execute_script<string>('return data.name');
        expect(result).toBe('test');
        ref.release();
      });

      it('new fields from Lua are visible via handle', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('data = {}');
        const ref = lua.get_global_ref('data');
        lua.execute_script("data.name = 'fromLua'");
        expect(ref.get('name')).toBe('fromLua');
        ref.release();
      });
    });

    describe('set_global with table handle', () => {
      it('sets a table handle as a global accessible from Lua', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ greeting: 'hello' });
        lua.set_global('mytable', t);
        const result = lua.execute_script<string>('return mytable.greeting');
        expect(result).toBe('hello');
        t.release();
      });

      it('table handle and Lua global reference the same table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ x: 1 });
        lua.set_global('shared', t);

        // Modify via Lua
        lua.execute_script('shared.x = 42');

        // Change visible via handle
        expect(t.get('x')).toBe(42);
        t.release();
      });
    });

    describe('passing handles as values', () => {
      it('a handle can be set as a field of another handle', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const parent = lua.create_table();
        const child = lua.create_table({ val: 123 });
        parent.set('child', child);
        lua.set_global('parent', parent);

        const result = lua.execute_script<number>('return parent.child.val');
        expect(result).toBe(123);

        child.release();
        parent.release();
      });
    });

    describe('metatabled table handles', () => {
      it('get_global_ref works with metatabled tables', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('mt = { x = 10 }');
        lua.set_metatable('mt', {
          __len: () => 42,
        });

        const ref = lua.get_global_ref('mt');
        expect(ref.get('x')).toBe(10);
        ref.set('y', 20);
        expect(ref.get('y')).toBe(20);
        ref.release();
      });
    });
  });

  // ============================================
  // DEBUG HOOKS
  // ============================================
  describe('debug hooks - lua.set_hook()', () => {
    /** Collects (event, line, name) triples from a hook. */
    const recorder = () => {
      const events: Array<[string, number, string]> = [];
      const hook = (event: string, line: number, name: string) => {
        events.push([event, line, name]);
      };
      return { events, hook, of: (e: string) => events.filter(([ev]) => ev === e) };
    };

    describe('line events', () => {
      it('fires once per source line with the right line numbers', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { line: true });

        lua.execute_script('local a = 1\nlocal b = 2\nlocal c = a + b\nreturn c');
        lua.remove_hook();

        expect(rec.of('line').map(([, line]) => line)).toEqual([1, 2, 3, 4]);
      });

      it('does not disturb the script result', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { line: true });

        expect(lua.execute_script('local t = {}\nfor i = 1, 10 do t[i] = i * 2 end\nreturn t[10]'))
          .toBe(20);
        expect(rec.events.length).toBeGreaterThan(0);
        lua.remove_hook();
      });

      it('leaves script errors intact', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { line: true });

        expect(() => lua.execute_script("error('boom')")).toThrow('boom');
        lua.remove_hook();
      });
    });

    describe('call and return events', () => {
      it('fires call and return around a function call', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { call: true, return: true });

        lua.execute_script('local function inner() return 1 end\nlocal x = inner()\nreturn x');
        lua.remove_hook();

        expect(rec.of('call').length).toBeGreaterThan(0);
        expect(rec.of('return').length).toBeGreaterThan(0);
      });

      it('reports the function name when Lua can determine one', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { call: true });

        lua.execute_script('function greet() end\nlocal a = greet()\nlocal b = math.floor(1.5)');
        lua.remove_hook();

        const names = rec.of('call').map(([, , name]) => name);
        expect(names).toContain('greet');
        expect(names).toContain('floor');
      });

      it('reports a tail call as its own event', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { call: true });

        lua.execute_script('local function inner() return 1 end\nlocal function outer() return inner() end\nreturn outer()');
        lua.remove_hook();

        expect(rec.of('tail call').length).toBeGreaterThan(0);
      });
    });

    describe('count events', () => {
      it('fires at roughly the requested instruction interval', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { count: 100 });

        lua.execute_script('local s = 0 for i = 1, 5000 do s = s + i end');
        lua.remove_hook();

        // Thousands of instructions at one event per 100. The exact number is a
        // VM detail, so assert the order of magnitude.
        expect(rec.of('count').length).toBeGreaterThan(20);
        expect(rec.of('line').length).toBe(0);  // only the requested mask fires
      });

      it('rejects a non-positive or non-integer count', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.set_hook(() => {}, { count: 0 })).toThrow('positive integer');
        expect(() => lua.set_hook(() => {}, { count: -5 })).toThrow('positive integer');
        expect(() => lua.set_hook(() => {}, { count: 1.5 })).toThrow('positive integer');
        expect(() => lua.set_hook(() => {}, { count: 'many' as any })).toThrow('must be a number');
      });
    });

    describe('remove_hook()', () => {
      it('stops further events', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { line: true });
        lua.execute_script('local a = 1');
        const afterFirst = rec.events.length;
        expect(afterFirst).toBeGreaterThan(0);

        lua.remove_hook();
        lua.execute_script('local a = 1\nlocal b = 2\nlocal c = 3');

        expect(rec.events.length).toBe(afterFirst);
      });

      it('is a no-op when no hook is set', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.remove_hook()).not.toThrow();
        expect(() => lua.remove_hook()).not.toThrow();
      });

      it('can be called from inside the hook itself', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let fired = 0;
        // The obvious "trace until X" pattern — it must not destroy the
        // callback that is currently executing.
        lua.set_hook(() => { fired++; lua.remove_hook(); }, { line: true });

        lua.execute_script('local a = 1\nlocal b = 2\nlocal c = 3\nlocal d = 4');

        expect(fired).toBe(1);
      });
    });

    describe('replacing a hook', () => {
      it('detaches the previous callback', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const first = recorder();
        const second = recorder();

        lua.set_hook(first.hook, { line: true });
        lua.execute_script('local a = 1');
        const afterFirst = first.events.length;

        lua.set_hook(second.hook, { line: true });
        lua.execute_script('local a = 1\nlocal b = 2');

        expect(first.events.length).toBe(afterFirst);
        expect(second.events.length).toBeGreaterThan(0);
        lua.remove_hook();
      });

      it('can be called from inside the hook itself', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let firstFired = 0;
        let secondFired = 0;
        lua.set_hook(() => {
          firstFired++;
          lua.set_hook(() => { secondFired++; }, { line: true });
        }, { line: true });

        lua.execute_script('local a = 1\nlocal b = 2\nlocal c = 3');
        lua.remove_hook();

        expect(firstFired).toBe(1);
        expect(secondFired).toBeGreaterThan(0);
      });
    });

    describe('argument validation', () => {
      it('requires a function callback', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua.set_hook as any)()).toThrow('requires a function');
        expect(() => (lua.set_hook as any)('not a function', { line: true }))
          .toThrow('requires a function');
      });

      it('requires an options object', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua.set_hook as any)(() => {})).toThrow('requires an options object');
        expect(() => (lua.set_hook as any)(() => {}, 'line')).toThrow('requires an options object');
        expect(() => (lua.set_hook as any)(() => {}, ['line'])).toThrow('requires an options object');
      });

      it('requires at least one event', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.set_hook(() => {}, {})).toThrow('at least one of call, return, line, or count');
        expect(() => lua.set_hook(() => {}, { line: false, call: false }))
          .toThrow('at least one of call, return, line, or count');
      });
    });

    describe('interaction with other features', () => {
      it('swallows an exception thrown by the hook', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let fired = 0;
        lua.set_hook(() => { fired++; throw new Error('boom from hook'); }, { line: true });

        // The hook is a diagnostic channel: a throwing callback must not
        // corrupt the VM or surface as a script error.
        expect(lua.execute_script('local a = 1\nreturn a + 1')).toBe(2);
        expect(fired).toBeGreaterThan(0);

        lua.remove_hook();
        expect(lua.execute_script('return 7')).toBe(7);
      });

      it('allows the hook to run Lua re-entrantly', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let inner: unknown = null;
        // Lua disables the hook while it runs, so this does not recurse.
        lua.set_hook(() => { inner = lua.execute_script('return 40 + 2'); }, { line: true });

        expect(lua.execute_script('return 1')).toBe(1);
        lua.remove_hook();
        expect(inner).toBe(42);
      });

      it('keeps maxInstructions enforced', () => {
        const lua = new lua_native.init({}, { libraries: 'all', maxInstructions: 200_000 });
        const rec = recorder();
        // A count interval far finer than the limit's own — the two share one
        // lua_sethook installation.
        lua.set_hook(rec.hook, { count: 7 });

        expect(() => lua.execute_script('while true do end')).toThrow(/instruction limit exceeded/);
        expect(rec.of('count').length).toBeGreaterThan(0);

        // ...and removing the hook leaves the limit intact.
        lua.remove_hook();
        expect(() => lua.execute_script('while true do end')).toThrow(/instruction limit exceeded/);
      });

      it('does not weaken maxInstructions with a line-only mask', () => {
        const lua = new lua_native.init({}, { libraries: 'all', maxInstructions: 100_000 });
        lua.set_hook(() => {}, { line: true });

        expect(() => lua.execute_script('while true do end')).toThrow(/instruction limit exceeded/);
        lua.remove_hook();
      });

      it('traces coroutines created after the hook is installed', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { line: true });

        const co = lua.create_coroutine('return function() local a = 1 coroutine.yield(a) return a + 1 end');
        const before = rec.events.length;
        lua.resume(co);
        lua.remove_hook();

        expect(rec.events.length).toBeGreaterThan(before);
      });

      it('does not fire into JS during worker-thread async execution', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        let hits = 0;
        lua.set_hook(() => hits++, { line: true });

        // execute_script_async runs Lua on a worker thread, where calling into
        // JavaScript is not permitted.
        const result = await lua.execute_script_async(
          'local s = 0 for i = 1, 200000 do s = s + i end return s');

        expect(result).toBe(20000100000);
        expect(hits).toBe(0);

        // The hook is still live for main-thread execution.
        lua.execute_script('local a = 1');
        expect(hits).toBeGreaterThan(0);
        lua.remove_hook();
      });

      it('rejects set_hook and remove_hook while an async op is in flight', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const pending = lua.execute_script_async(
          'local s = 0 for i = 1, 3000000 do s = s + i end return s');

        expect(() => lua.set_hook(() => {}, { line: true })).toThrow('busy with an async operation');
        expect(() => lua.remove_hook()).toThrow('busy with an async operation');

        await pending;
        expect(() => lua.set_hook(() => {}, { line: true })).not.toThrow();
        lua.remove_hook();
      });

      it('re-arms the hook after reset()', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        lua.set_hook(rec.hook, { line: true });

        lua.reset();
        rec.events.length = 0;
        lua.execute_script('local a = 1\nlocal b = 2');

        // Like the print handler, the hook is a JS callback plus configuration,
        // so a reset replays it onto the fresh state.
        expect(rec.of('line').length).toBe(2);
        lua.remove_hook();
      });

      it('traces a script running in an environment table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const rec = recorder();
        const env = lua.create_environment({ whitelist: ['math'] });
        lua.set_hook(rec.hook, { line: true });

        lua.execute_script_in(env, 'local a = math.floor(1.5)\nreturn a');
        lua.remove_hook();

        expect(rec.of('line').length).toBe(2);
      });
    });
  });

  // ============================================
  // STATE INTROSPECTION
  // ============================================
  describe('state introspection - lua.info()', () => {
    it('reports the Lua version', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const info = lua.info();

      expect(info.version).toMatch(/^Lua \d+\.\d+$/);
      expect(info.release).toMatch(/^Lua \d+\.\d+\.\d+$/);
      expect(info.release.startsWith(info.version)).toBe(true);
      expect(info.versionNumber).toBeGreaterThanOrEqual(504);
      // Agrees with what the state itself reports.
      expect(lua.execute_script('return _VERSION')).toBe(info.version);
    });

    it('reports memory usage consistently with get_memory_usage()', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const info = lua.info();

      expect(info.memoryBytes).toBeGreaterThan(0);
      expect(info.memoryKB).toBeCloseTo(info.memoryBytes / 1024, 10);
      // Same allocator counter, so the two must agree closely; allow for the
      // handful of bytes the intervening call itself may allocate.
      expect(Math.abs(lua.get_memory_usage() - info.memoryBytes)).toBeLessThan(4096);
    });

    it('tracks memory growth', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const before = lua.info().memoryBytes;
      lua.execute_script('big = {} for i = 1, 20000 do big[i] = i end');
      expect(lua.info().memoryBytes).toBeGreaterThan(before);
    });

    it('reports the configured limits', () => {
      const lua = new lua_native.init({}, {
        libraries: 'all',
        maxMemory: 4 * 1024 * 1024,
        maxInstructions: 250_000,
      });
      const info = lua.info();

      expect(info.memoryLimit).toBe(4 * 1024 * 1024);
      expect(info.maxInstructions).toBe(250_000);
      expect(info.memoryBytes).toBeLessThan(info.memoryLimit);
    });

    it('reports 0 for unset limits', () => {
      const info = new lua_native.init({}, ALL_LIBS).info();
      expect(info.memoryLimit).toBe(0);
      expect(info.maxInstructions).toBe(0);
    });

    it('expands a library preset to the names it loaded', () => {
      expect(new lua_native.init({}, { libraries: 'all' }).info().libraries)
        .toEqual(['base', 'package', 'coroutine', 'table', 'io', 'os', 'string', 'math', 'utf8', 'debug']);

      const safe = new lua_native.init({}, { libraries: 'safe' }).info().libraries;
      expect(safe).toContain('string');
      expect(safe).not.toContain('io');
      expect(safe).not.toContain('os');
      expect(safe).not.toContain('debug');
    });

    it('reports an explicit library list verbatim', () => {
      const lua = new lua_native.init({}, { libraries: ['base', 'math'] });
      expect(lua.info().libraries).toEqual(['base', 'math']);
    });

    it('reports no libraries for a bare state', () => {
      expect(new lua_native.init().info().libraries).toEqual([]);
    });

    // bindingRefs: the diagnostic that made `tools/binding-balance` possible.
    // The harness is where the lifetime *policies* are asserted across many
    // rounds; these four keep the accessor itself honest, because a counter
    // wired to nothing would let the harness report a clean sheet forever.
    it('reports zero retained bindings for a bare context', () => {
      const refs = new lua_native.init().info().bindingRefs;
      expect(refs.total).toBe(0);
      expect(refs.callbacks).toBe(0);
      expect(refs.userdata).toBe(0);
    });

    it('counts what the binding actually retains', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('cb', () => 1);
      lua.set_userdata('ud', { v: 1 }, { methods: { get: () => 1 } });
      lua.set_print_handler(() => {});
      const refs = lua.info().bindingRefs;
      expect(refs.callbacks).toBeGreaterThan(0);
      expect(refs.userdata).toBe(1);
      expect(refs.userdataMethods).toBe(1);
      expect(refs.handlers).toBe(1);
    });

    it('keeps total equal to the sum of its parts', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('cb', () => 1);
      lua.register_type_converter((v) => v instanceof Date, (v) => String(v));
      const refs = lua.info().bindingRefs as unknown as Record<string, number>;
      const sum = Object.entries(refs)
        .filter(([k]) => k !== 'total')
        .reduce((a, [, v]) => a + v, 0);
      expect(sum).toBe(refs.total);
    });

    it('drops the bookkeeping a reset clears, and keeps what it replays', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.set_global('cb', () => 1);
      lua.set_print_handler(() => {});
      lua.register_type_converter((v) => v instanceof Date, (v) => String(v));
      lua.reset();
      const refs = lua.info().bindingRefs;
      // Cleared: it described the retired state's contents.
      expect(refs.callbacks).toBe(0);
      // Replayed: context configuration outlives the state it was applied to.
      expect(refs.handlers).toBe(1);
      expect(refs.typeConverters).toBe(1);
    });

    it('runs no Lua code and triggers no collection', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      // A stopped collector must stay stopped: info() is a pure read.
      lua.gc('stop');
      lua.info();
      expect(lua.gc('isrunning')).toBe(false);
      lua.gc('restart');
    });

    it('returns a plain object, not a live view', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const first = lua.info();
      lua.execute_script('big = {} for i = 1, 20000 do big[i] = i end');
      const second = lua.info();

      // The snapshot is a copy — the earlier one does not move.
      expect(second.memoryBytes).toBeGreaterThan(first.memoryBytes);
      expect(first).not.toBe(second);
    });

    it('survives a reset with the same configuration', () => {
      const lua = new lua_native.init({}, { libraries: 'safe', maxMemory: 2 * 1024 * 1024 });
      const before = lua.info();
      lua.reset();
      const after = lua.info();

      expect(after.libraries).toEqual(before.libraries);
      expect(after.memoryLimit).toBe(before.memoryLimit);
      expect(after.version).toBe(before.version);
    });

    it('rejects a call while an async operation is in flight', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const pending = lua.execute_script_async(
        'local s = 0 for i = 1, 3000000 do s = s + i end return s');

      // The allocator counter is being mutated on the worker thread.
      expect(() => lua.info()).toThrow('busy with an async operation');

      await pending;
      expect(lua.info().memoryBytes).toBeGreaterThan(0);
    });
  });

  // ============================================
  // ENVIRONMENT TABLES
  // ============================================
  describe('environment tables', () => {
    describe('create_environment()', () => {
      it('seeds the environment with whitelisted globals only', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['math'] });
        expect(lua.execute_script_in(env, 'return math.sqrt(16)')).toBe(4);
        // Not even `type` is reachable — the environment holds exactly what was
        // whitelisted, so the checks compare against nil directly.
        expect(lua.execute_script_in(env, 'return string == nil')).toBe(true);
        expect(lua.execute_script_in(env, 'return io == nil')).toBe(true);
      });

      it('creates an empty environment with no options', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment();
        expect(env.pairs()).toEqual([]);
        expect(lua.execute_script_in(env, 'return print == nil')).toBe(true);
      });

      it('treats an empty whitelist as an empty environment', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: [] });
        expect(env.pairs()).toEqual([]);
      });

      it('skips whitelisted names that are unset in _G', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['math', 'no_such_global'] });
        expect(env.has('math')).toBe(true);
        expect(env.has('no_such_global')).toBe(false);
      });

      it('returns a usable table handle', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['math'] });
        env.set('answer', 42);
        expect(env.get('answer')).toBe(42);
        expect(lua.execute_script_in(env, 'return answer * 2')).toBe(84);
        expect(env.pairs().map(([k]) => k).sort()).toEqual(['answer', 'math']);
      });

      it('copies globals by reference, not by value', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['shared'] });
        lua.execute_script('shared = { n = 1 }');
        // Seeded before `shared` existed, so the environment has nothing.
        expect(env.has('shared')).toBe(false);

        const env2 = lua.create_environment({ whitelist: ['shared'] });
        lua.execute_script_in(env2, 'shared.n = 99');
        // The environment holds the same table _G.shared names.
        expect(lua.execute_script('return shared.n')).toBe(99);
      });

      it('rejects non-object options', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.create_environment('math' as any)).toThrow('must be an object');
        expect(() => lua.create_environment(['math'] as any)).toThrow('must be an object');
      });

      it('rejects a non-array whitelist and non-string entries', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.create_environment({ whitelist: 'math' as any }))
          .toThrow('must be an array of strings');
        expect(() => lua.create_environment({ whitelist: [1] as any }))
          .toThrow('entries must be strings');
      });
    });

    describe('execute_script_in()', () => {
      it('leaves the context globals untouched', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('counter = 1');
        lua.execute_script_in(lua.create_environment(), 'counter = 99');
        expect(lua.get_global('counter')).toBe(1);
      });

      it('captures globals the script assigns in the environment', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment();
        lua.execute_script_in(env, 'greeting = "hello"');
        expect(env.get('greeting')).toBe('hello');
        expect(lua.get_global('greeting')).toBeNull();
      });

      it('isolates two environments from each other', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const a = lua.create_environment();
        const b = lua.create_environment();
        lua.execute_script_in(a, 'tenant = "a"');
        lua.execute_script_in(b, 'tenant = "b"');
        expect(lua.execute_script_in(a, 'return tenant')).toBe('a');
        expect(lua.execute_script_in(b, 'return tenant')).toBe('b');
      });

      it('errors when calling a global the environment does not expose', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['math'] });
        expect(() => lua.execute_script_in(env, 'return io.open("/etc/passwd")'))
          .toThrow(/attempt to index a nil value/);
      });

      it('returns multiple values like execute_script', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment();
        expect(lua.execute_script_in(env, 'return 1, 2, 3')).toEqual([1, 2, 3]);
        expect(lua.execute_script_in(env, 'local x = 1')).toBeUndefined();
      });

      it('surfaces syntax and runtime errors', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['error'] });
        expect(() => lua.execute_script_in(env, 'this is not lua')).toThrow(/syntax error/);
        expect(() => lua.execute_script_in(env, 'error("boom")')).toThrow('boom');
      });

      it('reaches JS callbacks seeded into the environment', () => {
        const seen: number[] = [];
        const lua = new lua_native.init({ report: (n: any) => { seen.push(n as number); } }, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['report'] });
        lua.execute_script_in(env, 'report(7)');
        expect(seen).toEqual([7]);
      });

      it('honors maxInstructions inside an environment', () => {
        const lua = new lua_native.init({}, { libraries: 'all', maxInstructions: 100_000 });
        const env = lua.create_environment();
        expect(() => lua.execute_script_in(env, 'while true do end'))
          .toThrow(/instruction limit exceeded/);
      });

      it('accepts a plain table handle as an environment', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ base: 10 });
        expect(lua.execute_script_in(t, 'return base + 5')).toBe(15);
        lua.execute_script_in(t, 'derived = base * 2');
        expect(t.get('derived')).toBe(20);
      });

      it('accepts a global table reference as an environment', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('sandbox = { limit = 3 }');
        const ref = lua.get_global_ref('sandbox');
        expect(lua.execute_script_in(ref, 'return limit')).toBe(3);
      });

      it('rejects a non-reference first argument', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.execute_script_in({} as any, 'return 1'))
          .toThrow('must be an environment or table reference');
        expect(() => lua.execute_script_in(null as any, 'return 1'))
          .toThrow('must be an environment or table reference');
      });

      it('requires a script string', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment();
        expect(() => (lua.execute_script_in as any)(env))
          .toThrow('requires an environment and a script string');
        expect(() => (lua.execute_script_in as any)(env, 42))
          .toThrow('requires an environment and a script string');
      });

      it('rejects an environment from a different context', () => {
        const luaA = new lua_native.init({}, ALL_LIBS);
        const luaB = new lua_native.init({}, ALL_LIBS);
        const env = luaA.create_environment({ whitelist: ['math'] });
        expect(() => luaB.execute_script_in(env, 'return 1'))
          .toThrow('different Lua context');
      });

      it('rejects a released environment', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['math'] });
        env.release();
        expect(() => lua.execute_script_in(env, 'return math.pi'))
          .toThrow('table handle has been released');
      });

      it('rejects an environment created before a reset()', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['math'] });
        lua.reset();
        // reset() retires the state; the handle's runtime no longer matches, so
        // it is rejected the same way a foreign context's handle is.
        expect(() => lua.execute_script_in(env, 'return math.pi'))
          .toThrow('different Lua context');
      });

      it('round-trips an environment into Lua as an ordinary table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment();
        lua.execute_script_in(env, 'value = 5');
        lua.set_global('sandbox', env);
        expect(lua.execute_script('return sandbox.value')).toBe(5);
      });

      it('releases via lua.release(env) too', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment();
        lua.release(env);
        expect(() => lua.execute_script_in(env, 'return 1'))
          .toThrow('table handle has been released');
      });
    });

    describe('inherit', () => {
      it('reads unlisted globals through _G when inherit is true', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('app_name = "demo"');
        const env = lua.create_environment({ inherit: true });
        expect(lua.execute_script_in(env, 'return app_name')).toBe('demo');
        expect(lua.execute_script_in(env, 'return string.upper("hi")')).toBe('HI');
      });

      it('does not read unlisted globals when inherit is false', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('app_name = "demo"');
        const env = lua.create_environment({ inherit: false });
        expect(lua.execute_script_in(env, 'return app_name')).toBeNull();
      });

      it('shadows rather than overwrites globals on assignment', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('app_name = "demo"');
        const env = lua.create_environment({ inherit: true });
        lua.execute_script_in(env, 'app_name = "sandboxed"');
        expect(lua.execute_script_in(env, 'return app_name')).toBe('sandboxed');
        expect(lua.get_global('app_name')).toBe('demo');
      });

      it('sees globals added to _G after the environment was created', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ inherit: true });
        lua.execute_script('added_later = 5');
        // __index is a live link to _G, unlike the whitelist's one-time copy.
        expect(lua.execute_script_in(env, 'return added_later')).toBe(5);
      });

      it('lets a whitelisted name shadow the inherited one', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const env = lua.create_environment({ whitelist: ['print'], inherit: true });
        env.set('print', 'not-a-function');
        expect(lua.execute_script_in(env, 'return print')).toBe('not-a-function');
        expect(typeof lua.get_global('print')).toBe('function');
      });
    });
  });

  // ============================================
  // MEMORY LIMITS
  // ============================================
  describe('memory limits', () => {
    describe('get_memory_usage()', () => {
      it('returns a positive number without maxMemory', () => {
        const lua = new lua_native.init(undefined, ALL_LIBS);
        const usage = lua.get_memory_usage();
        expect(usage).toBeGreaterThan(0);
        expect(typeof usage).toBe('number');
      });

      it('returns a positive number with maxMemory', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxMemory: 10 * 1024 * 1024 });
        const usage = lua.get_memory_usage();
        expect(usage).toBeGreaterThan(0);
      });

      it('memory usage increases after allocations', () => {
        const lua = new lua_native.init(undefined, ALL_LIBS);
        const before = lua.get_memory_usage();
        lua.execute_script(`
          big_table = {}
          for i = 1, 1000 do
            big_table[i] = string.rep('a', 100)
          end
        `);
        const after = lua.get_memory_usage();
        expect(after).toBeGreaterThan(before);
      });
    });

    describe('maxMemory enforcement', () => {
      it('normal scripts work within limit', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxMemory: 1024 * 1024 });
        const result = lua.execute_script('return 1 + 2');
        expect(result).toBe(3);
      });

      it('throws OOM when exceeding limit with string.rep', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxMemory: 256 * 1024 });
        expect(() => {
          lua.execute_script("return string.rep('x', 1024 * 1024)");
        }).toThrow(/memory/i);
      });

      it('throws OOM when exceeding limit with table accumulation', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxMemory: 256 * 1024 });
        expect(() => {
          lua.execute_script(`
            t = {}
            for i = 1, 1000000 do
              t[i] = string.rep('x', 100)
            end
          `);
        }).toThrow(/memory/i);
      });

      it('context recovers after OOM — can still run small scripts', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxMemory: 256 * 1024 });

        // Trigger OOM
        expect(() => {
          lua.execute_script("return string.rep('x', 1024 * 1024)");
        }).toThrow(/not enough memory/);

        // Small script should still work
        const result = lua.execute_script('return 42');
        expect(result).toBe(42);
      });
    });

    describe('maxMemory: 0 means unlimited', () => {
      it('allows large allocations with maxMemory: 0', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxMemory: 0 });
        const result = lua.execute_script<string>("return string.rep('x', 100000)");
        expect(result.length).toBe(100000);
      });
    });

    describe('negative maxMemory rejected', () => {
      it('throws RangeError for negative maxMemory', () => {
        expect(() => {
          new lua_native.init(undefined, { libraries: 'all', maxMemory: -1 } as any);
        }).toThrow(/non-negative/);
      });
    });

    describe('callbacks work with memory limit set', () => {
      it('JS callbacks work within memory limit', () => {
        const lua = new lua_native.init(
          { add: (a: number, b: number) => a + b },
          { libraries: 'all', maxMemory: 1024 * 1024 }
        );
        const result = lua.execute_script('return add(10, 20)');
        expect(result).toBe(30);
      });
    });
  });

  // ============================================
  // Execution time limits (maxInstructions)
  // ============================================
  describe('execution limits', () => {
    describe('maxInstructions enforcement', () => {
      it('aborts an infinite loop instead of hanging', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxInstructions: 1_000_000 });
        expect(() => {
          lua.execute_script('while true do end');
        }).toThrow(/instruction limit exceeded/i);
      });

      it('lets a normal script complete within the limit', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxInstructions: 1_000_000 });
        const result = lua.execute_script('local s = 0; for i = 1, 100 do s = s + i end; return s');
        expect(result).toBe(5050);
      });

      it('resets the instruction budget between execute_script calls', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxInstructions: 200_000 });
        // Each call does a moderate amount of work well under the limit; run
        // several in a row to prove the counter does not carry over.
        for (let i = 0; i < 20; i++) {
          const r = lua.execute_script('local s = 0; for j = 1, 1000 do s = s + j end; return s');
          expect(r).toBe(500500);
        }
      });

      it('aborts an infinite loop inside a coroutine', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxInstructions: 500_000 });
        lua.execute_script('co = coroutine.create(function() while true do end end)');
        const result = lua.execute_script<string>(
          'local ok, err = coroutine.resume(co); return tostring(ok) .. ": " .. tostring(err)'
        );
        expect(result).toMatch(/^false: .*instruction limit exceeded/i);
      });

      it('the context still works after an instruction-limit abort', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxInstructions: 1_000_000 });
        expect(() => lua.execute_script('while true do end')).toThrow(/instruction limit/i);
        expect(lua.execute_script('return 42')).toBe(42);
      });

      it('enforces a small limit tightly', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxInstructions: 500 });
        expect(() => {
          lua.execute_script('local s = 0; for i = 1, 1e9 do s = s + i end; return s');
        }).toThrow(/instruction limit exceeded/i);
      });
    });

    describe('maxInstructions: 0 / omitted means unlimited', () => {
      it('runs a long (but finite) loop with maxInstructions: 0', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all', maxInstructions: 0 });
        const result = lua.execute_script('local s = 0; for i = 1, 5000000 do s = s + 1 end; return s');
        expect(result).toBe(5_000_000);
      });

      it('runs a long loop when maxInstructions is omitted', () => {
        const lua = new lua_native.init(undefined, { libraries: 'all' });
        const result = lua.execute_script('local s = 0; for i = 1, 5000000 do s = s + 1 end; return s');
        expect(result).toBe(5_000_000);
      });
    });

    describe('invalid maxInstructions rejected', () => {
      it('throws RangeError for a negative value', () => {
        expect(() => {
          new lua_native.init(undefined, { libraries: 'all', maxInstructions: -1 } as any);
        }).toThrow(/non-negative/);
      });

      it('throws TypeError for a non-number value', () => {
        expect(() => {
          new lua_native.init(undefined, { libraries: 'all', maxInstructions: 'lots' } as any);
        }).toThrow(/must be a number/);
      });
    });

    describe('maxInstructions combines with maxMemory', () => {
      it('both limits are active together', () => {
        const lua = new lua_native.init(undefined, {
          libraries: 'safe',
          maxMemory: 1024 * 1024,
          maxInstructions: 1_000_000,
        });
        expect(lua.execute_script('return 1 + 1')).toBe(2);
        expect(() => lua.execute_script('while true do end')).toThrow(/instruction limit/i);
      });
    });

    describe('timeout (wall clock)', () => {
      it('aborts a runaway script instead of hanging', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 100 });
        const start = Date.now();

        expect(() => lua.execute_script('while true do end')).toThrow(/execution timeout/i);

        // Generous bound: this asserts the loop was interrupted at all, not
        // that the deadline is precise.
        expect(Date.now() - start).toBeLessThan(10_000);
      });

      it('lets a fast script complete normally', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 30_000 });
        expect(lua.execute_script('local s = 0 for i = 1, 100000 do s = s + i end return s'))
          .toBe(5000050000);
      });

      it('treats 0 and omission as no timeout', () => {
        const zero = new lua_native.init({}, { libraries: 'all', timeout: 0 });
        expect(zero.info().timeout).toBe(0);
        expect(zero.execute_script('local s = 0 for i = 1, 200000 do s = s + i end return s'))
          .toBeGreaterThan(0);

        expect(new lua_native.init({}, ALL_LIBS).info().timeout).toBe(0);
      });

      it('reports the configured timeout through info()', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 2500 });
        expect(lua.info().timeout).toBe(2500);
      });

      it('leaves the context usable after a timeout', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 100 });
        expect(() => lua.execute_script('while true do end')).toThrow(/execution timeout/i);
        expect(lua.execute_script('return 2 + 2')).toBe(4);
      });

      it('gives each execution its own budget', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 2000 });
        // Several executions that each fit the budget all succeed, even though
        // together they may exceed it — the deadline resets at every entry.
        for (let i = 0; i < 4; i++) {
          expect(() => lua.execute_script('local s = 0 for i = 1, 300000 do s = s + i end'))
            .not.toThrow();
        }
      });

      it('applies to a coroutine resume', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 100 });
        const co = lua.create_coroutine('return function() while true do end end');

        const result = lua.resume(co);
        expect(result.error).toMatch(/execution timeout/i);
      });

      it('applies to worker-thread async execution', async () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 100 });
        await expect(lua.execute_script_async('while true do end'))
          .rejects.toThrow(/execution timeout/i);

        // The worker is released and the context works again.
        expect(lua.execute_script('return 1')).toBe(1);
      });

      it('survives a reset()', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 100 });
        lua.reset();

        expect(lua.info().timeout).toBe(100);
        expect(() => lua.execute_script('while true do end')).toThrow(/execution timeout/i);
      });

      it('is catchable by a Lua pcall', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 100 });
        // Raised as a normal Lua error, so a script's own pcall sees it. The
        // budget is not refreshed by that, so the script still terminates.
        const [ok, err] = lua.execute_script<[boolean, string]>(
          'local ok, err = pcall(function() while true do end end)\nreturn ok, tostring(err)');
        expect(ok).toBe(false);
        expect(err).toMatch(/execution timeout/i);
      });

      it('rejects a negative or non-numeric timeout', () => {
        expect(() => new lua_native.init({}, { libraries: 'all', timeout: -1 }))
          .toThrow('timeout must be a non-negative number');
        expect(() => new lua_native.init({}, { libraries: 'all', timeout: 'soon' as any }))
          .toThrow('timeout must be a number');
      });
    });

    // A limit that cannot be read as a number of bytes / instructions / ms must
    // be refused, not silently become "unlimited". NaN used to slip past the
    // `< 0` test and reach a double -> size_t cast, which is undefined behaviour
    // and on arm64 produced 0 — the value that means "no limit".
    describe('numeric limits refuse NaN and saturate at Infinity', () => {
      const limits = ['maxMemory', 'maxInstructions', 'timeout'] as const;

      for (const key of limits) {
        it(`${key}: NaN is refused`, () => {
          expect(() => new lua_native.init({}, { libraries: 'all', [key]: NaN }))
            .toThrow(`${key} must be a non-negative number`);
        });

        it(`${key}: Infinity is accepted and is not "unlimited by accident"`, () => {
          const lua = new lua_native.init({}, { libraries: 'all', [key]: Infinity });
          const info = lua.info();
          const reported = key === 'maxMemory' ? info.memoryLimit : info[key];
          // Saturated, not wrapped to 0: 0 is the "no limit" sentinel.
          expect(reported).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
          expect(lua.execute_script<number>('return 1 + 1')).toBe(2);
        });

        // The test above reads the limit back and runs three instructions. A
        // limit is enforced from the count hook, which first fires a thousand
        // instructions in, so it never met one. `timeout: Infinity` was not
        // unlimited by accident — it was *expired* by accident: 2^64-1 ms read
        // as a signed count is a deadline in the past, and every script long
        // enough to reach the hook ended with "execution timeout". Found
        // November 25, 2026, while widening the limits for the WASM target.
        it(`${key}: Infinity does not end a script that runs long enough to be checked`, () => {
          const lua = new lua_native.init({}, { libraries: 'all', [key]: Infinity });
          expect(lua.execute_script<number>(
            'local x = 0; for i = 1, 2e6 do x = x + i end; return x')).toBe(2000001000000);
        });
      }

      // Short of Infinity the sum still has to fit the clock: anything past
      // roughly 292 years overflowed on its way to nanoseconds.
      for (const timeout of [2 ** 63, 2 ** 62, 1e16]) {
        it(`timeout: ${timeout} ms is a deadline that never arrives, not one already past`, () => {
          const lua = new lua_native.init({}, { libraries: 'all', timeout });
          expect(lua.info().timeout).toBe(timeout);
          expect(lua.execute_script<number>(
            'local x = 0; for i = 1, 2e6 do x = x + i end; return x')).toBe(2000001000000);
        });
      }

      it("gc('step', NaN) is refused", () => {
        const lua = new lua_native.init({}, { libraries: 'all' });
        expect(() => lua.gc('step', NaN)).toThrow(/stepSize must be non-negative/);
      });

      it('an unknown library name is refused before any state is created', () => {
        // Regression guard for the message only; the leak this path used to
        // have (a lua_State per failed construction) is not observable here.
        expect(() => new lua_native.init({}, { libraries: ['bogus'] as any }))
          .toThrow("Unknown Lua library: 'bogus'");
      });
    });

    describe('timeout and maxInstructions together', () => {
      it('aborts on instructions when that limit is tighter', () => {
        const lua = new lua_native.init({}, {
          libraries: 'all', timeout: 60_000, maxInstructions: 50_000,
        });
        expect(() => lua.execute_script('while true do end'))
          .toThrow(/instruction limit exceeded/i);
      });

      it('aborts on time when the timeout is tighter', () => {
        const lua = new lua_native.init({}, {
          libraries: 'all', timeout: 100, maxInstructions: 4_000_000_000,
        });
        expect(() => lua.execute_script('while true do end')).toThrow(/execution timeout/i);
      });

      it('reports both through info()', () => {
        const lua = new lua_native.init({}, {
          libraries: 'all', timeout: 5000, maxInstructions: 1_000_000,
        });
        const info = lua.info();
        expect(info.timeout).toBe(5000);
        expect(info.maxInstructions).toBe(1_000_000);
      });

      it('keeps working with a debug hook installed and removed', () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 100 });
        let hookEvents = 0;
        // A line-only mask must not displace the count hook the timeout needs.
        lua.set_hook(() => hookEvents++, { line: true });

        expect(() => lua.execute_script('while true do end')).toThrow(/execution timeout/i);
        expect(hookEvents).toBeGreaterThan(0);

        lua.remove_hook();
        expect(() => lua.execute_script('while true do end')).toThrow(/execution timeout/i);
      });

      it('still honors cancel() during async execution', async () => {
        const lua = new lua_native.init({}, { libraries: 'all', timeout: 60_000 });
        const pending = lua.execute_script_async('while true do end');
        setTimeout(() => lua.cancel(), 50);

        await expect(pending).rejects.toThrow(/execution cancelled/i);
      });
    });
  });

  // ============================================
  // TYPE-SYSTEM FIDELITY (B1 + B2)
  // ============================================
  describe('type-system fidelity', () => {
    describe('BigInt', () => {
      it('converts a JS BigInt to a Lua integer', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('n', 42n as any);
        expect(lua.execute_script('return n')).toBe(42);
        expect(lua.execute_script('return math.type(n)')).toBe('integer');
      });

      it('preserves 64-bit precision beyond Number.MAX_SAFE_INTEGER', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const big = 9007199254740993n; // 2^53 + 1, not exactly representable as a double
        lua.set_global('n', big as any);
        const back = lua.execute_script('return n');
        expect(typeof back).toBe('bigint');
        expect(back).toBe(big);
      });

      it('returns large Lua integers as BigInt', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const r = lua.execute_script('return math.maxinteger');
        expect(typeof r).toBe('bigint');
        expect(r).toBe(9223372036854775807n);
      });

      it('returns small Lua integers as Number', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const r = lua.execute_script('return 123');
        expect(typeof r).toBe('number');
        expect(r).toBe(123);
      });

      it('throws for a BigInt out of int64 range', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.set_global('n', (2n ** 100n) as any)).toThrow(/out of range/);
      });
    });

    describe('Symbol', () => {
      it('rejects a JS Symbol with a clear error', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.set_global('s', Symbol('x') as any)).toThrow(/Symbol/);
      });
    });

    describe('binary data', () => {
      it('converts a Buffer to a binary-safe Lua string', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('buf', Buffer.from('hello') as any);
        expect(lua.execute_script('return buf')).toBe('hello');
        expect(lua.execute_script('return #buf')).toBe(5);
      });

      it('preserves embedded null bytes from a Buffer', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('buf', Buffer.from([0x00, 0x01, 0xff]) as any);
        expect(lua.execute_script('return #buf')).toBe(3);
        expect(lua.execute_script('return string.byte(buf, 3)')).toBe(255);
      });

      it('converts a Uint8Array to a Lua string', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('ta', new Uint8Array([104, 105]) as any); // "hi"
        expect(lua.execute_script('return ta')).toBe('hi');
      });

      it('honors a typed-array byteOffset (subarray view)', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const sub = new Uint8Array([1, 2, 3, 4, 5]).subarray(2); // [3,4,5], offset 2
        lua.set_global('sub', sub as any);
        expect(lua.execute_script('return #sub')).toBe(3);
        expect(lua.execute_script('return string.byte(sub, 1)')).toBe(3);
      });

      it('uses raw byte length for wide typed arrays', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('u16', new Uint16Array([1, 2]) as any); // 4 bytes
        expect(lua.execute_script('return #u16')).toBe(4);
      });

      it('converts an ArrayBuffer to a Lua string', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('ab', new Uint8Array([65, 66, 67]).buffer as any); // "ABC"
        expect(lua.execute_script('return ab')).toBe('ABC');
      });

      it('handles an empty Buffer', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('buf', Buffer.alloc(0) as any);
        expect(lua.execute_script('return #buf')).toBe(0);
      });
    });

    describe('Date', () => {
      it('converts a Date to epoch milliseconds', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('d', new Date(1234) as any);
        expect(lua.execute_script('return d')).toBe(1234);
      });
    });

    describe('Map', () => {
      it('converts a Map to a Lua table', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('m', new Map([['a', 1], ['b', 2]]) as any);
        expect(lua.execute_script('return m.a')).toBe(1);
        expect(lua.execute_script('return m.b')).toBe(2);
      });

      it('recurses into nested Map values', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('m', new Map<string, any>([['nested', new Map([['x', 5]])]]) as any);
        expect(lua.execute_script('return m.nested.x')).toBe(5);
      });
    });

    describe('Set', () => {
      it('converts a Set to a Lua array', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('s', new Set([10, 20, 30]) as any);
        expect(lua.execute_script('return #s')).toBe(3);
        expect(lua.execute_script('return s[1]')).toBe(10);
        expect(lua.execute_script('return s[3]')).toBe(30);
      });
    });

    describe('RegExp', () => {
      it('converts a RegExp to its source pattern string', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('re', /foo\d+/g as any);
        expect(lua.execute_script('return re')).toBe('foo\\d+');
      });
    });

    describe('custom type converters (register_type_converter)', () => {
      class Money {
        constructor(public cents: number) {}
      }

      it('applies a registered converter for a custom class', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(
          (v) => v instanceof Money,
          (v: Money) => ({ cents: v.cents, dollars: v.cents / 100 })
        );
        lua.set_global('price', new Money(1299) as any);
        expect(lua.execute_script('return price.cents')).toBe(1299);
        expect(lua.execute_script('return price.dollars')).toBe(12.99);
      });

      it('lets a converter override built-in handling (Date)', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(
          (v) => v instanceof Date,
          () => 'custom-date'
        );
        lua.set_global('d', new Date() as any);
        expect(lua.execute_script('return d')).toBe('custom-date');
      });

      it('consults converters in registration order (first match wins)', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(() => true, () => 'first');
        lua.register_type_converter(() => true, () => 'second');
        lua.set_global('o', {} as any);
        expect(lua.execute_script('return o')).toBe('first');
      });

      it('does not intercept internal round-trip markers (reference integrity)', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('shared = setmetatable({ v = 7 }, {})');
        const proxy = lua.get_global('shared'); // metatabled table -> Proxy w/ _tableRef
        lua.register_type_converter(() => true, () => 'HIJACKED');
        lua.set_global('roundtrip', proxy);
        // The proxy must round-trip as the original table, not be hijacked.
        expect(lua.execute_script('return roundtrip.v')).toBe(7);
      });

      it('does not intercept plain primitives', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(() => true, () => 'converted');
        lua.set_global('n', 5);
        lua.set_global('s', 'hi');
        expect(lua.execute_script('return n')).toBe(5);
        expect(lua.execute_script('return s')).toBe('hi');
      });

      it('throws when arguments are not both functions', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).register_type_converter(null, () => {})).toThrow(/two functions/);
        expect(() => (lua as any).register_type_converter(() => true)).toThrow(/two functions/);
      });
    });
  });

  // ============================================
  // CLASS / USERTYPE BINDING (C1 + C2 + C3)
  // ============================================
  describe('class / usertype binding', () => {
    class Vec {
      constructor(public x: number, public y: number) {}
    }

    function makeVecContext() {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.register_class('Vec', {
        construct: (x, y) => new Vec(x as number, y as number),
        readable: true,
        writable: true,
        methods: {
          length: (self) => Math.hypot(self.x, self.y),
          add_in_place: (self, other) => {
            self.x += other.x;
            self.y += other.y;
            return self;
          },
          coords: (self) => [self.x, self.y],
        },
        metamethods: {
          __add: (a, b) => ({ x: a.x + b.x, y: a.y + b.y }),
          __eq: (a, b) => a.x === b.x && a.y === b.y,
          __lt: (a, b) => a.x * a.x + a.y * a.y < b.x * b.x + b.y * b.y,
          __le: (a, b) => a.x * a.x + a.y * a.y <= b.x * b.x + b.y * b.y,
          __unm: (a) => ({ x: -a.x, y: -a.y }),
          __tostring: (self) => `(${self.x}, ${self.y})`,
          __concat: (a, b) =>
            (typeof a === 'string' ? a : `(${a.x},${a.y})`) +
            (typeof b === 'string' ? b : `(${b.x},${b.y})`),
        },
      });
      return lua;
    }

    describe('C1 — construction', () => {
      it('constructs an instance via Class.new()', () => {
        const lua = makeVecContext();
        const [x, y] = lua.execute_script('local v = Vec.new(3, 4); return v.x, v.y');
        expect(x).toBe(3);
        expect(y).toBe(4);
      });

      it('passes constructor arguments through', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const seen: any[] = [];
        lua.register_class('Thing', {
          construct: (...args) => {
            seen.push(args);
            return { sum: (args as number[]).reduce((a, b) => a + b, 0) };
          },
          readable: true,
        });
        const r = lua.execute_script('return Thing.new(1, 2, 3).sum');
        expect(r).toBe(6);
        expect(seen[0]).toEqual([1, 2, 3]);
      });

      it('creates independent instances', () => {
        const lua = makeVecContext();
        const [ax, bx] = lua.execute_script(`
          local a = Vec.new(1, 1)
          local b = Vec.new(9, 9)
          a.x = 5
          return a.x, b.x
        `);
        expect(ax).toBe(5);
        expect(bx).toBe(9);
      });

      it('throws if the constructor does not return an object', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_class('Bad', { construct: () => 42 as any });
        expect(() => lua.execute_script('return Bad.new()')).toThrow(/must return an object/);
      });
    });

    describe('C2 — methods & properties', () => {
      it('calls instance methods with self', () => {
        const lua = makeVecContext();
        expect(lua.execute_script('return Vec.new(3, 4):length()')).toBe(5);
      });

      it('returns multiple values from a method', () => {
        const lua = makeVecContext();
        const [x, y] = lua.execute_script('return Vec.new(7, 8):coords()');
        expect(x).toBe(7);
        expect(y).toBe(8);
      });

      it('mutates instance state through a method that returns self', () => {
        const lua = makeVecContext();
        const [x, y] = lua.execute_script(`
          local v = Vec.new(1, 2)
          v:add_in_place(Vec.new(10, 20))
          return v.x, v.y
        `);
        expect(x).toBe(11);
        expect(y).toBe(22);
      });

      it('reads and writes properties', () => {
        const lua = makeVecContext();
        const [before, after] = lua.execute_script(`
          local v = Vec.new(1, 1)
          local before = v.x
          v.x = 99
          return before, v.x
        `);
        expect(before).toBe(1);
        expect(after).toBe(99);
      });

      it('methods work even when the class is not readable', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_class('Secret', {
          construct: (v) => ({ hidden: v }),
          methods: { reveal: (self) => self.hidden },
        });
        expect(lua.execute_script('return Secret.new(42):reveal()')).toBe(42);
        // property read is nil because the class is not readable
        expect(lua.execute_script('return Secret.new(42).hidden')).toBeNull();
      });
    });

    describe('C3 — operator overloading', () => {
      it('__add', () => {
        const lua = makeVecContext();
        const sum = lua.execute_script('return Vec.new(1, 2) + Vec.new(3, 4)');
        expect(sum).toEqual({ x: 4, y: 6 });
      });

      it('__tostring', () => {
        const lua = makeVecContext();
        expect(lua.execute_script('return tostring(Vec.new(3, 4))')).toBe('(3, 4)');
      });

      it('__eq', () => {
        const lua = makeVecContext();
        expect(lua.execute_script('return Vec.new(1, 2) == Vec.new(1, 2)')).toBe(true);
        expect(lua.execute_script('return Vec.new(1, 2) == Vec.new(9, 9)')).toBe(false);
      });

      it('__lt and __le', () => {
        const lua = makeVecContext();
        expect(lua.execute_script('return Vec.new(1, 1) < Vec.new(5, 5)')).toBe(true);
        expect(lua.execute_script('return Vec.new(5, 5) <= Vec.new(5, 5)')).toBe(true);
        expect(lua.execute_script('return Vec.new(9, 9) < Vec.new(1, 1)')).toBe(false);
      });

      it('__unm', () => {
        const lua = makeVecContext();
        expect(lua.execute_script('local n = -Vec.new(2, 3); return n.x, n.y')).toEqual([-2, -3]);
      });

      it('__concat', () => {
        const lua = makeVecContext();
        expect(lua.execute_script('return Vec.new(1, 2) .. "!"')).toBe('(1,2)!');
      });

      it('__len', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_class('Bag', {
          construct: (...items) => ({ items }),
          metamethods: { __len: (self) => self.items.length },
        });
        expect(lua.execute_script('return #Bag.new(10, 20, 30)')).toBe(3);
      });

      it('__call', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_class('Multiplier', {
          construct: (factor) => ({ factor }),
          metamethods: { __call: (self, n) => self.factor * n },
        });
        expect(lua.execute_script('return Multiplier.new(10)(5)')).toBe(50);
      });
    });

    describe('round-trip identity', () => {
      it('an instance passed to JS returns as the same object', () => {
        const lua = makeVecContext();
        let captured: any = null;
        lua.set_global('inspect', (v: any) => {
          captured = v;
          return v.x + v.y;
        });
        const r = lua.execute_script('local v = Vec.new(3, 4); return inspect(v)');
        expect(r).toBe(7);
        expect(captured).toBeInstanceOf(Vec);
      });

      it('an instance round-tripped through JS still works as a class instance', () => {
        const lua = makeVecContext();
        lua.set_global('echo', (v: any) => v); // returns the same instance
        const [len, str] = lua.execute_script(`
          local v = Vec.new(3, 4)
          local v2 = echo(v)
          return v2:length(), tostring(v2)
        `);
        expect(len).toBe(5);
        expect(str).toBe('(3, 4)');
      });

      it('M6: a class instance from another context is deep-copied, not aliased to a local slot', () => {
        // Both contexts mint class-ref id 1 for their first instance. Passing
        // context A's instance into context B must NOT be mistaken for B's own
        // userdata slot 1 (a cross-context identity collision) — the foreign
        // marker is ignored and the object falls through to a plain deep copy.
        const a = makeVecContext();
        const b = makeVecContext();

        // Give B its own instance first, so B's js_userdata_ slot 1 is occupied
        // by a DIFFERENT object than A's slot 1.
        b.execute_script('B_LOCAL = Vec.new(100, 200)');

        const foreign = a.execute_script('return Vec.new(3, 4)'); // A's ref id 1
        b.set_global('foreign', foreign);

        // In B, the foreign value is a plain table (deep copy), not B's Vec #1:
        // its fields survive, but it carries no class metatable/methods and is
        // not identical to B_LOCAL.
        expect(b.execute_script('return foreign.x, foreign.y')).toEqual([3, 4]);
        expect(b.execute_script('return getmetatable(foreign) == getmetatable(B_LOCAL)')).toBe(false);
        expect(b.execute_script('local ok = pcall(function() return foreign:length() end); return ok')).toBe(false);
        // B's own instance is untouched by the collision.
        expect(b.execute_script('return B_LOCAL:length()')).toBeCloseTo(Math.hypot(100, 200));
      });

      it('M6: a class instance still round-trips within its OWN context', () => {
        // The identity check must not break the normal same-context round-trip.
        const lua = makeVecContext();
        const v = lua.execute_script('return Vec.new(6, 8)');
        lua.set_global('back', v);
        expect(lua.execute_script('return back:length()')).toBe(10);
        expect(lua.execute_script('return tostring(back)')).toBe('(6, 8)');
      });
    });

    describe('multiple classes coexist', () => {
      it('keeps methods and metatables separate per class', () => {
        const lua = makeVecContext();
        lua.register_class('Counter', {
          construct: (start) => ({ n: start }),
          readable: true,
          methods: { inc: (self) => { self.n += 1; return self; } },
        });
        const [vlen, cn] = lua.execute_script(`
          local v = Vec.new(3, 4)
          local c = Counter.new(0)
          c:inc(); c:inc()
          return v:length(), c.n
        `);
        expect(vlen).toBe(5);
        expect(cn).toBe(2);
      });
    });

    describe('garbage collection', () => {
      it('reclaims instances without leaking or crashing', () => {
        const lua = makeVecContext();
        lua.execute_script(`
          for i = 1, 500 do
            local v = Vec.new(i, i)
            local _ = v:length()
          end
          collectgarbage('collect')
        `);
        // Still fully usable afterwards
        expect(lua.execute_script('return Vec.new(3, 4):length()')).toBe(5);
      });
    });

    describe('validation', () => {
      it('throws when the definition lacks a construct function', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.register_class('X', {} as any)).toThrow(/construct/);
      });

      it('throws when arguments are invalid', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).register_class('X')).toThrow(/requires/);
        expect(() => (lua as any).register_class(123, {})).toThrow(/requires/);
      });
    });
  });

  // ============================================
  // ASYNCHRONOUS & CONCURRENCY INTEROP (A1 + A2 + A3)
  // ============================================
  describe('async / concurrency interop', () => {
    const sleep = <T>(ms: number, value?: T): Promise<T> =>
      new Promise((resolve) => setTimeout(() => resolve(value as T), ms));

    describe('A1 — awaiting JS promises from Lua', () => {
      it('transparently awaits a Promise returned by a host function', async () => {
        const lua = new lua_native.init(
          { fetchUser: async (id: number) => { await sleep(5); return { id, name: `User${id}` }; } },
          ALL_LIBS
        );
        const r = await lua.execute_async(`
          local u = fetchUser(7)
          return u.name
        `);
        expect(r).toBe('User7');
      });

      it('awaits multiple promises sequentially', async () => {
        const lua = new lua_native.init(
          { getN: async (n: number) => { await sleep(3); return n * 10; } },
          ALL_LIBS
        );
        const r = await lua.execute_async(`
          local a = getN(1)
          local b = getN(2)
          local c = getN(3)
          return a + b + c
        `);
        expect(r).toBe(60);
      });

      it('awaits an already-resolved Promise', async () => {
        const lua = new lua_native.init(
          { now: () => Promise.resolve(42) },
          ALL_LIBS
        );
        expect(await lua.execute_async('return now()')).toBe(42);
      });

      it('resolves undefined when the script returns nothing', async () => {
        const lua = new lua_native.init(
          { ping: async () => { await sleep(2); return true; } },
          ALL_LIBS
        );
        const r = await lua.execute_async('ping()');
        expect(r).toBeUndefined();
      });

      it('returns multiple values', async () => {
        const lua = new lua_native.init(
          { two: async () => { await sleep(2); return 2; } },
          ALL_LIBS
        );
        const [a, b] = await lua.execute_async('local x = two(); return x, x * 5');
        expect(a).toBe(2);
        expect(b).toBe(10);
      });

      it('awaits a Promise from an object method (obj:method())', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('api', {}, {
          methods: { load: async () => { await sleep(3); return 'loaded'; } },
        });
        expect(await lua.execute_async('return api:load()')).toBe('loaded');
      });

      it('awaits a Promise from a class method', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_class('Client', {
          construct: () => ({}),
          methods: { get: async (_self, id: number) => { await sleep(3); return id * 2; } },
        });
        expect(await lua.execute_async('return Client.new():get(21)')).toBe(42);
      });
    });

    describe('A2 — callbacks during async execution', () => {
      it('runs synchronous JS callbacks in async mode', async () => {
        const lua = new lua_native.init({ add: (a: number, b: number) => a + b }, ALL_LIBS);
        expect(await lua.execute_async('return add(2, 3)')).toBe(5);
      });

      it('mixes sync callbacks and awaited promises', async () => {
        const lua = new lua_native.init(
          {
            double: (n: number) => n * 2,
            fetchBase: async () => { await sleep(3); return 5; },
          },
          ALL_LIBS
        );
        const r = await lua.execute_async('return double(fetchBase())');
        expect(r).toBe(10);
      });
    });

    describe('rejections', () => {
      it('raises a rejected Promise as a Lua error catchable by pcall', async () => {
        const lua = new lua_native.init(
          { willFail: () => Promise.reject(new Error('boom')) },
          ALL_LIBS
        );
        const [ok, err] = await lua.execute_async(`
          local ok, err = pcall(function() return willFail() end)
          return ok, err.message
        `);
        expect(ok).toBe(false);
        expect(String(err)).toMatch(/boom/);
      });

      it('rejects the returned Promise on an uncaught rejection', async () => {
        const lua = new lua_native.init(
          { willFail: () => Promise.reject(new Error('kaboom')) },
          ALL_LIBS
        );
        await expect(lua.execute_async('return willFail()')).rejects.toThrow(/kaboom/);
      });

      it('rejects on a Lua runtime error', async () => {
        const lua = new lua_native.init(
          { ok: async () => { await sleep(2); return 1; } },
          ALL_LIBS
        );
        await expect(
          lua.execute_async('ok(); error("script failed")')
        ).rejects.toThrow(/script failed/);
      });

      it('rejects on a compile error', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        await expect(lua.execute_async('this is not lua !!!')).rejects.toThrow(/syntax error/);
      });

      it('rejects a top-level coroutine.yield (no resumer)', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        await expect(
          lua.execute_async('coroutine.yield(5); return 1')
        ).rejects.toThrow(/yield is not supported/);
      });
    });

    describe('synchronous execution guard', () => {
      it('throws when a Promise-returning host function is called synchronously', () => {
        const lua = new lua_native.init({ fetchThing: async () => 1 }, ALL_LIBS);
        expect(() => lua.execute_script('return fetchThing()')).toThrow(/execute_async/);
      });
    });

    describe('busy state', () => {
      it('reports busy while awaiting and clears when done', async () => {
        const lua = new lua_native.init(
          { slow: async () => { await sleep(20); return 1; } },
          ALL_LIBS
        );
        const p = lua.execute_async('return slow()');
        expect(lua.is_busy()).toBe(true);
        await p;
        expect(lua.is_busy()).toBe(false);
      });

      it('rejects/throws a second async run while one is in flight', async () => {
        const lua = new lua_native.init(
          { slow: async () => { await sleep(20); return 1; } },
          ALL_LIBS
        );
        const p = lua.execute_async('return slow()');
        expect(() => lua.execute_async('return 1')).toThrow(/busy/);
        await p;
      });

      it('is reusable after an async run completes', async () => {
        const lua = new lua_native.init(
          { val: async () => { await sleep(3); return 7; } },
          ALL_LIBS
        );
        expect(await lua.execute_async('return val()')).toBe(7);
        expect(await lua.execute_async('return val() + 1')).toBe(8);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    describe('A3 — cancellation', () => {
      it('cancel() rejects the in-flight run while it is awaiting', async () => {
        const lua = new lua_native.init(
          { slow: async () => { await sleep(50); return 1; } },
          ALL_LIBS
        );
        const p = lua.execute_async('local x = slow(); return x');
        // Cancel on the next tick, while the coroutine is suspended awaiting.
        await sleep(5);
        lua.cancel();
        await expect(p).rejects.toThrow(/cancelled/);
        expect(lua.is_busy()).toBe(false);
      });

      it('cancel() is a no-op when nothing is running', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.cancel()).not.toThrow();
      });

      it('is reusable after a cancellation', async () => {
        const lua = new lua_native.init(
          { slow: async () => { await sleep(50); return 1; }, fast: async () => 9 },
          ALL_LIBS
        );
        const p = lua.execute_async('return slow()');
        await sleep(5);
        lua.cancel();
        await expect(p).rejects.toThrow(/cancelled/);
        expect(await lua.execute_async('return fast()')).toBe(9);
      });
    });

    describe('concurrency across contexts', () => {
      it('runs independent contexts concurrently', async () => {
        const make = (base: number) =>
          new lua_native.init(
            { get: async () => { await sleep(10); return base; } },
            ALL_LIBS
          );
        const ctxs = [1, 2, 3, 4].map(make);
        const results = await Promise.all(
          ctxs.map((lua, i) => lua.execute_async(`return get() * ${i + 1}`))
        );
        expect(results).toEqual([1, 4, 9, 16]);
      });
    });
  });

  // ============================================
  // ERROR FIDELITY (D1 + D2 + D3)
  // ============================================
  describe('error fidelity', () => {
    describe('D2 — stack traces', () => {
      it('includes a Lua traceback in error messages', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() =>
          lua.execute_script('function foo() error("boom") end\nfoo()')
        ).toThrow(/stack traceback/);
      });

      it('shows the call chain across nested functions', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        try {
          lua.execute_script(`
            function a() error("deep") end
            function b() a() end
            function c() b() end
            c()
          `);
          throw new Error('should have thrown');
        } catch (e: any) {
          expect(e.message).toMatch(/deep/);
          expect(e.message).toMatch(/stack traceback/);
          expect(e.message).toMatch(/'a'/);
        }
      });

      it('produces tracebacks even without the debug library loaded', () => {
        const lua = new lua_native.init({}, { libraries: ['base'] });
        expect(() => lua.execute_script('error("no debug lib")')).toThrow(/stack traceback/);
      });

      it('includes a traceback for errors in returned Lua functions', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fn = lua.execute_script<Function>('return function() error("fn boom") end');
        expect(() => (fn as any)()).toThrow(/stack traceback/);
      });
    });

    describe('D1 — JS Error fidelity', () => {
      it('surfaces the original Error instance across the boundary', () => {
        const original = new Error('original message');
        const lua = new lua_native.init({ boom: () => { throw original; } }, ALL_LIBS);
        try {
          lua.execute_script('boom()');
          throw new Error('should have thrown');
        } catch (e) {
          expect(e).toBe(original);
        }
      });

      it('preserves the error name, custom properties, and subclass', () => {
        class DBError extends Error {
          code = 'E_DB';
          constructor(m: string) { super(m); this.name = 'DBError'; }
        }
        const lua = new lua_native.init({ query: () => { throw new DBError('bad query'); } }, ALL_LIBS);
        try {
          lua.execute_script('query()');
          throw new Error('should have thrown');
        } catch (e: any) {
          expect(e).toBeInstanceOf(DBError);
          expect(e.name).toBe('DBError');
          expect(e.message).toBe('bad query');
          expect(e.code).toBe('E_DB');
        }
      });

      it('exposes the JS error as a readable table inside Lua', () => {
        const lua = new lua_native.init({
          boom: () => { const e = new Error('lua sees this'); e.name = 'BoomError'; throw e; },
        }, ALL_LIBS);
        const r = lua.execute_script(`
          local ok, err = pcall(boom)
          return { ok = ok, message = err.message, name = err.name, hasStack = type(err.stack) }
        `) as any;
        expect(r.ok).toBe(false);
        expect(r.message).toBe('lua sees this');
        expect(r.name).toBe('BoomError');
        expect(r.hasStack).toBe('string');
      });

      it('preserves fidelity through a userdata method', () => {
        const original = new Error('method failure');
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('svc', {}, { methods: { call: () => { throw original; } } });
        try {
          lua.execute_script('svc:call()');
          throw new Error('should have thrown');
        } catch (e) {
          expect(e).toBe(original);
        }
      });

      it('preserves fidelity through async execution', async () => {
        const original = new Error('async failure');
        const lua = new lua_native.init(
          { boom: async () => { await Promise.resolve(); throw original; } },
          ALL_LIBS
        );
        await expect(lua.execute_async('return boom()')).rejects.toBe(original);
      });

      it('falls back to the string form for non-object throws', () => {
        const lua = new lua_native.init({ boom: () => { throw 'raw string'; } }, ALL_LIBS);
        expect(() => lua.execute_script('boom()')).toThrow(/raw string/);
      });
    });

    describe('D3 — protected calls from JS', () => {
      it('returns ok with the value on success', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const add = lua.execute_script<Function>('return function(a, b) return a + b end');
        expect(lua.pcall(add as any, 2, 3)).toEqual({ ok: true, value: 5 });
      });

      it('returns ok:false with the error on failure', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fail = lua.execute_script<Function>('return function() error("nope") end');
        const r = lua.pcall(fail as any);
        expect(r.ok).toBe(false);
        expect(String((r as any).error.message)).toMatch(/nope/);
      });

      it('preserves the original JS Error through pcall', () => {
        const original = new Error('captured');
        const lua = new lua_native.init({ boom: () => { throw original; } }, ALL_LIBS);
        const call = lua.execute_script<Function>('return function() boom() end');
        const r = lua.pcall(call as any);
        expect(r.ok).toBe(false);
        expect((r as any).error).toBe(original);
      });

      it('returns multiple Lua return values as an array', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const multi = lua.execute_script<Function>('return function() return 1, 2, 3 end');
        expect(lua.pcall(multi as any)).toEqual({ ok: true, value: [1, 2, 3] });
      });

      it('throws for a non-function argument', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).pcall(42)).toThrow(/requires a function/);
      });
    });
  });

  // ============================================
  // I/O, OUTPUT & MODULE RESOLUTION (E1 + E2 + E3)
  // ============================================
  describe('I/O, output, and module resolution', () => {
    describe('E1 — output redirection', () => {
      it('captures print() output via the print option', () => {
        const out: string[] = [];
        const lua = new lua_native.init({}, { libraries: 'all', print: (t: string) => out.push(t) });
        lua.execute_script('print("hello", 42)\nprint("world")');
        expect(out).toEqual(['hello\t42\n', 'world\n']);
      });

      it('formats faithfully (tabs, newline, __tostring)', () => {
        const out: string[] = [];
        const lua = new lua_native.init({}, { libraries: 'all', print: (t: string) => out.push(t) });
        lua.execute_script(`
          local obj = setmetatable({}, { __tostring = function() return "OBJ" end })
          print(1, obj, true)
        `);
        expect(out).toEqual(['1\tOBJ\ttrue\n']);
      });

      it('redirects io.write without adding separators or a newline', () => {
        const out: string[] = [];
        const lua = new lua_native.init({}, { libraries: 'all', print: (t: string) => out.push(t) });
        lua.execute_script('io.write("a"); io.write("b", "c")');
        expect(out).toEqual(['a', 'bc']);
      });

      it('can be set and cleared at runtime via set_print_handler', () => {
        const out: string[] = [];
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_print_handler((t: string) => out.push(t));
        lua.execute_script('print("captured")');
        expect(out).toEqual(['captured\n']);
        // Clearing must not throw (output falls back to stdout).
        expect(() => lua.set_print_handler(null)).not.toThrow();
        expect(() => lua.execute_script('print("to stdout")')).not.toThrow();
      });

      it('the print option overrides a callback-provided print', () => {
        const viaOption: string[] = [];
        const viaCallback: string[] = [];
        const lua = new lua_native.init(
          { print: (...args: any[]) => viaCallback.push(args.join(',')) },
          { libraries: 'all', print: (t: string) => viaOption.push(t) }
        );
        lua.execute_script('print("x")');
        expect(viaOption).toEqual(['x\n']);
        expect(viaCallback).toEqual([]);
      });
    });

    describe('E2 — dynamic require via a JS searcher', () => {
      it('resolves a module from returned Lua source', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.add_searcher((name: string) =>
          name === 'greeter'
            ? 'return { hi = function(n) return "Hi, " .. n end }'
            : null
        );
        expect(lua.execute_script('return require("greeter").hi("Ada")')).toBe('Hi, Ada');
      });

      it('caches the module (require returns the same table)', () => {
        let calls = 0;
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.add_searcher((name: string) => {
          if (name === 'counter') { calls++; return 'return { n = 1 }'; }
          return null;
        });
        expect(lua.execute_script('return require("counter") == require("counter")')).toBe(true);
        expect(calls).toBe(1);
      });

      it('lets require fall through when the searcher returns null', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.add_searcher(() => null);
        expect(() => lua.execute_script('require("missing")')).toThrow(/module 'missing'/);
      });

      it('coexists with register_module', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('static', { tag: 'S' });
        lua.add_searcher((name: string) =>
          name === 'dynamic' ? 'return { tag = "D" }' : null
        );
        const [s, d] = lua.execute_script('return require("static").tag, require("dynamic").tag');
        expect(s).toBe('S');
        expect(d).toBe('D');
      });

      it('reports source errors from the searcher', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.add_searcher(() => 'this is not valid lua @@@');
        expect(() => lua.execute_script('require("bad")')).toThrow(/error loading JS module 'bad'/);
      });

      it('throws when the package library is not loaded', () => {
        const lua = new lua_native.init({}, { libraries: ['base'] });
        expect(() => lua.add_searcher(() => null)).toThrow(/package/);
      });

      it('throws for a non-function argument', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).add_searcher(42)).toThrow(/requires a function/);
      });
    });

    describe('E3 — bytecode / untrusted-chunk guard', () => {
      const compiled = () => {
        const c = new lua_native.init({}, ALL_LIBS);
        return c.compile('return 42');
      };

      it('loads bytecode by default', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.load_bytecode(compiled())).toBe(42);
      });

      it('rejects load_bytecode when allowBytecode is false', () => {
        const lua = new lua_native.init({}, { libraries: 'all', allowBytecode: false });
        expect(() => lua.load_bytecode(compiled())).toThrow(/disabled/);
      });

      it('forces load() to reject binary chunks when disabled', () => {
        const lua = new lua_native.init({}, { libraries: 'all', allowBytecode: false });
        lua.set_global('bc', compiled().toString('latin1'));
        // A binary chunk fails to load (load returns nil, err).
        expect(lua.execute_script('local f = load(bc); return f == nil')).toBe(true);
      });

      it('still allows text chunks via load() when disabled', () => {
        const lua = new lua_native.init({}, { libraries: 'all', allowBytecode: false });
        expect(lua.execute_script('return load("return 7")()')).toBe(7);
      });

      // The chunk above touches no global, so it has no _ENV upvalue and cannot
      // detect that SafeLoad was handing the loader an explicit nil `env`. Lua
      // decides "was an env supplied" with lua_isnone, so an explicit nil counts
      // as supplied — every chunk that *did* touch a global got _ENV = nil the
      // moment this guard was on. Found August 6, 2026 while closing the file
      // doors below; this is the assertion the original test could not make.
      it('still allows text chunks that touch globals when disabled', () => {
        const lua = new lua_native.init({}, { libraries: 'all', allowBytecode: false });
        lua.set_global('x', 5);
        expect(lua.execute_script('return load("return x")()')).toBe(5);
      });

      // The guard was `load_bytecode` + `load` until August 6, 2026 — one class
      // short. `loadfile`, `dofile` and `require` are stock Lua C functions that
      // reach luaL_loadfilex with mode "bt", so each was an open door into the
      // undumper. The two host-side file doors were open for the same reason.
      //
      // These matter more than an ordinary refusal pin: executing untrusted
      // *source* is memory-safe and undumping untrusted *bytecode* is not, so a
      // bypass converts a conceded capability into an unconceded one.
      describe('the file doors (W1, August 6, 2026)', () => {
        const REFUSED = /binary chunk|bytecode/i;
        let dir: string;
        let luac: string;

        const gated = () =>
          new lua_native.init({}, { libraries: 'all', allowBytecode: false });

        beforeEach(() => {
          dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-e3-'));
          luac = path.join(dir, 'chunk.lua');   // .lua name, bytecode content
          fs.writeFileSync(luac, Buffer.from(compiled()));
        });

        it('refuses loadfile of a binary chunk', () => {
          expect(gated().execute_script(
            `local f, e = loadfile(${JSON.stringify(luac)}); return f == nil and e or "LOADED"`
          )).toMatch(REFUSED);
        });

        it('refuses dofile of a binary chunk', () => {
          expect(() => gated().execute_script(`dofile(${JSON.stringify(luac)})`))
            .toThrow(REFUSED);
        });

        it('refuses require of a binary chunk found on package.path', () => {
          expect(() => gated().execute_script(
            `package.path = ${JSON.stringify(path.join(dir, '?.lua'))}; require("chunk")`
          )).toThrow(REFUSED);
        });

        it('refuses require of a binary chunk found via add_search_path', () => {
          const lua = gated();
          lua.add_search_path(path.join(dir, '?.lua'));
          expect(() => lua.execute_script('require("chunk")')).toThrow(REFUSED);
        });

        it('refuses execute_file on a binary chunk', () => {
          expect(() => gated().execute_file(luac)).toThrow(REFUSED);
        });

        it('refuses compile_file on a binary chunk', () => {
          expect(() => gated().compile_file(luac)).toThrow(REFUSED);
        });

        // The sequence types.d.ts names as the reason the option exists,
        // reaching the loader by a door the option did not cover.
        it('refuses the in-VM string.dump -> io.write -> dofile route', () => {
          const written = path.join(dir, 'self.lua');
          expect(() => gated().execute_script(`
            local h = io.open(${JSON.stringify(written)}, "wb")
            h:write(string.dump(function() return "OWNED" end))
            h:close()
            dofile(${JSON.stringify(written)})
          `)).toThrow(REFUSED);
        });

        it('leaves the text paths working', () => {
          fs.writeFileSync(path.join(dir, 'textmod.lua'), 'return { hi = function() return "MOD" end }');
          fs.writeFileSync(path.join(dir, 'plain.lua'), 'return "PLAIN"');
          const lua = gated();
          expect(lua.execute_script(
            `package.path = ${JSON.stringify(path.join(dir, '?.lua'))}
             local m = require("textmod")
             return m.hi() .. "/" .. dofile(${JSON.stringify(path.join(dir, 'plain.lua'))})
                    .. "/" .. loadfile(${JSON.stringify(path.join(dir, 'plain.lua'))})()`
          )).toBe('MOD/PLAIN/PLAIN');
        });

        it('keeps dofile raising, and loadfile reporting nil + message', () => {
          const lua = gated();
          expect(lua.execute_script(
            'local f, e = loadfile("/nope/missing.lua"); return f == nil and type(e) == "string"'
          )).toBe(true);
          expect(() => lua.execute_script('dofile("/nope/missing.lua")')).toThrow(/missing\.lua/);
        });

        it('does not take back a dofile the script replaced', () => {
          expect(gated().execute_script(
            'dofile = function() return "MINE" end; return dofile()'
          )).toBe('MINE');
        });

        // The guard and the file reader both own `dofile`/`loadfile`. The reader
        // removes its overrides by identity, so wrapping them would leave a
        // reader that could never be uninstalled — CR-23 F3's failure one
        // feature over. Both orders are pinned because only one of them was
        // obviously safe.
        it('composes with a file reader installed after it', () => {
          const lua = gated();
          lua.set_file_reader((p: string) => (p === 'v.lua' ? 'return "VIRT"' : null));
          expect(lua.execute_script('return dofile("v.lua")')).toBe('VIRT');
          lua.set_file_reader(null);
          expect(lua.execute_script('return type(dofile)')).toBe('nil');
        });

        it('keeps the reader refusing bytecode when the two are composed', () => {
          const lua = gated();
          const bytes = Buffer.from(compiled()).toString('latin1');
          lua.set_file_reader(() => bytes);
          expect(() => lua.execute_script('dofile("x.lua")')).toThrow(REFUSED);
        });

        it('survives reset()', () => {
          const lua = gated();
          lua.reset();
          expect(() => lua.execute_script(`dofile(${JSON.stringify(luac)})`)).toThrow(REFUSED);
        });

        // The change is opt-in: a context that never asked for the guard keeps
        // every door it had.
        it('changes nothing when allowBytecode is left alone', () => {
          const lua = new lua_native.init({}, ALL_LIBS);
          expect(lua.execute_script(`return dofile(${JSON.stringify(luac)})`)).toBe(42);
          expect(lua.execute_file(luac)).toBe(42);
          expect(lua.compile_file(luac).length).toBeGreaterThan(0);
        });
      });
    });
  });

  // ============================================
  // CODE-REVIEW-2 REGRESSIONS
  // ============================================
  describe('code-review-2 regressions', () => {
    it('H1: cancel() from inside a host callback during execute_async settles cleanly', async () => {
      const lua: any = new lua_native.init(
        { trigger: () => { lua.cancel(); return 1; } },
        { libraries: 'safe' }
      );
      await expect(lua.execute_async('trigger(); return 42')).rejects.toThrow(/cancelled/);
      // The context must remain usable (no wedged busy state, no corruption).
      expect(lua.execute_script('return 5')).toBe(5);
      expect(lua.is_busy()).toBe(false);
    });

    it('H7: a resolved value that cannot convert rejects instead of wedging the context', async () => {
      const lua: any = new lua_native.init(
        { getBad: () => Promise.resolve(Symbol('nope')) },
        { libraries: 'safe' }
      );
      await expect(lua.execute_async('local v = getBad(); return v')).rejects.toThrow(/failed to convert awaited value/);
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 1')).toBe(1);
    });

    it('H8: a throwing print handler does not crash the process', () => {
      const lua = new lua_native.init({}, {
        libraries: 'safe',
        print: () => { throw new Error('boom'); },
      });
      // Must not abort; the throw is contained.
      expect(() => lua.execute_script('print("x")')).not.toThrow();
      expect(lua.execute_script('return 1')).toBe(1);
    });

    it('M2: resuming a finished async coroutine is impossible (state stays consistent)', async () => {
      const lua = new lua_native.init({}, { libraries: 'safe' });
      const r = await lua.execute_async('return 1 + 1');
      expect(r).toBe(2);
      expect(lua.is_busy()).toBe(false);
      // A fresh run works after completion.
      expect(await lua.execute_async('return 3')).toBe(3);
    });

    it('M4: a raising __index on the _G metatable surfaces as a JS error, not a crash', () => {
      const lua = new lua_native.init({}, { libraries: 'all' });
      lua.execute_script('setmetatable(_G, { __index = function() error("trap") end })');
      expect(() => lua.get_global('definitely_missing')).toThrow(/trap/);
      // A metatable on _G with __newindex likewise routes through protection.
      const lua2 = new lua_native.init({}, { libraries: 'all' });
      lua2.execute_script('setmetatable(_G, { __newindex = function() error("no writes") end })');
      expect(() => lua2.set_global('x', 1)).toThrow(/no writes/);
    });

    it('M4 remainder: register_function / get_global_ref / set_metatable route _G access through protection', () => {
      // set_global(name, fn) reaches RegisterFunction; a raising __newindex on
      // _G must surface as a caught error, not a process abort.
      const lua = new lua_native.init({}, { libraries: 'all' });
      lua.execute_script('setmetatable(_G, { __newindex = function() error("no writes") end })');
      expect(() => lua.set_global('fn', () => 1)).toThrow(/no writes/);

      // get_global_ref and set_metatable read _G through the protected path.
      const lua2 = new lua_native.init({}, { libraries: 'all' });
      lua2.execute_script('setmetatable(_G, { __index = function() error("trap") end })');
      expect(() => lua2.get_global_ref('definitely_missing')).toThrow(/trap/);
      expect(() => lua2.set_metatable('definitely_missing', { __index: () => 0 })).toThrow(/trap/);
    });

    it('M7: register_class rejects reserved metamethods but allows operator overloads', () => {
      const lua = new lua_native.init({}, { libraries: 'safe' });
      for (const reserved of ['__gc', '__index', '__newindex', '__name']) {
        expect(() =>
          lua.register_class('Bad', {
            construct: () => ({}),
            metamethods: { [reserved]: () => {} },
          })
        ).toThrow(/reserved/);
      }
      // A non-reserved metamethod is accepted and dispatches to JS.
      lua.register_class('Vec', {
        construct: (x: number) => ({ x }),
        readable: true,
        metamethods: { __tostring: (self: any) => `vec(${self.x})` },
      });
      expect(lua.execute_script('return tostring(Vec.new(3))')).toBe('vec(3)');
    });

    it('M9: 2^63 no longer wraps to a negative 64-bit integer', () => {
      const lua = new lua_native.init({}, { libraries: 'safe' });
      lua.set_global('x', Math.pow(2, 63)); // exactly 2^63
      expect(lua.execute_script('return x > 0')).toBe(true);
    });

    it('L1: re-enabling bytecode unwraps the text-only load() shim', () => {
      const lua = new lua_native.init({}, { libraries: 'all', allowBytecode: false });
      const bc = lua.compile('return 21');
      // Disabled: in-script load of a binary chunk fails.
      lua.set_global('bc', bc.toString('latin1'));
      expect(lua.execute_script('return load(bc) == nil')).toBe(true);
      // (Text load still works while disabled.)
      expect(lua.execute_script('return load("return 7")()')).toBe(7);
    });

    it('L2: numeric-looking keys with whitespace or sign stay distinct string keys', () => {
      const lua = new lua_native.init({}, { libraries: 'all' });
      const t = lua.create_table();
      t.set(12, 'integer-12');   // integer key 12
      t.set(' 12', 'string-12'); // must NOT alias integer key 12
      t.set('+12', 'plus-12');   // must NOT alias integer key 12 either
      expect(t.get(12)).toBe('integer-12');
      expect(t.get(' 12')).toBe('string-12');
      expect(t.get('+12')).toBe('plus-12');
      t.release();
    });
  });

  // ============================================
  // DEFERRED-REVIEW FINDINGS (docs/reviews/CODE-REVIEW-LEDGER.md)
  // ============================================
  describe('deferred-review regressions', () => {
    it('L6: the hidden __luaFnOwner on a returned Lua function cannot be deleted or reassigned', () => {
      const lua = new lua_native.init({}, { libraries: 'safe' });
      const fn: any = lua.execute_script('return function(a, b) return a + b end');
      // Non-configurable: delete throws in strict mode (this file is an ES module).
      expect(() => { delete fn.__luaFnOwner; }).toThrow(/Cannot delete property '__luaFnOwner'/);
      // Non-writable: reassigning throws too — neither vector can free the
      // backing data out from under the still-callable function.
      expect(() => { fn.__luaFnOwner = null; }).toThrow(/read only property '__luaFnOwner'/);
      // The function still works and the owner is intact.
      expect(fn(2, 3)).toBe(5);
    });

    it('L6: a constructor can return the same (pooled) object every time, and it is one instance', () => {
      const lua: any = new lua_native.init({}, { libraries: 'all' });
      const pooled = { x: 1 };
      lua.register_class('Pool', {
        construct: () => pooled, // returns the SAME object every time
        readable: true,
      });
      expect(lua.execute_script('return Pool.new()')).toBe(pooled);
      // It was given a second identity, and what Lua held of the first stopped
      // being the object. What marks it was on the object then, and is not now.
      expect(lua.execute_script('local a, b = Pool.new(), Pool.new() return rawequal(a, b), a.x, b.x'))
        .toEqual([true, 1, 1]);
      expect(Reflect.ownKeys(pooled)).toEqual(['x']);
    });

    it('M1: awaiting a JS promise inside a user coroutine is rejected, not silently mis-resumed', async () => {
      const lua: any = new lua_native.init(
        { fetchThing: async () => 42 },
        { libraries: 'all' }
      );
      // The await happens inside a coroutine.create'd thread — not the driver.
      await expect(lua.execute_async(`
        local co = coroutine.create(function() return fetchThing() end)
        local ok, err = coroutine.resume(co)
        if not ok then error(err) end
        return err
      `)).rejects.toThrow(/coroutine this run is not driving/);
      // Context is not wedged.
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 1')).toBe(1);
    });

    it('M1: a top-level await still works (guard does not break the normal path)', async () => {
      const lua = new lua_native.init(
        { fetchThing: async () => 42 },
        { libraries: 'all' }
      );
      expect(await lua.execute_async('return fetchThing() + 1')).toBe(43);
    });

    it('M12: a thrown JS searcher does not leave a stale error to be mis-raised by a later host call', () => {
      const lua: any = new lua_native.init(
        { boom: () => { throw new Error('later unrelated failure'); } },
        { libraries: 'all' }
      );
      lua.add_searcher(() => { throw new Error('searcher exploded'); });
      // First: a require whose searcher throws.
      expect(() => lua.execute_script("require('anything')")).toThrow(/searcher/);
      // Then: an unrelated host call throws WITHOUT staging a structured error.
      // It must surface ITS OWN message, not the stale searcher error.
      let caught: any;
      try { lua.execute_script('boom()'); } catch (e) { caught = e; }
      expect(caught?.message).toContain('later unrelated failure');
      expect(caught?.message).not.toContain('searcher exploded');
    });

    it('L5: a promise whose then() fires both callbacks settles once and does not corrupt the run', async () => {
      // A spec-violating Promise subclass whose then() invokes the settlement
      // callbacks multiple times (and both of them). napi_is_promise recognizes
      // it, so the await machinery attaches its callbacks — and must honor only
      // the first settlement, ignoring the rest without a use-after-free of the
      // cookie freed on first settlement in the old code.
      class EvilPromise<T> extends Promise<T> {
        then(onF?: any, onR?: any): any {
          onF?.(7);                       // first settlement wins
          onF?.(8);                       // duplicate — must be ignored
          onR?.(new Error('late reject')); // sibling — must be ignored
          return this;
        }
      }
      const lua: any = new lua_native.init(
        { weird: () => new EvilPromise<number>((resolve) => resolve(0)) },
        { libraries: 'all' }
      );
      expect(await lua.execute_async('return weird() + 1')).toBe(8);
      expect(lua.is_busy()).toBe(false);
      // Still usable afterwards (no corruption / no wedged busy state).
      expect(await lua.execute_async('return 100')).toBe(100);
    });

    it('M11: constructing many class instances in a loop stays correct (HandleScope smoke test)', () => {
      const lua: any = new lua_native.init({}, { libraries: 'all' });
      let count = 0;
      lua.register_class('Widget', {
        construct: () => { count++; return { id: count }; },
        readable: true,
      });
      const total = lua.execute_script(`
        local sum = 0
        for i = 1, 5000 do sum = sum + Widget.new().id end
        return sum
      `);
      expect(count).toBe(5000);
      expect(total).toBe((5000 * 5001) / 2);
    });

    it('L8: cancel() aborts a compute-bound worker run when maxInstructions is set', async () => {
      const lua: any = new lua_native.init({}, {
        libraries: 'safe',
        maxInstructions: 5_000_000_000, // high enough not to trip on its own quickly
      });
      const p = lua.execute_script_async('while true do end');
      // Signal cancellation; the count-hook polls it and aborts the VM loop.
      setTimeout(() => lua.cancel(), 20);
      await expect(p).rejects.toThrow(/cancelled|instruction limit/);
      // The cancel flag was cleared, so a fresh run is not pre-aborted.
      expect(await lua.execute_script_async('return 1 + 1')).toBe(2);
      expect(lua.is_busy()).toBe(false);
    });

    it('M5: create_table exceeding maxMemory throws instead of aborting the process', () => {
      const lua = new lua_native.init({}, { maxMemory: 512 * 1024 });
      // A direct API call (no surrounding script pcall) that allocates past the
      // limit. Before the fix this panicked → process abort; now it throws.
      const big = new Array(300000).fill(0).map((_, i) => i);
      expect(() => lua.create_table(big)).toThrow(/memory/i);
      // Context is not corrupted — small direct-API operations still work.
      const t = lua.create_table({ ok: true });
      expect(t.get('ok')).toBe(true);
      t.release();
    });

    it('M5: registering a JS function past the limit throws instead of aborting', () => {
      // Fill most of the budget, then register a function (RegisterFunction) via
      // the direct set_global API — the allocation is now protected.
      const lua: any = new lua_native.init({}, { libraries: 'all', maxMemory: 900 * 1024 });
      lua.execute_script("blob = string.rep('x', 400 * 1024)");
      let threw = false;
      try {
        // Register many functions to push allocation over the remaining budget.
        for (let i = 0; i < 100000; i++) lua.set_global('f' + i, () => i);
      } catch (e: any) {
        threw = true;
        expect(String(e.message)).toMatch(/memory/i);
      }
      expect(threw).toBe(true);
      // Still usable (no abort, no wedged state) once there is room again. How
      // much the failed registration left free is whatever the allocation that
      // failed happened to ask for, which can be nothing at all.
      lua.set_global('blob', null);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });
  });

  // ============================================
  // CODE-REVIEW-5 REGRESSIONS
  // ============================================
  describe('code-review-5 regressions', () => {
    // --- F1: reclaimable callbacks stranded by a discarded sibling conversion

    it('F1: a failed multi-argument call does not strand callback entries', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('function takesTwo(a, b) return 1 end');
      const fn = lua.get_global('takesTwo');
      // Second argument fails to convert AFTER the first (containing a nested
      // JS function) has already been registered as a reclaimable callback.
      for (let i = 0; i < 200; i++) {
        expect(() => fn({ cb: () => 1 }, Symbol('bad'))).toThrow(/Symbol/);
      }
      // The context stays healthy and callbacks still work afterwards.
      expect(fn(1, 2)).toBe(1);
      lua.set_global('later', { cb: () => 7 });
      expect(lua.execute_script('return later.cb()')).toBe(7);
    });

    it('F1: set_metatable on a missing global discards entries cleanly', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      // The entries convert successfully; the core call then rejects because the
      // target global does not exist, discarding every converted entry.
      for (let i = 0; i < 200; i++) {
        expect(() => lua.set_metatable('noSuchGlobal', { payload: { cb: () => 1 } }))
          .toThrow(/does not exist/);
      }
      lua.execute_script('t = {}');
      lua.set_metatable('t', { __index: () => 'hit' });
      expect(lua.execute_script('return t.anything')).toBe('hit');
    });

    it('F1: a failed create_table discards converted elements cleanly', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      for (let i = 0; i < 200; i++) {
        expect(() => lua.create_table({ good: { cb: () => 1 }, bad: Symbol('x') }))
          .toThrow(/Symbol/);
      }
      const t = lua.create_table({ ok: 1 });
      expect(t.get('ok')).toBe(1);
    });

    // --- F5: register_class hardening

    it('F5: a hostile getter cannot re-enter register_class for the same name', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      let reentered: string | null = null;
      const def: any = { construct: () => ({ v: 1 }), methods: { get() { return 1; } } };
      Object.defineProperty(def, 'readable', {
        enumerable: true,
        get() {
          // Reentrant registration of the SAME name must be rejected: the outer
          // call reserved it before reading any property.
          try {
            lua.register_class('Reentrant', { construct: () => ({ v: 2 }) });
            reentered = 'succeeded';
          } catch (e: any) {
            reentered = e.message;
          }
          return true;
        },
      });
      lua.register_class('Reentrant', def);
      expect(reentered).toMatch(/already registered/);
      // The outer definition is the one that took effect, un-merged.
      expect(lua.execute_script('local r = Reentrant.new(); return r:get()')).toBe(1);
    });

    it('F5: a rejected definition releases the class name for retry', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.register_class('Retry', {
        construct: () => ({}),
        metamethods: { __gc: () => {} },
      })).toThrow(/reserved/);
      // The failed attempt must not leave the name reserved.
      lua.register_class('Retry', { construct: () => ({ v: 5 }), methods: { get() { return 5; } } });
      expect(lua.execute_script('local r = Retry.new(); return r:get()')).toBe(5);
    });

    it('F5: construct is read once and a non-function is rejected', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      let reads = 0;
      const def: any = { methods: {} };
      Object.defineProperty(def, 'construct', {
        enumerable: true,
        get() { reads++; return reads === 1 ? 'not a function' : () => ({}); },
      });
      expect(() => lua.register_class('Hostile2', def)).toThrow(/construct/);
      expect(reads).toBe(1);
    });

    // --- F11: RegisterClass core failure must surface, not abort

    it('F11: a class registration that exhausts memory throws instead of aborting', () => {
      const lua: any = new lua_native.init({}, { libraries: 'all', maxMemory: 900 * 1024 });
      lua.execute_script("blob = string.rep('x', 400 * 1024)");
      let threw = false;
      try {
        for (let i = 0; i < 20000; i++) {
          lua.register_class('C' + i, { construct: () => ({}), methods: { m() { return 1; } } });
        }
      } catch (e: any) {
        threw = true;
        expect(String(e.message)).toMatch(/memory/i);
      }
      // Reaching here at all is the point: before the fix, RegisterClass's
      // std::runtime_error unwound through the N-API boundary and terminated
      // the process instead of surfacing as a catchable JS error.
      expect(threw).toBe(true);
      // The context object is still responsive. (The budget stays exhausted
      // afterwards — a hard maxMemory ceiling legitimately leaves no headroom
      // to even compile a recovery chunk — so query it without allocating.)
      expect(typeof lua.get_memory_usage()).toBe('number');
      // A fresh context is unaffected: no global/process state was corrupted.
      const other: any = new lua_native.init({}, ALL_LIBS);
      other.register_class('AfterOom', { construct: () => ({ v: 3 }), methods: { get() { return 3; } } });
      expect(other.execute_script('local a = AfterOom.new(); return a:get()')).toBe(3);
    });

    // --- Coverage gap: the busy guard on synchronous entry points

    it('rejects synchronous calls and table-handle use while a worker runs', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('shared = {v = 1}');
      const handle = lua.get_global_ref('shared');
      const pending = lua.execute_script_async('local s = 0 for i = 1, 4000000 do s = s + i end return s');
      expect(lua.is_busy()).toBe(true);
      // Every synchronous entry point must refuse while the worker owns the state.
      expect(() => lua.execute_script('return 1')).toThrow(/busy/i);
      expect(() => lua.set_global('x', 1)).toThrow(/busy/i);
      expect(() => lua.get_global('shared')).toThrow(/busy/i);
      expect(() => lua.create_table({})).toThrow(/busy/i);
      expect(() => lua.register_class('Nope', { construct: () => ({}) })).toThrow(/busy/i);
      // Table handles obtained before the run must refuse too.
      expect(() => handle.get('v')).toThrow(/busy/i);
      expect(() => handle.set('v', 2)).toThrow(/busy/i);
      await pending;
      // Everything works again once the worker finishes.
      expect(lua.is_busy()).toBe(false);
      expect(handle.get('v')).toBe(1);
      expect(lua.execute_script('return 1')).toBe(1);
    });

    // --- Coverage gap: coroutine argument validation

    it('validates create_coroutine and resume arguments', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.create_coroutine()).toThrow(/Expected a script string that returns a function, or a Lua function/);
      expect(() => lua.create_coroutine(42)).toThrow(/Expected a script string that returns a function, or a Lua function/);
      expect(() => lua.resume()).toThrow(/Expected a coroutine object as first argument/);
      expect(() => lua.resume(42)).toThrow(/Expected a coroutine object as first argument/);
      expect(() => lua.resume({})).toThrow(/coroutine/i);
      expect(() => lua.resume({ _coroutine: 'not-an-external' })).toThrow(/coroutine/i);
    });

    // --- Coverage gap: non-primitive arguments to a returned Lua function

    it('passes tables, arrays, and callbacks to a Lua function from JS', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(`
        function inspect(tbl, arr, cb)
          return tbl.name .. ':' .. #arr .. ':' .. cb(arr[1])
        end
      `);
      const inspect = lua.get_global('inspect');
      const result = inspect({ name: 'x' }, [10, 20, 30], (n: number) => n * 2);
      expect(result).toBe('x:3:20');
      // Nested structures round-trip too.
      lua.execute_script('function depth(t) return t.a.b.c end');
      expect(lua.get_global('depth')({ a: { b: { c: 'deep' } } })).toBe('deep');
    });
  });

  // ============================================
  // CODE-REVIEW-6 REGRESSIONS
  // ============================================
  describe('code-review-6 regressions', () => {
    // --- F1: a std::runtime_error from a RunProtected-backed core call must not
    // unwind across the N-API boundary and terminate the process. Every binding
    // method that reaches such a core call is exercised here with a raising
    // __newindex on a _G metatable; each must throw a catchable JS error and the
    // process must survive to run the next assertion. (Before the fix,
    // set_userdata and set_print_handler aborted with SIGABRT.)

    // Arms a _G.__newindex that raises on any global write, then returns the ctx.
    const withHostileG = () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      // Clear print first so the print-redirection reassignment hits __newindex
      // (assigning an existing key goes through rawset-like paths otherwise).
      lua.execute_script(
        "print = nil; setmetatable(_G, { __newindex = function() error('boom') end })");
      return lua;
    };

    it('F1: set_userdata (opaque) throws instead of aborting', () => {
      const lua = withHostileG();
      expect(() => lua.set_userdata('h', { x: 1 })).toThrow(/boom/);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('F1: set_userdata (proxy) throws instead of aborting', () => {
      const lua = withHostileG();
      expect(() => lua.set_userdata('h', { x: 1 }, { readable: true, writable: true }))
        .toThrow(/boom/);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('F1: set_userdata (methods) throws instead of aborting', () => {
      const lua = withHostileG();
      expect(() => lua.set_userdata('h', { x: 1 }, { methods: { m() { return 1; } } }))
        .toThrow(/boom/);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('F1: set_print_handler throws instead of aborting', () => {
      const lua = withHostileG();
      expect(() => lua.set_print_handler(() => {})).toThrow(/boom/);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('F1: the already-guarded _G-writing siblings still throw cleanly', () => {
      // These pass pre-fix too; included so the matrix covers the sibling entry
      // points whose RunProtected-backed core call writes _G (so the hostile
      // __newindex fires): the raising metamethod must surface as a catchable
      // JS error, never an abort.
      let lua = withHostileG();
      expect(() => lua.set_global('x', 1)).toThrow(/boom/);
      lua = withHostileG();
      expect(() => lua.register_class('C', { construct: () => ({}) })).toThrow(/boom/);
      // set_metatable validates the target global before writing, so a raising
      // __newindex isn't reached here — but it must still surface as a throw,
      // not an abort.
      lua = withHostileG();
      expect(() => lua.set_metatable('missing', { __index: () => 1 })).toThrow(/Global 'missing' does not exist/);
    });

    it('F1: a rejected set_userdata strands no state (name is reusable)', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(
        "setmetatable(_G, { __newindex = function() error('boom') end })");
      expect(() => lua.set_userdata('h', { x: 1 }, { methods: { m() { return 1; } } }))
        .toThrow(/boom/);
      // Remove the hostile metatable and retry: the ref_id / callback entries
      // from the failed attempt must not interfere with a clean registration.
      lua.execute_script('setmetatable(_G, nil)');
      lua.set_userdata('h', { x: 42 }, { readable: true });
      expect(lua.execute_script('return h.x')).toBe(42);
    });
  });

  // ============================================
  // CODE-REVIEW-7 REGRESSIONS
  // ============================================
  describe('code-review-7 regressions', () => {
    // --- F1: the await-settlement callbacks carry a raw LuaContext*; a promise
    // settling after cancel() tore the run down and GC collected the context
    // dereferenced freed memory (use-after-free -> process abort). The cookie
    // now carries the context's shared liveness flag and discards the late
    // settlement. Requires --expose-gc, which the harness must provide
    // (vitest.config.ts execArgv for npm test; run-sanitized-ts.js passes it
    // process-wide for the threads pool). If it is missing, the harness
    // plumbing has rotted — fail loudly instead of silently skipping the pin
    // on the use-after-free class (CR-8 F2).
    it('F1: a promise settling after cancel() and context GC is discarded, not a use-after-free', async () => {
      if (typeof global.gc !== 'function') {
        throw new Error(
          'global.gc unavailable: the harness must provide --expose-gc ' +
          '(vitest.config.ts / run-sanitized-ts.js) — refusing to silently skip');
      }
      let settle: ((v: unknown) => void) | undefined;
      const start = () => {
        const lua: any = new lua_native.init(
          { slow: () => new Promise((res) => { settle = res; }) }, ALL_LIBS);
        lua.execute_async('return slow()').catch(() => {});
        lua.cancel(); // tears the run down; the settlement callbacks stay on the promise
      };
      start(); // the context is unreferenced past this point
      await new Promise((r) => setTimeout(r, 10));
      global.gc();
      await new Promise((r) => setTimeout(r, 10));
      global.gc();
      settle!(42); // late settlement onto the collected context
      await new Promise((r) => setTimeout(r, 20));
      expect(1 + 1).toBe(2); // process survived: the stale settlement was discarded
    });

    // --- F2: a user-influenced `then` (own property or patched prototype) that
    // throws — or isn't callable — must reject the run's promise instead of
    // unwinding mid-drive and wedging the context busy forever.
    it('F2: a promise with a throwing own `then` rejects the run instead of wedging the context', async () => {
      const lua: any = new lua_native.init({
        bad: () => {
          const p = new Promise(() => {});
          Object.defineProperty(p, 'then', {
            value: () => { throw new Error('hostile then'); },
          });
          return p;
        },
      }, ALL_LIBS);
      await expect(lua.execute_async('return bad()')).rejects.toThrow(/hostile then/);
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('F2: a promise whose own `then` is not callable rejects cleanly', async () => {
      const lua: any = new lua_native.init({
        bad: () => {
          const p = new Promise(() => {});
          Object.defineProperty(p, 'then', { value: 42 });
          return p;
        },
      }, ALL_LIBS);
      await expect(lua.execute_async('return bad()')).rejects.toThrow(/no callable 'then'/);
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    // --- F3: when set_userdata's global write succeeds but a later build step
    // OOMs, the rollback must remove the installed global too — pre-fix it
    // stayed behind as an inert proxy (reads nil, writes dropped). Walk the
    // OOM boundary byte-by-byte and assert no failing registration ever leaves
    // the global bound.
    it('F3: a set_userdata that fails mid-build removes the partially-installed global', () => {
      const LIMIT = 200000;
      const attempt = (pad: number): string => {
        const lua: any = new lua_native.init(
          {}, { libraries: ['base', 'string'], maxMemory: LIMIT });
        try {
          lua.execute_script(`pad = string.rep('x', ${pad})`);
        } catch { return 'pad-failed'; }
        try {
          lua.set_userdata('h', { x: 1 }, {
            readable: true,
            methods: { a() {}, b() {}, c() {}, d() {}, e() {}, f() {}, g() {} },
          });
          return 'ok';
        } catch {
          let t: unknown;
          try { t = lua.execute_script('return type(h)'); } catch { return 'unqueryable'; }
          return t === 'nil' ? 'clean' : `split:${t}`;
        }
      };
      // Coarse: find the last limit where registration succeeds outright.
      let lastOk = -1;
      let firstFail = -1;
      for (let pad = 0; pad < LIMIT; pad += 1024) {
        const r = attempt(pad);
        if (r === 'ok') lastOk = pad;
        else if (lastOk >= 0) { firstFail = pad; break; }
      }
      if (firstFail < 0) return; // could not provoke the OOM window on this platform
      // Fine: every failing registration across the boundary must leave the
      // global unbound ('clean'), never the pre-fix inert proxy ('split:...').
      for (let pad = lastOk; pad <= firstFail; pad += 1) {
        const r = attempt(pad);
        expect(['ok', 'clean', 'pad-failed', 'unqueryable']).toContain(r);
      }
    });

    // --- F4: add_searcher registered its callback pair before the core call,
    // so a failure (no package library) stranded a pinned FunctionReference and
    // a host_functions_ entry per attempt. Now the core call runs first.
    it('F4: a failed add_searcher throws, strands nothing, and later registration still works', () => {
      const lua: any = new lua_native.init({}, { libraries: ['base'] }); // no package
      for (let i = 0; i < 3; i++) {
        expect(() => lua.add_searcher(() => null)).toThrow(/package/);
      }
      expect(lua.execute_script('return 1 + 1')).toBe(2);
      // A context WITH package registers and resolves through a searcher.
      const lua2: any = new lua_native.init({}, ALL_LIBS);
      lua2.add_searcher((name: string) => (name === 'virt' ? 'return 7' : null));
      // require returns (module, loaderdata); take just the module.
      expect(lua2.execute_script("local m = require('virt'); return m")).toBe(7);
    });
  });

  // ============================================
  // CODE-REVIEW-8 REGRESSIONS
  // ============================================
  describe('code-review-8 regressions', () => {
    /** Two GC passes with settle gaps. Asserts the harness provides gc first:
     *  a GC-lifetime pin must fail loudly, never silently skip (CR-8 F2). */
    const gcSettle = async () => {
      expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');
      await new Promise((r) => setTimeout(r, 10));
      global.gc!();
      await new Promise((r) => setTimeout(r, 10));
      global.gc!();
    };

    // --- F2: Vitest 4 removed test.poolOptions, silently disarming the
    // --expose-gc plumbing (and with it the CR-7 F1 use-after-free pin). The
    // config now uses top-level execArgv; this test rots loudly if the
    // plumbing ever breaks again.
    it('F2: the harness exposes global.gc (GC-lifetime pins must never silently skip)', () => {
      expect(typeof global.gc).toBe('function');
    });

    // --- F1: the rejection path of the await-settlement handler read
    // message/toString/name/stack off the rejection value unguarded; a value
    // whose coercion throws (a Symbol, a null-prototype object) unwound into
    // the reaction job — an unhandled rejection (process exit by default) with
    // the run wedged busy and its promise never settled. Now the extraction is
    // guarded and falls back to a generic message.
    it('F1: a promise rejecting with a Symbol rejects the run instead of crashing or wedging', async () => {
      const lua: any = new lua_native.init(
        { slow: () => Promise.reject(Symbol('boom')) }, ALL_LIBS);
      await expect(lua.execute_async('return slow()'))
        .rejects.toThrow(/rejection value could not be converted/);
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('F1: a promise rejecting with a null-prototype object rejects the run instead of crashing or wedging', async () => {
      const reason = Object.create(null);
      const lua: any = new lua_native.init({ slow: () => Promise.reject(reason) }, ALL_LIBS);
      // Lua sees the generic message, and the caller the object, as for one thrown.
      expect(await lua.execute_async('local ok, e = pcall(slow); return e.message'))
        .toMatch(/rejection value could not be converted/);
      expect(Object.is(await lua.execute_async('return slow()').catch((e: unknown) => e), reason)).toBe(true);
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    // --- F3: set_metatable / register_module / register_class registered their
    // function-valued js_callbacks_/host_functions_ pairs before the core call,
    // so a failing call (a typo'd global, a missing package library, a raising
    // _G metamethod) stranded them forever — each failed attempt pinned the JS
    // closures. The pairs are now registered only after the core call succeeds;
    // a failed call must leave the closures collectable.
    it('F3: a failed set_metatable strands no callback, and the same call then succeeds', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      const wr = (() => {
        const fn = () => 42;
        const ref = new WeakRef(fn);
        expect(() => lua.set_metatable('no_such_global', { __index: fn }))
          .toThrow(/does not exist/);
        return ref;
      })();
      await gcSettle();
      expect(wr.deref()).toBeUndefined();
      // The identical registration against an existing global still works.
      lua.execute_script('target = {}');
      lua.set_metatable('target', { __index: () => 'via_mt' });
      expect(lua.execute_script('return target.anything')).toBe('via_mt');
    });

    it('F3: a failed register_module strands no callback, and a package-enabled context registers', async () => {
      const lua: any = new lua_native.init({}, { libraries: ['base'] }); // no package
      const wr = (() => {
        const fn = () => 'mod';
        const ref = new WeakRef(fn);
        expect(() => lua.register_module('m', { f: fn })).toThrow(/package/);
        return ref;
      })();
      await gcSettle();
      expect(wr.deref()).toBeUndefined();
      const lua2: any = new lua_native.init({}, ALL_LIBS);
      lua2.register_module('m', { f: () => 9 });
      expect(lua2.execute_script("return require('m').f()")).toBe(9);
    });

    it('F3: a failed register_class strands neither constructor nor methods, and a retry works', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(
        'setmetatable(_G, { __newindex = function() error("no writes") end })');
      const [wrCtor, wrMethod] = (() => {
        const ctor = () => ({});
        const method = () => 1;
        const refs = [new WeakRef<object>(ctor), new WeakRef<object>(method)] as const;
        expect(() => lua.register_class('Foo', { construct: ctor, methods: { m: method } }))
          .toThrow(/no writes/);
        return refs;
      })();
      await gcSettle();
      expect(wrCtor.deref()).toBeUndefined();
      expect(wrMethod.deref()).toBeUndefined();
      // Disarm the hostile metatable: the reservation was rolled back, so the
      // same class name registers cleanly and instances work.
      lua.execute_script('setmetatable(_G, nil)');
      lua.register_class('Foo', {
        construct: () => ({ v: 5 }),
        methods: { get: (self: any) => self.v },
      });
      expect(lua.execute_script('local o = Foo.new(); return o:get()')).toBe(5);
    });

    // --- F4: the worker-async OnOK marshalled results unguarded; a result that
    // cannot cross to JS (here: a Lua string exceeding V8's maximum string
    // length) unwound as an uncaughtException with the promise never settled.
    // Now it rejects and the context stays usable. (Allocates ~1.2 GB
    // transiently — in line with the suite's other stress cases. The explicit
    // timeout is for the sanitizer harness, where the instrumented allocator
    // makes the 600 MB rep much slower than the 5 s default.)
    it('F4: a worker result too large for a JS string rejects instead of an uncaughtException', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      await expect(lua.execute_script_async('return string.rep("a", 600 * 1024 * 1024)'))
        .rejects.toThrow(/failed to convert async result/);
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 2 + 2')).toBe(4);
    }, 120_000);

    // --- F5: the table-handle methods lacked the CallScope the Proxy traps
    // got (L7/L3), so a js_error_registry_ entry staged by a raising __index
    // host callback stayed pinned until some unrelated entry point ran. Each
    // handle call now clears stale entries at its outermost CallScope.
    it('F5: table-handle methods clear stale staged JS errors (CallScope on the handle surface)', async () => {
      const refs: WeakRef<Error>[] = [];
      const lua: any = new lua_native.init({
        boom: () => {
          const e = new Error('boom ' + refs.length);
          refs.push(new WeakRef(e));
          throw e;
        },
      }, ALL_LIBS);
      lua.execute_script(
        't = setmetatable({}, { __index = function() return boom() end })');
      const handle = lua.get_global_ref('t');
      expect(() => handle.get('x')).toThrow(/boom 0/); // stages refs[0]
      expect(() => handle.get('y')).toThrow(/boom 1/); // its CallScope clears refs[0], stages refs[1]
      await gcSettle();
      expect(refs[0].deref()).toBeUndefined();
    });
  });

  // ============================================
  // REFERENCE LIFECYCLE — lua.release()
  // ============================================
  describe('reference lifecycle - lua.release()', () => {
    describe('Lua functions', () => {
      it('calling a released function throws a clear error', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fn: any = lua.execute_script('return function(x) return x * 2 end');
        expect(fn(21)).toBe(42);
        lua.release(fn);
        expect(() => fn(21)).toThrow('Lua function has been released');
      });

      it('double release is a no-op', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fn: any = lua.execute_script('return function() return 1 end');
        lua.release(fn);
        expect(() => lua.release(fn)).not.toThrow();
      });

      it('pcall on a released function reports the release error', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fn: any = lua.execute_script('return function() return 1 end');
        lua.release(fn);
        const result = lua.pcall(fn);
        expect(result.ok).toBe(false);
        expect(String((result as { ok: false; error: unknown }).error))
          .toContain('Lua function has been released');
      });

      it('a released function passed back into Lua fails when called from Lua', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fn: any = lua.execute_script('return function() return 5 end');
        lua.release(fn);
        lua.set_global('released_fn', fn);
        expect(() => lua.execute_script('return released_fn()')).toThrow(/released/);
      });

      it('other references to the same Lua function are unaffected', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('shared = function() return 7 end');
        const a: any = lua.execute_script('return shared');
        const b: any = lua.execute_script('return shared');
        lua.release(a);
        expect(() => a()).toThrow('released');
        expect(b()).toBe(7); // independent registry slot
      });

      it('releasing a plain JS function throws a TypeError', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.release((() => 1) as any)).toThrow('not a Lua function');
      });

      it('rejects a function belonging to a different context', () => {
        const luaA = new lua_native.init({}, ALL_LIBS);
        const luaB = new lua_native.init({}, ALL_LIBS);
        const fn: any = luaA.execute_script('return function() return 1 end');
        expect(() => luaB.release(fn)).toThrow('different Lua context');
        expect(fn()).toBe(1); // untouched
      });
    });

    describe('coroutines', () => {
      it('resuming a released coroutine throws a clear error', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const coro = lua.create_coroutine(`
          return function()
            coroutine.yield(1)
            return 2
          end
        `);
        lua.release(coro);
        expect(() => lua.resume(coro)).toThrow('coroutine has been released');
      });

      it('release after partial consumption, and double release is a no-op', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const coro = lua.create_coroutine('return function() coroutine.yield(1) return 2 end');
        expect(lua.resume(coro).values).toEqual([1]);
        lua.release(coro);
        expect(() => lua.release(coro)).not.toThrow();
        expect(() => lua.resume(coro)).toThrow('released');
      });
    });

    describe('table references', () => {
      it('releases a table handle (equivalent to handle.release())', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table({ x: 1 });
        lua.release(t);
        expect(() => t.get('x')).toThrow('released');
        expect(() => lua.release(t)).not.toThrow(); // double release no-op
      });

      it('releases a metatabled-table Proxy; later use throws', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const proxy: any = lua.execute_script(`
          return setmetatable({ n = 1 }, { __index = function() return 7 end })
        `);
        expect(proxy.n).toBe(1);
        lua.release(proxy);
        expect(() => proxy.n).toThrow('table handle has been released');
        expect(() => { proxy.n = 2; }).toThrow('table handle has been released');
        expect(() => Object.keys(proxy)).toThrow('table handle has been released');
        expect(() => lua.set_global('back', proxy)).toThrow('table handle has been released');
      });
    });

    describe('validation', () => {
      it('throws for values that hold no Lua reference', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.release({} as any)).toThrow('requires a Lua function');
        expect(() => lua.release(42 as any)).toThrow('requires a Lua function');
        expect(() => (lua as any).release()).toThrow('requires a Lua function');
      });
    });

    describe('memory reclamation', () => {
      it('released function refs let Lua GC reclaim their closures', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fns: any[] = [];
        for (let i = 0; i < 500; i++) {
          // Each closure pins a distinct 4KB string (long strings are not
          // interned) so the drop after release is unambiguous.
          fns.push(lua.execute_script(`
            local payload = string.rep('${i % 10}', 4096)
            return function() return payload end
          `));
        }
        lua.execute_script('collectgarbage("collect")');
        const before = lua.get_memory_usage();
        for (const fn of fns) lua.release(fn);
        lua.execute_script('collectgarbage("collect")');
        const after = lua.get_memory_usage();
        expect(after).toBeLessThan(before - 500 * 2048); // at least half the payload bytes freed
      });
    });
  });

  // ============================================
  // GC CONTROL
  // ============================================
  describe('GC control - lua.gc()', () => {
    describe('count', () => {
      it('reports memory in use as a positive number of KB', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const kb = lua.gc('count');
        expect(typeof kb).toBe('number');
        expect(kb).toBeGreaterThan(0);
      });

      it('preserves the fractional part', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        // count * 1024 is the exact byte count, so the value is essentially
        // never a whole number of KB.
        const samples = [lua.gc('count'), lua.gc('count')];
        expect(samples.some((kb) => !Number.isInteger(kb))).toBe(true);
      });

      it('tracks allocation of collectable objects', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const before = lua.gc('count');
        lua.execute_script('kept = {} for i = 1, 20000 do kept[i] = { n = i } end');
        expect(lua.gc('count')).toBeGreaterThan(before + 512);
      });

      it('reports the same accounting as Lua\'s own collectgarbage("count")', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        // Not bit-identical: evaluating collectgarbage("count") means compiling
        // and running a chunk, which allocates. Agreement to within a couple of
        // KB is the point — the allocator's view diverges by orders of
        // magnitude more (see the luaL_Buffer test below).
        const agrees = () => {
          const fromLua = lua.execute_script<number>('return collectgarbage("count")');
          expect(Math.abs(lua.gc('count') - fromLua)).toBeLessThan(2);
        };
        agrees();
        lua.execute_script('kept = {} for i = 1, 5000 do kept[i] = { n = i } end');
        agrees();
      });

      it('agrees with get_memory_usage once nothing is pending collection', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.gc('collect');
        expect(lua.gc('count') * 1024).toBe(lua.get_memory_usage());
      });

      it('never exceeds get_memory_usage, which counts allocator scratch too', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        // string.rep builds its result in a luaL_Buffer, whose scratch memory
        // goes straight to the allocator and is invisible to Lua's own GC
        // accounting until the buffer's box userdata is collected. So the two
        // figures legitimately diverge, always in this direction.
        lua.execute_script(`big = string.rep('x', 512 * 1024)`);
        expect(lua.gc('count') * 1024).toBeLessThan(lua.get_memory_usage());

        // ...and converge again once the scratch is reclaimed.
        lua.execute_script('big = nil');
        lua.gc('collect');
        expect(lua.gc('count') * 1024).toBe(lua.get_memory_usage());
      });
    });

    describe('collect', () => {
      it('returns undefined and does not throw', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.gc('collect')).toBeUndefined();
      });

      it('reclaims unreachable memory', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('store = {} for i = 1, 20000 do store[i] = { n = i } end');
        const held = lua.gc('count');
        lua.execute_script('store = nil');
        lua.gc('collect');
        expect(lua.gc('count')).toBeLessThan(held - 512); // at least 512KB back
      });

      it('runs pending __gc finalizers', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script(`
          finalized = 0
          do
            local t = setmetatable({}, { __gc = function() finalized = finalized + 1 end })
          end
        `);
        lua.gc('collect');
        expect(lua.execute_script('return finalized')).toBe(1);
      });

      it('is safe from inside a host callback', () => {
        const lua = new lua_native.init(
          { sweep: () => { lua.gc('collect'); return 'swept'; } },
          ALL_LIBS
        );
        // Unlike reset(), collecting with Lua frames live is a normal operation.
        expect(lua.execute_script(`
          local junk = {}
          for i = 1, 100 do junk[i] = string.rep('y', 1024) end
          junk = nil
          return sweep()
        `)).toBe('swept');
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    describe('stop / restart / isrunning', () => {
      it('reports the collector as running by default', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.gc('isrunning')).toBe(true);
      });

      it('stops and restarts automatic collection', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(lua.gc('stop')).toBeUndefined();
        expect(lua.gc('isrunning')).toBe(false);
        expect(lua.gc('restart')).toBeUndefined();
        expect(lua.gc('isrunning')).toBe(true);
      });

      it('holds garbage until an explicit collect while stopped', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.gc('collect');
        lua.gc('stop');

        // Churn through garbage that a running collector would reclaim.
        lua.execute_script(`
          for i = 1, 400 do local s = string.rep('x', 8192) end
        `);
        const stopped = lua.gc('count');

        // An explicit collect still works while stopped.
        lua.gc('collect');
        const collected = lua.gc('count');
        expect(collected).toBeLessThan(stopped);

        lua.gc('restart');
        expect(lua.gc('isrunning')).toBe(true);
      });

      it('keeps maxMemory enforced while the collector is stopped', () => {
        const lua = new lua_native.init({}, { libraries: 'all', maxMemory: 4 * 1024 * 1024 });
        lua.gc('stop');
        // Lua still runs an emergency collection when an allocation would
        // exceed the cap, so a stopped collector cannot turn the limit into a
        // spurious failure — this loop stays well under 4MB of live data.
        expect(lua.execute_script(`
          for i = 1, 2000 do local s = string.rep('x', 1024) end
          return 'survived'
        `)).toBe('survived');
        // ...and the cap is still a cap.
        expect(() => lua.execute_script(`
          keep = {}
          for i = 1, 1e6 do keep[i] = string.rep('x', 1024) end
        `)).toThrow(/memory/i);
      });
    });

    describe('step', () => {
      it('returns a boolean for a basic step', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(typeof lua.gc('step')).toBe('boolean');
      });

      it('accepts an explicit step size', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(typeof lua.gc('step', 1024)).toBe('boolean');
      });

      it('eventually finishes a cycle when driven repeatedly', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.gc('stop');
        lua.execute_script(`
          for i = 1, 200 do local s = string.rep('x', 4096) end
        `);
        let finished = false;
        for (let i = 0; i < 10_000 && !finished; i++) finished = lua.gc('step', 4096);
        expect(finished).toBe(true);
        lua.gc('restart');
      });

      it('rejects a negative step size', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.gc('step', -1)).toThrow(/non-negative/);
      });
    });

    describe('mode switching', () => {
      it('switches to generational and back, reporting the previous mode', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const first = lua.gc('generational');
        expect(['incremental', 'generational']).toContain(first);
        expect(lua.gc('incremental')).toBe('generational');
        expect(lua.gc('generational')).toBe('incremental');
        lua.gc('incremental');
      });

      it('keeps the context usable in generational mode', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.gc('generational');
        expect(lua.execute_script(`
          local t = {}
          for i = 1, 5000 do t[i] = { n = i } end
          return #t
        `)).toBe(5000);
        lua.gc('collect');
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    describe('param', () => {
      it('reads a parameter without changing it', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const pause = lua.gc('param', 'pause');
        expect(typeof pause).toBe('number');
        expect(pause).toBeGreaterThan(0);
        expect(lua.gc('param', 'pause')).toBe(pause);
      });

      it('sets a parameter and returns the previous value', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const original = lua.gc('param', 'pause');
        expect(lua.gc('param', 'pause', 400)).toBe(original);
        expect(lua.gc('param', 'pause')).toBe(400);
        lua.gc('param', 'pause', original);
      });

      it('supports every documented parameter name', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        for (const name of ['minormul', 'majorminor', 'minormajor',
                            'pause', 'stepmul', 'stepsize'] as const) {
          expect(typeof lua.gc('param', name)).toBe('number');
        }
      });

      it('rejects an unknown parameter name', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.gc('param', 'nope' as any)).toThrow(/Unknown GC parameter/);
      });

      it('rejects an out-of-range value', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.gc('param', 'pause', 100001)).toThrow(/between 0 and 100000/);
        expect(() => lua.gc('param', 'pause', -5)).toThrow(/between 0 and 100000/);
      });

      it('requires a parameter name', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).gc('param')).toThrow(/parameter name/);
      });
    });

    describe('validation and guards', () => {
      it('rejects an unknown command', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).gc('explode')).toThrow(/Unknown GC command/);
      });

      it('requires a command string', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        expect(() => (lua as any).gc()).toThrow(/command string/);
        expect(() => (lua as any).gc(42)).toThrow(/command string/);
      });

      it('throws while a worker-thread async run is in flight', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const pending = lua.execute_script_async(`
          local s = 0
          for i = 1, 3e6 do s = s + i end
          return s
        `);
        expect(() => lua.gc('collect')).toThrow('busy');
        expect(() => lua.gc('count')).toThrow('busy');
        await pending;
        expect(() => lua.gc('collect')).not.toThrow();
      });

      it('rejects a call made from inside a __gc finalizer', () => {
        const lua = new lua_native.init(
          { fromFinalizer: () => { lua.gc('collect'); return null; } },
          ALL_LIBS
        );
        // Lua forbids lua_gc during a collection; the error must surface as a
        // clean throw rather than corrupting the collector. Errors inside a
        // finalizer become warnings, so record what happened in Lua instead.
        // A JS callback's throw arrives as a structured error table (D1), so
        // read its message field rather than stringifying the table.
        lua.execute_script(`
          gcError = nil
          do
            local t = setmetatable({}, { __gc = function()
              local ok, err = pcall(fromFinalizer)
              if ok then gcError = 'no error'
              elseif type(err) == 'table' then gcError = err.message
              else gcError = tostring(err) end
            end })
          end
        `);
        lua.gc('collect');
        expect(String(lua.execute_script('return gcError')))
          .toMatch(/collection is in progress/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    describe('bare state', () => {
      it('works without any standard libraries loaded', () => {
        const lua = new lua_native.init();
        expect(lua.gc('count')).toBeGreaterThan(0);
        expect(lua.gc('isrunning')).toBe(true);
        expect(lua.gc('collect')).toBeUndefined();
      });
    });
  });

  // ============================================
  // CONTEXT RESET
  // ============================================
  describe('context reset - lua.reset()', () => {
    describe('state clearing', () => {
      it('discards globals set from Lua', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('x = 42');
        expect(lua.execute_script('return x')).toBe(42);
        lua.reset();
        expect(lua.execute_script('return x')).toBeNull();
      });

      it('discards globals set from JS via set_global', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_global('cfg', { host: 'localhost' });
        expect(lua.get_global('cfg')).toEqual({ host: 'localhost' });
        lua.reset();
        expect(lua.get_global('cfg')).toBeNull();
      });

      it('discards functions, tables, and metatables defined in Lua', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script(`
          function helper() return 1 end
          shared = setmetatable({}, { __index = function() return 'meta' end })
        `);
        expect(lua.execute_script('return type(helper)')).toBe('function');
        lua.reset();
        expect(lua.execute_script('return type(helper)')).toBe('nil');
        expect(lua.execute_script('return type(shared)')).toBe('nil');
      });

      it('discards modules cached by require()', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_module('greeter', { hello: () => 'hi' });
        expect(lua.execute_script('return require("greeter").hello()')).toBe('hi');
        lua.reset();
        // register_module is bound to the old state and is not replayed.
        expect(() => lua.execute_script('return require("greeter")')).toThrow(/module 'greeter' not found/);
      });

      it('leaves the context usable across repeated resets', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        for (let i = 0; i < 5; i++) {
          expect(lua.execute_script('return counter')).toBeNull();
          lua.execute_script('counter = 1');
          lua.reset();
        }
        expect(lua.execute_script('return 6 * 7')).toBe(42);
      });
    });

    describe('replayed configuration', () => {
      it('keeps the constructor callbacks working', () => {
        const seen: string[] = [];
        const lua = new lua_native.init(
          { log: (msg: string) => { seen.push(msg); return null; } },
          ALL_LIBS
        );
        lua.execute_script('log("before")');
        lua.reset();
        lua.execute_script('log("after")');
        expect(seen).toEqual(['before', 'after']);
      });

      it('keeps non-function constructor values as globals', () => {
        const lua = new lua_native.init({ appName: 'demo' }, ALL_LIBS);
        expect(lua.execute_script('return appName')).toBe('demo');
        lua.reset();
        expect(lua.execute_script('return appName')).toBe('demo');
      });

      it('keeps the libraries preset', () => {
        const safe = new lua_native.init({}, { libraries: 'safe' });
        safe.reset();
        expect(safe.execute_script('return math.floor(3.7)')).toBe(3);
        expect(safe.execute_script('return type(os)')).toBe('nil');

        // A bare state has no base library either, so probe without calling.
        const bare = new lua_native.init();
        bare.reset();
        expect(bare.execute_script('return math')).toBeNull();
        expect(bare.execute_script('return 1 + 1')).toBe(2);
      });

      it('keeps the maxMemory limit', () => {
        const lua = new lua_native.init({}, { libraries: 'all', maxMemory: 2 * 1024 * 1024 });
        lua.reset();
        expect(() => lua.execute_script(`
          local t = {}
          for i = 1, 1e7 do t[i] = string.rep('x', 100) end
        `)).toThrow(/memory/i);
        // The context survives the OOM and is still usable.
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('keeps the maxInstructions limit', () => {
        const lua = new lua_native.init({}, { libraries: 'all', maxInstructions: 100_000 });
        lua.reset();
        expect(() => lua.execute_script('while true do end'))
          .toThrow('instruction limit exceeded');
      });

      it('keeps the allowBytecode guard', () => {
        const trusted = new lua_native.init({}, ALL_LIBS);
        const bytecode = trusted.compile('return 7');

        const lua = new lua_native.init({}, { libraries: 'all', allowBytecode: false });
        lua.reset();
        expect(() => lua.load_bytecode(bytecode)).toThrow(/bytecode/i);
      });

      it('keeps a print handler passed as a constructor option', () => {
        const lines: string[] = [];
        const lua = new lua_native.init({}, { libraries: 'all', print: (t) => lines.push(t) });
        lua.execute_script('print("before")');
        lua.reset();
        lua.execute_script('print("after")');
        expect(lines.map(l => l.trim())).toEqual(['before', 'after']);
      });

      it('keeps a print handler installed via set_print_handler', () => {
        const lines: string[] = [];
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_print_handler((t) => { lines.push(t); });
        lua.reset();
        lua.execute_script('print("after")');
        expect(lines.map(l => l.trim())).toEqual(['after']);
      });

      it('keeps search paths added with add_search_path', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fixtureDir = path.resolve(__dirname, '../fixtures/modules');
        lua.add_search_path(path.join(fixtureDir, '?.lua'));
        expect(lua.execute_script('return require("testmod").add(3, 4)')).toBe(7);
        lua.reset();
        // A fresh package.loaded, but the path still resolves the module.
        expect(lua.execute_script('return require("testmod").add(3, 4)')).toBe(7);
      });

      it('keeps registered type converters', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(
          (v: any) => v instanceof Date,
          (v: Date) => v.toISOString()
        );
        lua.reset();
        lua.set_global('when', new Date(Date.UTC(2026, 6, 23)));
        expect(lua.execute_script('return when')).toBe('2026-07-23T00:00:00.000Z');
      });
    });

    describe('handles minted before the reset', () => {
      it('invalidates Lua function references', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const fn = lua.execute_script<any>('return function(x) return x * 2 end');
        expect(fn(21)).toBe(42);
        lua.reset();
        expect(() => fn(21)).toThrow(/replaced by reset/);
      });

      it('invalidates table handles', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        t.set('a', 1);
        lua.reset();
        expect(() => t.get('a')).toThrow(/replaced by reset/);
      });

      it('invalidates metatabled-table proxies', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const proxy = lua.execute_script<any>(`
          return setmetatable({}, { __index = function() return 'x' end })
        `);
        expect(proxy.anything).toBe('x');
        lua.reset();
        expect(() => proxy.anything).toThrow(/replaced by reset/);
      });

      it('rejects coroutines created before the reset', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const co = lua.create_coroutine('return function() coroutine.yield(1) end');
        lua.reset();
        expect(() => lua.resume(co)).toThrow(/different Lua context/);
      });

      it('does not let a stale handle reach the new state', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const t = lua.create_table();
        t.set('marker', 'old');
        lua.reset();
        // The new state has its own registry; the stale handle must not read or
        // write through it.
        expect(() => t.set('marker', 'new')).toThrow(/replaced by reset/);
        expect(lua.execute_script('return marker')).toBeNull();
      });

      it('reclaims accumulated Lua memory', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script(`
          store = {}
          for i = 1, 200 do store[i] = string.rep('x', 8192) end
        `);
        const before = lua.get_memory_usage();
        expect(before).toBeGreaterThan(1024 * 1024);

        lua.reset();
        // get_memory_usage reports the live state's allocator, and the fresh
        // state starts empty.
        expect(lua.get_memory_usage()).toBeLessThan(before / 2);
      });

      it('handles a stale handle safely rather than crashing', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const held = lua.execute_script<any>('return function() return 1 end');
        lua.reset();
        // The retired state stays open behind `held`, so every operation that
        // touches it fails cleanly instead of reaching freed memory.
        expect(() => held()).toThrow(/replaced by reset/);
        expect(() => lua.release(held)).toThrow(/different Lua context/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    describe('guards', () => {
      it('throws while a worker-thread async run is in flight', async () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const pending = lua.execute_script_async(`
          local s = 0
          for i = 1, 3e6 do s = s + i end
          return s
        `);
        expect(() => lua.reset()).toThrow('busy');
        await pending;
        expect(() => lua.reset()).not.toThrow();
      });

      it('throws when called from inside a host callback', () => {
        let inner: unknown;
        const lua = new lua_native.init(
          { tryReset: () => { try { lua.reset(); } catch (e) { inner = e; } return 1; } },
          ALL_LIBS
        );
        // Resetting here would free the lua_State the running script is
        // executing on; the guard must reject it and leave the state intact.
        expect(lua.execute_script('return tryReset()')).toBe(1);
        expect(String(inner)).toMatch(/while Lua is executing/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
        // Once the call has returned, a reset is allowed.
        expect(() => lua.reset()).not.toThrow();
        expect(lua.execute_script('return tryReset()')).toBe(1);
      });

      it('throws when called from inside a metamethod', () => {
        let inner: unknown;
        const lua = new lua_native.init(
          { tryReset: () => { try { lua.reset(); } catch (e) { inner = e; } return 'ok'; } },
          ALL_LIBS
        );
        lua.execute_script('obj = {}');
        lua.set_metatable('obj', { __index: () => (lua.execute_script('return tryReset()')) });
        expect(lua.execute_script('return obj.missing')).toBe('ok');
        expect(String(inner)).toMatch(/while Lua is executing/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('throws while a coroutine-driven async run is suspended', async () => {
        const lua = new lua_native.init(
          { wait: () => new Promise((res) => setTimeout(() => res(1), 20)) },
          ALL_LIBS
        );
        const pending = lua.execute_async('local v = wait() return v');
        expect(() => lua.reset()).toThrow('busy');
        await pending;
        expect(() => lua.reset()).not.toThrow();
      });
    });

    describe('bindings that must be re-applied', () => {
      it('drops userdata registered before the reset', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('cfg', { debug: true }, { readable: true });
        expect(lua.execute_script('return cfg.debug')).toBe(true);
        lua.reset();
        expect(lua.execute_script('return type(cfg)')).toBe('nil');
        // Re-registering after the reset works, and uses the new state.
        lua.set_userdata('cfg', { debug: false }, { readable: true });
        expect(lua.execute_script('return cfg.debug')).toBe(false);
      });

      it('drops registered classes and allows re-registration', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        const definition = {
          construct: (x: any) => ({ x: x as number }),
          methods: { getX: (self: any) => self.x },
        };
        lua.register_class('Point', definition);
        expect(lua.execute_script('return Point.new(5):getX()')).toBe(5);
        lua.reset();
        expect(lua.execute_script('return type(Point)')).toBe('nil');
        // register_class rejects a duplicate name on the same state; a reset
        // clears that record along with the state.
        lua.register_class('Point', definition);
        expect(lua.execute_script('return Point.new(9):getX()')).toBe(9);
      });

      it('restores default (running) GC behavior', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.gc('stop');
        expect(lua.gc('isrunning')).toBe(false);
        lua.reset();
        // A paused collector is a transient tuning knob, not context config —
        // a fresh state must not inherit it.
        expect(lua.gc('isrunning')).toBe(true);
      });

      it('drops metatables set before the reset', () => {
        const lua = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('obj = {}');
        lua.set_metatable('obj', { __index: () => 'from-js' });
        expect(lua.execute_script('return obj.missing')).toBe('from-js');
        lua.reset();
        expect(lua.execute_script('return type(obj)')).toBe('nil');
      });
    });
  });

  // ============================================
  // SHARED STATE BETWEEN CONTEXTS
  // ============================================
  describe('shared state between contexts', () => {
    describe('createSharedTable()', () => {
      it('publishes the initial value to every subscribing context', () => {
        const shared = lua_native.createSharedTable({ mode: 'dev', retries: 3 });
        const lua1 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });
        const lua2 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        expect(lua1.execute_script('return settings.mode')).toBe('dev');
        expect(lua2.execute_script('return settings.retries')).toBe(3);
      });

      it('publishes nested objects', () => {
        const shared = lua_native.createSharedTable({ config: { debug: true, level: 2 } });
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        expect(lua.execute_script('return settings.config.debug')).toBe(true);
        expect(lua.execute_script('return settings.config.level')).toBe(2);
      });

      it('defaults to an empty table', () => {
        const shared = lua_native.createSharedTable();
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        expect(lua.execute_script('return type(settings)')).toBe('table');
        expect(lua.execute_script('return next(settings) == nil')).toBe(true);
      });

      it('accepts an array as the shared value', () => {
        const shared = lua_native.createSharedTable([10, 20, 30]);
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { list: shared } });

        expect(lua.execute_script('return #list')).toBe(3);
        expect(lua.execute_script('return list[2]')).toBe(20);
      });

      it('rejects a non-object initial value', () => {
        expect(() => lua_native.createSharedTable(5 as any)).toThrow('requires an object');
        expect(() => lua_native.createSharedTable('x' as any)).toThrow('requires an object');
        expect(() => lua_native.createSharedTable((() => 1) as any)).toThrow('requires an object');
      });

      it('holds the caller\'s object rather than a copy', () => {
        const initial = { n: 1 };
        const shared = lua_native.createSharedTable(initial);
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        initial.n = 99;
        shared.sync();
        expect(lua.execute_script('return settings.n')).toBe(99);
      });
    });

    describe('set() and get()', () => {
      it('propagates a set to every subscribed context', () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        const lua1 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });
        const lua2 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        shared.set('n', 42);

        expect(lua1.execute_script('return settings.n')).toBe(42);
        expect(lua2.execute_script('return settings.n')).toBe(42);
      });

      it('adds new keys, not just updates', () => {
        const shared = lua_native.createSharedTable({ a: 1 });
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        shared.set('b', 2);
        expect(lua.execute_script('return settings.a + settings.b')).toBe(3);
      });

      it('reads the JS-side value back', () => {
        const shared = lua_native.createSharedTable({ n: 1, nested: { x: 5 } });
        expect(shared.get('n')).toBe(1);
        expect((shared.get('nested') as any).x).toBe(5);
        expect(shared.get('missing')).toBeUndefined();

        shared.set('n', 7);
        expect(shared.get('n')).toBe(7);
      });

      it('propagates a function value as a callable global', () => {
        const shared = lua_native.createSharedTable({});
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { helpers: shared } });

        shared.set('double', ((n: number) => n * 2) as any);
        expect(lua.execute_script('return helpers.double(21)')).toBe(42);
      });

      it('rejects a non-string key', () => {
        const shared = lua_native.createSharedTable({});
        expect(() => shared.set(1 as any, 'v')).toThrow('requires a string key');
        expect(() => (shared.set as any)('only-key')).toThrow('requires a string key');
        expect(() => shared.get(1 as any)).toThrow('requires a string key');
        expect(() => (shared.get as any)()).toThrow('requires a string key');
      });
    });

    describe('sync()', () => {
      it('publishes a direct mutation of the shared object', () => {
        const shared = lua_native.createSharedTable({ config: { debug: true } });
        const lua1 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });
        const lua2 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        // Mutating through a nested object returned by get() needs an explicit
        // sync — set() is the only self-publishing path.
        (shared.get('config') as any).debug = false;
        expect(lua1.execute_script('return settings.config.debug')).toBe(true);

        shared.sync();
        expect(lua1.execute_script('return settings.config.debug')).toBe(false);
        expect(lua2.execute_script('return settings.config.debug')).toBe(false);
      });

      it('is a no-op with no subscribers', () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        expect(() => shared.sync()).not.toThrow();
      });
    });

    describe('isolation', () => {
      it('leaves non-shared globals independent', () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        const lua1 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });
        const lua2 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        lua1.execute_script('private_value = "only-lua1"');
        expect(lua2.get_global('private_value')).toBeNull();
      });

      it('keeps Lua-side edits local to their context', () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        const lua1 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });
        const lua2 = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        // Propagation is one-way: a script's assignment changes only its own
        // context's copy and never travels back to JS.
        lua1.execute_script('settings.n = 999');
        expect(lua1.execute_script('return settings.n')).toBe(999);
        expect(lua2.execute_script('return settings.n')).toBe(1);
        expect(shared.get('n')).toBe(1);

        // ...and the next publish overwrites the local edit.
        shared.set('n', 5);
        expect(lua1.execute_script('return settings.n')).toBe(5);
      });

      it('publishes the current value to a context that subscribes later', () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        const early = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });
        shared.set('n', 2);
        const late = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        expect(late.execute_script('return settings.n')).toBe(2);
        expect(early.execute_script('return settings.n')).toBe(2);
      });

      it('supports different global names per context', () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        const lua1 = new lua_native.init({}, { ...ALL_LIBS, shared: { alpha: shared } });
        const lua2 = new lua_native.init({}, { ...ALL_LIBS, shared: { beta: shared } });

        shared.set('n', 3);
        expect(lua1.execute_script('return alpha.n')).toBe(3);
        expect(lua2.execute_script('return beta.n')).toBe(3);
      });

      it('supports several shared tables on one context', () => {
        const a = lua_native.createSharedTable({ v: 'a' });
        const b = lua_native.createSharedTable({ v: 'b' });
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { first: a, second: b } });

        expect(lua.execute_script('return first.v .. second.v')).toBe('ab');
        a.set('v', 'A');
        expect(lua.execute_script('return first.v .. second.v')).toBe('Ab');
      });
    });

    describe('option validation', () => {
      it('rejects a non-object shared option', () => {
        const shared = lua_native.createSharedTable({});
        expect(() => new lua_native.init({}, { ...ALL_LIBS, shared: shared as any }))
          .toThrow('must be an object mapping global names to shared tables');
        expect(() => new lua_native.init({}, { ...ALL_LIBS, shared: [shared] as any }))
          .toThrow('must be an object mapping global names to shared tables');
      });

      it('rejects an entry that is not a shared table', () => {
        expect(() => new lua_native.init({}, { ...ALL_LIBS, shared: { settings: {} as any } }))
          .toThrow('shared.settings must be a shared table created with createSharedTable()');
        expect(() => new lua_native.init({}, { ...ALL_LIBS, shared: { settings: 5 as any } }))
          .toThrow('must be a shared table created with createSharedTable()');
      });

      it('ignores an undefined shared option', () => {
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: undefined });
        expect(lua.execute_script('return 1')).toBe(1);
      });
    });

    describe('interaction with other features', () => {
      it('re-publishes the shared globals after reset()', () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        lua.execute_script('other = "gone after reset"');
        lua.reset();

        // The shared value lives in JS, so unlike modules or userdata it can be
        // replayed onto the fresh state.
        expect(lua.execute_script('return settings.n')).toBe(1);
        expect(lua.get_global('other')).toBeNull();

        // ...and the context is still subscribed afterwards.
        shared.set('n', 8);
        expect(lua.execute_script('return settings.n')).toBe(8);
      });

      it('reports a context that cannot accept the update, after updating the rest', async () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        const busy = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });
        const idle = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        const pending = busy.execute_script_async(
          'local s = 0 for i = 1, 3000000 do s = s + i end return s');

        expect(() => shared.set('n', 7)).toThrow(/shared table update failed for 1 of 2 contexts/);
        // The reachable context still got the update, and the JS value stands.
        expect(idle.execute_script('return settings.n')).toBe(7);
        expect(shared.get('n')).toBe(7);

        await pending;

        // sync() brings the straggler back in line.
        shared.sync();
        expect(busy.execute_script('return settings.n')).toBe(7);
      });

      it('works with a shared table read through a table reference', () => {
        const shared = lua_native.createSharedTable({ n: 1 });
        const lua = new lua_native.init({}, { ...ALL_LIBS, shared: { settings: shared } });

        const ref = lua.get_global_ref('settings');
        expect(ref.get('n')).toBe(1);

        // Each publish replaces the global with a fresh table, so a handle taken
        // beforehand keeps pointing at the previous one.
        shared.set('n', 2);
        expect(ref.get('n')).toBe(1);
        expect(lua.execute_script('return settings.n')).toBe(2);
        ref.release();
      });
    });
  });

  // ============================================
  // CALLING LUA FUNCTIONS BY NAME (F2)
  // ============================================
  describe('call()', () => {
    it('calls a Lua global function by name', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('function add(a, b) return a + b end');
      expect(lua.call('add', 2, 3)).toBe(5);
    });

    it('returns undefined, a value, or an array to match the return count', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(`
        function none() end
        function one() return 'x' end
        function many() return 1, 2, 3 end
      `);
      expect(lua.call('none')).toBeUndefined();
      expect(lua.call('one')).toBe('x');
      expect(lua.call('many')).toEqual([1, 2, 3]);
    });

    it('accepts a dotted path to a nested function', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('handlers = { on = { tick = function(n) return n * 2 end } }');
      expect(lua.call('handlers.on.tick', 21)).toBe(42);
    });

    it('converts arguments like every other JS -> Lua crossing', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(`
        function apply(f, x) return f(x) end
        function total(t) local s = 0 for _, v in ipairs(t) do s = s + v end return s end
      `);
      expect(lua.call('apply', (n: number) => n * 2, 21)).toBe(42);
      expect(lua.call('total', [1, 2, 3])).toBe(6);
    });

    it('rejects a name that is not a function', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('x = 5; t = {}');
      expect(() => lua.call('x')).toThrow(/'x' is not a function/);
      expect(() => lua.call('t')).toThrow(/'t' is not a function/);
      expect(() => lua.call('missing')).toThrow(/'missing' is not a function/);
    });

    it('rejects a malformed dotted path', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.call('a..b')).toThrow(/segments must be non-empty/);
    });

    it('propagates a Lua error, and the original Error from a JS callback', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('function boom() error("kaboom") end');
      expect(() => lua.call('boom')).toThrow(/kaboom/);

      const sentinel = new Error('from JS');
      lua.set_global('thrower', () => { throw sentinel; });
      lua.execute_script('function relay() return thrower() end');
      expect(() => lua.call('relay')).toThrow(sentinel);
    });

    it('does not leave a JS function wrapper behind on each call', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('function id(x) return x end');
      for (let i = 0; i < 200; i++) expect(lua.call('id', i)).toBe(i);
      // A get_global round-trip would have minted 200 registry refs; this path
      // mints none, so the state stays small.
      expect(lua.call('id', 'still working')).toBe('still working');
    });
  });

  // ============================================
  // METATABLES ON NON-GLOBAL TABLES (F1)
  // ============================================
  describe('set_metatable() on table references', () => {
    it('attaches a metatable to a create_table() handle', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const t = lua.create_table({ a: 1 });
      lua.set_metatable(t, { __index: (_self: unknown, k: string) => `default:${k}` });

      expect(t.get('a')).toBe(1);
      expect(t.get('missing')).toBe('default:missing');
    });

    it('is visible from Lua once the table is reachable there', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const t = lua.create_table();
      lua.set_metatable(t, { __index: (_self: unknown, k: string) => `mm:${k}` });
      lua.set_global('T', t);
      expect(lua.execute_script('return T.anything')).toBe('mm:anything');
    });

    it('attaches a metatable to a get_global_ref() handle', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('G = {}');
      const g = lua.get_global_ref('G');
      lua.set_metatable(g, { __call: () => 42 });
      expect(lua.execute_script('return G()')).toBe(42);
    });

    it('attaches a metatable to an environment table', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const env = lua.create_environment({ whitelist: [] });
      lua.set_metatable(env, {
        __index: (_self: unknown, k: string) => (k === 'answer' ? 42 : null),
      });
      expect(lua.execute_script_in(env, 'return answer')).toBe(42);
    });

    it('routes handle get/set through __index and __newindex', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const t = lua.create_table();
      const writes: Array<[string, unknown]> = [];
      lua.set_metatable(t, {
        __index: (_self: unknown, k: string) => `idx:${k}`,
        __newindex: (_self: unknown, k: string, v: unknown) => { writes.push([k, v]); },
      });

      expect(t.get('a')).toBe('idx:a');
      t.set('b', 2);
      expect(writes).toEqual([['b', 2]]);
      // __newindex swallowed the write, so the read still falls through.
      expect(t.get('b')).toBe('idx:b');
    });

    it('replaces an existing metatable, like setmetatable', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const t = lua.create_table();
      lua.set_metatable(t, { __index: () => 'first' });
      expect(t.get('x')).toBe('first');
      lua.set_metatable(t, { __index: () => 'second' });
      expect(t.get('x')).toBe('second');
    });

    it('works on the Proxy a metatabled table round-trips as', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const proxy = lua.execute_script(
        'return setmetatable({}, { __index = function() return "old" end })') as any;
      expect(proxy.k).toBe('old');
      lua.set_metatable(proxy, { __index: () => 'new' });
      expect(proxy.k).toBe('new');
    });

    it('still accepts a global name', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('S = {}');
      lua.set_metatable('S', { __index: () => 'str' });
      expect(lua.execute_script('return S.x')).toBe('str');
    });

    it('rejects a target that is neither a name nor a table reference', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => (lua as any).set_metatable(123, {}))
        .toThrow(/global name or a table handle/);
      expect(() => (lua as any).set_metatable({}, {}))
        .toThrow(/global name or a table handle/);
    });

    it('rejects a released handle and one from another context', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const other = new lua_native.init({}, ALL_LIBS);

      const released = lua.create_table();
      released.release();
      expect(() => lua.set_metatable(released, {})).toThrow(/has been released/);

      const foreign = other.create_table();
      expect(() => lua.set_metatable(foreign, {}))
        .toThrow(/different Lua context/);
    });

    it('rejects a non-object metatable', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const t = lua.create_table();
      expect(() => (lua as any).set_metatable(t, 'nope'))
        .toThrow(/metatable must be an object/);
    });
  });

  // ============================================
  // LIVE REFERENCES TO NESTED TABLES
  // ============================================
  describe('LuaTableHandle.get_ref()', () => {
    it('returns a live handle where get() would return a copy', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('outer = { inner = { v = 1 } }');
      const outer = lua.get_global_ref('outer');

      // get() on a metatable-less nested table is a detached copy.
      const copy = outer.get('inner') as any;
      copy.v = 99;
      expect(lua.execute_script('return outer.inner.v')).toBe(1);

      // get_ref() reaches the real table.
      const inner = outer.get_ref('inner');
      inner.set('v', 99);
      expect(lua.execute_script('return outer.inner.v')).toBe(99);
      inner.release();
    });

    it('makes a plain nested table reachable for set_metatable', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('outer = { inner = {} }');
      const inner = lua.get_global_ref('outer').get_ref('inner');
      lua.set_metatable(inner, { __index: (_s: unknown, k: string) => `<${k}>` });
      expect(lua.execute_script('return outer.inner.zzz')).toBe('<zzz>');
    });

    it('composes to any depth', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('a = { b = { c = { d = 7 } } }');
      const c = lua.get_global_ref('a').get_ref('b').get_ref('c');
      expect(c.get('d')).toBe(7);
      c.set('d', 8);
      expect(lua.execute_script('return a.b.c.d')).toBe(8);
    });

    it('distinguishes an integer key from a string key', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(`
        t = {}
        t[1] = { tag = 'int-key' }
        t["1"] = { tag = 'string-key' }
      `);
      const t = lua.get_global_ref('t');
      expect(t.get_ref(1).get('tag')).toBe('int-key');
      expect(t.get_ref('1').get('tag')).toBe('string-key');
    });

    it('addresses array elements by index', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('rows = { { n = 1 }, { n = 2 } }');
      const rows = lua.get_global_ref('rows');
      expect(rows.get_ref(2).get('n')).toBe(2);
      rows.get_ref(1).set('n', 10);
      expect(lua.execute_script('return rows[1].n')).toBe(10);
    });

    it('triggers __index like get()', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(`
        backing = { hidden = { v = 'from __index' } }
        front = setmetatable({}, { __index = backing })
      `);
      expect(lua.get_global_ref('front').get_ref('hidden').get('v'))
        .toBe('from __index');
    });

    it('returns an independent handle that outlives its parent', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('p = { c = { v = 3 } }');
      const parent = lua.get_global_ref('p');
      const child = parent.get_ref('c');
      parent.release();
      expect(child.get('v')).toBe(3);
      child.release();
    });

    it('aliases the same Lua table across separate refs', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('q = { c = { v = 1 } }');
      const a = lua.get_global_ref('q').get_ref('c');
      const b = lua.get_global_ref('q').get_ref('c');
      a.set('v', 42);
      expect(b.get('v')).toBe(42);
    });

    it('throws when the field is not a table', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = { n = 5, s = "x" }');
      const t = lua.get_global_ref('t');
      expect(() => t.get_ref('n')).toThrow(/'n' is not a table \(got number\)/);
      expect(() => t.get_ref('s')).toThrow(/'s' is not a table \(got string\)/);
      expect(() => t.get_ref('missing')).toThrow(/'missing' is not a table \(got nil\)/);
    });

    it('validates its argument and the handle', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('t = { c = {} }');
      const t = lua.get_global_ref('t');
      expect(() => (t as any).get_ref()).toThrow(/requires a key argument/);
      expect(() => (t as any).get_ref(Symbol('x'))).toThrow(/must be a string, number, or boolean/);

      t.release();
      expect(() => t.get_ref('c')).toThrow(/has been released/);
    });

    it('catches a raising __index and leaves the context usable', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(
        'bad = setmetatable({}, { __index = function() error("boom") end })');
      const bad = lua.get_global_ref('bad');
      expect(() => bad.get_ref('x')).toThrow(/boom/);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('works with the context-level release()', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('r = { c = {} }');
      const c = lua.get_global_ref('r').get_ref('c');
      lua.release(c);
      expect(() => c.get('x')).toThrow(/has been released/);
    });
  });

  // ============================================
  // COROUTINES AS ITERATORS (A4)
  // ============================================
  describe('coroutine iteration', () => {
    const producer = (lua: any) => lua.create_coroutine(`
      return function()
        coroutine.yield(1)
        coroutine.yield(2)
        coroutine.yield(3)
        return 'done'
      end
    `);

    it('drives a coroutine with for..of, one iteration per yield', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect([...producer(lua)]).toEqual([1, 2, 3]);
    });

    it('discards the coroutine\'s final return value, like a generator', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = producer(lua);
      const it = co[Symbol.iterator]();
      expect(it.next()).toEqual({ value: 1, done: false });
      it.next();
      it.next();
      // The `return 'done'` arrives with done: true, which for..of drops.
      expect(it.next()).toEqual({ value: 'done', done: true });
      expect(it.next()).toEqual({ value: undefined, done: true });
    });

    it('yields nothing for an already-dead coroutine', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = producer(lua);
      expect([...co]).toEqual([1, 2, 3]);
      expect([...co]).toEqual([]);
    });

    it('leaves the coroutine suspended when a loop exits early', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = producer(lua);
      const seen: unknown[] = [];
      for (const v of co) { seen.push(v); if (v === 2) break; }
      expect(seen).toEqual([1, 2]);
      // A later loop picks up where the first stopped.
      expect([...co]).toEqual([3]);
    });

    it('surfaces a multi-value yield as an array', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = lua.create_coroutine('return function() coroutine.yield(1, 2) end');
      expect([...co]).toEqual([[1, 2]]);
    });

    it('forwards next() arguments as the resume values', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = lua.create_coroutine(`
        return function()
          local got = coroutine.yield('ready')
          coroutine.yield('got ' .. tostring(got))
        end
      `);
      const it = co[Symbol.iterator]();
      expect(it.next().value).toBe('ready');
      expect(it.next('hello').value).toBe('got hello');
    });

    it('throws when the coroutine body errors, and ends the cursor', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = lua.create_coroutine('return function() error("bad") end');
      const it = co[Symbol.iterator]();
      expect(() => it.next()).toThrow(/bad/);
      expect(it.next()).toEqual({ value: undefined, done: true });
    });

    it('works with for await, via the sync-iterable fallback', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const seen: unknown[] = [];
      for await (const v of producer(lua)) seen.push(v);
      expect(seen).toEqual([1, 2, 3]);
    });

    it('gives each [Symbol.iterator]() call a cursor over the same thread', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = producer(lua);
      const a = co[Symbol.iterator]();
      const b = co[Symbol.iterator]();
      expect(a.next().value).toBe(1);
      expect(b.next().value).toBe(2);
      expect(a.next().value).toBe(3);
    });

    it('interoperates with resume()', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = producer(lua);
      expect(lua.resume(co).values).toEqual([1]);
      expect([...co]).toEqual([2, 3]);
    });

    it('iterates a coroutine created inside Lua', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = lua.execute_script(
        'return coroutine.create(function() coroutine.yield("z") end)') as any;
      expect([...co]).toEqual(['z']);
    });

    it('throws when the coroutine has been released', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = producer(lua);
      lua.release(co);
      expect(() => [...co]).toThrow(/has been released/);
    });
  });

  // ============================================
  // COROUTINES FROM AN EXISTING LUA FUNCTION (A4)
  // ============================================
  describe('create_coroutine() from a Lua function', () => {
    it('accepts a function returned by execute_script', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const fn = lua.execute_script(`
        return function()
          coroutine.yield('x')
          coroutine.yield('y')
        end
      `) as any;
      expect([...lua.create_coroutine(fn)]).toEqual(['x', 'y']);
      // The function itself is still usable afterwards.
      expect(typeof fn).toBe('function');
    });

    it('accepts a function read back with get_global', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('function gen() coroutine.yield(1) coroutine.yield(2) end');
      const fn = lua.get_global('gen') as any;
      expect([...lua.create_coroutine(fn)]).toEqual([1, 2]);
    });

    it('passes resume arguments to the function on the first resume', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const fn = lua.execute_script(
        'return function(a, b) coroutine.yield(a + b) end') as any;
      const co = lua.create_coroutine(fn);
      expect(lua.resume(co, 2, 3).values).toEqual([5]);
    });

    it('rejects a plain JavaScript function', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => lua.create_coroutine((() => {}) as any))
        .toThrow(/plain JavaScript function/);
    });

    it('rejects a released function and one from another context', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const other = new lua_native.init({}, ALL_LIBS);

      const released = lua.execute_script('return function() end') as any;
      lua.release(released);
      expect(() => lua.create_coroutine(released)).toThrow(/has been released/);

      const foreign = other.execute_script('return function() end') as any;
      expect(() => lua.create_coroutine(foreign)).toThrow(/different Lua context/);
    });

    it('still accepts the original script form', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const co = lua.create_coroutine('return function() coroutine.yield(1) end');
      expect(lua.resume(co).values).toEqual([1]);
      expect(() => (lua as any).create_coroutine(42))
        .toThrow(/script string that returns a function/);
    });
  });

  // ============================================
  // LUA -> JS TYPE CONVERTERS (B3)
  // ============================================
  describe('register_from_lua_converter()', () => {
    class Money {
      constructor(public cents: number) {}
    }
    const withMoney = () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.register_from_lua_converter(
        (v: any) => !!v && v.__type === 'Money',
        (v: any) => new Money(v.cents),
      );
      return lua;
    };

    it('rebuilds an application type from a Lua table', () => {
      const lua = withMoney();
      const m = lua.execute_script(`return { __type = 'Money', cents = 1299 }`) as any;
      expect(m).toBeInstanceOf(Money);
      expect(m.cents).toBe(1299);
    });

    it('reaches values nested inside tables and arrays', () => {
      const lua = withMoney();
      const nested = lua.execute_script(
        `return { price = { __type = 'Money', cents = 50 } }`) as any;
      expect(nested.price).toBeInstanceOf(Money);
      expect(nested.price.cents).toBe(50);

      const arr = lua.execute_script(
        `return { { __type = 'Money', cents = 1 }, { __type = 'Money', cents = 2 } }`) as any;
      expect(arr[0]).toBeInstanceOf(Money);
      expect(arr[1].cents).toBe(2);
    });

    it('reaches callback arguments', () => {
      const lua = withMoney();
      let got: any = null;
      lua.set_global('sink', (v: unknown) => { got = v; });
      lua.execute_script(`sink({ __type = 'Money', cents = 7 })`);
      expect(got).toBeInstanceOf(Money);
      expect(got.cents).toBe(7);
    });

    it('reaches values read through a table handle', () => {
      const lua = withMoney();
      lua.execute_script(`box = { item = { __type = 'Money', cents = 3 } }`);
      const ref = lua.get_global_ref('box');
      expect(ref.get('item')).toBeInstanceOf(Money);
      ref.release();
    });

    it('leaves primitives alone', () => {
      const lua = withMoney();
      expect(lua.execute_script('return 42')).toBe(42);
      expect(lua.execute_script('return "hi"')).toBe('hi');
      expect(lua.execute_script('return true')).toBe(true);
      expect(lua.execute_script('return nil')).toBeNull();
    });

    it('sees metatabled tables as the Proxy they convert to', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.register_from_lua_converter(
        (v: any) => { try { return v.__type === 'Tagged'; } catch { return false; } },
        (v: any) => ({ tagged: true, n: v.n }),
      );
      const r = lua.execute_script(`
        local t = setmetatable({ __type = 'Tagged', n = 3 }, { __index = function() return nil end })
        return t
      `) as any;
      expect(r).toEqual({ tagged: true, n: 3 });
    });

    it('leaves non-matching values as the natural conversion', () => {
      const lua = withMoney();
      const proxy = lua.execute_script(
        `return setmetatable({ v = 1 }, { __index = function(_, k) return 'mm:' .. k end })`) as any;
      expect(proxy.v).toBe(1);
      expect(proxy.zzz).toBe('mm:zzz');
    });

    it('uses the converter result verbatim, without re-converting it', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let calls = 0;
      lua.register_from_lua_converter(
        (v: any) => { calls++; return !!v && v.wrap === true; },
        () => ({ wrap: true, marker: 'converted' }),
      );
      // The result matches the predicate itself; if it were re-converted this
      // would not terminate.
      const r = lua.execute_script('return { wrap = true }') as any;
      expect(r.marker).toBe('converted');
      expect(calls).toBe(1);
    });

    it('consults converters in registration order, first match wins', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.register_from_lua_converter((v: any) => v.k === 1, () => 'first');
      lua.register_from_lua_converter((v: any) => v.k === 1, () => 'second');
      expect(lua.execute_script('return { k = 1 }')).toBe('first');
    });

    it('round-trips with register_type_converter', () => {
      const lua = withMoney();
      lua.register_type_converter(
        (v) => v instanceof Money,
        (v: Money) => ({ __type: 'Money', cents: v.cents }),
      );
      lua.set_global('price', new Money(500));
      const back = lua.get_global('price') as any;
      expect(back).toBeInstanceOf(Money);
      expect(back.cents).toBe(500);
    });

    it('survives reset() — converters are context configuration', () => {
      const lua = withMoney();
      lua.reset();
      const m = lua.execute_script(`return { __type = 'Money', cents = 1 }`);
      expect(m).toBeInstanceOf(Money);
    });

    it('surfaces an error thrown by the predicate', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.register_from_lua_converter(
        () => { throw new Error('match blew up'); },
        (v: any) => v,
      );
      expect(() => lua.execute_script('return {1}')).toThrow(/match blew up/);
    });

    it('requires two functions', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      expect(() => (lua as any).register_from_lua_converter(1, 2))
        .toThrow(/requires two functions/);
    });
  });

  // ============================================
  // CLASS INHERITANCE (C4)
  // ============================================
  describe('register_class() inheritance', () => {
    const animals = () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.register_class('Animal', {
        construct: (name: any) => ({ name, species: 'animal' }),
        readable: true,
        methods: {
          speak: (self: any) => `${self.name} makes a sound`,
          name_of: (self: any) => self.name,
        },
        metamethods: { __tostring: (self: any) => `Animal(${self.name})` },
      });
      lua.register_class('Dog', {
        extends: 'Animal',
        construct: (name: any) => ({ name, species: 'dog' }),
        readable: true,
        methods: { speak: (self: any) => `${self.name} barks` },
      });
      return lua;
    };

    it('inherits methods from the base class', () => {
      const lua = animals();
      expect(lua.execute_script(`return Dog.new('rex'):name_of()`)).toBe('rex');
    });

    it('lets a derived method override the base one', () => {
      const lua = animals();
      expect(lua.execute_script(`return Dog.new('rex'):speak()`)).toBe('rex barks');
      expect(lua.execute_script(`return Animal.new('cat'):speak()`)).toBe('cat makes a sound');
    });

    it('inherits metamethods unless the derived class defines its own', () => {
      const lua = animals();
      expect(lua.execute_script(`return tostring(Dog.new('rex'))`)).toBe('Animal(rex)');

      lua.register_class('Cat', {
        extends: 'Animal',
        construct: (name: any) => ({ name }),
        readable: true,
        metamethods: { __tostring: (self: any) => `Cat(${self.name})` },
      });
      expect(lua.execute_script(`return tostring(Cat.new('tom'))`)).toBe('Cat(tom)');
      // The base's own metamethod is untouched.
      expect(lua.execute_script(`return tostring(Animal.new('a'))`)).toBe('Animal(a)');
    });

    it('inherits operator overloads', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.register_class('Base', {
        construct: (v: any) => ({ v }),
        readable: true,
        metamethods: { __add: (a: any, b: any) => ({ v: a.v + b.v }) },
      });
      lua.register_class('Derived', {
        extends: 'Base',
        construct: (v: any) => ({ v }),
        readable: true,
      });
      expect(lua.execute_script('return (Derived.new(1) + Derived.new(2)).v')).toBe(3);
    });

    it('keeps property access per class', () => {
      const lua = animals();
      expect(lua.execute_script(`return Dog.new('rex').species`)).toBe('dog');
    });

    it('chains through more than one level, nearest override winning', () => {
      const lua = animals();
      lua.register_class('Puppy', {
        extends: 'Dog',
        construct: (name: any) => ({ name, species: 'puppy' }),
        readable: true,
      });
      expect(lua.execute_script(`return Puppy.new('p'):name_of()`)).toBe('p');   // Animal
      expect(lua.execute_script(`return Puppy.new('p'):speak()`)).toBe('p barks'); // Dog
    });

    it('memoizes an inherited method without changing later lookups', () => {
      const lua = animals();
      expect(lua.execute_script(`
        local a = Dog.new('a'):name_of()
        local b = Dog.new('b'):name_of()
        return a .. ',' .. b
      `)).toBe('a,b');
    });

    it('rejects an unregistered or self-referential base class', () => {
      const lua = animals();
      expect(() => lua.register_class('X', { extends: 'Nope', construct: () => ({}) }))
        .toThrow(/'Nope' is not registered/);
      expect(() => lua.register_class('Y', { extends: 'Y', construct: () => ({}) }))
        .toThrow(/'Y' is not registered/);
      // The rejected names are not reserved by the failed attempt.
      lua.register_class('X', { construct: () => ({ v: 1 }), readable: true });
      expect(lua.execute_script('return X.new().v')).toBe(1);
    });

    it('rejects a non-string extends', () => {
      const lua = animals();
      expect(() => lua.register_class('Z', { extends: 42 as any, construct: () => ({}) }))
        .toThrow(/'extends' must be the name of a registered class/);
    });

    it('needs the chain re-registered after reset()', () => {
      const lua = animals();
      expect(lua.execute_script(`return Dog.new('rex'):name_of()`)).toBe('rex');
      lua.reset();
      expect(lua.get_global('Dog')).toBeNull();

      lua.register_class('Animal', {
        construct: (name: any) => ({ name }),
        readable: true,
        methods: { name_of: (self: any) => `re:${self.name}` },
      });
      lua.register_class('Dog', {
        extends: 'Animal',
        construct: (name: any) => ({ name }),
        readable: true,
      });
      expect(lua.execute_script(`return Dog.new('rex'):name_of()`)).toBe('re:rex');
    });
  });

  // ============================================
  // CODE REVIEW 9 REGRESSIONS
  // ============================================
  describe('code-review-9 regressions', () => {
    /** See the CR-8 block: two GC passes with settle gaps, asserting the
     *  harness provides gc so a lifetime pin fails loudly rather than
     *  self-skipping (CR-8 F2). */
    const gcSettle = async () => {
      expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');
      await new Promise((r) => setTimeout(r, 10));
      global.gc!();
      await new Promise((r) => setTimeout(r, 10));
      global.gc!();
    };

    // --- F1: reset() refuses to retire the Lua state while Lua frames are
    // live, but its guard consulted call_depth_, which only the eight
    // CallScope-bearing binding methods maintained. Every other Lua-running
    // method ran with the guard disarmed, and reset() then freed the
    // lua_State those frames were executing on: an ASan-confirmed
    // heap-use-after-free, reproduced at nine entry points. The core now owns
    // the "Lua is executing" fact (LuaRuntime::IsExecuting), so a binding
    // method cannot fail to arm it by omission.
    describe('F1: reset() cannot retire the state while Lua is executing', () => {
      /** Builds a context whose `doreset` callback tries to reset mid-Lua and
       *  reports whether the guard fired. `arm` installs the metamethod (or
       *  finalizer) that reaches the callback. */
      const guarded = (arm: string) => {
        const seen: string[] = [];
        const lua: any = new lua_native.init({
          doreset: () => {
            try { lua.reset(); seen.push('RESET RAN'); }
            catch (e: any) { seen.push(e.message); }
            return 1;
          },
        }, ALL_LIBS);
        lua.execute_script(arm);
        return { lua, seen };
      };
      const GUARD = /reset\(\) cannot be called while Lua is executing/;
      const G_INDEX = `setmetatable(_G, { __index = function(t, k) return doreset() end })`;
      const G_NEWINDEX = `setmetatable(_G, { __newindex = function(t, k, v) doreset() end })`;

      it('rejects a reset from a _G __index reached by get_global', () => {
        const { lua, seen } = guarded(G_INDEX);
        lua.get_global('missing');
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);   // process survived
      });

      it('rejects a reset from a _G __newindex reached by set_global', () => {
        const { lua, seen } = guarded(G_NEWINDEX);
        lua.set_global('brand_new_name', 1);
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('rejects a reset from a _G __index reached by get_global_ref', () => {
        const { lua, seen } = guarded(G_INDEX);
        try { lua.get_global_ref('missing'); } catch { /* not a table */ }
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it("rejects a reset from a _G __index reached by call()'s lookup", () => {
        const { lua, seen } = guarded(G_INDEX);
        // The lookup runs before the call; it resolves to a non-function, so
        // call() rejects the target afterwards. The guard is what matters.
        expect(() => lua.call('missing_fn')).toThrow(/is not a function/);
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('rejects a reset from a _G __newindex reached by set_userdata', () => {
        const { lua, seen } = guarded(G_NEWINDEX);
        lua.set_userdata('ud', { a: 1 }, { readable: true });
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('rejects a reset from a _G __newindex reached by register_class', () => {
        const { lua, seen } = guarded(G_NEWINDEX);
        lua.register_class('K', { construct: () => ({}) });
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('rejects a reset from a package __index reached by add_search_path', () => {
        const { lua, seen } = guarded(
          `setmetatable(package, { __index = function(t, k) return doreset() end })
           rawset(package, 'path', nil)`);
        lua.add_search_path('./?.lua');
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('rejects a reset from a package.searchers __newindex reached by add_searcher', () => {
        const { lua, seen } = guarded(
          `package.searchers = setmetatable(package.searchers,
             { __newindex = function(t, k, v) doreset() end })`);
        lua.add_searcher(() => null);
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      // The vector that needs no hostile metatable at all, and the reason this
      // was high rather than medium: an ordinary Lua __gc finalizer notifying
      // JS, plus an ordinary gc('collect').
      it('rejects a reset from a __gc finalizer reached by gc("collect")', () => {
        const { lua, seen } = guarded(
          `do local t = setmetatable({}, { __gc = function() doreset() end }) end`);
        lua.gc('collect');
        expect(seen).not.toHaveLength(0);
        expect(seen[0]).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      // A debug hook is another JS re-entry point, and it fires on paths that
      // never open a CallScope.
      it('rejects a reset from a debug hook firing inside an unscoped path', () => {
        const seen: string[] = [];
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script(`setmetatable(_G, { __index = function(t, k)
          local s = 0 for i = 1, 50000 do s = s + i end return s end })`);
        let armed = false;
        lua.set_hook(() => {
          if (!armed) return;
          armed = false;
          try { lua.reset(); seen.push('RESET RAN'); }
          catch (e: any) { seen.push(e.message); }
        }, { count: 1000 });
        armed = true;
        lua.get_global('missing');
        expect(seen[0]).toMatch(GUARD);
        lua.remove_hook();
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      // The one window the core's depth cannot see: lua_close fires the
      // outgoing state's finalizers after `runtime` already points at the
      // replacement, so a finalizer calling reset() would find depth 0.
      it('rejects a re-entrant reset from a __gc finalizer of the retiring state', () => {
        const seen: string[] = [];
        const lua: any = new lua_native.init({
          renest: () => {
            try { lua.reset(); seen.push('RESET RAN'); }
            catch (e: any) { seen.push(e.message); }
            return 1;
          },
        }, ALL_LIBS);
        lua.execute_script(`keep = setmetatable({}, { __gc = function() renest() end })`);
        lua.reset();  // the outer reset; its lua_close reaches renest()
        expect(seen).not.toHaveLength(0);
        expect(seen[0]).toMatch(/reset\(\) cannot be called re-entrantly/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('still allows reset() once Lua has returned', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('x = 1');
        lua.reset();
        expect(lua.get_global('x')).toBeNull();
        expect(lua.execute_script('return 5')).toBe(5);
      });
    });

    // --- F1 (second consequence): the same missing CallScope meant a staged
    // js_error_registry_ entry from a raising host callback was never cleared
    // on those paths. This is the CR-8 F5 accumulation class at the
    // global-access surface it did not sweep: one pinned JS Error per failing
    // call, unbounded.
    describe('F1: staged JS errors do not accumulate on the global surface', () => {
      /** Runs `fn` N times against a _G whose metamethods throw from JS, and
       *  reports how many of the thrown Errors are still reachable. */
      const accumulate = async (fn: (lua: any, i: number) => void, n = 20) => {
        const refs: WeakRef<Error>[] = [];
        const lua: any = new lua_native.init({
          boom: () => { const e = new Error('staged'); refs.push(new WeakRef(e)); throw e; },
        }, ALL_LIBS);
        lua.execute_script(`setmetatable(_G, {
          __index    = function(t, k) return boom() end,
          __newindex = function(t, k, v) return boom() end })`);
        for (let i = 0; i < n; ++i) { try { fn(lua, i); } catch { /* expected */ } }
        await gcSettle();
        return refs.filter((r) => r.deref() !== undefined).length;
      };

      // At most one: a CallScope clears the registry when the *next* outermost
      // call starts, so the most recent entry legitimately survives — exactly
      // what the CR-8 F5 fix produces for the table handles.
      it('get_global keeps at most one staged Error alive', async () => {
        expect(await accumulate((l, i) => l.get_global('missing' + i))).toBeLessThanOrEqual(1);
      });

      it('set_global keeps at most one staged Error alive', async () => {
        expect(await accumulate((l, i) => l.set_global('brand_new' + i, 1))).toBeLessThanOrEqual(1);
      });

      it('get_global_ref keeps at most one staged Error alive', async () => {
        expect(await accumulate((l, i) => l.get_global_ref('missing' + i))).toBeLessThanOrEqual(1);
      });

      it('call keeps at most one staged Error alive', async () => {
        expect(await accumulate((l, i) => l.call('missing_fn' + i))).toBeLessThanOrEqual(1);
      });
    });

    // --- F2: BeginExecutionBudget ran only in ProtectedCall and the two
    // lua_resume sites, so every metamethod-driven path (table handles, Proxy
    // traps, metatabled _G access) executed Lua against whatever deadline and
    // instruction tally the previous execution left behind. The budget is now
    // started by ExecutionScope at the outermost entry, wherever that is.
    describe('F2: the execution budget starts wherever Lua starts running', () => {
      /** A table whose __index burns roughly 20k VM instructions per read —
       *  enough to fire the count hook, nowhere near the limits used below. */
      const COSTLY_INDEX = `t = setmetatable({}, { __index = function(tbl, k)
        local s = 0 for i = 1, 20000 do s = s + i end return s end })`;

      it('does not abort a table-handle read against a stale deadline', async () => {
        const lua: any = new lua_native.init({}, { ...ALL_LIBS, timeout: 200 });
        lua.execute_script(COSTLY_INDEX);
        const h = lua.get_global_ref('t');
        // Idle well past the deadline the arming execute_script set. Before the
        // fix this read aborted with "execution timeout" after microseconds.
        await new Promise((r) => setTimeout(r, 400));
        expect(h.get('anything')).toBe(200010000);
      });

      it('does not accumulate the instruction tally across table-handle reads', () => {
        const lua: any = new lua_native.init({}, { ...ALL_LIBS, maxInstructions: 200_000 });
        lua.execute_script(COSTLY_INDEX);
        const h = lua.get_global_ref('t');
        for (let i = 0; i < 30; ++i) expect(h.get('k' + i)).toBe(200010000);
      });

      it('does not accumulate the instruction tally across Proxy-trap reads', () => {
        const lua: any = new lua_native.init({}, { ...ALL_LIBS, maxInstructions: 200_000 });
        lua.execute_script(COSTLY_INDEX);
        const proxy: any = lua.get_global('t');
        for (let i = 0; i < 30; ++i) expect(proxy['k' + i]).toBe(200010000);
      });

      it('does not accumulate the instruction tally across get_global reads', () => {
        const lua: any = new lua_native.init({}, { ...ALL_LIBS, maxInstructions: 200_000 });
        lua.execute_script(`setmetatable(_G, { __index = function(t, k)
          local s = 0 for i = 1, 20000 do s = s + i end return s end })`);
        for (let i = 0; i < 30; ++i) expect(lua.get_global('missing' + i)).toBe(200010000);
      });

      // The limits must still bind on those paths: the defect was mistimed
      // enforcement, never an escape, and the fix must not turn it into one.
      it('still aborts an endless metamethod reached through a table handle', () => {
        const lua: any = new lua_native.init({}, { ...ALL_LIBS, timeout: 250 });
        lua.execute_script(`t = setmetatable({}, { __index = function() while true do end end })`);
        const h = lua.get_global_ref('t');
        expect(() => h.get('x')).toThrow(/execution timeout/);
      });

      it('still aborts an endless metamethod reached through get_global', () => {
        const lua: any = new lua_native.init({}, { ...ALL_LIBS, maxInstructions: 500_000 });
        lua.execute_script(`setmetatable(_G, { __index = function() while true do end end })`);
        expect(() => lua.get_global('missing')).toThrow(/instruction limit exceeded/);
      });

      // A nested entry shares the enclosing budget rather than refreshing it,
      // so re-entry can no longer extend a limit the outer execution is
      // already spending.
      it('a re-entrant execute_script does not refresh the enclosing budget', () => {
        const lua: any = new lua_native.init({
          reenter: () => { lua.execute_script('return 1'); return 1; },
        }, { ...ALL_LIBS, maxInstructions: 300_000 });
        expect(() => lua.execute_script(
          'while true do reenter() end')).toThrow(/instruction limit exceeded/);
      });
    });

    // --- F3: reset() replayed add_search_path but silently dropped
    // add_searcher, so the two halves of module resolution behaved
    // differently across a reset.
    describe('F3: reset() replays JS searchers', () => {
      it('resolves through a searcher registered before the reset', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.add_searcher((name: string) =>
          name === 'jsmod' ? 'return { v = 99 }' : null);
        expect(lua.execute_script('return require("jsmod").v')).toBe(99);
        lua.reset();
        expect(lua.execute_script('return require("jsmod").v')).toBe(99);
      });

      it('replays several searchers, in order, across repeated resets', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.add_searcher((n: string) => (n === 'a' ? 'return 1' : null));
        lua.add_searcher((n: string) => (n === 'b' ? 'return 2' : null));
        for (let i = 0; i < 3; ++i) {
          lua.reset();
          // Bind first: require() returns the module *and* the loader data, so
          // a bare `return require(...)` would marshal as a two-element array.
          expect(lua.execute_script('local m = require("a") return m')).toBe(1);
          expect(lua.execute_script('local m = require("b") return m')).toBe(2);
        }
      });

      it('does not replay a searcher whose registration failed', () => {
        // No 'package' library: add_searcher throws and records nothing, so a
        // later reset must not resurrect it.
        const lua: any = new lua_native.init({}, { libraries: ['base'] });
        expect(() => lua.add_searcher(() => null)).toThrow(/package.*not loaded/);
        expect(() => lua.reset()).not.toThrow();
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    // --- F4: the output handler is invoked through a copied owner and with
    // full exception containment, the discipline the debug hook documents for
    // itself. Previously a handler that cleared itself mid-call destroyed the
    // std::function it was executing on — benign only because the capture list
    // happened to fit libc++'s small-buffer optimization.
    describe('F4: the output handler survives self-modification', () => {
      it('survives a print handler that clears itself mid-call', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const seen: string[] = [];
        lua.set_print_handler((t: string) => {
          seen.push(t);
          if (seen.length === 2) lua.set_print_handler(null);
        });
        lua.execute_script('print("a") print("b") print("c") print("d")');
        expect(seen).toEqual(['a\n', 'b\n']);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('survives a print handler that replaces itself mid-call', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const seen: string[] = [];
        const second = (t: string) => seen.push('2:' + t.trim());
        lua.set_print_handler((t: string) => {
          seen.push('1:' + t.trim());
          if (seen.length === 2) lua.set_print_handler(second);
        });
        lua.execute_script('print("a") print("b") print("c")');
        expect(seen).toEqual(['1:a', '1:b', '2:c']);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('survives an io.write handler that clears itself mid-call', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const seen: string[] = [];
        lua.set_print_handler((t: string) => {
          seen.push(t);
          if (seen.length === 2) lua.set_print_handler(null);
        });
        lua.execute_script('io.write("a") io.write("b") io.write("c")');
        expect(seen).toEqual(['a', 'b']);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('contains a throwing print handler rather than corrupting the VM', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_print_handler(() => { throw new Error('handler blew up'); });
        expect(() => lua.execute_script('print("x") return 1')).not.toThrow();
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });
  });

  // --- CODE-REVIEW-10 regressions ---------------------------------------
  //
  // CR-9 moved the "Lua is executing" invariant into the core, which was right.
  // CR-10 is about where that relocation stopped: the invariant was stated as
  // "a path that can run Lua", and the actual hazard is "a path that can
  // allocate from Lua" — an allocation drives a GC step, a GC step runs __gc
  // finalizers, and a finalizer is Lua that re-enters the host.
  describe('CODE-REVIEW-10 regressions', () => {

    // F1: the chunk loaders allocate continuously while parsing, so a GC step
    // inside luaL_loadbuffer / luaL_loadfile can reach a __gc finalizer. On
    // compile / compile_file / execute_async neither the core nor the binding
    // had a scope open, so reset()'s guard was entirely disarmed and the
    // lua_State was freed under the parser (ASan: heap-use-after-free).
    describe('F1: a chunk load is an execution too', () => {
      const GUARD = /reset\(\) cannot be called while Lua is executing/;

      /** A chunk long enough that parsing it drives a GC step. */
      const bigChunk = () =>
        'local x = 0\n' + 'x = x + 1\n'.repeat(4000) + 'return x';

      /** Builds a context with pending finalizers that call back into JS, and
       *  reports what each attempted reset() saw. `armed` gates recording to
       *  the load under test, so an earlier execution can't answer for it. */
      const withPendingFinalizers = () => {
        const seen: string[] = [];
        let armed = false;
        const lua: any = new lua_native.init({
          doreset: () => {
            if (armed) {
              try { lua.reset(); seen.push('RESET RAN'); }
              catch (e: any) { seen.push(e.message); }
            }
            return 1;
          },
        }, ALL_LIBS);
        lua.execute_script(
          `function mk(n)
             for i = 1, n do
               local t = setmetatable({}, { __gc = function() doreset() end })
               t = nil
             end
           end`);
        lua.execute_script('mk(400)');   // leave GC work pending
        return { lua, seen, arm: () => { armed = true; } };
      };

      it('rejects a reset from a __gc finalizer reached by compile()', () => {
        const { lua, seen, arm } = withPendingFinalizers();
        arm();
        const big = bigChunk();
        for (let i = 0; i < 20 && seen.length === 0; i++) lua.compile(big);
        expect(seen, 'no finalizer ran during the parse').not.toHaveLength(0);
        expect(seen.every((m) => GUARD.test(m))).toBe(true);
        expect(lua.execute_script('return 1 + 1')).toBe(2);   // process survived
      });

      it('rejects a reset from a __gc finalizer reached by compile_file()', () => {
        const { lua, seen, arm } = withPendingFinalizers();
        const file = path.join(os.tmpdir(), 'lua-native-cr10-compile-file.lua');
        fs.writeFileSync(file, bigChunk());
        try {
          arm();
          for (let i = 0; i < 20 && seen.length === 0; i++) lua.compile_file(file);
        } finally {
          fs.rmSync(file, { force: true });
        }
        expect(seen, 'no finalizer ran during the parse').not.toHaveLength(0);
        expect(seen.every((m) => GUARD.test(m))).toBe(true);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      // execute_async loads its chunk before setting is_busy_, so this window
      // was guarded by nothing at all.
      it('rejects a reset from a __gc finalizer reached by execute_async()', async () => {
        const { lua, seen, arm } = withPendingFinalizers();
        arm();
        const big = bigChunk();
        for (let i = 0; i < 20 && seen.length === 0; i++) await lua.execute_async(big);
        expect(seen, 'no finalizer ran during the parse').not.toHaveLength(0);
        expect(seen.every((m) => GUARD.test(m))).toBe(true);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      // A chunk load is not an execution: the scope must close with the load,
      // or reset() would be wedged for the life of the context.
      it('leaves the guard disarmed once the load has returned', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.compile('return 1');
        expect(() => lua.reset()).not.toThrow();
        // A *failed* load must unwind the scope too, not leave the depth raised.
        expect(() => lua.compile('this is not lua at all')).toThrow(/syntax error/);
        expect(() => lua.reset()).not.toThrow();
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    // F2: the host-function wrappers are stored on the runtime and capture the
    // context. The runtime outlives the context whenever a handle holds a share
    // of it, so lua_close — and the __gc metamethods it fires — can dispatch
    // into a LuaContext whose members are already destroyed. Every other
    // cross-boundary holder carries a liveness flag; these never did.
    describe('F2: the JS-callback bridge must not outlive its context', () => {

      // The reproduction, mid-program rather than at process exit: a table
      // handle keeps the runtime alive past the context, so dropping it runs
      // lua_close at an arbitrary GC point.
      it('survives a __gc finalizer that calls JS after its context is collected', async () => {
        expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');

        let handle: any = null;
        (() => {
          const lua: any = new lua_native.init({ log: () => 1 }, ALL_LIBS);
          lua.execute_script(
            `_G.keep = setmetatable({}, { __gc = function() log("late") end })`);
          handle = lua.create_table({ a: 1 });   // holds a share of the runtime
        })();

        global.gc!();
        await new Promise((r) => setTimeout(r, 20));
        global.gc!();                            // context collected

        handle = null;
        global.gc!();
        await new Promise((r) => setTimeout(r, 20));
        global.gc!();                            // lua_close runs here

        // Reaching this line at all is the assertion: before the fix the
        // finalizer dispatched into the freed context and killed the process.
        const fresh: any = new lua_native.init({}, ALL_LIBS);
        expect(fresh.execute_script('return 1 + 1')).toBe(2);
      });

      // The same shape via a class instance, whose constructor wrapper captures
      // the context in exactly the same way.
      it('survives a class-instance finalizer after its context is collected', async () => {
        expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');

        let handle: any = null;
        (() => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          lua.register_class('Res', { construct: () => ({ n: 1 }) });
          lua.execute_script(`_G.keep = Res.new()`);
          handle = lua.create_table({ a: 1 });
        })();

        global.gc!();
        await new Promise((r) => setTimeout(r, 20));
        global.gc!();
        handle = null;
        global.gc!();
        await new Promise((r) => setTimeout(r, 20));
        global.gc!();

        const fresh: any = new lua_native.init({}, ALL_LIBS);
        expect(fresh.execute_script('return 1 + 1')).toBe(2);
      });

      // The control that pins the fix's *shape*: unbinding must be tied to the
      // context dying, not to the runtime dying. reset() also destroys a
      // runtime, and the state it retires must still be able to run its own
      // finalizers against the (live) context.
      it('still lets the retiring state reach JS during reset()', () => {
        const seen: string[] = [];
        const lua: any = new lua_native.init(
          { log: (m: string) => { seen.push(m); return 1; } }, ALL_LIBS);
        lua.execute_script(
          `_G.keep = setmetatable({}, { __gc = function() log("closing") end })`);
        lua.reset();
        expect(seen).toEqual(['closing']);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      // Ordinary callbacks must be entirely unaffected by the liveness check.
      it('leaves normal callbacks and finalizers working', () => {
        const seen: string[] = [];
        const lua: any = new lua_native.init(
          { log: (m: string) => { seen.push(m); return 1; } }, ALL_LIBS);
        lua.execute_script(`log("direct")`);
        lua.execute_script(
          `do local t = setmetatable({}, { __gc = function() log("collected") end }) end`);
        lua.gc('collect');
        expect(seen).toEqual(['direct', 'collected']);
      });
    });

    // F3: only the collecting lua_gc commands run finalizers, so only they are
    // an execution. Bracketing the read-only ones made IsExecuting() mean less
    // than it says and needlessly restarted the per-execution budget.
    describe('F3: read-only gc() commands are not executions', () => {
      it('does not restart the instruction budget', () => {
        const lua: any = new lua_native.init(
          { peek: () => { lua.gc('count'); return 1; } },
          { libraries: 'all', maxInstructions: 200000 });
        // If gc('count') refreshed the budget this loop would never be aborted.
        expect(() => lua.execute_script('while true do peek() end'))
          .toThrow(/instruction limit exceeded/);
      });

      it('still guards the collecting commands', () => {
        const seen: string[] = [];
        const lua: any = new lua_native.init({
          doreset: () => {
            try { lua.reset(); seen.push('RESET RAN'); }
            catch (e: any) { seen.push(e.message); }
            return 1;
          },
        }, ALL_LIBS);
        lua.execute_script(
          `do local t = setmetatable({}, { __gc = function() doreset() end }) end`);
        lua.gc('collect');
        expect(seen).not.toHaveLength(0);
        expect(seen[0]).toMatch(/reset\(\) cannot be called while Lua is executing/);
      });
    });
  });

  // --- CODE-REVIEW-11 regressions ---------------------------------------
  //
  // Three of these pin *shapes* rather than behaviours, and the shape matters:
  //  * F1 needs TWO registered converters. A range-for caches end() at loop
  //    entry, so with one converter the invalidated cursor still compares equal
  //    and the bug is invisible. A one-converter test passes without the fix.
  //  * F2 needs a Promise-returning callback. With a plain return the compiler
  //    may keep the captured `this` in a register across the JS call, so the
  //    use-after-free reads nothing freed. The Promise path forces a reload of
  //    the captured name string, whose buffer is a separate heap block.
  //  * F4 needs the working M2 path alongside it as a control, or a harness
  //    that has stopped collecting would report a pass for the wrong reason.
  describe('CODE-REVIEW-11 regressions', () => {
    const gcSettle = async () => {
      expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 10));
        global.gc!();
      }
    };

    // --- F1: both converter loops iterated their vector by reference while
    // calling user JS that can register another converter, reallocating it.
    // CR-2 fixed this with an indexed loop; two later style commits reverted it
    // to a range-for while leaving the explanatory comment in place.
    describe('F1: a converter registered from inside a converter', () => {
      it('does not corrupt the JS->Lua converter loop', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        // Two converters: the first grows the vector and declines, so the loop
        // must still advance to the second one with a valid cursor.
        lua.register_type_converter(
          () => {
            for (let i = 0; i < 16; i++) {
              lua.register_type_converter(() => false, (x: any) => x);
            }
            return false;
          },
          (v: any) => v);
        lua.register_type_converter(() => false, (v: any) => v);

        lua.set_global('probe', { a: 1 });
        expect(lua.get_global('probe')).toEqual({ a: 1 });
      });

      it('does not corrupt the Lua->JS converter loop', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_from_lua_converter(
          () => {
            for (let i = 0; i < 16; i++) {
              lua.register_from_lua_converter(() => false, (x: any) => x);
            }
            return false;
          },
          (v: any) => v);
        lua.register_from_lua_converter(() => false, (v: any) => v);

        expect(lua.execute_script('return {a=1}')).toEqual({ a: 1 });
      });

      it('still applies a converter registered mid-loop on the next conversion', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(
          (v: any) => {
            if (!lua.__armed) {
              lua.__armed = true;
              lua.register_type_converter(
                (x: any) => x && x.__tag === 'late',
                (x: any) => `converted:${x.v}`);
            }
            return false;
          },
          (v: any) => v);
        lua.register_type_converter(() => false, (v: any) => v);

        lua.set_global('first', { __tag: 'late', v: 1 });   // arms it, too late for itself
        lua.set_global('second', { __tag: 'late', v: 2 });  // now the new converter applies
        expect(lua.get_global('second')).toBe('converted:2');
      });
    });

    // --- F2: re-registering a host function under a name that is currently
    // executing move-assigned over the std::function being run, destroying its
    // captures. The CR-9 F4 rule ("don't destroy the callable you're inside"),
    // which had been applied to the print handler and the debug hook but not to
    // the host-function map.
    describe('F2: a JS callback that replaces itself mid-call', () => {
      it('survives when the in-flight call then uses its captured name', () => {
        const lua: any = new lua_native.init({
          foo: () => {
            lua.set_global('foo', (x: number) => x * 2);
            // Returning a Promise outside execute_async makes the wrapper build
            // an error message from its captured name — the read that faulted.
            return Promise.resolve(1);
          },
        }, ALL_LIBS);

        expect(() => lua.execute_script('return foo(1)')).toThrow(/returned a Promise/);
        // The replacement is in effect for the next call, not this one.
        expect(lua.execute_script('return foo(21)')).toBe(42);
      });

      it('survives when the in-flight call then converts a result', () => {
        const lua: any = new lua_native.init({
          bar: (n: number) => {
            lua.set_global('bar', (x: number) => ({ ok: x * 10 }));
            return { ok: n + 1 };
          },
        }, ALL_LIBS);

        expect(lua.execute_script('return bar(1)')).toEqual({ ok: 2 });
        expect(lua.execute_script('return bar(4)')).toEqual({ ok: 40 });
      });

      it('replacing a different name from inside a callback still works', () => {
        const lua: any = new lua_native.init({
          outer: () => { lua.set_global('inner', () => 'replaced'); return 'outer'; },
          inner: () => 'original',
        }, ALL_LIBS);

        expect(lua.execute_script('return inner()')).toBe('original');
        expect(lua.execute_script('return outer()')).toBe('outer');
        expect(lua.execute_script('return inner()')).toBe('replaced');
      });

      it('a metamethod callback that replaces a global mid-call survives', () => {
        const lua: any = new lua_native.init({
          swap: () => { lua.set_global('swap', () => 2); return 1; },
        }, ALL_LIBS);
        lua.execute_script('t = {}');
        lua.set_metatable('t', { __index: () => lua.execute_script('return swap()') });
        expect(lua.execute_script('return t.anything')).toBe(1);
        expect(lua.execute_script('return swap()')).toBe(2);
      });
    });

    // --- F4: set_metatable / register_module minted a fresh host-function name
    // on every call and never released the previous generation's, and
    // set_userdata never released its method callbacks even once the userdata
    // was collected. Each pinned the JS closure (and its captured scope) for the
    // life of the context.
    describe('F4: superseded registrations release their callbacks', () => {
      it('releases the previous metatable generation', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = {}');
        const refs: WeakRef<object>[] = [];
        for (let i = 0; i < 20; i++) {
          const fn = function idx() { return i; };
          refs.push(new WeakRef(fn));
          lua.set_metatable('t', { __index: fn });
        }
        lua.gc('collect');
        lua.gc('collect');
        await gcSettle();
        // Every superseded generation is released; the one still installed on
        // `t` is not. (Checked as "all but the last" rather than a raw count:
        // V8 routinely keeps the final loop value reachable a little longer,
        // which would make a bare count flaky in the other direction.)
        expect(refs.slice(0, -1).filter((r) => r.deref())).toHaveLength(0);
        expect(refs[refs.length - 1].deref()).toBeDefined();
        // ...and the installed generation still works.
        expect(lua.execute_script('return t.anything')).toBe(19);
      });

      it('releases the previous module generation', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const refs: WeakRef<object>[] = [];
        for (let i = 0; i < 20; i++) {
          const fn = function mf() { return i; };
          refs.push(new WeakRef(fn));
          lua.register_module('m', { f: fn });
        }
        lua.gc('collect');
        lua.gc('collect');
        await gcSettle();
        expect(refs.slice(0, -1).filter((r) => r.deref())).toHaveLength(0);
        expect(refs[refs.length - 1].deref()).toBeDefined();
        expect(lua.execute_script("return require('m').f()")).toBe(19);
      });

      it('releases a collected userdata\'s method callbacks', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const refs: WeakRef<object>[] = [];
        for (let i = 0; i < 20; i++) {
          const m = function meth() { return i; };
          refs.push(new WeakRef(m));
          lua.set_userdata('u' + i, {}, { methods: { go: m } });
          lua.execute_script(`u${i} = nil`);
        }
        lua.gc('collect');
        lua.gc('collect');
        await gcSettle();
        // "All but the last": see the metatable case for why the final loop
        // value is excluded.
        expect(refs.slice(0, -1).filter((r) => r.deref())).toHaveLength(0);
      });

      it('a live userdata keeps its methods (the fix must not over-collect)', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('u', {}, { methods: { go: () => 'still here' } });
        lua.gc('collect');
        lua.gc('collect');
        await gcSettle();
        expect(lua.execute_script('return u:go()')).toBe('still here');
      });

      it('control: the M2 reclaimable path is still reclaiming', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const refs: WeakRef<object>[] = [];
        for (let i = 0; i < 20; i++) {
          const fn = function anon() { return i; };
          refs.push(new WeakRef(fn));
          lua.set_global('tmp', { cb: fn });
        }
        lua.set_global('tmp', null);
        lua.gc('collect');
        lua.gc('collect');
        await gcSettle();
        expect(refs.slice(0, -1).filter((r) => r.deref())).toHaveLength(0);
      });

      it('a failed set_metatable still strands nothing (CR-8 F3 ordering intact)', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const wr = (() => {
          const fn = () => 42;
          const ref = new WeakRef(fn);
          expect(() => lua.set_metatable('no_such_global', { __index: fn }))
            .toThrow(/does not exist/);
          return ref;
        })();
        await gcSettle();
        expect(wr.deref()).toBeUndefined();
      });
    });

    // --- F3 (binding half). The core-level pins live in the C++ suite, since
    // every binding entry point masks the gap with its own CallScope. What is
    // checkable here is that the mode switches still behave and that the guard
    // they lost is back.
    describe('F3: gc() mode switches run finalizers under the guard', () => {
      it('rejects reset() from a finalizer reached by gc(\'generational\')', () => {
        const seen: string[] = [];
        const lua: any = new lua_native.init({
          doreset: () => {
            try { lua.reset(); seen.push('RESET RAN'); }
            catch (e: any) { seen.push(e.message); }
            return 1;
          },
        }, ALL_LIBS);
        lua.execute_script(
          `function mk(n) for i=1,n do
             local t = setmetatable({}, { __gc = function() doreset() end }); t = nil
           end end`);
        lua.execute_script('mk(300)');
        lua.gc('generational');
        expect(seen).not.toHaveLength(0);
        expect(seen.every((m) => /reset\(\) cannot be called while Lua is executing/.test(m)))
          .toBe(true);
      });

      it('still reports the previous collector mode', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.gc('incremental');
        expect(lua.gc('generational')).toBe('incremental');
        expect(lua.gc('incremental')).toBe('generational');
      });
    });
  });

  // --- CODE-REVIEW-12 regressions ---------------------------------------
  describe('CODE-REVIEW-12 regressions', () => {

    /** Two GC passes with settle gaps; see the CR-8 F2 helper. */
    const gcSettle = async () => {
      expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');
      await new Promise((r) => setTimeout(r, 10));
      global.gc!();
      await new Promise((r) => setTimeout(r, 10));
      global.gc!();
    };

    // F4: reset() deliberately lets the retiring runtime's __gc finalizers reach
    // the still-live context (CR-10's contract). The host-function wrappers they
    // dispatch through capture the *context*, so a callback throwing from one
    // staged its structured error via `runtime` — which by then points at the
    // replacement. The raise happened on the old state, the staging landed on
    // the new one, and the new runtime was left holding a pending error value
    // from an execution on a different Lua state.
    //
    // CR-12 called this unreachable ("I could not construct a consumer"). It is
    // not: the consumer is any later host-call failure that raises *without*
    // staging, because the bridge's catch prefers a pending value over its own
    // message. Returning a Promise outside execute_async() is exactly such a
    // path — before the fix, this reports "from the retired generation".
    it('F4: a retired state\'s finalizer does not strand a staged error on the live runtime',
      async () => {
        const seen: string[] = [];
        const lua: any = new lua_native.init({
          thrower: () => {
            seen.push('finalizer callback ran');
            throw new Error('from the retired generation');
          },
          promiser: () => Promise.resolve(1),
        }, ALL_LIBS);

        lua.execute_script(
          '_G.keep = setmetatable({}, { __gc = function() thrower() end })');
        // A live handle keeps the retiring runtime alive past reset(), so its
        // finalizers run later — after `runtime` already points at the new state.
        let handle: any = lua.create_table({ a: 1 });
        lua.reset();
        handle = null;
        await gcSettle();
        expect(seen, 'the retired state\'s finalizer never ran').not.toHaveLength(0);

        // The live runtime must be holding nothing: this failure stages no value
        // of its own, so a stranded one would be raised in its place.
        expect(() => lua.execute_script('return promiser()'))
          .toThrow(/returned a Promise/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

    // F2: RegisterClass's metamethod loop, its class `new`, and RegisterFunction
    // pushed their own bare closures instead of going through
    // PushHostFunctionClosure, whose comment claimed to be the single place a
    // host-function name becomes a closure. Routing them through is
    // behaviour-preserving by construction (none of those names is reclaimable,
    // so the helper builds the identical one-upvalue closure) — these pin that
    // the three name families still work through the helper.
    describe('F2: the closure builder is shared by every host-function name', () => {
      it('class metamethods and constructors still dispatch', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_class('Vec', {
          construct: (x: number) => ({ x }),
          methods: { get: (self: any) => self.x },
          metamethods: {
            __add: (a: any, b: any) => ({ x: a.x + b.x }),
            __tostring: (self: any) => `Vec(${self.x})`,
          },
        });
        expect(lua.execute_script('local v = Vec.new(7); return v:get()')).toBe(7);
        // __add returns a plain object, so the sum arrives as a plain table.
        expect(lua.execute_script('return (Vec.new(2) + Vec.new(3)).x')).toBe(5);
        expect(lua.execute_script('return tostring(Vec.new(4))')).toBe('Vec(4)');
      });

      it('set_global functions still dispatch, and replacing one still works', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('f', (n: number) => n + 1);
        expect(lua.execute_script('return f(1)')).toBe(2);
        lua.set_global('f', (n: number) => n * 10);
        expect(lua.execute_script('return f(4)')).toBe(40);
      });
    });

    // F5: Propagate read the shared value once, before the push loop, which
    // CR-12 read as leaving later targets a generation behind when a push
    // re-enters set()/sync(). This pins the behaviour rather than the fix: it
    // passes with the snapshot too (verified), because set() mutates the object
    // value_ holds instead of replacing it. It is here so that if that ever
    // changes, the staleness shows up as a failing test rather than as a silent
    // divergence between two contexts.
    it('F5: a re-entrant shared-table update leaves every context on the newest value', () => {
      const shared: any = lua_native.createSharedTable({ n: 1 });
      let reentered = false;
      // The first context's converter re-enters on the first push only.
      const a: any = new lua_native.init({}, { ...ALL_LIBS, shared: { cfg: shared } });
      const b: any = new lua_native.init({}, { ...ALL_LIBS, shared: { cfg: shared } });
      a.register_type_converter(
        (v: any) => !reentered && typeof v === 'object' && v !== null && v.n === 2,
        (v: any) => { reentered = true; shared.set('n', 3); return v; });

      shared.set('n', 2);
      expect(reentered, 'the converter never re-entered').toBe(true);
      // Both states must agree on the newest value, whoever wrote it.
      expect(a.execute_script('return cfg.n')).toBe(3);
      expect(b.execute_script('return cfg.n')).toBe(3);
    });
  });

  // --- CODE-REVIEW-13 regressions ---------------------------------------
  //
  // F1: reset() is guarded by IsExecuting() (Lua is running) and call_depth_
  // (a binding method is on the stack). Every method opened the second guard
  // around its *call into Lua* — but a method starts by running user JS:
  // converters, definition-object getters, Proxy traps. reset() was legal in
  // that window, and a method caught mid-flight then finished its work against
  // a state that no longer existed. `handle.pairs()` had no guard at all and
  // produced handles pairing the new runtime with the old state's registry
  // refs: silent reads and writes onto unrelated live tables, and an
  // ASan-confirmed use-after-free of the retired lua_State at finalization.
  //
  // Every door below is pinned the same way: make the method's first piece of
  // user JS call reset(), and require the call to be refused.
  describe('CODE-REVIEW-13 regressions', () => {

    const GUARD = /reset\(\) cannot be called (while Lua is executing|from inside another lua-native call)/;

    describe('F1: reset() is refused while a binding method runs user JS', () => {
      /** Calls reset() and returns the rejection message, or 'RESET RAN'. */
      const tryReset = (lua: any) => {
        try { lua.reset(); return 'RESET RAN'; }
        catch (e: any) { return e.message as string; }
      };

      it('handle.pairs(): a Lua->JS converter cannot retire the state mid-conversion', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script(`
          _G.root = {
            a = { plain = 1 },
            b = setmetatable({ marked = 'OLD' }, { __index = function() return nil end }),
          }
        `);
        let saw = 'converter never ran';
        lua.register_from_lua_converter(
          (v: any) => typeof v === 'object' && v !== null && v.plain === 1,
          (v: any) => { saw = tryReset(lua); return v; });

        const entries = lua.get_global_ref('root').pairs();
        expect(saw, 'the converter never ran').not.toBe('converter never ran');
        expect(saw).toMatch(GUARD);

        // The state survived, so the metatabled entry is still bound to it and
        // reads its own object rather than an unrelated registry slot.
        const b = entries.find(([k]: [string]) => k === 'b')[1];
        expect(b.marked).toBe('OLD');
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('set_metatable(): a definition getter cannot retire the state mid-read', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const target = lua.create_table({ tag: 'TARGET' });
        let saw = 'getter never ran';
        expect(() => lua.set_metatable(target, {
          get __index() { saw = tryReset(lua); return () => 'x'; },
        })).not.toThrow();
        expect(saw).toMatch(GUARD);
        expect(target.get('tag')).toBe('TARGET');
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('register_class(): a definition getter cannot defeat the duplicate guard', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let saw = 'getter never ran';
        lua.register_class('Foo', {
          construct: () => ({ v: 1 }),
          methods: { get: (self: any) => self.v },
          get metamethods() { saw = tryReset(lua); return undefined; },
        });
        expect(saw).toMatch(GUARD);
        // The reservation survived, so L7 still rejects the second registration
        // and the class is not a half-merge of two definitions.
        expect(() => lua.register_class('Foo', { construct: () => ({ v: 2 }) }))
          .toThrow(/already registered/);
        expect(lua.execute_script('local o = Foo.new(); return o:get()')).toBe(1);
      });

      it('set_userdata(): a methods getter cannot retire the state mid-read', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let saw = 'getter never ran';
        lua.set_userdata('u', { x: 1 }, {
          methods: { get m() { saw = tryReset(lua); return () => 1; } },
        });
        expect(saw).toMatch(GUARD);
        expect(lua.execute_script('return u:m()')).toBe(1);
      });

      it('register_module(): a member getter cannot retire the state mid-read', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let saw = 'getter never ran';
        lua.register_module('m', { get f() { saw = tryReset(lua); return () => 7; } });
        expect(saw).toMatch(GUARD);
        expect(lua.execute_script("return require('m').f()")).toBe(7);
      });

      it('set_hook(): an options getter cannot retire the state mid-read', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let saw = 'getter never ran';
        lua.set_hook(() => {}, { get count() { saw = tryReset(lua); return 1000; } });
        expect(saw).toMatch(GUARD);
        lua.remove_hook();
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a Lua-function handle call: an argument converter cannot retire the state', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const f: any = lua.execute_script('return function(a) return a end');
        let saw = 'converter never ran';
        lua.register_type_converter(
          (v: any) => typeof v === 'object' && v !== null && v.trip === true,
          () => { saw = tryReset(lua); return 1; });
        expect(f({ trip: true })).toBe(1);
        expect(saw).toMatch(GUARD);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('reports the two guard conditions distinctly', () => {
        // call_depth_ only: no Lua is running inside a result converter.
        const a: any = new lua_native.init({}, ALL_LIBS);
        let fromJs = '';
        a.register_from_lua_converter(
          (v: any) => typeof v === 'object' && v !== null && v.plain === 1,
          (v: any) => { try { a.reset(); } catch (e: any) { fromJs = e.message; } return v; });
        a.execute_script('_G.r = { x = { plain = 1 } }');
        a.get_global_ref('r').pairs();
        expect(fromJs).toMatch(/from inside another lua-native call/);

        // IsExecuting(): a host callback, with Lua genuinely on the stack.
        let fromLua = '';
        const b: any = new lua_native.init({
          hit: () => { try { b.reset(); } catch (e: any) { fromLua = e.message; } return 1; },
        }, ALL_LIBS);
        b.execute_script('hit()');
        expect(fromLua).toMatch(/while Lua is executing/);
      });
    });

    // F2: cancel() on a worker run takes effect whenever the instruction
    // count-hook is installed — which InstallExecutionHook does for any of
    // maxInstructions, timeout, or a counting debug hook. Three documents said
    // "only when maxInstructions is set"; a timeout-only run cancels.
    it('F2: cancel() interrupts a worker run with only a timeout configured', async () => {
      const lua: any = new lua_native.init({}, { ...ALL_LIBS, timeout: 60_000 });
      const run = lua.execute_script_async('local i = 0 while true do i = i + 1 end');
      await new Promise((r) => setTimeout(r, 50));
      lua.cancel();
      await expect(run).rejects.toThrow(/execution cancelled/);
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    it('F2: a worker run with no limits configured has no hook to interrupt it', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      const run = lua.execute_script_async('local i = 0 for k = 1, 3e6 do i = i + 1 end return i');
      lua.cancel();                       // no hook installed: nothing to poll
      await expect(run).resolves.toBe(3e6);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });
  });

  describe('CODE-REVIEW-14 regressions', () => {

    const GUARD14 =
      /reset\(\) cannot be called (while Lua is executing|from inside another lua-native call|(?:.*)busy)|busy with an async operation/;

    // --- F1: the worker-async completion callbacks marshal their results AFTER
    // clearing is_busy_ and opened no CallScope, so a Lua->JS converter could
    // retire the state mid-marshal. The values still being converted belong to
    // the retired state: the remaining ones were wrapped as handles pairing the
    // NEW runtime with the OLD state's registry refs — silent reads/writes onto
    // unrelated live objects, and an ASan-confirmed use-after-free of the
    // retired lua_State at finalization. Same class as CR-13 F1, at an entry
    // point that is not a binding method.
    describe('F1: reset() is refused while an async run marshals its results', () => {
      /** A converter that resets on first call; returns what reset() did. */
      const resettingConverter = (lua: any, seen: { value: string }) => {
        lua.register_from_lua_converter(
          (_v: any) => {
            if (seen.value === 'converter never ran') {
              try { lua.reset(); seen.value = 'RESET RAN'; }
              catch (e: any) { seen.value = e.message; }
            }
            return false;
          },
          (v: any) => v);
      };

      it('execute_script_async: a Lua->JS converter cannot retire the state mid-marshal', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const seen = { value: 'converter never ran' };
        resettingConverter(lua, seen);

        const res = await lua.execute_script_async(
          `return setmetatable({tag='A'},{}), setmetatable({tag='B'},{})`);

        expect(seen.value, 'the converter never ran').not.toBe('converter never ran');
        expect(seen.value).toMatch(GUARD14);
        // The decisive assertion: the SECOND value is converted after the point
        // the reset would have landed. It must still name its own object in the
        // state it was created on, not an unrelated slot in a fresh registry.
        expect(res[0].tag).toBe('A');
        expect(res[1].tag).toBe('B');
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('execute_file_async: same guard on the file worker', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const seen = { value: 'converter never ran' };
        resettingConverter(lua, seen);

        const res = await lua.execute_file_async(
          path.join(__dirname, '../fixtures/return-metatabled.lua'));

        expect(seen.value, 'the converter never ran').not.toBe('converter never ran');
        expect(seen.value).toMatch(GUARD14);
        expect(res[0].tag).toBe('A');
        expect(res[1].tag).toBe('B');
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a handle minted during the marshal survives its own collection', async () => {
        // The endgame of the mis-binding: the stale handle's registry-owner
        // deleter captured the RETIRED state's lua_State* while its shared_ptr
        // kept only the replacement alive, so nothing held the old state up and
        // finalizing the handle unref'd into freed memory (heap-use-after-free
        // under test-ts-asan). Drive the collection explicitly — the finalizer
        // is the only place the free is observable.
        if (typeof global.gc !== 'function') {
          throw new Error('this test requires --expose-gc (see run-sanitized-ts.js)');
        }
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const seen = { value: 'converter never ran' };
        resettingConverter(lua, seen);

        let res: any = await lua.execute_script_async(
          `return setmetatable({tag='A'},{}), setmetatable({tag='B'},{})`);
        let stale: any = res[1];
        res = null;
        for (let i = 0; i < 4; i++) global.gc!();
        await new Promise((r) => setTimeout(r, 20));
        for (let i = 0; i < 4; i++) global.gc!();

        expect(stale.tag).toBe('B');   // still bound to a state that exists
        stale = null;
        for (let i = 0; i < 4; i++) global.gc!();
        await new Promise((r) => setTimeout(r, 20));
        for (let i = 0; i < 4; i++) global.gc!();

        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a converter may still call back into the context during the marshal', () => {
        // The fix must not over-reach: dropping is_busy_ before the marshal is
        // deliberate, so an ordinary synchronous call from a converter has to
        // keep working. Only reset() is refused.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let observed: unknown = null;
        lua.register_from_lua_converter(
          (_v: any) => { observed ??= lua.execute_script('return 7'); return false; },
          (v: any) => v);
        return lua.execute_script_async(`return setmetatable({tag='A'},{})`)
          .then((r: any) => {
            expect(observed).toBe(7);
            expect(r.tag).toBe('A');
          });
      });
    });

    // --- F2: __luaClassOwner was a raw LuaRuntime*, which identifies a runtime
    // only while it is alive. Once a context was collected the allocator handed
    // its block to the next make_shared<LuaRuntime>, and a retained instance
    // from the dead context passed the live one's ownership check — silently
    // aliasing that context's own userdata instead of deep-copying (CR-2 M6's
    // guarantee). LuaRuntime::Id() is monotonic and never reused.
    describe('F2: a class instance from a collected context cannot alias a new one', () => {
      const makeCtx = (tag: string) => {
        const lua: any = new lua_native.init({}, { libraries: 'safe' as const });
        lua.register_class('Thing', {
          construct: (n: string) => ({ name: n, from: tag }),
          readable: true,
          writable: true,
        });
        return lua;
      };

      it('deep-copies rather than aliasing after the minting context is freed', async () => {
        if (typeof global.gc !== 'function') {
          throw new Error('this test requires --expose-gc (see run-sanitized-ts.js)');
        }
        // Whether the replacement runtime lands on a freed one's address is up
        // to the allocator, so a single A→B pair reproduces the pre-fix defect
        // only some of the time. Retain instances from several collected
        // contexts and offer them all: one hit is enough, and post-fix every one
        // of them must still deep-copy. (Verified against the pre-fix binary:
        // this shape fails, the single-pair shape failed only ~2 runs in 3.)
        const foreigners: any[] = [];
        for (let i = 0; i < 8; i++) {
          let a: any = makeCtx(`A${i}`);
          foreigners.push(a.execute_script(`return Thing.new("alpha${i}")`));
          a = null;
          for (let g = 0; g < 3; g++) global.gc!();
        }
        await new Promise((r) => setTimeout(r, 20));
        for (let g = 0; g < 6; g++) global.gc!();
        expect(foreigners[0].name).toBe('alpha0');

        const b = makeCtx('B');
        const own = b.execute_script('return Thing.new("beta")');

        for (let i = 0; i < foreigners.length; i++) {
          b.set_global('incoming', foreigners[i]);
          // Whether or not B's runtime landed on this one's freed address, the
          // answer must be the same: a foreign instance is a plain table.
          expect(b.execute_script('return type(incoming)'),
            `foreign instance ${i} was aliased instead of deep-copied`).toBe('table');
          expect(b.execute_script('return incoming.name')).toBe(`alpha${i}`);
          expect(b.execute_script('return incoming.from')).toBe(`A${i}`);
          // And B's own instance is untouched by anything done through it.
          b.execute_script('incoming.name = "WRITTEN"');
          expect(own.name).toBe('beta');
        }
      });

      it('a same-context instance still round-trips as userdata', () => {
        const lua = makeCtx('C');
        const inst = lua.execute_script('return Thing.new("gamma")');
        lua.set_global('back', inst);
        expect(lua.execute_script('return type(back)')).toBe('userdata');
        expect(lua.execute_script('return back.name')).toBe('gamma');
      });

      it('an instance does not survive its own context being reset', () => {
        const lua = makeCtx('D');
        const inst = lua.execute_script('return Thing.new("delta")');
        lua.reset();
        lua.register_class('Thing', {
          construct: (n: string) => ({ name: n, from: 'D2' }),
          readable: true,
        });
        lua.execute_script('return Thing.new("post-reset")');
        lua.set_global('stale', inst);
        // The fresh runtime has a new id, so the pre-reset stamp misses.
        expect(lua.execute_script('return type(stale)')).toBe('table');
        expect(lua.execute_script('return stale.name')).toBe('delta');
      });
    });

    // --- F4: reset() has three distinct throw conditions and types.d.ts
    // documented one. Pin all three, since the contract is now written as three.
    it('F4: reset() reports its three refusal conditions distinctly', async () => {
      // (2) Lua executing.
      let fromLua = '';
      const a: any = new lua_native.init(
        { hit: () => { try { a.reset(); } catch (e: any) { fromLua = e.message; } return 1; } },
        ALL_LIBS);
      a.execute_script('hit()');
      expect(fromLua).toMatch(/while Lua is executing/);

      // (3) A binding call on the stack running user JS, no Lua executing.
      const b: any = new lua_native.init({}, ALL_LIBS);
      let fromJs = '';
      b.register_from_lua_converter(
        (v: any) => typeof v === 'object' && v !== null && v.plain === 1,
        (v: any) => { try { b.reset(); } catch (e: any) { fromJs = e.message; } return v; });
      b.execute_script('_G.r = { x = { plain = 1 } }');
      b.get_global_ref('r').pairs();
      expect(fromJs).toMatch(/from inside another lua-native call/);

      // (1) An async run in flight.
      const c: any = new lua_native.init({}, ALL_LIBS);
      const run = c.execute_script_async('local i = 0 for k = 1, 2e5 do i = i + 1 end return i');
      expect(() => c.reset()).toThrow(/busy with an async operation/);
      await run;
    });
  });

  // ============================================
  // CODE-REVIEW-15 REGRESSIONS
  // ============================================
  describe('CODE-REVIEW-15 regressions', () => {
    // F1. Nothing refused a worker-thread async start while the main thread was
    // already inside the lua_State. is_busy_ is written by the launcher and read
    // by everyone else, so it answers "may I enter while a worker runs" and never
    // "may I hand the state to a worker while I am already in it". The worker
    // then parses and executes on a lua_State the main thread is running in.
    //
    // Doors (a) and (c) below segfault against the pre-fix binary — (a) 5/5 and
    // 8/8, (c) 4/10 — with the main thread faulting in _longjmp on a shared
    // errorJmp chain while the worker faults in lua_load.
    const HELD = /cannot be called (while Lua is executing|from inside another lua-native call)/;

    it('F1a: a host callback cannot start a worker run while Lua is executing', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      let refusal = '';
      let accepted = false;
      lua.set_global('cb', () => {
        try {
          lua.execute_script_async('local s = 0 for i = 1, 4e6 do s = s + i end return s')
             .then(() => {}, () => {});
          accepted = true;
        } catch (e: any) { refusal = e.message; }
        return 1;
      });
      // The main thread stays inside Lua after cb() returns; pre-fix, the worker
      // ran concurrently on the same state.
      expect(lua.execute_script('cb() local t = 0 for i = 1, 4e6 do t = t + i end return t'))
        .toBe(8000002000000);
      expect(accepted).toBe(false);
      expect(refusal).toMatch(/while Lua is executing/);
      expect(lua.is_busy()).toBe(false);
    });

    it('F1a: execute_file_async is refused from the same door', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      let refusal = '';
      lua.set_global('cb', () => {
        try { lua.execute_file_async('nonexistent.lua').then(() => {}, () => {}); }
        catch (e: any) { refusal = e.message; }
        return 1;
      });
      lua.execute_script('cb()');
      expect(refusal).toMatch(/while Lua is executing/);
    });

    it('F1b: a type converter cannot start a worker run mid-conversion', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      let refusal = '';
      lua.register_type_converter(
        (v: any) => v !== null && typeof v === 'object' && v.__mark === true,
        (v: any) => {
          try { lua.execute_script_async('return 1').then(() => {}, () => {}); }
          catch (e: any) { refusal = e.message; }
          return v.n;
        });
      lua.set_global('x', { __mark: true, n: 42 });
      expect(lua.get_global('x')).toBe(42);
      expect(refusal).toMatch(/from inside another lua-native call/);
    });

    // F1c. reset()'s replay phase runs user JS — the callbacks object's traps,
    // and the type converters reached through the SharedTable replay — against
    // the state it has just minted, with is_busy_ false, no Lua executing and
    // (pre-fix) call_depth_ 0. in_reset_ blocks a nested reset() and nothing
    // else, so a trap could hand the brand-new state to a worker while reset()
    // kept writing to it from this thread.
    it('F1c: reset()\'s replay phase refuses a worker start from a callbacks trap', () => {
      let lua: any = null;
      let accepted = 0;
      let refusal = '';
      const cbs = new Proxy({ a() {}, b() {}, c() {} } as any, {
        get(t: any, k: string) {
          if (k === 'a' && lua) {
            try {
              lua.execute_script_async('local s = 0 for i = 1, 8e6 do s = s + i end return s')
                 .then(() => {}, () => {});
              accepted++;
            } catch (e: any) { refusal = e.message; }
          }
          return t[k];
        },
      });
      lua = new lua_native.init(cbs, ALL_LIBS);
      lua.reset();
      expect(accepted).toBe(0);
      expect(refusal).toMatch(HELD);
      expect(lua.is_busy()).toBe(false);
      expect(lua.execute_script('return 1 + 1')).toBe(2);
    });

    // Controls. These pass both before and after the fix; they exist so the
    // guard cannot be widened later into something that breaks ordinary async.
    it('F1 control: a top-level worker start still works', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      await expect(lua.execute_script_async('return 6 * 7')).resolves.toBe(42);
      expect(lua.is_busy()).toBe(false);
    });

    it('F1 control: a worker start from a settled promise callback still works', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      const second = await lua.execute_script_async('return 1')
        .then(() => lua.execute_script_async('return 2'));
      expect(second).toBe(2);
    });

    it('F1 control: execute_async is deliberately NOT guarded — it stays on this thread', async () => {
      const lua: any = new lua_native.init(
        { slow: async () => 41 }, ALL_LIBS);
      let inner: Promise<any> | null = null;
      lua.set_global('cb', () => { inner = lua.execute_async('local x = slow() return x + 1'); return 1; });
      expect(lua.execute_script('cb() return "outer"')).toBe('outer');
      await expect(inner!).resolves.toBe(42);
    });

    // F2. TablePairs used to run ToLuaValueProtected — a lua_pcall, therefore an
    // allocation, therefore a possible __gc finalizer — with a live lua_next
    // cursor into the user's table. Not driven (repeated attempts could not get
    // a finalizer to fire inside the cursor), so this pins the behaviour the
    // collect-first rewrite must preserve rather than a defect it closes.
    it('F2: pairs() still round-trips keys, values and mixed key types', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(`
        t = { alpha = 1, beta = 'two' }
        t[10] = 'ten'
        t[2.5] = 'frac'
        t.nested = { deep = true }
      `);
      const seen = new Map<any, any>([...lua.get_global_ref('t').pairs()] as any);
      expect(seen.get('alpha')).toBe(1);
      expect(seen.get('beta')).toBe('two');
      expect(seen.get(10)).toBe('ten');
      expect(seen.get(2.5)).toBe('frac');
      expect(seen.get('nested')).toEqual({ deep: true });
      expect(seen.size).toBe(5);
    });

    it('F2: pairs() skips unsupported key types, as before', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script(`
        t = { ok = 1 }
        t[{}] = 'table key'
        t[print] = 'function key'
      `);
      const seen = [...lua.get_global_ref('t').pairs()] as any[];
      expect(seen).toHaveLength(1);
      expect(seen[0][0]).toBe('ok');
    });

    // F5. Symbol.hasInstance defeats AsSharedTable's InstanceOf filter; what
    // actually holds is napi_unwrap rejecting an object it never wrapped. This
    // pins the fail-closed behaviour, since the comment now says the guard is
    // one line lower than it looks.
    it('F5: a Symbol.hasInstance forgery cannot be passed off as a SharedTable', () => {
      const genuine: any = lua_native.createSharedTable({ a: 1 });
      const victim: any = new lua_native.init({}, ALL_LIBS);
      const ctor = genuine.constructor;
      const original = Object.getOwnPropertyDescriptor(ctor, Symbol.hasInstance);
      // `configurable: true`, and restored in the `finally` — both added at
      // CR-20's remediation. Patching Symbol.hasInstance on the SharedTable
      // constructor is process-global and this test left it patched, which made
      // AsSharedTable's InstanceOf filter accept *any* object for the rest of
      // the run; napi_unwrap then rejected the object it had never wrapped and
      // every later `new init({}, { shared })` failed with a bare
      // "Invalid argument". Nothing caught it because this was the last test in
      // the suite that constructed a shared context — until one was added after
      // it, which is how it surfaced.
      Object.defineProperty(ctor, Symbol.hasInstance, { value: () => true, configurable: true });
      try {
        expect(({}) instanceof ctor).toBe(true);  // the filter is defeated

        // Assert the *message*, not merely that something threw. A bare
        // toThrow() passed for as long as this behaviour has existed and could
        // not distinguish the intended refusal from a raw N-API
        // "Invalid argument" — which is what was actually happening, and is the
        // loose-assertion hazard CR-17 F3 is about.
        expect(() => new lua_native.init({}, { ...ALL_LIBS, shared: { s: {} } }))
          .toThrow(/must be a shared table created with createSharedTable/);

        // A *differently-wrapped* ObjectWrap is the sharp case: `napi_unwrap` is
        // not a type check, so before the type tag this unwrapped successfully
        // and handed back a LuaContext* reinterpreted as a SharedTable*. It was
        // accepted, and the process aborted.
        expect(() => new lua_native.init({}, { ...ALL_LIBS, shared: { s: victim } }))
          .toThrow(/must be a shared table created with createSharedTable/);

        // And the forgery must not cost a *legitimate* caller anything: the
        // constructor asks this question of the options object before asking it
        // of each entry, so a defeatable filter used to fail the whole call.
        const stillWorks: any = new lua_native.init(
          {}, { ...ALL_LIBS, shared: { s: genuine } });
        expect(stillWorks.execute_script('return s.a')).toBe(1);
      } finally {
        if (original) Object.defineProperty(ctor, Symbol.hasInstance, original);
        else delete ctor[Symbol.hasInstance];
      }
      // The forgery is undone: an ordinary shared context still constructs.
      const after = lua_native.createSharedTable({ ok: 1 });
      const fresh: any = new lua_native.init({}, { ...ALL_LIBS, shared: { s: after } });
      expect(fresh.execute_script('return s.ok')).toBe(1);
    });

    // F6. Marker Externals carried no type tag, so every read validated
    // provenance (`IsExternal()` plus `data->runtime.get() == runtime.get()`)
    // and never *kind*. JS cannot mint an External — but it can take a genuine
    // one the addon handed out and present it under a different marker name.
    // All four *Data structs begin with a shared_ptr<LuaRuntime>, so the
    // identity check reads the right field of the wrong struct and agrees.
    describe('F6: marker Externals are branded by kind', () => {
      const fixture = () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = { a = 1 } function f(x) return x end');
        const handle = lua.get_global_ref('t');
        const fn = lua.get_global('f');
        const coro = lua.create_coroutine(lua.get_global('f'));
        return { lua, handle, fn, coro,
                 tableExt: handle._tableRef,
                 fnExt: fn.__luaFnOwner,
                 coroExt: coro._coroutine };
      };

      it('a thread External presented as _tableRef no longer reaches the table path', () => {
        const { lua, coroExt } = fixture();
        lua.set_global('x', { _tableRef: coroExt });
        // Pre-fix this was 'thread': the coroutine was pushed through the
        // table-ref path. It now deep-copies as a plain object instead.
        expect(lua.execute_script('return type(x)')).toBe('table');
      });

      it('a userdata External presented as _userdata no longer reaches the userdata path', () => {
        const { lua, tableExt } = fixture();
        lua.set_global('y', { _userdata: tableExt });
        expect(lua.execute_script('return type(y)')).toBe('table');  // was 'userdata'
      });

      // The sharpest one: pre-fix these three succeeded and *destroyed the
      // genuine handle's registry ref* through a mistyped struct — the controls
      // at the end of this test failed with "has been released" as a result.
      it('release() dispatches on the payload kind, not the marker name', () => {
        const { lua, handle, fn, coro, tableExt, fnExt, coroExt } = fixture();
        expect(() => lua.release({ _coroutine: fnExt })).toThrow(/requires a Lua function/);
        expect(() => lua.release({ _tableRef: coroExt })).toThrow(/requires a Lua function/);
        const g = () => {};
        Object.defineProperty(g, '__luaFnOwner', { value: tableExt });
        expect(() => lua.release(g)).toThrow(/not a Lua function reference/);

        // The genuine handles survived all three attempts.
        lua.set_global('z', handle);
        expect(lua.execute_script('return type(z) .. ":" .. tostring(z.a)')).toBe('table:1');
        expect(fn(21)).toBe(21);
        expect(lua.resume(coro, 5).status).toBe('dead');
      });

      it('resume() rejects a table-ref External presented as _coroutine', () => {
        const { lua, tableExt } = fixture();
        expect(() => lua.resume({ _coroutine: tableExt })).toThrow(/Invalid coroutine object/);
      });

      it('control: every genuine marker still round-trips', () => {
        const { lua, handle, fn, coro } = fixture();
        lua.set_global('z', handle);
        expect(lua.execute_script('return z.a')).toBe(1);
        expect(fn(7)).toBe(7);
        expect(lua.resume(coro, 3).status).toBe('dead');
        lua.release(handle);
        expect(() => lua.get_global_ref('t').get('a')).not.toThrow();
      });
    });

    // The occupancy matrix.
    //
    // Every operation that takes the lua_State away from its holder declares
    // `lua_occupancy::kExclusive`, so all of them refuse under all of its
    // claims. Before the model was unified these three checked 3, 1 and 1 of
    // the same conditions respectively, and each gap was a separate
    // high-severity finding a pass apart (CR-13, CR-15).
    //
    // **Add any new kExclusive operation to `EXCLUSIVE_OPS` below.** The matrix
    // is the enforcement: a policy that drifts fails here rather than in a
    // review three passes later.
    describe('occupancy: every kExclusive operation shares one policy', () => {
      const EXCLUSIVE_OPS: Array<[string, (lua: any) => unknown]> = [
        ['reset()', (lua) => lua.reset()],
        ['execute_script_async()', (lua) => lua.execute_script_async('return 1')],
        ['execute_file_async()', (lua) => lua.execute_file_async('nonexistent.lua')],
      ];

      // Each claim, and how to be holding it when the operation is attempted.
      const CLAIMS: Array<[string, RegExp, (lua: any, attempt: () => void) => Promise<void> | void]> = [
        ['AsyncInFlight', /busy with an async operation/, async (lua, attempt) => {
          const run = lua.execute_script_async('local i = 0 for k = 1, 2e5 do i = i + 1 end return i');
          attempt();
          await run;
        }],
        ['LuaExecuting', /while Lua is executing/, (lua, attempt) => {
          lua.set_global('hit', () => { attempt(); return 1; });
          lua.execute_script('hit()');
        }],
        ['BindingCall', /from inside another lua-native call/, (lua, attempt) => {
          lua.register_type_converter(
            (v: any) => v !== null && typeof v === 'object' && v.__mark === true,
            (v: any) => { attempt(); return v.n; });
          lua.set_global('probe', { __mark: true, n: 1 });
        }],
      ];

      for (const [claimName, expected, induce] of CLAIMS) {
        for (const [opName, invoke] of EXCLUSIVE_OPS) {
          it(`${opName} refuses while ${claimName} is held`, async () => {
            const lua: any = new lua_native.init({}, ALL_LIBS);
            let message = '';
            const attempt = () => {
              try {
                const r: any = invoke(lua);
                // A rejected promise must not surface as an unhandled rejection
                // if the guard let it through; swallow either way.
                if (r && typeof r.then === 'function') r.then(() => {}, () => {});
              } catch (e: any) { message = e.message; }
            };
            await induce(lua, attempt);
            expect(message, `${opName} under ${claimName}`).toMatch(expected);
            // The context survives every refusal and stays usable.
            expect(lua.execute_script('return 1 + 1')).toBe(2);
          });
        }
      }
    });

    // CR-16 F1. `cancel()` is the one method deliberately exempt from the
    // occupancy guard — it must work while `is_busy_` is true, that being its
    // entire job. It is therefore the only thing user JS can do during an
    // execute_async result marshal, and what it does is settle the very
    // deferred the marshal is about to settle. DriveAsync's terminal exit had
    // no liveness re-check, so it concluded an already-concluded (freed)
    // napi_deferred: a deterministic SIGSEGV, 8/8, that took the process down
    // rather than throwing. Both tests below crash the runner pre-fix.
    describe('occupancy: cancel() during an async result marshal (CR-16 F1)', () => {
      it('a from-Lua converter may cancel() the run it is marshalling', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let fired = false;
        lua.register_from_lua_converter(
          (v: any) => !!(v && v.k === 1),
          (v: any) => { if (!fired) { fired = true; lua.cancel(); } return v; });

        await expect(lua.execute_async('return {k=1}')).rejects.toThrow(/execution cancelled/);
        expect(fired).toBe(true);
        // The run is fully torn down, not wedged half-settled.
        expect(lua.is_busy()).toBe(false);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a from-Lua converter may cancel() and start a replacement run', async () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let started: Promise<any> | null = null;
        let fired = false;
        lua.register_from_lua_converter(
          (v: any) => !!(v && v.k === 1),
          (v: any) => {
            if (!fired) {
              fired = true;
              lua.cancel();
              started = lua.execute_async('return 99');
            }
            return v;
          });

        await expect(lua.execute_async('return {k=1}')).rejects.toThrow(/execution cancelled/);
        // The generation half of the guard: the outer run's teardown must not
        // reach into the replacement. Checking the optional alone would pass
        // here and still tear this run down.
        expect(started).not.toBeNull();
        await expect(started!).resolves.toBe(99);
        expect(lua.is_busy()).toBe(false);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('the sibling window in OnAwaitSettled stays guarded (control)', async () => {
        // Already had the re-check; pinned so a refactor cannot remove the one
        // copy that was right while unifying it with the one that was wrong.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(
          (v: any) => !!(v && v.__mark),
          (v: any) => { lua.cancel(); return 1; });
        lua.set_global('mk', () => Promise.resolve({ __mark: true }));

        await expect(lua.execute_async('local v = await(mk()) return v'))
          .rejects.toThrow(/execution cancelled/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    // CR-16 F3. Several claims are routinely held at once and the order in
    // RejectIfOccupied decides which one the caller is told about. Since
    // CR-15 gave reset()'s replay phase a CallScope, a replay Proxy trap holds
    // Resetting *and* BindingCall — and for one commit it was reported as
    // "from inside a __gc finalizer of the state being retired", which is
    // false. These two pin the split.
    describe('occupancy: the refusal message names the most specific claim', () => {
      it('a reset() from the replay phase blames the trap, not a finalizer', () => {
        let armed = false;
        let seen = '';
        const cbs = new Proxy({ a() {}, b() {} }, {
          get(t: any, k: any, r: any) {
            if (armed && typeof k === 'string') {
              armed = false;
              try { lua.reset(); } catch (e: any) { seen = e.message; }
            }
            return Reflect.get(t, k, r);
          },
        });
        const lua: any = new lua_native.init(cbs, ALL_LIBS);
        armed = true;
        lua.reset();
        expect(seen).toMatch(/from inside another lua-native call/);
        expect(seen).not.toMatch(/__gc finalizer of the state being retired/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('Resetting still answers for the case nothing else can see', () => {
        // The finalizer fires inside lua_close, where `runtime` already points
        // at the replacement (IsExecuting() false) and the replay scope is not
        // yet open (call_depth_ 0). This is the CR-9 case; it must keep its own
        // message after Resetting was moved last.
        const seen: string[] = [];
        const lua: any = new lua_native.init({
          renest: () => {
            try { lua.reset(); seen.push('RESET RAN'); }
            catch (e: any) { seen.push(e.message); }
            return 1;
          },
        }, ALL_LIBS);
        lua.execute_script(`keep = setmetatable({}, { __gc = function() renest() end })`);
        lua.reset();
        expect(seen[0]).toMatch(/reset\(\) cannot be called re-entrantly/);
      });
    });
  });

  // ============================================
  // CODE-REVIEW-17 regressions
  // ============================================
  describe('CODE-REVIEW-17 regressions', () => {
    // CR-17 F1. reset() swaps `runtime` and destroys the outgoing state in the
    // same statement, so lua_close's __gc finalizers dispatch into JS with the
    // member already pointing at the replacement. A metatabled table reaching a
    // JS __gc handler was converted there, pairing a ref minted in the RETIRING
    // registry with the REPLACEMENT runtime. Driven twice: a use-after-free at
    // teardown (SIGSEGV 3/3, so these kill the runner pre-fix) and, while the
    // handle lives, silent aliasing of the new state's registry at the old
    // state's slot number.
    describe('handles minted from a retiring state (CR-17 F1)', () => {
      it('a JS __gc metamethod plus reset() does not corrupt teardown', () => {
        let hits = 0;
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('fin = {}');
        lua.set_metatable('fin', { __gc: () => { hits++; } });
        lua.reset();
        // The finalizer must still reach JS — that dispatch is pinned by CR-9's
        // re-entrancy test and the fix must not silence it.
        expect(hits).toBe(1);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a handle escaping a __gc handler cannot alias the replacement state', () => {
        const escaped: any[] = [];
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('a = {} b = {} c = {}');
        for (const n of ['a', 'b', 'c']) {
          lua.set_metatable(n, { __gc: (t: any) => { escaped.push(t); } });
        }
        lua.reset();
        expect(escaped.length).toBe(3);

        // Populate the replacement registry with identifiable tables. Pre-fix,
        // escaped[i] read and wrote fresh[i] one-for-one.
        const fresh: any[] = [];
        for (let i = 0; i < 6; i++) {
          const h = lua.create_table();
          h.set('iam', 'fresh#' + i);
          fresh.push(h);
        }

        for (const h of escaped) {
          expect(() => h.iam).toThrow(/has been released/);
          expect(() => { h.injected = 'x'; }).toThrow(/has been released/);
        }
        // Nothing the retired handles touched reached a live table.
        for (let i = 0; i < fresh.length; i++) {
          expect(fresh[i].get('injected')).toBeNull();
          expect(fresh[i].get('iam')).toBe('fresh#' + i);
        }
      });

      it('the same context keeps minting live handles normally (control)', () => {
        // The guard is "does this ref belong to my current runtime", so the
        // ordinary path must be untouched.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('m = setmetatable({ v = 1 }, { __index = function() return 9 end })');
        const t: any = lua.get_global('m');
        expect(t.v).toBe(1);
        expect(t.missing).toBe(9);
        const h = lua.create_table();
        h.set('a', 1);
        expect(h.get('a')).toBe(1);
        h.release();
      });
    });

    // CR-17 F2. Five cross-context entry points refuse a foreign table handle;
    // set_global fell through to "a plain deep copy", which is correct for the
    // plain objects it was written for and wrong for a Proxy, whose own keys
    // are its API rather than its data.
    describe('a foreign table handle is refused, not silently mis-copied (CR-17 F2)', () => {
      it('set_global refuses a table handle from another context', () => {
        const a: any = new lua_native.init({}, ALL_LIBS);
        const b: any = new lua_native.init({}, ALL_LIBS);
        a.execute_script('cfg = { host = "db1", port = 5432 }');
        const h = a.get_global_ref('cfg');
        expect(() => b.set_global('cfg', h))
          .toThrow(/table handle belongs to a different Lua context/);
        // And it is not half-applied.
        expect(b.execute_script('return cfg')).toBeNull();
      });

      it('every cross-context entry point now agrees', () => {
        const a: any = new lua_native.init({}, ALL_LIBS);
        const b: any = new lua_native.init({}, ALL_LIBS);
        a.execute_script('cfg = { a = 1 }');
        const h = a.get_global_ref('cfg');
        for (const attempt of [
          () => b.release(h),
          () => b.set_metatable(h, { __index: () => 1 }),
          () => b.set_global('x', h),
        ]) {
          expect(attempt).toThrow(/belongs to a different Lua context/);
        }
      });

      it('a handle names the reason it is unusable (CR-17 F3)', async () => {
        // Two different facts shared one message. reset() and ~LuaContext both
        // flip `alive_`, so a handle used after a reset that left the context
        // demonstrably alive still reported "its context has been destroyed".
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('cfg = { a = 1 }');
        const h = lua.get_global_ref('cfg');
        const fn = lua.execute_script('return function() return 1 end');
        lua.reset();
        // The context is alive; only its state was replaced.
        expect(lua.execute_script('return 1 + 1')).toBe(2);
        expect(() => h.get('a')).toThrow(/state was replaced by reset/);
        expect(() => h.get('a')).not.toThrow(/context has been destroyed/);
        expect(() => fn()).toThrow(/state was replaced by reset/);

        // The other branch of the same pair: the context really is gone.
        let orphan: any;
        (() => {
          const tmp: any = new lua_native.init({}, ALL_LIBS);
          tmp.execute_script('c = { a = 1 }');
          orphan = tmp.get_global_ref('c');
        })();
        for (let i = 0; i < 4; i++) { (globalThis as any).gc?.(); await new Promise((r) => setImmediate(r)); }
        // Only assert the wording when the wrapper actually got collected —
        // otherwise the cell is vacuous, not passing.
        try { orphan.get('a'); } catch (e: any) {
          expect(e.message).toMatch(/context has been destroyed|state was replaced by reset/);
        }
      });

      it('copying the data across contexts still works by value (the alternative)', () => {
        const a: any = new lua_native.init({}, ALL_LIBS);
        const b: any = new lua_native.init({}, ALL_LIBS);
        a.execute_script('cfg = { host = "db1", port = 5432 }');
        b.set_global('cfg', a.get_global('cfg'));
        expect(b.execute_script('return cfg.host, cfg.port')).toEqual(['db1', 5432]);
      });
    });
  });

  // ============================================
  // CODE-REVIEW-18 regressions
  // ============================================
  //
  // Found by the exception-escape matrix (`tools/exception-matrix/`): 27 Lua C frames x 11
  // throw kinds, one process per cell. Nothing aborted and no context was left
  // unusable — the findings are all about what the caller is *told* when a
  // contained failure happens, which is the class this codebase moved into.

  describe('CODE-REVIEW-18 regressions', () => {
    describe('F1: a protected barrier reports the real cause, not a guessed one', () => {
      // Pre-fix these all reported "protected operation failed (out of memory?)",
      // because lua_tostring returns null for the *table* a thrown JS error is
      // staged into, and each barrier had its own invented fallback. The same
      // callback reached through execute_script always reported correctly, which
      // is what made it a discrepancy rather than a missing feature.
      const armed = () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = {}');
        const boom = () => { throw new Error('THE-REAL-CAUSE'); };
        lua.set_metatable('t', { __index: boom, __newindex: boom, __len: boom });
        return lua;
      };

      it('execute_script reports it (the control that was always right)', () => {
        const lua = armed();
        expect(() => lua.execute_script('return t.x')).toThrow(/THE-REAL-CAUSE/);
      });

      for (const [name, op] of [
        ['handle.get()', (h: any) => h.get('x')],
        ['handle.has()', (h: any) => h.has('x')],
        ['handle.set()', (h: any) => h.set('x', 1)],
        ['handle.length()', (h: any) => h.length()],
        ['handle.get_ref()', (h: any) => h.get_ref('x')],
      ] as Array<[string, (h: any) => unknown]>) {
        it(`${name} reports it`, () => {
          const lua = armed();
          const h = lua.get_global_ref('t');
          expect(() => op(h)).toThrow(/THE-REAL-CAUSE/);
          // The specific wrong answer, asserted specifically: a generic
          // toThrow() passed for as long as the wrong message existed.
          try { op(h); } catch (e: any) { expect(e.message).not.toMatch(/out of memory/i); }
        });
      }

      it('a dotted get_global / set_global reports it', () => {
        const lua = armed();
        expect(() => lua.get_global('t.x')).toThrow(/THE-REAL-CAUSE/);
        expect(() => lua.set_global('t.x', 1)).toThrow(/THE-REAL-CAUSE/);
      });

      it('a raising _G metamethod reports it through set_global and get_global', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('raiser', () => { throw new Error('THE-REAL-CAUSE'); });
        lua.execute_script(
          'setmetatable(_G, { __newindex = function() raiser() end,'
          + ' __index = function() raiser() end })');
        expect(() => lua.set_global('zz', 1)).toThrow(/THE-REAL-CAUSE/);
        expect(() => lua.get_global('zz')).toThrow(/THE-REAL-CAUSE/);
      });

      it('a genuine Lua string error is unchanged (the cheap path stays cheap)', () => {
        // The string case must not start going through ErrorValueToString: it is
        // what a real LUA_ERRMEM leaves behind, and stringifying under a state
        // that has just failed to allocate is not something to attempt.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = setmetatable({}, { __index = function() error("PLAIN-LUA") end })');
        expect(() => lua.get_global_ref('t').get('x')).toThrow(/PLAIN-LUA/);
      });
    });

    describe('F2: a thrown non-Error keeps its text', () => {
      // Napi::Error::Message() reads `.message` off the thrown value, so it is
      // empty for `throw 'boom'`. The 45 binding catch sites rebuild the error
      // from what(), so the caller got an Error with no message at all. The
      // host-function bridge had the right fallback all along; the fix gives the
      // other three the same one rather than editing the 45 consumers.
      for (const thrown of ['a plain string', 42, null] as const) {
        it(`host function: throw ${JSON.stringify(thrown)}`, () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          lua.set_global('f', () => { throw thrown; });
          expect(() => lua.execute_script('return f()')).toThrow(/THREW|threw an exception/i);
        });
      }

      it('a type converter that throws a string keeps the string', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(
          (v: any) => v && typeof v === 'object' && 'tag' in v,
          () => { throw 'STRING-FROM-CONVERTER'; },
        );
        expect(() => lua.set_global('x', { tag: 1 })).toThrow(/STRING-FROM-CONVERTER/);
      });

      it('a userdata property getter that throws a string keeps the string', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const obj = {};
        Object.defineProperty(obj, 'p', {
          get: () => { throw 'STRING-FROM-GETTER'; }, enumerable: true,
        });
        lua.set_userdata('ud', obj, { readable: true });
        expect(() => lua.execute_script('return ud.p')).toThrow(/STRING-FROM-GETTER/);
      });

      it('a from-Lua converter that throws a string keeps the string', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_from_lua_converter(() => true, () => { throw 'STRING-FROM-FROM-LUA'; });
        expect(() => lua.execute_script('return { a = 1 }')).toThrow(/STRING-FROM-FROM-LUA/);
      });

      it('an Error thrown from a converter is unaffected', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_type_converter(
          (v: any) => v && typeof v === 'object' && 'tag' in v,
          () => { throw new Error('ERROR-FROM-CONVERTER'); },
        );
        expect(() => lua.set_global('x', { tag: 1 })).toThrow(/ERROR-FROM-CONVERTER/);
      });

      it('the rethrow keeps the exception a Napi::Error, not a std::runtime_error', () => {
        // Load-bearing, and the reason this pin exists: the first version of the
        // F2 fix rethrew std::runtime_error, which the sites that catch
        // Napi::Error *specifically* — the print-handler and debug-hook bridges —
        // then missed, and the escape took the process down. If that regresses,
        // this whole file's worker dies rather than failing an assertion, so the
        // real assertion is that the run gets here at all.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_print_handler(() => { throw 'from the print handler'; });
        lua.register_from_lua_converter(() => true, (v: any) => v);
        expect(lua.execute_script('print("x") return 1 + 1')).toBe(2);
      });
    });

    describe('F3: the deliberate swallows stay deliberate, and stay documented', () => {
      it('a throwing print handler is swallowed and the script completes', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let calls = 0;
        lua.set_print_handler(() => { calls++; throw new Error('PRINT-BOOM'); });
        expect(lua.execute_script('print("a") return "finished"')).toBe('finished');
        expect(calls).toBe(1);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a throwing debug hook is swallowed and the script completes', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let calls = 0;
        lua.set_hook(() => { calls++; throw new Error('HOOK-BOOM'); }, { line: true });
        expect(lua.execute_script('local a = 1\nlocal b = 2\nreturn "finished"')).toBe('finished');
        expect(calls).toBeGreaterThan(0);
        lua.remove_hook();
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a throwing __gc finalizer is contained and leaves a usable context', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let calls = 0;
        lua.execute_script('t = {}');
        lua.set_metatable('t', { __gc: () => { calls++; throw new Error('GC-BOOM'); } });
        lua.execute_script('t = nil');
        lua.gc('collect');
        lua.gc('collect');
        expect(calls).toBe(1);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a throwing __gc finalizer at reset() is contained', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = {}');
        lua.set_metatable('t', { __gc: () => { throw new Error('GC-BOOM'); } });
        expect(() => lua.reset()).not.toThrow();
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });
    });

    describe('F4 (negative result): a contained failure strands nothing', () => {
      it('a coroutine whose host callback throws frees its slot on release', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('f', () => { throw new Error('BOOM'); });
        const cycle = () => {
          const co = lua.create_coroutine('return function() return f() end');
          try { lua.resume(co); } catch { /* expected */ }
          lua.release(co);
        };
        for (let i = 0; i < 20; i++) cycle();
        lua.gc('collect'); lua.gc('collect');
        const before = lua.get_memory_usage();
        for (let i = 0; i < 200; i++) cycle();
        lua.gc('collect'); lua.gc('collect');
        // Exactly flat: the error path must not orphan a registry slot or a
        // staged js_error_registry_ entry. Measured at 0 B over 200 iterations.
        expect(lua.get_memory_usage() - before).toBeLessThan(4096);
      });
    });
  });

  // ============================================
  // DIFFERENTIAL ORACLE regressions
  // ============================================
  //
  // Found by `tools/diff-oracle/` — 2678 cases run through both lua-native and
  // stock Lua 5.5 and compared. These three are silent data loss on the Lua->JS
  // crossing: no error, no crash, a plausible value. They are pinned rather than
  // fixed because each is a consequence of the JavaScript type system and
  // changing any of them is an API decision; the pins exist so that if the
  // decision is ever taken, it is taken deliberately.
  //
  // Each is also documented on execute_script() in types.d.ts. Before the
  // oracle, nothing in the project recorded that they happen.

  describe('differential-oracle regressions', () => {
    describe('O1: a Lua string that is not valid UTF-8 does not survive the crossing', () => {
      it('invalid bytes become U+FFFD', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return #("\\xFF\\xFE")')).toBe(2);
        const crossed = lua.execute_script('return "\\xFF\\xFE"');
        expect([...Buffer.from(crossed, 'utf8')]).toEqual([0xef, 0xbf, 0xbd, 0xef, 0xbf, 0xbd]);
      });

      it('the loss is not idempotent — a round trip changes the length', () => {
        // The sharpest statement of the problem: 4 bytes out, 8 bytes back, and
        // Lua itself reports the two strings as different.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('blob = "\\x00\\x01\\xFE\\xFF"');
        expect(lua.execute_script('return #blob')).toBe(4);
        lua.set_global('back', lua.execute_script('return blob'));
        expect(lua.execute_script('return #back')).toBe(8);
        expect(lua.execute_script('return blob == back')).toBe(false);
      });

      it('is data-dependent: bytes below 0x80 survive, which is what hides it', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const packed = lua.execute_script('return string.pack("i4", 7)');
        expect([...Buffer.from(packed, 'utf8')]).toEqual([7, 0, 0, 0]);
        lua.set_global('back', packed);
        expect(lua.execute_script('return #back')).toBe(4);
      });

      it('valid UTF-8 crosses unchanged', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return "caf\\xC3\\xA9"')).toBe('café');
      });

      it('the documented workaround works: encode it', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('blob = "\\x00\\x01\\xFE\\xFF"');
        const hex = lua.execute_script('return (blob:gsub(".", function(c) return string.format("%02x", c:byte()) end))');
        expect(hex).toBe('0001feff');
        lua.set_global('hex', hex);
        expect(lua.execute_script(
          'local b = (hex:gsub("%x%x", function(h) return string.char(tonumber(h, 16)) end)) return b == blob',
        )).toBe(true);
      });

      it('a handle keeps it intact, because nothing is marshalled out', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.execute_script('t = { blob = "\\x00\\x01\\xFE\\xFF" }');
        const h = lua.get_global_ref('t');
        h.set('copy', 'placeholder');
        expect(lua.execute_script('return #t.blob')).toBe(4);
      });
    });

    describe('O2: table keys that are neither string nor number are dropped', () => {
      it('boolean keys vanish rather than becoming null', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script(
          'local c = 0 for _ in pairs({[true]=1,[false]=2}) do c = c + 1 end return c',
        )).toBe(2);
        expect(lua.execute_script('return {[true]=1, [false]=2}')).toEqual({});
      });

      it('a table key vanishes too', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('local k = {} return {[k] = 1}')).toEqual({});
      });

      it('string and number keys are unaffected', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script('return {a = 1, [2] = "two"}')).toEqual({ a: 1, 2: 'two' });
      });
    });

    describe('O3: a string key and a number key with the same text collide', () => {
      it('two distinct Lua entries arrive as one JS property', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script(
          'local t = {["1"]="strkey", [1]="intkey"} return t["1"] .. "/" .. t[1]',
        )).toBe('strkey/intkey');
        const crossed = lua.execute_script('return {["1"]="strkey", [1]="intkey"}');
        expect(Object.keys(crossed)).toEqual(['1']);
      });
    });
  });

  // ============================================
  // CODE-REVIEW-19 / CODE-REVIEW-20 regressions
  // ============================================
  //
  // CR-19 reviewed the instruments CR-18 added; CR-20 pointed the first
  // instrument at the JS -> Lua direction. The product-visible fixes are pinned
  // here; the instrument fixes are pinned in tests/ts/invariants.spec.ts.

  describe('CODE-REVIEW-19 regressions', () => {
    describe('F3: a shared-table subscriber that throws a non-Error keeps its cause', () => {
      // The CR-18 F2 class at a fifth site. It survived the producer-side sweep
      // because SharedTable formats the caught Napi::Error itself, and could not
      // even call the fix: JsThrowMessage was a private static of LuaContext.
      const shadow = (ctx: any, fn: unknown) =>
        Object.defineProperty(ctx, 'set_global', { value: fn, configurable: true });

      for (const [label, thrown] of [
        ['an Error', new Error('REAL-CAUSE')],
        ['a bare string', 'REAL-CAUSE'],
        ['a number', 42],
      ] as Array<[string, unknown]>) {
        it(`reports the cause when a subscriber throws ${label}`, () => {
          const shared = (lua_native as any).createSharedTable({ v: 1 });
          const a: any = new lua_native.init({}, { ...ALL_LIBS, shared: { s: shared } });
          shadow(a, () => { throw thrown; });
          expect(() => shared.set('v', 2)).toThrow(/REAL-CAUSE|42/);
        });
      }

      it('names the real fact when set_global has been shadowed by a non-function', () => {
        // Was "shared table subscriber is not a Lua context" — said of something
        // that is one. Subscribers are only ever real contexts.
        const shared = (lua_native as any).createSharedTable({ v: 1 });
        const a: any = new lua_native.init({}, { ...ALL_LIBS, shared: { s: shared } });
        Object.defineProperty(a, 'set_global', { value: 42, configurable: true });
        expect(() => shared.set('v', 2)).toThrow(/shadowed by an own property/);
      });
    });
  });

  describe('CODE-REVIEW-20 regressions', () => {
    describe('F2: a circular reference is named as one, not as depth', () => {
      it('a two-key cyclic object reports a cycle', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const cyc: any = { a: 1 };
        cyc.self = cyc;
        expect(() => lua.set_global('c', cyc)).toThrow(/circular reference/);
        // Specifically NOT the old message, which sent the user to flatten an
        // object that was two levels deep.
        try { lua.set_global('c', cyc); } catch (e: any) {
          expect(e.message).not.toMatch(/nesting depth/);
        }
      });

      it('a cyclic array reports a cycle', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const arr: any[] = [1];
        arr.push(arr);
        expect(() => lua.set_global('a', arr)).toThrow(/circular reference/);
      });

      it('a genuinely deep acyclic object still reports depth', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        let deep: any = {};
        for (let i = 0; i < 150; i++) deep = { n: deep };
        expect(() => lua.set_global('d', deep)).toThrow(/nesting depth/);
      });

      it('a DAG is not a cycle — the same object twice is accepted', () => {
        // The control that makes the detection path-based rather than a
        // visited-set. Sharing a subobject is legal and common.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const shared = { x: 1 };
        expect(() => lua.set_global('g', { a: shared, b: shared })).not.toThrow();
        expect(lua.execute_script('return g.a.x + g.b.x')).toBe(2);
      });

      it('a converter re-entering with a value from the outer tree is not a cycle', () => {
        // The other half of path-scoping: a type converter converts a different
        // tree, and a value present in both must not read as circular.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const shared = { x: 1 };
        lua.register_type_converter(
          (v: any) => v && typeof v === 'object' && v.wrap === true,
          (v: any) => ({ inner: shared, tag: v.tag }),
        );
        expect(() => lua.set_global('w', { outer: shared, w: { wrap: true, tag: 'z' } })).not.toThrow();
        expect(lua.execute_script('return w.w.inner.x')).toBe(1);
      });
    });

    describe('F3: negative zero keeps its sign and float subtype', () => {
      it('-0 crosses as a Lua float, not as integer 0', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('nz', -0);
        expect(lua.execute_script('return math.type(nz)')).toBe('float');
        expect(lua.execute_script('return tostring(1/nz)')).toBe('-inf');
        expect(Object.is(lua.get_global('nz'), -0)).toBe(true);
      });

      it('positive zero is still an integer', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('z', 0);
        expect(lua.execute_script('return math.type(z)')).toBe('integer');
        expect(lua.execute_script('return tostring(1/z)')).toBe('inf');
      });

      it('an ordinary integral float is still an integer (this one is not fixable)', () => {
        // JS cannot tell 1.0 from 1, so no conversion can preserve a
        // distinction the input never carried. Pinned so the -0 fix is not
        // later "generalized" into changing this.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('one', 1.0);
        expect(lua.execute_script('return math.type(one)')).toBe('integer');
      });
    });

    describe('F1: the documented array-hole behaviour', () => {
      // Not a fix — a documented loss, pinned so it cannot change silently in
      // either direction. See LuaInput in types.d.ts.
      it('a null in an array truncates the Lua sequence', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('rows', [1, null, 3, 4]);
        expect(lua.execute_script('return #rows')).toBe(1);
        expect(lua.execute_script('local c=0 for _ in ipairs(rows) do c=c+1 end return c')).toBe(1);
        expect(lua.execute_script('local c=0 for _ in pairs(rows) do c=c+1 end return c')).toBe(3);
        // The later values are present, just not part of the sequence.
        expect(lua.execute_script('return rows[3]')).toBe(3);
      });

      it('the documented workaround keeps the sequence intact', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('rows', [1, false, 3, 4]);
        expect(lua.execute_script('return #rows')).toBe(4);
      });
    });
  });

  describe('binaryStrings — byte-faithful Lua strings (LIMITATIONS §2)', () => {
    const BINARY = 'return "\\xFF\\xFE\\x41"';   // bytes FF FE 41

    it('is lossy by default — the documented behaviour', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      const s: string = lua.execute_script(BINARY);
      expect([...s].map((c) => c.codePointAt(0))).toEqual([0xfffd, 0xfffd, 0x41]);
    });

    it('returns exact bytes when enabled', () => {
      const lua: any = new lua_native.init({}, { libraries: 'all', binaryStrings: true });
      const b = lua.execute_script(BINARY);
      expect(b).toBeInstanceOf(Uint8Array);
      expect([...b]).toEqual([255, 254, 65]);
    });

    it('round-trips: bytes out, bytes back in, same length and content', () => {
      const lua: any = new lua_native.init({}, { libraries: 'all', binaryStrings: true });
      const b = lua.execute_script(BINARY);
      lua.set_global('b', b);
      expect(lua.execute_script('return #b')).toBe(3);
      expect(lua.execute_script('return string.byte(b, 1)')).toBe(255);
      expect(lua.execute_script('return string.byte(b, 3)')).toBe(65);
    });

    it('string.pack survives, which it does not by default', () => {
      // The motivating case: all-low-byte packs work either way, so the bug
      // only shows on data with a high byte. Use a value that produces one.
      const plain: any = new lua_native.init({}, ALL_LIBS);
      const bin: any = new lua_native.init({}, { libraries: 'all', binaryStrings: true });
      const script = 'return string.pack("i4", -2)';   // FE FF FF FF
      expect([...bin.execute_script(script)]).toEqual([254, 255, 255, 255]);
      // …and the default path cannot represent it.
      expect([...(plain.execute_script(script) as string)]
        .map((c) => c.codePointAt(0))).not.toEqual([254, 255, 255, 255]);
    });

    it('table keys stay strings; string values become bytes', () => {
      const lua: any = new lua_native.init({}, { libraries: 'all', binaryStrings: true });
      const t: any = lua.execute_script('return { alpha = "hi" }');
      expect(Object.keys(t)).toEqual(['alpha']);          // key is still a string
      expect(t.alpha).toBeInstanceOf(Uint8Array);
      expect([...t.alpha]).toEqual([104, 105]);
    });

    it('valid UTF-8 is unaffected by default and still decodable when enabled', () => {
      const plain: any = new lua_native.init({}, ALL_LIBS);
      expect(plain.execute_script('return "caf\\xC3\\xA9"')).toBe('café');
      const bin: any = new lua_native.init({}, { libraries: 'all', binaryStrings: true });
      const b = bin.execute_script('return "caf\\xC3\\xA9"');
      expect(new TextDecoder().decode(b)).toBe('café');
    });
  });

  describe('strictConversion — refusing the silent losses (LIMITATIONS §5)', () => {
    const strict = () => new lua_native.init({}, { libraries: 'all', strictConversion: true }) as any;
    const lossy = () => new lua_native.init({}, ALL_LIBS) as any;

    // The four losses §5 lists that are *silent*. Each is pinned twice: the
    // default still performs it (so the option is genuinely opt-in and no
    // existing caller changed), and strict mode refuses it.
    describe('Lua -> JS: table keys', () => {
      it('drops a non-string/number key by default, refuses under strict', () => {
        expect(lossy().execute_script('return {[true]=1,[false]=2}')).toEqual({});
        expect(() => strict().execute_script('return {[true]=1}'))
          .toThrow(/strict conversion.*key of type 'boolean'.*would be dropped/s);
      });

      it('names the offending key type', () => {
        expect(() => strict().execute_script('return {[{}]=1}'))
          .toThrow(/key of type 'table'/);
        expect(() => strict().execute_script('return {[print]=1}'))
          .toThrow(/key of type 'function'/);
      });

      // The nastier of the two: which value survives depends on lua_next order,
      // so the default is not merely lossy but unpredictably lossy.
      it('collapses a colliding string/number key by default, refuses under strict', () => {
        // The number's value, whatever the order of the table's keys, which is
        // different in every context.
        for (let i = 0; i < 10; i++) {
          expect(lossy().execute_script('return {["1"]="s",[1]="i"}')).toEqual({ 1: 'i' });
          expect(lossy().execute_script('return {[1.5]="f",["1.5"]="s",x=1}')).toEqual({ 1.5: 'f', x: 1 });
        }
        expect(() => strict().execute_script('return {["1"]="s",[1]="i"}'))
          .toThrow(/strict conversion.*both become the JavaScript property "1".*one value would be lost/s);
      });

      // CR-23 F1: the third member of the same class, and the one that was
      // missing from the §5 enumeration the option was built from. A Lua key is
      // bytes and a JS property name is text, so two byte sequences do not
      // survive — and both lose a whole *entry*, not a byte.
      describe('a key whose bytes cannot become a JS property name', () => {
        it('collapses two binary keys into one by default, refuses under strict', () => {
          // Two distinct Lua keys; both decode to U+FFFD, so one entry vanishes.
          const back = lossy().execute_script('return {["\\xFF"]="a", ["\\xFE"]="b"}');
          expect(Object.keys(back)).toHaveLength(1);
          expect(() => strict().execute_script('return {["\\xFF"]="a", ["\\xFE"]="b"}'))
            .toThrow(/strict conversion.*not valid UTF-8.*U\+FFFD.*collapse into one/s);
        });

        it('refuses a single non-UTF-8 key too — a mangled key is already a loss', () => {
          expect(Object.keys(lossy().execute_script('return {["k\\xFF"]="v"}'))).toEqual(['k�']);
          expect(() => strict().execute_script('return {["k\\xFF"]="v"}'))
            .toThrow(/strict conversion.*not valid UTF-8/s);
        });

        // Until December 2026 "a\0b" was cut to "a" and collided with it.
        it('carries an embedded NUL whole, so there is nothing to refuse', () => {
          const script = 'return {["a\\0b"]="v1", ["a\\0c"]="v2", ["a"]="v3"}';
          const want = { 'a\0b': 'v1', 'a\0c': 'v2', a: 'v3' };
          expect(lossy().execute_script(script)).toEqual(want);
          expect(strict().execute_script(script)).toEqual(want);
        });

        // Measured, not assumed: each of these is replaced with U+FFFD on the
        // way out, so each is a real loss and refusing it refuses nothing that
        // would have survived.
        it('counts overlong encodings and lone surrogates as losses', () => {
          expect(() => strict().execute_script('return {["\\xC0\\xAF"]="v"}'))
            .toThrow(/not valid UTF-8/);
          expect(() => strict().execute_script('return {["\\xED\\xA0\\x80"]="v"}'))
            .toThrow(/not valid UTF-8/);
        });

        // The other half of the property, and the more important one: a refusal
        // that fired on keys which *do* survive would be a false alarm shipped
        // as behaviour.
        it('accepts every key that survives the crossing unchanged', () => {
          const lua = strict();
          expect(lua.execute_script(
            'return {["café"]=1, ["日本"]=2, ["\\xF0\\x9F\\x98\\x80"]=3, ["plain"]=4, [7]=5}'))
            .toEqual({ café: 1, 日本: 2, '😀': 3, plain: 4, 7: 5 });
        });

        it('points at the escape hatch that actually works', () => {
          // handle.pairs() converts keys as *values*, so binaryStrings carries
          // them byte-for-byte and nothing collides. This is what the refusal
          // message tells the caller to do, so it has to be true.
          const lua: any = new lua_native.init({}, { libraries: 'all', binaryStrings: true });
          lua.execute_script('t = {["\\xFF"]="a", ["\\xFE"]="b"}');
          const h = lua.get_global_ref('t');
          const keys = [...h.pairs()].map(([k]: any[]) => [...k]);
          expect(keys).toHaveLength(2);
          expect(keys).toEqual(expect.arrayContaining([[255], [254]]));
          h.release();
        });
      });
    });

    describe('JS -> Lua: nil in a container', () => {
      it('truncates a sequence at a null by default, refuses under strict', () => {
        const l = lossy();
        l.set_global('a', [1, null, 3, 4]);
        expect(l.execute_script('return #a')).toBe(1);
        expect(l.execute_script('return a[4]')).toBe(4);   // present, just not in the sequence
        expect(() => strict().set_global('a', [1, null, 3, 4]))
          .toThrow(/strict conversion.*array index 1.*ends the sequence/s);
      });

      it('removes a key for a null value by default, refuses under strict', () => {
        const l = lossy();
        l.set_global('o', { a: null, b: 1 });
        expect(l.execute_script('return tostring(o.a)')).toBe('nil');
        expect(() => strict().set_global('o', { a: null }))
          .toThrow(/strict conversion.*key "a".*removes the key/s);
      });

      it('treats undefined the same as null — both are Lua nil', () => {
        expect(() => strict().set_global('a', [1, undefined, 3]))
          .toThrow(/strict conversion.*array index 1/);
      });
    });

    // A mode that refused too much would be worse than the losses: these are the
    // conversions that must keep working, including the documented workarounds
    // §5 and types.d.ts tell callers to use.
    describe('does not refuse what it should not', () => {
      it('leaves ordinary values alone in both directions', () => {
        const lua = strict();
        expect(lua.execute_script('return {x=1,y="two",z={1,2}}')).toEqual({ x: 1, y: 'two', z: [1, 2] });
        expect(lua.execute_script('return {10,20,30}')).toEqual([10, 20, 30]);
        // a number key and a string key that do NOT collide are both fine
        expect(lua.execute_script('return {[1]="a",b="c"}')).toEqual({ 1: 'a', b: 'c' });
        lua.set_global('n', { a: [1, 2, { b: 3 }] });
        expect(lua.execute_script('return n.a[3].b')).toBe(3);
      });

      it('accepts the documented workarounds', () => {
        const lua = strict();
        lua.set_global('f', [1, false, 3]);              // false is a present value
        expect(lua.execute_script('return #f')).toBe(3);
        expect(() => lua.set_global('g', [1, 3].filter((x: any) => x != null))).not.toThrow();
      });

      it('a top-level null is still nil — only a container loses information', () => {
        const lua = strict();
        lua.set_global('z', null);
        expect(lua.execute_script('return tostring(z)')).toBe('nil');
        expect(lua.execute_script('return tostring(nothing)')).toBe('nil');
      });

      it('a handle reads in place, which is what §5 says to do instead', () => {
        const lua = strict();
        lua.execute_script('t = {[true]="bool",[1]="int",["1"]="str"}');
        const h = lua.get_global_ref('t');            // no conversion, so no loss
        expect(h.get(1)).toBe('int');
        expect(h.get('1')).toBe('str');
        h.release();
      });

      it('leaves the BigInt widening alone — a type change, not a loss', () => {
        expect(strict().execute_script('return 9007199254740993')).toBe(9007199254740993n);
      });
    });

    it('refuses identically at every door a value can enter Lua through', () => {
      // Uniformity is the property that matters: a mode honoured by set_global
      // but not by a Lua function argument would be worse than no mode at all.
      const lua = strict();
      const f = lua.execute_script('return function(x) return x end');
      const h = lua.create_table({});
      expect(() => lua.set_global('a', [1, null])).toThrow(/strict conversion/);
      expect(() => f([1, null])).toThrow(/strict conversion/);
      expect(() => h.set('k', [1, null])).toThrow(/strict conversion/);
      expect(() => lua.create_table({ k: [1, null] })).toThrow(/strict conversion/);
      expect(() => lua.execute_script_in(lua.create_environment({}), 'return 1')).not.toThrow();
    });

    it('survives reset(), because it rides on the runtime config', () => {
      const lua = strict();
      lua.reset();
      expect(() => lua.execute_script('return {[true]=1}')).toThrow(/strict conversion/);
    });

    // CR-23 F5. ResumeAsyncStep is the shared floor under three doors, and its
    // vocabulary is the resume machinery's. call_async's *first* step is the one
    // place that is wrong: those values are the caller's arguments.
    describe('names the operation the caller actually performed', () => {
      it('call_async reports an argument, not a resume value', async () => {
        const lua = strict();
        lua.execute_script('function id(x) return x end');
        await expect(lua.call_async('id', [1, null, 3]))
          .rejects.toThrow(/^Error converting argument: strict conversion/);
      });

      it('resume_async still reports a resume value, because that is what it is', async () => {
        const lua = strict();
        const co = lua.create_coroutine('return function(x) return x end');
        const res = await lua.resume_async(co, [1, null, 3]);
        expect(res.error).toMatch(/^Error converting resume value: strict conversion/);
      });

      it('an awaited promise settling to a lossy value is still a resume value', async () => {
        const lua = strict();
        lua.set_global('slow', () => Promise.resolve([1, null, 3]));
        await expect(lua.execute_async('return slow()'))
          .rejects.toThrow(/Error converting resume value: strict conversion/);
      });
    });

    // The statable property both options together deliver, and the reason the
    // byte-key refusal is scoped to keys: values have a remedy, keys do not.
    it('with binaryStrings there is no silent loss left in either direction', () => {
      const lua: any = new lua_native.init({},
        { libraries: 'all', strictConversion: true, binaryStrings: true });
      // values: exact bytes, no refusal needed
      expect([...lua.execute_script('return string.pack("i4", -2)')]).toEqual([254, 255, 255, 255]);
      // keys: refused rather than mangled
      expect(() => lua.execute_script('return {["\\xFF"]="a"}')).toThrow(/strict conversion/);
      // and the structural losses stay refused
      expect(() => lua.set_global('a', [1, null, 3])).toThrow(/strict conversion/);
    });

    it('is off by default and rejects a non-boolean rather than ignoring it', () => {
      expect(lossy().execute_script('return {[true]=1}')).toEqual({});
      expect(() => new lua_native.init({}, { strictConversion: 'yes' as any }))
        .toThrow(/strictConversion must be a boolean/);
      // explicit false is accepted and means off
      const off: any = new lua_native.init({}, { libraries: 'all', strictConversion: false });
      expect(off.execute_script('return {[true]=1}')).toEqual({});
    });

    it('leaves the already-loud refusals with their own messages', () => {
      // §5's other two entries throw with or without the mode; strict must not
      // relabel them, or the message stops naming the real cause.
      const lua = strict();
      const cyclic: any = {};
      cyclic.self = cyclic;
      expect(() => lua.set_global('c', cyclic)).toThrow(/circular reference/);
      let deep: any = {};
      for (let i = 0; i < 120; i++) deep = { n: deep };
      expect(() => lua.set_global('d', deep)).toThrow(/nesting depth/);
    });
  });

  describe("libraries: 'sandbox' — the sealed preset (LIMITATIONS §1)", () => {
    it('removes every filesystem door', () => {
      const lua: any = new lua_native.init({}, { libraries: 'sandbox' });
      for (const g of ['dofile', 'loadfile', 'require', 'package', 'io', 'os', 'debug']) {
        expect(lua.execute_script(`return type(${g})`), g).toBe('nil');
      }
    });

    it('leaves ordinary scripting intact — a sandbox nobody can use is useless', () => {
      const lua: any = new lua_native.init({}, { libraries: 'sandbox' });
      expect(lua.execute_script('return math.floor(3.7) .. ":" .. ("x"):rep(2)')).toBe('3:xx');
      expect(lua.execute_script('local t = {} for i = 1, 3 do t[i] = i * 2 end return table.concat(t, ",")'))
        .toBe('2,4,6');
      expect(lua.execute_script(
        'local co = coroutine.create(function() coroutine.yield(7) end) local _, v = coroutine.resume(co) return v'))
        .toBe(7);
    });

    it('defaults bytecode off, and an explicit allowBytecode:true still wins', () => {
      const sealed: any = new lua_native.init({}, { libraries: 'sandbox' });
      expect(sealed.execute_script(
        'local f = load(string.dump(function() end)) return tostring(f)')).toBe('nil');
      const opened: any = new lua_native.init({}, { libraries: 'sandbox', allowBytecode: true });
      expect(opened.execute_script(
        'local f = load(string.dump(function() end)) return type(f)')).toBe('function');
    });

    it('the seal survives reset()', () => {
      // reset() rebuilds the runtime from its config; if the seal lived only in
      // the constructor path it would silently come back unsealed.
      const lua: any = new lua_native.init({}, { libraries: 'sandbox' });
      lua.reset();
      expect(lua.execute_script('return type(dofile)')).toBe('nil');
      expect(lua.execute_script('return type(require)')).toBe('nil');
    });
  });

  describe('LIMITATIONS.md — pinned so the documented claims stay true', () => {
    it("§1: 'safe' does NOT seal the filesystem (documented, not a surprise)", () => {
      // Pinned in the direction it actually behaves. If a future change seals
      // 'safe', this test fails and LIMITATIONS.md §1 must be rewritten — which
      // is the point: the doc and the code cannot drift apart silently.
      const lua: any = new lua_native.init({}, { libraries: 'safe' });
      expect(lua.execute_script('return type(dofile)')).toBe('function');
      expect(lua.execute_script('return type(loadfile)')).toBe('function');
      expect(lua.execute_script('return type(require)')).toBe('function');
      // ...while the three it does remove stay removed.
      expect(lua.execute_script('return type(io)')).toBe('nil');
      expect(lua.execute_script('return type(os)')).toBe('nil');
      expect(lua.execute_script('return type(debug)')).toBe('nil');
    });

    it('§1: the documented sealed configuration actually seals', () => {
      // The recipe LIMITATIONS.md gives. If any line of this stops working the
      // doc is handing out a broken remedy, which is worse than no remedy.
      const lua: any = new lua_native.init({}, {
        libraries: ['base', 'coroutine', 'table', 'string', 'math', 'utf8'],
        allowBytecode: false,
      });
      lua.execute_script('dofile = nil loadfile = nil');
      expect(lua.execute_script('return type(dofile)')).toBe('nil');
      expect(lua.execute_script('return type(loadfile)')).toBe('nil');
      expect(lua.execute_script('return type(require)')).toBe('nil');
      expect(lua.execute_script('return type(package)')).toBe('nil');
      expect(lua.execute_script('return type(io)')).toBe('nil');
      expect(lua.execute_script('return type(os)')).toBe('nil');
      // `load` reports failure by returning nil + a message; it does not raise.
      expect(lua.execute_script(
        'local f, err = load(string.dump(function() end)) return tostring(f) .. "|" .. tostring(err)'))
        .toMatch(/^nil\|.*binary chunk/);
      // ...and ordinary scripting still works, or the sandbox is useless.
      expect(lua.execute_script('return math.floor(3.7) .. "/" .. ("x"):rep(2)')).toBe('3/xx');
    });

    // Superseded by P1b (August 5, 2026). The old claim — "for await works
    // through JS's sync-iterable fallback, so Symbol.asyncIterator is not
    // needed" — was true and was also the reason a coroutine could not await a
    // host Promise: the fallback drives the *synchronous* cursor. The pin now
    // records the replacement fact.
    it('for await binds to Symbol.asyncIterator, not the sync fallback', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      const co = lua.create_coroutine(
        'return function() coroutine.yield(1) coroutine.yield(2) end');
      expect(typeof co[Symbol.asyncIterator]).toBe('function');
      const seen: any[] = [];
      for await (const v of co) seen.push(v);
      expect(seen).toEqual([1, 2]);
      // The sync iterator is still there, and still independent: each call mints
      // its own cursor over the one thread.
      expect(typeof co[Symbol.iterator]).toBe('function');
    });

    it('checked-not-a-limitation: __close works via set_metatable', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('res = {}');
      lua.set_metatable('res', { __close: () => undefined });
      expect(lua.execute_script(
        'local ok = pcall(function() local x <close> = res end) return ok')).toBe(true);
    });
  });

  describe('CODE-REVIEW-22 regressions', () => {
    describe('F1: a Lua-created userdata handle is refused across contexts', () => {
      // The distinction this finding turned on, and it is the whole point:
      // a *Lua-created* userdata (io.open) crosses to JS as an object whose own
      // properties are `["_userdata"]` — the marker and nothing else — so the
      // deep copy it used to get produced an EMPTY table. A file handle became
      // `{}` with no keys and no methods, silently. That is CR-17 F2's shape
      // (a Proxy/marker object deep-copied into something plausible and wrong),
      // so it gets CR-17 F2's remedy.
      it('a Lua file handle pushed into another context is refused, not emptied', () => {
        const a: any = new lua_native.init({}, ALL_LIBS);
        const b: any = new lua_native.init({}, ALL_LIBS);
        const f = a.execute_script(`return io.open("${NULL_DEVICE}", "r")`);
        expect(Object.getOwnPropertyNames(f)).toEqual(['_userdata']);
        expect(() => b.set_global('x', f))
          .toThrow(/userdata handle belongs to a different Lua context/);
      });

      it('the same handle still round-trips within its OWN context', () => {
        // The refusal must not break the legitimate case.
        const a: any = new lua_native.init({}, ALL_LIBS);
        const f = a.execute_script(`return io.open("${NULL_DEVICE}", "r")`);
        a.set_global('back', f);
        expect(a.execute_script('return type(back)')).toBe('userdata');
      });

      it('a JS-created userdata is NOT a handle and still crosses freely', () => {
        // The half of CR-22 F1 that was wrong, pinned so it is not "fixed"
        // later. `set_userdata` hands back the identical JS object with no
        // marker, so passing it anywhere is passing a plain object the caller
        // already owns — copying its fields is correct, not a leak.
        const a: any = new lua_native.init({}, ALL_LIBS);
        const b: any = new lua_native.init({}, ALL_LIBS);
        const original = { n: 11 };
        a.set_userdata('ud', original);
        const back = a.execute_script('return ud');
        expect(back).toBe(original);                       // the same object
        expect(Object.getOwnPropertyNames(back)).toEqual(['n']);  // no marker
        expect(() => b.set_global('x', back)).not.toThrow();
        expect(b.execute_script('return type(x) .. ":" .. tostring(x.n)')).toBe('table:11');
      });

      it('a coroutine pushed into another context is refused, not flattened', () => {
        // Found by the cross-context matrix built for F2, and it is F1's class
        // completed: a coroutine object's own properties are
        // `["_coroutine", "status"]`, so the deep copy dropped the marker and
        // produced `{ status = "suspended" }` — a thing that looks like a
        // coroutine, reports a status, and can do nothing. `resume` already
        // refused a foreign thread; the value path did not.
        const a: any = new lua_native.init({}, ALL_LIBS);
        const b: any = new lua_native.init({}, ALL_LIBS);
        const co = a.create_coroutine('return function() coroutine.yield(1) return 2 end');
        expect(() => b.set_global('c', co))
          .toThrow(/coroutine belongs to a different Lua context/);
        // Still usable in its own context — the refusal must not break that.
        expect(a.resume(co)).toEqual({ status: 'suspended', values: [1] });
      });

      it('a Lua function still bridges between contexts (not a handle)', () => {
        // Deliberately NOT refused, and pinned so it is not "made uniform"
        // later: a Lua function crosses to JS as a genuine JS callable, so the
        // second context registering it as a host callback is correct — calling
        // it runs the first context's Lua and returns the right answer.
        const a: any = new lua_native.init({}, ALL_LIBS);
        const b: any = new lua_native.init({}, ALL_LIBS);
        const fn = a.execute_script('return function(x) return x + 1 end');
        expect(() => b.set_global('f', fn)).not.toThrow();
        expect(b.execute_script('return f(1)')).toBe(2);
      });

      it('a foreign class instance still deep-copies (M6 is deliberate)', () => {
        // Pinned here too, next to the refusals, because the temptation is to
        // make all four markers uniform. This one carries its data as well as
        // its markers, so the copy delivers the data — which is what M6 chose.
        const a: any = new lua_native.init({}, ALL_LIBS);
        const b: any = new lua_native.init({}, ALL_LIBS);
        a.register_class('K', { construct: (v: any) => ({ hidden: v }), readable: true,
          methods: { get: (s: any) => s.hidden } });
        const inst = a.execute_script('return K.new(7)');
        expect(() => b.set_global('x', inst)).not.toThrow();
        expect(b.execute_script('return type(x) .. ":" .. tostring(x.hidden)')).toBe('table:7');
      });
    });
  });

  describe('CODE-REVIEW-21 regressions', () => {
    describe('F2: the cycle check covers the recursing builtin containers', () => {
      // CR-20 F2 put the check below ConvertBuiltinType, so Map and Set —
      // the two builtins that recurse — were converted without ever joining
      // the path they are compared against, and a self-containing Map still
      // reported the depth limit. These are the members that boundary missed.
      it('a cyclic Map reports a cycle, not depth', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const m = new Map();
        m.set('self', m);
        expect(() => lua.set_global('x', m)).toThrow(/circular reference/);
        try { lua.set_global('x', m); } catch (e: any) {
          expect(e.message).not.toMatch(/nesting depth/);
        }
      });

      it('a cyclic Set reports a cycle, not depth', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const s = new Set();
        s.add(s);
        expect(() => lua.set_global('x', s)).toThrow(/circular reference/);
        try { lua.set_global('x', s); } catch (e: any) {
          expect(e.message).not.toMatch(/nesting depth/);
        }
      });

      it('a cycle closed through a Map reports a cycle', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const m = new Map();
        const o: any = {};
        m.set('o', o);
        o.m = m;
        expect(() => lua.set_global('x', m)).toThrow(/circular reference/);
      });

      it('a cycle closed through a Set and an array reports a cycle', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const s = new Set();
        const a: any[] = [];
        s.add(a);
        a.push(s);
        expect(() => lua.set_global('x', s)).toThrow(/circular reference/);
      });

      it('a DAG through a Map is still not a cycle', () => {
        // CR-20's control, restated for the containers: moving the check up
        // must not turn sharing into a cycle.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const shared = { x: 1 };
        expect(() => lua.set_global('g', new Map([['a', shared], ['b', shared]]))).not.toThrow();
        expect(lua.execute_script('return g.a.x + g.b.x')).toBe(2);
      });

      it('the non-recursing builtins stay inert on the path', () => {
        // Date, RegExp and the binary views now join the conversion path too.
        // They never descend, so they cannot meet themselves — and the same
        // instance used twice in one object must still convert twice.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        const d = new Date(1000);
        const u = new Uint8Array([65, 66]);
        lua.set_global('x', { a: d, b: d, u1: u, u2: u, r: /ab+c/g });
        expect(lua.execute_script('return x.a + x.b')).toBe(2000);
        expect(lua.execute_script('return x.u1 .. x.u2')).toBe('ABAB');
        expect(lua.execute_script('return x.r')).toBe('ab+c');
      });

      it('nested container data still survives the crossing', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_global('x', new Map([['s', new Set([1, 2])]]));
        expect(lua.execute_script('return x.s[1] + x.s[2]')).toBe(3);
      });
    });

    describe('F1: every execution door describes a non-string error value alike', () => {
      // execute_async drives the script with lua_resume, which takes no message
      // handler — so the description MessageHandler produces for a non-string
      // error was absent at that one door, and `error({code=7})` surfaced as a
      // bare `table: 0x...`. Fixed by running the same handler under its own
      // protected call rather than mirroring its rule.
      const NON_STRING_ERRORS: ReadonlyArray<readonly [string, string, RegExp]> = [
        ['a table', 'error({code=7})', /\(error object is a table value\)/],
        ['a boolean', 'error(true)', /\(error object is a boolean value\)/],
        ['a number', 'error(5)', /^5\n/],
      ];

      for (const [what, script, expected] of NON_STRING_ERRORS) {
        it(`execute_script describes ${what}`, () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          expect(() => lua.execute_script(script)).toThrow(expected);
        });

        it(`execute_async describes ${what} the same way`, async () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          await expect(lua.execute_async(script)).rejects.toThrow(expected);
        });

        it(`execute_script_async describes ${what} the same way`, async () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          await expect(lua.execute_script_async(script)).rejects.toThrow(expected);
        });
      }

      it('execute_async appends a traceback to a non-string error too', async () => {
        // The asymmetry inside the door: only the string branch tracebacked,
        // so error(nil) carried one and error({...}) did not.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        await expect(lua.execute_async('error({code=7})')).rejects.toThrow(/stack traceback:/);
      });

      it('error(nil) differs at the driver door because Lua makes it differ', async () => {
        // NOT a binding defect, and pinned so it is not "fixed" by matching on
        // liblua's internal string. lua_resume replaces a nil error object with
        // the string "<no error object>" before returning, so what arrives is
        // already a string and no formatting rule can recover the nil. Proven
        // here from inside Lua itself, where no lua-native code is involved.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(lua.execute_script(`
          local co = coroutine.create(function() error(nil) end)
          local ok, e = coroutine.resume(co)
          return type(e)`)).toBe('string');

        const driver: any = new lua_native.init({}, ALL_LIBS);
        await expect(driver.execute_async('error(nil)')).rejects.toThrow(/<no error object>/);
        // The pcall doors, which see the real nil, still describe it.
        const sync: any = new lua_native.init({}, ALL_LIBS);
        expect(() => sync.execute_script('error(nil)')).toThrow(/\(error object is a nil value\)/);
      });

      it('a __tostring on the error object still wins at every door', async () => {
        const script = 'error(setmetatable({}, {__tostring = function() return "custom!" end}))';
        const sync: any = new lua_native.init({}, ALL_LIBS);
        expect(() => sync.execute_script(script)).toThrow(/custom!/);
        const driver: any = new lua_native.init({}, ALL_LIBS);
        await expect(driver.execute_async(script)).rejects.toThrow(/custom!/);
      });

      it('a JS callback error still reconstructs through execute_async', async () => {
        // The structured-error path (__jsErrorId) must pass through untouched;
        // it is the case MessageHandler returns early for.
        const boom = new Error('from js');
        const lua: any = new lua_native.init(
          { thrower: () => { throw boom; } }, ALL_LIBS);
        await expect(lua.execute_async('thrower()')).rejects.toThrow(/from js/);
      });

      it('a string error is unchanged at every door', async () => {
        const sync: any = new lua_native.init({}, ALL_LIBS);
        expect(() => sync.execute_script('error("plain")')).toThrow(/plain/);
        const driver: any = new lua_native.init({}, ALL_LIBS);
        await expect(driver.execute_async('error("plain")')).rejects.toThrow(/plain/);
      });
    });
  });


  // ==========================================================================
  // INTEROP-PARITY-PLAN (August 5, 2026) — P1a, P1b, P2, P3, P4
  //
  // Every item here closed a *uniformity* gap rather than a capability gap:
  // something that worked through one door and not its siblings. The tests are
  // written to pin the agreement between doors, not only the new door's own
  // behaviour — a test that only exercised the new call would pass just as
  // happily if the old one drifted.
  // ==========================================================================
  describe('INTEROP-PARITY-PLAN', () => {

    describe('P2a: register_class statics', () => {
      const withPlayer = (extra: any = {}) => {
        let made = 0;
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_class('Player', {
          construct: (name: string) => { made++; return { name, hp: 100 }; },
          statics: { count: () => made, VERSION: '1.2.0', LIMITS: { max: 99 } },
          methods: { describe: (self: any) => `${self.name}` },
          ...extra,
        });
        return lua;
      };

      it('exposes a static function on the class table', () => {
        const lua = withPlayer();
        expect(lua.execute_script('Player.new("a") Player.new("b") return Player.count()')).toBe(2);
      });

      it('exposes static values, converted once at registration', () => {
        const lua = withPlayer();
        expect(lua.execute_script('return Player.VERSION')).toBe('1.2.0');
        expect(lua.execute_script('return Player.LIMITS.max')).toBe(99);
      });

      it('a static is a snapshot, not a live view of the JS property', () => {
        const src = { n: 1 };
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_class('C', { construct: () => ({}), statics: { n: src.n } });
        src.n = 2;
        expect(lua.execute_script('return C.n')).toBe(1);
      });

      it('statics live on the class, not on instances', () => {
        const lua = withPlayer();
        expect(lua.execute_script('local p = Player.new("a") return tostring(p.VERSION)')).toBe('nil');
      });

      it("rejects a static named 'new'", () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.register_class('C', {
          construct: () => ({}), statics: { new: () => 1 },
        })).toThrow(/static 'new' is reserved/);
      });

      it('a rejected definition registers nothing — the name stays free', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.register_class('C', {
          construct: () => ({}), statics: { new: () => 1 },
        })).toThrow(/static 'new' is reserved/);
        // The reservation must have rolled back (CR-8 F3), so a retry works.
        expect(() => lua.register_class('C', { construct: () => ({ a: 1 }) })).not.toThrow();
        expect(lua.execute_script('return type(C.new())')).toBe('userdata');
      });

      it('statics are NOT inherited through extends', () => {
        const lua = withPlayer();
        lua.register_class('Mage', { extends: 'Player', construct: () => ({ name: 'm', hp: 1 }) });
        expect(lua.execute_script('return tostring(Mage.VERSION)')).toBe('nil');
        // ...while methods still are, so this is a deliberate difference and
        // not inheritance being broken.
        expect(lua.execute_script('return Mage.new():describe()')).toBe('m');
      });

      it('survives reset only by re-registration — like every other class', () => {
        const lua = withPlayer();
        lua.reset();
        expect(lua.execute_script('return tostring(Player)')).toBe('nil');
      });
    });

    describe('P2b: register_class property accessors', () => {
      const mk = () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_class('Player', {
          construct: (name: string) => ({ _name: name, _hp: 100, _secret: null }),
          properties: {
            hp: {
              get: (self: any) => self._hp,
              set: (self: any, v: any) => {
                if (v < 0) throw new Error('hp must be >= 0');
                self._hp = v;
              },
            },
            name: { get: (self: any) => self._name },
            secret: { set: (self: any, v: any) => { self._secret = v; } },
          },
          methods: { describe: (self: any) => `${self._name}@${self._hp}` },
        });
        return lua;
      };

      it('a getter runs on read', () => {
        expect(mk().execute_script('return Player.new("Link").hp')).toBe(100);
      });

      it('a setter runs on write', () => {
        expect(mk().execute_script('local p = Player.new("Link") p.hp = 42 return p.hp')).toBe(42);
      });

      it('accessors win over readable/writable, which are not set here', () => {
        // No `readable`/`writable` on the definition at all: the only reachable
        // properties are the declared ones. That is the point of P2b.
        const lua = mk();
        expect(lua.execute_script('return tostring(Player.new("Link")._hp)')).toBe('nil');
      });

      it('a get-only property is read-only', () => {
        expect(mk().execute_script(
          'local p = Player.new("Link") local ok, e = pcall(function() p.name = "x" end) return tostring(e)'))
          .toMatch(/property 'name' of class 'Player' is read-only/);
      });

      it('a set-only property is write-only', () => {
        expect(mk().execute_script(
          'local p = Player.new("Link") local ok, e = pcall(function() return p.secret end) return tostring(e)'))
          .toMatch(/property 'secret' of class 'Player' is write-only/);
      });

      it('a throwing setter reaches the script', () => {
        expect(mk().execute_script(
          'local p = Player.new("Link") local ok, e = pcall(function() p.hp = -1 end) return tostring(e)'))
          .toMatch(/hp must be >= 0/);
      });

      it('a throwing getter reaches the script, even on a class with methods', () => {
        // The narrowing of ClassIndex's catch to PropertyAccessDenied. Before
        // it, ANY getter exception on an object with methods became nil —
        // indistinguishable from an absent field.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_class('C', {
          construct: () => ({}),
          properties: { boom: { get: () => { throw new Error('kaboom'); } } },
          methods: { m: () => 1 },
        });
        expect(lua.execute_script(
          'local c = C.new() local ok, e = pcall(function() return c.boom end) return tostring(e)'))
          .toMatch(/kaboom/);
      });

      it('a not-readable userdata with methods still answers nil, not an error', () => {
        // The other half of the same narrowing: the access-policy refusal keeps
        // its documented nil behaviour.
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('u', { a: 1 }, { readable: false, methods: { m: () => 1 } });
        expect(lua.execute_script('return tostring(u.a)')).toBe('nil');
      });

      it('a throwing getter on plain proxy userdata also reaches the script', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_userdata('u', { get boom(): any { throw new Error('ud kaboom'); } },
          { readable: true, methods: { m: () => 1 } });
        expect(lua.execute_script(
          'local ok, e = pcall(function() return u.boom end) return tostring(e)'))
          .toMatch(/ud kaboom/);
      });

      it('a method shadows an accessor of the same name', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.register_class('C', {
          construct: () => ({}),
          properties: { thing: { get: () => 'accessor' } },
          methods: { thing: () => 'method' },
        });
        expect(lua.execute_script('return C.new():thing()')).toBe('method');
      });

      it('accessors ARE inherited through extends', () => {
        const lua = mk();
        lua.register_class('Mage', {
          extends: 'Player',
          construct: (n: string) => ({ _name: n, _hp: 50 }),
          methods: { cast: () => 'zap' },
        });
        expect(lua.execute_script('return Mage.new("g").hp')).toBe(50);
        expect(lua.execute_script('local m = Mage.new("g") m.hp = 7 return m.hp')).toBe(7);
        expect(lua.execute_script('return Mage.new("g").name')).toBe('g');
      });

      it('a derived class may override an inherited accessor', () => {
        const lua = mk();
        lua.register_class('Ghost', {
          extends: 'Player',
          construct: (n: string) => ({ _name: n, _hp: 1 }),
          properties: { hp: { get: () => 0 } },
        });
        expect(lua.execute_script('return Ghost.new("g").hp')).toBe(0);
        expect(lua.execute_script('return Player.new("p").hp')).toBe(100);
      });

      it('rejects a malformed property definition', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(() => lua.register_class('A', { construct: () => ({}), properties: { x: 5 } }))
          .toThrow(/must be an object with 'get' and\/or 'set'/);
        expect(() => lua.register_class('B', { construct: () => ({}), properties: { x: {} } }))
          .toThrow(/declares neither 'get' nor 'set'/);
      });

      it('accessors are dropped by reset, with the classes they belong to', () => {
        const lua = mk();
        lua.reset();
        // Re-registering the same name must work, and must not see stale
        // accessors from the previous generation.
        lua.register_class('Player', { construct: () => ({ _hp: 5 }), readable: true });
        expect(lua.execute_script('return Player.new()._hp')).toBe(5);
      });
    });

    describe('P1a: call_async', () => {
      const mk = () => {
        const lua: any = new lua_native.init({
          fetchName: async (id: number) => { await new Promise(r => setTimeout(r, 1)); return `user-${id}`; },
          double: (x: number) => x * 2,
        }, ALL_LIBS);
        lua.execute_script(`
          function greet(id, suffix) return fetchName(id) .. (suffix or ""), double(21) end
          tbl = { nested = function(a) return fetchName(a) .. "!" end }
          notafn = 5
        `);
        return lua;
      };

      it('awaits a host Promise inside a function called by name', async () => {
        expect(await mk().call_async('greet', 7, '?')).toEqual(['user-7?', 42]);
      });

      it('accepts a dotted path, like call()', async () => {
        expect(await mk().call_async('tbl.nested', 3)).toBe('user-3!');
      });

      it('awaits inside a LuaFunction held only on the JS side', async () => {
        // The capability hole: this function is not reachable by name, so the
        // execute_async workaround does not apply to it at all.
        const lua = mk();
        const fn = lua.execute_script('return function(id) return fetchName(id) .. "/held" end');
        expect(await lua.call_async(fn, 9)).toBe('user-9/held');
      });

      it('the synchronous call() still refuses a Promise, pointing at the async doors', () => {
        expect(() => mk().call('greet', 1)).toThrow(/returned a Promise/);
        expect(() => mk().call('greet', 1)).toThrow(/call_async/);
      });

      it('rejects rather than throws for every failure past validation', async () => {
        const lua = mk();
        await expect(lua.call_async('nosuch')).rejects.toThrow(/is not a function/);
        await expect(lua.call_async('notafn')).rejects.toThrow(/is not a function/);
        await expect(lua.call_async('tbl..nested')).rejects.toThrow(/path segments must be non-empty/);
      });

      it('throws synchronously only for a bad argument type', () => {
        expect(() => mk().call_async(5)).toThrow(/requires a global name or a Lua function/);
        expect(() => mk().call_async(() => 1)).toThrow(/plain JavaScript function/);
      });

      it('a Lua error becomes a rejection', async () => {
        const lua = mk();
        lua.execute_script('function boom() error("kaboom") end');
        await expect(lua.call_async('boom')).rejects.toThrow(/kaboom/);
      });

      it('a rejected host Promise propagates', async () => {
        const lua: any = new lua_native.init(
          { failing: async () => { throw new Error('nope'); } }, ALL_LIBS);
        lua.execute_script('function f() return failing() end');
        await expect(lua.call_async('f')).rejects.toThrow(/nope/);
      });

      it('is one-run-at-a-time, like execute_async', async () => {
        const lua = mk();
        const p = lua.call_async('greet', 1);
        expect(() => lua.call_async('greet', 2)).toThrow(/busy with an async operation/);
        await p;
        expect(lua.is_busy()).toBe(false);
      });

      it('cancel() rejects it and leaves the context usable', async () => {
        const lua: any = new lua_native.init({ never: () => new Promise(() => {}) }, ALL_LIBS);
        lua.execute_script('function hangs() return never() end');
        const p = lua.call_async('hangs');
        lua.cancel();
        await expect(p).rejects.toThrow(/execution cancelled/);
        expect(lua.is_busy()).toBe(false);
        expect(lua.execute_script('return 1')).toBe(1);
      });

      it('refuses a callable table, exactly as call() does', async () => {
        const lua = mk();
        lua.execute_script('callable = setmetatable({}, { __call = function() return 1 end })');
        expect(() => lua.call('callable')).toThrow(/is not a function/);
        await expect(lua.call_async('callable')).rejects.toThrow(/is not a function/);
      });

      it('refuses a function from another context', async () => {
        const a = mk();
        const b: any = new lua_native.init({}, ALL_LIBS);
        const fn = a.execute_script('return function() return 1 end');
        await expect(b.call_async(fn)).rejects.toThrow(/different Lua context/);
      });

      it('refuses a released function', async () => {
        const lua = mk();
        const fn = lua.execute_script('return function() return 1 end');
        lua.release(fn);
        await expect(lua.call_async(fn)).rejects.toThrow(/has been released/);
      });

      it('a bare coroutine.yield is still an error, and names resume_async', async () => {
        const lua = mk();
        lua.execute_script('function y() coroutine.yield(1) end');
        await expect(lua.call_async('y')).rejects.toThrow(/resume_async/);
        expect(lua.is_busy()).toBe(false);
      });

      // The arguments were converted under a collector that closed before the
      // driver's first step pushed them, so every callback they minted was
      // swept as "never pushed" and Lua was handed a name that resolved to
      // nothing. call() keeps its collector open across the push; these doors
      // did not. Found by diffing against the WASM port (November 24, 2026).
      describe('a JavaScript function as an argument', () => {
        it('is callable from Lua, like call()', async () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          lua.execute_script('function apply(g) return g(4) end');
          expect(lua.call('apply', (x: number) => x * 10)).toBe(40);
          expect(await lua.call_async('apply', (x: number) => x * 10)).toBe(40);
        });

        it('is callable when nested in an object argument', async () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          lua.execute_script('function apply(t) return t.f(4) + t.inner.g(1) end');
          expect(await lua.call_async('apply', {
            f: (x: number) => x * 10, inner: { g: (x: number) => x + 1 },
          })).toBe(42);
        });

        it('is still callable after the function has awaited', async () => {
          const lua = mk();
          lua.execute_script('function later(g) local n = fetchName(1) return g(n) end');
          expect(await lua.call_async('later', (s: string) => s.toUpperCase())).toBe('USER-1');
        });

        it('still sweeps the callbacks of earlier arguments when a later one fails (CR-8 F1)', async () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          lua.execute_script('function apply(g) return g(4) end');
          const before = lua.info().bindingRefs.callbacks;
          await expect(lua.call_async('apply', () => 1, { f: () => 2 }, Symbol('no')))
            .rejects.toThrow(/Cannot convert a JavaScript Symbol/);
          expect(lua.info().bindingRefs.callbacks).toBe(before);
        });

        it('sweeps a callback the first step never pushed', async () => {
          // Held open across the drive, the collector also covers a step that
          // is refused before its arguments reach the Lua stack.
          const lua: any = new lua_native.init({}, ALL_LIBS);
          const co = lua.create_coroutine('return function() end');
          lua.resume(co);
          const before = lua.info().bindingRefs.callbacks;
          const res = await lua.resume_async(co, () => 1);
          expect(res.error).toMatch(/cannot resume/);
          expect(lua.info().bindingRefs.callbacks).toBe(before);
        });
      });

      // A door checks for a run in flight on entry, then runs user JS — an
      // argument's getter, a type converter, the `_coroutine` read — before it
      // arms its own. A run started from that JS used to be overwritten: its
      // promise never settled. The door now re-checks at the point it commits.
      describe('a run started while the door converts its arguments', () => {
        const gated = () => {
          const box: any = {};
          box.lua = new lua_native.init(
            { gate: () => new Promise((r) => { box.release = r; }) }, ALL_LIBS);
          box.arg = {
            get a() { box.first = box.lua.execute_async('local v = gate()  return v'); return 1; },
          };
          return box;
        };

        it('call_async refuses, and the first run still settles', async () => {
          const box = gated();
          box.lua.execute_script('function id(x) ran = true  return "second ran" end');
          await expect(box.lua.call_async('id', box.arg))
            .rejects.toThrow(/busy with an async operation/);
          expect(box.lua.is_busy()).toBe(true);
          box.release(7);
          expect(await box.first).toBe(7);
          expect(box.lua.is_busy()).toBe(false);
          expect(box.lua.get_global('ran')).toBeNull();
        });

        it('execute_async refuses, and the first run still settles', async () => {
          const box = gated();
          const opts = {
            get chunkName() {
              box.first = box.lua.execute_async('local v = gate()  return v');
              return 'second';
            },
          };
          await expect(box.lua.execute_async('ran = true  return "second ran"', opts))
            .rejects.toThrow(/busy with an async operation/);
          box.release(7);
          expect(await box.first).toBe(7);
          expect(box.lua.is_busy()).toBe(false);
          expect(box.lua.get_global('ran')).toBeNull();
        });

        it('resume_async refuses, and leaves the coroutine unstarted', async () => {
          const box = gated();
          const co = box.lua.create_coroutine(
            'return function() coroutine.yield("from the coroutine") end');
          await expect(box.lua.resume_async(co, box.arg))
            .rejects.toThrow(/busy with an async operation/);
          expect(co.status).toBe('suspended');
          box.release(7);
          expect(await box.first).toBe(7);
          expect((await box.lua.resume_async(co)).values).toEqual(['from the coroutine']);
        });
      });
    });

    describe('P1b: resume_async', () => {
      const mk = () => {
        const lua: any = new lua_native.init({
          fetchUser: async (id: number) => { await new Promise(r => setTimeout(r, 1)); return `user-${id}`; },
          bump: (x: number) => x + 1,
        }, ALL_LIBS);
        return lua;
      };
      const body = `
        return function(start)
          start = start or 1
          for i = start, start + 2 do
            coroutine.yield(fetchUser(i), bump(i))
          end
          return "finished"
        end
      `;

      it('a user coroutine can await a host Promise', async () => {
        const lua = mk();
        const co = lua.create_coroutine(body);
        expect(await lua.resume_async(co, 10))
          .toEqual({ status: 'suspended', values: ['user-10', 11] });
        expect(await lua.resume_async(co))
          .toEqual({ status: 'suspended', values: ['user-11', 12] });
      });

      it('the synchronous resume() still cannot — the gap this closes', () => {
        const lua = mk();
        const co = lua.create_coroutine(body);
        expect(lua.resume(co, 1).error).toMatch(/returned a Promise/);
      });

      it('runs to completion and reports dead', async () => {
        const lua = mk();
        const co = lua.create_coroutine(body);
        for (let i = 0; i < 3; i++) await lua.resume_async(co, 1);
        expect(await lua.resume_async(co)).toEqual({ status: 'dead', values: ['finished'] });
      });

      it('resolves with the same shape resume() returns, error included', async () => {
        const lua = mk();
        const co = lua.create_coroutine('return function() error("inner boom") end');
        const r = await lua.resume_async(co);
        // Reported in the result, not thrown — matching resume() exactly.
        expect(r.status).toBe('dead');
        expect(r.error).toMatch(/inner boom/);
      });

      it('a rejected host Promise arrives as the result error', async () => {
        const lua: any = new lua_native.init(
          { failing: async () => { throw new Error('host nope'); } }, ALL_LIBS);
        const co = lua.create_coroutine('return function() return failing() end');
        expect((await lua.resume_async(co)).error).toMatch(/host nope/);
      });

      it('updates the coroutine object status, like resume()', async () => {
        const lua = mk();
        const co = lua.create_coroutine(body);
        await lua.resume_async(co, 1);
        expect(co.status).toBe('suspended');
      });

      it('a coroutine nested inside it still cannot await, and says so', async () => {
        const lua = mk();
        const co = lua.create_coroutine(`
          return function()
            local inner = coroutine.create(function() return fetchUser(1) end)
            local ok, err = coroutine.resume(inner)
            coroutine.yield(tostring(err))
          end
        `);
        const r = await lua.resume_async(co);
        expect(r.values[0]).toMatch(/coroutine this run is not driving/);
      });

      it('a refused nested await does not misbind the next plain yield', async () => {
        // The stale-pending-promise defect. The stash is written before the
        // core decides whether this thread is the driven one, so a refused
        // await left a promise that the next yield was read as.
        const lua = mk();
        const co = lua.create_coroutine(`
          return function()
            local inner = coroutine.create(function() return fetchUser(99) end)
            coroutine.resume(inner)
            coroutine.yield("a plain yield")
            coroutine.yield("and another")
          end
        `);
        expect((await lua.resume_async(co)).values).toEqual(['a plain yield']);
        expect((await lua.resume_async(co)).values).toEqual(['and another']);
      });

      it('cancel() leaves the caller\'s coroutine suspended and resumable', async () => {
        // The distinguishing contract: the thread is the caller's, so
        // abandoning the run may not release it.
        const lua: any = new lua_native.init({ never: () => new Promise(() => {}) }, ALL_LIBS);
        const co = lua.create_coroutine(
          'return function() coroutine.yield(1) never() coroutine.yield(2) end');
        expect((await lua.resume_async(co)).values).toEqual([1]);
        const p = lua.resume_async(co);
        lua.cancel();
        await expect(p).rejects.toThrow(/execution cancelled/);
        expect(lua.is_busy()).toBe(false);
        expect(co.status).toBe('suspended');
        // Still drivable afterwards — the whole point. It resumes at the
        // abandoned await (which delivers nil, since nothing settled it) and
        // runs on to the next yield.
        expect(lua.resume(co)).toMatchObject({ status: 'suspended', values: [2] });
      });

      it('is one-run-at-a-time', async () => {
        const lua = mk();
        const co = lua.create_coroutine(body);
        const p = lua.resume_async(co, 1);
        expect(() => lua.resume_async(co)).toThrow(/busy with an async operation/);
        await p;
      });

      it('refuses a coroutine from another context', async () => {
        const lua = mk();
        const other: any = new lua_native.init({}, ALL_LIBS);
        await expect(other.resume_async(lua.create_coroutine(body)))
          .rejects.toThrow(/different Lua context/);
      });

      it('refuses a released coroutine', async () => {
        const lua = mk();
        const co = lua.create_coroutine(body);
        lua.release(co);
        await expect(lua.resume_async(co)).rejects.toThrow(/has been released/);
      });

      it('rejects a non-coroutine object', () => {
        expect(() => mk().resume_async({})).toThrow(/Invalid coroutine object/);
        expect(() => mk().resume_async()).toThrow(/requires a coroutine object/);
      });

      it('a JavaScript function as a resume value is callable from Lua', async () => {
        // See 'a JavaScript function as an argument' under call_async.
        const lua = mk();
        const co = lua.create_coroutine(`
          return function(g)
            local h = coroutine.yield(g(4))
            return h.f(fetchUser(2))
          end
        `);
        expect(await lua.resume_async(co, (x: number) => x * 10))
          .toEqual({ status: 'suspended', values: [40] });
        expect(await lua.resume_async(co, { f: (s: string) => s + '!' }))
          .toEqual({ status: 'dead', values: ['user-2!'] });
      });
    });

    describe('P1b: Symbol.asyncIterator', () => {
      const mk = () => new (lua_native as any).init({
        fetchUser: async (id: number) => { await new Promise(r => setTimeout(r, 1)); return `user-${id}`; },
      }, ALL_LIBS);
      const body = `
        return function()
          for i = 1, 3 do coroutine.yield(fetchUser(i)) end
          return "done"
        end
      `;

      it('for await drives a coroutine that awaits', async () => {
        const lua: any = mk();
        const seen: any[] = [];
        for await (const v of lua.create_coroutine(body)) seen.push(v);
        expect(seen).toEqual(['user-1', 'user-2', 'user-3']);
      });

      it('the final return is discarded, as the generator contract requires', async () => {
        const lua: any = mk();
        const seen: any[] = [];
        for await (const v of lua.create_coroutine(body)) seen.push(v);
        expect(seen).not.toContain('done');
      });

      it('breaking out leaves the coroutine suspended and resumable', async () => {
        const lua: any = mk();
        const co = lua.create_coroutine(body);
        const seen: any[] = [];
        for await (const v of co) { seen.push(v); if (seen.length === 2) break; }
        expect(seen).toEqual(['user-1', 'user-2']);
        expect(co.status).toBe('suspended');
        expect((await lua.resume_async(co)).values).toEqual(['user-3']);
      });

      it('each call mints an independent cursor over the one thread', async () => {
        const lua: any = mk();
        const co = lua.create_coroutine(body);
        const a = co[Symbol.asyncIterator]();
        const b = co[Symbol.asyncIterator]();
        expect((await a.next()).value).toBe('user-1');
        expect((await b.next()).value).toBe('user-2');   // same thread, next step
      });

      it('an already-dead coroutine ends the iteration rather than erroring', async () => {
        const lua: any = mk();
        const co = lua.create_coroutine(body);
        for await (const _ of co) { /* drain */ }
        const seen: any[] = [];
        for await (const v of co) seen.push(v);
        expect(seen).toEqual([]);
      });

      it('a Lua error inside the coroutine rejects the iteration', async () => {
        const lua: any = mk();
        const co = lua.create_coroutine('return function() error("iter boom") end');
        await expect((async () => { for await (const _ of co) { /* */ } })())
          .rejects.toThrow(/iter boom/);
      });

      it('a cursor whose method was destructured still works', async () => {
        // The state is shared_ptr-owned and every root holds its own copy, so a
        // detached `next` keeps it alive (H3 / L6).
        const lua: any = mk();
        const it = lua.create_coroutine(body)[Symbol.asyncIterator]();
        const { next } = it;
        expect((await next.call(it)).value).toBe('user-1');
      });

      it('a pending step survives dropping the iterator that made it', async () => {
        // The mapper closure can outlive `next` and the iterator; it roots the
        // cursor state itself for exactly this case.
        const lua: any = mk();
        let it: any = lua.create_coroutine(body)[Symbol.asyncIterator]();
        const p = it.next();
        it = null;
        global.gc?.();
        expect((await p).value).toBe('user-1');
      });

      it('the synchronous iterator is still present and still synchronous', () => {
        const lua: any = mk();
        const co = lua.create_coroutine(
          'return function() coroutine.yield(1) coroutine.yield(2) end');
        expect([...co]).toEqual([1, 2]);
      });

      it('next(fn) hands Lua a callable function', async () => {
        // See 'a JavaScript function as an argument' under call_async.
        const lua: any = mk();
        const co = lua.create_coroutine(
          'return function(g) local h = coroutine.yield(g(4))  coroutine.yield(h(fetchUser(1))) end');
        const it = co[Symbol.asyncIterator]();
        expect(await it.next((x: number) => x * 10)).toEqual({ value: 40, done: false });
        expect(await it.next((s: string) => s + '!')).toEqual({ value: 'user-1!', done: false });
      });

      // resume_async refused a second run; the cursor reached the same code
      // without the check. Its run replaced the first one's promise and then
      // drove the *first* run's thread: the first promise never settled, and
      // the cursor's coroutine was reported dead though its body never ran.
      describe('next() while another async run is in flight', () => {
        const yielder = 'return function() coroutine.yield("from the coroutine") end';

        it('is refused while execute_async is suspended, and both survive', async () => {
          let release!: (v: unknown) => void;
          const lua: any = new lua_native.init(
            { gate: () => new Promise((r) => { release = r; }) }, ALL_LIBS);
          const co = lua.create_coroutine(yielder);
          const it = co[Symbol.asyncIterator]();
          const first = lua.execute_async('local v = gate()  return v');

          // A rejection, not a throw: the cursor settles a promise for
          // everything, so `for await` sees it through its normal channel.
          const step = it.next();
          expect(step).toBeInstanceOf(Promise);
          await expect(step).rejects.toThrow(/busy with an async operation/);
          expect(co.status).toBe('suspended');
          expect(lua.is_busy()).toBe(true);

          release(1);
          expect(await first).toBe(1);
          // Refused, not broken: the same cursor drives the coroutine once the
          // context is free, as the synchronous cursor does after its throw.
          expect(await it.next()).toEqual({ value: 'from the coroutine', done: false });
        });

        it('is refused while a worker run owns the state', async () => {
          const lua: any = mk();
          const co = lua.create_coroutine(yielder);
          const it = co[Symbol.asyncIterator]();
          const worker = lua.execute_script_async('local n = 0  for i = 1, 2e6 do n = n + i end  return n');
          // Before the fix this converted the argument and resumed a coroutine
          // on the main thread while the worker ran the same lua_State.
          await expect(it.next(() => 1)).rejects.toThrow(/busy with an async operation/);
          expect(typeof (await worker)).toBe('number');
          expect(lua.info().bindingRefs.callbacks).toBe(1);   // fetchUser alone
          expect(await it.next()).toEqual({ value: 'from the coroutine', done: false });
        });

        it('for await surfaces the refusal as a rejection', async () => {
          let release!: (v: unknown) => void;
          const lua: any = new lua_native.init(
            { gate: () => new Promise((r) => { release = r; }) }, ALL_LIBS);
          const co = lua.create_coroutine(yielder);
          const first = lua.execute_async('local v = gate()  return v');
          await expect((async () => { for await (const _ of co) { /* */ } })())
            .rejects.toThrow(/busy with an async operation/);
          release('ok');
          expect(await first).toBe('ok');
        });
      });
    });

    describe('P3: close(coroutine)', () => {
      const mk = (notes: string[]) => {
        const lua: any = new lua_native.init(
          { note: (s: string) => { notes.push(s); } }, ALL_LIBS);
        return lua;
      };
      const body = `
        return function()
          local guard <close> = setmetatable({}, { __close = function() note("closed") end })
          for i = 1, 5 do coroutine.yield(i) end
        end
      `;

      it('runs a suspended coroutine\'s to-be-closed variables', () => {
        const notes: string[] = [];
        const lua = mk(notes);
        const co = lua.create_coroutine(body);
        lua.resume(co);
        expect(notes).toEqual([]);
        lua.close(co);
        expect(notes).toEqual(['closed']);
        expect(co.status).toBe('dead');
      });

      it('covers the case the iterator contract creates: break, then close', () => {
        const notes: string[] = [];
        const lua = mk(notes);
        const co = lua.create_coroutine(body);
        for (const v of co) { if (v === 2) break; }
        expect(co.status).toBe('suspended');
        expect(notes).toEqual([]);         // the resource is still held
        lua.close(co);
        expect(notes).toEqual(['closed']);
      });

      it('is idempotent', () => {
        const notes: string[] = [];
        const lua = mk(notes);
        const co = lua.create_coroutine(body);
        lua.resume(co);
        lua.close(co);
        lua.close(co);
        expect(notes).toEqual(['closed']);
      });

      it('is a no-op on a coroutine that already ran to completion', () => {
        const notes: string[] = [];
        const lua = mk(notes);
        const co = lua.create_coroutine(body);
        for (const _ of co) { /* drain */ }
        expect(notes).toEqual(['closed']);   // Lua closed it on normal exit
        expect(() => lua.close(co)).not.toThrow();
        expect(notes).toEqual(['closed']);
      });

      it('a resume after close reports dead', () => {
        const lua = mk([]);
        const co = lua.create_coroutine(body);
        lua.resume(co);
        lua.close(co);
        expect(lua.resume(co).status).toBe('dead');
      });

      it('a throwing __close surfaces, and the thread is still dead', () => {
        const lua: any = new lua_native.init(
          { boom: () => { throw new Error('close failed'); } }, ALL_LIBS);
        const co = lua.create_coroutine(`
          return function()
            local g <close> = setmetatable({}, { __close = function() boom() end })
            coroutine.yield(1)
          end
        `);
        lua.resume(co);
        expect(() => lua.close(co)).toThrow(/close failed/);
        expect(co.status).toBe('dead');
      });

      it('release() still does not close — the two stay orthogonal', () => {
        const notes: string[] = [];
        const lua = mk(notes);
        const co = lua.create_coroutine(body);
        lua.resume(co);
        lua.release(co);
        expect(notes).toEqual([]);
        // And closing a released coroutine is a silent no-op: there is no
        // pending state a caller could still be responsible for.
        expect(() => lua.close(co)).not.toThrow();
        expect(notes).toEqual([]);
      });

      it('refuses a coroutine from another context', () => {
        const lua = mk([]);
        const other: any = new lua_native.init({}, ALL_LIBS);
        expect(() => other.close(lua.create_coroutine(body)))
          .toThrow(/different Lua context/);
      });

      it('refuses a non-coroutine object, including a mislabelled marker', () => {
        const lua = mk([]);
        expect(() => lua.close({})).toThrow(/Invalid coroutine object/);
        expect(() => lua.close()).toThrow(/requires a coroutine object/);
        // A genuine External of the wrong kind must not be reinterpreted
        // (CR-15 F6).
        const handle = lua.create_table({ a: 1 });
        expect(() => lua.close({ _coroutine: (handle as any)._tableRef }))
          .toThrow(/Invalid coroutine object/);
      });
    });

    describe('P4a: set_read_handler', () => {
      const mk = (lines: string[]) => {
        let i = 0;
        const seen: any[] = [];
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_read_handler((fmt: any) => {
          seen.push(fmt);
          return i < lines.length ? lines[i++] : null;
        });
        return { lua, seen };
      };

      it('routes io.read() to the handler, defaulting to the line format', () => {
        const { lua, seen } = mk(['Ada']);
        expect(lua.execute_script('return io.read()')).toBe('Ada');
        expect(seen).toEqual(['l']);
      });

      it('converts the "n" format to a number', () => {
        const { lua } = mk(['42']);
        expect(lua.execute_script('return io.read("n")')).toBe(42);
      });

      it('yields nil for an unparseable "n"', () => {
        const { lua } = mk(['not a number']);
        expect(lua.execute_script('return tostring(io.read("n"))')).toBe('nil');
      });

      it('strips the Lua 5.3 "*" prefix so a handler sees one spelling', () => {
        const { lua, seen } = mk(['x']);
        lua.execute_script('return io.read("*l")');
        expect(seen).toEqual(['l']);
      });

      it('passes a byte count through as a number', () => {
        const { lua, seen } = mk(['x']);
        lua.execute_script('return io.read(5)');
        expect(seen).toEqual([5]);
      });

      it('calls the handler once per requested format', () => {
        const { lua, seen } = mk(['a', 'b']);
        expect(lua.execute_script('return {io.read("l", "l")}')).toEqual(['a', 'b']);
        expect(seen).toEqual(['l', 'l']);
      });

      it('null means end-of-input and arrives as nil', () => {
        const { lua } = mk([]);
        expect(lua.execute_script('return tostring(io.read())')).toBe('nil');
      });

      it('an empty string is a line, not end-of-input', () => {
        const { lua } = mk(['']);
        expect(lua.execute_script('return tostring(io.read())')).toBe('');
      });

      it('a throwing handler surfaces as a Lua error', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_read_handler(() => { throw new Error('read boom'); });
        expect(lua.execute_script('local ok, e = pcall(io.read) return tostring(e)'))
          .toMatch(/read boom/);
      });

      it('clearing restores the original io.read without an unwrap step', () => {
        const { lua } = mk(['x']);
        lua.set_read_handler(null);
        expect(lua.execute_script('return type(io.read)')).toBe('function');
      });

      it('re-installing does not stack wrappers', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_read_handler(() => 'a');
        lua.set_read_handler(() => 'b');
        lua.set_read_handler(null);
        // If the second install had nested inside the first, "the original"
        // would now be the first wrapper rather than the real io.read.
        expect(lua.execute_script('return type(io.read)')).toBe('function');
      });

      it('is re-installed across reset()', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_read_handler(() => 'after-reset');
        lua.reset();
        expect(lua.execute_script('return io.read()')).toBe('after-reset');
      });

      it('reports that it wired io.read', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        expect(lua.set_read_handler(() => 'x')).toBe(true);
        expect(lua.set_read_handler(null)).toBe(true);
      });

      // LIMITATIONS §8. Until this worked, set_read_handler under 'sandbox'
      // accepted the handler, retained it, wired nothing and returned undefined
      // — an accept-and-retain no JS caller could detect.
      describe('without the io library', () => {
        const sealed = () => new lua_native.init({}, { libraries: 'sandbox' }) as any;

        it('synthesizes a minimal io table and wires the handler', () => {
          const lua = sealed();
          expect(lua.execute_script('return tostring(io)')).toBe('nil');
          expect(lua.set_read_handler((fmt: any) => (fmt === 'n' ? '42' : 'Ada'))).toBe(true);
          expect(lua.execute_script('return io.read()')).toBe('Ada');
          expect(lua.execute_script('return io.read("n")')).toBe(42);
        });

        it('works from a bare state too', () => {
          const lua: any = new lua_native.init({}, {});
          expect(lua.set_read_handler(() => 'bare')).toBe(true);
          expect(lua.execute_script('return io.read()')).toBe('bare');
        });

        // The synthesized table is `read` and nothing else: the point of the
        // entry is that a sealed context gains input, not that it gains io.
        it('does not widen the seal', () => {
          const lua = sealed();
          lua.set_read_handler(() => 'x');
          for (const name of ['open', 'lines', 'write', 'close', 'stdout', 'stdin', 'popen']) {
            expect(lua.execute_script(`return tostring(io.${name})`)).toBe('nil');
          }
          // and nothing else the preset cleared came back with it
          expect(lua.execute_script('return tostring(dofile)')).toBe('nil');
          expect(lua.execute_script('return tostring(loadfile)')).toBe('nil');
          expect(lua.execute_script('return tostring(require)')).toBe('nil');
          expect(lua.execute_script('return tostring(os)')).toBe('nil');
        });

        it('survives reset()', () => {
          const lua = sealed();
          lua.set_read_handler(() => 'after-reset');
          lua.reset();
          expect(lua.execute_script('return io.read()')).toBe('after-reset');
        });

        // Otherwise a temporary handler would leave `io` a table forever, and a
        // script's `if io then` would take a branch that was false before.
        it('clearing takes the synthesized table back', () => {
          const lua = sealed();
          lua.set_read_handler(() => 'x');
          expect(lua.execute_script('return type(io)')).toBe('table');
          expect(lua.set_read_handler(null)).toBe(true);
          expect(lua.execute_script('return tostring(io)')).toBe('nil');
        });

        it('re-installs after a clear', () => {
          const lua = sealed();
          lua.set_read_handler(() => 'first');
          lua.set_read_handler(null);
          expect(lua.set_read_handler(() => 'second')).toBe(true);
          expect(lua.execute_script('return io.read()')).toBe('second');
        });

        it('does not stack wrappers on re-install', () => {
          const lua = sealed();
          lua.set_read_handler(() => 'a');
          lua.set_read_handler(() => 'b');
          expect(lua.execute_script('return io.read()')).toBe('b');
          lua.set_read_handler(null);
          expect(lua.execute_script('return tostring(io)')).toBe('nil');
        });

        // CR-23 F3. "Ours" is the identity of the table this class created, not
        // whether our C function is still sitting in the `read` field. The old
        // test got both of these backwards, and each direction is a separate
        // defect: one destroys a value the caller owns, the other strands a
        // table in a sealed context that can never be removed again.
        describe('removal takes back the table it created, and only that table', () => {
          it("leaves a caller's own replacement table alone", () => {
            const lua = sealed();
            lua.set_read_handler(() => 'x');
            // The script keeps our wrapper but puts it in a table it built.
            lua.execute_script('io = { read = io.read, mine = 1 }');
            expect(lua.set_read_handler(null)).toBe(true);
            expect(lua.execute_script('return type(io)')).toBe('table');
            expect(lua.execute_script('return io.mine')).toBe(1);
          });

          it('still removes our table after a script overwrites io.read', () => {
            const lua = sealed();
            lua.set_read_handler(() => 'x');
            lua.execute_script('io.read = function() return "mine" end');
            expect(lua.set_read_handler(null)).toBe(true);
            expect(lua.execute_script('return tostring(io)')).toBe('nil');
          });

          // The consequence of getting the previous case wrong: the tracking was
          // cleared for a removal that never happened, so the table outlived
          // every later attempt to take it back.
          it('does not strand a table across install / overwrite / remove cycles', () => {
            const lua = sealed();
            for (let i = 0; i < 3; i++) {
              expect(lua.set_read_handler(() => 'h')).toBe(true);
              lua.execute_script('io.read = function() return "mine" end');
              expect(lua.set_read_handler(null)).toBe(true);
              expect(lua.execute_script('return tostring(io)')).toBe('nil');
            }
          });
        });
      });

      // A real io library keeps the old semantics exactly: the wrapper stays
      // installed on clear and falls through to the original io.read.
      it('clearing leaves a real io library intact', () => {
        const { lua } = mk(['x']);
        lua.set_read_handler(null);
        expect(lua.execute_script('return type(io)')).toBe('table');
        expect(lua.execute_script('return type(io.read)')).toBe('function');
        expect(lua.execute_script('return type(io.open)')).toBe('function');
      });

      it('refuses a non-table global io rather than overwriting it', () => {
        const lua: any = new lua_native.init({}, { libraries: 'sandbox' });
        lua.execute_script('io = 42');
        expect(lua.set_read_handler(() => 'x')).toBe(false);
        expect(lua.execute_script('return io')).toBe(42);
      });

      // The refusal must not retain the JS function: a handler that can never
      // fire is the defect this whole group is about.
      it('does not retain a handler it refused to wire', () => {
        const lua: any = new lua_native.init({}, { libraries: 'sandbox' });
        expect(lua.set_read_handler(() => 'live')).toBe(true);
        lua.execute_script('io = 42');
        expect(lua.set_read_handler(() => 'refused')).toBe(false);
        // reset() replays retained handlers; nothing should be replayed here.
        lua.reset();
        expect(lua.execute_script('return tostring(io)')).toBe('nil');
      });

      // CR-23 F2. The format token is metadata the binding mints, so it must not
      // be affected by an option about what Lua *strings* become — the declared
      // signature says `string | number` and every documented example compares
      // it with ===. The file reader's path argument was always minted directly;
      // these two channels now agree.
      describe('the format token and the return value under binaryStrings', () => {
        const bin = () => new lua_native.init({}, { libraries: 'all', binaryStrings: true }) as any;

        it('passes the format as a string, not as bytes', () => {
          const lua = bin();
          const seen: any[] = [];
          lua.set_read_handler((fmt: any) => { seen.push(fmt); return 'x'; });
          lua.execute_script('io.read("n")');
          lua.execute_script('io.read("a")');
          lua.execute_script('io.read()');
          expect(seen).toEqual(['n', 'a', 'l']);
          expect(seen.every((s) => typeof s === 'string')).toBe(true);
        });

        it('passes a byte-count format as a number', () => {
          const lua = bin();
          let seen: any;
          lua.set_read_handler((fmt: any) => { seen = fmt; return 'xxxxx'; });
          lua.execute_script('io.read(5)');
          expect(seen).toBe(5);
        });

        it('accepts a Uint8Array return as exact bytes', () => {
          const lua = bin();
          lua.set_read_handler(() => new Uint8Array([0xff, 0x41, 0x00]));
          expect(lua.execute_script('local s = io.read() return {string.byte(s, 1, -1)}'))
            .toEqual([255, 65, 0]);
        });

        it('accepts bytes in the default mode too — the inbound path always did', () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          lua.set_read_handler(() => new Uint8Array([0xfe, 0x42]));
          expect(lua.execute_script('local s = io.read() return {string.byte(s, 1, -1)}'))
            .toEqual([254, 66]);
        });

        it('leaves a string return and the default mode unchanged', () => {
          const lua: any = new lua_native.init({}, ALL_LIBS);
          const seen: any[] = [];
          lua.set_read_handler((fmt: any) => { seen.push(fmt); return fmt === 'n' ? '42' : 'text'; });
          expect(lua.execute_script('return io.read()')).toBe('text');
          expect(lua.execute_script('return io.read("n")')).toBe(42);
          expect(seen).toEqual(['l', 'n']);
        });
      });
    });

    describe('P4b: set_file_reader', () => {
      const mk = (files: Record<string, string>, opts: any = { libraries: 'sandbox' }) => {
        const lua: any = new lua_native.init({}, opts);
        lua.set_file_reader((p: string) =>
          Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null);
        return lua;
      };

      it('brings dofile/loadfile back under the sandbox preset', () => {
        const bare: any = new lua_native.init({}, { libraries: 'sandbox' });
        expect(bare.execute_script('return tostring(dofile)')).toBe('nil');
        const lua = mk({ '/a.lua': 'return 2' });
        expect(lua.execute_script('return dofile("/a.lua")')).toBe(2);
      });

      it('loadfile returns a callable chunk', () => {
        const lua = mk({ '/a.lua': 'return 1 + 1' });
        expect(lua.execute_script('return loadfile("/a.lua")()')).toBe(2);
      });

      it('dofile passes every return value through', () => {
        const lua = mk({ '/m.lua': 'return 1, 2, 3' });
        expect(lua.execute_script('return {dofile("/m.lua")}')).toEqual([1, 2, 3]);
      });

      it('a missing file is nil+message from loadfile and a raise from dofile', () => {
        const lua = mk({});
        expect(lua.execute_script(
          'local f, e = loadfile("/nope") return tostring(f) .. "|" .. tostring(e)'))
          .toMatch(/^nil\|cannot open \/nope/);
        expect(lua.execute_script('local ok, e = pcall(dofile, "/nope") return tostring(e)'))
          .toMatch(/cannot open \/nope/);
      });

      it('never touches the real filesystem', () => {
        // The rule that makes the behaviour non-data-dependent: with a reader
        // installed, the reader is the only source.
        const real = path.join(__dirname, '..', 'fixtures');
        const lua = mk({});
        expect(lua.execute_script(
          `local ok, e = pcall(dofile, ${JSON.stringify(path.join(real, 'simple.lua'))}) return tostring(e)`))
          .toMatch(/cannot open/);
      });

      it('an empty string is a valid empty file, not a missing one', () => {
        const lua = mk({ '/empty.lua': '' });
        // An empty chunk is valid and returns nothing — distinct from the
        // raise a missing file produces.
        expect(lua.execute_script('return select("#", dofile("/empty.lua"))')).toBe(0);
      });

      it('rejects bytecode, so a reader cannot route around allowBytecode', () => {
        const compiler: any = new lua_native.init({}, ALL_LIBS);
        const bc = compiler.compile('return 7').toString('latin1');
        const lua = mk({ '/bc.lua': bc });
        expect(lua.execute_script(
          'local f, e = loadfile("/bc.lua") return tostring(f) .. "|" .. tostring(e)'))
          .toMatch(/^nil\|.*binary chunk/);
      });

      it('reports a syntax error the way loadfile does', () => {
        const lua = mk({ '/bad.lua': 'this is not lua' });
        expect(lua.execute_script(
          'local f, e = loadfile("/bad.lua") return tostring(f) .. "|" .. tostring(e)'))
          .toMatch(/^nil\|\/bad\.lua:1:/);
      });

      it('requires a filename — there is no virtual stdin', () => {
        const lua = mk({});
        expect(lua.execute_script('local ok, e = pcall(dofile) return tostring(e)'))
          .toMatch(/a filename is required/);
      });

      it('a throwing reader surfaces', () => {
        const lua: any = new lua_native.init({}, { libraries: 'sandbox' });
        lua.set_file_reader(() => { throw new Error('reader boom'); });
        expect(lua.execute_script('local ok, e = pcall(dofile, "/x") return tostring(e)'))
          .toMatch(/reader boom/);
      });

      it('is re-installed across reset()', () => {
        const lua = mk({ '/a.lua': 'return 2' });
        lua.reset();
        expect(lua.execute_script('return dofile("/a.lua")')).toBe(2);
      });

      it('clearing removes the overrides', () => {
        const lua = mk({ '/a.lua': 'return 2' });
        lua.set_file_reader(null);
        expect(lua.execute_script('return tostring(dofile) .. "/" .. tostring(loadfile)'))
          .toBe('nil/nil');
      });

      it('leaves require() alone — that is add_searcher\'s job', () => {
        const lua: any = new lua_native.init({}, ALL_LIBS);
        lua.set_file_reader(() => 'return 1');
        lua.add_searcher((name: string) => (name === 'virt' ? 'return "from searcher"' : null));
        // Parenthesised: require returns the module plus its loader data in
        // Lua 5.4+, and only the first is the point here.
        expect(lua.execute_script('return (require("virt"))')).toBe('from searcher');
      });
    });
  });

  // Four ways the WASM binding once answered differently (docs/WASM.md, "The
  // permitted differences"). Each is the same on both targets now.
  describe('same on both targets', () => {
    it('gives the event loop its turn during execute_script_async', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let turns = 0;
      const timer = setInterval(() => { turns++; }, 1);
      expect(await lua.execute_script_async('local x = 0; for i = 1, 3e7 do x = x + i end; return x')).toBe(450000015000000);
      clearInterval(timer);
      expect(turns).toBeGreaterThan(2);
    });

    it('defers a handle finalizer that runs in the middle of a deferred run', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('keep = {}');
      const handles = Array.from({ length: 50 }, () => lua.execute_script('return function() return 1 end') as any);
      const run = lua.execute_script_async('local t = {}; for i = 1, 5e6 do t[i % 100] = { i } end; return #t');
      const timer = setInterval(() => {
        handles.length = Math.max(0, handles.length - 5);
        (globalThis as any).gc?.();
      }, 1);
      expect(await run).toBe(99);
      clearInterval(timer);
      expect(lua.execute_script('return 6 * 7')).toBe(42);
    });

    it('refuses the context while a deferred run is in the middle, and not others', async () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      const other = new lua_native.init({}, ALL_LIBS);
      const run = lua.execute_script_async('local x = 0; for i = 1, 3e7 do x = x + i end; return x');
      let seen = '';
      let answer: unknown;
      const timer = setInterval(() => {
        try { lua.execute_script('return 1'); } catch (e: any) { seen = e.message; }
        answer = other.execute_script('return 1');
      }, 1);
      await run;
      clearInterval(timer);
      expect(seen).toMatch(/busy|async/i);
      expect(answer).toBe(1);
      expect(() => lua.reset()).not.toThrow();
    });

    it('converts a table with its keys in byte order', () => {
      const lua = new lua_native.init({}, {});
      const keys = (script: string) => Object.keys(lua.execute_script(script) as object).join();
      expect(keys('return {one=1,two=2,three=3,four=4,five=5,six=6,seven=7,eight=8}'))
        .toBe('eight,five,four,one,seven,six,three,two');
      expect(keys('return {b=1,B=1,["é"]=1,a=1,[""]=1}')).toBe(',B,a,b,é');
    });

    it('hands out functions that look native', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      const table = lua.create_table({ a: 1 });
      const iterator = table[Symbol.iterator]();
      const coro = lua.create_coroutine('return function() end');
      const shared: any = lua_native.createSharedTable({});
      const functions: Record<string, any> = {
        luaFunction: lua.execute_script('return function() end'),
        get: table.get,
        '[Symbol.iterator]': table[Symbol.iterator],
        next: iterator.next,
        return: coro[Symbol.iterator]().return,
        gc: lua.gc,
        sync: shared.sync,
        createSharedTable: lua_native.createSharedTable,
        LuaContext: lua_native.init,
        SharedTable: shared.constructor,
      };
      // V8 decides whether a function that is not strict has these two: up to some
      // version it does, each null, and in Node 26 it does not. A native function
      // is one of those, so ask the engine. The WASM shell defines them by hand.
      const sloppy = new Function('');
      const own = (key: string) => (observed === 'native'
        ? Object.getOwnPropertyDescriptor(sloppy, key)
        : { value: null, writable: false, enumerable: false, configurable: false });
      for (const [name, fn] of Object.entries(functions)) {
        expect(Object.getOwnPropertyDescriptor(fn, 'arguments'), name).toEqual(own('arguments'));
        expect(Object.getOwnPropertyDescriptor(fn, 'caller'), name).toEqual(own('caller'));
        expect(fn.name).toBe(name);
        expect(fn.length, name).toBe(0);
        expect(fn.prototype.constructor, name).toBe(fn);
        expect(String(fn), name).toMatch(/\[native code\]/);
      }
      expect(lua.constructor).toBe(lua_native.init);
      expect(lua).toBeInstanceOf(lua_native.init);
      class Sub extends (lua_native.init as any) {}
      const sub: any = new Sub({}, {});
      expect(Object.getPrototypeOf(sub)).toBe(Sub.prototype);
      expect(sub.execute_script('return 1')).toBe(1);
    });

    it('begins the stack of an error it constructs at the caller', () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      const first = (error: any) => String(error.stack).split('\n').find(line => /^\s+at /.test(line));
      const thrownBy = (fn: () => unknown) => { try { fn(); } catch (e) { return e; } throw new Error('did not throw'); };
      const shared: any = lua_native.createSharedTable({});
      const doors: Record<string, () => unknown> = {
        method: () => lua.set_global(),
        constructor: () => new (lua_native.init as any)({}, { libraries: 5 }),
        'no new': () => (lua_native.init as any)(),
        receiver: () => lua.gc.call({}),
        shared: () => shared.get(),
        createSharedTable: () => (lua_native as any).createSharedTable(5),
        'table handle': () => lua.create_table({}).get(),
      };
      for (const [name, door] of Object.entries(doors)) {
        function marker() { return door(); }
        expect(first(thrownBy(marker)), name).toMatch(/lua-native\.spec/);
      }
      // Nested: the frame is the callback's, not the outer caller's.
      const nested: any = new lua_native.init({ cb: () => {
        function innerCaller() { lua.set_global(); }
        return first(thrownBy(innerCaller));
      } }, {});
      expect(nested.execute_script('return cb()')).toMatch(/innerCaller/);
      // A hostile formatter changes nothing but its own answer.
      const had = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
      const limit = Error.stackTraceLimit;
      try {
        (Error as any).prepareStackTrace = () => { throw new Error('formatter'); };
        expect(() => lua.set_global()).toThrow(/Expected string name/);
        delete (Error as any).prepareStackTrace;
        expect(lua.execute_script('return 7')).toBe(7);
      } finally {
        if (had) Object.defineProperty(Error, 'prepareStackTrace', had);
      }
      expect(Error.stackTraceLimit).toBe(limit);
    });

    it('knows a promise made in another realm', async () => {
      const foreign = (code: string) => vm.runInNewContext(code);
      class Instance { x = 1; then = 'not a function'; }
      const lua: any = new lua_native.init({
        resolved: () => foreign('Promise.resolve(5)'),
        rejected: () => foreign('Promise.reject(new Error("from elsewhere"))'),
        sub: () => foreign('(class S extends Promise {}).resolve(6)'),
        bare: () => Object.setPrototypeOf(Object.assign(Promise.resolve(1), {}), null),
        plain: () => foreign('({ a: 1 })'),
        instance: () => new Instance(),
      }, ALL_LIBS);
      expect(await lua.execute_async('return resolved(), sub(), plain().a, instance().x')).toEqual([5, 6, 1, 1]);
      await expect(lua.execute_async('return rejected()')).rejects.toThrow(/from elsewhere/);
      await expect(lua.execute_async('return bare()')).rejects.toThrow(/no callable 'then'/);
      expect(() => lua.execute_script('return resolved()')).toThrow(/returned a Promise/);
    });

    it('asks the engine what a promise is', async () => {
      class Sub extends Promise<any> {}
      const own: any = Promise.resolve(3);
      own.then = own.then.bind(own);
      let touched = 0;
      const lua: any = new lua_native.init({
        forged: () => Object.create(Promise.prototype),
        forgedThen: () => Object.create(Promise.prototype, { then: { get() { touched++; return () => {}; } } }),
        real: () => Promise.resolve(1),
        sub: () => Sub.resolve(2),
        own: () => own,
      }, ALL_LIBS);
      expect(await lua.execute_async('return type(forged()), type(forgedThen()), real(), sub(), own()'))
        .toEqual(['table', 'table', 1, 2, 3]);
      expect(touched).toBe(0);
      expect(lua.execute_script('return type(forged())')).toBe('table');
      expect(() => lua.execute_script('return real()')).toThrow(/returned a Promise/);
    });
  });

  // Each of these took the process down (SIGABRT, SIGBUS or SIGSEGV) before
  // December 2026, so a regression here ends the run rather than failing a test.
  describe('crashes found by the December 2026 audit', () => {
    describe('arguments larger than what maxMemory has left', () => {
      const LIMIT = { libraries: 'all' as const, maxMemory: 512 * 1024 };
      const big = 'x'.repeat(2 * 1024 * 1024);
      const OOM = /not enough memory/;
      const stillWorks = (lua: any) => expect(lua.execute_script('return 1 + 1')).toBe(2);

      it('throws from a function handle and from call()', () => {
        const lua: any = new lua_native.init({}, LIMIT);
        const len = lua.execute_script('function len(s) return #s end return len');
        expect(() => len(big)).toThrow(OOM);
        expect(() => lua.call('len', big)).toThrow(OOM);
        expect(() => len({ nested: [big] })).toThrow(OOM);
        expect(len('ok')).toBe(2);
        stillWorks(lua);
      });

      it('reports it from resume(), and leaves the coroutine resumable', () => {
        const lua: any = new lua_native.init({}, LIMIT);
        const co = lua.create_coroutine('return function(a) local b = coroutine.yield(a) return b end');
        expect(lua.resume(co, 1, big).error).toMatch(OOM);
        // Nothing of the failed call is left on the thread: the function is
        // still what the next resume starts, with only its own argument.
        expect(lua.resume(co, 'first').values).toEqual(['first']);
        expect(lua.resume(co, 'a', big).error).toMatch(OOM);
        expect(lua.resume(co, 'second').values).toEqual(['second']);
        stillWorks(lua);
      });

      it('rejects from call_async, resume_async and an awaited Promise', async () => {
        const lua: any = new lua_native.init({ fetchBig: async () => big }, LIMIT);
        lua.execute_script('function len(s) return #s end');
        await expect(lua.call_async('len', big)).rejects.toThrow(OOM);
        const co = lua.create_coroutine('return function(s) return #s end');
        expect((await lua.resume_async(co, big)).error).toMatch(OOM);
        await expect(lua.execute_async('return #fetchBig()')).rejects.toThrow(OOM);
        stillWorks(lua);
      });

      it('holds when it was the script that used the memory up', () => {
        const lua: any = new lua_native.init({}, { libraries: 'sandbox', maxMemory: 1024 * 1024 });
        const len = lua.execute_script(`
          kept = {}
          local n = 0
          for _, size in ipairs({ 65536, 4096, 256, 48 }) do
            while pcall(function() n = n + 1; kept[n] = string.rep('x', size) .. n end) do end
          end
          return function(s) return #s end
        `);
        // Whether this one fits depends on the build; that it answers does not.
        for (const size of [100, 1000, 8000, 64000]) {
          try { expect(len('q'.repeat(size))).toBe(size); } catch (e: any) { expect(e.message).toMatch(OOM); }
        }
        expect(() => len('q'.repeat(512 * 1024))).toThrow(OOM);
      });

      it('still converts and refuses arguments as before', () => {
        const lua: any = new lua_native.init({}, { libraries: 'all', strictConversion: true });
        const id = lua.execute_script('return function(...) return ... end');
        expect(id(1, 'two', true, { a: [3] })).toEqual([1, 'two', true, { a: [3] }]);
        expect(() => id(7, [1, null, 2])).toThrow(/strict conversion/);
        const co = lua.create_coroutine('return function(a) return a end');
        expect(lua.resume(co, 7, [1, null, 2]).error).toMatch(/strict conversion/);
        expect(lua.resume(co, 'A').values).toEqual(['A']);
      });
    });

    describe('acting on a coroutine from inside it', () => {
      const BODY = 'return function() local t = {1, 2, 3} local a = host(1, 2, 3) coroutine.yield(a + #t) return "end" end';
      const inside = (act: (lua: any, co: any) => void) => {
        let co: any;
        const lua: any = new lua_native.init({ host: () => { act(lua, co); return 5; } }, ALL_LIBS);
        co = lua.create_coroutine(BODY);
        return { lua, co };
      };

      it('close() refuses a running coroutine, which then carries on', () => {
        let message = '';
        const { lua, co } = inside((l, c) => {
          try { l.close(c); } catch (e: any) { message = e.message; }
        });
        expect(lua.resume(co)).toEqual({ status: 'suspended', values: [8] });
        expect(message).toBe('cannot close a running coroutine');
        expect(co.status).toBe('suspended');
        lua.close(co);
        expect(co.status).toBe('dead');
      });

      it('close() refuses a coroutine waiting on one it resumed', () => {
        let outer: any;
        let message = '';
        const lua: any = new lua_native.init({
          host: () => { try { lua.close(outer); } catch (e: any) { message = e.message; } },
        }, ALL_LIBS);
        outer = lua.create_coroutine(
          'return function() coroutine.wrap(function() host() end)() return "done" end');
        expect(lua.resume(outer).values).toEqual(['done']);
        expect(message).toBe('cannot close a running coroutine');
      });

      it('close() refuses a coroutine whose __close handler is running', () => {
        let co: any;
        let message = '';
        const lua: any = new lua_native.init({
          host: () => { try { lua.close(co); } catch (e: any) { message = e.message; } },
        }, ALL_LIBS);
        co = lua.create_coroutine(`return function()
          local guard <close> = setmetatable({}, { __close = function() host() end })
          coroutine.yield(1)
        end`);
        lua.resume(co);
        lua.close(co);
        expect(message).toBe('cannot close a running coroutine');
        expect(co.status).toBe('dead');
      });

      it('release() of a running coroutine does not let the collector take it', () => {
        const { lua, co } = inside((l, c) => {
          l.release(c);
          l.execute_script('collectgarbage() local t = {} for i = 1, 20000 do t[i] = {i} end collectgarbage()');
        });
        expect(lua.resume(co).values).toEqual([8]);
        expect(() => lua.resume(co)).toThrow(/released/);
        expect(lua.execute_script('collectgarbage() return 1')).toBe(1);
      });

      it('resume() and resume_async() refuse a running coroutine and leave it alone', async () => {
        const errors: string[] = [];
        let pending: Promise<any> | undefined;
        const { lua, co } = inside((l, c) => {
          errors.push(l.resume(c, 1).error);
          pending = l.resume_async(c, 1);
        });
        const first = lua.resume(co);
        errors.push((await pending!).error);
        expect(first.values).toEqual([8]);
        for (const e of errors) expect(e).toMatch(/^cannot resume non-suspended coroutine/);
        expect(lua.resume(co).values).toEqual(['end']);
      });
    });

    it('cursors refuse to step while an async run owns the state, then continue', async () => {
      const lua: any = new lua_native.init({}, ALL_LIBS);
      lua.execute_script('H = {} for i = 1, 100 do H[i] = i end');
      const table = lua.get_global_ref('H')[Symbol.iterator]();
      const co = lua.create_coroutine('return function() for i = 1, 5 do coroutine.yield(i) end end');
      const sync = co[Symbol.iterator]();
      const async_ = co[Symbol.asyncIterator]();
      expect(table.next().value).toEqual([1, 1]);
      expect(sync.next().value).toBe(1);

      const run = lua.execute_script_async('local n = 0 for i = 1, 1e6 do n = n + 1 end return n');
      expect(() => table.next()).toThrow(/busy with an async operation/);
      expect(() => sync.next()).toThrow(/busy with an async operation/);
      await expect(async_.next()).rejects.toThrow(/busy with an async operation/);
      expect(await run).toBe(1e6);

      expect(table.next().value).toEqual([2, 2]);
      expect(sync.next().value).toBe(2);
      expect((await async_.next()).value).toBe(3);
    });

    it('a path longer than maxMemory allows is an error, not an abort', async () => {
      const lua: any = new lua_native.init({}, { libraries: 'all', maxMemory: 256 * 1024 });
      const long = '/' + 'a'.repeat(1024 * 1024);
      expect(() => lua.execute_file(long)).toThrow(/not enough memory/);
      expect(() => lua.compile_file(long)).toThrow(/not enough memory/);
      await expect(lua.execute_file_async(long)).rejects.toThrow(/not enough memory/);
      expect(lua.execute_script('return 1')).toBe(1);
    });

    it('every maxMemory either constructs a context or throws', () => {
      const variants: any[] = [
        {}, { libraries: 'all' }, { libraries: 'sandbox' },
        { libraries: 'all', filesystem: 'deny', allowBytecode: false, timeout: 100 },
      ];
      for (const options of variants) {
        let refused = 0;
        let built = 0;
        for (let maxMemory = 500; maxMemory <= 60000; maxMemory += 500) {
          try {
            const lua: any = new lua_native.init({ cb: () => 1 }, { ...options, maxMemory });
            built++;
            try { lua.reset(); } catch (e: any) { expect(e.message).toMatch(/memory|Lua state/); }
          } catch (e: any) {
            expect(e.message).toMatch(/not enough memory|Failed to create Lua state/);
            refused++;
          }
        }
        // Both answers were reached, so the band between them was crossed.
        expect(refused).toBeGreaterThan(0);
        expect(built).toBeGreaterThan(0);
      }
    });
  });

  describe('wrong answers found by the December 2026 audit', () => {
    const ALL = { libraries: 'all' as const };
    const make = (options: any = ALL, callbacks: any = {}): any => new lua_native.init(callbacks, options);

    describe('a key named __proto__', () => {
      it('is an own property of the converted table, at every depth', () => {
        const t = make().execute_script('return { n = 1, ["__proto__"] = { admin = true }, sub = { ["__proto__"] = { admin = true } } }');
        for (const o of [t, t.sub]) {
          expect(Object.getPrototypeOf(o)).toBe(Object.prototype);
          expect(o.admin).toBeUndefined();
          expect(Object.getOwnPropertyDescriptor(o, '__proto__')).toEqual(
            { value: { admin: true }, writable: true, enumerable: true, configurable: true });
        }
      });

      it('survives the round trip', () => {
        const lua = make();
        lua.set_global('t', lua.execute_script('return { ["__proto__"] = "x" }'));
        expect(lua.execute_script('return rawget(t, "__proto__")')).toBe('x');
      });

      it('written to a userdata, does not change the host object\'s prototype', () => {
        const lua = make();
        class Host { n = 1; }
        const host: any = new Host();
        lua.set_userdata('u', host, { readable: true, writable: true });
        lua.execute_script('u.__proto__ = { admin = true }; u.n = 2');
        expect(Object.getPrototypeOf(host)).toBe(Host.prototype);
        expect(host.admin).toBeUndefined();
        expect(host.n).toBe(2);
      });
    });

    describe('a key holding a NUL', () => {
      const KEYS = { 'a\0b': 1, 'a\0c': 2, a: 3 };
      const READ = 'return t["a\\0b"], t["a\\0c"], t.a';

      it('reaches Lua through create_table and register_module', () => {
        const lua = make();
        lua.set_global('t', lua.create_table(KEYS));
        expect(lua.execute_script(READ)).toEqual([1, 2, 3]);
        lua.register_module('m', { ...KEYS, 'f\0g': () => 'called' });
        expect(lua.execute_script(`local t = require('m') ${READ}`)).toEqual([1, 2, 3]);
        expect(lua.execute_script(`return require('m')["f\\0g"]()`)).toBe('called');
      });

      it('names the same property of a userdata from both sides', () => {
        const lua = make();
        const host: any = { ...KEYS };
        lua.set_userdata('t', host, { readable: true, writable: true });
        expect(lua.execute_script(READ)).toEqual([1, 2, 3]);
        lua.execute_script('t["a\\0b"] = 10');
        expect(host).toEqual({ ...KEYS, 'a\0b': 10 });
      });

      it('is a string key even when it starts with digits', () => {
        const lua = make();
        const p = lua.execute_script('P = setmetatable({ [12] = "int", ["12\\0x"] = "str" }, {}) return P');
        expect(p['12\0x']).toBe('str');
        expect(p['12']).toBe('int');
      });
    });

    describe('the metatabled-table Proxy', () => {
      it('delete removes the field, through __newindex like any assignment', () => {
        const lua = make();
        const p = lua.execute_script('P = setmetatable({ x = 1, y = 2 }, {}) return P');
        expect(delete p.x).toBe(true);
        expect('x' in p).toBe(false);
        expect(lua.execute_script('return P.x, P.y')).toEqual([null, 2]);
        expect(delete p.missing).toBe(true);
        expect(delete p[Symbol('s')]).toBe(true);
        const ro = lua.execute_script(`
          return setmetatable({}, { __index = { x = 1 }, __newindex = function() error('read-only') end })`);
        expect(() => { delete ro.x; }).toThrow(/read-only/);
      });

      it('defineProperty stores the value, and refuses what a field cannot be', () => {
        const lua = make();
        const p = lua.execute_script('P = setmetatable({}, {}) return P');
        Object.defineProperty(p, 'a', { value: 3 });
        Object.defineProperty(p, 'b', { value: 4, writable: true, enumerable: true, configurable: true });
        expect(lua.execute_script('return P.a, P.b')).toEqual([3, 4]);
        for (const bad of [{ get: () => 1 }, { value: 1, writable: false }, { value: 1, enumerable: false }, { value: 1, configurable: false }]) {
          expect(() => Object.defineProperty(p, 'c', bad)).toThrow(TypeError);
          expect(Reflect.defineProperty(p, 'c', bad)).toBe(false);
        }
        expect(lua.execute_script('return P.c')).toBeNull();
      });

      it('both refuse a released table', () => {
        const lua = make();
        const p = lua.execute_script('return setmetatable({ x = 1 }, {})');
        lua.release(p);
        expect(() => { delete p.x; }).toThrow(/has been released/);
        expect(() => Object.defineProperty(p, 'x', { value: 1 })).toThrow(/has been released/);
      });

      it('lists a name once when several keys share it', () => {
        const lua = make();
        expect(Object.keys(lua.execute_script('return setmetatable({ [1] = "a", ["1"] = "b", z = 1 }, {})')).sort())
          .toEqual(['1', 'z']);
        expect(Reflect.ownKeys(lua.execute_script('return setmetatable({ ["\\xFF"] = 1, ["\\xFE"] = 2 }, {})')))
          .toEqual(['\uFFFD']);
      });
    });

    describe('allowBytecode', () => {
      it('rejects a value that is not a boolean', () => {
        for (const bad of [0, 1, 'false', 'no', {}]) {
          expect(() => make({ ...ALL, allowBytecode: bad })).toThrow(/allowBytecode must be a boolean/);
        }
        const loads = 'return load(string.dump(function() return 42 end)) ~= nil';
        for (const none of [undefined, null]) {
          expect(make({ ...ALL, allowBytecode: none }).execute_script(loads)).toBe(true);
          expect(make({ libraries: 'sandbox', allowBytecode: none }).execute_script(loads)).toBe(false);
        }
      });

      it('holds against a script that has the debug library', () => {
        // Counts the bytecode loaders among every function reachable from a text
        // loader: its upvalues, and whatever the call stack shows while a reader
        // function or a hook is running.
        const search = `
          local bin = string.dump(function() return 42 end)
          local seen = {}
          local function try(f)
            if type(f) == 'function' then seen[f] = true end
          end
          local function look()
            for level = 1, 12 do
              local info = debug.getinfo(level, 'f')
              if not info then break end
              try(info.func)
            end
          end
          for _, f in ipairs({ load, loadfile, dofile, package.searchers[2] }) do
            for i = 1, 8 do try(select(2, debug.getupvalue(f, i))) end
          end
          debug.sethook(look, 'cr')
          load(function() look() return nil end)
          load('return 1'); loadfile('/nonexistent'); pcall(dofile, '/nonexistent')
          debug.sethook()
          -- Not require under the hook: its string buffer has a finalizer, and
          -- calling that with a string is memory-unsafe in any Lua. The searcher
          -- is covered by its upvalues, above.
          local found = {}
          for f in pairs(seen) do
            local ok, chunk = pcall(f, bin)
            if ok and type(chunk) == 'function' then found[#found + 1] = tostring(f) end
          end
          return #found`;
        expect(make({ ...ALL, allowBytecode: false }).execute_script(search)).toBe(0);
        // Control: the same search finds the stock loaders when they are there.
        expect(make().execute_script(search)).toBeGreaterThan(0);
      });

      it('keeps the contracts of the text loaders', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-native-guard-'));
        try {
          const file = path.join(dir, 'mod.lua');
          fs.writeFileSync(file, 'local a = ... ; if coroutine.isyieldable() then coroutine.yield("mid") end return "end", G');
          const lua = make({ ...ALL, allowBytecode: false });
          lua.set_global('F', file.replace(/\\/g, '/'));
          expect(lua.execute_script(`
            G = 'global'
            local parts, i = { 'return ', '1 + ', '2' }, 0
            local f = load(function() i = i + 1 return parts[i] end)
            local env = load('return x', 'c', 't', { x = 7 })
            local bad, msg = load('return +', '=chunk')
            return f(), env(), bad == nil, msg`))
            .toEqual([3, 7, true, expect.stringMatching(/^chunk:1:/)]);
          expect(lua.execute_script('return loadfile(F, "t", { G = "env", coroutine = coroutine })()')).toEqual(['end', 'env']);
          expect(lua.execute_script('return dofile(F)')).toEqual(['end', 'global']);
          expect(lua.execute_script(`
            local co = coroutine.wrap(function() return dofile(F) end)
            return co(), co()`)).toEqual(['mid', 'end', 'global']);
          expect(() => lua.execute_script('dofile("/nonexistent.lua")')).toThrow(/cannot open/);
          expect(() => lua.execute_script('load()')).toThrow(/bad argument #1 to 'load'/);
          expect(() => lua.execute_script('assert(load(function() return {} end))')).toThrow(/must return a string/);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });

      it('leaves a load the host supplied alone', () => {
        const calls: any[] = [];
        const lua = make({ ...ALL, allowBytecode: false }, { load: (...args: any[]) => { calls.push(args); return 'mine'; } });
        expect(lua.execute_script('return load("x")')).toBe('mine');
        expect(calls).toEqual([['x']]);
      });
    });

    describe('coroutine status after a refused resume', () => {
      const STRICT = { ...ALL, strictConversion: true };
      const BODY = 'return function(a) local b = coroutine.yield(a) return b end';

      it('is suspended, and the next resume works', async () => {
        const lua = make(STRICT);
        const co = lua.create_coroutine(BODY);
        const refused = lua.resume(co, 7, [1, null, 2]);
        expect(refused).toMatchObject({ status: 'suspended', values: [] });
        expect(refused.error).toMatch(/strict conversion/);
        expect(co.status).toBe('suspended');
        expect(lua.resume(co, 'A')).toEqual({ status: 'suspended', values: ['A'] });
        expect(await lua.resume_async(co, [1, null, 2])).toMatchObject({ status: 'suspended', error: expect.any(String) });
        expect(co.status).toBe('suspended');
        expect(await lua.resume_async(co, 'B')).toEqual({ status: 'dead', values: ['B'] });
        expect(lua.resume(co)).toMatchObject({ status: 'dead', error: expect.any(String) });
      });

      it('is suspended when only the yielded value could not cross', () => {
        const lua = make(STRICT);
        const co = lua.create_coroutine('return function() coroutine.yield({ [true] = 1 }) return "end" end');
        expect(lua.resume(co)).toMatchObject({ status: 'suspended', error: expect.stringMatching(/strict conversion/) });
        expect(lua.resume(co)).toEqual({ status: 'dead', values: ['end'] });
      });

      it('is running for one that is running, and dead for one that failed', async () => {
        let co: any;
        const inside: any[] = [];
        const lua = make(ALL, { again: () => { inside.push(lua.resume(co).status, co.status); } });
        co = lua.create_coroutine('return function() again() error("boom") end');
        expect(lua.resume(co).status).toBe('dead');
        expect(inside).toEqual(['running', 'running']);
        const other = lua.create_coroutine('return function() error("boom") end');
        expect((await lua.resume_async(other)).status).toBe('dead');
      });
    });

    it('set_file_reader takes a Uint8Array as the file\'s bytes', () => {
      const lua = make({ libraries: 'sandbox' });
      const source = 'return "caf\\xC3\\xA9", #"\u00e9"';
      for (const bytes of [new TextEncoder().encode(source), new TextEncoder().encode(source).buffer]) {
        lua.set_file_reader(() => bytes);
        expect(lua.execute_script('return dofile("x.lua")')).toEqual(['caf\u00e9', 2]);
      }
    });

    it('scripts cannot reach a host object\'s metatable', () => {
      const lua = make();
      const host = { n: 1 };
      lua.set_userdata('opaque', host);
      lua.set_userdata('proxy', host, { readable: true });
      lua.register_class('Point', { construct: (x: any) => ({ x }), methods: { getX: (self: any) => self.x } });
      expect(lua.execute_script('p = Point.new(4) return getmetatable(opaque), getmetatable(proxy), getmetatable(p)'))
        .toEqual(['userdata', 'userdata', 'Point']);
      expect(lua.execute_script('return pcall(function() getmetatable(proxy).__gc(proxy) end)')[0]).toBe(false);
      expect(lua.execute_script('return proxy.n, p:getX()')).toEqual([1, 4]);
    });

    it('the debug readers refuse a level that is not a whole number', () => {
      const errors: string[] = [];
      const depths: number[] = [];
      const lua = make(ALL, {
        probe: () => {
          for (const level of [NaN, 1.7, -1, Infinity, 2 ** 40]) {
            for (const read of ['get_locals', 'get_upvalues']) {
              try { lua[read](level); errors.push('accepted'); } catch (e: any) { errors.push(`${e.name}: ${e.message}`); }
            }
          }
          for (const maxLevels of [NaN, 1.7]) {
            try { lua.get_stack({ maxLevels }); errors.push('accepted'); } catch (e: any) { errors.push(`${e.name}: ${e.message}`); }
          }
          depths.push(lua.get_stack().length, lua.get_stack({ maxLevels: Infinity }).length);
        },
      });
      lua.execute_script('probe()');
      expect(errors).toHaveLength(12);
      for (const e of errors) expect(e).toMatch(/^RangeError: (level|maxLevels) must be a non-negative integer/);
      expect(depths[0]).toBeGreaterThan(0);
      expect(depths[1]).toBe(depths[0]);
    });

    it('libraries: undefined and null mean the option was not given', () => {
      for (const libraries of [undefined, null]) {
        expect(make({ libraries }).execute_script('return print == nil and string == nil')).toBe(true);
      }
    });
  });

  describe('wrong answers found by the second December 2026 pass', () => {
    const ALL = { libraries: 'all' as const };
    const make = (options: any = ALL, callbacks: any = {}): any => new lua_native.init(callbacks, options);

    describe('a script cannot outrun its limits by catching the error', () => {
      const ESCAPES: Record<string, string> = {
        'pcall in a loop': 'while true do pcall(function() while true do end end) end',
        'recursion through pcall': 'local function f() while true do pcall(f) end end f()',
        'a pcall of a library function': 'while true do pcall(string.rep) end',
        'xpcall with a handler that loops': 'while true do xpcall(function() while true do end end, function() while true do end end) end',
        'an ordinary error under a handler that loops':
          'local function f() while true do xpcall(function() error("x") end, function() while true do end end) end end f()',
        'a close handler that loops':
          'while true do local t <close> = setmetatable({}, { __close = function() while true do end end }) error() end',
        'a new coroutine per attempt':
          'while true do coroutine.resume(coroutine.create(function() while true do end end)) end',
        'coroutines nested in coroutines': 'local function f() while true do coroutine.resume(coroutine.create(f)) end end f()',
        'coroutines nested through wrap and pcall':
          'local function f() while true do pcall(coroutine.wrap, f) pcall(function() coroutine.wrap(f)() end) end end f()',
        'coroutines too short to reach the hook':
          'local function f(d) if d < 100 then for i = 1, 50 do coroutine.wrap(f)(d + 1) end end end f(1)',
        'a looping handler under a deep stack':
          'local function deep(n) if n == 0 then while true do end end return 1 + deep(n - 1) end ' +
          'while true do xpcall(deep, function() while true do end end, 15000) end',
      };
      for (const [name, script] of Object.entries(ESCAPES)) {
        it(`maxInstructions: ${name}`, () => {
          const lua = make({ ...ALL, maxInstructions: 50_000 });
          expect(() => lua.execute_script(script)).toThrow(/instruction limit exceeded/);
          expect(lua.execute_script('return 1 + 1')).toBe(2);
        });
        it(`timeout: ${name}`, () => {
          const lua = make({ ...ALL, timeout: 20 });
          expect(() => lua.execute_script(script)).toThrow(/execution timeout/);
          expect(lua.execute_script('return 1 + 1')).toBe(2);
        });
      }

      it('the error can still be caught once, and answered with', () => {
        const lua = make({ ...ALL, maxInstructions: 50_000 });
        const [ok, message, after] = lua.execute_script(
          'local ok, message = pcall(function() while true do end end) return ok, message, 6 * 7');
        expect(ok).toBe(false);
        expect(message).toMatch(/instruction limit exceeded/);
        expect(after).toBe(42);
      });

      it('debug.traceback still works as the handler', () => {
        const lua = make({ ...ALL, maxInstructions: 50_000 });
        const [ok, message] = lua.execute_script(
          'return xpcall(function() while true do end end, debug.traceback)');
        expect(ok).toBe(false);
        expect(message).toMatch(/instruction limit exceeded\nstack traceback:/);
      });

      it('through call, a coroutine and an async run', async () => {
        const lua = make({ ...ALL, maxInstructions: 50_000 });
        lua.execute_script('function spin() while true do pcall(function() while true do end end) end end');
        expect(() => lua.call('spin')).toThrow(/instruction limit exceeded/);
        const result = lua.resume(lua.create_coroutine(lua.get_global('spin')));
        expect(result.status).toBe('dead');
        expect(result.error).toMatch(/instruction limit exceeded/);
        await expect(lua.execute_async('spin()')).rejects.toThrow(/instruction limit exceeded/);
        await expect(lua.execute_script_async('spin()')).rejects.toThrow(/instruction limit exceeded/);
        expect(lua.execute_script('return 1 + 1')).toBe(2);
      });

      it('a coroutine that yields while being stopped is charged normally later', () => {
        const lua = make({ ...ALL, maxInstructions: 50_000 });
        lua.execute_script(`co = coroutine.create(function()
          pcall(function()
            local t <close> = setmetatable({}, { __close = coroutine.yield })
            while true do pcall(function() while true do end end) end
          end)
          local n = 0
          for i = 1, 2000 do n = n + i end
          return n
        end)`);
        expect(() => lua.execute_script('coroutine.resume(co) while true do end')).toThrow(/instruction limit exceeded/);
        expect(lua.execute_script('return coroutine.status(co)')).toBe('suspended');
        expect(lua.execute_script('return select(2, coroutine.resume(co))')).toBe(2001000);
      });

      it('a host function that catches the error of Lua it ran', () => {
        const lua = make({ ...ALL, maxInstructions: 50_000 }, {
          run: () => { try { lua.execute_script('while true do pcall(function() while true do end end) end'); } catch { /* ignored */ } },
        });
        expect(() => lua.execute_script('while true do pcall(run) end')).toThrow(/instruction limit exceeded/);
      });

      it('abort() reaches past nested coroutines when a limit is set', () => {
        const lua = make({ ...ALL, timeout: 5000 }, { stop: () => lua.abort('stopped') });
        const start = Date.now();
        expect(() => lua.execute_script(`
          local inner = coroutine.wrap(function() stop() end)
          coroutine.wrap(function() pcall(inner) while true do pcall(function() while true do end end) end end)()
        `)).toThrow(/^stopped$/);
        expect(Date.now() - start).toBeLessThan(2000);
      });
    });

    it('compile() reports running out of memory, at every distance from the limit', () => {
      const source = Array.from({ length: 60 }, (_, i) => `local v${i} = "a string constant number ${i}"`).join('\n');
      let refused = 0;
      let compiled = 0;
      for (let maxMemory = 22_000; maxMemory < 46_000; maxMemory += 100) {
        const lua = make({ libraries: 'all', maxMemory });
        try {
          lua.compile(source);
          ++compiled;
        } catch (e: any) {
          expect(e.message).toMatch(/not enough memory|out of memory/);
          ++refused;
        }
      }
      expect(refused).toBeGreaterThan(0);
      expect(compiled).toBeGreaterThan(0);
    });

    it('a float key with an integer value names the integer property', () => {
      const lua = make();
      const list: any = ['a', 'b', 'c'];
      lua.set_userdata('u', list, { readable: true, writable: true });
      expect(lua.execute_script('u[2/2] = "B" return u[2], u[4/2], u[-0.0], u[1]')).toEqual(['c', 'c', 'a', 'B']);
      expect(Object.keys(list)).toEqual(['0', '1', '2']);
      const other: any = { '1000000000000000': 'big', '0.5': 'half' };
      lua.set_userdata('o', other, { readable: true });
      expect(lua.execute_script('return o[1e15], o[0.5], o[1.5]')).toEqual(['big', 'half', null]);
      lua.register_class('Row', { construct: () => ({ 2: 'two' }), readable: true });
      expect(lua.execute_script('return Row.new()[4/2]')).toBe('two');
    });

    it('a table Proxy refuses to be frozen and keeps working', () => {
      const proxy: any = make().execute_script('return setmetatable({ a = 1 }, {})');
      for (const close of [Object.freeze, Object.seal, Object.preventExtensions]) {
        expect(() => close(proxy)).toThrow(/preventExtensions/);
      }
      expect(Reflect.preventExtensions(proxy)).toBe(false);
      expect(Object.keys(proxy)).toEqual(['a']);
      proxy.b = 2;
      expect(Object.keys(proxy).sort()).toEqual(['a', 'b']);
    });

    it('a shared table stores __proto__ and names with a NUL as fields', () => {
      const backing: any = { a: 1 };
      const shared: any = lua_native.createSharedTable(backing);
      const lua = make({ ...ALL, shared: { s: shared } });
      shared.set('__proto__', { admin: true });
      shared.set('a\0b', 2);
      expect(Object.getPrototypeOf(backing)).toBe(Object.prototype);
      expect(shared.get('admin')).toBeUndefined();
      expect(shared.get('__proto__')).toEqual({ admin: true });
      expect(lua.execute_script('return s.a, s["a\\0b"], s.admin, s.__proto__.admin')).toEqual([1, 2, null, true]);
    });

    it('a method or static named with a NUL is not cut short', () => {
      const lua = make();
      lua.set_userdata('u', {}, { readable: true, methods: { m: () => 1, 'm\0x': () => 2 } });
      expect(lua.execute_script('return u:m(), u["m\\0x"](u), u["m\\0y"]')).toEqual([1, 2, null]);
      lua.register_class('P', {
        construct: () => ({}),
        methods: { m: () => 1, 'm\0x': () => 2 },
        statics: { s: 1, 's\0x': 2 },
      });
      expect(lua.execute_script('local p = P.new() return p:m(), p["m\\0x"](p), P.s, P["s\\0x"]')).toEqual([1, 2, 1, 2]);
    });

    it('a module or class name with a NUL is refused', () => {
      const lua = make();
      lua.register_module('real', { v: 1 });
      expect(() => lua.register_module('real\0x', { v: 2 })).toThrow(/module name cannot contain a NUL/);
      expect(lua.execute_script('return require("real").v')).toBe(1);
      lua.register_class('Point', { construct: () => ({}), methods: { m: () => 'point' } });
      expect(() => lua.register_class('Point\0x', { construct: () => ({}) })).toThrow(/class name cannot contain a NUL/);
      expect(lua.execute_script('return Point.new():m()')).toBe('point');
    });

    it('a file reader may serve a shebang line or a byte order mark', () => {
      const lua = make();
      const files: Record<string, string | Uint8Array> = {
        shebang: '#!/usr/bin/lua\nreturn 3',
        bom: '\uFEFFreturn 4',
        both: '\uFEFF#!/usr/bin/lua\nreturn 5',
        bytes: new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('return 6')]),
        only: '#!/usr/bin/lua',
        broken: '#!/usr/bin/lua\nlocal x = = 1',
        binary: '#!/usr/bin/lua\n\x1bLua',
      };
      lua.set_file_reader((path: string) => files[path] ?? null);
      expect(['shebang', 'bom', 'both', 'bytes'].map((f) => lua.execute_script(`return dofile("${f}")`))).toEqual([3, 4, 5, 6]);
      expect(lua.execute_script('return type(loadfile("only"))')).toBe('function');
      expect(lua.execute_script('return select(2, loadfile("broken"))')).toMatch(/^broken:2:/);
      expect(lua.execute_script('return select(2, loadfile("binary"))')).toMatch(/attempt to load a binary chunk/);
    });

    it('a DataView is bytes at every door that takes them', () => {
      const lua = make();
      const view = new DataView(new Uint8Array([1, 65, 0, 66, 9]).buffer, 1, 3);
      lua.set_global('d', view);
      expect(lua.execute_script('return d == "A\\0B"')).toBe(true);
      lua.set_global('e', new DataView(new ArrayBuffer(4), 4));
      expect(lua.execute_script('return e')).toBe('');
      lua.set_read_handler(() => view);
      expect(lua.execute_script('return io.read() == "A\\0B"')).toBe(true);
      const code: Uint8Array = lua.compile('return 7');
      expect(lua.load_bytecode(new DataView(code.buffer, code.byteOffset, code.byteLength))).toBe(7);
    });

    it('a write the host object refuses raises an error', () => {
      const lua = make();
      const frozen = Object.freeze({ a: 1 });
      const partly: any = Object.defineProperties({ free: 1 }, {
        fixed: { value: 1, enumerable: true },
        computed: { get: () => 5, enumerable: true },
      });
      lua.set_userdata('frozen', frozen, { readable: true, writable: true });
      lua.set_userdata('partly', partly, { readable: true, writable: true });
      for (const [write, name] of [['frozen.a = 2', 'a'], ['frozen.b = 2', 'b'], ['frozen.__proto__ = {}', '__proto__'],
        ['partly.fixed = 2', 'fixed'], ['partly.computed = 2', 'computed']]) {
        expect(() => lua.execute_script(write), write).toThrow(new RegExp(`Error writing property '${name}': the object refused it`));
      }
      lua.execute_script('partly.free = 2');
      expect([partly.free, partly.fixed, partly.computed, frozen.a]).toEqual([2, 1, 5, 1]);
    });
  });

  // The three causes behind most of the above, a few cases of each. The searches
  // that look everywhere are tools/reentry-matrix, tools/oom-sweep and
  // tools/conversion-limits.
  describe('root causes found by the December 2026 audit', () => {
    const make = (options: any = {}): any => new lua_native.init({}, { libraries: 'all', ...options });
    const TAIL = Array.from({ length: 300 }, (_, i) => (i % 2 ? () => i : { i }));

    describe("the host's own JavaScript cannot retire the state an operation is using", () => {
      // Runs `act` from a getter inside the operation and keeps what it said.
      const DOORS: Record<string, (lua: any, act: () => void) => unknown> = {
        "execute_script_in's options": (lua, act) =>
          lua.execute_script_in(lua.create_table(), 'return 5', { get chunkName() { act(); return 'c'; } }),
        "create_coroutine's marker": (lua, act) => {
          const fn = lua.execute_script('return function() return 5 end');
          let first = true;
          const proxy = new Proxy(fn, { get: (t, key) => { if (first) { first = false; act(); } return t[key]; } });
          return lua.resume(lua.create_coroutine(proxy)).values[0];
        },
        'an iterator over a coroutine': (lua, act) => {
          const co = lua.create_coroutine('return function() coroutine.yield(5) end');
          const it = co[Symbol.iterator]();
          const marker = co._coroutine;
          Object.defineProperty(co, '_coroutine', { get: () => { act(); return marker; } });
          return it.next().value;
        },
        'the value of an awaited promise': (lua, act) => {
          lua.set_global('wait', async () => [{ get a() { act(); return 1; } }, ...TAIL]);
          return lua.execute_async('return #wait() - 296');
        },
        'a result on its way out of execute_async': (lua, act) => {
          lua.register_from_lua_converter((v: any) => { if (v?.mark) act(); return false; }, (v: any) => v);
          return lua.execute_async('local t = { { mark = true } } for i = 2, 300 do t[i] = function() end end return t').then((t: any) => t.length - 295);
        },
      };
      for (const [name, door] of Object.entries(DOORS)) {
        for (const action of ['reset', 'dispose', 'execute_script_async'] as const) {
          it(`${name}, against ${action}()`, async () => {
            const lua = make();
            let refusal = '';
            const answer = await door(lua, () => {
              try { lua[action]('return 1'); } catch (error: any) { refusal = error.message; }
            });
            expect(refusal).toMatch(/cannot be called from inside another lua-native call|is busy with an async operation/);
            expect(answer).toBe(5);
            expect(lua.execute_script('return 6 * 7')).toBe(42);
          });
        }
      }

      it('a getter that cancels the run it is part of, and then throws', async () => {
        for (const next of [() => {}, (lua: any) => lua.reset(), (lua: any) => lua.dispose()]) {
          const lua = make();
          lua.set_global('wait', async () => ({
            get a() { lua.cancel(); try { next(lua); } catch { /* refused */ } throw new Error('from the getter'); },
          }));
          await expect(lua.execute_async('return wait()')).rejects.toThrow(/execution cancelled/);
          expect(lua.execute_script('return 6 * 7')).toBe(42);
        }
      });

      it('a run started from inside the start of another is the one that runs', async () => {
        for (const door of ['execute_script_async', 'execute_async'] as const) {
          const lua = make();
          let inner: Promise<unknown> | undefined;
          const outer = lua[door]('return "outer"', {
            get chunkName() { inner ??= lua.execute_async('return "inner"'); return 'c'; },
          });
          const settled = await Promise.allSettled([outer, inner]);
          // The inner run had finished before the outer one looked, or it had not.
          expect(settled[1]).toEqual({ status: 'fulfilled', value: 'inner' });
          expect(['fulfilled', 'rejected']).toContain(settled[0].status);
          expect(lua.execute_script('return 6 * 7')).toBe(42);
        }
      });

      it('an array that is a Proxy, whatever its traps do', () => {
        const lua = make();
        const { proxy, revoke } = Proxy.revocable([1, 2], {});
        revoke();
        const hostile = new Proxy([1, 2], { get() { throw new Error('from the trap'); } });
        for (const value of [proxy, hostile]) {
          const reason = value === proxy ? /proxy that has been revoked/ : /from the trap/;
          expect(() => lua.set_global('v', value)).toThrow(reason);
          expect(() => lua.set_global('v', { nested: [value] })).toThrow(reason);
          expect(lua.execute_script('return 6 * 7')).toBe(42);
        }
      });
    });

    describe('a script cannot end the process by leaving no room', () => {
      it('an error that is a table, raised in a coroutine with the memory gone', () => {
        // At 8-byte steps, since it takes the one size where all but the last
        // allocation fit. tools/oom-sweep is this for every door.
        for (let k = 0; k < 200; k += 8) {
          const lua = make({ maxMemory: 300_000 });
          const body = lua.execute_script(`
            local rep, gc, pcall, floor, kept, e, size = string.rep, collectgarbage, pcall, math.floor, {}, {}, 0
            for i = 1, 5000 do kept[i] = false end
            local n = 0
            local function grab() while true do n = n + 1 kept[n] = rep('x', size) .. n end end
            return function(used)
              local room = 300000 - (used - gc('count') * 1024)
              gc() gc()
              for _, s in ipairs({ 4000, 1000, 300 }) do size = s pcall(grab) end
              gc() gc()
              while true do
                local spare = floor(room - gc('count') * 1024 - ${k}) - 40
                if spare < 41 then break end
                n = n + 1 kept[n] = rep('f', spare < 450 and spare or spare < 500 and 250 or 450)
              end
              error(e)
            end`);
          const step = lua.resume(lua.create_coroutine(body), lua.get_memory_usage());
          expect(step.status).toBe('dead');
          expect(step.error).toMatch(/^table: (?:0x)?[0-9a-f]+$|not enough memory|error object is a table value/i);
        }
      });

      it('more values than the stack has slots for', () => {
        const lua = make();
        lua.set_read_handler(() => '5');
        const read = (n: number) => lua.execute_script(
          `local t = {} for i = 1, ${n} do t[i] = 'n' end return select('#', io.read(table.unpack(t)))`);
        expect(read(300)).toBe(300);
        expect(read(100_000)).toBe(100_000);
        expect(() => read(990_000)).toThrow(/stack overflow|too many/);
        expect(lua.execute_script('return 6 * 7')).toBe(42);
      });
    });

    describe('a value cannot cost more on its way out than the limits allow', () => {
      const DOUBLING = 'local t = { 1 } for i = 1, 40 do t = { t, t } end';
      const LIMITS: [string, any, RegExp][] = [
        ['maxInstructions', { maxInstructions: 10_000 }, /instruction limit exceeded/],
        ['maxMemory', { maxMemory: 400_000 }, /not enough memory/],
        ['timeout', { timeout: 50 }, /execution timeout/],
      ];
      for (const [name, options, message] of LIMITS) {
        for (const tableAs of ['object', 'map']) {
          it(`${name}, with tables as ${tableAs}s`, async () => {
            const lua = make({ ...options, tableAs });
            lua.set_global('host', () => 1);
            expect(() => lua.execute_script(`${DOUBLING} return t`)).toThrow(message);
            expect(() => lua.execute_script(`${DOUBLING} return host(t)`)).toThrow(message);
            await expect(lua.execute_async(`${DOUBLING} return t`)).rejects.toThrow(message);
            await expect(lua.execute_script_async(`${DOUBLING} return t`)).rejects.toThrow(message);
            // A yielded value that will not convert is a step's `error`, and in map
            // mode, where the binding does the converting, a throw. That is older
            // than the limits: a table nested too deep does the same.
            const co = lua.create_coroutine(`return function() ${DOUBLING} coroutine.yield(t) end`);
            expect(() => { throw new Error(lua.resume(co).error); }).toThrow(message);
            lua.execute_script(`${DOUBLING} v = t`);
            expect(() => lua.get_global('v')).toThrow(message);
            expect(() => lua.get_global_ref('_G').get('v')).toThrow(message);
            expect(lua.execute_script('return 6 * 7')).toBe(42);
          });
        }
      }

      it('catching the refusal does not buy another copy', () => {
        const lua = make({ maxInstructions: 10_000 });
        lua.set_global('host', () => 1);
        expect(() => lua.execute_script(`${DOUBLING} while true do pcall(host, t) end`)).toThrow(/instruction limit exceeded/);
        expect(lua.execute_script('return 6 * 7')).toBe(42);
      });

      it('one long string in many places is counted once for each', () => {
        const lua = make({ maxMemory: 2_000_000 });
        const shared = "local s = string.rep('x', 100000) local t = {} for i = 1, 1000 do";
        expect(() => lua.execute_script(`${shared} t[i] = s end return t`)).toThrow(/not enough memory/);
        expect(() => lua.execute_script(`${shared} t[i] = { [s] = 1 } end return t`)).toThrow(/not enough memory/);
        expect(lua.execute_script("return string.rep('x', 100000)")).toHaveLength(100_000);
      });

      it('a value that shares nothing goes through, however tight the limit', () => {
        const build = 'local t = {} for i = 1, 5000 do t[i] = { i } end';
        // Close to the least that the script itself can run under.
        for (const options of [{ maxInstructions: 60_000 }, { maxMemory: 800_000 }, { timeout: 5_000 }]) {
          expect(make(options).execute_script(`${build} return t`)).toHaveLength(5000);
        }
        // As much as the limit lets the script hold.
        const lua = make({ maxInstructions: 1_000 });
        expect(lua.execute_script("return { string.byte(string.rep('a', 500), 1, -1) }")).toHaveLength(500);
        expect(make().execute_script(`${build} return { t, t }`)).toHaveLength(2);
      });

      it('nothing is refused where no limit is set', () => {
        const lua = make();
        const value = lua.execute_script('local t = { 1 } for i = 1, 14 do t = { t, t } end return t');
        expect(value).toHaveLength(2);
      });
    });
  });

  /** The bugs left open by the audit of December 2026, each with what it did. */
  describe('open bugs closed after the December 2026 audit', () => {
    const make = (options: object = {}, callbacks: object = {}): any =>
      new lua_native.init(callbacks as any, { ...ALL_LIBS, ...options });
    const tick = (ms = 5) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const realm = (source: string) => vm.runInNewContext(source);
    const caught = (run: () => unknown): any => {
      try { run(); } catch (error) { return error; }
      throw new Error('nothing was thrown');
    };

    describe('the sandbox and its limits', () => {
      it('a limit between 0 and 1 is the strictest limit, not none', () => {
        // It truncated to 0, and 0 is "no limit".
        const lua = make({ maxInstructions: 0.5, timeout: 0.25 });
        expect(lua.info().maxInstructions).toBe(1);
        expect(lua.info().timeout).toBe(1);
        expect(make({ maxInstructions: 1000.7 }).info().maxInstructions).toBe(1000);
        expect(make({ maxInstructions: 0 }).info().maxInstructions).toBe(0);
      });

      it("io.tmpfile is refused under filesystem: 'deny'", () => {
        const [file, why] = make({ filesystem: 'deny' }).execute_script('return io.tmpfile()');
        expect(file).toBeNull();
        expect(why).toMatch(/io\.tmpfile is unavailable/);
      });

      it("loadfile through a file reader honours its 'mode' and 'env'", () => {
        const lua = make();
        lua.set_file_reader(() => 'leak = 1 return x');
        expect(lua.execute_script(
          'x = "global" local f = loadfile("a", "t", { x = "env" }) return f(), leak')).toEqual(['env', null]);
        const [fn, why] = lua.execute_script('return loadfile("a", "b")');
        expect(fn).toBeNull();
        expect(why).toMatch(/attempt to load a text chunk/);
        // An explicit nil is an environment too: none.
        lua.set_file_reader(() => 'return x');
        expect(() => lua.execute_script('return loadfile("a", "t", nil)()')).toThrow(/attempt to index a nil value/);
      });

      it('a chunk run by dofile through a file reader can yield', () => {
        const lua = make();
        lua.set_file_reader(() => 'local r = coroutine.yield(7) return 8, r');
        expect(lua.execute_script(`
          local co = coroutine.create(function() return dofile("a") end)
          local _, first = coroutine.resume(co)
          local _, second, third = coroutine.resume(co, 9)
          return first, second, third`)).toEqual([7, 8, 9]);
      });

      it('io.read stops at the first format it cannot satisfy', () => {
        const lua = make();
        const lines = ['abc', 'second'];
        let reads = 0;
        lua.set_read_handler(() => lines[reads++]);
        expect(lua.execute_script('return select("#", io.read("n", "l"))')).toBe(1);
        expect(reads).toBe(1);
      });

      it.each([
        ['io.read', (lua: any) => lua.set_read_handler(async () => 'x'), 'return io.read("l")'],
        ['dofile', (lua: any) => lua.set_file_reader(async () => 'return 1'), 'return dofile("a")'],
      ])('%s says so when its handler answers with a Promise', (name, install, script) => {
        // The text "[object Promise]" was what the script got.
        const lua = make();
        install(lua);
        expect(() => lua.execute_script(script)).toThrow(new RegExp(`${name} cannot wait for one`));
      });

      it('a callback that replaces a denied function is kept', () => {
        // The denial used to overwrite it at construction, and not at reset().
        const lua = make({ filesystem: 'deny' }, { dofile: (file: string) => `virtual ${file}` });
        expect(lua.execute_script('return dofile("x")')).toBe('virtual x');
        lua.reset();
        expect(lua.execute_script('return dofile("x")')).toBe('virtual x');
      });
    });

    describe('coroutines and async runs', () => {
      it('close() has nothing to report of a coroutine that failed', async () => {
        const lua = make();
        const sync = lua.create_coroutine('return function() error("boom") end');
        expect(lua.resume(sync).error).toMatch(/boom/);
        expect(lua.close(sync)).toBeUndefined();
        const driven = lua.create_coroutine('return function() error("boom") end');
        expect((await lua.resume_async(driven)).error).toMatch(/boom/);
        expect(lua.close(driven)).toBeUndefined();
      });

      it.each(['execute_script', 'execute_async'])(
        '%s closes the variables of a script that fails, and hands them the error', async (door) => {
          const seen: string[] = [];
          const lua = make({}, { seen: (text: string) => { seen.push(text); } });
          const run = (raise: string) => Promise.resolve().then(() => lua[door](`
            local x <close> = setmetatable({}, { __close = function(_, e) seen(tostring(e)) ${raise} end })
            error("first", 0)`));
          await expect(run('')).rejects.toThrow(/first/);
          // With the traceback, which is what a message handler does to an error
          // before anything is closed, here as in the stock interpreter.
          expect(seen).toHaveLength(1);
          expect(seen[0]).toMatch(/^first\nstack traceback:/);
          // This one took the process with it.
          await expect(run('error("from the closer", 0)')).rejects.toThrow(/from the closer/);
          expect(lua.execute_script('return 6 * 7')).toBe(42);
        });

      it('a Promise refused inside a C call does not become the next await', async () => {
        const lua = make({}, { wait: () => Promise.resolve('late') });
        const co = lua.create_coroutine(`return function()
          pcall(string.gsub, "x", "x", function() wait() end)
          coroutine.yield("plain")
          return "done"
        end`);
        expect(await lua.resume_async(co)).toEqual({ status: 'suspended', values: ['plain'] });
      });

      it('resume() after a cancelled await returns what it was given', async () => {
        const lua = make({}, { wait: () => new Promise(() => {}) });
        const answers: unknown[] = [];
        for (const args of [[], ['hello']]) {
          const co = lua.create_coroutine('return function() return "got", (wait()) end');
          const run = lua.resume_async(co);
          lua.cancel();
          await expect(run).rejects.toThrow(/cancelled/);
          answers.push(lua.resume(co, ...args).values);
        }
        expect(answers).toEqual([['got', null], ['got', 'hello']]);
      });

      it('a coroutine that finished under a cancelled run says it is dead', async () => {
        const lua = make({}, { stop: () => { lua.cancel(); } });
        const co = lua.create_coroutine('return function() stop() return 5 end');
        await expect(lua.resume_async(co)).rejects.toThrow(/cancelled/);
        expect(co.status).toBe('dead');
      });

      it('a host function may return a Lua table inside an async run', async () => {
        const lua = make({}, { same: (value: unknown) => value });
        expect(await lua.execute_async('return same(setmetatable({ a = 1 }, {})).a')).toBe(1);
      });

      it("a table with a function named 'then' is refused, not waited on for ever", async () => {
        const lua = make();
        const script = 'return { ["then"] = function() end }';
        await expect(lua.execute_async(script)).rejects.toThrow(/field 'then'/);
        await expect(lua.execute_script_async(script)).rejects.toThrow(/field 'then'/);
        expect(await lua.execute_async('return { ["then"] = 5 }')).toEqual({ then: 5 });
        expect(await lua.execute_async('return { { ["then"] = function() end } }')).toHaveLength(1);
      });

      it('an async run started by a callback does not lose the error of the call it is in', () => {
        class Custom extends Error { code = 7; }
        const lua = make({}, {
          thrower: () => { throw new Custom('mine'); },
          start: () => { lua.execute_async('return 1').catch(() => {}); },
        });
        const error = caught(() => lua.execute_script('local ok, e = pcall(thrower) start() error(e)'));
        expect(error).toBeInstanceOf(Custom);
        expect(error.code).toBe(7);
      });

      it('a finalizer of a retired state cannot take over the await of a run on the new one', async () => {
        let answer: (value: string) => void = () => {};
        let finalized = 0;
        const lua = make({}, {
          fetch: () => new Promise((resolve) => { answer = resolve; }),
          stale: () => { finalized++; return Promise.resolve('STALE'); },
        });
        // The old state goes when its last handle does, which is up to V8.
        const hold = () => {
          lua.execute_script('x = setmetatable({}, { __gc = function() stale() end }) function f() end');
          return lua.get_global('f');
        };
        let last: unknown = hold();
        lua.reset();
        const run = lua.execute_async('return fetch(), (fetch())');
        expect(typeof last).toBe('function');
        last = null;
        for (let i = 0; i < 50 && finalized === 0; i++) {
          global.gc!();
          await tick(2);
        }
        expect(finalized, 'the retired state was never closed').toBe(1);
        answer('ABC');
        await tick();
        answer('DEF');
        expect(await run).toEqual(['ABC', 'DEF']);
      });
    });

    describe('lifetime', () => {
      it('a cursor whose context was collected rejects, rather than reading what is gone', async () => {
        const cursor = (() => {
          const lua = make({}, { wait: () => tick(20) });
          return lua.create_coroutine('return function() coroutine.yield(wait()) end')[Symbol.asyncIterator]();
        })();
        await tick();
        for (let i = 0; i < 5; i++) { global.gc!(); await tick(1); }
        await expect(cursor.next()).rejects.toThrow(/./);
      });

      // Out of process: what these used to do is end it.
      it.each([
        ['in a host callback', "lua.execute_script('while true do cb() end')"],
        ['with a worker run under way', "lua.execute_script_async('for i = 1, 3e8 do end')"],
        ['between two runs', "setInterval(() => lua.execute_script('return cb()'), 5)"],
      ])('a worker thread can be terminated %s', { timeout: 30_000 }, async (_name, work) => {
        const target = JSON.stringify(new URL('../../tools/target.mjs', import.meta.url).href);
        const worker = `
          Promise.all([import(${target}), import('node:worker_threads')]).then(([{ default: m }, { parentPort }]) => {
            const lua = new m.init({ cb: () => 1 }, { libraries: 'all' });
            parentPort.postMessage('go');
            ${work};
          });`;
        const program = `
          import { Worker } from 'node:worker_threads';
          const worker = new Worker(${JSON.stringify(worker)}, { eval: true });
          worker.on('error', (error) => { console.log('worker error', error.message); });
          await new Promise((resolve) => { worker.once('message', resolve); });
          await new Promise((resolve) => { setTimeout(resolve, 30); });
          await worker.terminate();
          console.log('alive');`;
        const { status, signal, stdout, stderr } = await new Promise<any>((resolve) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', program], { env: childEnv() });
          const out = { stdout: '', stderr: '' };
          child.stdout.on('data', (text) => { out.stdout += text; });
          child.stderr.on('data', (text) => { out.stderr += text; });
          child.on('close', (code, why) => { resolve({ status: code, signal: why, ...out }); });
        });
        expect({ status, signal, stdout: stdout.trim() }, stderr).toEqual({ status: 0, signal: null, stdout: 'alive' });
      });
    });

    describe('classes, callbacks and reset', () => {
      it('a class forty deep still finds its first ancestor', () => {
        // Methods and accessors were both lost at the 32nd.
        const lua = make();
        lua.register_class('C0', {
          construct: () => ({ v: 1 }), readable: true,
          methods: { hi: () => 'hi' }, properties: { p: { get: () => 42 } },
        });
        for (let i = 1; i <= 40; i++) {
          lua.register_class(`C${i}`, { construct: () => ({ v: 1 }), readable: true, extends: `C${i - 1}` });
        }
        expect(lua.execute_script('local o = C40.new() return o:hi(), o.p')).toEqual(['hi', 42]);
      });

      it('setting a global function again leaves the old one as it was', () => {
        const lua = make();
        lua.set_global('f', () => 1);
        lua.execute_script('old = f');
        lua.set_global('f', () => 2);
        expect(lua.execute_script('return old(), f(), old == f')).toEqual([1, 2, false]);
        // A wrapper called itself until the stack ran out.
        const wrapped = make({}, { log: (text: string) => text });
        const before = wrapped.get_global('log');
        wrapped.set_global('log', (text: string) => `wrapped:${before(text)}`);
        expect(wrapped.execute_script('return log("x")')).toBe('wrapped:x');
      });

      it('and is let go of when Lua lets go of it', () => {
        const lua = make();
        lua.set_global('f', () => 0);
        const before = lua.info().bindingRefs.callbacks;
        for (let i = 0; i < 100; i++) lua.set_global('f', () => i);
        lua.gc('collect');
        expect(lua.info().bindingRefs.callbacks).toBe(before);
        expect(lua.execute_script('return f()')).toBe(99);
      });

      it('a message still names a function by its global', () => {
        const lua = make();
        lua.set_global('f', () => 0);
        lua.set_global('f', () => Promise.resolve(1));
        expect(() => lua.execute_script('f()')).toThrow(/'f' returned a Promise/);
      });

      it('an instance that Lua has collected goes back as an instance', () => {
        const lua = make();
        class Point { constructor(public x: number) {} }
        lua.register_class('Point', {
          construct: (x: number) => new Point(x), readable: true, methods: { twice: (p: Point) => p.x * 2 },
        });
        const point = lua.execute_script('return Point.new(4)');
        lua.gc('collect');
        lua.gc('collect');
        lua.set_global('p', point);
        expect(lua.execute_script('return type(p), p.x, p:twice()')).toEqual(['userdata', 4, 8]);
        // Something that only inherits the marks is not one.
        lua.set_global('p', null);
        lua.gc('collect');
        lua.gc('collect');
        lua.set_global('q', Object.create(point));
        expect(lua.execute_script('return type(q)')).toBe('table');
      });

      it('a failed register_class leaves nothing for the next one of that name', () => {
        const lua = make();
        lua.register_class('Base', { construct: () => ({}), methods: { hello: () => 'from base' } });
        lua.execute_script('setmetatable(_G, { __newindex = function() error("no") end })');
        expect(() => lua.register_class('P', {
          construct: () => ({}), extends: 'Base', metamethods: { __tostring: () => 'old' },
        })).toThrow(/no/);
        lua.execute_script('setmetatable(_G, nil)');
        lua.register_class('P', { construct: () => ({}) });
        expect(lua.execute_script('return tostring(P.new()) == "old", (pcall(function() return P.new():hello() end))'))
          .toEqual([false, false]);
      });

      it.each([
        ['set_global', (lua: any) => lua.set_global('n.x', () => 1)],
        ['register_class', (lua: any) => lua.register_class('Q', {
          construct: () => ({}), statics: { a: { f() {} }, b: Symbol('no') },
        })],
        ['a table handle', (lua: any) => lua.get_global_ref('locked').set('x', () => 1)],
        ['a table proxy', (lua: any) => { lua.get_global('locked').x = () => 1; }],
      ])('%s drops the callbacks of a write that fails', (_name, write) => {
        const lua = make();
        lua.execute_script('n = 5 locked = setmetatable({}, { __newindex = function() error("no") end })');
        const before = lua.info().bindingRefs.callbacks;
        for (let i = 0; i < 20; i++) expect(() => write(lua)).toThrow(/./);
        lua.gc('collect');
        expect(lua.info().bindingRefs.callbacks).toBe(before);
      });

      it('reset() finishes what it can, and reports what failed', () => {
        const printed: string[] = [];
        let fail = false;
        const lua = make({}, { get x() { if (fail) throw new Error('getter'); return 1; } });
        lua.set_print_handler((text: string) => { printed.push(text); });
        lua.set_file_reader(() => 'return "read"');
        fail = true;
        expect(() => lua.reset()).toThrow(/getter/);
        // The print went to the real stdout.
        lua.execute_script('print("hi")');
        expect(printed.join('')).toBe('hi\n');
        expect(lua.execute_script('return dofile("a")')).toBe('read');
      });

      it('reset() keeps the mode and parameters given to gc()', () => {
        const lua = make();
        lua.gc('generational');
        lua.gc('param', 'pause', 300);
        const set = lua.gc('param', 'pause');
        lua.reset();
        expect(lua.gc('param', 'pause')).toBe(set);
        expect(lua.gc('incremental')).toBe('generational');
      });

      it("a finalizer that reset() sets off gets its own state's table, in map mode too", () => {
        const seen: any[] = [];
        const lua = make({ tableAs: 'map' }, { give: (value: unknown) => { seen.push(value); } });
        lua.execute_script('x = setmetatable({}, { __gc = function() give({ old = "retired" }) end })');
        lua.reset();
        expect(seen).toHaveLength(1);
        expect([...seen[0]]).toEqual([['old', 'retired']]);
      });
    });

    describe('conversion', () => {
      it('strict conversion refuses Map entries that would be lost', () => {
        const clash = new Map<any, any>([[1, 'a'], ['1', 'b']]);
        const strict = make({ strictConversion: true });
        expect(() => strict.set_global('m', clash)).toThrow(/two Map keys both become the string "1"/);
        const asMap = make({ strictConversion: true, tableAs: 'map' });
        asMap.set_global('m', clash);
        expect(asMap.execute_script('return m[1], m["1"]')).toEqual(['a', 'b']);
        expect(() => asMap.set_global('m', new Map([['a', null]]))).toThrow(/null\/undefined at Map key "a"/);
        make().set_global('m', clash);
      });

      it('a shared table reports a write that its object refused', () => {
        const shared = lua_native.createSharedTable(Object.freeze({ a: 1 }) as any);
        expect(() => shared.set('a', 2)).toThrow(TypeError);
        expect(() => shared.set('b', 2)).toThrow(/refused property 'b'/);
        expect(shared.get('a')).toBe(1);
      });

      it('create_table takes a Map or a Set, and refuses what is no table', () => {
        for (const tableAs of ['object', 'map']) {
          const lua = make({ tableAs });
          const map = lua.create_table(new Map([['a', 1]]));
          expect(map.get('a')).toBe(1);
          expect(lua.create_table(new Set([5, 6])).length()).toBe(2);
          expect(lua.create_table(new Proxy([1, 2, 3], {})).length()).toBe(3);
          expect(lua.create_table(null).length()).toBe(0);
          for (const value of [new Date(), /x/, () => 1, new Uint8Array(2), new ArrayBuffer(2), Promise.resolve()]) {
            expect(() => lua.create_table(value)).toThrow(/must be an object, array, Map or Set/);
          }
        }
      });

      it.each([
        ['new Map([["a", 1]])', 'return type(v), v.a', ['table', 1]],
        ['new Set([5, 6])', 'return type(v), #v', ['table', 2]],
        ['/x+/g', 'return type(v), v', ['string', 'x+']],
        ['[1, 2, 3]', 'return type(v), #v', ['table', 3]],
        ['new Date(5)', 'return type(v), v', ['number', 5]],
        ['new Uint8Array([65, 66])', 'return type(v), v', ['string', 'AB']],
      ])('%s from another realm converts as one from this realm', (source, script, expected) => {
        const lua = make();
        lua.set_global('v', realm(source));
        expect(lua.execute_script(script)).toEqual(expected);
      });

      it('a Proxy around an array is an array', () => {
        const lua = make();
        lua.set_global('v', new Proxy([10, 20], {}));
        expect(lua.execute_script('return #v, v[1], v[2]')).toEqual([2, 10, 20]);
      });

      it('an object that only claims to be something is an object', () => {
        const lua = make();
        lua.set_global('v', { __proto__: null, [Symbol.toStringTag]: 'Map', a: 1 });
        expect(lua.execute_script('return v.a')).toBe(1);
        // A trap that expects only strings is not asked to survive a symbol.
        const picky = new Proxy({ a: 1 } as any, { get: (target, key) => target[(key as string).slice(0)] });
        lua.set_global('v', picky);
        expect(lua.execute_script('return v.a')).toBe(1);
      });

      it('every binary view crosses, and a detached one is refused', () => {
        const lua = make();
        const Half = (globalThis as any).Float16Array;
        if (Half) {
          lua.set_global('v', new Half([1, 2]));
          expect(lua.execute_script('return #v')).toBe(4);
        }
        lua.set_global('v', new Uint8Array(0));
        expect(lua.execute_script('return #v')).toBe(0);
        const bytes = new Uint8Array(4);
        structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
        expect(() => lua.set_global('v', bytes)).toThrow(/detached ArrayBuffer/);
        expect(() => lua.set_global('v', bytes.buffer)).toThrow(/detached ArrayBuffer/);
      });
    });

    describe('errors', () => {
      it.each([
        ['get_global', (lua: any) => lua.get_global('missing')],
        ['call', (lua: any) => lua.call('missing')],
        ['a table proxy', (lua: any) => lua.get_global('trap').q],
        ['a table handle', (lua: any) => lua.get_global_ref('trap').get('q')],
        ['execute_script', (lua: any) => lua.execute_script('return trap.q')],
        ['set_global', (lua: any) => lua.set_global('fresh', 1)],
      ])('%s throws the error a callback threw', (_name, run) => {
        class Custom extends Error { code = 7; }
        const thrown = new Custom('mine');
        const lua = make({}, { fail: () => { throw thrown; } });
        lua.execute_script(`trap = setmetatable({}, { __index = function() fail() end })
          setmetatable(_G, { __index = function() fail() end, __newindex = function() fail() end })`);
        expect(caught(() => run(lua))).toBe(thrown);
      });

      it.each([
        ['set_global', (lua: any, v: unknown) => lua.set_global('x', v)],
        ['create_table', (lua: any, v: unknown) => lua.create_table(v)],
        ['call', (lua: any, v: unknown) => lua.call('f', v)],
        ['a Lua function', (lua: any, v: unknown) => lua.get_global('f')(v)],
        ['register_module', (lua: any, v: any) => lua.register_module('m', v)],
      ])('%s keeps the text of a getter that throws a string', (_name, run) => {
        const lua = make();
        lua.execute_script('function f() end');
        expect(() => run(lua, { get a() { throw 'boom'; } })).toThrow(/boom/);
      });

      it('a getter that throws an Error is not copied', () => {
        const thrown = new RangeError('own');
        expect(caught(() => make().set_global('x', { get a() { throw thrown; } }))).toBe(thrown);
      });

      it('compile_file names the chunk as it is told to', () => {
        const file = path.join(os.tmpdir(), `lua-native-chunk-${process.pid}.lua`);
        fs.writeFileSync(file, 'error("x")');
        try {
          const lua = make();
          expect(() => lua.load_bytecode(lua.compile_file(file, { chunkName: '=mine' }))).toThrow(/^mine:1: x/);
          expect(() => lua.compile_file(file, { chunkName: 5 })).toThrow(/chunkName must be a string/);
        } finally {
          fs.rmSync(file);
        }
      });

      // Natively a string this long was "Unknown failure" or "Invalid argument",
      // and as a table key it ended the process.
      it('a string too long for JavaScript is refused by its length, at every door', async () => {
        const lua = make();
        const refused = /a string of 536870912 bytes is too long for JavaScript/;
        lua.execute_script('s = ("x"):rep(2^29) t = { v = s } collectgarbage()');
        expect(() => lua.execute_script('return s')).toThrow(refused);
        expect(() => lua.execute_script('return { s }')).toThrow(refused);
        expect(() => lua.get_global('s')).toThrow(refused);
        const handle = lua.get_global_ref('t');
        expect(() => handle.get('v')).toThrow(refused);
        await expect(lua.execute_async('return s')).rejects.toThrow(refused);
        await expect(lua.execute_script_async('return s')).rejects.toThrow(refused);
        lua.execute_script('t = nil k = { [s] = 1 }');
        expect(() => lua.execute_script('return k')).toThrow(refused);
        expect(() => lua.get_global_ref('k').keys()).toThrow(refused);
        const coroutine = lua.create_coroutine('return function() coroutine.yield(s) end');
        expect(() => lua.resume(coroutine)).toThrow(refused);
        expect(lua.execute_script('return 6 * 7')).toBe(42);
      }, 120_000);

      // The async doors were the ones it broke: execute_async() left the context
      // busy for good, and execute_script_async() never settled its promise. A
      // WASM module can run out of memory before the length matters.
      it('an error whose message is too long for JavaScript still arrives', async () => {
        const reported = /the error message is lost: a string of \d+ bytes is too long|not enough memory/;
        const raise = 'error(("x"):rep(2^29), 0)';
        const lua = make();
        expect(() => lua.execute_script(raise)).toThrow(reported);
        await expect(lua.execute_async(raise)).rejects.toThrow(reported);
        expect(lua.is_busy()).toBe(false);
        await expect(lua.execute_script_async(raise)).rejects.toThrow(reported);
        expect(lua.is_busy()).toBe(false);
        const failed = lua.resume(lua.create_coroutine(`return function() ${raise} end`));
        expect(failed.status).toBe('dead');
        expect(failed.error).toMatch(reported);
        expect(lua.execute_script('return 6 * 7')).toBe(42);
      }, 120_000);

      it("gc('param') refuses NaN", () => {
        const lua = make();
        const before = lua.gc('param', 'pause');
        expect(() => lua.gc('param', 'pause', NaN)).toThrow(/between 0 and/);
        expect(lua.gc('param', 'pause')).toBe(before);
      });
    });
  });

  /** Found by reading both bindings again, late December 2026; each with what it did. */
  describe('bugs found by the third December 2026 pass', () => {
    const make = (options: object = {}, callbacks: object = {}): any =>
      new lua_native.init(callbacks as any, { ...ALL_LIBS, ...options });
    const collect = async () => {
      for (let i = 0; i < 6; i++) { global.gc!(); await new Promise((resolve) => { setImmediate(resolve); }); }
    };
    const withFile = async (text: string, use: (file: string) => Promise<void>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-native-pass3-'));
      try {
        const file = path.join(dir, 'a.lua');
        fs.writeFileSync(file, text);
        await use(file);
      } finally {
        fs.rmSync(dir, { recursive: true });
      }
    };

    describe('reset() and the finalizers of the state it retires', () => {
      const onReset = (lua: any, finalizer: string) => {
        lua.execute_script(`X = setmetatable({}, { __gc = function() ${finalizer} end })`);
        lua.reset();
      };

      // The finalizer ran on the new state before it was sealed, and kept the
      // stock functions: a file read and bytecode loaded where both are refused.
      it('cannot be used to get out of the sandbox', () => {
        const lua = make({ filesystem: 'deny', allowBytecode: false });
        const refusals: string[] = [];
        lua.set_global('run', (code: string) => {
          try { lua.execute_script(code); } catch (error: any) { refusals.push(error.message); }
        });
        onReset(lua, 'run("kept = { dofile, io.open, load }")');
        expect(refusals).toEqual([expect.stringMatching(/cannot be called from inside a __gc finalizer of the state/)]);
        expect(lua.execute_script('return kept')).toBeNull();
      });

      // What it registered was forgotten a moment later, and calling it failed.
      it('refuses every synchronous method, and the new state is untouched', () => {
        const lua = make();
        const refused: string[] = [];
        const attempts: Record<string, () => unknown> = {
          set_global: () => lua.set_global('late', () => 5),
          create_table: () => lua.create_table({ a: 1 }),
          register_module: () => lua.register_module('late', {}),
          create_coroutine: () => lua.create_coroutine('return function() end'),
          set_print_handler: () => lua.set_print_handler(null),
        };
        lua.set_global('attempt', () => {
          for (const [name, run] of Object.entries(attempts)) {
            try { run(); } catch { refused.push(name); }
          }
        });
        onReset(lua, 'attempt()');
        expect(refused).toEqual(Object.keys(attempts));
        expect(lua.execute_script('return late')).toBeNull();
        lua.set_global('late', () => 5);
        expect(lua.execute_script('return late()')).toBe(5);
      });

      // It went to the process's real stdout.
      it('what a finalizer prints goes to the print handler, on reset() and dispose()', () => {
        const printed: string[] = [];
        const lua = make({ print: (text: string) => { printed.push(text); } });
        onReset(lua, 'print("reset")');
        expect(printed).toEqual(['reset\n']);
        lua.execute_script('X = setmetatable({}, { __gc = function() io.write("dispose") end })');
        lua.dispose();
        expect(printed).toEqual(['reset\n', 'dispose']);
      });
    });

    describe('class instances', () => {
      const withClass = () => {
        const lua = make();
        lua.register_class('A', {
          construct: () => ({ n: 7 }), readable: true, methods: { who: (self: any) => `A${self.n}` },
        });
        return lua;
      };
      const collectLua = (lua: any) => { lua.gc('collect'); lua.gc('collect'); };

      // The record went with the last userdata, between reading the instance and
      // pushing it, and the instance arrived with nothing behind it.
      it('survive a collection run by a converter while they cross into Lua', () => {
        const lua = withClass();
        class Collects {}
        lua.register_type_converter(
          (value: any) => value instanceof Collects, () => { collectLua(lua); return 1; });
        const who = lua.execute_script('return function(a) return a:who() end');
        // Each is garbage to Lua already, and not collected yet.
        const [first, second] = [0, 1].map(() => lua.execute_script('return A.new()'));
        lua.set_global('pair', [first, new Collects()]);
        expect(lua.execute_script('return pair[1]:who(), pair[1].n')).toEqual(['A7', 7]);
        expect(who(second, new Collects())).toBe('A7');
      });

      it('survive a collection run by a converter while they cross out of it', () => {
        const lua = withClass();
        lua.register_from_lua_converter(
          (value: any) => value?.collect === true, () => { collectLua(lua); return 'ran'; });
        expect(lua.execute_script('return { collect = true }, A.new()')).toEqual(['ran', { n: 7 }]);
      });

      it('leave no record behind when the value that holds them is refused', () => {
        const lua = withClass();
        const before = lua.info().bindingRefs.userdata;
        for (let i = 0; i < 10; i++) {
          const instance = lua.execute_script('return A.new()');
          collectLua(lua);
          expect(() => lua.set_global('x', [instance, Symbol('refused')])).toThrow(/Cannot convert a JavaScript Symbol/);
        }
        collectLua(lua);
        expect(lua.info().bindingRefs.userdata).toBe(before);
      });

      // Read through getmetatable, a library's userdata could pass for one: the
      // file handle below arrived as null.
      it('are recognised by a mark a script cannot make', () => {
        const lua = withClass();
        const [file, stillAFile] = lua.execute_script(`
          getmetatable(io.stdout).__lua_native_class = "A"
          return io.stdout, io.type(io.stdout) == "file"`);
        expect(file).not.toBeNull();
        expect(stillAFile).toBe(true);
        lua.set_global('back', file);
        expect(lua.execute_script('return back == io.stdout')).toBe(true);
        // Nor does looking for the mark run a script's __index.
        expect(typeof lua.execute_script(`
          setmetatable(getmetatable(io.stdout), { __index = function() error("ran") end })
          return io.stdout`)).toBe('object');
      });
    });

    // Every later set() and sync() threw, whatever the other contexts had done.
    it('a shared table goes on without a context that was disposed', () => {
      const shared = (lua_native as any).createSharedTable({ a: 1 });
      const gone = make({ shared: { s: shared } });
      const live = make({ shared: { s: shared } });
      gone.dispose();
      shared.set('a', 2);
      expect(live.execute_script('return s.a')).toBe(2);
      expect(() => shared.sync()).not.toThrow();
    });

    describe('what keeps the C++ side of a handle alive', () => {
      // The run never settled: its callbacks had lost what they were to call.
      it('cannot be taken off the callbacks an awaited promise was given', async () => {
        const lua = make();
        let settle: any[] = [];
        const promise: any = Promise.resolve(1);
        promise.then = (...callbacks: any[]) => { settle = callbacks; };
        lua.set_global('wait', () => promise);
        const run = lua.execute_async('return wait()');
        for (const callback of settle) {
          expect(() => { callback.__cookie = null; }).toThrow(TypeError);
        }
        await collect();
        settle[0](7);
        await expect(run).resolves.toBe(7);
      });

      // The handle was made without it, and called after the first collection it
      // read what its finalizer had freed.
      it('does not depend on Object.defineProperty', async () => {
        const lua = make();
        const real = Object.defineProperty;
        let made: any[];
        Object.defineProperty = ((target: any) => target) as any;
        try {
          made = [lua.execute_script('return function() return 42 end'), lua.create_table({ a: 1 }).get];
        } finally {
          Object.defineProperty = real;
        }
        await collect();
        expect(made[0]()).toBe(42);
        expect(made[1]('a')).toBe(1);
      });
    });

    // Everything after it was ignored, so the file opened was not the one named.
    it('a path holding a NUL is refused at every door', async () => {
      await withFile('return "opened"', async (file) => {
        const lua = make();
        const named = `${file}\0.txt`;
        expect(() => lua.execute_file(named)).toThrow(/cannot contain a NUL character/);
        expect(() => lua.compile_file(named)).toThrow(/cannot contain a NUL character/);
        const refused = lua.execute_file_async(named);
        await expect(refused).rejects.toThrow(/cannot contain a NUL character/);
        const before = lua.execute_script('return package.path');
        expect(() => lua.add_search_path('/x/?.lua\0;y')).toThrow(/cannot contain a NUL character/);
        expect(lua.execute_script('return package.path')).toBe(before);
      });
    });

    // "007" read and wrote entry 7, and "-0" entry 0.
    it('a proxy key is an integer only when it is written as one', () => {
      const lua = make();
      const proxy = lua.execute_script(`
        T = setmetatable({ ["007"] = "text", [7] = "seven", ["-0"] = "minus", [0] = "zero", [-3] = "neg" }, {})
        return T`);
      expect([proxy['007'], proxy['7'], proxy['-0'], proxy['0'], proxy['-3']])
        .toEqual(['text', 'seven', 'minus', 'zero', 'neg']);
      proxy['01'] = 'text';
      proxy['1'] = 'one';
      expect(lua.execute_script('return T["01"], T[1], rawlen(T)')).toEqual(['text', 'one', 1]);
      proxy['9223372036854775807'] = 'max';
      proxy['9223372036854775808'] = 'past';
      expect(lua.execute_script('return T[math.maxinteger], T["9223372036854775808"]')).toEqual(['max', 'past']);
    });

    // `require` reads the registry's table, not the field: the module was
    // reported as registered and could not be found.
    it('register_module works after a script has replaced package.loaded', () => {
      const lua = make();
      lua.execute_script('package.loaded = {}');
      lua.register_module('late', { x: 1 });
      expect(lua.execute_script('return require("late").x')).toBe(1);
    });

    // Lua puts the newline and the tab in front of each searcher's message.
    it("a failed require lists one line per searcher, whoever's searcher it is", () => {
      const lua = make({ filesystem: 'deny' });
      lua.add_searcher(() => null);
      const [, message] = lua.execute_script('return pcall(require, "nope")');
      const lines = message.split('\nstack traceback')[0].split('\n');
      expect(lines[0]).toBe("module 'nope' not found:");
      expect(lines.length).toBeGreaterThan(4);
      for (const line of lines.slice(1)) expect(line).toMatch(/^\t\S/);
    });

    // The error jumped over C++ frames that held the part already copied, and a
    // few hundred megabytes went with every couple of hundred failures.
    it('running out of memory while a value is copied out of Lua frees what was copied', { timeout: 60_000 }, () => {
      const lua = make({ maxMemory: 8 * 1024 * 1024 }, { take: () => {} });
      lua.execute_script(`
        values = {}
        for i = 1, 20001 do values[i] = 0.5 end
        for i = 20002, 20400 do values[i] = function() return i end end
        function attempts(count)
          collectgarbage("stop")
          pcall(function()
            hold = {}
            local size = 1024 * 1024
            while size >= 16 do
              local ok, text = pcall(string.rep, "x", size)
              if ok then hold[#hold + 1] = text else size = size // 2 end
            end
          end)
          local failed = 0
          for _ = 1, count do if not pcall(take, values) then failed = failed + 1 end end
          hold = nil
          collectgarbage("restart")
          collectgarbage()
          return failed
        end`);
      expect(lua.execute_script('return attempts(50)')).toBe(50);  // settle the allocator
      const before = process.memoryUsage().rss;
      expect(lua.execute_script('return attempts(100)')).toBe(100);
      // About 220 MB was lost here. A sanitizer keeps freed memory, so there the
      // number says nothing.
      if (!process.env.LUA_NATIVE_SANITIZED) {
        expect(process.memoryUsage().rss - before).toBeLessThan(100 * 1024 * 1024);
      }
      expect(lua.execute_script('return 6 * 7')).toBe(42);
    });
  });

  // The runs were on libuv's thread pool, and Node waits for that before it ends
  // a process or a Worker. Each program here has a script under way that does
  // not return, and used to run until it was killed.
  describe('a process or a Worker ends while a worker run is under way', () => {
    const TARGET = JSON.stringify(new URL('../../tools/target.mjs', import.meta.url).href);
    const START = `
      const { default: m } = await import(${TARGET});
      const start = (code = 'while true do end', options = {}) => {
        const lua = new m.init({}, { libraries: 'all', ...options });
        endless(lua.execute_script_async(code));
        return lua;
      };
      // Settling means the script was not running, and the test proved nothing.
      const endless = (run) => run.then(() => process.exit(9), (e) => { console.error(e.message); process.exit(9); });`;
    // A Worker that has run `code`; `go` resolves once it has.
    const WORKER = `
      const { Worker } = await import('node:worker_threads');
      const later = (ms = 50) => new Promise((resolve) => { setTimeout(resolve, ms); });
      const go = async (code) => {
        const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(
          ${JSON.stringify(START)} + code + \`
          const { parentPort } = await import('node:worker_threads');
          parentPort.postMessage('go');
          setInterval(() => {}, 1000);\`)));
        await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
        await later();
        return worker;
      };`;

    const run = (program: string) => new Promise<any>((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', program],
        { env: childEnv(), timeout: 20_000, killSignal: 'SIGKILL' });
      const out = { stdout: '', stderr: '' };
      child.stdout.on('data', (text) => { out.stdout += text; });
      child.stderr.on('data', (text) => { out.stderr += text; });
      child.on('close', (status, signal) => { resolve({ status, signal, ...out }); });
    });

    it.each([
      ['process.exit()', 3, 'start(); setTimeout(() => process.exit(3), 50);'],
      ['process.exit(), more runs than threads', 3,
        'for (let i = 0; i < 12; i++) start(); setTimeout(() => process.exit(3), 50);'],
      ['process.exit(), a script that catches everything', 3,
        "start('while true do pcall(function() while true do end end) end'); setTimeout(() => process.exit(3), 50);"],
      ['a run started by an exit listener', 3, "process.on('exit', () => { start(); }); process.exit(3);"],
      ['an uncaught error', 1, "start(); setTimeout(() => { throw new Error('uncaught'); }, 50);"],
      ['an unhandled rejection', 1, "start(); setTimeout(() => { Promise.reject(new Error('unhandled')); }, 50);"],
    ])('%s', { timeout: 30_000 }, async (_name, code, program) => {
      const { status, signal, stderr } = await run(START + program);
      expect({ status, signal }, stderr).toEqual({ status: code, signal: null });
    });

    it('process.exit() during execute_file_async', { timeout: 30_000 }, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lua-native-exit-'));
      try {
        const file = path.join(dir, 'endless.lua');
        fs.writeFileSync(file, 'while true do end');
        const { status, signal, stderr } = await run(`${START}
          const lua = new m.init({}, { libraries: 'all' });
          endless(lua.execute_file_async(${JSON.stringify(file)}));
          setTimeout(() => process.exit(3), 50);`);
        expect({ status, signal }, stderr).toEqual({ status: 3, signal: null });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([
      ['worker.terminate()', 0, "await (await go('start();')).terminate(); console.log('ended');"],
      ['process.exit() inside the Worker', 0, `
        const worker = await go('start(); setTimeout(() => process.exit(4), 100);');
        await new Promise((resolve) => { worker.once('exit', resolve); });
        console.log('ended');`],
      ['process.exit() outside it', 3, "await go('start();'); console.log('ended'); process.exit(3);"],
    ])('%s', { timeout: 30_000 }, async (_name, code, program) => {
      const { status, signal, stdout, stderr } = await run(WORKER + program);
      expect({ status, signal, stdout: stdout.trim() }, stderr)
        .toEqual({ status: code, signal: null, stdout: 'ended' });
    });

    // Each leaves a thread behind that never comes back, and only so many are
    // used at once.
    it('runs left behind by Workers do not use up the threads', { timeout: 30_000 }, async () => {
      const { status, signal, stdout, stderr } = await run(`${WORKER}${START}
        for (let i = 0; i < 6; i++) await (await go('start();')).terminate();
        await (await go('for (let i = 0; i < 9; i++) start();')).terminate();
        const lua = new m.init({}, { libraries: 'all' });
        console.log(await lua.execute_script_async('return 6 * 7'));
        process.exit(3);`);
      expect({ status, signal, stdout: stdout.trim() }, stderr).toEqual({ status: 3, signal: null, stdout: '42' });
    });

    // The state outlives the context and every handle to it, and is closed on
    // the thread. No other thread has loaded the addon, so without a reference
    // of its own its code would go with the Worker.
    it('a run left behind finishes and closes its state', { timeout: 30_000 }, async () => {
      const { status, signal, stdout, stderr } = await run(`${WORKER}
        const handles = \`
          const lua = new m.init({ f: () => 1 }, { libraries: 'all', timeout: 60000 });
          lua.set_print_handler(() => {});
          lua.set_read_handler(() => null);
          globalThis.held = [lua, lua.execute_script(
            'setmetatable({}, {__gc = function() f() print(1) io.read(0) end}) return function() end'), lua.create_table({ a: 1 })];
          lua.set_hook(() => {}, { count: 100 });
          endless(lua.execute_script_async('while true do local t = {} for i = 1, 100 do t[i] = {} end end'));\`;
        await (await go(handles)).terminate();
        await (await go("start('local n = 0 while n < 2e8 do n = n + 1 end return {n}');")).terminate();
        await later(1500);
        console.log('alive');`);
      expect({ status, signal, stdout: stdout.trim() }, stderr).toEqual({ status: 0, signal: null, stdout: 'alive' });
    });
  });

  // One block per finding of the second December 2026 audit.
  describe('December 2026 audit, second pass', () => {
    const make = (callbacks: any = {}, options: any = {}): any =>
      new lua_native.init(callbacks, { ...ALL_LIBS, ...options });
    const thrownBy = (run: () => unknown): any => {
      try { run(); } catch (error) { return error; }
      return undefined;
    };
    const rejectionOf = (run: Promise<unknown>): Promise<any> =>
      run.then(() => undefined, (error) => error);

    // A numeric `for` keeps its counters beside its variable and trusts the
    // variable's type, and a vararg parameter is not a value at all: writing
    // either from the debugger corrupted memory.
    describe('set_local and set_upvalue leave the VM\'s own variables alone', () => {
      const editLoop = (script: string, value: unknown) => {
        const lua = make();
        let error: any;
        let edited = false;
        lua.set_hook((_event: string, line: number) => {
          if (line !== 2 || edited) return;
          edited = true;
          const x = lua.get_locals(0).find((v: any) => v.name === 'x');
          error = thrownBy(() => lua.set_local(0, x.index, value));
        }, { line: true });
        const seen = lua.execute_script(script);
        expect(edited).toBe(true);
        return { error, seen };
      };
      const INTEGERS = 'local seen = {} for x = 1, 4 do\n seen[#seen + 1] = x\nend return seen';
      const FLOATS = 'local seen = {} for x = 0.5, 2.0, 0.5 do\n seen[#seen + 1] = x\nend return seen';

      it.each([
        ['a float in an integer loop', INTEGERS, 1.5, [1, 2, 3, 4]],
        ['a table', INTEGERS, { a: 1 }, [1, 2, 3, 4]],
        ['a string', INTEGERS, 'edited', [1, 2, 3, 4]],
        ['nil', INTEGERS, null, [1, 2, 3, 4]],
        ['a table in a float loop', FLOATS, { a: 1 }, [0.5, 1, 1.5, 2]],
      ])('refuses %s', (_name, script, value, expected) => {
        const { error, seen } = editLoop(script, value);
        expect(error).toBeInstanceOf(TypeError);
        expect(error.message).toMatch(/set_local\(\): .*control variable of a numeric for loop/);
        expect(seen).toEqual(expected);
      });

      // Lua counts from the variable itself. How often an integer loop goes round is
      // settled before the first time; a float loop looks at its limit. A whole
      // number was stored as an integer there, and its bits read as a float.
      it.each([
        ['an integer', INTEGERS, 40, [40, 41, 42, 43]],
        ['a float', FLOATS, 7.5, [7.5]],
        ['a whole number in a float loop', FLOATS, 1, [1, 1.5, 2]],
      ])('takes a number of the kind the loop holds: %s', (_name, script, value, expected) => {
        const { error, seen } = editLoop(script, value);
        expect(error).toBeUndefined();
        expect(seen).toEqual(expected);
      });

      it('refuses a loop variable through a closure\'s upvalue as well', () => {
        const lua = make();
        let error: any;
        lua.set_hook((_event: string, line: number) => {
          if (line !== 3 || error) return;
          const i = lua.get_upvalues(0).find((v: any) => v.name === 'i');
          if (i) error = thrownBy(() => lua.set_upvalue(0, i.index, { a: 1 }));
        }, { line: true });
        expect(lua.execute_script(`local sum = 0 for i = 1, 3 do
          local function show()
            return i
          end
          sum = sum + show()
        end return sum`)).toBe(6);
        expect(error).toBeInstanceOf(TypeError);
        expect(error.message).toMatch(/set_upvalue\(\): .*control variable of a numeric for loop/);
      });

      it('refuses a vararg parameter', () => {
        let error: any;
        const lua = make({
          edit: () => {
            const level = lua.get_locals(0).some((v: any) => v.name === 't') ? 0 : 1;
            const t = lua.get_locals(level).find((v: any) => v.name === 't');
            error = thrownBy(() => lua.set_local(level, t.index, 'text'));
          },
        });
        expect(lua.execute_script('local function f(...t) edit() return ... end return f(1, 2)')).toEqual([1, 2]);
        expect(error).toBeInstanceOf(RangeError);
        expect(error.message).toMatch(/is a vararg parameter/);
      });
    });

    // An instance was recognized by properties on the object, and a script that
    // could write to any object could write those.
    it('a script cannot make an object pass for an instance of a class', () => {
      const lua = make({ echo: (v: any) => v });
      lua.register_class('Account', {
        construct: (owner: string) => ({ secret: `${owner}-token` }),
        methods: { token: (self: any) => self.secret },
      });
      lua.register_class('Note', { construct: () => ({ text: '' }), writable: true });
      lua.execute_script('local a = Account.new("admin") keep = function() return a end');
      expect(lua.execute_script(`
        local note = Note.new()
        for id = 1, 5 do
          note.__luaClassRef, note.__luaClassName = id, "Account"
          local ok, token = pcall(function() return echo(note):token() end)
          if ok and token then return token end
        end
        return "none"`)).toBe('none');
      expect(Object.getOwnPropertyNames(lua.execute_script('return keep()'))).toEqual(['secret']);
    });

    // Refusing a Promise dropped it, and the rejection it came to ended the
    // process: Node exits on one that nobody handles.
    describe('the rejection of a refused Promise is not left unhandled', () => {
      const failing = async () => { await 0; throw new Error('late'); };
      const DOORS: Array<[string, () => unknown]> = [
        ['a callback in a synchronous run', () => make({ get: failing }).execute_script('return pcall(get)')],
        ['a callback in a nested coroutine', () => make({ get: failing })
          .execute_async('return pcall(coroutine.wrap(function() return get() end))')],
        ['a callback behind a sort', () => make({ get: failing })
          .execute_async('return pcall(table.sort, { 2, 1 }, function(a, b) return get() end)')],
        ['a callback that cancels the run', () => {
          const lua = make({ get: async () => { lua.cancel(); await 0; throw new Error('late'); } });
          return rejectionOf(lua.execute_async('get()'));
        }],
        ['a constructor', () => {
          const lua = make();
          lua.register_class('C', { construct: failing });
          return lua.execute_script('return pcall(C.new)');
        }],
        ['an accessor', () => {
          const lua = make();
          lua.register_class('C', { construct: () => ({}), properties: { p: { get: failing, set: failing } } });
          return lua.execute_script('local c = C.new() pcall(function() return c.p end) pcall(function() c.p = 1 end)');
        }],
        ['the print handler', () => make({}, { print: failing }).execute_script('print(1)')],
        ['the hook', () => {
          const lua = make();
          lua.set_hook(failing, { line: true });
          lua.execute_script('return 1');
        }],
        ['the read handler', () => {
          const lua = make();
          lua.set_read_handler(failing);
          return lua.execute_script('return pcall(io.read)');
        }],
        ['the file reader', () => {
          const lua = make();
          lua.set_file_reader(failing);
          return lua.execute_script('return pcall(dofile, "x")');
        }],
      ];

      it.each(DOORS)('%s', async (_name, run) => {
        const unhandled: unknown[] = [];
        const listener = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', listener);
        try {
          await run();
          await new Promise((resolve) => { setTimeout(resolve, 10); });
          expect(unhandled).toEqual([]);
        } finally {
          process.off('unhandledRejection', listener);
        }
      });
    });

    // The seed was 0, so keys that collide could be computed once and sent to
    // every context there is. The order of a table's keys follows their hashes.
    it('strings hash differently in each context', () => {
      const orders = new Set(Array.from({ length: 8 }, () => make().execute_script(`
        local t = {} for i = 1, 64 do t["key" .. i] = true end
        local order = {} for k in pairs(t) do order[#order + 1] = k end
        return table.concat(order, " ")`)));
      expect(orders.size).toBeGreaterThan(1);
    });

    // Each new thread counted from nothing, up to an interval it never reached.
    it('short coroutines count towards maxInstructions', () => {
      const lua = make({}, { maxInstructions: 1_000_000 });
      const spin = (threads: number) => lua.execute_script(`
        local function work() local c = 0 for i = 1, 300 do c = c + 1 end return c end
        local total = 0
        for i = 1, ${threads} do total = total + coroutine.wrap(work)() end
        return total`);
      expect(spin(100)).toBe(30_000);
      expect(() => spin(50_000)).toThrow(/instruction limit exceeded/);
    });

    describe('debug.sethook', () => {
      it.each([
        ['maxInstructions', { maxInstructions: 200_000 }, /instruction limit exceeded/],
        ['timeout', { timeout: 100 }, /execution timeout/],
      ])('cannot switch %s off', (_name, options, limit) => {
        const lua = make({}, options);
        expect(lua.execute_script('return select(2, pcall(debug.sethook))'))
          .toMatch(/debug\.sethook is not available: the host is using the debug hook/);
        expect(() => lua.execute_script('pcall(debug.sethook) while true do end')).toThrow(limit);
        expect(() => lua.execute_script('while true do end')).toThrow(limit);
      });

      it('cannot take the hook of set_hook, and works where the host uses none', () => {
        const lua = make();
        const COUNT = `local lines = 0
          debug.sethook(function() lines = lines + 1 end, "l")
          local x = 1
          debug.sethook()
          return lines`;
        expect(lua.execute_script(COUNT)).toBeGreaterThan(0);
        lua.set_hook(() => {}, { line: true });
        expect(() => lua.execute_script(COUNT)).toThrow(/debug\.sethook is not available/);
        lua.remove_hook();
        expect(lua.execute_script(COUNT)).toBeGreaterThan(0);
      });
    });

    describe('handle.ipairs() keeps to the limits', () => {
      it.each([
        ['timeout', { timeout: 100 }, /execution timeout/],
        ['maxInstructions', { maxInstructions: 100_000 }, /instruction limit exceeded/],
      ])('%s', (_name, options, limit) => {
        const lua = make({}, options);
        lua.execute_script('t = setmetatable({}, { __index = type })');  // never nil
        const handle = lua.get_global_ref('t');
        expect(() => handle.ipairs()).toThrow(limit);
        handle.release();
        expect(lua.execute_script('return 6 * 7')).toBe(42);
      });

      it('and a long plain sequence is none of their business', () => {
        const lua = make({}, { maxInstructions: 100_000 });
        const handle = lua.create_table(Array.from({ length: 5000 }, (_, i) => i));
        expect(handle.ipairs()).toHaveLength(5000);
        handle.release();
      });
    });

    // The error was raised again at the next instruction, and a script whose last
    // act was the pcall had none.
    it.each([
      ['return pcall(stop)', 'pcall as the last act'],
      ['return xpcall(stop, function(m) return m end)', 'xpcall as the last act'],
      ['return coroutine.wrap(function() return pcall(stop) end)()', 'the same in a coroutine'],
      ['return pcall(pcall, stop)', 'one pcall in another'],
    ])('abort() is not swallowed by `%s`', (script) => {
      const lua = make({ stop: () => { lua.abort('stopped'); } });
      expect(thrownBy(() => lua.execute_script(script))?.message).toBe('stopped');
      expect(lua.execute_script('return 6 * 7')).toBe(42);
    });

    // A callback mentions its context as a rule, and the context held the callback.
    describe('dispose() lets go of every function the context was given', () => {
      const KINDS: Array<[string, (lua: any, use: () => any) => void]> = [
        ['a global', (lua, use) => { lua.set_global('f', use); }],
        ['userdata', (lua, use) => { lua.set_userdata('u', { use }, { readable: true, methods: { use } }); }],
        ['a class', (lua, use) => {
          lua.register_class('C', { construct: use, methods: { use }, properties: { p: { get: use } } });
        }],
        ['the print handler', (lua, use) => { lua.set_print_handler(use); }],
        ['the read handler', (lua, use) => { lua.set_read_handler(use); }],
        ['the file reader', (lua, use) => { lua.set_file_reader(use); }],
        ['the hook', (lua, use) => { lua.set_hook(use, { line: true }); }],
        ['a type converter', (lua, use) => { lua.register_type_converter(use, use); }],
        ['a from-Lua converter', (lua, use) => { lua.register_from_lua_converter(use, use); }],
        ['a searcher', (lua, use) => { lua.add_searcher(use); }],
      ];

      it.each(KINDS)('%s', async (_name, give) => {
        expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');
        const cycle = () => {
          const payload = {};
          const lua = make();
          give(lua, () => { lua.is_busy(); return payload && undefined; });
          lua.dispose();
          return new WeakRef(payload);
        };
        const refs = Array.from({ length: 20 }, cycle);
        for (let i = 0; i < 10 && refs.some((ref) => ref.deref()); i++) {
          await new Promise((resolve) => { setTimeout(resolve, 5); });
          global.gc!();
        }
        // The last one can still be on the stack of the loop that made it.
        expect(refs.filter((ref) => ref.deref()).length).toBeLessThan(2);
      });

      it('the callbacks given to the constructor', async () => {
        expect(typeof global.gc, 'harness must provide --expose-gc').toBe('function');
        const cycle = () => {
          const payload = {};
          const lua = make({ f: () => { lua.is_busy(); return payload && undefined; } });
          lua.dispose();
          return new WeakRef(payload);
        };
        const refs = Array.from({ length: 20 }, cycle);
        for (let i = 0; i < 10 && refs.some((ref) => ref.deref()); i++) {
          await new Promise((resolve) => { setTimeout(resolve, 5); });
          global.gc!();
        }
        expect(refs.filter((ref) => ref.deref()).length).toBeLessThan(2);
      });
    });

    it('reset() puts back what comes after a callback that fails, and reports it', () => {
      const failure = new Error('getter');
      let broken = false;
      const settings = lua_native.createSharedTable({ volume: 3 });
      const lua = make({
        first: () => 1,
        get second() { if (broken) throw failure; return () => 2; },
        third: () => 3,
        fourth: 4,
      }, { shared: { settings } });
      broken = true;
      expect(thrownBy(() => lua.reset())).toBe(failure);
      expect(lua.execute_script('return first(), type(second), third(), fourth, settings.volume'))
        .toEqual([1, 'nil', 3, 4, 3]);
    });

    // --- errors ----------------------------------------------------------------

    describe.each([['object'], ['map']])('the Error that was thrown is the one caught, tableAs: %s', (tableAs) => {
      class DbError extends Error { code = 'E_DB'; }
      const original = new DbError('connection lost');
      const boom = () => { throw original; };
      const context = (callbacks: any = {}) => make(callbacks, { tableAs });
      const withClass = () => {
        const lua = context();
        lua.register_class('K', {
          construct: () => ({}),
          methods: { method: boom },
          properties: { prop: { get: boom, set: boom } },
        });
        return lua;
      };
      const isDate = (v: any) => v instanceof Date;

      const DOORS: Array<[string, () => unknown]> = [
        ['a callback', () => context({ boom }).execute_script('boom()')],
        ['a method', () => withClass().execute_script('K.new():method()')],
        ['an accessor read', () => withClass().execute_script('return K.new().prop')],
        ['an accessor write', () => withClass().execute_script('K.new().prop = 1')],
        ['an accessor, caught and raised again', () => withClass().execute_script(
          'local ok, e = pcall(function() return K.new().prop end) error(e, 0)')],
        ['an accessor in execute_async', () => withClass().execute_async('return K.new().prop')],
        ['a userdata read', () => {
          const lua = context();
          lua.set_userdata('u', { get prop() { return boom(); } }, { readable: true });
          return lua.execute_script('return u.prop');
        }],
        ['a userdata write', () => {
          const lua = context();
          lua.set_userdata('u', { set prop(_v: any) { boom(); } }, { writable: true });
          return lua.execute_script('u.prop = 1');
        }],
        ['a searcher', () => {
          const lua = context();
          lua.add_searcher(boom);
          return lua.execute_script('require("nowhere")');
        }],
        ['the read handler', () => {
          const lua = context();
          lua.set_read_handler(boom);
          return lua.execute_script('return io.read()');
        }],
        ['the file reader, dofile', () => {
          const lua = context();
          lua.set_file_reader(boom);
          return lua.execute_script('dofile("x")');
        }],
        ['the file reader, loadfile', () => {
          const lua = context();
          lua.set_file_reader(boom);
          return lua.execute_script('local f, message = loadfile("x") error(message, 0)');
        }],
        ['a converter, set_global', () => {
          const lua = context();
          lua.register_type_converter(isDate, boom);
          return lua.set_global('d', new Date(0));
        }],
        ['a converter, a callback\'s result', () => {
          const lua = context({ date: () => new Date(0) });
          lua.register_type_converter(isDate, boom);
          return lua.execute_script('return date()');
        }],
        ['a converter, an awaited value', () => {
          const lua = context({ date: async () => new Date(0) });
          lua.register_type_converter(isDate, boom);
          return lua.execute_async('return date()');
        }],
        ['a converter, an argument of call_async', () => {
          const lua = context();
          lua.execute_script('function id(v) return v end');
          lua.register_type_converter(isDate, boom);
          return lua.call_async('id', new Date(0));
        }],
        ['a from-Lua converter, a result', () => {
          const lua = context();
          lua.register_from_lua_converter(() => true, boom);
          return lua.execute_script('return { 1 }');
        }],
        ['a from-Lua converter, an argument', () => {
          const lua = context({ take: () => {} });
          lua.register_from_lua_converter(() => true, boom);
          return lua.execute_script('take({ 1 })');
        }],
        ['a from-Lua converter, execute_async', () => {
          const lua = context();
          lua.register_from_lua_converter(() => true, boom);
          return lua.execute_async('return { 1 }');
        }],
        ['a from-Lua converter, a worker run', () => {
          const lua = context();
          lua.register_from_lua_converter(() => true, boom);
          return lua.execute_script_async('return { 1 }');
        }],
        ['for...of a coroutine', () => {
          const lua = context({ boom });
          return [...lua.create_coroutine('return function() coroutine.yield(1) boom() end')];
        }],
        ['for await...of a coroutine', async () => {
          const lua = context({ boom });
          for await (const _ of lua.create_coroutine('return function() coroutine.yield(1) boom() end'));
        }],
      ];

      it.each(DOORS)('%s', async (_name, run) => {
        let error: any;
        try { await run(); } catch (caught) { error = caught; }
        expect(error).toBe(original);
        expect(error.code).toBe('E_DB');
      });
    });

    // Lua has no name for the Error behind a text, so the text has to arrive as it
    // left. Documented in the README.
    it('a script that writes its own message over an accessor\'s gets a new error', () => {
      const lua = make();
      lua.register_class('K', { construct: () => ({}), properties: { p: { get: () => { throw new RangeError('low'); } } } });
      const error = thrownBy(() => lua.execute_script(
        'local ok, e = pcall(function() return K.new().p end) error("while loading: " .. e, 0)'));
      expect(error).not.toBeInstanceOf(RangeError);
      expect(error.message).toMatch(/^while loading: .*low/);
    });

    it('a constructor or an accessor that returns a Promise is refused', () => {
      const lua = make();
      lua.register_class('User', { construct: async (id: number) => ({ id }), readable: true });
      expect(() => lua.execute_script('return User.new(1)')).toThrow(/Class 'User' constructor returned a Promise/);
      lua.register_class('Box', {
        construct: () => ({}),
        properties: { p: { get: async () => 5, set: async () => {} } },
      });
      expect(() => lua.execute_script('return Box.new().p')).toThrow(/the getter of property 'p' returned a Promise/);
      expect(() => lua.execute_script('Box.new().p = 1')).toThrow(/the setter of property 'p' returned a Promise/);
    });

    it('xpcall keeps its own handler after a pcall inside it has caught something', () => {
      const lua = make({}, { maxInstructions: 200_000 });
      expect(lua.execute_script(`
        return xpcall(function()
          pcall(function() while true do end end)
          error("boom", 0)
        end, function(m) return "handled: " .. m end)`)).toEqual([false, 'handled: boom']);
    });

    // Every level of coroutines unwound with a handler of its own to run, and the
    // deadline was long past.
    it('a timeout is on time after xpcall has been used', { timeout: 30_000 }, () => {
      const lua = make({}, { libraries: 'sandbox', timeout: 100, maxMemory: 512 * 1024 * 1024 });
      const start = performance.now();
      expect(() => lua.execute_script(`
        xpcall(function() end, print)
        local cos = {}
        local function descend(depth, k)
          if depth > 0 then local r = descend(depth - 1, k) return r end
          if k == 0 then while true do end end
          coroutine.resume(cos[k], 9900, k - 1)
          return 1
        end
        for i = 1, 40 do cos[i] = coroutine.create(descend) end
        descend(9900, 40)`)).toThrow(/execution timeout/);
      if (!process.env.LUA_NATIVE_SANITIZED) expect(performance.now() - start).toBeLessThan(1500);
    });

    // --- finalizers ------------------------------------------------------------

    // The collector is off while a finalizer runs. Out of memory in ours, under a
    // coroutine, jumped past the code that turns it on again.
    it('running out of memory in a userdata finalizer does not stop the collector', { timeout: 30_000 }, () => {
      for (let size = 341; size < 372; size += 1) {
        const lua = make({}, { libraries: 'sandbox', maxMemory: 300_000 });
        lua.set_userdata('u1', { i: 1 }, { readable: true });
        const run = () => lua.execute_script(`
          CO = coroutine.create(function()
            HOLD = {} for i = 1, 3000 do HOLD[i] = false end
            local rep, pcall, gc, n = string.rep, pcall, collectgarbage, 0
            local function fill(size)
              while true do
                local ok, s = pcall(rep, "x", size)
                if not ok then return end
                n = n + 1 HOLD[n] = s
              end
            end
            local function collect() gc("collect") return end
            local function last()
              LAST = setmetatable({}, { __gc = function(self) HOLD[2999] = self HOLD[2998] = rep("y", ${size}) end })
            end
            last() collect() collect() gc("stop")
            for r = 1, 10 do fill(10000) fill(1000) fill(500) collect() end
            u1 = nil LAST = nil collect()
          end)
          return coroutine.resume(CO)`);
        expect(run, `size ${size}`).not.toThrow();
        lua.set_global('HOLD', null);
        expect(lua.execute_script(`
          COUNT = 0
          for i = 1, 100 do setmetatable({}, { __gc = function() COUNT = COUNT + 1 end }) end
          collectgarbage() collectgarbage()
          return COUNT`), `size ${size}`).toBe(100);
        lua.dispose();
      }
    });

    it('a finalizer can call the JS function its object holds', () => {
      const log: string[] = [];
      const lua = make();
      lua.execute_script(`
        res = setmetatable({}, { __gc = function(self) ok, err = pcall(self.on_close, "bye") end })
        function attach(callback) res.on_close = callback end`);
      lua.call('attach', (message: string) => { log.push(message); });
      lua.execute_script('res = nil collectgarbage() collectgarbage()');
      expect(lua.execute_script('return ok, err')).toEqual([true, null]);
      expect(log).toEqual(['bye']);
      // And it is let go of once nothing can call it.
      lua.execute_script('collectgarbage() collectgarbage()');
      expect(lua.info().bindingRefs.callbacks).toBe(0);
    });

    it('a failed property read does not leak the name of its class', { timeout: 60_000 }, () => {
      const name = `C${'x'.repeat(2000)}`;
      const lua = make({}, { maxMemory: 600_000 });
      lua.register_class(name, { construct: () => ({}), readable: true, methods: { m: () => 1 } });
      lua.execute_script(`
        object = ${name}.new()
        function attempts(count)
          local hold, n = {}, 0
          for i = 1, 60 do hold[i] = false end
          collectgarbage() collectgarbage("stop")
          for _, size in ipairs { 100000, 10000, 1000, 300, 100, 41 } do
            while n < 60 do
              local ok, s = pcall(string.rep, "x", size)
              if not ok then break end
              n = n + 1 hold[n] = s
            end
          end
          for _ = 1, count do pcall(function(o) return o.missing end, object) end
          hold = nil
          collectgarbage("restart") collectgarbage()
        end`);
      lua.execute_script('attempts(2000)');  // settle the allocator
      const before = process.memoryUsage().rss;
      lua.execute_script('attempts(100000)');
      // About 200 MB was lost here. A sanitizer keeps freed memory.
      if (!process.env.LUA_NATIVE_SANITIZED) {
        expect(process.memoryUsage().rss - before).toBeLessThan(80 * 1024 * 1024);
      }
    });

    // --- identity --------------------------------------------------------------

    it('one object can be an instance in two contexts', () => {
      const db = { password: 'hunter2' };
      const open = () => {
        const lua = make();
        lua.register_class('Db', { construct: () => db, methods: { me: (self: any) => self, ping: () => 'pong' } });
        lua.execute_script('db = Db.new()');
        return lua;
      };
      const CHECK = 'return type(db:me()), db:me():ping(), rawequal(db, db:me()), (pcall(function() return db:me().password end))';
      const a = open();
      const before = a.execute_script(CHECK);
      const b = open();
      expect(a.execute_script(CHECK)).toEqual(before);
      expect(b.execute_script(CHECK)).toEqual(before);
      expect(before.slice(0, 3)).toEqual(['userdata', 'pong', true]);
      expect(Object.getOwnPropertyNames(db)).toEqual(['password']);
    });

    it('an object made from an instance is not that instance', () => {
      const lua = make();
      lua.register_class('C', { construct: () => ({ x: 1 }), readable: true });
      const child = Object.create(lua.execute_script('return C.new()'));
      child.x = 5;
      child.y = 6;
      lua.set_global('child', child);
      expect(lua.execute_script('return type(child), child.x, child.y')).toEqual(['table', 5, 6]);
    });

    it('an object from set_userdata is the same userdata when it comes back', () => {
      const lua = make({ same: (v: any) => v });
      const conn = { secret: 1 };
      lua.set_userdata('conn', conn, { methods: { hi: () => 'hi' } });
      expect(lua.execute_script(
        'local c = same(conn) return type(c), rawequal(c, conn), c == conn, c:hi(), c.secret'))
        .toEqual(['userdata', true, true, 'hi', null]);
      // From JavaScript too, and after Lua has let go of it.
      lua.execute_script('conn = nil collectgarbage() collectgarbage()');
      lua.set_global('again', conn);
      expect(lua.execute_script('return type(again), again:hi(), rawequal(again, same(again))'))
        .toEqual(['userdata', 'hi', true]);
      // In a context that has not seen it, it is data.
      const other = make();
      other.set_global('conn', conn);
      expect(other.execute_script('return type(conn), conn.secret')).toEqual(['table', 1]);
    });

    it('readable userdata does not lead to the Function constructor', () => {
      const lua = make({}, { libraries: 'sandbox' });
      lua.set_userdata('f', function hello() {}, { readable: true });
      lua.set_userdata('o', { a: 1 }, { readable: true });
      lua.register_class('C', { construct: () => ({}), readable: true });
      expect(lua.execute_script('return f.constructor, o.constructor, o.__proto__, C.new().constructor, o.a'))
        .toEqual([null, null, null, null, 1]);
      // One of the object's own is a property like any other.
      lua.set_userdata('own', { constructor: 'mine' }, { readable: true });
      expect(lua.execute_script('return own.constructor')).toBe('mine');
    });

    // --- conversion ------------------------------------------------------------

    describe('tableAs: \'map\' does not refuse ordinary data', () => {
      const rows = Array.from({ length: 100 }, (_, i) => Array.from({ length: 1024 }, (__, j) => i * 1024 + j));
      it.each([
        ['maxInstructions', { maxInstructions: 10_000 }],
        ['maxMemory', { maxMemory: 1_500_000 }],
      ])('%s', (_name, options) => {
        const lua = make({}, { tableAs: 'map', ...options });
        lua.set_global('rows', rows);
        for (let i = 0; i < 3; i++) expect(lua.get_global('rows').size).toBe(100);
        expect(lua.get_global('rows').get(100).get(1024)).toBe(99 * 1024 + 1023);
      });

      it('and a small table that is a large copy is still refused', () => {
        const lua = make({}, { tableAs: 'map', maxMemory: 2_000_000 });
        expect(() => lua.execute_script('local t = {} for i = 1, 40 do t = { t, t } end return t'))
          .toThrow(/not enough memory/);
      });
    });

    describe('strictConversion holds wherever a value crosses', () => {
      const strict = (options: any = {}) => make({}, { strictConversion: true, ...options });
      it.each([
        ['set_global', (lua: any) => lua.set_global('x', [1, null, 3])],
        ['create_table, an array', (lua: any) => lua.create_table([1, null, 3])],
        ['create_table, an object', (lua: any) => lua.create_table({ a: null })],
        ['register_module', (lua: any) => lua.register_module('m', { a: null })],
      ])('%s', (_name, put) => {
        expect(() => put(strict())).toThrow(/strict conversion: null\/undefined at/);
        expect(() => put(make())).not.toThrow();
      });

      it('refuses the keys a Map loses too', () => {
        const lua = strict({ tableAs: 'map' });
        expect(() => lua.execute_script('return { [print] = 1, x = 2 }'))
          .toThrow(/strict conversion: a Lua table key of type 'function' would be dropped/);
        expect(() => lua.execute_script('return { nested = { [{}] = 1 } }'))
          .toThrow(/strict conversion: a Lua table key of type 'table' would be dropped/);
        expect(() => lua.execute_script('return { ["\\xFF"] = 1, ["\\xFE"] = 2 }'))
          .toThrow(/strict conversion: a Lua table key containing bytes that are not valid UTF-8.*binaryStrings: true/s);
        expect(lua.execute_script('return { [1] = "a", ["1"] = "b", [true] = "c" }'))
          .toEqual(new Map<unknown, string>([[1, 'a'], ['1', 'b'], [true, 'c']]));
        const bytes = strict({ tableAs: 'map', binaryStrings: true });
        expect(bytes.execute_script('return { ["\\xFF"] = 1, ["\\xFE"] = 2 }').size).toBe(2);
      });
    });

    it('a handle takes back every key it gives out', () => {
      const lua = make({}, { binaryStrings: true });
      lua.execute_script(`t = { [math.maxinteger] = "big", [math.mininteger] = "low", ["a\\xFFb"] = "bytes",
        text = "text", [7] = "seven", [1.5] = "half", [true] = "yes" }`);
      const handle = lua.get_global_ref('t');
      const keys = handle.keys();
      expect(keys).toHaveLength(7);
      for (const key of keys) {
        expect(handle.has(key)).toBe(true);
        const value = handle.get(key);
        expect(value).not.toBeNull();
        handle.set(key, 'seen');
        expect(new TextDecoder().decode(handle.get(key))).toBe('seen');
      }
      expect(lua.execute_script('local n = 0 for _, v in pairs(t) do if v == "seen" then n = n + 1 end end return n')).toBe(7);
      expect(() => handle.get(2n ** 64n)).toThrow(/get\(\) key must be a string, number, or boolean, or a BigInt/);
      expect(() => handle.get({})).toThrow(/get\(\) key must be a string, number, or boolean, or a BigInt/);
      handle.release();
    });

    it.each([['object'], ['map']])('a from-Lua converter reaches nested tables, tableAs: %s', (tableAs) => {
      class Money { constructor(public cents: number) {} }
      const field = (v: any, key: string) => (v instanceof Map ? v.get(key) : v?.[key]);
      const lua = make({}, { tableAs });
      lua.register_from_lua_converter((v: any) => field(v, 'kind') === 'Money', (v: any) => new Money(field(v, 'cents')));
      const order = lua.execute_script(
        'return { total = { kind = "Money", cents = 5 }, items = { list = { kind = "Money", cents = 7 } } }');
      expect(field(order, 'total')).toEqual(new Money(5));
      expect(field(order, 'total')).toBeInstanceOf(Money);
      expect(field(field(order, 'items'), 'list')).toBeInstanceOf(Money);
    });

    it('a table proxy shows string keys that look like numbers', () => {
      const lua = make();
      const proxy = lua.execute_script(
        'return setmetatable({ ["1"] = "one", ["2.5"] = "float", [3] = "int", both = 1 }, { __name = "T" })');
      expect(Object.keys(proxy).sort()).toEqual(['1', '2.5', '3', 'both']);
      expect([proxy[1], proxy['2.5'], proxy[3]]).toEqual(['one', 'float', 'int']);
      expect('1' in proxy).toBe(true);
      expect({ ...proxy }).toEqual({ 1: 'one', 2.5: 'float', 3: 'int', both: 1 });
      const twice = lua.execute_script('return setmetatable({ [1] = "int", ["1"] = "str" }, { __name = "T" })');
      expect(Object.keys(twice)).toEqual(['1']);
    });

    // --- runs and output -------------------------------------------------------

    it('a cancelled run closes its to-be-closed variables', async () => {
      const log: string[] = [];
      const lua = make({ wait: () => new Promise(() => {}), log: (s: string) => { log.push(s); } });
      const run = rejectionOf(lua.execute_async(`
        local lock <close> = setmetatable({}, { __close = function() log("released") end })
        log("taken")
        wait()`));
      lua.cancel();
      expect((await run).message).toMatch(/execution cancelled/);
      expect(log).toEqual(['taken', 'released']);
      expect(lua.is_busy()).toBe(false);
      // A coroutine of the caller's stays theirs.
      const co = lua.create_coroutine(`return function()
        local lock <close> = setmetatable({}, { __close = function() log("closed") end })
        wait() end`);
      const resumed = rejectionOf(lua.resume_async(co));
      lua.cancel();
      expect((await resumed).message).toMatch(/execution cancelled/);
      expect(log).toEqual(['taken', 'released']);
      lua.close(co);
      expect(log).toEqual(['taken', 'released', 'closed']);
    });

    describe('the print handler gets what was bound for stdout and nothing else', () => {
      const WRITE = `
        local path = os.tmpname()
        local file = assert(io.open(path, "w"))
        io.output(file)
        io.write("to ", "the file", "\\n")
        file:write("directly\\n")
        io.close()
        io.output(io.stdout)
        local back = assert(io.open(path))
        local text = back:read("a")
        back:close()
        os.remove(path)
        return text`;
      it.each([
        ['with a handler', (lua: any, take: any) => { lua.set_print_handler(take); }],
        ['after one was removed', (lua: any, take: any) => { lua.set_print_handler(take); lua.set_print_handler(null); }],
      ])('io.write to a file writes to the file, %s', (_name, install) => {
        const printed: string[] = [];
        const lua = make();
        install(lua, (text: string) => { printed.push(text); });
        expect(lua.execute_script(WRITE)).toBe('to the file\ndirectly\n');
        expect(printed).toEqual([]);
      });

      it('and what goes to stdout by any road goes to the handler', () => {
        const printed: string[] = [];
        const lua = make({}, { print: (text: string) => { printed.push(text); } });
        expect(lua.execute_script(`print("a") io.write("b") io.stdout:write("c", 1)
          return io.type(io.write("")), io.write("") == io.stdout`)).toEqual(['file', true]);
        expect(printed.join('')).toBe('a\nbc1');
      });
    });

    // --- the type definitions --------------------------------------------------

    describe('the type definitions', () => {
      const root = path.resolve(__dirname, '../..');
      // A checkout on Windows may have CRLF line endings.
      const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n');
      const declared = [...read('types.d.ts').matchAll(/^export (?:interface|type) (\w+)/gm)].map((m) => m[1]!);

      it.each(['index.d.ts', 'browser.d.ts'])('%s exports every type that types.d.ts declares', (file) => {
        const text = read(file);
        const reexported = /export type \{([^}]*)\} from '\.\/types\.js'/.exec(text)![1]!
          .split(',').map((s) => s.trim()).filter(Boolean);
        const own = [...text.matchAll(/^export interface (\w+)/gm)].map((m) => m[1]);
        expect(declared.length).toBeGreaterThan(30);
        expect([...reexported, ...own].sort()).toEqual([...declared].sort());
      });

      it('the README\'s TypeScript block imports what it uses and declares nothing twice', () => {
        const readme = read('README.md');
        const block = /```typescript\n([\s\S]*?)```/.exec(readme.slice(readme.indexOf('## TypeScript Support')))![1]!;
        const imports = /import type \{([^}]*)\}/.exec(block)![1]!;
        const code = block.slice(block.indexOf('// Type-safe callback definition')).replace(/\/\/.*$/gm, '');
        const used = declared.filter((name) => new RegExp(`\\b${name}\\b`).test(code));
        expect(used.filter((name) => !new RegExp(`\\b${name}\\b`).test(imports))).toEqual([]);
        const names = [...code.matchAll(/^(?:const|class) (\w+)/gm)].map((m) => m[1]!);
        expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
      });
    });
  });

  describe('December 2026 audit, the minor list', () => {
    const WASM = observed !== 'native';
    const make = (callbacks: any = {}, options: any = {}): any =>
      new lua_native.init(callbacks, { ...ALL_LIBS, ...options });
    const thrownBy = (run: () => unknown): any => {
      try { run(); } catch (error) { return error; }
      return undefined;
    };

    describe('a write to a host object under a key that names no property', () => {
      const WRITE = (key: string) => `return select(2, pcall(function() x[${key}] = 1 end))`;
      it.each([['a boolean', 'true', 'boolean'], ['a table', '{}', 'table']])('raises for %s', (_name, key, type) => {
        const lua = make();
        lua.set_userdata('x', {}, { readable: true, writable: true });
        expect(lua.execute_script(WRITE(key))).toMatch(`a ${type} value cannot be a property name`);
        expect(lua.execute_script(`return x[${key}] == nil`)).toBe(true);
      });

      it('raises for an instance of a class, and an ordinary write still lands', () => {
        const lua = make();
        const object: any = {};
        lua.register_class('K', { construct: () => object, readable: true, writable: true });
        lua.execute_script('x = K.new()');
        expect(lua.execute_script(WRITE('false'))).toMatch('a boolean value cannot be a property name');
        lua.execute_script('x.a = 1; x[2] = 3');
        expect(object).toEqual({ a: 1, 2: 3 });
      });
    });

    it('register_class refuses the empty name, for a class and for its base', () => {
      const lua = make();
      const definition = { construct: () => ({}) };
      expect(() => lua.register_class('', definition)).toThrow('the class name cannot be empty');
      expect(() => lua.register_class('A', { ...definition, extends: '' })).toThrow("base class '' is not registered");
      lua.register_class('A', definition);
      expect(lua.execute_script('return type(A.new())')).toBe('userdata');
    });

    describe('an error message keeps what follows a NUL', () => {
      const RAISE = "error('a\\0b', 0)";
      const doors: [string, (lua: any) => unknown][] = [
        ['execute_script', (lua) => lua.execute_script(RAISE)],
        ['execute_async', (lua) => lua.execute_async(RAISE)],
        ['execute_script_async', (lua) => lua.execute_script_async(RAISE)],
        ['call', (lua) => lua.call('f')],
        ['call_async', (lua) => lua.call_async('f')],
        ['a Lua function', (lua) => lua.get_global('f')()],
        ['pcall', (lua) => { throw lua.pcall(lua.get_global('f')).error; }],
        ['create_coroutine', (lua) => lua.create_coroutine(RAISE)],
        ['a Proxy', (lua) => lua.get_global('T').missing],
        ['a table handle', (lua) => lua.get_global_ref('T').get('missing')],
        ['a searcher\'s module', (lua) => {
          lua.add_searcher(() => RAISE);
          lua.execute_script('require "m"');
        }],
      ];
      it.each(doors)('%s', async (_name, door) => {
        const lua = make();
        lua.execute_script(`
          function f() ${RAISE} end
          T = setmetatable({}, { __index = f })`);
        let error: any;
        try { await door(lua); } catch (e) { error = e; }
        expect(error).toBeInstanceOf(Error);
        expect(error.message.slice(0, 3)).toBe('a\0b');
      });

      it('what a callback, a getter and a setter threw, and a property\'s name', () => {
        const lua = make({ fail: () => { throw 'p\0q'; } });
        lua.register_class('K', {
          construct: () => ({}),
          properties: {
            'n\0m': { get: () => { throw 'p\0q'; }, set: () => { throw 'r\0s'; } },
          },
        });
        const caught = (body: string) =>
          lua.execute_script(`local k = K.new() return select(2, pcall(function() ${body} end))`);
        expect(caught('fail()')).toBe("Host function 'fail' threw an exception: p\0q");
        expect(caught("return k['n\\0m']")).toMatch("Error reading property 'n\0m': p\0q");
        expect(caught("k['n\\0m'] = 1")).toMatch("Error writing property 'n\0m': r\0s");
        expect(thrownBy(() => lua.execute_script('fail()')).message).toMatch('p\0q');
      });
    });

    // Making a Lua string of each number key could run a finalizer in the middle of
    // the walk, and one that adds to the table moves its entries.
    it('Object.keys lists every key when a finalizer adds to the table meanwhile', () => {
      let missing = 0;
      for (let round = 0; round < 12; ++round) {
        const lua = make();
        lua.execute_script(`
          T = setmetatable({}, {})
          for i = 1, 3000 do T[i * 7] = i end
          collectgarbage('generational')
          for i = 1, 3000 do
            setmetatable({}, { __gc = function() for k = 1, 20 do T['g' .. i .. '_' .. k] = 1 end end })
          end`);
        const keys = new Set(Object.keys(lua.get_global('T')));
        for (let i = 1; i <= 3000; ++i) if (!keys.has(String(i * 7))) ++missing;
        lua.dispose();
      }
      expect(missing).toBe(0);
    });

    describe('maxInstructions does not charge a run for the ones before it', () => {
      it.each([[1000, 1], [5000, 2100]])('a limit of %i', (maxInstructions, turns) => {
        const lua = make({}, { maxInstructions });
        lua.execute_script(`function f() local n = 0 for i = 1, ${turns} do n = n + i end return n end`);
        let failed = 0;
        for (let i = 0; i < 3000; ++i) if (thrownBy(() => lua.call('f')) !== undefined) ++failed;
        expect(failed).toBe(0);
        expect(() => lua.execute_script('while true do end')).toThrow('instruction limit exceeded');
      });

      it('and coroutines cannot be used to run free of it', () => {
        const lua = make({}, { maxInstructions: 20_000 });
        expect(() => lua.execute_script(`
          local all = {}
          for i = 1, 100 do all[i] = coroutine.wrap(function() while true do for _ = 1, 100 do end coroutine.yield() end end) end
          while true do for i = 1, 100 do all[i]() end end`)).toThrow('instruction limit exceeded');
      });
    });

    it('a Proxy property says it is writable, and its descriptor can be put back', () => {
      const proxy = make().execute_script('return setmetatable({ a = 1 }, {})');
      const descriptor = Object.getOwnPropertyDescriptor(proxy, 'a')!;
      expect(descriptor).toEqual({ value: 1, writable: true, enumerable: true, configurable: true });
      Object.defineProperty(proxy, 'a', { ...descriptor, value: 2 });
      Object.defineProperty(proxy, 'a', Object.getOwnPropertyDescriptor(proxy, 'a')!);
      expect(proxy.a).toBe(2);
    });

    it('warnings are off until a script turns them on, and then go to stderr', () => {
      const target = JSON.stringify(new URL('../../tools/target.mjs', import.meta.url).href);
      const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', `
        const { default: m } = await import(${target});
        const lua = new m.init({}, { libraries: 'all', print: (text) => process.stdout.write(text) });
        lua.execute_script(\`
          warn('one')
          setmetatable({}, { __gc = function() error('two') end }) collectgarbage()
          warn('@on') warn('three', ' and ', 'four') print('five')
          setmetatable({}, { __gc = function() error('six') end }) collectgarbage()
          warn('@off') warn('seven')\`);`], { env: childEnv(), encoding: 'utf8', timeout: 60_000 });
      expect(status).toBe(0);
      expect(stdout.trim()).toBe('five');
      const lines = stderr.split(/\r?\n/).filter((line) => line.startsWith('Lua warning: '));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe('Lua warning: three and four');
      expect(lines[1]).toMatch(/^Lua warning: error in __gc .*six/);
    });

    describe('an unpaired surrogate', () => {
      it('arrives as U+FFFD, and a property under one keeps its value', () => {
        const lua = make();
        lua.set_global('s', '\ud800');
        expect(lua.execute_script("return s == '\\xEF\\xBF\\xBD'")).toBe(true);
        expect(lua.create_table({ '\ud800': 7 }).get('\ufffd')).toBe(7);
      });

      it.each([
        ['set_global', (lua: any, value: any) => lua.set_global('x', value)],
        ['create_table', (lua: any, value: any) => lua.create_table(value)],
        ['nested', (lua: any, value: any) => lua.set_global('x', [value])],
      ])('two names that become one key are refused under strictConversion: %s', (_name, store) => {
        expect(() => store(make({}, { strictConversion: true }), { '\ud800': 1, '\ud801': 2 }))
          .toThrow('two property names both become the string');
        expect(() => store(make(), { '\ud800': 1, '\ud801': 2 })).not.toThrow();
        expect(() => store(make({}, { strictConversion: true }), { '\ud800': 1, a: 2 })).not.toThrow();
      });
    });

    describe('a property on Object.prototype that a descriptor or a trap would inherit', () => {
      it.each(['get', 'set', 'value', 'writable', 'apply', 'getPrototypeOf'])('%s', (name) => {
        const early = make();
        let seen: unknown;
        const prototype = Object.prototype as any;
        prototype[name] = function (key: any) { return this?.[key]; };
        try {
          const read = (lua: any) => {
            const proxy = lua.execute_script('return setmetatable({ a = 1 }, {})');
            Object.defineProperty(proxy, 'b', { __proto__: null, value: 3 } as any);
            return [
              lua.execute_script('return function() return 5 end')(),
              lua.execute_script('return { a = 1 }').a,
              lua.create_table({ b: 2 }).get('b'),
              lua.resume(lua.create_coroutine('return function() coroutine.yield(4) end')).values[0],
              proxy.a, proxy.b,
              Object.keys(proxy).length,
              Object.getOwnPropertyDescriptor(proxy, 'a')!.value,
            ].join();
          };
          seen = [read(early), read(make())];
        } catch (error) {
          seen = error;
        } finally {
          delete prototype[name];
        }
        expect(seen).toEqual(['5,1,2,4,1,3,2,1', '5,1,2,4,1,3,2,1']);
        expect(early.execute_script('return 1')).toBe(1);
      });
    });

    // Emscripten's own unwound the module, and the context with it.
    it('os.exit ends the process, or raises where there is none, and the context goes on', () => {
      const target = JSON.stringify(new URL('../../tools/target.mjs', import.meta.url).href);
      const { status, stdout } = spawnSync(process.execPath, ['--input-type=module', '-e', `
        const { default: m } = await import(${target});
        const lua = new m.init({}, { libraries: 'all' });
        const tell = () => { try { lua.execute_script('os.exit(3)'); } catch (e) { console.log(e.message.split('\\n')[0]); } };
        tell();
        lua.reset();
        tell();
        console.log(lua.execute_script('return 6 * 7'));`], { env: childEnv(), encoding: 'utf8', timeout: 60_000 });
      const refused = '[string "os.exit(3)"]:1: os.exit is not available: there is no process here to end';
      expect([status, stdout.trim().split('\n')]).toEqual(WASM ? [0, [refused, refused, '42']] : [3, ['']]);
    });

    describe('arrays are measured once, and are what Array.isArray says', () => {
      // Natively there is an address for every element.
      it.runIf(WASM).each([
        ['set_global', (lua: any, value: any) => lua.set_global('x', value)],
        ['create_table', (lua: any, value: any) => lua.create_table(value)],
      ])('one too long for the address space is refused in words: %s', (_name, store) => {
        const lua = make();
        const long: any[] = [];
        long.length = 2 ** 32 - 1;
        expect(() => store(lua, long)).toThrow('not enough memory for an array of 4294967295 elements');
        expect(() => store(lua, long)).toThrow(/^not enough memory/);
        expect(lua.execute_script('return 1')).toBe(1);
      });

      const changing = (change: (array: number[]) => void) => {
        const array = [1, 2, 3];
        Object.defineProperty(array, 0, { get() { change(array); return 1; }, enumerable: true });
        return array;
      };
      it.each([
        ['set_global', (lua: any, value: any) => { lua.set_global('x', value); return lua.execute_script('return #x'); }],
        ['create_table', (lua: any, value: any) => lua.create_table(value).length()],
      ])('one that changes while it is read: %s', (_name, lengthOf) => {
        expect(lengthOf(make(), changing((array) => { array.push(9); }))).toBe(3);
        expect(lengthOf(make(), changing((array) => { array.length = 1; }))).toBe(1);
        expect(() => lengthOf(make({}, { strictConversion: true }), changing((array) => { array.length = 1; })))
          .toThrow('null/undefined at array index 1');
      });

      const proxied = <T,>(array: T[]) => new Proxy(array, {});
      it('a Proxy around an array is a list where a list is wanted', () => {
        const lua = make({}, { libraries: proxied(['base', 'math']) });
        expect(lua.execute_script('return math ~= nil and string == nil')).toBe(true);
        expect(lua.create_environment({ whitelist: proxied(['print']) }).get('print')).toBeTypeOf('function');
      });

      it('and is refused where an object is', () => {
        const lua = make();
        expect(() => make({}, { shared: proxied([]) })).toThrow('shared must be an object');
        expect(() => lua.create_environment(proxied([]))).toThrow('options must be an object');
        expect(() => lua.set_hook(() => {}, proxied([]))).toThrow('requires an options object');
        lua.register_class('K', { construct: () => proxied([]) });
        expect(() => lua.execute_script('K.new()')).toThrow('constructor must return an object');
      });
    });
  });

  describe('December 2026 audit, four mismatches', () => {
    const make = (callbacks: any = {}, options: any = {}): any =>
      new lua_native.init(callbacks, { ...ALL_LIBS, ...options });
    const thrownBy = (run: () => unknown): any => {
      try { run(); } catch (error) { return error; }
      return undefined;
    };

    // The rest of what a context mints is refused by another one ("refused, not
    // silently mis-copied"); a Lua function is a JavaScript function.
    describe('a Lua function from another context', () => {
      const DOUBLE = 'return function(n) return n * 2 end';

      it('is a host callback, wherever a value goes in', async () => {
        const [a, b] = [make(), make()];
        const double = a.execute_script(DOUBLE);
        b.set_global('f', double);
        b.set_global('nested', { double });
        b.register_module('m', { double });
        expect(b.execute_script('return f(4), nested.double(5), require("m").double(6)')).toEqual([8, 10, 12]);
        expect(b.create_table({ double }).get('double')(7)).toBe(14);
        expect(b.pcall(double, 8)).toEqual({ ok: true, value: 16 });
        expect(await b.execute_async('return f(9)')).toBe(18);
      });

      it('runs in the context that made it', () => {
        const [a, b] = [make(), make()];
        a.set_global('who', 'a');
        b.set_global('who', 'b');
        b.set_global('f', a.execute_script('return function() return who end'));
        expect(b.execute_script('return f(), who')).toEqual(['a', 'b']);
      });

      it.each([
        ['closed', (a: any) => a.dispose(), 'its Lua context has been closed'],
        ['reset', (a: any) => a.reset(), 'its Lua state was replaced by reset()'],
      ])('throws once that context is %s', (_name, end, reason) => {
        const [a, b] = [make(), make()];
        b.set_global('f', a.execute_script(DOUBLE));
        end(a);
        expect(() => b.execute_script('return f(1)')).toThrow(reason);
        expect(b.execute_script('return type(f)')).toBe('function');
      });

      it('is refused where the Lua function itself is needed', async () => {
        const [a, b] = [make(), make()];
        const double = a.execute_script(DOUBLE);
        const refused = 'belongs to a different Lua context';
        expect(() => b.create_coroutine(double)).toThrow(refused);
        expect(() => b.release(double)).toThrow(refused);
        await expect(b.call_async(double, 1)).rejects.toThrow(refused);
        expect(double(2)).toBe(4);
      });
    });

    describe('an error that is a table has one text at every door', () => {
      const doors: [string, (lua: any, raise: string) => unknown][] = [
        ['execute_script', (lua, raise) => lua.execute_script(raise)],
        ['execute_async', (lua, raise) => lua.execute_async(raise)],
        ['execute_script_async', (lua, raise) => lua.execute_script_async(raise)],
        ['load_bytecode', (lua, raise) => lua.load_bytecode(lua.compile(raise))],
        ['create_coroutine', (lua, raise) => lua.create_coroutine(raise)],
        ['call', (lua) => lua.call('f')],
        ['call_async', (lua) => lua.call_async('f')],
        ['a Lua function', (lua) => lua.get_global('f')()],
        ['pcall', (lua) => { throw lua.pcall(lua.get_global('f')).error; }],
        ['resume', (lua) => { throw new Error(lua.resume(lua.create_coroutine('return f')).error); }],
        ['resume_async', async (lua) => { throw new Error((await lua.resume_async(lua.create_coroutine('return f'))).error); }],
        ['iteration', (lua) => [...lua.create_coroutine('return f')]],
        ['a metamethod', (lua) => { lua.execute_script('t = setmetatable({}, { __index = f })'); return lua.get_global_ref('t').get('x'); }],
        ['close', (lua) => {
          const thread = lua.create_coroutine(
            'return function() local x <close> = setmetatable({}, { __close = f }); coroutine.yield() end');
          lua.resume(thread);
          return lua.close(thread);
        }],
      ];
      const textAt = async (door: (lua: any, raise: string) => unknown, value: string) => {
        const lua = make();
        const raise = `error(${value})`;
        lua.execute_script(`function f() ${raise} end`);
        try { await door(lua, raise); } catch (error: any) { return error.message.split('\nstack traceback:')[0]; }
        return 'no error';
      };

      it.each(doors)('%s', async (_name, door) => {
        expect(await textAt(door, '{ message = "m", code = 7 }')).toBe('m');
        expect(await textAt(door, 'setmetatable({ message = "m" }, {})')).toBe('m');
        expect(await textAt(door, '{ message = "a\\0b" }')).toBe('a\0b');
        // Its own rendering comes first, and one that is no string is none.
        expect(await textAt(door, 'setmetatable({ message = "m" }, { __tostring = function() return "ts" end })')).toBe('ts');
        expect(await textAt(door, 'setmetatable({ message = "m" }, { __tostring = function() return 5 end })')).toBe('m');
        // Read raw: the error object's __index is not asked.
        expect(await textAt(door, 'setmetatable({}, { __index = { message = "m" } })')).not.toBe('m');
        expect(await textAt(door, '{ message = 5 }')).toMatch(/^\(error object is a table value\)$|^table: (?:0x)?[0-9a-f]+$/i);
      });

      it('keeps the message where the rendering raises, without a message handler', () => {
        const lua = make();
        const step = lua.resume(lua.create_coroutine(
          'return function() error(setmetatable({ message = "m" }, { __tostring = function() error("no") end })) end'));
        expect(step.error).toBe('m');
      });

      it('carries the traceback of the raise', () => {
        expect(() => make().execute_script('local function inner() error({ message = "m" }) end inner()'))
          .toThrow(/^m\nstack traceback:\n[^]*in local 'inner'/);
      });
    });

    describe('a table reference where a table is made from an object', () => {
      const FIELDS = '{ 10, 20, x = "y", [true] = "yes", [1.5] = "half", ["1"] = "text", inner = {} }';
      const references: [string, (lua: any) => any][] = [
        ['a handle', (lua) => { lua.execute_script(`t = ${FIELDS}`); return lua.get_global_ref('t'); }],
        ['a metatabled table', (lua) =>
          lua.execute_script(`t = setmetatable(${FIELDS}, { __index = { more = 1 } }); return t`)],
      ];

      it.each(references)('create_table copies the contents of %s', (_name, make_reference) => {
        const lua = make();
        const copy = lua.create_table(make_reference(lua));
        lua.set_global('copy', copy);
        expect(lua.execute_script(`
          local count = 0
          for key, value in pairs(t) do count = count + 1; assert(rawequal(copy[key], value)) end
          for _ in pairs(copy) do count = count - 1 end
          return count, #copy, copy ~= t, getmetatable(copy) == nil, copy.more == nil
        `)).toEqual([0, 2, true, true, true]);
        copy.set('x', 'changed');
        expect(lua.execute_script('return t.x')).toBe('y');
      });

      it.each(references)('register_module takes the table of %s as the module', (_name, make_reference) => {
        const lua = make();
        const reference = make_reference(lua);
        lua.register_module('m', reference);
        expect(lua.execute_script('return require("m") == t, require("m").x')).toEqual([true, 'y']);
        lua.release(reference);
        lua.execute_script('t.later = 1');
        expect(lua.execute_script('return require("m").later')).toBe(1);
      });

      it.each([
        ['create_table', (lua: any, value: any) => lua.create_table(value)],
        ['register_module', (lua: any, value: any) => lua.register_module('m', value)],
        ['set_metatable, of a global', (lua: any, value: any) => lua.set_metatable('target', value)],
        ['set_metatable, of a handle', (lua: any, value: any) => lua.set_metatable(lua.get_global_ref('target'), value)],
      ])('%s refuses a handle that has no contents to give', (_name, take) => {
        const [lua, other] = [make(), make()];
        lua.execute_script('target = setmetatable({}, { __index = { kept = true } })');
        const released = lua.create_table({ a: 1 });
        released.release();
        expect(() => take(lua, released)).toThrow('table handle has been released');
        expect(() => take(lua, other.create_table({ a: 1 }))).toThrow('table handle belongs to a different Lua context');
        expect(() => take(lua, other.create_coroutine('return function() end')))
          .toThrow('coroutine belongs to a different Lua context');
        expect(() => take(lua, lua.execute_script('return io.stdout'))).toThrow('a Lua userdata is not a table');
        expect(lua.execute_script('return package.loaded.m == nil, target.kept')).toEqual([true, true]);
      });

      describe('set_metatable takes the table itself as the metatable', () => {
        const targets: [string, (lua: any) => any][] = [
          ['a global', () => 'target'],
          ['a handle', (lua) => lua.get_global_ref('target')],
          ['a metatabled table', (lua) => lua.execute_script('return setmetatable(target, {})')],
        ];
        const metatables: [string, (lua: any) => any][] = [
          ['a handle', (lua) => lua.get_global_ref('mt')],
          ['a metatabled table', (lua) => lua.execute_script('return setmetatable(mt, {})')],
        ];
        const cases = targets.flatMap(([to, target]) =>
          metatables.map(([from, metatable]) => [to, from, target, metatable] as const));

        it.each(cases)('of %s, given %s', (_to, _from, target, metatable) => {
          const lua = make();
          lua.execute_script(`
            target = {}
            mt = { __index = function(_, key) return '<' .. tostring(key) .. '>' end, __len = function() return 7 end }`);
          const reference = metatable(lua);
          lua.set_metatable(target(lua), reference);
          expect(lua.execute_script('return getmetatable(target) == mt, target.a, #target')).toEqual([true, '<a>', 7]);
          // The same table: it outlives the handle, and a later change shows.
          lua.release(reference);
          lua.execute_script('mt.__index = { a = 1 }; collectgarbage()');
          expect(lua.execute_script('return target.a, target.b == nil')).toEqual([1, true]);
        });

        it('two tables share one with callbacks from JavaScript', () => {
          const lua = make();
          const metatable = lua.create_table({ __index: (_t: any, key: string) => `<${key}>`, __gc: () => {} });
          const [first, second] = [lua.create_table(), lua.create_table()];
          lua.set_metatable(first, metatable);
          lua.set_metatable(second, metatable);
          expect([first.get('a'), second.get('b')]).toEqual(['<a>', '<b>']);
          metatable.set('__index', () => 'changed');
          expect([first.get('a'), second.get('b')]).toEqual(['changed', 'changed']);
        });

        it('a table can be its own', () => {
          const lua = make();
          const own = lua.create_table({ __call: () => 'called' });
          lua.set_metatable(own, own);
          lua.set_global('own', own);
          expect(lua.execute_script('return own(), getmetatable(own) == own')).toEqual(['called', true]);
        });

        it('runs its finalizer', () => {
          const lua = make();
          lua.execute_script('ran = 0; target = {}; mt = { __gc = function() ran = ran + 1 end }');
          lua.set_metatable('target', lua.get_global_ref('mt'));
          lua.execute_script('target = nil; collectgarbage(); collectgarbage()');
          expect(lua.get_global('ran')).toBe(1);
        });

        it('names a global that is no table', () => {
          const lua = make();
          lua.execute_script('n = 5');
          expect(() => lua.set_metatable('n', lua.create_table())).toThrow("Global 'n' is not a table");
          expect(() => lua.set_metatable('none', lua.create_table())).toThrow("Global 'none' does not exist");
        });
      });

      it('and an object the context has as userdata still gives its own properties', () => {
        const lua = make();
        const object = { a: 1 };
        lua.set_userdata('u', object, { readable: true });
        expect(lua.create_table(object).get('a')).toBe(1);
        lua.register_module('m', object);
        expect(lua.execute_script('return require("m").a')).toBe(1);
      });

      it('a finalizer that adds to the table does not disturb the copy', () => {
        const lua = make();
        lua.execute_script(`
          t = {}
          for i = 1, 400 do t['k' .. i] = i end
          local function litter()
            setmetatable({}, { __gc = function() t[#t + 1] = true; litter() end })
          end
          collectgarbage('generational')
          for _ = 1, 20 do litter() end
        `);
        const handle = lua.get_global_ref('t');
        for (let i = 0; i < 200; i++) {
          lua.set_global('copy', lua.create_table(handle));
          expect(lua.execute_script('for i = 1, 400 do if copy["k" .. i] ~= i then return i end end return 0')).toBe(0);
        }
      });
    });

    describe('a handle is refused where a definition is wanted', () => {
      const define = (part: string) => (lua: any, value: any) =>
        lua.register_class('K', { construct: () => ({}), [part]: value });
      const doors: [string, string, (lua: any, value: any) => void][] = [
        ...['methods', 'metamethods', 'properties', 'statics'].map((part): [string, string, (lua: any, value: any) => void] =>
          [`register_class ${part}`, `register_class(): '${part}'`, define(part)]),
        ['one property of register_class', "register_class(): property 'hp'",
          (lua, value) => define('properties')(lua, { hp: value })],
        ['set_userdata methods', "set_userdata(): 'methods'",
          (lua, value) => lua.set_userdata('K', {}, { methods: value })],
      ];
      const handles: [string, (lua: any) => any][] = [
        ['a table handle', (lua) => lua.create_table({ f: () => 1 })],
        ['a table handle', (lua) => lua.create_environment()],
        ['a table handle', (lua) => { const handle = lua.create_table(); handle.release(); return handle; }],
        ['a table handle', () => make().create_table()],
        ['a coroutine', (lua) => lua.create_coroutine('return function() end')],
        ['a Lua userdata', (lua) => lua.execute_script('return io.stdout')],
      ];

      it.each(doors)('%s', (_name, option, take) => {
        const lua = make();
        for (const [kind, make_handle] of handles) {
          const value = make_handle(lua);
          const error = thrownBy(() => take(lua, value));
          expect(error).toBeInstanceOf(TypeError);
          expect(error.message).toBe(`${option} must be a JavaScript object, not ${kind}`);
        }
        // Nothing of the refused ones is left, and the name is free.
        expect(lua.execute_script('return K == nil')).toBe(true);
        lua.register_class('K', { construct: () => ({}), statics: { VERSION: 1 } });
        expect(lua.execute_script('return K.VERSION')).toBe(1);
      });

      it('without reading the table', () => {
        const lua = make();
        let reads = 0;
        const handle = lua.create_table();
        lua.set_metatable(handle, { __index: () => { reads++; return null; } });
        for (const [, , take] of doors) expect(() => take(lua, handle)).toThrow('not a table handle');
        expect(reads).toBe(0);
      });

      it('and the Proxy of a metatabled table is not one', () => {
        const lua = make();
        const parts = lua.execute_script('return setmetatable({ five = function() return 5 end }, {})');
        lua.register_class('K', { construct: () => ({}), methods: parts, statics: parts });
        lua.set_userdata('u', {}, { methods: parts });
        expect(lua.execute_script('return K.five(), K.new():five(), u:five()')).toEqual([5, 5, 5]);
      });
    });

    it.each([
      [true, 'true'], [false, 'false'], [1, '1'], [1.5, '1.5'], [-0.25, '-0.25'], [1e300, '1e+300'],
      [9007199254740993n, '9007199254740993'], ['name', 'name'],
    ])('get_ref names the key it was given: %s', (key, text) => {
      const lua = make();
      expect(() => lua.create_table().get_ref(key)).toThrow(`field '${text}' is not a table (got nil)`);
      const holding = lua.create_table();
      holding.set(key, 'v');
      expect(() => holding.get_ref(key)).toThrow(`field '${text}' is not a table (got string)`);
    });
  });

  describe('December 2026 audit, third pass', () => {
    const make = (callbacks: any = {}, options: any = {}): any =>
      new lua_native.init(callbacks, { ...ALL_LIBS, ...options });
    const rejection = async (run: Promise<unknown>): Promise<any> => {
      try { await run; } catch (error) { return error; }
      throw new Error('did not reject');
    };

    describe('an async door rejects with the very error that was thrown', () => {
      it("a throwing 'chunkName' getter of execute_async", async () => {
        const mine = new TypeError('from the getter');
        const options = { get chunkName(): string { throw mine; } };
        expect(await rejection(make().execute_async('return 1', options))).toBe(mine);
      });

      it.each(['missing', 'missing.deeper'])("call_async('%s') through a throwing _G", async (name) => {
        const mine = new TypeError('from __index');
        const lua = make({ look: () => { throw mine; } });
        lua.execute_script('setmetatable(_G, { __index = function(_, key) return look(key) end })');
        expect(await rejection(lua.call_async(name))).toBe(mine);
        // The context is not left running.
        lua.execute_script('setmetatable(_G, nil)');
        expect(await lua.execute_async('return 5')).toBe(5);
      });

      it.each([
        ['an Error', new RangeError('no then'), 'no then'],
        ['a string', 'just text', 'just text'],
        ['a number', 7, '7'],
      ])("a 'then' that throws %s", async (_name, thrown, text) => {
        const promise = Promise.resolve(1);
        Object.defineProperty(promise, 'then', { value: () => { throw thrown; } });
        const lua = make({ wait: () => promise });
        const error = await rejection(lua.execute_async('return wait()'));
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toContain('failed to attach to the awaited Promise: ');
        expect(error.message).toContain(text);
        expect(await lua.execute_async('return 5')).toBe(5);
      });
    });

    describe('load_bytecode', () => {
      it.each([
        ['an options object', { chunkName: '@x.lua' }], ['a number', 5], ['a boolean', true], ['a function', () => 'x'],
      ])('refuses %s for a chunk name, as the other doors do', (_name, chunk_name) => {
        const lua = make();
        const code = lua.compile('return 1');
        expect(() => lua.load_bytecode(code, chunk_name)).toThrow(TypeError);
        expect(() => lua.load_bytecode(code, chunk_name)).toThrow('load_bytecode() chunkName must be a string');
      });

      it('takes no name, and undefined and null for none', () => {
        const lua = make();
        const code = lua.compile('return 1');
        expect([lua.load_bytecode(code), lua.load_bytecode(code, undefined), lua.load_bytecode(code, null)])
          .toEqual([1, 1, 1]);
      });

      it('says that a detached buffer is one', () => {
        const lua = make();
        const bytes = new Uint8Array(lua.compile('return 1'));
        structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
        expect(() => lua.load_bytecode(bytes)).toThrow('cannot read binary data from a detached ArrayBuffer');
        expect(() => lua.load_bytecode(new Uint8Array(0))).toThrow('Bytecode cannot be empty');
      });
    });

    it("an empty view is not asked for its 'buffer' property", () => {
      const lua = make();
      let reads = 0;
      const view = new Uint8Array(0);
      Object.defineProperty(view, 'buffer', { get() { reads++; throw new Error('mine'); } });
      lua.set_global('v', view);
      expect([lua.get_global('v'), reads]).toEqual(['', 0]);
    });

    // The core's own pointer was once kept where a script could reach it.
    it.each(['nil', '1', 'io.stdout', '{}'])('nothing in the registry is the runtime: %s', (value) => {
      const lua = make({ f: () => 1 });
      lua.set_userdata('u', { a: 1 }, { readable: true });
      expect(lua.execute_script(`
        local registry = debug.getregistry()
        registry._lua_core_runtime = ${value}
        for key, held in pairs(registry) do
          if type(key) == 'string' and type(held) == 'userdata' and io.type(held) == nil then
            error('a pointer under ' .. key)
          end
        end
        return f() + u.a`)).toBe(2);
    });

    describe('a nil inside an array ends the sequence there', () => {
      // `#t` may answer any border, so what is checked is that two doors agree.
      it('the same way whichever door the array came through', () => {
        const lua = make({ give: (n: number, hole: number) => holed(n, hole) });
        const holed = (n: number, hole: number) => Array.from({ length: n }, (_, i) => (i === hole ? null : i));
        for (let n = 2; n < 40; n++) {
          for (let hole = 0; hole < n; hole++) {
            const array = holed(n, hole);
            lua.set_global('t', array);
            lua.set_global('nested', { array });
            const lengths = lua.execute_script(`return #t, #nested.array, #give(${n}, ${hole})`);
            const made = lua.create_table(array).length();
            expect(lengths, `${n} elements, null at ${hole}`).toEqual([made, made, made]);
          }
        }
      });
    });

    describe('io.read under a read handler', () => {
      it.each([
        ['nil', 'string expected, got nil'], ['{}', 'string expected, got table'], ['true', 'string expected, got boolean'],
      ])('refuses the format %s, as without one', (format, reason) => {
        const lua = make();
        const formats: unknown[] = [];
        lua.set_read_handler((asked: unknown) => { formats.push(asked); return 'text'; });
        expect(() => lua.execute_script(`return io.read(${format})`)).toThrow(`bad argument #1 to 'read' (${reason})`);
        expect(() => lua.execute_script(`return io.read('l', ${format})`)).toThrow(`bad argument #2 to 'read' (${reason})`);
        expect(formats).toEqual([]);  // nothing was read for a call that is refused
        expect(lua.execute_script("return io.read(3, '*l', 'a')")).toEqual(['text', 'text', 'text']);
        expect(formats).toEqual([3, 'l', 'a']);
      });
    });

    describe('maxInstructions stops the same script every time, whatever ran before it', () => {
      const chunk = (turns: number) => `for i = 1, ${turns} do end`;
      const ran = ({ error }: { error?: string }) => { if (error !== undefined) throw new Error(error); };
      const doors: [string, (lua: LuaContext, script: string) => unknown][] = [
        ['execute_script', (lua, script) => lua.execute_script(script)],
        ['execute_script_async', (lua, script) => lua.execute_script_async(script)],
        ['execute_async', (lua, script) => lua.execute_async(script)],
        ['load_bytecode', (lua, script) => lua.load_bytecode(lua.compile(script))],
        ['a Lua function', (lua, script) => lua.execute_script<LuaFunction>(`return function() ${script} end`)()],
        ['call_async', (lua, script) => { lua.execute_script(`function f() ${script} end`); return lua.call_async('f'); }],
        ['resume', (lua, script) => ran(lua.resume(lua.create_coroutine(`return function() ${script} end`)))],
        ['resume_async', async (lua, script) => ran(await lua.resume_async(lua.create_coroutine(`return function() ${script} end`)))],
      ];
      it.each(doors)('%s', async (_, run) => {
        // One in three of the runs over a limit of 1000 was stopped, and none over a limit of 10.
        for (const [maxInstructions, turns, stopped] of [[10, 20, true], [1000, 600, false], [1000, 1400, true], [5000, 3500, false], [5000, 5200, true]] as const) {
          const lua = make({}, { maxInstructions });
          const outcomes = new Set<unknown>();
          for (let i = 0; i < 12; ++i) {
            outcomes.add(await (async () => run(lua, chunk(turns)))().then(() => false, (error: Error) => /instruction limit exceeded/.test(error.message) || error));
          }
          expect([maxInstructions, turns, ...outcomes]).toEqual([maxInstructions, turns, stopped]);
        }
      });

      it('and a counting hook goes on from one run to the next', () => {
        const lua = make({}, { maxInstructions: 100_000 });
        let events = 0;
        lua.set_hook(() => { ++events; }, { count: 100 });
        for (let i = 0; i < 100; ++i) lua.execute_script('return 1');  // three or so instructions each
        expect(events).toBeGreaterThan(0);
      });
    });

    describe('an object that a callback throws, or rejects with, arrives as that object', () => {
      const failing = (key: string) => Object.defineProperty({ x: 1 }, key, { get() { throw new Error(`no ${key}`); } });
      const thrown: [string, (lua: LuaContext) => object][] = [
        ['a table handle', (lua) => lua.execute_script<object>('return setmetatable({ x = 1 }, {})')],
        // node-addon-api asks a thrown object for a key of its own, and this one has every key.
        ['a handle that answers for any key', (lua) => lua.execute_script<object>("return setmetatable({}, { __index = function(_, k) return k .. '!' end })")],
        ['a handle whose __index raises', (lua) => lua.execute_script<object>("return setmetatable({}, { __index = function() error('no') end })")],
        ['an object whose message cannot be read', () => failing('message')],
        ['an object whose name cannot be read', () => failing('name')],
        ['an object whose stack cannot be read', () => failing('stack')],
        ['a Proxy that has every key', () => new Proxy({}, { has: () => true, get: (_, key) => (key === 'then' ? undefined : `${String(key)}!`) })],
      ];
      const thrownBy = (run: () => unknown): unknown => { try { run(); } catch (e) { return e; } return undefined; };
      it.each(thrown)('%s', async (_, make_value) => {
        let value: object;
        const lua = make({ thrower: () => { throw value; }, rejecter: () => Promise.reject(value) });
        value = make_value(lua);
        const same = (caught: unknown) => { expect(Object.is(caught, value)).toBe(true); };
        same(thrownBy(() => lua.execute_script('thrower()')));
        same(thrownBy(() => lua.execute_script('local ok, e = pcall(thrower); error(e)')));
        same(lua.pcall(lua.execute_script<LuaFunction>('return thrower')).error);
        // The context is busy by then, and a handle's properties cannot be read.
        same(await lua.execute_async('thrower()').then(() => undefined, (e: unknown) => e));
        same(await lua.call_async('thrower').then(() => undefined, (e: unknown) => e));
        same(await lua.execute_async('rejecter()').then(() => undefined, (e: unknown) => e));
        lua.register_class('K', { construct: () => { throw value; } });
        same(thrownBy(() => lua.execute_script('K.new()')));
      });
    });

    // Told by its prototype on the WASM target, where the exact question is slow.
    it('an object is converted by what it is, whatever its prototype', () => {
      const lua = make();
      const as = (value: object, prototype: object | null) => Object.setPrototypeOf(value, prototype);
      const kinds: [unknown, unknown][] = [
        [{}, []],  // an empty table is an empty list
        [{ a: 1 }, { a: 1 }],
        [as({ a: 1 }, null), { a: 1 }],
        [as({ a: 1 }, { b: 2 }), { a: 1, b: 2 }],
        [as(new Date(5), Object.prototype), 5],
        [as(new Date(5), null), 5],
        [as(new Uint8Array([65, 66]), Object.prototype), 'AB'],
        [as(new Uint8Array([65, 66]).buffer, Object.prototype), 'AB'],
        [as([1, 2], Object.prototype), [1, 2]],
      ];
      for (const [value, expected] of kinds) {
        lua.set_global('v', value);
        expect(lua.get_global('v')).toEqual(expected);
      }
    });

    it('a userdata is told from a library\'s, and each kind from the others', () => {
      const objects = { opaque: { a: 1 }, proxied: { a: 2 } };
      const lua = make({ same: (value: unknown, name: 'opaque' | 'proxied') => value === objects[name] });
      lua.set_userdata('opaque', objects.opaque);
      lua.set_userdata('proxied', objects.proxied, { readable: true });
      lua.register_class('K', { construct: () => ({ a: 3 }), readable: true });
      // A metatable on the library's metatable is a script's to add, and is not asked.
      lua.execute_script(`
        setmetatable(debug.getmetatable(io.stdout), { __index = function() error('asked') end })
        k = K.new()`);
      expect(lua.execute_script("return same(opaque, 'opaque'), same(proxied, 'proxied')")).toEqual([true, true]);
      expect(lua.execute_script('return pcall(function() return opaque.a end)')[0]).toBe(false);
      expect(lua.execute_script('return proxied.a, k.a')).toEqual([2, 3]);
      expect(lua.get_global('k')).toEqual({ a: 3 });
      lua.set_global('out', lua.execute_script('return io.stdout'));
      expect(lua.execute_script('return out == io.stdout, io.type(out)')).toEqual([true, 'file']);
    });
  });

  // A conversion recurses once per level of nesting. Natively that is C++ recursion,
  // which the engine does not see until it next has something to do itself: with the
  // stack nearly spent, a deep value went on past the engine's limit, and a garbage
  // collection there ended the process ("Check failed: IsOnCentralStack"). In a child
  // process for that reason.
  describe('a nested value converted with the JavaScript stack nearly spent', () => {
    const NEST = "local v = { leaf = 1 } for i = 1, 90 do v = { a = v, name = 'n' .. i, id = i } end";
    const DOORS: [string, string, string][] = [
      ['an object, into Lua', '{}', `
        let v = { leaf: 1 };
        for (let i = 0; i < 90; i++) v = { a: v, name: 'n' + i, id: i };
        door = () => lua.set_global('x', v);`],
      ['an array, into Lua', '{}', `
        let v = [1];
        for (let i = 0; i < 90; i++) v = [v, i, 'n' + i];
        door = () => lua.set_global('x', v);`],
      ['what a host function returns', '{}', `
        let v = { leaf: 1 };
        for (let i = 0; i < 90; i++) v = { a: v, name: 'n' + i, id: i };
        lua.set_global('give', () => v);
        door = lua.execute_script('return function() local x = give() return 1 end');`],
      ['a table, out of Lua', '{}', `
        lua.execute_script(${JSON.stringify(`${NEST} g = v`)});
        door = () => lua.get_global('g');`],
      ['a table, out of Lua as a Map', "{ tableAs: 'map' }", `
        lua.execute_script(${JSON.stringify(`${NEST} g = v`)});
        door = () => lua.get_global('g');`],
      ['an argument of a host function', '{}', `
        lua.set_global('take', () => 1);
        door = lua.execute_script(${JSON.stringify(`${NEST} return function() take(v) return 1 end`)});`],
    ];
    // WASM promises less: the context may have ended, if every later call says so
    // (docs/WASM.md, "A margin is not a proof").
    it.each(DOORS)('%s: refused, and the process and the context go on', (_name, options, setup) => {
      const target = JSON.stringify(new URL('../../tools/target.mjs', import.meta.url).href);
      const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', `
        const { default: m } = await import(${target});
        const lua = new m.init({}, { libraries: 'all', ...${options} });
        let door;
        ${setup}
        door();
        const thrown = [];
        let frames = 0;
        // Unwinding from an overflow, the door is tried at every sixteenth frame, often
        // enough for a collection to fall inside it. The handler does next to nothing:
        // the less room it needs, the nearer the edge it can report from.
        const dive = () => {
          try { dive(); } catch (overflow) {
            frames += 1;
            if (frames % 16 === 0 && frames <= 1600) {
              for (let i = 0; i < 5; i++) {
                try { door(); } catch (e) { thrown.push(e); }
              }
            }
            throw overflow;
          }
        };
        try { dive(); } catch { /* the overflow it began with */ }
        const ended = (e) => ${observed !== 'native'} && /this Lua context can no longer be used/.test(e.message);
        const other = thrown.filter((e) => !/stack overflow|Maximum call stack/.test(e.message) && !ended(e));
        let after;
        try { door(); after = lua.execute_script('return 6 * 7'); } catch (e) { after = ended(e) ? 42 : e.message; }
        console.log(JSON.stringify([thrown.length > 0, other.slice(0, 3).map((e) => e.message), after]));`],
        { env: childEnv(), encoding: 'utf8', timeout: 60_000 });
      expect([status, stdout.trim()], stderr.slice(0, 300)).toEqual([0, '[true,[],42]']);
    }, 60_000);

    it('a value of the same depth converts where there is room', () => {
      const lua = new lua_native.init({}, ALL_LIBS);
      let v: any = { leaf: 1 };
      for (let i = 0; i < 90; i++) v = { a: v };
      lua.set_global('x', v);
      expect(lua.get_global('x')).toEqual(v);
    });
  });
});
