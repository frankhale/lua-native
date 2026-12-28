#include "lua-async-worker.h"
#include "lua-native.h"

#include <algorithm>
#include <array>
#include <condition_variable>
#include <cstdlib>
#include <deque>
#include <stdexcept>

#include <uv.h>

#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#include <pthread.h>
#endif

namespace {

// A Worker's exit unloads an addon that only it had loaded, and these threads
// are executing its code. Take a reference that is never given back.
void KeepAddonLoaded() {
#ifdef _WIN32
  HMODULE module = nullptr;
  (void)GetModuleHandleExW(
    GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
    reinterpret_cast<LPCWSTR>(&KeepAddonLoaded), &module);
#else
  Dl_info info{};
  if (dladdr(reinterpret_cast<const void*>(&KeepAddonLoaded), &info) != 0 &&
      info.dli_fname != nullptr) {
    (void)dlopen(info.dli_fname, RTLD_NOW | RTLD_NOLOAD);
  }
#endif
}

// How many runs may go at once: what libuv's pool allowed when the runs were on
// it, read from the same variable and to the same bounds.
size_t ThreadLimit() {
  constexpr size_t kDefault = 4;
  constexpr long kMax = 1024;
  std::array<char, 32> text{};
  size_t size = text.size();
  if (uv_os_getenv("UV_THREADPOOL_SIZE", text.data(), &size) != 0) return kDefault;
  return static_cast<size_t>(std::clamp(std::strtol(text.data(), nullptr, 10), 1L, kMax));
}

// The threads the runs are on. They are detached and the object is never
// destroyed, so a process that ends simply ends, whatever they are doing.
class WorkerThreads {
public:
  static WorkerThreads& Shared() {
    static auto* const threads = new WorkerThreads();
    return *threads;
  }

  // Throws std::runtime_error if there is no thread for the run and none can
  // be made.
  void Submit(std::shared_ptr<LuaAsyncWorker> run) {
    const std::scoped_lock lock(mutex_);
    queue_.push_back(std::move(run));
    if (!EnsureThread()) {
      queue_.pop_back();
      throw std::runtime_error("no thread could be started for the script");
    }
    ready_.notify_one();
  }

  // Takes back a run no thread has picked up yet. False if one has.
  bool Withdraw(const LuaAsyncWorker* run) {
    const std::scoped_lock lock(mutex_);
    const auto it = std::find_if(queue_.begin(), queue_.end(),
                                 [run](const auto& queued) { return queued.get() == run; });
    if (it == queue_.end()) return false;
    queue_.erase(it);
    return true;
  }

  // A thread is running a script nobody is waiting for, which may never return.
  // It no longer counts, or `limit_` of them would leave no thread for anyone.
  void WriteOffThread() {
    const std::scoped_lock lock(mutex_);
    --threads_;
    (void)EnsureThread();
  }

private:
  WorkerThreads() : limit_(ThreadLimit()) { KeepAddonLoaded(); }

  // With mutex_ held: starts a thread if the queue needs one and the limit
  // allows it. False only if that leaves nothing to serve the queue.
  bool EnsureThread() {
    if (queue_.size() <= idle_ || threads_ >= limit_) return true;
    // libuv's own size for its pool's threads. The platform's default for a
    // second thread is 512 KB on macOS, which nested Lua calls can use up.
    uv_thread_options_t options{};
    options.flags = UV_THREAD_HAS_STACK_SIZE;
    options.stack_size = size_t{8} << 20;
    uv_thread_t thread{};
    const int status = uv_thread_create_ex(
      &thread, &options, [](void* self) { static_cast<WorkerThreads*>(self)->Serve(); }, this);
    if (status != 0) return threads_ > 0;
    // uv_thread_detach, which the older Node versions do not have.
#ifdef _WIN32
    (void)CloseHandle(thread);
#else
    (void)pthread_detach(thread);
#endif
    ++threads_;
    return true;
  }

  void Serve() {
    std::unique_lock lock(mutex_);
    for (;;) {
      ++idle_;
      ready_.wait(lock, [this] { return !queue_.empty(); });
      --idle_;
      auto run = std::move(queue_.front());
      queue_.pop_front();
      lock.unlock();
      const bool still_counted = run->Run();
      run.reset();
      if (!still_counted) return;  // see WriteOffThread
      lock.lock();
    }
  }

  std::mutex mutex_;
  std::condition_variable ready_;
  std::deque<std::shared_ptr<LuaAsyncWorker>> queue_;
  size_t threads_ = 0;
  size_t idle_ = 0;
  const size_t limit_;
};

}  // namespace

void LuaAsyncWorker::Queue() {
  const Napi::Env env = Env();
  try {
    // It is this that keeps the event loop alive until the run is answered.
    done_ = Done::New(env, "lua-native", 0, 1);
    self_ = shared_from_this();
    // After the function above and so ahead of Node's own hook for it: these run
    // last in, first out.
    (void)napi_add_env_cleanup_hook(env, OnEnvEnding, this);
    WorkerThreads::Shared().Submit(self_);
  } catch (const std::exception& e) {
    if (self_) {
      (void)napi_remove_env_cleanup_hook(env, OnEnvEnding, this);
      (void)done_.Abort();
    }
    OnError(Napi::Error::New(env, e.what()));
    context_ref_.Reset();
    self_.reset();
  }
}

bool LuaAsyncWorker::Run() {
  try {
    Execute();
  } catch (const std::exception& e) {
    error_ = lua_core::FailureMessage(e);
  } catch (...) {
    error_ = "the script failed with an unknown exception";
  }

  const std::scoped_lock lock(mutex_);
  finished_ = true;
  if (abandoned_) return false;
  // Under the lock, because Abandon() ends done_ for good.
  (void)done_.NonBlockingCall(this);
  (void)done_.Release();
  return true;
}

void LuaAsyncWorker::OnDone(const Napi::Env env, Napi::Function /*callback*/,
                            std::nullptr_t* /*context*/, LuaAsyncWorker* worker) {
  // No env: Node is emptying the queue of a function whose environment has
  // ended, and Abandon() has been here first. `worker` may be gone.
  if (env == nullptr) return;
  worker->Finish(env);
}

void LuaAsyncWorker::Finish(const Napi::Env env) {
  (void)napi_remove_env_cleanup_hook(env, OnEnvEnding, this);
  const auto self = std::move(self_);
  // The run's thread can still hold a share of this object, so nothing with a
  // tie to the state or to JS may be left for its destructor, however this ends.
  struct Releaser {
    explicit Releaser(LuaAsyncWorker* worker) : worker(worker) {}
    ~Releaser() { worker->ReleaseState(); }
    Releaser(const Releaser&) = delete;
    Releaser& operator=(const Releaser&) = delete;
    LuaAsyncWorker* worker;
  };
  const Releaser releaser(this);
  if (error_.empty()) {
    OnOK();
  } else {
    OnError(Napi::Error::New(env, error_));
  }
}

void LuaAsyncWorker::ReleaseState() {
  context_ref_.Reset();
  result_ = {};
  runtime_.reset();
}

void LuaAsyncWorker::OnEnvEnding(void* worker) {
  static_cast<LuaAsyncWorker*>(worker)->Abandon();
}

void LuaAsyncWorker::Abandon() {
  const auto self = std::move(self_);
  const bool never_ran = WorkerThreads::Shared().Withdraw(this);
  bool still_running = false;
  {
    const std::scoped_lock lock(mutex_);
    still_running = !never_ran && !finished_;
    abandoned_ = true;
    if (!finished_) (void)done_.Abort();
    if (still_running) {
      // The thread has the state, for as long as the script takes: the context,
      // which is about to be destroyed, must not touch it. A script with a limit
      // sees the cancel and stops. One without runs on until the process ends.
      context_->SurrenderRuntime();
      runtime_->RequestCancel();
      context_ref_.Reset();
    }
  }
  if (still_running) {
    WorkerThreads::Shared().WriteOffThread();
  } else {
    ReleaseState();
  }
}
