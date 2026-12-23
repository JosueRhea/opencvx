// V8 embedding for blod. A small C ABI driven by Blood with a step protocol:
//
//   jsx_begin(h, init)    fresh context, runs the runtime prelude, hands it `init`
//   jsx_pump(h, wait_ms)  runs JS until it posts messages, finishes, dies or times out
//   jsx_feed(h, reply)    answers posted messages
//
// JS never calls into Blood. It posts a message, and Blood feeds the reply, so database logic,
// transactions and policy all stay on the Blood side of the line.
//
// Fetches and timers run here because they must overlap while the owning thread is parked.
#include <curl/curl.h>
#include <libplatform/libplatform.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <v8.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <list>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

using namespace v8;
using Clock = std::chrono::steady_clock;

namespace {

std::unique_ptr<Platform> g_platform;
std::once_flag g_once;

// ---- Bundles ---------------------------------------------------------------------------------
// A bundle is one immutable set of modules, keyed by content hash and shared by every isolate.

struct Module_ {
  std::string source;
  std::mutex mu;
  std::shared_ptr<std::vector<uint8_t>> cache;
};

struct Bundle {
  std::unordered_map<std::string, std::unique_ptr<Module_>> modules;
};

std::mutex g_bundles_mu;
std::unordered_map<std::string, std::shared_ptr<Bundle>> g_bundles;
std::list<std::string> g_bundle_lru;
constexpr size_t kMaxBundles = 256;

// Blood cannot embed files, so the two texts the binary carries live here.
constexpr char kPreludeText[] = {
#embed "../runtime/prelude.js"
};
constexpr char kSchemaText[] = {
#embed "../sql/schema.sql"
};

std::string g_prelude;
std::shared_ptr<std::vector<uint8_t>> g_prelude_cache;
std::mutex g_prelude_mu;

// ---- Isolates --------------------------------------------------------------------------------

enum Status : int32_t {
  kIdle = 0,      // nothing pending: the run is stuck waiting on something that will never come
  kMessages = 1,  // jsx_out holds a JSON array of messages
  kTimeout = 2,   // CPU budget exceeded
  kOom = 3,       // heap limit
  kWaiting = 4,   // wait_ms passed while fetches or timers are still in flight
  kBroken = 5,    // the prelude itself threw; jsx_out holds the message
};

struct Inbox {
  std::mutex mu;
  std::condition_variable cv;
  std::deque<std::string> items;
  uint64_t epoch = 0;
};

struct Timer {
  Clock::time_point at;
  int64_t id;
};

struct Runner {
  Isolate* iso = nullptr;
  std::unique_ptr<ArrayBuffer::Allocator> alloc;
  Global<Context> ctx;
  std::shared_ptr<Bundle> bundle;
  std::unordered_map<std::string, Global<Module>> modules;
  std::unordered_multimap<int, std::string> module_names;
  std::vector<std::string> out_msgs;
  std::string out;
  std::shared_ptr<Inbox> inbox = std::make_shared<Inbox>();
  std::atomic<int> inflight{0};
  std::shared_ptr<std::atomic<bool>> abort = std::make_shared<std::atomic<bool>>(false);
  std::vector<Timer> timers;
  // CPU accounting: only time spent inside V8 counts against the budget.
  std::atomic<int64_t> deadline_ns{0};
  int64_t budget_ns = 0;
  std::atomic<bool> timed_out{false};
  std::atomic<bool> oom{false};
};

int64_t now_ns() {
  return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch()).count();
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
      if (d != 0 && now > d && !r->timed_out.exchange(true)) r->iso->TerminateExecution();
    }
  }
}

struct Armed {
  Runner* r;
  int64_t start;
  explicit Armed(Runner* r) : r(r), start(now_ns()) { r->deadline_ns = start + std::max<int64_t>(r->budget_ns, 1); }
  ~Armed() {
    r->deadline_ns = 0;
    r->budget_ns -= now_ns() - start;
  }
};

size_t near_heap_limit(void* data, size_t current, size_t initial) {
  auto* r = static_cast<Runner*>(data);
  r->oom = true;
  r->iso->TerminateExecution();
  // Room to unwind. The isolate is thrown away afterwards.
  return current + 64 * 1024 * 1024;
}

std::string str_of(Isolate* iso, Local<Value> v) {
  String::Utf8Value s(iso, v);
  return *s ? std::string(*s, s.length()) : std::string();
}

Local<String> v8s(Isolate* iso, const std::string& s) {
  return String::NewFromUtf8(iso, s.data(), NewStringType::kNormal, static_cast<int>(s.size())).ToLocalChecked();
}

void throw_type(Isolate* iso, const char* msg) { iso->ThrowException(Exception::TypeError(v8s(iso, msg))); }

Runner* runner_of(Isolate* iso) { return static_cast<Runner*>(iso->GetData(0)); }

void json_escape(std::string& out, const std::string& s) {
  static const char* hex = "0123456789abcdef";
  out.push_back('"');
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          out += "\\u00";
          out.push_back(hex[c >> 4]);
          out.push_back(hex[c & 15]);
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  out.push_back('"');
}

// ---- Module loading --------------------------------------------------------------------------

std::string normalize(const std::string& base, const std::string& spec) {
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

MaybeLocal<Module> load_module(Local<Context> ctx, const std::string& path);

MaybeLocal<Module> resolve(Local<Context> ctx, Local<String> spec, Local<FixedArray>, Local<Module> referrer) {
  Isolate* iso = Isolate::GetCurrent();
  Runner* r = runner_of(iso);
  std::string base;
  auto range = r->module_names.equal_range(referrer->GetIdentityHash());
  for (auto it = range.first; it != range.second; ++it) {
    auto m = r->modules.find(it->second);
    if (m != r->modules.end() && m->second.Get(iso) == referrer) base = it->second;
  }
  return load_module(ctx, normalize(base, str_of(iso, spec)));
}

MaybeLocal<Module> load_module(Local<Context> ctx, const std::string& path) {
  Isolate* iso = Isolate::GetCurrent();
  Runner* r = runner_of(iso);
  auto hit = r->modules.find(path);
  if (hit != r->modules.end()) return hit->second.Get(iso);
  Module_* mod = nullptr;
  if (r->bundle) {
    auto it = r->bundle->modules.find(path);
    if (it == r->bundle->modules.end()) it = r->bundle->modules.find(path + ".js");
    if (it != r->bundle->modules.end()) mod = it->second.get();
  }
  if (!mod) {
    iso->ThrowException(Exception::Error(v8s(iso, "Couldn't find JavaScript module '" + path + "'")));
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
    ScriptCompiler::Source src(v8s(iso, mod->source), origin,
                               new ScriptCompiler::CachedData(cache->data(), static_cast<int>(cache->size())));
    if (!ScriptCompiler::CompileModule(iso, &src, ScriptCompiler::kConsumeCodeCache).ToLocal(&m)) return {};
  } else {
    ScriptCompiler::Source src(v8s(iso, mod->source), origin);
    if (!ScriptCompiler::CompileModule(iso, &src).ToLocal(&m)) return {};
    std::unique_ptr<ScriptCompiler::CachedData> data(ScriptCompiler::CreateCodeCache(m->GetUnboundModuleScript()));
    if (data) {
      std::lock_guard<std::mutex> l(mod->mu);
      mod->cache = std::make_shared<std::vector<uint8_t>>(data->data, data->data + data->length);
    }
  }
  r->modules.emplace(path, Global<Module>(iso, m));
  r->module_names.emplace(m->GetIdentityHash(), path);
  return m;
}

MaybeLocal<Promise> dynamic_import(Local<Context> ctx, Local<Data>, Local<Value> referrer, Local<String> spec,
                                   Local<FixedArray>) {
  Isolate* iso = Isolate::GetCurrent();
  EscapableHandleScope hs(iso);
  Local<Promise::Resolver> res;
  if (!Promise::Resolver::New(ctx).ToLocal(&res)) return {};
  TryCatch tc(iso);
  std::string path = normalize(str_of(iso, referrer), str_of(iso, spec));
  Local<Module> m;
  Local<Value> done;
  if (!load_module(ctx, path).ToLocal(&m) || m->InstantiateModule(ctx, resolve).IsNothing() ||
      !m->Evaluate(ctx).ToLocal(&done)) {
    if (tc.HasTerminated()) return {};
    (void)res->Reject(ctx, tc.Exception());
    return hs.Escape(res->GetPromise());
  }
  // Evaluate returns a promise (top-level await); settle with the namespace once it does.
  auto ns_of = [](const FunctionCallbackInfo<Value>& a) { a.GetReturnValue().Set(a.Data().As<Value>()); };
  Local<Function> f;
  if (!Function::New(ctx, ns_of, m->GetModuleNamespace()).ToLocal(&f)) return {};
  Local<Promise> chained;
  if (!done.As<Promise>()->Then(ctx, f).ToLocal(&chained)) return {};
  return hs.Escape(chained);
}

// ---- Natives exposed to the prelude as `__native` ---------------------------------------------

void n_post(const FunctionCallbackInfo<Value>& a) {
  runner_of(a.GetIsolate())->out_msgs.push_back(str_of(a.GetIsolate(), a[0]));
}

void n_utf8_encode(const FunctionCallbackInfo<Value>& a) {
  Isolate* iso = a.GetIsolate();
  String::Utf8Value s(iso, a[0]);
  size_t n = *s ? s.length() : 0;
  auto ab = ArrayBuffer::New(iso, n);
  if (n) memcpy(ab->Data(), *s, n);
  a.GetReturnValue().Set(Uint8Array::New(ab, 0, n));
}

bool bytes_of(Local<Value> v, const uint8_t** p, size_t* n) {
  static const uint8_t empty = 0;
  if (v->IsArrayBufferView()) {
    auto view = v.As<ArrayBufferView>();
    *p = static_cast<const uint8_t*>(view->GetBuffer().As<ArrayBuffer>()->Data()) + view->ByteOffset();
    *n = view->ByteLength();
  } else if (v->IsArrayBuffer()) {
    auto ab = v.As<ArrayBuffer>();
    *p = static_cast<const uint8_t*>(ab->Data());
    *n = ab->ByteLength();
  } else {
    return false;
  }
  if (*n == 0) *p = &empty;
  return true;
}

void n_utf8_decode(const FunctionCallbackInfo<Value>& a) {
  const uint8_t* p;
  size_t n;
  if (!bytes_of(a[0], &p, &n)) return throw_type(a.GetIsolate(), "expected bytes");
  Local<String> s;
  if (String::NewFromUtf8(a.GetIsolate(), reinterpret_cast<const char*>(p), NewStringType::kNormal, static_cast<int>(n))
          .ToLocal(&s))
    a.GetReturnValue().Set(s);
}

void n_random(const FunctionCallbackInfo<Value>& a) {
  const uint8_t* p;
  size_t n;
  if (!bytes_of(a[0], &p, &n)) return throw_type(a.GetIsolate(), "expected bytes");
  if (n && RAND_bytes(const_cast<uint8_t*>(p), static_cast<int>(n)) != 1) return throw_type(a.GetIsolate(), "no entropy");
}

struct CloneDelegate : ValueSerializer::Delegate {
  Isolate* iso;
  explicit CloneDelegate(Isolate* i) : iso(i) {}
  void ThrowDataCloneError(Local<String> message) override { iso->ThrowException(Exception::Error(message)); }
};

void n_clone(const FunctionCallbackInfo<Value>& a) {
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

const EVP_MD* md_of(const std::string& name) {
  if (name == "SHA-1") return EVP_sha1();
  if (name == "SHA-256") return EVP_sha256();
  if (name == "SHA-384") return EVP_sha384();
  if (name == "SHA-512") return EVP_sha512();
  if (name == "MD5") return EVP_md5();
  return nullptr;
}

void set_bytes(const FunctionCallbackInfo<Value>& a, const uint8_t* p, size_t n) {
  auto ab = ArrayBuffer::New(a.GetIsolate(), n);
  if (n) memcpy(ab->Data(), p, n);
  a.GetReturnValue().Set(ab);
}

void n_digest(const FunctionCallbackInfo<Value>& a) {
  Isolate* iso = a.GetIsolate();
  const EVP_MD* md = md_of(str_of(iso, a[0]));
  const uint8_t* p;
  size_t n;
  if (!md || !bytes_of(a[1], &p, &n)) return throw_type(iso, "unsupported digest");
  uint8_t buf[EVP_MAX_MD_SIZE];
  unsigned len = 0;
  EVP_Digest(p, n, buf, &len, md, nullptr);
  set_bytes(a, buf, len);
}

void n_hmac(const FunctionCallbackInfo<Value>& a) {
  Isolate* iso = a.GetIsolate();
  std::string name = str_of(iso, a[0]);
  const EVP_MD* md = md_of(name);
  const uint8_t *k, *p;
  size_t kn, n;
  if (!md || !bytes_of(a[1], &k, &kn) || !bytes_of(a[2], &p, &n)) return throw_type(iso, "unsupported HMAC");
  uint8_t buf[EVP_MAX_MD_SIZE];
  size_t len = 0;
  if (!EVP_Q_mac(nullptr, "HMAC", nullptr, EVP_MD_get0_name(md), nullptr, k, kn, p, n, buf, sizeof buf, &len))
    return throw_type(iso, "HMAC failed");
  set_bytes(a, buf, len);
}

// __native.aesGcm(encrypt, key, iv, data, aad): the tag is appended, as WebCrypto does.
void n_aes_gcm(const FunctionCallbackInfo<Value>& a) {
  Isolate* iso = a.GetIsolate();
  bool enc = a[0]->BooleanValue(iso);
  const uint8_t *k, *iv, *p, *aad;
  size_t kn, ivn, n, an;
  if (!bytes_of(a[1], &k, &kn) || !bytes_of(a[2], &iv, &ivn) || !bytes_of(a[3], &p, &n) || !bytes_of(a[4], &aad, &an))
    return throw_type(iso, "expected bytes");
  const EVP_CIPHER* c = kn == 16 ? EVP_aes_128_gcm() : kn == 24 ? EVP_aes_192_gcm() : kn == 32 ? EVP_aes_256_gcm() : nullptr;
  if (!c || (!enc && n < 16)) return throw_type(iso, "bad AES-GCM input");
  size_t body = enc ? n : n - 16;
  std::vector<uint8_t> out(body + 32);
  std::unique_ptr<EVP_CIPHER_CTX, decltype(&EVP_CIPHER_CTX_free)> x(EVP_CIPHER_CTX_new(), EVP_CIPHER_CTX_free);
  int len = 0, fin = 0;
  bool ok = EVP_CipherInit_ex(x.get(), c, nullptr, nullptr, nullptr, enc) &&
            EVP_CIPHER_CTX_ctrl(x.get(), EVP_CTRL_AEAD_SET_IVLEN, static_cast<int>(ivn), nullptr) &&
            EVP_CipherInit_ex(x.get(), nullptr, nullptr, k, iv, enc);
  if (ok && !enc) ok = EVP_CIPHER_CTX_ctrl(x.get(), EVP_CTRL_AEAD_SET_TAG, 16, const_cast<uint8_t*>(p + body));
  if (ok && an) ok = EVP_CipherUpdate(x.get(), nullptr, &len, aad, static_cast<int>(an));
  len = 0;
  if (ok && body) ok = EVP_CipherUpdate(x.get(), out.data(), &len, p, static_cast<int>(body));
  if (ok) ok = EVP_CipherFinal_ex(x.get(), out.data() + len, &fin);
  size_t total = static_cast<size_t>(len + fin);
  if (ok && enc) {
    ok = EVP_CIPHER_CTX_ctrl(x.get(), EVP_CTRL_AEAD_GET_TAG, 16, out.data() + total);
    total += 16;
  }
  if (!ok) return throw_type(iso, "The operation failed for an operation-specific reason");
  set_bytes(a, out.data(), total);
}

// ---- fetch and timers ------------------------------------------------------------------------

void deliver(const std::shared_ptr<Inbox>& box, uint64_t epoch, std::string msg) {
  std::lock_guard<std::mutex> l(box->mu);
  if (box->epoch != epoch) return;  // the run that asked is gone
  box->items.push_back(std::move(msg));
  box->cv.notify_all();
}

const char* kB64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
std::string b64(const std::string& in) {
  std::string out;
  out.reserve((in.size() + 2) / 3 * 4);
  size_t i = 0;
  for (; i + 2 < in.size(); i += 3) {
    uint32_t v = (uint8_t)in[i] << 16 | (uint8_t)in[i + 1] << 8 | (uint8_t)in[i + 2];
    out += kB64[v >> 18];
    out += kB64[v >> 12 & 63];
    out += kB64[v >> 6 & 63];
    out += kB64[v & 63];
  }
  if (i < in.size()) {
    uint32_t v = (uint8_t)in[i] << 16 | (i + 1 < in.size() ? (uint8_t)in[i + 1] << 8 : 0);
    out += kB64[v >> 18];
    out += kB64[v >> 12 & 63];
    out += i + 1 < in.size() ? kB64[v >> 6 & 63] : '=';
    out += '=';
  }
  return out;
}

struct Fetch {
  int64_t id;
  std::string method, url, body, redirect;
  std::vector<std::string> headers;
  std::string resp, final_url;
  std::vector<std::pair<std::string, std::string>> resp_headers;
  std::string status_text;
  bool too_big = false;
  std::shared_ptr<std::atomic<bool>> abort;
};

constexpr size_t kMaxFetchBody = 64u << 20;

size_t on_body(char* p, size_t s, size_t n, void* u) {
  auto* f = static_cast<Fetch*>(u);
  if (f->resp.size() + s * n > kMaxFetchBody) {
    f->too_big = true;
    return 0;
  }
  f->resp.append(p, s * n);
  return s * n;
}

size_t on_header(char* p, size_t s, size_t n, void* u) {
  auto* f = static_cast<Fetch*>(u);
  std::string line(p, s * n);
  while (!line.empty() && (line.back() == '\n' || line.back() == '\r')) line.pop_back();
  if (line.rfind("HTTP/", 0) == 0) {  // a new response (redirect hop or 1xx): start over
    f->resp_headers.clear();
    size_t a = line.find(' ');
    size_t b = a == std::string::npos ? a : line.find(' ', a + 1);
    f->status_text = b == std::string::npos ? "" : line.substr(b + 1);
  } else if (size_t c = line.find(':'); c != std::string::npos) {
    size_t v = line.find_first_not_of(" \t", c + 1);
    f->resp_headers.emplace_back(line.substr(0, c), v == std::string::npos ? "" : line.substr(v));
  }
  return s * n;
}

int on_progress(void* u, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
  return static_cast<Fetch*>(u)->abort->load() ? 1 : 0;
}

void run_fetch(std::unique_ptr<Fetch> f, std::shared_ptr<Inbox> box, uint64_t epoch) {
  CURL* c = curl_easy_init();
  curl_slist* hs = nullptr;
  for (auto& h : f->headers) hs = curl_slist_append(hs, h.c_str());
  hs = curl_slist_append(hs, "Expect:");
  char err[CURL_ERROR_SIZE] = {0};
  curl_easy_setopt(c, CURLOPT_URL, f->url.c_str());
  curl_easy_setopt(c, CURLOPT_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(c, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(c, CURLOPT_CUSTOMREQUEST, f->method.c_str());
  curl_easy_setopt(c, CURLOPT_HTTPHEADER, hs);
  if (!f->body.empty() || f->method == "POST" || f->method == "PUT" || f->method == "PATCH") {
    curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(f->body.size()));
    curl_easy_setopt(c, CURLOPT_POSTFIELDS, f->body.data());
  }
  if (f->method == "HEAD") curl_easy_setopt(c, CURLOPT_NOBODY, 1L);
  curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, f->redirect == "follow" ? 1L : 0L);
  curl_easy_setopt(c, CURLOPT_MAXREDIRS, 20L);
  curl_easy_setopt(c, CURLOPT_ACCEPT_ENCODING, "");
  curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT, 20L);
  curl_easy_setopt(c, CURLOPT_TIMEOUT, 600L);
  curl_easy_setopt(c, CURLOPT_ERRORBUFFER, err);
  curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, on_body);
  curl_easy_setopt(c, CURLOPT_WRITEDATA, f.get());
  curl_easy_setopt(c, CURLOPT_HEADERFUNCTION, on_header);
  curl_easy_setopt(c, CURLOPT_HEADERDATA, f.get());
  curl_easy_setopt(c, CURLOPT_NOPROGRESS, 0L);
  curl_easy_setopt(c, CURLOPT_XFERINFOFUNCTION, on_progress);
  curl_easy_setopt(c, CURLOPT_XFERINFODATA, f.get());
  CURLcode rc = curl_easy_perform(c);
  std::string m = "{\"id\":" + std::to_string(f->id);
  if (rc != CURLE_OK) {
    m += ",\"error\":";
    json_escape(m, f->too_big ? "Response body is larger than 64 MiB" : err[0] ? err : curl_easy_strerror(rc));
  } else {
    long status = 0;
    char* eff = nullptr;
    long hops = 0;
    curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &status);
    curl_easy_getinfo(c, CURLINFO_EFFECTIVE_URL, &eff);
    curl_easy_getinfo(c, CURLINFO_REDIRECT_COUNT, &hops);
    m += ",\"ok\":{\"status\":" + std::to_string(status) + ",\"redirected\":" + (hops ? "true" : "false") + ",\"url\":";
    json_escape(m, eff ? eff : "");
    m += ",\"statusText\":";
    json_escape(m, f->status_text);
    m += ",\"headers\":[";
    bool first = true;
    for (auto& [k, v] : f->resp_headers) {
      if (!first) m += ',';
      first = false;
      m += '[';
      json_escape(m, k);
      m += ',';
      json_escape(m, v);
      m += ']';
    }
    m += "],\"body\":\"" + b64(f->resp) + "\"}";
  }
  m += "}";
  curl_slist_free_all(hs);
  curl_easy_cleanup(c);
  deliver(box, epoch, std::move(m));
}

// __native.fetch(id, method, url, ["Name: value"], bodyBytes, redirect)
void n_fetch(const FunctionCallbackInfo<Value>& a) {
  Isolate* iso = a.GetIsolate();
  auto ctx = iso->GetCurrentContext();
  Runner* r = runner_of(iso);
  if (r->inflight.load() >= 256) return throw_type(iso, "Too many concurrent fetches");
  auto f = std::make_unique<Fetch>();
  f->id = a[0]->IntegerValue(ctx).FromMaybe(0);
  f->method = str_of(iso, a[1]);
  f->url = str_of(iso, a[2]);
  auto hs = a[3].As<Array>();
  for (uint32_t i = 0; i < hs->Length(); i++) {
    Local<Value> h;
    if (!hs->Get(ctx, i).ToLocal(&h)) return;
    f->headers.push_back(str_of(iso, h));
  }
  const uint8_t* p;
  size_t n;
  if (bytes_of(a[4], &p, &n)) f->body.assign(reinterpret_cast<const char*>(p), n);
  f->redirect = str_of(iso, a[5]);
  f->abort = r->abort;
  r->inflight++;
  uint64_t epoch;
  {
    std::lock_guard<std::mutex> l(r->inbox->mu);
    epoch = r->inbox->epoch;
  }
  std::thread(run_fetch, std::move(f), r->inbox, epoch).detach();
}

void n_timer(const FunctionCallbackInfo<Value>& a) {
  auto ctx = a.GetIsolate()->GetCurrentContext();
  double ms = a[1]->NumberValue(ctx).FromMaybe(0);
  if (!(ms > 0)) ms = 0;
  if (ms > 2147483647.0) ms = 2147483647.0;
  runner_of(a.GetIsolate())
      ->timers.push_back({Clock::now() + std::chrono::microseconds(static_cast<int64_t>(ms * 1000)),
                          a[0]->IntegerValue(ctx).FromMaybe(0)});
}

void n_clear_timer(const FunctionCallbackInfo<Value>& a) {
  auto& ts = runner_of(a.GetIsolate())->timers;
  int64_t id = a[0]->IntegerValue(a.GetIsolate()->GetCurrentContext()).FromMaybe(0);
  std::erase_if(ts, [&](const Timer& t) { return t.id == id; });
}

// ---- Lifecycle -------------------------------------------------------------------------------

void reset_run(Runner* r) {
  r->abort->store(true);
  r->abort = std::make_shared<std::atomic<bool>>(false);
  {
    std::lock_guard<std::mutex> l(r->inbox->mu);
    r->inbox->epoch++;
    r->inbox->items.clear();
  }
  r->inflight = 0;
  r->timers.clear();
  r->out_msgs.clear();
  r->modules.clear();
  r->module_names.clear();
  r->ctx.Reset();
  r->bundle.reset();
  r->deadline_ns = 0;
}

void take_messages(Runner* r) {
  r->out = "[";
  for (size_t i = 0; i < r->out_msgs.size(); i++) {
    if (i) r->out += ',';
    r->out += r->out_msgs[i];
  }
  r->out += ']';
  r->out_msgs.clear();
}

int32_t death(Runner* r) { return r->oom ? kOom : kTimeout; }

// Calls globalThis.__blod[name](arg) and drains microtasks. Returns 0, or a fatal status.
int32_t call(Runner* r, const char* name, const std::string& arg) {
  Isolate* iso = r->iso;
  HandleScope hs(iso);
  auto ctx = r->ctx.Get(iso);
  Context::Scope cs(ctx);
  TryCatch tc(iso);
  Armed armed(r);
  Local<Value> obj, fn, out;
  if (ctx->Global()->Get(ctx, v8s(iso, "__blod")).ToLocal(&obj) && obj->IsObject() &&
      obj.As<Object>()->Get(ctx, v8s(iso, name)).ToLocal(&fn) && fn->IsFunction()) {
    Local<Value> argv[1] = {v8s(iso, arg)};
    (void)fn.As<Function>()->Call(ctx, obj, 1, argv).ToLocal(&out);
  }
  if (!tc.HasCaught()) iso->PerformMicrotaskCheckpoint();
  if (r->timed_out || r->oom || tc.HasTerminated()) return death(r);
  if (tc.HasCaught()) {
    r->out = str_of(iso, tc.Exception());
    return kBroken;
  }
  return 0;
}

}  // namespace

extern "C" {

void jsx_init() {
  std::call_once(g_once, [&] {
    g_prelude.assign(kPreludeText, sizeof kPreludeText);
    curl_global_init(CURL_GLOBAL_DEFAULT);
    V8::SetFlagsFromString("--single-threaded-gc");
    g_platform = platform::NewDefaultPlatform();
    V8::InitializePlatform(g_platform.get());
    V8::Initialize();
    std::thread(watchdog).detach();
  });
}

int32_t jsx_bundle_has(const char* id, size_t n) {
  std::lock_guard<std::mutex> l(g_bundles_mu);
  std::string key(id, n);
  if (!g_bundles.count(key)) return 0;
  g_bundle_lru.remove(key);
  g_bundle_lru.push_front(key);
  return 1;
}

// `pack` is repeated [u32le path_len][u32le source_len][path][source].
int32_t jsx_bundle_put(const char* id, size_t n, const uint8_t* pack, size_t len) {
  auto b = std::make_shared<Bundle>();
  size_t at = 0;
  while (at + 8 <= len) {
    uint32_t pl, sl;
    memcpy(&pl, pack + at, 4);
    memcpy(&sl, pack + at + 4, 4);
    at += 8;
    if (at + (size_t)pl + sl > len) return -1;
    auto m = std::make_unique<Module_>();
    std::string path(reinterpret_cast<const char*>(pack + at), pl);
    m->source.assign(reinterpret_cast<const char*>(pack + at + pl), sl);
    b->modules[path] = std::move(m);
    at += (size_t)pl + sl;
  }
  std::lock_guard<std::mutex> l(g_bundles_mu);
  std::string key(id, n);
  if (!g_bundles.count(key)) g_bundle_lru.push_front(key);
  g_bundles[key] = b;
  while (g_bundle_lru.size() > kMaxBundles) {
    g_bundles.erase(g_bundle_lru.back());
    g_bundle_lru.pop_back();
  }
  return 0;
}

int64_t jsx_new(uint64_t heap_mb) {
  auto* r = new Runner();
  r->alloc.reset(ArrayBuffer::Allocator::NewDefaultAllocator());
  Isolate::CreateParams p;
  p.array_buffer_allocator = r->alloc.get();
  p.constraints.ConfigureDefaultsFromHeapSize(0, heap_mb << 20);
  r->iso = Isolate::New(p);
  r->iso->SetData(0, r);
  r->iso->SetMicrotasksPolicy(MicrotasksPolicy::kExplicit);
  r->iso->SetHostImportModuleDynamicallyCallback(dynamic_import);
  r->iso->SetCaptureStackTraceForUncaughtExceptions(true, 32);
  r->iso->AddNearHeapLimitCallback(near_heap_limit, r);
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
    Locker lk(r->iso);
    Isolate::Scope is(r->iso);
    reset_run(r);
  }
  r->iso->Dispose();
  delete r;
}

// Starts a run in a fresh context. `cpu_ms` is the JavaScript CPU budget of the whole run.
int32_t jsx_begin(int64_t h, const char* bundle, size_t bn, const char* init, size_t in, uint64_t cpu_ms) {
  auto* r = reinterpret_cast<Runner*>(h);
  Isolate* iso = r->iso;
  Locker lk(iso);
  Isolate::Scope is(iso);
  reset_run(r);
  r->budget_ns = static_cast<int64_t>(cpu_ms) * 1000000;
  r->timed_out = false;
  r->oom = false;
  iso->CancelTerminateExecution();
  if (bn) {
    std::lock_guard<std::mutex> l(g_bundles_mu);
    auto it = g_bundles.find(std::string(bundle, bn));
    if (it == g_bundles.end()) {
      r->out = "bundle is not loaded";
      return kBroken;
    }
    r->bundle = it->second;
  }
  {
    HandleScope hs(iso);
    auto ctx = Context::New(iso);
    r->ctx.Reset(iso, ctx);
    Context::Scope cs(ctx);
    ctx->AllowCodeGenerationFromStrings(false);
    auto native = Object::New(iso);
    auto def = [&](const char* name, FunctionCallback f) {
      native->Set(ctx, v8s(iso, name), Function::New(ctx, f).ToLocalChecked()).Check();
    };
    def("post", n_post);
    def("utf8Encode", n_utf8_encode);
    def("utf8Decode", n_utf8_decode);
    def("random", n_random);
    def("clone", n_clone);
    def("digest", n_digest);
    def("hmac", n_hmac);
    def("aesGcm", n_aes_gcm);
    def("fetch", n_fetch);
    def("timer", n_timer);
    def("clearTimer", n_clear_timer);
    ctx->Global()->Set(ctx, v8s(iso, "__native"), native).Check();
    TryCatch tc(iso);
    ScriptOrigin origin(v8s(iso, "blod:runtime"));
    std::shared_ptr<std::vector<uint8_t>> cache;
    {
      std::lock_guard<std::mutex> l(g_prelude_mu);
      cache = g_prelude_cache;
    }
    Local<Script> script;
    Local<Value> v;
    bool ok;
    if (cache) {
      ScriptCompiler::Source src(v8s(iso, g_prelude), origin,
                                 new ScriptCompiler::CachedData(cache->data(), static_cast<int>(cache->size())));
      ok = ScriptCompiler::Compile(ctx, &src, ScriptCompiler::kConsumeCodeCache).ToLocal(&script);
    } else {
      ScriptCompiler::Source src(v8s(iso, g_prelude), origin);
      ok = ScriptCompiler::Compile(ctx, &src).ToLocal(&script);
    }
    if (!ok || !script->Run(ctx).ToLocal(&v)) {
      auto msg = tc.Message();
      r->out = "runtime prelude: " + str_of(iso, tc.Exception()) +
               (msg.IsEmpty() ? "" : " at line " + std::to_string(msg->GetLineNumber(ctx).FromMaybe(0)));
      return kBroken;
    }
    if (!cache) {
      // Taken after running, so lazily compiled functions are in it too.
      std::unique_ptr<ScriptCompiler::CachedData> data(ScriptCompiler::CreateCodeCache(script->GetUnboundScript()));
      std::lock_guard<std::mutex> l(g_prelude_mu);
      if (data && !g_prelude_cache)
        g_prelude_cache = std::make_shared<std::vector<uint8_t>>(data->data, data->data + data->length);
    }
  }
  return call(r, "start", std::string(init, in));
}

int32_t jsx_feed(int64_t h, const char* msg, size_t n) {
  auto* r = reinterpret_cast<Runner*>(h);
  Locker lk(r->iso);
  Isolate::Scope is(r->iso);
  return call(r, "recv", std::string(msg, n));
}

int32_t jsx_pump(int64_t h, uint64_t wait_ms) {
  auto* r = reinterpret_cast<Runner*>(h);
  auto until = Clock::now() + std::chrono::milliseconds(wait_ms);
  for (;;) {
    if (!r->out_msgs.empty()) {
      take_messages(r);
      return kMessages;
    }
    // Due timers first, in deadline order.
    auto now = Clock::now();
    int64_t due = -1;
    auto next = until;
    size_t pick = 0;
    for (size_t i = 0; i < r->timers.size(); i++) {
      auto& t = r->timers[i];
      if (t.at <= now) {
        if (due < 0 || t.at < r->timers[pick].at) {
          due = t.id;
          pick = i;
        }
      } else if (t.at < next) {
        next = t.at;
      }
    }
    if (due >= 0) {
      r->timers.erase(r->timers.begin() + static_cast<long>(pick));
      Locker lk(r->iso);
      Isolate::Scope is(r->iso);
      if (int32_t bad = call(r, "timer", std::to_string(due))) return bad;
      continue;
    }
    std::string item;
    {
      std::unique_lock<std::mutex> l(r->inbox->mu);
      if (r->inbox->items.empty()) {
        if (r->inflight.load() == 0 && r->timers.empty()) return kIdle;
        if (now >= until) return kWaiting;
        r->inbox->cv.wait_until(l, next);
        if (r->inbox->items.empty()) continue;
      }
      item = std::move(r->inbox->items.front());
      r->inbox->items.pop_front();
    }
    r->inflight--;
    Locker lk(r->iso);
    Isolate::Scope is(r->iso);
    if (int32_t bad = call(r, "fetched", item)) return bad;
  }
}

// Drops the context and cancels whatever the run left in flight.
void jsx_end(int64_t h) {
  auto* r = reinterpret_cast<Runner*>(h);
  Locker lk(r->iso);
  Isolate::Scope is(r->iso);
  reset_run(r);
}

uint64_t jsx_out_len(int64_t h) { return reinterpret_cast<Runner*>(h)->out.size(); }

void jsx_out_copy(int64_t h, uint8_t* dst, size_t n) {
  auto* r = reinterpret_cast<Runner*>(h);
  memcpy(dst, r->out.data(), std::min(n, r->out.size()));
  std::string().swap(r->out);
}

uint64_t jsx_schema_len() { return sizeof kSchemaText; }

void jsx_schema_copy(uint8_t* dst, size_t n) { memcpy(dst, kSchemaText, std::min(n, sizeof kSchemaText)); }

void jsx_random(uint8_t* dst, size_t n) { RAND_bytes(dst, static_cast<int>(n)); }

}  // extern "C"
