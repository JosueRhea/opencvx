// What src/files needs from C: deflate in steps, and requests to an S3-compatible store. Included at
// the end of jsx.cpp, whose libraries it uses.
#include <openssl/hmac.h>
#include <zlib.h>


namespace {

struct Squeezer {
  z_stream z{};
  bool deflating, ended = false;
};

std::string hex(const unsigned char* p, size_t n) {
  std::string out;
  for (size_t i = 0; i < n; i++) {
    out += "0123456789abcdef"[p[i] >> 4];
    out += "0123456789abcdef"[p[i] & 15];
  }
  return out;
}

std::string sha256_of(const std::string& s) {
  unsigned char d[32];
  unsigned n = 0;
  EVP_Digest(s.data(), s.size(), d, &n, EVP_sha256(), nullptr);
  return std::string(reinterpret_cast<char*>(d), 32);
}

std::string hex(const std::string& s) { return hex(reinterpret_cast<const unsigned char*>(s.data()), s.size()); }

std::string mac(const std::string& key, const std::string& text) {
  unsigned char d[EVP_MAX_MD_SIZE];
  unsigned n = 0;
  HMAC(EVP_sha256(), key.data(), static_cast<int>(key.size()), reinterpret_cast<const unsigned char*>(text.data()), text.size(), d, &n);
  return std::string(reinterpret_cast<char*>(d), n);
}

// Set once, before there are threads.
struct Bucket {
  std::string endpoint, region, name, prefix, id, secret, session;
} g_bucket;
bool g_has_bucket = false;

// One request. Its thread and its owner share it, and whoever is last deletes it.
struct Errand {
  std::string method, path, query, range, body, answer, tag;
  long status = 0;
  std::atomic<bool> done{false};
  size_t sent = 0;
};
std::mutex g_errands_mu;
std::map<int64_t, std::shared_ptr<Errand>> g_errands;
int64_t g_last_errand = 0;
// Idle handles keep their connections.
std::vector<CURL*> g_idle;

constexpr size_t kMaxAnswer = 16u << 20;

std::string encoded(const std::string& s, bool slash) {
  std::string out;
  for (unsigned char c : s) {
    if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~' || (c == '/' && !slash)) out += static_cast<char>(c);
    else {
      out += '%';
      out += "0123456789ABCDEF"[c >> 4];
      out += "0123456789ABCDEF"[c & 15];
    }
  }
  return out;
}

size_t errand_write(char* p, size_t s, size_t n, void* u) {
  auto* e = static_cast<Errand*>(u);
  if (e->answer.size() + s * n > kMaxAnswer) return 0;
  e->answer.append(p, s * n);
  return s * n;
}

size_t errand_read(char* p, size_t s, size_t n, void* u) {
  auto* e = static_cast<Errand*>(u);
  size_t some = std::min(s * n, e->body.size() - e->sent);
  memcpy(p, e->body.data() + e->sent, some);
  e->sent += some;
  return some;
}

int errand_seek(void* u, curl_off_t at, int origin) {
  auto* e = static_cast<Errand*>(u);
  if (origin != SEEK_SET || at < 0 || static_cast<size_t>(at) > e->body.size()) return CURL_SEEKFUNC_FAIL;
  e->sent = static_cast<size_t>(at);
  return CURL_SEEKFUNC_OK;
}

size_t errand_header(char* p, size_t s, size_t n, void* u) {
  std::string h(p, s * n);
  if (h.size() > 5 && strncasecmp(h.c_str(), "etag:", 5) == 0) {
    size_t a = h.find_first_not_of(" \t", 5), z = h.find_last_not_of(" \t\r\n");
    if (a != std::string::npos && z >= a) static_cast<Errand*>(u)->tag = h.substr(a, z - a + 1);
  }
  return s * n;
}

// AWS Signature Version 4 over the host, the time and the body's hash.
void run_errand(std::shared_ptr<Errand> e) {
  const Bucket& b = g_bucket;
  size_t at = b.endpoint.find("://");
  std::string host = b.endpoint.substr(at == std::string::npos ? 0 : at + 3);
  time_t now = time(nullptr);
  tm t{};
  gmtime_r(&now, &t);
  char when[32], day[16];
  strftime(when, sizeof when, "%Y%m%dT%H%M%SZ", &t);
  strftime(day, sizeof day, "%Y%m%d", &t);
  std::string sum = hex(sha256_of(e->body));
  std::string names = "host;x-amz-content-sha256;x-amz-date", lines = "host:" + host + "\nx-amz-content-sha256:" + sum + "\nx-amz-date:" + when + "\n";
  if (!b.session.empty()) {
    names += ";x-amz-security-token";
    lines += "x-amz-security-token:" + b.session + "\n";
  }
  std::string request = e->method + "\n" + e->path + "\n" + e->query + "\n" + lines + "\n" + names + "\n" + sum;
  std::string scope = std::string(day) + "/" + b.region + "/s3/aws4_request";
  std::string text = std::string("AWS4-HMAC-SHA256\n") + when + "\n" + scope + "\n" + hex(sha256_of(request));
  std::string key = mac(mac(mac(mac("AWS4" + b.secret, day), b.region), "s3"), "aws4_request");
  std::string proof = "Authorization: AWS4-HMAC-SHA256 Credential=" + b.id + "/" + scope + ", SignedHeaders=" + names + ", Signature=" + hex(mac(key, text));

  CURL* c = nullptr;
  {
    std::lock_guard<std::mutex> l(g_errands_mu);
    if (!g_idle.empty()) {
      c = g_idle.back();
      g_idle.pop_back();
    }
  }
  if (c) curl_easy_reset(c);
  else c = curl_easy_init();
  curl_slist* list = nullptr;
  list = curl_slist_append(list, proof.c_str());
  list = curl_slist_append(list, ("x-amz-date: " + std::string(when)).c_str());
  list = curl_slist_append(list, ("x-amz-content-sha256: " + sum).c_str());
  if (!b.session.empty()) list = curl_slist_append(list, ("x-amz-security-token: " + b.session).c_str());
  if (!e->range.empty()) list = curl_slist_append(list, ("Range: " + e->range).c_str());
  list = curl_slist_append(list, "Expect:");
  list = curl_slist_append(list, "Content-Type: application/octet-stream");
  std::string url = b.endpoint + e->path + (e->query.empty() ? "" : "?" + e->query);
  curl_easy_setopt(c, CURLOPT_URL, url.c_str());
  curl_easy_setopt(c, CURLOPT_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(c, CURLOPT_PATH_AS_IS, 1L);
  curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT, 10L);
  curl_easy_setopt(c, CURLOPT_TIMEOUT, 55L);
  if (e->method == "HEAD") curl_easy_setopt(c, CURLOPT_NOBODY, 1L);
  if (e->method == "PUT" || e->method == "POST") {
    curl_easy_setopt(c, CURLOPT_UPLOAD, 1L);
    curl_easy_setopt(c, CURLOPT_INFILESIZE_LARGE, static_cast<curl_off_t>(e->body.size()));
    curl_easy_setopt(c, CURLOPT_READFUNCTION, errand_read);
    curl_easy_setopt(c, CURLOPT_READDATA, e.get());
    curl_easy_setopt(c, CURLOPT_SEEKFUNCTION, errand_seek);
    curl_easy_setopt(c, CURLOPT_SEEKDATA, e.get());
  }
  curl_easy_setopt(c, CURLOPT_CUSTOMREQUEST, e->method.c_str());
  curl_easy_setopt(c, CURLOPT_HTTPHEADER, list);
  curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, errand_write);
  curl_easy_setopt(c, CURLOPT_WRITEDATA, e.get());
  curl_easy_setopt(c, CURLOPT_HEADERFUNCTION, errand_header);
  curl_easy_setopt(c, CURLOPT_HEADERDATA, e.get());
  CURLcode rc = curl_easy_perform(c);
  if (rc == CURLE_OK) curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &e->status);
  curl_slist_free_all(list);
  {
    std::lock_guard<std::mutex> l(g_errands_mu);
    if (rc == CURLE_OK && g_idle.size() < 16) {
      g_idle.push_back(c);
      c = nullptr;
    }
  }
  if (c) curl_easy_cleanup(c);
  e->done = true;
}

std::shared_ptr<Errand> errand_of(int64_t h) {
  std::lock_guard<std::mutex> l(g_errands_mu);
  auto it = g_errands.find(h);
  return it == g_errands.end() ? std::make_shared<Errand>() : it->second;
}

}  // namespace

extern "C" {

// A raw deflate stream, for writing or for reading. 0 when there is no memory.
int64_t jsx_z_new(int32_t deflating) {
  auto* s = new Squeezer;
  s->deflating = deflating != 0;
  int rc = s->deflating ? deflateInit2(&s->z, 6, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) : inflateInit2(&s->z, -15);
  if (rc == Z_OK) return reinterpret_cast<int64_t>(s);
  delete s;
  return 0;
}

// Takes input and gives output, as much as fits: `taken << 32 | given`, or -1 when the input is not
// deflate. The stream has ended once jsx_z_ended says so.
int64_t jsx_z_step(int64_t h, const uint8_t* in, size_t n, int32_t last, uint8_t* out, size_t room) {
  auto* s = reinterpret_cast<Squeezer*>(h);
  if (s->ended) return 0;
  n = std::min<size_t>(n, 1u << 30);
  room = std::min<size_t>(room, 1u << 30);
  s->z.next_in = const_cast<uint8_t*>(in);
  s->z.avail_in = static_cast<uInt>(n);
  s->z.next_out = out;
  s->z.avail_out = static_cast<uInt>(room);
  int rc = s->deflating ? deflate(&s->z, last ? Z_FINISH : Z_NO_FLUSH) : inflate(&s->z, Z_NO_FLUSH);
  if (rc == Z_STREAM_END) s->ended = true;
  else if (rc != Z_OK && rc != Z_BUF_ERROR) return -1;
  return static_cast<int64_t>(static_cast<uint64_t>(n - s->z.avail_in) << 32 | (room - s->z.avail_out));
}

// One message of a WebSocket that knows nothing of those before it, without the end that every message leaves out (RFC
// 7692). 0 when it does not fit into `room`. Speed counts for more than size here: the client waits.
size_t jsx_z_message(const uint8_t* in, size_t n, uint8_t* out, size_t room) {
  z_stream z{};
  if (n > (1u << 30) || room > (1u << 30) || deflateInit2(&z, 1, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) != Z_OK) return 0;
  z.next_in = const_cast<uint8_t*>(in);
  z.avail_in = static_cast<uInt>(n);
  z.next_out = out;
  z.avail_out = static_cast<uInt>(room);
  int rc = deflate(&z, Z_SYNC_FLUSH);
  // With room left everything is out, and its end is the empty block 00 00 ff ff.
  size_t made = rc == Z_OK && z.avail_in == 0 && z.avail_out > 0 ? room - z.avail_out : 0;
  deflateEnd(&z);
  return made > 4 ? made - 4 : 0;
}

int32_t jsx_z_ended(int64_t h) { return reinterpret_cast<Squeezer*>(h)->ended; }

void jsx_z_free(int64_t h) {
  auto* s = reinterpret_cast<Squeezer*>(h);
  if (s->deflating) deflateEnd(&s->z);
  else inflateEnd(&s->z);
  delete s;
}

void jsx_s3_init(const char* endpoint, size_t a, const char* region, size_t b, const char* bucket, size_t c, const char* prefix, size_t d, const char* id, size_t e, const char* secret, size_t f,
                 const char* session, size_t g) {
  g_bucket = {std::string(endpoint, a), std::string(region, b), std::string(bucket, c), std::string(prefix, d), std::string(id, e), std::string(secret, f), std::string(session, g)};
  while (!g_bucket.endpoint.empty() && g_bucket.endpoint.back() == '/') g_bucket.endpoint.pop_back();
  g_has_bucket = true;
}

int32_t jsx_s3_on() { return g_has_bucket; }

// Begins a request about the object `name`. The method LIST asks for its unfinished uploads. `query`
// is encoded and in order.
int64_t jsx_s3_send(const char* method, size_t mn, const char* name, size_t nn, const char* query, size_t qn, const char* range, size_t rn, const uint8_t* body, size_t bn) {
  auto e = std::make_shared<Errand>();
  e->method.assign(method, mn);
  std::string object = g_bucket.prefix + std::string(name, nn);
  e->path = "/" + encoded(g_bucket.name, true);
  if (e->method == "LIST") {
    e->method = "GET";
    e->query = "prefix=" + encoded(object, true) + "&uploads=";
  } else {
    e->path += "/" + encoded(object, false);
    e->query.assign(query, qn);
  }
  e->range.assign(range, rn);
  e->body.assign(reinterpret_cast<const char*>(body), bn);
  int64_t h;
  {
    std::lock_guard<std::mutex> l(g_errands_mu);
    h = ++g_last_errand;
    g_errands[h] = e;
  }
  std::thread(run_errand, e).detach();
  return h;
}

int32_t jsx_s3_done(int64_t h) { return errand_of(h)->done; }
int32_t jsx_s3_status(int64_t h) { return static_cast<int32_t>(errand_of(h)->status); }
uint64_t jsx_s3_len(int64_t h) { return errand_of(h)->answer.size(); }
void jsx_s3_copy(int64_t h, uint8_t* dst, size_t n) {
  auto e = errand_of(h);
  memcpy(dst, e->answer.data(), std::min(n, e->answer.size()));
}
uint64_t jsx_s3_tag_len(int64_t h) { return errand_of(h)->tag.size(); }
void jsx_s3_tag_copy(int64_t h, uint8_t* dst, size_t n) {
  auto e = errand_of(h);
  memcpy(dst, e->tag.data(), std::min(n, e->tag.size()));
}
void jsx_s3_free(int64_t h) {
  std::lock_guard<std::mutex> l(g_errands_mu);
  g_errands.erase(h);
}

}  // extern "C"
