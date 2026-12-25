#pragma once

#include <napi.h>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <variant>

#include "core/lua-runtime.h"

class LuaContext;

// Brackets one off-thread run. Main-thread registry unrefs (GC finalizers) are
// deferred for its duration so they cannot mutate the registry concurrently
// with the worker's Lua (H9c), and the teardown is RAII so that even if the run
// throws — an unexpected C++ exception LuaAsyncWorker::Run catches —
// async_mode_ is cleared and the deferral queue drained. Otherwise the context
// would be left permanently degraded (H1).
class WorkerRunScope {
public:
  explicit WorkerRunScope(lua_core::LuaRuntime* runtime) : runtime_(runtime) {
    runtime_->BeginWorkerUnrefDeferral();
    runtime_->SetAsyncMode(true);
  }
  ~WorkerRunScope() {
    runtime_->SetAsyncMode(false);
    runtime_->EndWorkerUnrefDeferral();
  }
  WorkerRunScope(const WorkerRunScope&) = delete;
  WorkerRunScope& operator=(const WorkerRunScope&) = delete;

private:
  lua_core::LuaRuntime* runtime_;
};

// One run of execute_script_async / execute_file_async, on a thread of its own.
//
// This was a Napi::AsyncWorker, which puts the run on libuv's thread pool, and
// Node waits for that pool twice: it joins the threads before the process ends,
// and it waits for the work before a Worker's environment does. A script that
// did not return therefore held up process.exit(), the end of a process an
// uncaught error was meant to stop, and worker.terminate() — for good, and
// cancel() is no way out, since a run without a limit has no hook to see it.
// The addon's own threads (WorkerThreads, in the .cpp) are waited for by nobody.
//
// What that costs is that a run can outlast its environment, so everything here
// belongs to one side or the other. The JS thread owns `self_`, `context_`,
// `context_ref_`, `deferred_` and `done_`; the run's thread owns `runtime_` and
// `result_` from Queue() until it sets `finished_`. When the environment ends
// first, Abandon() takes the JS thread's half away and the rest stays with the
// thread, which frees it if the script ever returns.
class LuaAsyncWorker : public std::enable_shared_from_this<LuaAsyncWorker> {
public:
  virtual ~LuaAsyncWorker() = default;
  LuaAsyncWorker(const LuaAsyncWorker&) = delete;
  LuaAsyncWorker& operator=(const LuaAsyncWorker&) = delete;
  LuaAsyncWorker(LuaAsyncWorker&&) = delete;
  LuaAsyncWorker& operator=(LuaAsyncWorker&&) = delete;

  // JS thread. Hands the run to a thread. A run that cannot be started (the
  // system has no thread to give) ends in OnError, like one that failed.
  void Queue();

  // The run's thread. False if the environment ended before the script did,
  // in which case Abandon() has already given this thread's place away.
  bool Run();

protected:
  LuaAsyncWorker(std::shared_ptr<lua_core::LuaRuntime> runtime, LuaContext* context,
                 Napi::ObjectReference context_ref, const Napi::Promise::Deferred& deferred)
    : runtime_(std::move(runtime)),
      context_(context),
      // Persistent ref to the wrapping JS object keeps the LuaContext (an
      // ObjectWrap) alive until the run has been answered, so OnOK/OnError can
      // safely use context_ even if JS drops its last reference meanwhile.
      context_ref_(std::move(context_ref)),
      deferred_(deferred) {}

  [[nodiscard]] Napi::Env Env() const { return deferred_.Env(); }

  virtual void Execute() = 0;                        // the run's thread
  virtual void OnOK() = 0;                           // JS thread
  virtual void OnError(const Napi::Error& error) = 0;  // JS thread

  // runtime_ is declared first so that it goes last: result_ can hold the only
  // other references into its state.
  // NOLINTBEGIN(cppcoreguidelines-non-private-member-variables-in-classes)
  // The two runs below differ in Execute() alone; these are what they share.
  std::shared_ptr<lua_core::LuaRuntime> runtime_;
  LuaContext* context_;
  Napi::ObjectReference context_ref_;
  Napi::Promise::Deferred deferred_;
  lua_core::ScriptResult result_;
  // NOLINTEND(cppcoreguidelines-non-private-member-variables-in-classes)

private:
  static void OnDone(Napi::Env env, Napi::Function callback, std::nullptr_t* context,
                     LuaAsyncWorker* worker);
  using Done = Napi::TypedThreadSafeFunction<std::nullptr_t, LuaAsyncWorker, OnDone>;

  // The env cleanup hook: the environment is ending with this run unanswered.
  static void OnEnvEnding(void* worker);
  void Abandon();
  void Finish(Napi::Env env);
  // JS thread, and only once the run's thread is done with the state.
  void ReleaseState();

  Done done_;
  // Set while the run is outstanding. The thread-safe function and the cleanup
  // hook both hold a bare pointer, and this is what keeps it good.
  std::shared_ptr<LuaAsyncWorker> self_;
  std::string error_;

  std::mutex mutex_;  // guards the two below, and done_ against Abandon()
  bool finished_ = false;
  bool abandoned_ = false;
};

class LuaScriptAsyncWorker final : public LuaAsyncWorker {
public:
  LuaScriptAsyncWorker(
    std::shared_ptr<lua_core::LuaRuntime> runtime,
    std::string script,
    LuaContext* context,
    Napi::ObjectReference context_ref,
    const Napi::Promise::Deferred &deferred,
    // Copied across the thread boundary with the source, for the same reason
    // the source is: the worker thread must not touch a JS string.
    std::string chunk_name = "")
    : LuaAsyncWorker(std::move(runtime), context, std::move(context_ref), deferred),
      script_(std::move(script)),
      chunk_name_(std::move(chunk_name)) {}

protected:

  void Execute() override {
    const WorkerRunScope run(runtime_.get());
    result_ = runtime_->ExecuteScript(script_, chunk_name_);
  }

  void OnOK() override;
  void OnError(const Napi::Error& error) override;

private:
  std::string script_;
  std::string chunk_name_;
};

class LuaFileAsyncWorker final : public LuaAsyncWorker {
public:
  LuaFileAsyncWorker(
    std::shared_ptr<lua_core::LuaRuntime> runtime,
    std::string filepath,
    LuaContext* context,
    Napi::ObjectReference context_ref,
    const Napi::Promise::Deferred &deferred)
    : LuaAsyncWorker(std::move(runtime), context, std::move(context_ref), deferred),
      filepath_(std::move(filepath)) {}

protected:

  void Execute() override {
    const WorkerRunScope run(runtime_.get());
    result_ = runtime_->ExecuteFile(filepath_);
  }

  void OnOK() override;
  void OnError(const Napi::Error& error) override;

private:
  std::string filepath_;
};
