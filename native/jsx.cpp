// V8 embedding for opencvx. A small C ABI driven by Blood with a step protocol:
//
//   jsx_begin(h, init)          fresh context, runs the runtime prelude, hands it `init`. Runs with a name may share one
//   jsx_pump(h)                 runs JS on what has arrived, until it posts messages or has nothing to do
//   jsx_event(h, kind, id, ..)  answers posted messages
//
// JS never calls into Blood. It posts a message, and Blood sends the reply, so database logic,
// transactions and policy all stay on the Blood side of the line.
//
// No call waits. Fetches and timers live on one event thread for the whole process. When
// something arrives for a run, its tag appears in jsx_ready, and jsx_ready_fd becomes readable. A run
// that waits costs its isolate and nothing else.
#include <arpa/inet.h>
#include <curl/curl.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <iconv.h>
#include <libplatform/libplatform.h>
#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/ec.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/kdf.h>
#include <openssl/param_build.h>
#include <openssl/rand.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>
#include <pthread.h>
#include <sys/socket.h>
#include <unistd.h>
#include <v8.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <deque>
#include <list>
#include <cmath>
#include <limits>
#ifdef __APPLE__
#include <mach/mach.h>
#endif
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>
#ifdef __GLIBC__
#include <malloc.h>
#endif

using namespace v8;
using Clock = std::chrono::steady_clock;

namespace {

// The time a run sees, in milliseconds, or NaN for the real one. Set whenever a run enters V8.
thread_local double t_clock = std::numeric_limits<double>::quiet_NaN();
// Whether the run that is in V8 has looked at the time.
thread_local bool t_looked = false;

// The default platform with a clock that can stand still, for Date, Temporal and Intl alike.
struct Clocked : Platform {
  std::unique_ptr<Platform> p = platform::NewDefaultPlatform();
  PageAllocator* GetPageAllocator() override { return p->GetPageAllocator(); }
  ThreadIsolatedAllocator* GetThreadIsolatedAllocator() override { return p->GetThreadIsolatedAllocator(); }
  int NumberOfWorkerThreads() override { return p->NumberOfWorkerThreads(); }
  std::shared_ptr<TaskRunner> GetForegroundTaskRunner(Isolate* i, TaskPriority t) override { return p->GetForegroundTaskRunner(i, t); }
  double MonotonicallyIncreasingTime() override { return p->MonotonicallyIncreasingTime(); }
  double CurrentClockTimeMillis() override { t_looked = true; return std::isnan(t_clock) ? p->CurrentClockTimeMillis() : t_clock; }
  TracingController* GetTracingController() override { return p->GetTracingController(); }
  std::unique_ptr<JobHandle> CreateJobImpl(TaskPriority t, std::unique_ptr<JobTask> job, const SourceLocation& at) override { return p->CreateJob(t, std::move(job), at); }
  void PostTaskOnWorkerThreadImpl(TaskPriority t, std::unique_ptr<Task> task, const SourceLocation& at) override { p->PostTaskOnWorkerThread(t, std::move(task), at); }
  void PostDelayedTaskOnWorkerThreadImpl(TaskPriority t, std::unique_ptr<Task> task, double s, const SourceLocation& at) override {
    p->PostDelayedTaskOnWorkerThread(t, std::move(task), s, at);
  }
};
std::unique_ptr<Platform> g_platform;
std::once_flag g_once;
bool g_allow_private = false;

// ---- Bundles ---------------------------------------------------------------------------------
// A bundle is one immutable set of modules. The key names the deployment and the content, so no
// tenant can reach another's code, and every isolate shares the parsed form.

struct Token {
  uint32_t line, col, src, src_line, src_col;
};

struct SourceMap {
  std::vector<std::string> sources;
  std::vector<Token> tokens;
};

struct Module_ {
  std::string source;
  std::mutex mu;
  // The source as V8 wants it, for all isolates together: `source` itself if it is ASCII, or else one of these.
  enum class Text : uint8_t { kUnknown, kAscii, kLatin1, kWide } text = Text::kUnknown;
  std::string latin1;
  std::u16string wide;
  std::shared_ptr<std::vector<uint8_t>> cache;
  bool map_read = false;
  std::shared_ptr<SourceMap> map;
};

struct Bundle {
  std::unordered_map<std::string, std::shared_ptr<Module_>> modules;
  size_t bytes = 0;
  // When a run last asked for it.
  int64_t used = 0;
};

std::mutex g_bundles_mu;
std::unordered_map<std::string, std::shared_ptr<Bundle>> g_bundles;
std::list<std::string> g_bundle_lru;
size_t g_bundle_bytes = 0;
constexpr size_t kMaxBundles = 256;
constexpr size_t kMaxBundleBytes = 512u << 20;
constexpr int64_t kStale = 600'000'000'000;

// Blood cannot embed files, so the texts the binary carries live here.
constexpr char kPreludeText[] = {
#embed "../runtime/prelude.js"
};
constexpr char kTemporalText[] = {
#embed "../runtime/temporal.js"
    , '\n',
#embed "../runtime/temporal-words.js"
};
constexpr char kWrappersText[] = {
#embed "../runtime/wrappers.js"
};
constexpr char kSchemaText[] = {
#embed "../sql/schema.sql"
};
constexpr char kInstallText[] = {
#embed "../deploy/install.sh"
    , 0
};

// One of those texts that is JavaScript, with V8's code for it once it has run.
struct Program {
  std::string_view text;
  std::mutex mu;
  std::shared_ptr<std::vector<uint8_t>> cache;
};
Program g_prelude{{kPreludeText, sizeof kPreludeText}}, g_temporal{{kTemporalText, sizeof kTemporalText}};

// ---- Isolates --------------------------------------------------------------------------------

enum Status : int32_t {
  kIdle = 0,      // nothing pending here: only a reply from Blood can move the run
  kMessages = 1,  // jsx_out holds a JSON array of messages
  kTimeout = 2,   // CPU budget exceeded
  kOom = 3,       // heap or buffer limit
  kWaiting = 4,   // fetches or timers are still in flight
  kBroken = 5,    // the prelude itself threw; jsx_out holds the message
  kRefused = 6,   // the function did something that cannot be caught; jsx_out holds the message
};

// What `__opencvx.event` receives. The prelude knows the same numbers.
enum Kind : int32_t { kReply = 0, kTimer = 1, kHead = 2, kBody = 3, kEnd = 4, kFail = 5, kDrain = 6, kInput = 7, kInputEnd = 8, kGone = 9 };

struct Item {
  int32_t kind;
  int64_t id;
  std::string text;
  std::string bytes;
};

struct Inbox {
  std::mutex mu;
  std::deque<Item> items;
  uint64_t epoch = 0;
  uint64_t tag = 0;
};

struct Fetch;

// ArrayBuffers live outside V8's heap, so they need a limit of their own.
constexpr size_t kMaxBuffers = 64u << 20;
struct Runner;
struct Buffers : ArrayBuffer::Allocator {
  Runner* r;
  std::atomic<size_t> used{0};
  int failed = 0;
  explicit Buffers(Runner* r) : r(r) {}
  void* take(size_t n, bool zero);
  void* Allocate(size_t n) override { return take(n, true); }
  void* AllocateUninitialized(size_t n) override { return take(n, false); }
  void Free(void* p, size_t n) override {
    used -= n;
    free(p);
  }
};

struct Rejection {
  Global<Promise> promise;
  Global<Value> value;
};

// A context whose modules have run already, for apps that ask for it. The name says for what it is right.
struct Kept {
  std::string name;
  Global<Context> ctx;
  Global<Object> api;
  std::shared_ptr<Bundle> bundle;
  std::unordered_map<std::string, Global<Module>> modules;
  std::unordered_multimap<int, std::string> module_names;
  size_t coded;
};

struct Runner {
  Isolate* iso = nullptr;
  std::unique_ptr<Buffers> alloc;
  Global<Context> ctx;
  Global<Object> api;
  std::shared_ptr<Bundle> bundle;
  std::unordered_map<std::string, Global<Module>> modules;
  std::unordered_multimap<int, std::string> module_names;
  // How many modules this context had when their compiled code was last taken.
  size_t coded = 0;
  // The modules that this run has loaded itself, one on each line. Those of a context that was kept are not among them.
  std::string loaded;
  // Under what name this run may leave its context, and what others have left: all of one deployment, the newest last.
  std::string name;
  std::vector<Kept> kept;
  // What was in use after the last full collection.
  size_t live_heap = 0;
  // The heap was made larger, once, so that a run did not suffer for what others have left.
  bool relieved = false;
  // Sources that this isolate has seen and not collected yet. V8 finds the compiled code of the same string at once.
  std::unordered_map<Module_*, Global<String>> sources;
  std::vector<std::string> out_msgs;
  std::vector<std::string> blobs;
  std::string out;
  std::shared_ptr<Inbox> inbox = std::make_shared<Inbox>();
  std::unordered_map<int64_t, std::shared_ptr<Fetch>> fetches;
  std::map<int64_t, std::pair<Clock::time_point, uint64_t>> timers;
  std::vector<Rejection> rejections;
  // Random numbers of this run: a key stream, so that a seed decides them all.
  EVP_CIPHER_CTX* rng = nullptr;
  bool may_import = false;
  double clock = std::numeric_limits<double>::quiet_NaN();
  bool looked = false;
  // What this isolate has of `g_code`, and of `g_warm` if it is a warm one or else of
  // `g_memory`.
  size_t code = 0, memory = 0;
  bool warm = false;
  // What it held after the last full collection.
  size_t live = 0;
  // Bytes of messages that Blood has not taken yet.
  size_t queued = 0;
  // CPU accounting: only time spent inside V8 counts against the budget, and only while the machine
  // gives this thread any. Neighbours that keep it busy cost a function nothing. `latest_ns` is a limit
  // by the clock, for a run that does not even use its time.
  std::atomic<int64_t> deadline_ns{0}, latest_ns{0};
  std::atomic<pthread_t> thread{};
  int64_t budget_ns = 0;
  // What the run has used of it.
  int64_t spent_ns = 0;
  std::atomic<bool> timed_out{false};
  std::atomic<bool> oom{false};
  bool refused = false;
  // This one only lives to have a snapshot taken.
  bool is_model = false;
};

void* Buffers::take(size_t n, bool zero) {
  if (used + n > kMaxBuffers) {
    // V8 collects garbage and asks again, three times. After that the memory is really in use.
    if (++failed >= 4) {
      r->oom = true;
      r->iso->TerminateExecution();
    }
    return nullptr;
  }
  failed = 0;
  void* p = zero ? calloc(n ? n : 1, 1) : malloc(n ? n : 1);
  if (p) used += n;
  return p;
}

int64_t now_ns() {
  return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch()).count();
}

// The CPU time that a thread has used.
int64_t cpu_ns(pthread_t t) {
#ifdef __APPLE__
  thread_basic_info_data_t i;
  mach_msg_type_number_t n = THREAD_BASIC_INFO_COUNT;
  if (thread_info(pthread_mach_thread_np(t), THREAD_BASIC_INFO, reinterpret_cast<thread_info_t>(&i), &n) != KERN_SUCCESS) return 0;
  return (int64_t{i.user_time.seconds} + i.system_time.seconds) * 1000000000 + (int64_t{i.user_time.microseconds} + i.system_time.microseconds) * 1000;
#else
  clockid_t id;
  timespec ts;
  if (pthread_getcpuclockid(t, &id) || clock_gettime(id, &ts)) return 0;
  return int64_t{ts.tv_sec} * 1000000000 + ts.tv_nsec;
#endif
}

// Memory that neither the heap limit nor the allocator sees: resizable buffers and WebAssembly memories.
void check_memory(Isolate* iso, void* data) {
  auto* r = static_cast<Runner*>(data);
  HeapStatistics s;
  iso->GetHeapStatistics(&s);
  if (s.external_memory() > 2 * kMaxBuffers) {
    r->oom = true;
    iso->TerminateExecution();
  }
}

// One watchdog thread for every runner. A runner arms its deadline when it enters V8.
std::mutex g_watch_mu;
std::vector<Runner*> g_watched;

void watchdog() {
  for (;;) {
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    int64_t now = now_ns();
    std::lock_guard<std::mutex> l(g_watch_mu);
    for (Runner* r : g_watched) {
      int64_t d = r->deadline_ns.load();
      if (d == 0) continue;
      int64_t used = cpu_ns(r->thread);
      // The run may have ended while we looked.
      if (r->deadline_ns.load() != d) continue;
      if (used > d || now > r->latest_ns) {
        if (!r->timed_out.exchange(true)) r->iso->TerminateExecution();
      } else {
        r->iso->RequestInterrupt(check_memory, r);
      }
    }
  }
}

struct Armed {
  Runner* r;
  int64_t start;
  explicit Armed(Runner* r) : r(r), start(cpu_ns(pthread_self())) {
    r->thread = pthread_self();
    r->latest_ns = now_ns() + 5 * std::max<int64_t>(r->budget_ns, 0) + 5000000000;
    r->deadline_ns = start + std::max<int64_t>(r->budget_ns, 1);
    t_looked = false;
  }
  ~Armed() {
    r->deadline_ns = 0;
    r->looked = r->looked || t_looked;
    int64_t used = cpu_ns(pthread_self()) - start;
    r->budget_ns -= used;
    r->spent_ns += used;
  }
};

// Entering an isolate from whatever thread Blood runs on.
struct Entered {
  Locker lk;
  Isolate::Scope is;
  explicit Entered(Isolate* iso) : lk(iso), is(iso) {
    // Threads differ in stack size, and V8 would assume its default of 1 MB.
    pthread_t self = pthread_self();
#ifdef __APPLE__
    uintptr_t top = reinterpret_cast<uintptr_t>(pthread_get_stackaddr_np(self));
    size_t size = pthread_get_stacksize_np(self);
    uintptr_t low = top - size;
#else
    pthread_attr_t at;
    void* base = nullptr;
    size_t size = 0;
    pthread_getattr_np(self, &at);
    pthread_attr_getstack(&at, &base, &size);
    pthread_attr_destroy(&at);
    uintptr_t low = reinterpret_cast<uintptr_t>(base);
#endif
    uintptr_t here = reinterpret_cast<uintptr_t>(__builtin_frame_address(0));
    uintptr_t limit = low + 128 * 1024;
    if (here > limit + 984 * 1024) limit = here - 984 * 1024;
    iso->SetStackLimit(limit);
  }
};

// How much of a heap may belong to contexts that wait for another run.
constexpr size_t kMaxKeptHeap = 32u << 20;

size_t near_heap_limit(void* data, size_t current, size_t) {
  auto* r = static_cast<Runner*>(data);
  if (!r->kept.empty() && !r->relieved) {
    r->kept.clear();
    r->relieved = true;
    return current + kMaxKeptHeap;
  }
  r->oom = true;
  r->iso->TerminateExecution();
  // Room to unwind, even from a builtin that is copying the longest possible string: running out
  // for good would end the process. The isolate is thrown away afterwards.
  return current + (size_t{1} << 30);
}

std::string str_of(Isolate* iso, Local<Value> v) {
  String::Utf8Value s(iso, v);
  return *s ? std::string(*s, s.length()) : std::string();
}

Local<String> v8s(Isolate* iso, const std::string& s) {
  Local<String> out;
  if (s.size() > static_cast<size_t>(String::kMaxLength) ||
      !String::NewFromUtf8(iso, s.data(), NewStringType::kNormal, static_cast<int>(s.size())).ToLocal(&out))
    return String::Empty(iso);
  return out;
}

void throw_type(Isolate* iso, const std::string& msg) { iso->ThrowException(Exception::TypeError(v8s(iso, msg))); }
void throw_error(Isolate* iso, const std::string& msg) { iso->ThrowException(Exception::Error(v8s(iso, msg))); }

Runner* runner_of(Isolate* iso) { return static_cast<Runner*>(iso->GetData(0)); }

std::string normalize(const std::string& base, const std::string& spec) {
  constexpr std::string_view root = "convex:/";
  if (spec.starts_with(root)) return spec.substr(root.size());
  if (spec.empty() || spec[0] != '.') return spec;
  std::vector<std::string> parts;
  auto push = [&](const std::string& p) {
    size_t i = 0;
    while (i <= p.size()) {
      size_t j = p.find('/', i);
      if (j == std::string::npos) j = p.size();
      std::string seg = p.substr(i, j - i);
      if (seg == "..") {
        if (!parts.empty()) parts.pop_back();
      } else if (!seg.empty() && seg != ".") {
        parts.push_back(seg);
      }
      i = j + 1;
    }
  };
  size_t slash = base.rfind('/');
  if (slash != std::string::npos) push(base.substr(0, slash));
  push(spec);
  std::string r;
  for (auto& p : parts) {
    if (!r.empty()) r += '/';
    r += p;
  }
  return r;
}

// ---- Module loading --------------------------------------------------------------------------

MaybeLocal<Module> load_module(Local<Context> ctx, const std::string& path);
std::shared_ptr<Module_> find_module(Runner* r, const std::string& path);

MaybeLocal<Module> resolve(Local<Context> ctx, Local<String> spec, Local<FixedArray>, Local<Module> referrer) {
  Isolate* iso = Isolate::GetCurrent();
  Runner* r = runner_of(iso);
  std::string base;
  auto range = r->module_names.equal_range(referrer->GetIdentityHash());
  for (auto it = range.first; it != range.second; ++it) {
    auto m = r->modules.find(it->second);
    if (m != r->modules.end() && m->second.Get(iso) == referrer) base = it->second;
  }
  std::string path = normalize(base, str_of(iso, spec));
  if (!find_module(r, path)) {
    // The message says who asked, with lines and columns counted from zero.
    Location at(0, 0);
    Local<FixedArray> asked = referrer->GetModuleRequests();
    for (int i = 0; i < asked->Length(); i++) {
      Local<ModuleRequest> q = asked->Get(i).As<ModuleRequest>();
      if (q->GetSpecifier()->StringEquals(spec)) { at = referrer->SourceOffsetToLocation(q->GetSourceOffset()); break; }
    }
    throw_error(iso, "convex:/" + base + ":" + std::to_string(at.GetLineNumber()) + ":" + std::to_string(at.GetColumnNumber()) + ": Couldn't find JavaScript module '" + path + "'. Did you forget to run `npx convex dev`?");
    return {};
  }
  return load_module(ctx, path);
}

std::shared_ptr<Module_> find_module(Runner* r, const std::string& path) {
  if (!r->bundle) return nullptr;
  auto it = r->bundle->modules.find(path);
  if (it == r->bundle->modules.end()) it = r->bundle->modules.find(path + ".js");
  return it == r->bundle->modules.end() ? nullptr : it->second;
}

// Text outside of the heap, which lives as long as a string of an isolate needs it.
struct Narrow : String::ExternalOneByteStringResource {
  std::shared_ptr<Module_> of;
  const std::string& text;
  Narrow(std::shared_ptr<Module_> m, const std::string& t) : of(std::move(m)), text(t) {}
  const char* data() const override { return text.data(); }
  size_t length() const override { return text.size(); }
};
struct Wide : String::ExternalStringResource {
  std::shared_ptr<Module_> of;
  explicit Wide(std::shared_ptr<Module_> m) : of(std::move(m)) {}
  const uint16_t* data() const override { return reinterpret_cast<const uint16_t*>(of->wide.data()); }
  size_t length() const override { return of->wide.size(); }
};

// Copying the code of a large app into each new context took longer than running most of its functions.
Local<String> source_of(Runner* r, const std::shared_ptr<Module_>& mod) {
  Isolate* iso = r->iso;
  auto hit = r->sources.find(mod.get());
  if (hit != r->sources.end() && !hit->second.IsEmpty()) return hit->second.Get(iso);
  if (mod->source.empty()) return String::Empty(iso);
  Module_::Text text;
  {
    std::lock_guard<std::mutex> l(mod->mu);
    if (mod->text == Module_::Text::kUnknown) {
      if (std::all_of(mod->source.begin(), mod->source.end(), [](char c) { return static_cast<unsigned char>(c) < 128; })) {
        mod->text = Module_::Text::kAscii;
      } else {
        // V8 decodes it, so that what is not UTF-8 becomes what it always did.
        Local<String> s = v8s(iso, mod->source);
        uint32_t n = static_cast<uint32_t>(s->Length());
        if (!n) return s;
        if (s->ContainsOnlyOneByte()) {
          mod->latin1.resize(n);
          s->WriteOneByteV2(iso, 0, n, reinterpret_cast<uint8_t*>(mod->latin1.data()));
          mod->text = Module_::Text::kLatin1;
        } else {
          mod->wide.resize(n);
          s->WriteV2(iso, 0, n, reinterpret_cast<uint16_t*>(mod->wide.data()));
          mod->text = Module_::Text::kWide;
        }
      }
    }
    text = mod->text;
  }
  Local<String> out;
  bool ok;
  if (text == Module_::Text::kWide) {
    auto* w = new Wide(mod);
    ok = String::NewExternalTwoByte(iso, w).ToLocal(&out);
    if (!ok) delete w;
  } else {
    auto* w = new Narrow(mod, text == Module_::Text::kAscii ? mod->source : mod->latin1);
    ok = String::NewExternalOneByte(iso, w).ToLocal(&out);
    if (!ok) delete w;
  }
  if (!ok) return String::Empty(iso);
  std::erase_if(r->sources, [](const auto& e) { return e.second.IsEmpty(); });
  auto& kept = r->sources[mod.get()];
  kept.Reset(iso, out);
  kept.SetWeak();
  return out;
}

MaybeLocal<Module> load_module(Local<Context> ctx, const std::string& path) {
  Isolate* iso = Isolate::GetCurrent();
  Runner* r = runner_of(iso);
  auto hit = r->modules.find(path);
  if (hit != r->modules.end()) return hit->second.Get(iso);
  auto mod = find_module(r, path);
  if (!mod) {
    throw_error(iso, "Couldn't find JavaScript module '" + path + "'");
    return {};
  }
  ScriptOrigin origin(v8s(iso, path), 0, 0, false, -1, Local<Value>(), false, false, true);
  std::shared_ptr<std::vector<uint8_t>> cache;
  {
    std::lock_guard<std::mutex> l(mod->mu);
    cache = mod->cache;
  }
  Local<Module> m;
  if (cache) {
    ScriptCompiler::Source src(source_of(r, mod), origin,
                               new ScriptCompiler::CachedData(cache->data(), static_cast<int>(cache->size())));
    if (!ScriptCompiler::CompileModule(iso, &src, ScriptCompiler::kConsumeCodeCache).ToLocal(&m)) return {};
  } else {
    ScriptCompiler::Source src(source_of(r, mod), origin);
    if (!ScriptCompiler::CompileModule(iso, &src).ToLocal(&m)) return {};
  }
  r->modules.emplace(path, Global<Module>(iso, m));
  r->loaded += path + '\n';
  r->module_names.emplace(m->GetIdentityHash(), path);
  return m;
}

// Functions that a run compiled lazily are in the cache too, so it is taken when a run succeeded.
void keep_code(Runner* r) {
  if (!r->bundle || r->coded == r->modules.size()) return;
  r->coded = r->modules.size();
  HandleScope hs(r->iso);
  for (auto& [path, g] : r->modules) {
    auto mod = find_module(r, path);
    if (!mod) continue;
    std::lock_guard<std::mutex> l(mod->mu);
    if (mod->cache) continue;
    auto m = g.Get(r->iso);
    if (m->GetStatus() != Module::kEvaluated) continue;
    std::unique_ptr<ScriptCompiler::CachedData> data(ScriptCompiler::CreateCodeCache(m->GetUnboundModuleScript()));
    if (data) mod->cache = std::make_shared<std::vector<uint8_t>>(data->data, data->data + data->length);
  }
}

// Runs a script of ours. `finish` does what may compile more of it, before the code is kept.
template <typename F>
bool run_program(Local<Context> ctx, Program& p, F finish) {
  Isolate* iso = Isolate::GetCurrent();
  std::shared_ptr<std::vector<uint8_t>> cache;
  {
    std::lock_guard<std::mutex> l(p.mu);
    cache = p.cache;
  }
  Local<String> text;
  if (!String::NewFromUtf8(iso, p.text.data(), NewStringType::kNormal, static_cast<int>(p.text.size())).ToLocal(&text)) return false;
  ScriptCompiler::Source src(text, ScriptOrigin(v8s(iso, "opencvx:runtime")), cache ? new ScriptCompiler::CachedData(cache->data(), static_cast<int>(cache->size())) : nullptr);
  Local<Script> script;
  Local<Value> v;
  if (!ScriptCompiler::Compile(ctx, &src, cache ? ScriptCompiler::kConsumeCodeCache : ScriptCompiler::kNoCompileOptions).ToLocal(&script)) return false;
  if (!script->Run(ctx).ToLocal(&v) || !finish(v)) return false;
  // V8 refuses to make a cache while it makes a snapshot, which has the code anyway.
  if (cache || runner_of(iso)->is_model) return true;
  std::unique_ptr<ScriptCompiler::CachedData> data(ScriptCompiler::CreateCodeCache(script->GetUnboundScript()));
  std::lock_guard<std::mutex> l(p.mu);
  if (data && !p.cache) p.cache = std::make_shared<std::vector<uint8_t>>(data->data, data->data + data->length);
  return true;
}

// Loads, links and runs a module. Empty with an exception pending if that fails.
MaybeLocal<Value> evaluate(Local<Context> ctx, const std::string& path) {
  Isolate* iso = Isolate::GetCurrent();
  Local<Module> m;
  Local<Value> done;
  if (!load_module(ctx, path).ToLocal(&m)) return {};
  if (m->InstantiateModule(ctx, resolve).IsNothing() || !m->Evaluate(ctx).ToLocal(&done)) return {};
  auto p = done.As<Promise>();
  if (p->State() == Promise::kRejected) {
    p->MarkAsHandled();
    iso->ThrowException(p->Result());
    return {};
  }
  if (p->State() == Promise::kPending) {
    throw_error(iso, "Top-level awaits in source files are unsupported");
    return {};
  }
  return m->GetModuleNamespace();
}

MaybeLocal<Promise> dynamic_import(Local<Context> ctx, Local<Data>, Local<Value> referrer, Local<String> spec,
                                   Local<FixedArray>) {
  Isolate* iso = Isolate::GetCurrent();
  if (!runner_of(iso)->may_import) {
    throw_type(iso, "dynamic module import unsupported");
    return {};
  }
  EscapableHandleScope hs(iso);
  Local<Promise::Resolver> res;
  if (!Promise::Resolver::New(ctx).ToLocal(&res)) return {};
  TryCatch tc(iso);
  Local<Value> ns;
  if (evaluate(ctx, normalize(str_of(iso, referrer), str_of(iso, spec))).ToLocal(&ns)) {
    (void)res->Resolve(ctx, ns);
  } else {
    if (tc.HasTerminated()) return {};
    (void)res->Reject(ctx, tc.Exception());
  }
  return hs.Escape(res->GetPromise());
}

void import_meta(Local<Context>, Local<Module>, Local<Object>) {
  throw_type(Isolate::GetCurrent(), "import.meta unsupported");
}

// ---- Source maps -----------------------------------------------------------------------------
// Read once per module, when the first error in it needs a position. They come from a push, so
// nothing about them is trusted.

struct Scanner {
  const std::string& s;
  size_t i = 0;
  bool bad = false;
  explicit Scanner(const std::string& s) : s(s) {}
  void space() {
    while (i < s.size() && (s[i] == ' ' || s[i] == '\n' || s[i] == '\r' || s[i] == '\t')) i++;
  }
  bool eat(char c) {
    space();
    if (i < s.size() && s[i] == c) return i++, true;
    return false;
  }
  std::string string() {
    std::string out;
    if (!eat('"')) return bad = true, out;
    while (i < s.size() && s[i] != '"') {
      if (s[i] != '\\') {
        out += s[i++];
        continue;
      }
      if (++i >= s.size()) break;
      char c = s[i++];
      if (c == 'n') out += '\n';
      else if (c == 't') out += '\t';
      else if (c == 'u' && i + 4 <= s.size()) {
        unsigned long v = strtoul(s.substr(i, 4).c_str(), nullptr, 16);
        i += 4;
        if (v < 0x80) out += static_cast<char>(v);
        else if (v < 0x800) out += static_cast<char>(0xc0 | v >> 6), out += static_cast<char>(0x80 | (v & 63));
        else out += static_cast<char>(0xe0 | v >> 12), out += static_cast<char>(0x80 | (v >> 6 & 63)), out += static_cast<char>(0x80 | (v & 63));
      } else out += c;
    }
    if (i >= s.size()) bad = true;
    else i++;
    return out;
  }
  // Skips one value of any kind without recursion.
  void skip() {
    int depth = 0;
    do {
      space();
      if (i >= s.size()) return void(bad = true);
      char c = s[i];
      if (c == '"') string();
      else if (c == '{' || c == '[') depth++, i++;
      else if (c == '}' || c == ']') depth--, i++;
      else if (c == ',' || c == ':') i++;
      else while (i < s.size() && std::string_view(",:]}[{\" \n\r\t").find(s[i]) == std::string_view::npos) i++;
    } while (depth > 0 && !bad);
  }
};

bool vlq(const std::string& s, size_t& i, int64_t& out) {
  uint64_t v = 0;
  for (int shift = 0; shift < 35; shift += 5) {
    if (i >= s.size()) return false;
    char c = s[i++];
    int d = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26 : c >= '0' && c <= '9' ? c - '0' + 52 : c == '+' ? 62 : c == '/' ? 63 : -1;
    if (d < 0) return false;
    v |= static_cast<uint64_t>(d & 31) << shift;
    if (!(d & 32)) {
      out += v & 1 ? -static_cast<int64_t>(v >> 1) : static_cast<int64_t>(v >> 1);
      return true;
    }
  }
  return false;
}

std::shared_ptr<SourceMap> read_map(const std::string& text) {
  auto m = std::make_shared<SourceMap>();
  Scanner sc(text);
  std::string mappings;
  if (!sc.eat('{')) return nullptr;
  while (!sc.bad && !sc.eat('}')) {
    std::string key = sc.string();
    if (!sc.eat(':')) return nullptr;
    if (key == "sources") {
      if (!sc.eat('[')) return nullptr;
      while (!sc.bad && !sc.eat(']')) {
        sc.space();
        if (sc.i < text.size() && text[sc.i] == '"') m->sources.push_back(sc.string());
        else sc.skip(), m->sources.emplace_back();
        sc.eat(',');
      }
    } else if (key == "mappings") {
      mappings = sc.string();
    } else {
      sc.skip();
    }
    sc.eat(',');
  }
  if (sc.bad) return nullptr;
  int64_t line = 0, col = 0, src = 0, sl = 0, scol = 0, name = 0;
  for (size_t i = 0; i < mappings.size();) {
    char c = mappings[i];
    if (c == ';') {
      line++, col = 0, i++;
    } else if (c == ',') {
      i++;
    } else {
      if (!vlq(mappings, i, col)) return nullptr;
      bool more = i < mappings.size() && mappings[i] != ',' && mappings[i] != ';';
      if (more && (!vlq(mappings, i, src) || !vlq(mappings, i, sl) || !vlq(mappings, i, scol))) return nullptr;
      if (i < mappings.size() && mappings[i] != ',' && mappings[i] != ';' && !vlq(mappings, i, name)) return nullptr;
      bool known = more && src >= 0 && static_cast<size_t>(src) < m->sources.size() && sl >= 0 && scol >= 0;
      m->tokens.push_back({static_cast<uint32_t>(line), static_cast<uint32_t>(col), known ? static_cast<uint32_t>(src) : UINT32_MAX,
                           static_cast<uint32_t>(sl), static_cast<uint32_t>(scol)});
    }
  }
  std::stable_sort(m->tokens.begin(), m->tokens.end(), [](const Token& a, const Token& b) { return a.line != b.line ? a.line < b.line : a.col < b.col; });
  return m;
}

// Where `line`, `col` of a module (both as V8 counts them for a call site) came from.
const Token* look_up(Runner* r, const std::string& path, uint32_t line, uint32_t col, std::shared_ptr<SourceMap>& map) {
  auto mod = find_module(r, path);
  if (!mod) return nullptr;
  auto text = find_module(r, path + ".map");
  if (!text) return nullptr;
  {
    std::lock_guard<std::mutex> l(mod->mu);
    if (!mod->map_read) {
      mod->map_read = true;
      mod->map = read_map(text->source);
    }
    map = mod->map;
  }
  if (!map) return nullptr;
  auto it = std::upper_bound(map->tokens.begin(), map->tokens.end(), std::make_pair(line, col), [](const std::pair<uint32_t, uint32_t>& p, const Token& t) {
    return p.first != t.line ? p.first < t.line : p.second < t.col;
  });
  if (it == map->tokens.begin()) return nullptr;
  --it;
  return it->src == UINT32_MAX ? nullptr : &*it;
}

// ---- Natives exposed to the prelude ------------------------------------------------------------

using Args = FunctionCallbackInfo<Value>;

int64_t int_of(Isolate* iso, Local<Value> v) { return v->IntegerValue(iso->GetCurrentContext()).FromMaybe(0); }

bool bytes_of(Local<Value> v, const uint8_t** p, size_t* n) {
  static const uint8_t empty = 0;
  if (v->IsArrayBufferView()) {
    auto view = v.As<ArrayBufferView>();
    // The bytes of a small typed array may still be on V8's heap. Asking for the buffer moves them out.
    auto buf = view->GetBuffer();
    *p = static_cast<const uint8_t*>(buf->Data()) + view->ByteOffset();
    *n = view->ByteLength();
  } else if (v->IsArrayBuffer()) {
    auto ab = v.As<ArrayBuffer>();
    *p = static_cast<const uint8_t*>(ab->Data());
    *n = ab->ByteLength();
  } else if (v->IsSharedArrayBuffer()) {
    auto ab = v.As<SharedArrayBuffer>();
    *p = static_cast<const uint8_t*>(ab->Data());
    *n = ab->ByteLength();
  } else {
    return false;
  }
  if (*n == 0) *p = &empty;
  return true;
}

// An ArrayBuffer with these bytes. Empty with an exception pending when there is no room.
MaybeLocal<ArrayBuffer> buffer_of(Isolate* iso, const void* p, size_t n) {
  Local<ArrayBuffer> ab;
  if (!ArrayBuffer::MaybeNew(iso, n).ToLocal(&ab)) {
    iso->ThrowException(Exception::RangeError(v8s(iso, "Array buffer allocation failed")));
    return {};
  }
  if (n) memcpy(ab->Data(), p, n);
  return ab;
}

void set_bytes(const Args& a, const void* p, size_t n) {
  Local<ArrayBuffer> ab;
  if (buffer_of(a.GetIsolate(), p, n).ToLocal(&ab)) a.GetReturnValue().Set(ab);
}

// post(json, bytes?): with bytes, the message is `{"blob":N,` followed by the rest of `json`.
void n_post(const Args& a) {
  Isolate* iso = a.GetIsolate();
  Runner* r = runner_of(iso);
  std::string m = str_of(iso, a[0]);
  const uint8_t* p;
  size_t n = 0;
  if (a.Length() > 1 && bytes_of(a[1], &p, &n)) {
    m = "{\"blob\":" + std::to_string(r->blobs.size()) + "," + m.substr(1);
    r->blobs.emplace_back(reinterpret_cast<const char*>(p), n);
  }
  r->queued += m.size() + (a.Length() > 1 ? n : 0);
  r->out_msgs.push_back(std::move(m));
  if (r->queued > kMaxBuffers) {
    r->oom = true;
    iso->TerminateExecution();
  }
}

// Ends the run with a message that no `catch` sees.
void n_fatal(const Args& a) {
  Runner* r = runner_of(a.GetIsolate());
  if (!r->refused) {
    r->refused = true;
    r->out = str_of(a.GetIsolate(), a[0]);
  }
  a.GetIsolate()->TerminateExecution();
}

void n_utf8_encode(const Args& a) {
  Isolate* iso = a.GetIsolate();
  String::Utf8Value s(iso, a[0]);
  size_t n = *s ? s.length() : 0;
  Local<ArrayBuffer> ab;
  if (buffer_of(iso, *s, n).ToLocal(&ab)) a.GetReturnValue().Set(Uint8Array::New(ab, 0, n));
}

void n_utf8_decode(const Args& a) {
  const uint8_t* p;
  size_t n;
  if (!bytes_of(a[0], &p, &n)) return throw_type(a.GetIsolate(), "expected bytes");
  Local<String> s;
  if (n > static_cast<size_t>(String::kMaxLength) ||
      !String::NewFromUtf8(a.GetIsolate(), reinterpret_cast<const char*>(p), NewStringType::kNormal, static_cast<int>(n)).ToLocal(&s))
    return throw_type(a.GetIsolate(), "The text is too long");
  a.GetReturnValue().Set(s);
}

// utf8Valid(bytes): how many leading bytes are complete and well-formed UTF-8.
void n_utf8_valid(const Args& a) {
  const uint8_t* p;
  size_t n, i = 0;
  if (!bytes_of(a[0], &p, &n)) return throw_type(a.GetIsolate(), "expected bytes");
  while (i < n) {
    uint8_t c = p[i];
    size_t w = c < 0x80 ? 1 : c >= 0xc2 && c < 0xe0 ? 2 : c >= 0xe0 && c < 0xf0 ? 3 : c >= 0xf0 && c < 0xf5 ? 4 : 0;
    if (!w || i + w > n) break;
    bool ok = true;
    for (size_t k = 1; k < w; k++) ok = ok && (p[i + k] & 0xc0) == 0x80;
    if (w == 3) ok = ok && !(c == 0xe0 && p[i + 1] < 0xa0) && !(c == 0xed && p[i + 1] > 0x9f);
    if (w == 4) ok = ok && !(c == 0xf0 && p[i + 1] < 0x90) && !(c == 0xf4 && p[i + 1] > 0x8f);
    if (!ok) break;
    i += w;
  }
  a.GetReturnValue().Set(static_cast<double>(i));
}

// legacyDecode(encoding, bytes, last) -> [text, bytes used, malformed]. Not UTF-8.
void n_legacy_decode(const Args& a) {
  Isolate* iso = a.GetIsolate();
  auto ctx = iso->GetCurrentContext();
  const uint8_t* p;
  size_t n;
  if (!bytes_of(a[1], &p, &n)) return throw_type(iso, "expected bytes");
  bool last = a[2]->BooleanValue(iso);
  iconv_t cd = iconv_open("UTF-8", str_of(iso, a[0]).c_str());
  if (cd == reinterpret_cast<iconv_t>(-1)) return throw_type(iso, "unsupported encoding");
  std::string out;
  char buf[4096];
  char* in = reinterpret_cast<char*>(const_cast<uint8_t*>(p));
  size_t left = n;
  bool bad = false;
  while (left > 0) {
    char* o = buf;
    size_t room = sizeof buf;
    size_t rc = iconv(cd, &in, &left, &o, &room);
    int why = errno;
    out.append(buf, sizeof buf - room);
    if (rc != static_cast<size_t>(-1) || why == E2BIG) continue;
    if (why == EINVAL && !last) break;
    bad = true;
    out += "\xef\xbf\xbd";
    in++, left--;
  }
  iconv_close(cd);
  Local<Value> parts[3] = {v8s(iso, out), Number::New(iso, static_cast<double>(n - left)), Boolean::New(iso, bad)};
  a.GetReturnValue().Set(Array::New(iso, parts, 3));
  (void)ctx;
}

const char* kB64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// base64(bytes) -> text
void n_base64(const Args& a) {
  Isolate* iso = a.GetIsolate();
  const uint8_t* p;
  size_t n;
  if (!bytes_of(a[0], &p, &n)) return throw_type(iso, "expected bytes");
  std::string out;
  out.reserve((n + 2) / 3 * 4);
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = static_cast<uint32_t>(p[i]) << 16 | (i + 1 < n ? p[i + 1] << 8 : 0) | (i + 2 < n ? p[i + 2] : 0);
    out += kB64[v >> 18];
    out += kB64[v >> 12 & 63];
    out += i + 1 < n ? kB64[v >> 6 & 63] : '=';
    out += i + 2 < n ? kB64[v & 63] : '=';
  }
  Local<String> s;
  if (String::NewFromOneByte(iso, reinterpret_cast<const uint8_t*>(out.data()), NewStringType::kNormal, static_cast<int>(out.size())).ToLocal(&s))
    a.GetReturnValue().Set(s);
}

struct CloneDelegate : ValueSerializer::Delegate {
  Isolate* iso;
  explicit CloneDelegate(Isolate* i) : iso(i) {}
  void ThrowDataCloneError(Local<String> message) override { throw_type(iso, str_of(iso, message)); }
};

void n_clone(const Args& a) {
  Isolate* iso = a.GetIsolate();
  auto ctx = iso->GetCurrentContext();
  CloneDelegate d(iso);
  ValueSerializer ser(iso, &d);
  ser.WriteHeader();
  if (ser.WriteValue(ctx, a[0]).IsNothing()) return;
  auto buf = ser.Release();
  ValueDeserializer de(iso, buf.first, buf.second);
  Local<Value> v;
  if (de.ReadHeader(ctx).FromMaybe(false) && de.ReadValue(ctx).ToLocal(&v)) a.GetReturnValue().Set(v);
  free(buf.first);
}

void seed_rng(Runner* r, const std::string& seed) {
  uint8_t key[32], iv[16] = {0};
  unsigned n = 0;
  if (seed.empty()) RAND_bytes(key, sizeof key);
  else EVP_Digest(seed.data(), seed.size(), key, &n, EVP_sha256(), nullptr);
  if (!r->rng) r->rng = EVP_CIPHER_CTX_new();
  EVP_EncryptInit_ex(r->rng, EVP_aes_256_ctr(), nullptr, key, iv);
}

// random(view): fills it from this run's key stream.
void n_random(const Args& a) {
  const uint8_t* p;
  size_t n;
  if (!bytes_of(a[0], &p, &n)) return throw_type(a.GetIsolate(), "expected bytes");
  auto* out = const_cast<uint8_t*>(p);
  Runner* r = runner_of(a.GetIsolate());
  if (n) memset(out, 0, n);
  int len = 0;
  if (n && !EVP_EncryptUpdate(r->rng, out, &len, out, static_cast<int>(n))) throw_type(a.GetIsolate(), "no entropy");
}

// seed(text): a new key stream, from the system's entropy when `text` is empty.
void n_seed(const Args& a) { seed_rng(runner_of(a.GetIsolate()), str_of(a.GetIsolate(), a[0])); }

// clock(ms): the time stands still at `ms`. clock(null): it is the real one.
void n_clock(const Args& a) {
  Isolate* iso = a.GetIsolate();
  double ms = a[0]->IsNumber() ? a[0].As<Number>()->Value() : std::numeric_limits<double>::quiet_NaN();
  runner_of(iso)->clock = t_clock = ms;
}

// looked(): whether the time was read since the last call, by this run.
void n_looked(const Args& a) {
  Runner* r = runner_of(a.GetIsolate());
  a.GetReturnValue().Set(r->looked || t_looked);
  r->looked = t_looked = false;
}

void n_load(const Args& a) {
  Isolate* iso = a.GetIsolate();
  Local<Value> ns;
  if (evaluate(iso->GetCurrentContext(), str_of(iso, a[0])).ToLocal(&ns)) a.GetReturnValue().Set(ns);
}

// temporal(): makes `Temporal` a global.
void n_temporal(const Args& a) { run_program(a.GetIsolate()->GetCurrentContext(), g_temporal, [](Local<Value>) { return true; }); }

void n_may_import(const Args& a) { runner_of(a.GetIsolate())->may_import = a[0]->BooleanValue(a.GetIsolate()); }

void set_position(const Args& a, const std::string& path, int64_t line, int64_t col) {
  Isolate* iso = a.GetIsolate();
  std::shared_ptr<SourceMap> map;
  if (line < 0 || col < 0) return;
  const Token* t = look_up(runner_of(iso), path, static_cast<uint32_t>(line), static_cast<uint32_t>(col), map);
  if (!t) return;
  Local<Value> parts[3] = {v8s(iso, map->sources[t->src]), Number::New(iso, t->src_line), Number::New(iso, t->src_col)};
  a.GetReturnValue().Set(Array::New(iso, parts, 3));
}

// map(module, line, col) -> [source, line, col], or undefined when nothing is known.
void n_map(const Args& a) {
  Isolate* iso = a.GetIsolate();
  set_position(a, str_of(iso, a[0]), int_of(iso, a[1]), int_of(iso, a[2]));
}

// position(function, module): the same for where a function starts, if it is part of `module`.
void n_position(const Args& a) {
  Isolate* iso = a.GetIsolate();
  if (!a[0]->IsFunction()) return;
  auto f = a[0].As<Function>();
  std::string path = str_of(iso, a[1]);
  if (f->GetScriptLineNumber() < 0 || str_of(iso, f->GetScriptOrigin().ResourceName()) != path) return;
  set_position(a, path, f->GetScriptLineNumber() + 1, f->GetScriptColumnNumber() + 1);
}

// thrown(value): how V8 words an uncaught value that is not an Error.
void n_thrown(const Args& a) {
  a.GetReturnValue().Set(Exception::CreateMessage(a.GetIsolate(), a[0])->Get());
}

// What an async function continues with survives its awaits; AsyncLocalStorage builds on that.
void n_get_context(const Args& a) {
  auto d = a.GetIsolate()->GetContinuationPreservedEmbedderData();
  if (!d.IsEmpty() && d->IsValue()) a.GetReturnValue().Set(d.As<Value>());
}
void n_set_context(const Args& a) { a.GetIsolate()->SetContinuationPreservedEmbedderData(a[0]); }

void n_state(const Args& a) {
  if (!a[0]->IsPromise()) return;
  a.GetReturnValue().Set(static_cast<int>(a[0].As<Promise>()->State()));
}

// ---- The event thread: fetches and timers ------------------------------------------------------

std::mutex g_ready_mu;
std::vector<uint64_t> g_ready;
int g_ready_pipe[2] = {-1, -1};

void ready(uint64_t tag) {
  if (!tag) return;
  std::lock_guard<std::mutex> l(g_ready_mu);
  g_ready.push_back(tag);
  if (g_ready.size() == 1) {
    char c = 1;
    (void)!write(g_ready_pipe[1], &c, 1);
  }
}

void deliver(const std::shared_ptr<Inbox>& box, uint64_t epoch, Item item) {
  uint64_t tag = 0;
  {
    std::lock_guard<std::mutex> l(box->mu);
    if (box->epoch != epoch) return;  // the run that asked is gone
    // One hint is enough: whoever reads the inbox empties it.
    if (box->items.empty()) tag = box->tag;
    box->items.push_back(std::move(item));
  }
  ready(tag);
}

// How much of a body waits in each direction before the faster side has to wait.
constexpr size_t kRoom = 1u << 20;

struct Fetch {
  int64_t id = 0;
  std::shared_ptr<Inbox> box;
  uint64_t epoch = 0;
  CURL* easy = nullptr;
  curl_slist* list = nullptr;
  std::string method, url, fixed;
  std::vector<std::string> headers;
  bool streams = false;
  bool decode = true;
  char err[CURL_ERROR_SIZE] = {0};
  // Only the event thread touches these.
  bool head_sent = false;
  std::vector<std::string> reply;
  // Shared with the thread that runs the JavaScript.
  std::mutex mu;
  std::string down, up;
  // How much of `up` is sent. Moving the rest after every piece would take minutes for a large one.
  size_t up_at = 0;
  bool wanted = false, down_paused = false, done = false;
  bool up_end = false, up_paused = false, up_full = false;
  std::string failure;
};

enum class Order { kAdd, kGo, kDrop };
std::mutex g_net_mu;
std::vector<std::pair<Order, std::shared_ptr<Fetch>>> g_orders;
CURLM* g_multi = nullptr;

struct TimerRec {
  std::shared_ptr<Inbox> box;
  uint64_t epoch;
  int64_t id;
};
std::map<std::pair<Clock::time_point, uint64_t>, TimerRec> g_timers;
uint64_t g_timer_seq = 0;

void order(Order o, std::shared_ptr<Fetch> f) {
  {
    std::lock_guard<std::mutex> l(g_net_mu);
    g_orders.emplace_back(o, std::move(f));
  }
  curl_multi_wakeup(g_multi);
}

bool blocked4(uint32_t ip) {
  auto in = [&](uint32_t net, int bits) { return ip >> (32 - bits) == net >> (32 - bits); };
  return in(0x00000000, 8) || in(0x0a000000, 8) || in(0x64400000, 10) || in(0x7f000000, 8) || in(0xa9fe0000, 16) ||
         in(0xac100000, 12) || in(0xc0000000, 24) || in(0xc0a80000, 16) || in(0xc6120000, 15) || in(0xe0000000, 4) || in(0xf0000000, 4);
}

// Addresses that lead back inside: this machine, its network, and the cloud's metadata service.
bool blocked(const sockaddr* a) {
  if (a->sa_family == AF_INET) return blocked4(ntohl(reinterpret_cast<const sockaddr_in*>(a)->sin_addr.s_addr));
  if (a->sa_family != AF_INET6) return true;
  const uint8_t* b = reinterpret_cast<const sockaddr_in6*>(a)->sin6_addr.s6_addr;
  auto v4 = [&](int at) { return blocked4(static_cast<uint32_t>(b[at]) << 24 | b[at + 1] << 16 | b[at + 2] << 8 | b[at + 3]); };
  static const uint8_t zero[16] = {0}, nat64[12] = {0, 0x64, 0xff, 0x9b};
  if (!memcmp(b, zero, 10) && ((b[10] == 0xff && b[11] == 0xff) || (b[10] == 0 && b[11] == 0))) return v4(12) || !memcmp(b, zero, 12);
  if (!memcmp(b, nat64, 12)) return v4(12);
  if (b[0] == 0x20 && b[1] == 0x02) return v4(2);
  return (b[0] & 0xfe) == 0xfc || b[0] == 0xff || (b[0] == 0xfe && b[1] >= 0x80) || (b[0] == 0 && b[1] == 0x64);
}

curl_socket_t on_socket(void* u, curlsocktype, curl_sockaddr* a) {
  if (!g_allow_private && blocked(&a->addr)) {
    static_cast<Fetch*>(u)->failure = "destination address is not allowed";
    return CURL_SOCKET_BAD;
  }
  return socket(a->family, a->socktype, a->protocol);
}

void send_head(Fetch* f) {
  if (f->head_sent) return;
  f->head_sent = true;
  long status = 0;
  curl_easy_getinfo(f->easy, CURLINFO_RESPONSE_CODE, &status);
  // Status, then names and values in turn, all ended by a newline: neither can contain one.
  std::string t = std::to_string(status) + "\n";
  for (auto& x : f->reply) t += x + "\n";
  deliver(f->box, f->epoch, {kHead, f->id, std::move(t), {}});
}

size_t on_header(char* p, size_t s, size_t n, void* u) {
  auto* f = static_cast<Fetch*>(u);
  std::string line(p, s * n);
  while (!line.empty() && (line.back() == '\n' || line.back() == '\r')) line.pop_back();
  if (line.empty()) {
    long status = 0;
    curl_easy_getinfo(f->easy, CURLINFO_RESPONSE_CODE, &status);
    if (status >= 200) send_head(f);
  } else if (line.rfind("HTTP/", 0) == 0) {
    f->reply.clear();
  } else if (size_t c = line.find(':'); c != std::string::npos && !f->head_sent) {
    size_t v = line.find_first_not_of(" \t", c + 1);
    std::string name = line.substr(0, c);
    for (char& ch : name) ch = static_cast<char>(tolower(ch));
    f->reply.push_back(std::move(name));
    f->reply.push_back(v == std::string::npos ? "" : line.substr(v));
  }
  return s * n;
}

size_t on_body(char* p, size_t s, size_t n, void* u) {
  auto* f = static_cast<Fetch*>(u);
  send_head(f);
  std::string now;
  {
    std::lock_guard<std::mutex> l(f->mu);
    if (f->down.size() >= kRoom) {
      f->down_paused = true;
      return CURL_WRITEFUNC_PAUSE;
    }
    f->down.append(p, s * n);
    if (!f->wanted) return s * n;
    f->wanted = false;
    now.swap(f->down);
  }
  deliver(f->box, f->epoch, {kBody, f->id, {}, std::move(now)});
  return s * n;
}

size_t on_read(char* p, size_t s, size_t n, void* u) {
  auto* f = static_cast<Fetch*>(u);
  bool room = false;
  size_t k;
  {
    std::lock_guard<std::mutex> l(f->mu);
    size_t left = f->up.size() - f->up_at;
    if (!left) {
      if (f->up_end) return 0;
      f->up_paused = true;
      return CURL_READFUNC_PAUSE;
    }
    k = std::min(s * n, left);
    memcpy(p, f->up.data() + f->up_at, k);
    f->up_at += k;
    left -= k;
    if (!left) std::string().swap(f->up), f->up_at = 0;
    if (f->up_full && left < kRoom / 2) f->up_full = false, room = true;
  }
  if (room) deliver(f->box, f->epoch, {kDrain, f->id, {}, {}});
  return k;
}

void start_fetch(Fetch* f) {
  CURL* c = f->easy = curl_easy_init();
  for (auto& h : f->headers) f->list = curl_slist_append(f->list, h.c_str());
  f->list = curl_slist_append(f->list, "Expect:");
  curl_easy_setopt(c, CURLOPT_URL, f->url.c_str());
  curl_easy_setopt(c, CURLOPT_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(c, CURLOPT_PROXY, "");
  curl_easy_setopt(c, CURLOPT_PATH_AS_IS, 1L);
  if (f->streams) {
    curl_easy_setopt(c, CURLOPT_UPLOAD, 1L);
    curl_easy_setopt(c, CURLOPT_READFUNCTION, on_read);
    curl_easy_setopt(c, CURLOPT_READDATA, f);
  } else if (!f->fixed.empty() || f->method == "POST" || f->method == "PUT" || f->method == "PATCH") {
    curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(f->fixed.size()));
    curl_easy_setopt(c, CURLOPT_POSTFIELDS, f->fixed.data());
  }
  if (f->method == "HEAD") curl_easy_setopt(c, CURLOPT_NOBODY, 1L);
  curl_easy_setopt(c, CURLOPT_CUSTOMREQUEST, f->method.c_str());
  curl_easy_setopt(c, CURLOPT_HTTPHEADER, f->list);
  if (f->decode) curl_easy_setopt(c, CURLOPT_ACCEPT_ENCODING, "gzip");
  curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT, 30L);
  curl_easy_setopt(c, CURLOPT_ERRORBUFFER, f->err);
  curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, on_body);
  curl_easy_setopt(c, CURLOPT_WRITEDATA, f);
  curl_easy_setopt(c, CURLOPT_HEADERFUNCTION, on_header);
  curl_easy_setopt(c, CURLOPT_HEADERDATA, f);
  curl_easy_setopt(c, CURLOPT_OPENSOCKETFUNCTION, on_socket);
  curl_easy_setopt(c, CURLOPT_OPENSOCKETDATA, f);
  curl_easy_setopt(c, CURLOPT_PRIVATE, f);
  curl_multi_add_handle(g_multi, c);
}

void end_fetch(Fetch* f) {
  if (!f->easy) return;
  curl_multi_remove_handle(g_multi, f->easy);
  curl_easy_cleanup(f->easy);
  curl_slist_free_all(f->list);
  f->easy = nullptr;
  f->list = nullptr;
}

std::string failure_of(Fetch* f, CURLcode rc) {
  long os = 0;
  curl_easy_getinfo(f->easy, CURLINFO_OS_ERRNO, &os);
  std::string why = f->err[0] ? f->err : curl_easy_strerror(rc);
  if (!f->failure.empty()) return "client error (Connect): " + f->failure;
  if (rc == CURLE_COULDNT_CONNECT && os) return "client error (Connect): tcp connect error: " + std::string(strerror(static_cast<int>(os))) + " (os error " + std::to_string(os) + ")";
  if (rc == CURLE_COULDNT_CONNECT) return "client error (Connect): tcp connect error: " + why;
  if (rc == CURLE_COULDNT_RESOLVE_HOST) return "client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known";
  if (rc == CURLE_SSL_CONNECT_ERROR || rc == CURLE_PEER_FAILED_VERIFICATION) return "client error (Connect): " + why;
  return "client error (SendRequest): " + why;
}

void finish_fetch(const std::shared_ptr<Fetch>& f, CURLcode rc) {
  Item item{kEnd, f->id, {}, {}};
  bool tell = true;
  if (rc != CURLE_OK) {
    item.kind = kFail;
    item.text = failure_of(f.get(), rc);
  } else {
    send_head(f.get());
  }
  {
    std::lock_guard<std::mutex> l(f->mu);
    f->done = true;
    f->up_full = false;
    // Whoever reads the body gets what is left of it before hearing about the end.
    if (f->head_sent) {
      tell = f->wanted;
      f->wanted = false;
      if (rc != CURLE_OK) f->failure = item.text;
      else f->failure.clear();
    }
  }
  if (tell) deliver(f->box, f->epoch, std::move(item));
  end_fetch(f.get());
  std::lock_guard<std::mutex> l(f->mu);
  std::string().swap(f->fixed);
}

void events() {
  std::unordered_map<Fetch*, std::shared_ptr<Fetch>> live;
  for (;;) {
    std::vector<std::pair<Order, std::shared_ptr<Fetch>>> orders;
    std::vector<TimerRec> due;
    int wait = 60000;
    {
      std::lock_guard<std::mutex> l(g_net_mu);
      orders.swap(g_orders);
      auto now = Clock::now();
      while (!g_timers.empty() && g_timers.begin()->first.first <= now) {
        due.push_back(std::move(g_timers.begin()->second));
        g_timers.erase(g_timers.begin());
      }
      if (!g_timers.empty()) {
        auto ms = std::chrono::ceil<std::chrono::milliseconds>(g_timers.begin()->first.first - now).count();
        wait = static_cast<int>(std::min<int64_t>(ms, 60000));
      }
    }
    for (auto& t : due) deliver(t.box, t.epoch, {kTimer, t.id, {}, {}});
    for (auto& [o, f] : orders) {
      if (o == Order::kAdd) {
        live[f.get()] = f;
        start_fetch(f.get());
      } else if (o == Order::kDrop) {
        end_fetch(f.get());
        live.erase(f.get());
      } else if (f->easy) {
        curl_easy_pause(f->easy, CURLPAUSE_CONT);
      }
    }
    int running = 0, left = 0;
    curl_multi_perform(g_multi, &running);
    while (CURLMsg* m = curl_multi_info_read(g_multi, &left)) {
      if (m->msg != CURLMSG_DONE) continue;
      Fetch* f = nullptr;
      curl_easy_getinfo(m->easy_handle, CURLINFO_PRIVATE, &f);
      CURLcode rc = m->data.result;
      auto it = live.find(f);
      if (it == live.end()) continue;
      finish_fetch(it->second, rc);
      live.erase(it);
    }
    curl_multi_poll(g_multi, nullptr, 0, due.empty() && orders.empty() ? wait : 0, nullptr);
  }
}

uint64_t epoch_of(Runner* r) {
  std::lock_guard<std::mutex> l(r->inbox->mu);
  return r->inbox->epoch;
}

// Bodies on their way out, which no allocator of V8 counts.
size_t bodies_of(Runner* r) {
  size_t held = 0;
  for (auto& [id, f] : r->fetches) {
    std::lock_guard<std::mutex> l(f->mu);
    held += f->fixed.size() + f->up.size();
  }
  return held;
}

// Whether `n` more bytes are more than one run may have there. Then it has ended.
bool too_much(Runner* r, size_t n) {
  if (bodies_of(r) + n <= 2 * kMaxBuffers) return false;
  r->oom = true;
  r->iso->TerminateExecution();
  return true;
}

// fetch(id, method, url, [name, value, ..], body bytes | true for a stream | null)
void n_fetch(const Args& a) {
  Isolate* iso = a.GetIsolate();
  auto ctx = iso->GetCurrentContext();
  Runner* r = runner_of(iso);
  if (r->fetches.size() >= 256) return throw_type(iso, "Too many concurrent fetches");
  auto f = std::make_shared<Fetch>();
  f->id = int_of(iso, a[0]);
  f->method = str_of(iso, a[1]);
  f->url = str_of(iso, a[2]);
  auto hs = a[3].As<Array>();
  for (uint32_t i = 0; i + 1 < hs->Length(); i += 2) {
    Local<Value> k, v;
    if (!hs->Get(ctx, i).ToLocal(&k) || !hs->Get(ctx, i + 1).ToLocal(&v)) return;
    std::string name = str_of(iso, k), value = str_of(iso, v);
    if (name == "accept-encoding") f->decode = false;
    if (name.find_first_of("\r\n") != std::string::npos || value.find_first_of(std::string("\r\n\0", 3)) != std::string::npos) return throw_type(iso, "invalid header");
    f->headers.push_back(value.empty() ? name + ";" : name + ": " + value);
  }
  const uint8_t* p;
  size_t n;
  if (a[4]->IsTrue()) f->streams = true;
  else if (bytes_of(a[4], &p, &n)) {
    // A request keeps its body until the answer is complete, outside of what the allocator counts.
    if (too_much(r, n)) return;
    f->fixed.assign(reinterpret_cast<const char*>(p), n);
  }
  f->box = r->inbox;
  f->epoch = epoch_of(r);
  r->fetches[f->id] = f;
  order(Order::kAdd, f);
}

std::shared_ptr<Fetch> fetch_of(const Args& a) {
  Runner* r = runner_of(a.GetIsolate());
  auto it = r->fetches.find(int_of(a.GetIsolate(), a[0]));
  return it == r->fetches.end() ? nullptr : it->second;
}

// fetchRead(id): bytes that are here, null at the end, a string for a failure, or undefined: an
// event will bring them.
void n_fetch_read(const Args& a) {
  auto f = fetch_of(a);
  if (!f) return a.GetReturnValue().SetNull();
  std::string got, why;
  bool resume = false, end = false;
  {
    std::lock_guard<std::mutex> l(f->mu);
    if (!f->down.empty()) {
      got.swap(f->down);
      resume = f->down_paused;
      f->down_paused = false;
    } else if (f->done) {
      end = true;
      why = f->failure;
    } else {
      f->wanted = true;
      return;
    }
  }
  if (resume) order(Order::kGo, f);
  if (!end) return set_bytes(a, got.data(), got.size());
  if (why.empty()) a.GetReturnValue().SetNull();
  else a.GetReturnValue().Set(v8s(a.GetIsolate(), why));
}

// fetchWrite(id, bytes | null for the end): true when the next piece should wait for a drain event.
void n_fetch_write(const Args& a) {
  auto f = fetch_of(a);
  if (!f) return a.GetReturnValue().Set(false);
  const uint8_t* p;
  size_t n;
  const bool more = bytes_of(a[1], &p, &n);
  if (more && too_much(runner_of(a.GetIsolate()), n)) return;
  bool full, resume;
  {
    std::lock_guard<std::mutex> l(f->mu);
    // What was sent goes before more is added.
    if (f->up_at) f->up.erase(0, f->up_at), f->up_at = 0;
    if (more) f->up.append(reinterpret_cast<const char*>(p), n);
    else f->up_end = true;
    full = f->up_full = !f->up_end && !f->done && f->up.size() >= kRoom;
    resume = f->up_paused && (f->up_end || !f->up.empty());
    if (resume) f->up_paused = false;
  }
  if (resume) order(Order::kGo, f);
  a.GetReturnValue().Set(full);
}

// fetchDrop(id): forgets a fetch, and stops it if it is still running.
void n_fetch_drop(const Args& a) {
  auto f = fetch_of(a);
  if (!f) return;
  runner_of(a.GetIsolate())->fetches.erase(f->id);
  order(Order::kDrop, f);
}

void n_timer(const Args& a) {
  Isolate* iso = a.GetIsolate();
  Runner* r = runner_of(iso);
  double ms = a[1]->NumberValue(iso->GetCurrentContext()).FromMaybe(0);
  if (!(ms > 0)) ms = 0;
  if (ms > 2147483647.0) ms = 2147483647.0;
  if (r->timers.size() >= 100000) return throw_type(iso, "Too many timers");
  int64_t id = int_of(iso, a[0]);
  auto at = Clock::now() + std::chrono::microseconds(static_cast<int64_t>(ms * 1000));
  uint64_t epoch = epoch_of(r);
  bool first;
  {
    std::lock_guard<std::mutex> l(g_net_mu);
    auto key = std::make_pair(at, ++g_timer_seq);
    g_timers.emplace(key, TimerRec{r->inbox, epoch, id});
    r->timers[id] = key;
    first = g_timers.begin()->first == key;
  }
  if (first) curl_multi_wakeup(g_multi);
}

void n_clear_timer(const Args& a) {
  Runner* r = runner_of(a.GetIsolate());
  auto it = r->timers.find(int_of(a.GetIsolate(), a[0]));
  if (it == r->timers.end()) return;
  std::lock_guard<std::mutex> l(g_net_mu);
  g_timers.erase(it->second);
  r->timers.erase(it);
}

// ---- Cryptography ----------------------------------------------------------------------------
// Primitives only: names, usages and error texts are the prelude's. A key crosses this line as DER,
// PKCS#8 when it is private and SubjectPublicKeyInfo otherwise. `null` means that OpenSSL refused.

template <auto F>
struct Free {
  template <class T>
  void operator()(T* p) const { F(p); }
};
using Pkey = std::unique_ptr<EVP_PKEY, Free<EVP_PKEY_free>>;
using PkeyCtx = std::unique_ptr<EVP_PKEY_CTX, Free<EVP_PKEY_CTX_free>>;
using MdCtx = std::unique_ptr<EVP_MD_CTX, Free<EVP_MD_CTX_free>>;
using CipherCtx = std::unique_ptr<EVP_CIPHER_CTX, Free<EVP_CIPHER_CTX_free>>;
using Big = std::unique_ptr<BIGNUM, Free<BN_clear_free>>;
using ParamBld = std::unique_ptr<OSSL_PARAM_BLD, Free<OSSL_PARAM_BLD_free>>;
using Params = std::unique_ptr<OSSL_PARAM, Free<OSSL_PARAM_free>>;
using Bytes = std::vector<uint8_t>;

// The bytes in argument `i`. Missing or of another type is empty.
struct In {
  const uint8_t* p = nullptr;
  size_t n = 0;
  bool given = false;
  In(const Args& a, int i) {
    static const uint8_t none = 0;
    given = a.Length() > i && bytes_of(a[i], &p, &n);
    if (!given) p = &none, n = 0;
  }
};

const EVP_MD* md_of(const std::string& name) {
  if (name == "SHA-1") return EVP_sha1();
  if (name == "SHA-256") return EVP_sha256();
  if (name == "SHA-384") return EVP_sha384();
  if (name == "SHA-512") return EVP_sha512();
  return nullptr;
}

void set_result(const Args& a, bool ok, const Bytes& b) {
  ERR_clear_error();
  if (ok) set_bytes(a, b.data(), b.size());
  else a.GetReturnValue().SetNull();
}

// digest(hash, data). "SHA3-256" and "SHAKE256-<bytes>" serve the hybrid keys only.
void n_digest(const Args& a) {
  std::string name = str_of(a.GetIsolate(), a[0]);
  const EVP_MD* md = name == "SHA3-256" ? EVP_sha3_256() : md_of(name);
  In d(a, 1);
  if (name.rfind("SHAKE256-", 0) == 0) {
    Bytes out(std::min(1024, atoi(name.c_str() + 9)));
    MdCtx x(EVP_MD_CTX_new());
    bool ok = EVP_DigestInit_ex(x.get(), EVP_shake256(), nullptr) && EVP_DigestUpdate(x.get(), d.p, d.n) && EVP_DigestFinalXOF(x.get(), out.data(), out.size());
    return set_result(a, ok, out);
  }
  Bytes out(EVP_MAX_MD_SIZE);
  unsigned len = 0;
  bool ok = md && EVP_Digest(d.p, d.n, out.data(), &len, md, nullptr);
  out.resize(len);
  set_result(a, ok, out);
}

// hmac(hash, key, data)
void n_hmac(const Args& a) {
  const EVP_MD* md = md_of(str_of(a.GetIsolate(), a[0]));
  In k(a, 1), d(a, 2);
  Bytes out(EVP_MAX_MD_SIZE);
  size_t len = 0;
  bool ok = md && EVP_Q_mac(nullptr, "HMAC", nullptr, EVP_MD_get0_name(md), nullptr, k.p, k.n, d.p, d.n, out.data(), out.size(), &len);
  out.resize(len);
  set_result(a, ok, out);
}

// aes("GCM" | "CBC" | "CTR", encrypt, key, iv, data, additional data, tag bytes)
void n_aes(const Args& a) {
  Isolate* iso = a.GetIsolate();
  std::string mode = str_of(iso, a[0]);
  bool enc = a[1]->BooleanValue(iso);
  In k(a, 2), iv(a, 3), d(a, 4), aad(a, 5);
  size_t tag = static_cast<size_t>(int_of(iso, a[6]));
  bool gcm = mode == "GCM";
  const EVP_CIPHER* c = nullptr;
  if (gcm) c = k.n == 16 ? EVP_aes_128_gcm() : k.n == 24 ? EVP_aes_192_gcm() : k.n == 32 ? EVP_aes_256_gcm() : nullptr;
  if (mode == "CBC") c = k.n == 16 ? EVP_aes_128_cbc() : k.n == 24 ? EVP_aes_192_cbc() : k.n == 32 ? EVP_aes_256_cbc() : nullptr;
  if (mode == "CTR") c = k.n == 16 ? EVP_aes_128_ctr() : k.n == 24 ? EVP_aes_192_ctr() : k.n == 32 ? EVP_aes_256_ctr() : nullptr;
  if (!c || (gcm ? iv.n == 0 || tag < 4 || tag > 16 || (!enc && d.n < tag) : iv.n != 16) || d.n > INT32_MAX - 64) return set_result(a, false, {});
  size_t body = gcm && !enc ? d.n - tag : d.n;
  Bytes out(body + 32);
  CipherCtx x(EVP_CIPHER_CTX_new());
  int len = 0, fin = 0;
  bool ok = EVP_CipherInit_ex(x.get(), c, nullptr, nullptr, nullptr, enc);
  if (ok && gcm) ok = EVP_CIPHER_CTX_ctrl(x.get(), EVP_CTRL_AEAD_SET_IVLEN, static_cast<int>(iv.n), nullptr);
  ok = ok && EVP_CipherInit_ex(x.get(), nullptr, nullptr, k.p, iv.p, enc);
  if (ok && gcm && !enc) ok = EVP_CIPHER_CTX_ctrl(x.get(), EVP_CTRL_AEAD_SET_TAG, static_cast<int>(tag), const_cast<uint8_t*>(d.p + body));
  if (ok && aad.n) ok = EVP_CipherUpdate(x.get(), nullptr, &len, aad.p, static_cast<int>(aad.n));
  len = 0;
  if (ok && body) ok = EVP_CipherUpdate(x.get(), out.data(), &len, d.p, static_cast<int>(body));
  if (ok) ok = EVP_CipherFinal_ex(x.get(), out.data() + len, &fin);
  size_t total = static_cast<size_t>(len + fin);
  if (ok && gcm && enc) {
    ok = EVP_CIPHER_CTX_ctrl(x.get(), EVP_CTRL_AEAD_GET_TAG, static_cast<int>(tag), out.data() + total);
    total += tag;
  }
  out.resize(total);
  set_result(a, ok, out);
}

// kdf("PBKDF2" | "HKDF", hash, secret, salt, info, iterations, bytes)
void n_kdf(const Args& a) {
  Isolate* iso = a.GetIsolate();
  const EVP_MD* md = md_of(str_of(iso, a[1]));
  In k(a, 2), salt(a, 3), info(a, 4);
  int64_t rounds = int_of(iso, a[5]), n = int_of(iso, a[6]);
  if (!md || n < 0 || n > (1 << 20)) return set_result(a, false, {});
  Bytes out(static_cast<size_t>(n));
  if (n == 0) return set_result(a, true, out);
  if (str_of(iso, a[0]) == "PBKDF2") {
    // OpenSSL cannot be interrupted, so the work is cut to what the rest of the CPU budget allows for.
    Runner* r = runner_of(iso);
    double cost = static_cast<double>(rounds) * (static_cast<double>(n) / EVP_MD_get_size(md) + 1) * 150;
    if (cost > static_cast<double>(r->deadline_ns.load() - cpu_ns(pthread_self()))) {
      r->timed_out = true;
      return iso->TerminateExecution();
    }
    bool ok = rounds > 0 && rounds <= INT32_MAX && PKCS5_PBKDF2_HMAC(reinterpret_cast<const char*>(k.p), static_cast<int>(k.n), salt.p, static_cast<int>(salt.n), static_cast<int>(rounds), md, static_cast<int>(n), out.data());
    return set_result(a, ok, out);
  }
  PkeyCtx x(EVP_PKEY_CTX_new_id(EVP_PKEY_HKDF, nullptr));
  size_t len = out.size();
  bool ok = x && EVP_PKEY_derive_init(x.get()) > 0 && EVP_PKEY_CTX_set_hkdf_md(x.get(), md) > 0 &&
            EVP_PKEY_CTX_set1_hkdf_salt(x.get(), salt.p, static_cast<int>(salt.n)) > 0 && EVP_PKEY_CTX_set1_hkdf_key(x.get(), k.p, static_cast<int>(k.n)) > 0 &&
            EVP_PKEY_CTX_add1_hkdf_info(x.get(), info.p, static_cast<int>(info.n)) > 0 && EVP_PKEY_derive(x.get(), out.data(), &len) > 0;
  set_result(a, ok, out);
}

// Whether the numbers of a private RSA key belong together. OpenSSL's own check also asks whether the
// factors are prime, which takes minutes for large ones and cannot be interrupted, and it uses keys
// that were read from DER without any check, also with exponents of millions of digits.
bool rsa_fits(EVP_PKEY* k) {
  const char* const names[] = {OSSL_PKEY_PARAM_RSA_N, OSSL_PKEY_PARAM_RSA_E, OSSL_PKEY_PARAM_RSA_D, OSSL_PKEY_PARAM_RSA_FACTOR1, OSSL_PKEY_PARAM_RSA_FACTOR2,
                               OSSL_PKEY_PARAM_RSA_EXPONENT1, OSSL_PKEY_PARAM_RSA_EXPONENT2, OSSL_PKEY_PARAM_RSA_COEFFICIENT1};
  std::vector<Big> v;
  for (const char* name : names) {
    BIGNUM* b = nullptr;
    bool ok = EVP_PKEY_get_bn_param(k, name, &b);
    v.emplace_back(b);
    if (!ok || BN_num_bits(b) > OPENSSL_RSA_MAX_MODULUS_BITS) return false;
  }
  BIGNUM *n = v[0].get(), *e = v[1].get(), *d = v[2].get(), *p = v[3].get(), *q = v[4].get();
  std::unique_ptr<BN_CTX, decltype(&BN_CTX_free)> c(BN_CTX_new(), BN_CTX_free);
  Big x(BN_new()), less(BN_new());
  // `d` undoes `e` for this factor, and `part` is what is left of `d`.
  auto half = [&](const BIGNUM* prime, const BIGNUM* part) {
    return BN_is_odd(prime) && BN_copy(less.get(), prime) && BN_sub_word(less.get(), 1) && BN_mod_mul(x.get(), d, e, less.get(), c.get()) && BN_is_one(x.get()) &&
           BN_nnmod(x.get(), d, less.get(), c.get()) && BN_cmp(x.get(), part) == 0;
  };
  return BN_mul(x.get(), p, q, c.get()) && BN_cmp(x.get(), n) == 0 && half(p, v[5].get()) && half(q, v[6].get()) && BN_mod_mul(x.get(), q, v[7].get(), p, c.get()) && BN_is_one(x.get());
}

Pkey key_of(const In& der, bool priv) {
  const uint8_t* p = der.p;
  EVP_PKEY* k = nullptr;
  if (priv) {
    PKCS8_PRIV_KEY_INFO* info = d2i_PKCS8_PRIV_KEY_INFO(nullptr, &p, static_cast<long>(der.n));
    if (info && p == der.p + der.n) k = EVP_PKCS82PKEY(info);
    PKCS8_PRIV_KEY_INFO_free(info);
  } else {
    k = d2i_PUBKEY(nullptr, &p, static_cast<long>(der.n));
    if (k && p != der.p + der.n) {
      EVP_PKEY_free(k);
      k = nullptr;
    }
  }
  Pkey own(k);
  if (priv && k && EVP_PKEY_is_a(k, "RSA") && !rsa_fits(k)) own.reset();
  return own;
}

Bytes der_of(EVP_PKEY* k, bool priv) {
  uint8_t* p = nullptr;
  int n = 0;
  if (priv) {
    PKCS8_PRIV_KEY_INFO* info = EVP_PKEY2PKCS8(k);
    if (info) n = i2d_PKCS8_PRIV_KEY_INFO(info, &p);
    PKCS8_PRIV_KEY_INFO_free(info);
  } else {
    n = i2d_PUBKEY(k, &p);
  }
  Bytes out(p, p + std::max(n, 0));
  OPENSSL_free(p);
  return out;
}

const char* curve_of(const std::string& name) {
  return name == "P-256" ? "P-256" : name == "P-384" ? "P-384" : name == "P-521" ? "P-521" : nullptr;
}

size_t coordinate(EVP_PKEY* k) { return (static_cast<size_t>(EVP_PKEY_get_bits(k)) + 7) / 8; }

// The search for primes takes seconds, and V8 cannot interrupt it.
int keep_searching(EVP_PKEY_CTX* x) { return static_cast<Runner*>(EVP_PKEY_CTX_get_app_data(x))->timed_out ? 0 : 1; }

// keygen(algorithm, curve | bits, public exponent) -> [public, private]
void n_keygen(const Args& a) {
  Isolate* iso = a.GetIsolate();
  std::string alg = str_of(iso, a[0]);
  In e(a, 2);
  EVP_PKEY* k = nullptr;
  if (alg == "EC") {
    if (const char* c = curve_of(str_of(iso, a[1]))) k = EVP_EC_gen(c);
  } else if (alg == "RSA") {
    Big ex(BN_bin2bn(e.p, static_cast<int>(std::min<size_t>(e.n, 64)), nullptr));
    int64_t bits = int_of(iso, a[1]);
    PkeyCtx x(EVP_PKEY_CTX_new_from_name(nullptr, "RSA", nullptr));
    if (bits >= 1024 && bits <= 4096 && EVP_PKEY_keygen_init(x.get()) > 0 && EVP_PKEY_CTX_set_rsa_keygen_bits(x.get(), static_cast<int>(bits)) > 0 &&
        EVP_PKEY_CTX_set1_rsa_keygen_pubexp(x.get(), ex.get()) > 0) {
      EVP_PKEY_CTX_set_app_data(x.get(), runner_of(iso));
      EVP_PKEY_CTX_set_cb(x.get(), keep_searching);
      (void)EVP_PKEY_generate(x.get(), &k);
    }
  } else {
    k = EVP_PKEY_Q_keygen(nullptr, nullptr, alg.c_str());
  }
  Pkey own(k);
  ERR_clear_error();
  if (!k) return a.GetReturnValue().SetNull();
  Bytes pub = der_of(k, false), priv = der_of(k, true);
  Local<ArrayBuffer> x, y;
  if (!buffer_of(iso, pub.data(), pub.size()).ToLocal(&x) || !buffer_of(iso, priv.data(), priv.size()).ToLocal(&y)) return;
  Local<Value> parts[2] = {x, y};
  a.GetReturnValue().Set(Array::New(iso, parts, 2));
}

Bytes octets(EVP_PKEY* k, const char* name) {
  size_t n = 0;
  if (!EVP_PKEY_get_octet_string_param(k, name, nullptr, 0, &n)) return {};
  Bytes out(n);
  if (n && !EVP_PKEY_get_octet_string_param(k, name, out.data(), n, &n)) return {};
  return out;
}

// keyForm(der, private, form): "kind" is what the key is, "spki" its public half, "der" the same key
// written our way, "raw" the bare public key, "secret" the bare private key, "seed" what an ML key
// grew from, "bits" the size of an RSA modulus.
void n_key_form(const Args& a) {
  Isolate* iso = a.GetIsolate();
  In der(a, 0);
  bool priv = a[1]->BooleanValue(iso);
  std::string form = str_of(iso, a[2]);
  Pkey k = key_of(der, priv);
  if (!k) return set_result(a, false, {});
  if (form == "kind") {
    std::string kind = EVP_PKEY_get0_type_name(k.get());
    if (kind == "EC") {
      char name[64] = {0};
      size_t n = 0;
      EVP_PKEY_get_group_name(k.get(), name, sizeof name, &n);
      std::string c = name;
      kind = c == "prime256v1" || c == "P-256" ? "P-256" : c == "secp384r1" || c == "P-384" ? "P-384" : c == "secp521r1" || c == "P-521" ? "P-521" : "EC";
    }
    return a.GetReturnValue().Set(v8s(iso, kind));
  }
  if (form == "bits") return a.GetReturnValue().Set(EVP_PKEY_get_bits(k.get()));
  Bytes out;
  if (form == "spki") out = der_of(k.get(), false);
  else if (form == "der") out = der_of(k.get(), priv);
  else if (form == "seed") out = octets(k.get(), "seed");
  else if (form == "secret") out = octets(k.get(), OSSL_PKEY_PARAM_PRIV_KEY);
  else if (form == "raw") out = octets(k.get(), OSSL_PKEY_PARAM_PUB_KEY);
  set_result(a, !out.empty(), out);
}

const char* const kRsaParts[] = {OSSL_PKEY_PARAM_RSA_N, OSSL_PKEY_PARAM_RSA_E, OSSL_PKEY_PARAM_RSA_D, OSSL_PKEY_PARAM_RSA_FACTOR1, OSSL_PKEY_PARAM_RSA_FACTOR2,
                                 OSSL_PKEY_PARAM_RSA_EXPONENT1, OSSL_PKEY_PARAM_RSA_EXPONENT2, OSSL_PKEY_PARAM_RSA_COEFFICIENT1};

// keyParts(der, private) -> [n, e, d, p, q, dp, dq, qi] or [x, y, d]
void n_key_parts(const Args& a) {
  Isolate* iso = a.GetIsolate();
  bool priv = a[1]->BooleanValue(iso);
  Pkey k = key_of(In(a, 0), priv);
  if (!k) return set_result(a, false, {});
  std::vector<Bytes> parts;
  auto number = [&](const char* name, size_t width) {
    BIGNUM* b = nullptr;
    if (!EVP_PKEY_get_bn_param(k.get(), name, &b)) return false;
    Big own(b);
    size_t n = width ? width : static_cast<size_t>(BN_num_bytes(b));
    Bytes out(n);
    if (BN_bn2binpad(b, out.data(), static_cast<int>(n)) < 0) return false;
    parts.push_back(std::move(out));
    return true;
  };
  bool ok = true;
  if (EVP_PKEY_is_a(k.get(), "RSA")) {
    for (int i = 0; i < (priv ? 8 : 2); i++) ok = ok && number(kRsaParts[i], 0);
  } else {
    size_t w = coordinate(k.get());
    ok = number(OSSL_PKEY_PARAM_EC_PUB_X, w) && number(OSSL_PKEY_PARAM_EC_PUB_Y, w) && (!priv || number(OSSL_PKEY_PARAM_PRIV_KEY, w));
  }
  ERR_clear_error();
  if (!ok) return a.GetReturnValue().SetNull();
  LocalVector<Value> out(iso);
  for (auto& p : parts) {
    Local<ArrayBuffer> ab;
    if (!buffer_of(iso, p.data(), p.size()).ToLocal(&ab)) return;
    out.push_back(ab);
  }
  a.GetReturnValue().Set(Array::New(iso, out.data(), out.size()));
}

// The public point of a private number on a curve, or nothing when the number is out of range.
Bytes point_of(const char* curve, const BIGNUM* d) {
  EC_GROUP* g = EC_GROUP_new_by_curve_name(EC_curve_nist2nid(curve));
  EC_POINT* p = EC_POINT_new(g);
  Bytes out;
  if (!BN_is_zero(d) && BN_cmp(d, EC_GROUP_get0_order(g)) < 0 && EC_POINT_mul(g, p, d, nullptr, nullptr, nullptr)) {
    out.resize(EC_POINT_point2oct(g, p, POINT_CONVERSION_UNCOMPRESSED, nullptr, 0, nullptr));
    EC_POINT_point2oct(g, p, POINT_CONVERSION_UNCOMPRESSED, out.data(), out.size(), nullptr);
  }
  EC_POINT_free(p);
  EC_GROUP_free(g);
  return out;
}

// keyFrom("RSA", private, n, e, d, p, q, dp, dq, qi), keyFrom(curve, private, point, d) or
// keyFrom(name, private, bytes): the private bytes of an ML key are its seed. Gives DER.
void n_key_from(const Args& a) {
  Isolate* iso = a.GetIsolate();
  std::string kind = str_of(iso, a[0]);
  bool priv = a[1]->BooleanValue(iso);
  ParamBld b(OSSL_PARAM_BLD_new());
  // The builder only points at what it is given.
  std::vector<Big> numbers;
  Bytes at;
  std::string type = kind;
  bool ok = true;
  if (kind == "RSA") {
    for (int i = 0; i < (priv ? 8 : 2); i++) {
      In part(a, 2 + i);
      if (part.n == 0 || part.n > 2048) return set_result(a, false, {});
      numbers.emplace_back(BN_bin2bn(part.p, static_cast<int>(part.n), nullptr));
      ok = ok && OSSL_PARAM_BLD_push_BN(b.get(), kRsaParts[i], numbers.back().get());
    }
  } else if (const char* c = curve_of(kind)) {
    type = "EC";
    In point(a, 2), d(a, 3);
    if (priv && (d.n == 0 || d.n > 128)) return set_result(a, false, {});
    if (priv) numbers.emplace_back(BN_bin2bn(d.p, static_cast<int>(d.n), nullptr));
    at.assign(point.p, point.p + point.n);
    // A private number alone is enough: the point follows from it.
    if (priv && !point.n) at = point_of(c, numbers.back().get());
    ok = OSSL_PARAM_BLD_push_utf8_string(b.get(), OSSL_PKEY_PARAM_GROUP_NAME, c, 0) && !at.empty() && OSSL_PARAM_BLD_push_octet_string(b.get(), OSSL_PKEY_PARAM_PUB_KEY, at.data(), at.size());
    if (priv) {
      ok = ok && OSSL_PARAM_BLD_push_BN_pad(b.get(), OSSL_PKEY_PARAM_PRIV_KEY, numbers.back().get(), kind == "P-256" ? 32 : kind == "P-384" ? 48 : 66);
    }
  } else {
    In part(a, 2);
    const char* name = !priv ? OSSL_PKEY_PARAM_PUB_KEY : kind.rfind("ML-", 0) == 0 ? "seed" : OSSL_PKEY_PARAM_PRIV_KEY;
    ok = OSSL_PARAM_BLD_push_octet_string(b.get(), name, part.p, part.n);
  }
  Params params(OSSL_PARAM_BLD_to_param(b.get()));
  PkeyCtx x(EVP_PKEY_CTX_new_from_name(nullptr, type.c_str(), nullptr));
  EVP_PKEY* k = nullptr;
  ok = ok && params && x && EVP_PKEY_fromdata_init(x.get()) > 0 && EVP_PKEY_fromdata(x.get(), &k, priv ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY, params.get()) > 0;
  Pkey own(k);
  if (ok && kind == "RSA" && priv) ok = rsa_fits(k);
  if (ok && type == "EC") {
    PkeyCtx check(EVP_PKEY_CTX_new_from_pkey(nullptr, k, nullptr));
    ok = check && (priv ? EVP_PKEY_pairwise_check(check.get()) : EVP_PKEY_public_check(check.get())) > 0;
  }
  Bytes out = ok ? der_of(k, priv) : Bytes{};
  set_result(a, !out.empty(), out);
}

// ECDSA signatures are DER in OpenSSL and two plain numbers in WebCrypto.
Bytes plain_signature(const Bytes& der, size_t w) {
  const uint8_t* p = der.data();
  ECDSA_SIG* s = d2i_ECDSA_SIG(nullptr, &p, static_cast<long>(der.size()));
  if (!s) return {};
  Bytes out(2 * w);
  BN_bn2binpad(ECDSA_SIG_get0_r(s), out.data(), static_cast<int>(w));
  BN_bn2binpad(ECDSA_SIG_get0_s(s), out.data() + w, static_cast<int>(w));
  ECDSA_SIG_free(s);
  return out;
}

Bytes der_signature(const In& sig, size_t w) {
  if (sig.n != 2 * w) return {};
  ECDSA_SIG* s = ECDSA_SIG_new();
  ECDSA_SIG_set0(s, BN_bin2bn(sig.p, static_cast<int>(w), nullptr), BN_bin2bn(sig.p + w, static_cast<int>(w), nullptr));
  uint8_t* p = nullptr;
  int n = i2d_ECDSA_SIG(s, &p);
  Bytes out(p, p + std::max(n, 0));
  OPENSSL_free(p);
  ECDSA_SIG_free(s);
  return out;
}

// Common to both: sets up `x` for a key, a hash ("" for schemes that hash themselves), and either
// PSS with a salt length (0 or more), or the context of ML-DSA.
bool prepare(EVP_MD_CTX* x, EVP_PKEY* k, const EVP_MD* md, int64_t salt, const In& context, bool signing) {
  EVP_PKEY_CTX* pc = nullptr;
  OSSL_PARAM params[2] = {OSSL_PARAM_construct_octet_string("context-string", const_cast<uint8_t*>(context.p), context.n), OSSL_PARAM_construct_end()};
  const OSSL_PARAM* use = context.given && context.n ? params : nullptr;
  const char* name = md ? EVP_MD_get0_name(md) : nullptr;
  if ((signing ? EVP_DigestSignInit_ex(x, &pc, name, nullptr, nullptr, k, use) : EVP_DigestVerifyInit_ex(x, &pc, name, nullptr, nullptr, k, use)) <= 0) return false;
  if (salt >= 0) return salt <= 1024 && EVP_PKEY_CTX_set_rsa_padding(pc, RSA_PKCS1_PSS_PADDING) > 0 && EVP_PKEY_CTX_set_rsa_pss_saltlen(pc, static_cast<int>(salt)) > 0;
  return true;
}

// sign(private key, hash, salt length or -1, context, data)
void n_sign(const Args& a) {
  Isolate* iso = a.GetIsolate();
  Pkey k = key_of(In(a, 0), true);
  In context(a, 3), d(a, 4);
  MdCtx x(EVP_MD_CTX_new());
  size_t n = 0;
  Bytes out;
  bool ok = k && prepare(x.get(), k.get(), md_of(str_of(iso, a[1])), int_of(iso, a[2]), context, true) && EVP_DigestSign(x.get(), nullptr, &n, d.p, d.n) > 0;
  if (ok) {
    out.resize(n);
    ok = EVP_DigestSign(x.get(), out.data(), &n, d.p, d.n) > 0;
    out.resize(n);
  }
  if (ok && EVP_PKEY_is_a(k.get(), "EC")) out = plain_signature(out, coordinate(k.get()));
  set_result(a, ok && !out.empty(), out);
}

// verify(public key, hash, salt length or -1, context, signature, data) -> boolean
void n_verify(const Args& a) {
  Isolate* iso = a.GetIsolate();
  Pkey k = key_of(In(a, 0), false);
  In context(a, 3), sig(a, 4), d(a, 5);
  MdCtx x(EVP_MD_CTX_new());
  Bytes s(sig.p, sig.p + sig.n);
  if (k && EVP_PKEY_is_a(k.get(), "EC")) s = der_signature(sig, coordinate(k.get()));
  bool ok = k && !s.empty() && prepare(x.get(), k.get(), md_of(str_of(iso, a[1])), int_of(iso, a[2]), context, false) && EVP_DigestVerify(x.get(), s.data(), s.size(), d.p, d.n) == 1;
  ERR_clear_error();
  a.GetReturnValue().Set(ok);
}

// rsaCrypt(encrypt, key, hash, label, data): OAEP
void n_rsa_crypt(const Args& a) {
  Isolate* iso = a.GetIsolate();
  bool enc = a[0]->BooleanValue(iso);
  Pkey k = key_of(In(a, 1), !enc);
  const EVP_MD* md = md_of(str_of(iso, a[2]));
  In label(a, 3), d(a, 4);
  PkeyCtx x(k ? EVP_PKEY_CTX_new_from_pkey(nullptr, k.get(), nullptr) : nullptr);
  bool ok = x && md && (enc ? EVP_PKEY_encrypt_init(x.get()) : EVP_PKEY_decrypt_init(x.get())) > 0 && EVP_PKEY_CTX_set_rsa_padding(x.get(), RSA_PKCS1_OAEP_PADDING) > 0 &&
            EVP_PKEY_CTX_set_rsa_oaep_md(x.get(), md) > 0 && EVP_PKEY_CTX_set_rsa_mgf1_md(x.get(), md) > 0;
  if (ok && label.n) {
    void* copy = OPENSSL_memdup(label.p, label.n);
    ok = EVP_PKEY_CTX_set0_rsa_oaep_label(x.get(), copy, static_cast<int>(label.n)) > 0;
    if (!ok) OPENSSL_free(copy);
  }
  size_t n = 0;
  auto run = enc ? EVP_PKEY_encrypt : EVP_PKEY_decrypt;
  ok = ok && run(x.get(), nullptr, &n, d.p, d.n) > 0;
  Bytes out(n);
  ok = ok && run(x.get(), out.data(), &n, d.p, d.n) > 0;
  out.resize(ok ? n : 0);
  set_result(a, ok, out);
}

// agree(private key, public key) -> shared secret
void n_agree(const Args& a) {
  Pkey k = key_of(In(a, 0), true), peer = key_of(In(a, 1), false);
  PkeyCtx x(k ? EVP_PKEY_CTX_new_from_pkey(nullptr, k.get(), nullptr) : nullptr);
  size_t n = 0;
  bool ok = x && peer && EVP_PKEY_derive_init(x.get()) > 0 && EVP_PKEY_derive_set_peer(x.get(), peer.get()) > 0 && EVP_PKEY_derive(x.get(), nullptr, &n) > 0;
  Bytes out(n);
  ok = ok && EVP_PKEY_derive(x.get(), out.data(), &n) > 0;
  set_result(a, ok, out);
}

// encapsulate(public key) -> [ciphertext, shared key]
void n_encapsulate(const Args& a) {
  Isolate* iso = a.GetIsolate();
  Pkey k = key_of(In(a, 0), false);
  PkeyCtx x(k ? EVP_PKEY_CTX_new_from_pkey(nullptr, k.get(), nullptr) : nullptr);
  size_t cn = 0, sn = 0;
  bool ok = x && EVP_PKEY_encapsulate_init(x.get(), nullptr) > 0 && EVP_PKEY_encapsulate(x.get(), nullptr, &cn, nullptr, &sn) > 0;
  Bytes c(cn), s(sn);
  ok = ok && EVP_PKEY_encapsulate(x.get(), c.data(), &cn, s.data(), &sn) > 0;
  ERR_clear_error();
  if (!ok) return a.GetReturnValue().SetNull();
  Local<ArrayBuffer> p, q;
  if (!buffer_of(iso, c.data(), cn).ToLocal(&p) || !buffer_of(iso, s.data(), sn).ToLocal(&q)) return;
  Local<Value> parts[2] = {p, q};
  a.GetReturnValue().Set(Array::New(iso, parts, 2));
}

// decapsulate(private key, ciphertext) -> shared key
void n_decapsulate(const Args& a) {
  Pkey k = key_of(In(a, 0), true);
  In c(a, 1);
  PkeyCtx x(k ? EVP_PKEY_CTX_new_from_pkey(nullptr, k.get(), nullptr) : nullptr);
  size_t n = 0;
  bool ok = x && EVP_PKEY_decapsulate_init(x.get(), nullptr) > 0 && EVP_PKEY_decapsulate(x.get(), nullptr, &n, c.p, c.n) > 0;
  Bytes out(n);
  ok = ok && EVP_PKEY_decapsulate(x.get(), out.data(), &n, c.p, c.n) > 0;
  set_result(a, ok, out);
}

// ---- Lifecycle -------------------------------------------------------------------------------

void on_reject(PromiseRejectMessage m) {
  Isolate* iso = Isolate::GetCurrent();
  Runner* r = runner_of(iso);
  auto p = m.GetPromise();
  if (m.GetEvent() == kPromiseRejectWithNoHandler) {
    if (r->rejections.size() < 1000) r->rejections.push_back({Global<Promise>(iso, p), Global<Value>(iso, m.GetValue())});
  } else if (m.GetEvent() == kPromiseHandlerAddedAfterReject) {
    std::erase_if(r->rejections, [&](const Rejection& x) { return x.promise == p; });
  }
}

void reset_run(Runner* r) {
  {
    std::lock_guard<std::mutex> l(r->inbox->mu);
    r->inbox->epoch++;
    r->inbox->items.clear();
    r->inbox->tag = 0;
  }
  for (auto& [id, f] : r->fetches) order(Order::kDrop, f);
  r->fetches.clear();
  {
    std::lock_guard<std::mutex> l(g_net_mu);
    for (auto& [id, key] : r->timers) g_timers.erase(key);
  }
  r->timers.clear();
  r->rejections.clear();
  r->out_msgs.clear();
  r->blobs.clear();
  r->modules.clear();
  r->module_names.clear();
  r->loaded.clear();
  r->coded = 0;
  r->api.Reset();
  r->ctx.Reset();
  r->bundle.reset();
  r->name.clear();
  r->deadline_ns = 0;
  r->may_import = false;
  r->clock = std::numeric_limits<double>::quiet_NaN();
  r->looked = false;
  r->queued = 0;
}

// Contexts that an isolate keeps have to leave a run the room that it may use, and an app may collect things in them.
constexpr size_t kMaxKept = 16, kMaxKeptBuffers = 16u << 20;

void keep_context(Runner* r) {
  if (r->name.empty() || r->ctx.IsEmpty() || r->relieved) return;
  // What the last full collection has left is all that is known for nothing. The older half goes, and the next one tells.
  if (r->live_heap > kMaxKeptHeap || r->alloc->used > kMaxKeptBuffers) {
    bool alone = r->kept.empty();
    r->kept.erase(r->kept.begin(), r->kept.begin() + static_cast<long>((r->kept.size() + 1) / 2));
    r->live_heap = 0;
    if (alone || r->alloc->used > kMaxKeptBuffers) return;
  }
  if (r->kept.size() == kMaxKept) r->kept.erase(r->kept.begin());
  r->kept.push_back({std::move(r->name), std::move(r->ctx), std::move(r->api), std::move(r->bundle), std::move(r->modules), std::move(r->module_names), r->coded});
}

// Names of runs and of bundles begin with their deployment.
std::string_view owner_of(std::string_view name) { return name.substr(0, name.find('/')); }

// The component in a name, which run.blood puts together: DEPLOYMENT/BUNDLE, the time of its push, the component and
// the variables, on a line each.
std::string_view component_of(std::string_view name) {
  for (int i = 0; i < 2; i++) {
    size_t at = name.find('\n');
    if (at == name.npos) return name;
    name.remove_prefix(at + 1);
  }
  return name.substr(0, name.find('\n'));
}

void take_messages(Runner* r) {
  r->out = "[";
  for (size_t i = 0; i < r->out_msgs.size(); i++) {
    if (i) r->out += ',';
    r->out += r->out_msgs[i];
  }
  r->out += ']';
  r->out_msgs.clear();
  r->queued = 0;
}

// How a run that must not continue ended, or 0.
int32_t death(Runner* r) { return r->refused ? kRefused : r->oom ? kOom : r->timed_out ? kTimeout : 0; }

// Calls one of the prelude's entry points and drains microtasks. Returns 0, or a fatal status.
int32_t call(Runner* r, const char* name, int argc, Local<Value>* argv) {
  Isolate* iso = r->iso;
  auto ctx = iso->GetCurrentContext();
  TryCatch tc(iso);
  Local<Value> fn, out;
  auto api = r->api.Get(iso);
  if (api->Get(ctx, v8s(iso, name)).ToLocal(&fn) && fn->IsFunction()) (void)fn.As<Function>()->Call(ctx, api, argc, argv).ToLocal(&out);
  if (!tc.HasCaught()) iso->PerformMicrotaskCheckpoint();
  if (int32_t bad = death(r)) return bad;
  if (tc.HasTerminated()) return kTimeout;
  if (tc.HasCaught()) {
    r->out = str_of(iso, tc.Exception());
    return kBroken;
  }
  return 0;
}

#ifdef __linux__
// A container sees its own group at the top. A service of systemd finds its group by name.
std::string own_group() {
  std::string own;
  if (FILE* f = fopen("/proc/self/cgroup", "r")) {
    char line[4096];
    if (fgets(line, sizeof line, f) && strncmp(line, "0::/", 4) == 0) own = std::string(line + 3, strcspn(line + 3, "\n"));
    fclose(f);
  }
  return own == "/" ? "" : own;
}
#endif

// What this process may use: the limit of its container or service, if it has one.
size_t machine_memory() {
  size_t all = static_cast<size_t>(sysconf(_SC_PHYS_PAGES)) * static_cast<size_t>(sysconf(_SC_PAGESIZE));
#ifdef __linux__
  for (const std::string& group : {std::string(), own_group()}) {
    FILE* f = fopen(("/sys/fs/cgroup" + group + "/memory.max").c_str(), "r");
    if (!f) continue;
    unsigned long long n = 0;
    if (fscanf(f, "%llu", &n) == 1 && n > 0) all = std::min<size_t>(all, n);
    fclose(f);
  }
#endif
  return all;
}

// Whether this process and the actions in Node.js have most of what they may use. The limits below are for JavaScript only: a push
// of a large app, metadata and search indexes come on top, and the kernel kills a node that reaches its limit.
bool tight() {
#ifdef __linux__
  static const size_t most = machine_memory();
  static std::atomic<int64_t> next{0};
  static std::atomic<bool> last{false};
  int64_t now = now_ns(), due = next;
  if (now < due || !next.compare_exchange_strong(due, now + 50000000)) return last;
  static const std::string path = "/sys/fs/cgroup" + own_group() + "/memory.stat";
  size_t used = 0;
  if (FILE* f = fopen(path.c_str(), "r")) {
    char line[128];
    unsigned long long n = 0;
    // What the page cache holds can be taken back at any time.
    while (fgets(line, sizeof line, f))
      if (sscanf(line, "anon %llu", &n) == 1 || sscanf(line, "shmem %llu", &n) == 1 || sscanf(line, "kernel %llu", &n) == 1) used += n;
    fclose(f);
  }
  bool is = used > most / 4 * 3;
  // What has been freed goes back to the system only when asked.
  static std::atomic<int64_t> trimmed{0};
  if (is && now - trimmed > 1000000000) trimmed = now, malloc_trim(0);
  return last = is;
#else
  return false;
#endif
}

// All isolates share 128 MB for native code and 4 GB for their heaps, and V8 ends the process when
// either is full. A thread inside V8 can add its isolate's limit at most, so what the many isolates
// hold that only wait has to stay well below, and on a small machine it may be a quarter of the memory.
// From `max_memory` on, no more of those begin. A tenth more, and action.blood ends one of whoever holds
// the most. An isolate dies here only when that did not help.
constexpr size_t kMaxCode = 80 << 20, kMuchCode = 32 << 20, kMaxCodeOfOne = 32 << 20, kSmall = 8 << 20;

// A quarter of the memory.
std::atomic<size_t>& quarter() {
  static std::atomic<size_t> n{machine_memory() / 4};
  return n;
}
size_t max_memory() { return std::min(size_t{1280} << 20, quarter().load()); }
std::atomic<size_t> g_code{0}, g_memory{0};

// The threads inside V8 have room of their own, so the isolates that they use again and again for what never waits
// do not count with those that do. If they did, a dozen busy threads with a large app would fill `max_memory`,
// and each run would end with a collection that forgets all compiled code. There is a limit to this too. What only
// comes back from an action gets no more than half, so that queries and mutations always find room.
constexpr size_t kMaxWarm = size_t{2560} << 20;
std::atomic<size_t> g_warm{0};

size_t max_warm() { return std::min(kMaxWarm, quarter().load()); }

void count(Runner* r, size_t code, size_t memory) {
  g_code += code - r->code;
  (r->warm ? g_warm : g_memory) += memory - r->memory;
  r->code = code;
  r->memory = memory;
}

// Makes `r` a warm isolate if there is room, or lets it count with the others.
void set_warm(Runner* r, bool warm, bool idle = false) {
  if (warm && !r->warm && g_warm + r->memory > max_warm() / (idle ? 2 : 1)) warm = false;
  if (warm == r->warm) return;
  (r->warm ? g_warm : g_memory) -= r->memory;
  r->warm = warm;
  (r->warm ? g_warm : g_memory) += r->memory;
}

// Takes stock after a visit to V8. False if this isolate has to go for the others to go on.
bool affordable(Runner* r) {
  auto stock = [r] {
    HeapStatistics all;
    r->iso->GetHeapStatistics(&all);
    HeapSpaceStatistics space;
    size_t code = 0;
    for (size_t i = 0; i < r->iso->NumberOfHeapSpaces(); i++)
      if (r->iso->GetHeapSpaceStatistics(&space, i) && strstr(space.space_name(), "code")) code += space.space_size();
    count(r, code, all.total_physical_size() + r->alloc->used + bodies_of(r));
    return code;
  };
  size_t code = stock();
  // An action may now wait for minutes. Its native code can be made again.
  if (code && g_code > kMuchCode && r->inbox->tag) {
    r->iso->LowMemoryNotification();
    code = stock();
  }
  // Most of what a busy node holds is garbage that nobody has collected: with a large app two thirds of
  // it, right after its modules have loaded. An action may now wait for minutes, and nobody comes by
  // later. So it is collected before there are too many, but not again where there is little new. That
  // takes a tenth of a second and forgets compiled code, so not before half of the room is taken.
  bool much = g_memory > max_memory() / 2 && r->memory > 4 * kSmall && r->memory > r->live / 2 * 3;
  if (!r->warm && (much || (g_memory > max_memory() && r->memory > r->live + kSmall))) {
    r->iso->LowMemoryNotification();
    code = stock();
    r->live = r->memory;
  }
  return code <= kMaxCodeOfOne && (r->warm || g_memory <= max_memory() / 5 * 6 || r->memory <= kSmall);
}

int32_t visit(Runner* r, const char* name, int64_t kind, int64_t id, const std::string& text, const std::string* bytes) {
  Isolate* iso = r->iso;
  HandleScope hs(iso);
  Context::Scope cs(r->ctx.Get(iso));
  if (int32_t bad = death(r)) return bad;
  Armed armed(r);
  t_clock = r->clock;
  r->blobs.clear();
  Local<Value> argv[4] = {Number::New(iso, static_cast<double>(kind)), Number::New(iso, static_cast<double>(id)), v8s(iso, text), Undefined(iso)};
  if (bytes) {
    Local<ArrayBuffer> ab;
    TryCatch tc(iso);
    if (!buffer_of(iso, bytes->data(), bytes->size()).ToLocal(&ab)) return r->oom = true, kOom;
    argv[3] = ab;
  }
  if (int32_t bad = call(r, name, 4, argv)) return bad;
  if (!r->rejections.empty()) {
    Local<Value> why[1] = {r->rejections[0].value.Get(iso)};
    r->rejections.clear();
    if (int32_t bad = call(r, "unhandled", 1, why)) return bad;
  }
  return 0;
}

int32_t enter(Runner* r, const char* name, int64_t kind, int64_t id, const std::string& text, const std::string* bytes) {
  int32_t st = visit(r, name, kind, id, text, bytes);
  if (!affordable(r) && !st) {
    r->oom = true;
    return kOom;
  }
  return st;
}

constexpr std::pair<const char*, FunctionCallback> kNatives[] = {
      {"post", n_post}, {"fatal", n_fatal}, {"utf8Encode", n_utf8_encode}, {"utf8Decode", n_utf8_decode}, {"utf8Valid", n_utf8_valid},
      {"legacyDecode", n_legacy_decode}, {"base64", n_base64}, {"clone", n_clone}, {"random", n_random}, {"seed", n_seed}, {"load", n_load}, {"clock", n_clock}, {"looked", n_looked}, {"temporal", n_temporal},
      {"mayImport", n_may_import}, {"map", n_map}, {"position", n_position}, {"thrown", n_thrown}, {"getContext", n_get_context},
      {"setContext", n_set_context}, {"state", n_state}, {"fetch", n_fetch}, {"fetchRead", n_fetch_read}, {"fetchWrite", n_fetch_write},
      {"fetchDrop", n_fetch_drop}, {"timer", n_timer}, {"clearTimer", n_clear_timer}, {"digest", n_digest}, {"hmac", n_hmac}, {"aes", n_aes},
      {"kdf", n_kdf}, {"keygen", n_keygen}, {"keyParts", n_key_parts}, {"keyFrom", n_key_from}, {"keyForm", n_key_form}, {"sign", n_sign}, {"verify", n_verify},
      {"rsaCrypt", n_rsa_crypt}, {"agree", n_agree}, {"encapsulate", n_encapsulate}, {"decapsulate", n_decapsulate},
};

// Compiles the prelude, which evaluates to a function, and calls it with the natives. What that
// returns are the entry points.
bool boot(Runner* r, Local<Context> ctx, std::string& why) {
  Isolate* iso = r->iso;
  auto native = Object::New(iso);
  for (auto& [name, f] : kNatives) native->Set(ctx, v8s(iso, name), Function::New(ctx, f, {}, 0, ConstructorBehavior::kThrow).ToLocalChecked()).Check();
  TryCatch tc(iso);
  Local<Value> api, argv[1] = {native};
  bool ok = run_program(ctx, g_prelude, [&](Local<Value> v) { return v->IsFunction() && v.As<Function>()->Call(ctx, Undefined(iso), 1, argv).ToLocal(&api) && api->IsObject(); });
  if (!ok) {
    auto msg = tc.Message();
    why = "runtime prelude: " + str_of(iso, tc.Exception()) + (msg.IsEmpty() ? "" : " at line " + std::to_string(msg->GetLineNumber(ctx).FromMaybe(0)));
    return false;
  }
  r->api.Reset(iso, api.As<Object>());
  return true;
}

void prepare_isolate(Runner* r);

// A heap with a context in which the prelude has run. Every run starts in a copy of that context,
// which takes a third of the time that running the prelude takes. The prelude therefore learns
// nothing about a run before `start`.
struct Snapshot {
  StartupData blob{nullptr, 0};
  std::vector<intptr_t> outside;  // The addresses in it, which differ from process to process.
};
Snapshot g_snapshot;
std::once_flag g_snapshot_once;

void take_snapshot() {
  for (auto& [name, f] : kNatives) g_snapshot.outside.push_back(reinterpret_cast<intptr_t>(f));
  g_snapshot.outside.push_back(0);
  Runner r;
  r.is_model = true;
  r.alloc = std::make_unique<Buffers>(&r);
  Isolate::CreateParams p;
  p.array_buffer_allocator = r.alloc.get();
  p.external_references = g_snapshot.outside.data();
  SnapshotCreator creator(p);
  r.iso = creator.GetIsolate();
  prepare_isolate(&r);
  std::string why;
  bool ok;
  {
    HandleScope hs(r.iso);
    creator.SetDefaultContext(Context::New(r.iso));
    auto ctx = Context::New(r.iso);
    Context::Scope cs(ctx);
    ok = boot(&r, ctx, why);
    if (ok) {
      creator.AddData(ctx, r.api.Get(r.iso));
      creator.AddContext(ctx);
    }
    r.api.Reset();
  }
  if (ok) g_snapshot.blob = creator.CreateBlob(SnapshotCreator::FunctionCodeHandling::kKeep);
}

// A new context with the prelude in it.
bool new_context(Runner* r) {
  Isolate* iso = r->iso;
  Local<Context> ctx;
  if (g_snapshot.blob.data && Context::FromSnapshot(iso, 0).ToLocal(&ctx)) {
    Local<Object> api;
    if (!ctx->GetDataFromSnapshotOnce<Object>(0).ToLocal(&api)) return false;
    r->api.Reset(iso, api);
  } else {
    ctx = Context::New(iso);
    Context::Scope cs(ctx);
    if (!boot(r, ctx, r->out)) return false;
  }
  ctx->AllowCodeGenerationFromStrings(false);
  r->ctx.Reset(iso, ctx);
  return true;
}

// `Error.stack` is written by the prelude, which knows the source maps.
MaybeLocal<Value> prepare_stack(Local<Context> ctx, Local<Value> error, Local<Array> sites) {
  Isolate* iso = Isolate::GetCurrent();
  Runner* r = runner_of(iso);
  Local<Value> f, out, argv[2] = {error, sites};
  if (r->api.IsEmpty()) return Local<Value>(String::Empty(iso));
  auto api = r->api.Get(iso);
  if (!api->Get(ctx, v8s(iso, "stack")).ToLocal(&f) || !f->IsFunction() || !f.As<Function>()->Call(ctx, api, 2, argv).ToLocal(&out)) return {};
  return out;
}

void prepare_isolate(Runner* r) {
  r->iso->SetData(0, r);
  r->iso->SetMicrotasksPolicy(MicrotasksPolicy::kExplicit);
  r->iso->SetHostImportModuleDynamicallyCallback(dynamic_import);
  r->iso->SetHostInitializeImportMetaObjectCallback(import_meta);
  r->iso->SetPrepareStackTraceCallback(prepare_stack);
  r->iso->SetPromiseRejectCallback(on_reject);
}

}  // namespace

extern "C" {

int32_t jsx_ready_fd();

// `allow_private`: fetch may reach this machine and its network. Only for development and tests.
void jsx_init(int32_t allow_private) {
  std::call_once(g_once, [&] {
    g_allow_private = allow_private != 0;
    // JavaScript sees one time zone and one language wherever the node runs.
    setenv("TZ", "UTC", 1);
    setenv("LC_ALL", "en_US.UTF-8", 1);
#ifdef __GLIBC__
    // Otherwise glibc learns from the first large value, such as the code of an app, to keep the room of all that
    // follow, for each thread by itself: a node would grow by a gigabyte.
    mallopt(M_MMAP_THRESHOLD, 512 << 10);
    mallopt(M_TRIM_THRESHOLD, 1 << 20);
#endif
    tzset();
    curl_global_init(CURL_GLOBAL_DEFAULT);
    g_multi = curl_multi_init();
    (void)!pipe(g_ready_pipe);
    for (int fd : g_ready_pipe) {
      fcntl(fd, F_SETFL, O_NONBLOCK);
      fcntl(fd, F_SETFD, FD_CLOEXEC);
    }
    // In a release it is beside this library, wherever that was unpacked. Else it is where the build found it.
    Dl_info here{};
    std::string data = dladdr(reinterpret_cast<void*>(&jsx_ready_fd), &here) && here.dli_fname ? here.dli_fname : "";
    data = data.substr(0, data.rfind('/') + 1) + "icudtl.dat";
    V8::InitializeICU(access(data.c_str(), R_OK) == 0 ? data.c_str() : ICU_DATA);
    // The last two keep code that runs a few times out of the little room there is for native code.
    V8::SetFlagsFromString("--single-threaded-gc --wasm-max-mem-pages=1024 --no-sparkplug --regexp-tier-up-ticks=50");
    g_platform = std::make_unique<Clocked>();
    V8::InitializePlatform(g_platform.get());
    V8::Initialize();
    std::thread(watchdog).detach();
    std::thread(events).detach();
  });
}

int32_t jsx_ready_fd() { return g_ready_pipe[0]; }

// Writes the tags of runs that have something to do, 8 bytes each, and returns how many.
uint64_t jsx_ready(uint8_t* dst, size_t n) {
  std::lock_guard<std::mutex> l(g_ready_mu);
  size_t k = std::min(n / 8, g_ready.size());
  memcpy(dst, g_ready.data(), k * 8);
  g_ready.erase(g_ready.begin(), g_ready.begin() + static_cast<long>(k));
  char buf[64];
  while (g_ready.empty() && read(g_ready_pipe[0], buf, sizeof buf) > 0) {
  }
  return k;
}

int32_t jsx_bundle_has(const char* id, size_t n) {
  std::lock_guard<std::mutex> l(g_bundles_mu);
  std::string key(id, n);
  auto hit = g_bundles.find(key);
  if (hit == g_bundles.end()) return 0;
  hit->second->used = now_ns();
  g_bundle_lru.remove(key);
  g_bundle_lru.push_front(key);
  return 1;
}

// Bundles that a thread is about to put.
std::unordered_set<std::string> g_bundles_coming;

int32_t jsx_bundle_claim(const char* id, size_t n) {
  if (jsx_bundle_has(id, n)) return 1;
  std::lock_guard<std::mutex> l(g_bundles_mu);
  std::string key(id, n);
  return g_bundles.count(key) ? 1 : g_bundles_coming.insert(key).second ? 0 : 2;
}

void jsx_bundle_claimed(const char* id, size_t n) {
  std::lock_guard<std::mutex> l(g_bundles_mu);
  g_bundles_coming.erase(std::string(id, n));
}

void jsx_bundle_drop(const char* id, size_t n) {
  std::shared_ptr<Bundle> old;
  {
    std::lock_guard<std::mutex> l(g_bundles_mu);
    std::string key(id, n);
    auto hit = g_bundles.find(key);
    if (hit == g_bundles.end()) return;
    old = hit->second;
    g_bundle_bytes -= old->bytes;
    g_bundle_lru.remove(key);
    g_bundles.erase(hit);
  }
#ifdef __GLIBC__
  // The end of a push. What it had copied in small pieces goes back to the system only when asked.
  bool large = old->bytes > 16u << 20;
  old.reset();
  if (large) malloc_trim(0);
#endif
}

// `pack` is repeated [u32le path_len][u32le source_len][path][source].
int32_t jsx_bundle_put(const char* id, size_t n, const uint8_t* pack, size_t len) {
  auto b = std::make_shared<Bundle>();
  b->bytes = len;
  size_t at = 0;
  while (at < len) {
    uint32_t pl, sl;
    if (len - at < 8) return -1;
    memcpy(&pl, pack + at, 4);
    memcpy(&sl, pack + at + 4, 4);
    at += 8;
    if (len - at < static_cast<size_t>(pl) + sl) return -1;
    auto m = std::make_shared<Module_>();
    std::string path(reinterpret_cast<const char*>(pack + at), pl);
    m->source.assign(reinterpret_cast<const char*>(pack + at + pl), sl);
    b->modules[path] = std::move(m);
    at += static_cast<size_t>(pl) + sl;
  }
  std::string key(id, n);
  // A push changes a few modules of a large app. The others go on with what this node has compiled of them, or all
  // threads would compile everything at once at that moment.
  std::vector<std::shared_ptr<Bundle>> earlier;
  {
    std::lock_guard<std::mutex> l(g_bundles_mu);
    for (auto& name : g_bundle_lru)
      if (owner_of(name) == owner_of(key)) earlier.push_back(g_bundles[name]);
  }
  auto same = [](const Bundle& x, const Bundle& y, const std::string& path) {
    auto i = x.modules.find(path), j = y.modules.find(path);
    if (i == x.modules.end() || j == y.modules.end()) return i == x.modules.end() && j == y.modules.end();
    return i->second == j->second || i->second->source == j->second->source;
  };
  for (auto& old : earlier)
    for (auto& [path, m] : b->modules) {
      auto was = old->modules.find(path);
      // With its map, which the module has read.
      if (was != old->modules.end() && was->second != m && same(*old, *b, path) && same(*old, *b, path + ".map")) m = was->second;
    }
  std::lock_guard<std::mutex> l(g_bundles_mu);
  if (g_bundles.count(key)) return 0;
  b->used = now_ns();
  g_bundle_lru.push_front(key);
  g_bundles[key] = b;
  g_bundle_bytes += b->bytes;
  // What a push has replaced goes when the next one comes. Otherwise a day of pushes of a large app would take a small
  // node the room in which it keeps apps loaded.
  static const size_t most = std::min(kMaxBundleBytes, machine_memory() / 8);
  int64_t stale = b->used - kStale;
  for (auto it = std::prev(g_bundle_lru.end()); it != g_bundle_lru.begin();) {
    auto old = g_bundles.find(*it);
    bool full = g_bundle_lru.size() > kMaxBundles || g_bundle_bytes > most;
    bool replaced = owner_of(*it) == owner_of(key) && old->second->used < stale;
    auto next = std::prev(it);
    if (full || replaced) {
      g_bundle_bytes -= old->second->bytes;
      g_bundles.erase(old);
      g_bundle_lru.erase(it);
    }
    it = next;
  }
  return 0;
}

int64_t jsx_new(uint64_t heap_mb) {
  std::call_once(g_snapshot_once, take_snapshot);
  auto* r = new Runner();
  r->alloc = std::make_unique<Buffers>(r);
  Isolate::CreateParams p;
  p.array_buffer_allocator = r->alloc.get();
  if (g_snapshot.blob.data) {
    p.snapshot_blob = &g_snapshot.blob;
    p.external_references = g_snapshot.outside.data();
  }
  p.constraints.ConfigureDefaultsFromHeapSize(0, heap_mb << 20);
  r->iso = Isolate::New(p);
  prepare_isolate(r);
  r->iso->AddNearHeapLimitCallback(near_heap_limit, r);
  r->iso->AddGCEpilogueCallback([](Isolate* iso, GCType, GCCallbackFlags, void* data) {
    HeapStatistics s;
    iso->GetHeapStatistics(&s);
    static_cast<Runner*>(data)->live_heap = s.used_heap_size();
  }, r, kGCTypeMarkSweepCompact);
  std::lock_guard<std::mutex> l(g_watch_mu);
  g_watched.push_back(r);
  return reinterpret_cast<int64_t>(r);
}

void jsx_free(int64_t h) {
  auto* r = reinterpret_cast<Runner*>(h);
  {
    std::lock_guard<std::mutex> l(g_watch_mu);
    std::erase(g_watched, r);
  }
  {
    Entered in(r->iso);
    reset_run(r);
    r->kept.clear();
    r->sources.clear();
  }
  r->iso->Dispose();
  set_warm(r, false);
  count(r, 0, 0);
  EVP_CIPHER_CTX_free(r->rng);
  delete r;
}

// Whether there is room for the native code of another run that may wait for long.
int32_t jsx_room() { return g_code < kMaxCode; }

// Leaves an isolate that has ended without garbage.
void sweep(Runner* r) {
  Entered in(r->iso);
  r->iso->LowMemoryNotification();
  HeapStatistics all;
  r->iso->GetHeapStatistics(&all);
  count(r, r->code, all.total_physical_size() + r->alloc->used);
  r->live = r->memory;
}

// Whether an isolate that has ended is kept: 2 if it is a warm one, 1 if there is plenty of room, and none
// when the node is short of memory: the next run is slower then, but the node lives.
// Idle ones that count with the waiting actions would take their room for ever.
int32_t jsx_keep(int64_t h) {
  auto* r = reinterpret_cast<Runner*>(h);
  if (r->relieved) return 0;
  if (tight()) {
    // Two thirds of what one with loaded apps holds is garbage. Without that it may stay: to load them again would take
    // more time, and more memory too.
    if (!r->warm || r->kept.empty() || r->memory < r->live + 2 * kSmall) return 0;
    sweep(r);
  }
  return r->warm ? 2 : g_memory < max_memory() / 4;
}

// Sets what a quarter of the memory is, and returns what it was. Only tests need this: to fill the usual room takes gigabytes.
uint64_t jsx_quarter(uint64_t n) { return quarter().exchange(n); }

// The bytes an isolate holds. Without one: 1 if those that count together hold so much that no more may
// begin, 2 if one has to go.
uint64_t jsx_held(int64_t h) { return h ? reinterpret_cast<Runner*>(h)->memory : (g_memory >= max_memory()) + (g_memory >= max_memory() / 10 * 11); }

// What an isolate has for a run called `name`: 3 if it can go on in it, 2 if its deployment has left others, 1 if another
// deployment has, and 0 if there is nothing.
int32_t jsx_kept(int64_t h, const char* name, size_t n) {
  auto* r = reinterpret_cast<Runner*>(h);
  std::string_view want(name, n);
  if (r->kept.empty()) return 0;
  for (auto& k : r->kept) if (k.name == want) return 3;
  return owner_of(r->kept[0].name) == owner_of(want) ? 2 : 1;
}

// Starts a run in a fresh context, or in the one that the last run called `name` has left. `cpu_ms` is the JavaScript CPU budget of the whole run. `tag`,
// unless 0, is what jsx_ready reports when something arrives for it.
int32_t jsx_begin(int64_t h, const char* bundle, size_t bn, const char* init, size_t in, uint64_t cpu_ms, uint64_t tag, const char* name, size_t nn) {
  auto* r = reinterpret_cast<Runner*>(h);
  Isolate* iso = r->iso;
  Entered entered(iso);
  reset_run(r);
  {
    std::lock_guard<std::mutex> l(r->inbox->mu);
    r->inbox->tag = tag;
  }
  set_warm(r, !tag);
  r->budget_ns = static_cast<int64_t>(cpu_ms) * 1000000;
  r->spent_ns = 0;
  r->timed_out = r->oom = r->refused = false;
  r->alloc->failed = 0;
  seed_rng(r, "");
  if (bn) {
    std::lock_guard<std::mutex> l(g_bundles_mu);
    auto it = g_bundles.find(std::string(bundle, bn));
    if (it == g_bundles.end()) {
      r->out = "bundle is not loaded";
      return kBroken;
    }
    r->bundle = it->second;
  }
  // One that may wait for long holds no more than its own.
  if (!r->kept.empty() && (tag || owner_of(r->kept[0].name) != owner_of({bundle, bn}))) r->kept.clear();
  auto left = std::find_if(r->kept.begin(), r->kept.end(), [&](const Kept& k) { return k.name == std::string_view(name, nn); });
  if (nn && left != r->kept.end()) {
    Kept k = std::move(*left);
    r->kept.erase(left);
    r->name = std::move(k.name);
    r->ctx = std::move(k.ctx);
    r->api = std::move(k.api);
    r->bundle = std::move(k.bundle);
    r->modules = std::move(k.modules);
    r->module_names = std::move(k.module_names);
    r->coded = k.coded;
    return enter(r, "again", 0, 0, std::string(init, in), nullptr);
  }
  r->name.assign(name, nn);
  // After a push all threads load the new code at once. What an isolate has of the old goes first: nobody asks for it any
  // more, and with both of them the kernel killed nodes that were busy at that moment.
  if (nn && std::erase_if(r->kept, [&](const Kept& k) { return component_of(k.name) == component_of(r->name); })) {
    iso->LowMemoryNotification();
    r->live_heap = 0;
  }
  {
    HandleScope hs(iso);
    if (!new_context(r)) return kBroken;
  }
  // Loading a large app takes 100 MB, two thirds of it garbage. After a push all threads do it at once, for its scheduled
  // functions. When memory is short they take turns, and clean up. Not for ever, as what one loads may be slow.
  static std::timed_mutex turn;
  std::unique_lock<std::timed_mutex> mine(turn, std::defer_lock);
  bool careful = tight();
  if (careful) (void)mine.try_lock_for(std::chrono::seconds(2));
  int32_t st = enter(r, "start", 0, 0, std::string(init, in), nullptr);
  if (careful && r->memory > 4 * kSmall && !death(r)) iso->LowMemoryNotification();
  return st;
}

// Hands the run an event from Blood: a reply, or a piece of the request it answers.
int32_t jsx_event(int64_t h, int32_t kind, int64_t id, const char* text, size_t n, const uint8_t* bytes, size_t bn) {
  auto* r = reinterpret_cast<Runner*>(h);
  Entered entered(r->iso);
  if (r->ctx.IsEmpty() || r->api.IsEmpty()) return kBroken;
  std::string b(reinterpret_cast<const char*>(bytes), bn);
  return enter(r, "event", kind, id, std::string(text, n), kind == kInput || bn ? &b : nullptr);
}

int32_t jsx_pump(int64_t h) {
  auto* r = reinterpret_cast<Runner*>(h);
  for (;;) {
    if (!r->out_msgs.empty()) {
      take_messages(r);
      return kMessages;
    }
    Item item;
    {
      std::lock_guard<std::mutex> l(r->inbox->mu);
      if (r->inbox->items.empty()) return r->fetches.empty() && r->timers.empty() ? kIdle : kWaiting;
      item = std::move(r->inbox->items.front());
      r->inbox->items.pop_front();
    }
    // A timer that was cancelled after it fired is forgotten.
    if (item.kind == kTimer && !r->timers.erase(item.id)) continue;
    Entered entered(r->iso);
    if (r->ctx.IsEmpty() || r->api.IsEmpty()) return kBroken;
    if (int32_t bad = enter(r, "event", item.kind, item.id, item.text, item.kind == kBody ? &item.bytes : nullptr)) return bad;
  }
}

void jsx_loaded(int64_t h) {
  auto* r = reinterpret_cast<Runner*>(h);
  r->out = r->loaded;
}

// Cancels whatever the run left in flight, and drops the context unless the run was called something and went well.
void jsx_end(int64_t h, int32_t well) {
  auto* r = reinterpret_cast<Runner*>(h);
  Entered entered(r->iso);
  if (!death(r)) {
    keep_code(r);
    if (well) keep_context(r);
  }
  reset_run(r);
  if (!r->warm) set_warm(r, true, true);
}

// The CPU time that the run has used so far, in nanoseconds: what its budget is about.
uint64_t jsx_spent(int64_t h) { return static_cast<uint64_t>(std::max<int64_t>(reinterpret_cast<Runner*>(h)->spent_ns, 0)); }

uint64_t jsx_out_len(int64_t h) { return reinterpret_cast<Runner*>(h)->out.size(); }

void jsx_out_copy(int64_t h, uint8_t* dst, size_t n) {
  auto* r = reinterpret_cast<Runner*>(h);
  memcpy(dst, r->out.data(), std::min(n, r->out.size()));
  std::string().swap(r->out);
}

// Bytes that came with a message. They are there until the run continues.
uint64_t jsx_blob_len(int64_t h, uint64_t i) {
  auto* r = reinterpret_cast<Runner*>(h);
  return i < r->blobs.size() ? r->blobs[i].size() : 0;
}

void jsx_blob_copy(int64_t h, uint64_t i, uint8_t* dst, size_t n) {
  auto* r = reinterpret_cast<Runner*>(h);
  if (i < r->blobs.size()) memcpy(dst, r->blobs[i].data(), std::min(n, r->blobs[i].size()));
}

// The isolates that wait for a run, for all threads of a node. If each thread had its own, a large app would be loaded once
// for each of them, although only as many run at a time as there are processors. That did not fit, and was loaded again and
// again. The one that has ended last is at the back.
struct Idle {
  std::mutex mu;
  std::vector<int64_t> all;
};

// There is one for each node, and it lives as long.
int64_t jsx_pool() { return reinterpret_cast<int64_t>(new Idle); }

// An isolate for a run called `name`: the one that has its modules already, or else one where they may stay, or 0 if there
// should be another one. A run without a name leaves those alone that have something to lose.
int64_t jsx_take(int64_t pool, const char* name, size_t n) {
  auto* p = reinterpret_cast<Idle*>(pool);
  std::lock_guard<std::mutex> l(p->mu);
  size_t best = p->all.size();
  for (size_t i = p->all.size(); i-- > 0;) {
    int32_t kept = jsx_kept(p->all[i], name, n);
    if (kept == 3) {
      best = i;
      break;
    }
    if (best == p->all.size() && (kept == 0 || (kept == 2 && n))) best = i;
  }
  if (best == p->all.size()) {
    if (p->all.empty() || g_warm < max_warm()) return 0;
    // All belong to others, and there is no room for more: the one that has waited longest.
    best = 0;
  }
  int64_t h = p->all[best];
  p->all.erase(p->all.begin() + static_cast<long>(best));
  return h;
}

// Makes room for an isolate with loaded apps that has just been used. First its garbage goes, also when it is a warm one: a few
// that are full of garbage would take the room of all. Then the isolates go that nobody has needed for longest. Without this
// it would be freed itself, and those that nobody needs would stay.
void make_room(Idle* p, Runner* r) {
  if (r->kept.empty() || r->relieved) return;
  if ((!r->warm || g_warm > max_warm()) && r->memory >= r->live + 2 * kSmall && r->memory > r->live / 2 * 3) sweep(r);
  if (r->memory > max_warm()) return;
  set_warm(r, true);
  while (!r->warm || !jsx_room()) {
    int64_t old;
    {
      std::lock_guard<std::mutex> l(p->mu);
      if (p->all.empty()) return;
      old = p->all.front();
      p->all.erase(p->all.begin());
    }
    jsx_free(old);
    set_warm(r, true);
  }
}

// Ends the run and takes its isolate back, or frees it if it died of a timeout or a full heap, or if there is no room.
// `well`: the run may leave what it has loaded to the next one with its name.
void jsx_give(int64_t pool, int64_t h, int32_t healthy, int32_t well) {
  jsx_end(h, well);
  auto* p = reinterpret_cast<Idle*>(pool);
  if (healthy) make_room(p, reinterpret_cast<Runner*>(h));
  int32_t keep = healthy && jsx_room() ? jsx_keep(h) : 0;
  if (!keep) return jsx_free(h);
  std::lock_guard<std::mutex> l(p->mu);
  // Warm ones go to the back. Any other would be used in their place, and lose its compiled code each time.
  p->all.insert(keep == 2 ? p->all.end() : p->all.begin(), h);
}

// Frees all that wait, and tells how many.
uint64_t jsx_drain(int64_t pool) {
  auto* p = reinterpret_cast<Idle*>(pool);
  std::vector<int64_t> all;
  {
    std::lock_guard<std::mutex> l(p->mu);
    all.swap(p->all);
  }
  for (int64_t h : all) jsx_free(h);
  return all.size();
}

uint64_t jsx_wrappers_len() { return sizeof kWrappersText; }

void jsx_wrappers_copy(uint8_t* dst, size_t n) { memcpy(dst, kWrappersText, std::min(n, sizeof kWrappersText)); }

// Becomes the installer, which this binary carries, so that it brings the newest version or the one named. Returns
// only when that fails.
void jsx_upgrade(const uint8_t* version, size_t n) {
  setenv("OPENCVX_VERSION", std::string(reinterpret_cast<const char*>(version), n).c_str(), 1);
  execl("/bin/sh", "sh", "-c", kInstallText, "opencvx", nullptr);
}

uint64_t jsx_schema_len() { return sizeof kSchemaText; }

void jsx_schema_copy(uint8_t* dst, size_t n) { memcpy(dst, kSchemaText, std::min(n, sizeof kSchemaText)); }

}  // extern "C"

#include "files.cpp"
#include "auth.cpp"
#include "node.cpp"
#include "dns.cpp"
