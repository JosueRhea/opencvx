// What src/auth needs from OpenSSL and libcurl. Part of jsx.cpp, which includes it at its end: it
// shares the event thread and its rules about private addresses.

namespace {

Pkey pkey_of(const char* type, OSSL_PARAM_BLD* b, int selection) {
  Params params(OSSL_PARAM_BLD_to_param(b));
  PkeyCtx x(EVP_PKEY_CTX_new_from_name(nullptr, type, nullptr));
  EVP_PKEY* k = nullptr;
  if (!params || !x || EVP_PKEY_fromdata_init(x.get()) <= 0 || EVP_PKEY_fromdata(x.get(), &k, selection, params.get()) <= 0) return nullptr;
  return Pkey(k);
}

Pkey rsa_of(const uint8_t* n, size_t nn, const uint8_t* e, size_t en) {
  if (nn == 0 || nn > 2048 || en == 0 || en > 16) return nullptr;
  Big m(BN_bin2bn(n, static_cast<int>(nn), nullptr)), x(BN_bin2bn(e, static_cast<int>(en), nullptr));
  // The sizes that the reference's library takes.
  if (BN_num_bits(m.get()) < 2048 || BN_num_bits(m.get()) > 8192) return nullptr;
  ParamBld b(OSSL_PARAM_BLD_new());
  if (!OSSL_PARAM_BLD_push_BN(b.get(), OSSL_PKEY_PARAM_RSA_N, m.get()) || !OSSL_PARAM_BLD_push_BN(b.get(), OSSL_PKEY_PARAM_RSA_E, x.get())) return nullptr;
  return pkey_of("RSA", b.get(), EVP_PKEY_PUBLIC_KEY);
}

Pkey ec_of(const char* curve, size_t w, const uint8_t* x, size_t xn, const uint8_t* y, size_t yn) {
  if (xn != w || yn != w) return nullptr;
  Bytes at = {4};
  at.insert(at.end(), x, x + xn);
  at.insert(at.end(), y, y + yn);
  ParamBld b(OSSL_PARAM_BLD_new());
  if (!OSSL_PARAM_BLD_push_utf8_string(b.get(), OSSL_PKEY_PARAM_GROUP_NAME, curve, 0) || !OSSL_PARAM_BLD_push_octet_string(b.get(), OSSL_PKEY_PARAM_PUB_KEY, at.data(), at.size())) return nullptr;
  return pkey_of("EC", b.get(), EVP_PKEY_PUBLIC_KEY);
}

bool digest_verify(EVP_PKEY* k, const EVP_MD* md, const uint8_t* sig, size_t sn, const uint8_t* d, size_t dn) {
  MdCtx x(EVP_MD_CTX_new());
  return EVP_DigestVerifyInit(x.get(), nullptr, md, nullptr, k) > 0 && EVP_DigestVerify(x.get(), sig, sn, d, dn) == 1;
}

// A request that is on its way. `box` belongs to no run, so nobody is told: `jsx_get_poll` looks.
struct Get {
  std::shared_ptr<Fetch> f;
  std::string head, body;
  size_t limit = 0;
};
std::mutex g_gets_mu;
std::unordered_map<int64_t, std::unique_ptr<Get>> g_gets;
int64_t g_get_id = 0;

}  // namespace

extern "C" {

// Checks a signature. `alg`: 1 RS256 with n and e, 2 ES256 and 3 ES384 with x and y, 4 Ed25519 with x.
int32_t jsx_auth_verify(int32_t alg, const uint8_t* a, size_t an, const uint8_t* b, size_t bn, const uint8_t* sig, size_t sn, const uint8_t* d, size_t dn) {
  bool ok = false;
  if (alg == 1) {
    Pkey k = rsa_of(a, an, b, bn);
    ok = k && digest_verify(k.get(), EVP_sha256(), sig, sn, d, dn);
  } else if (alg == 2 || alg == 3) {
    size_t w = alg == 2 ? 32 : 48;
    Pkey k = ec_of(alg == 2 ? "P-256" : "P-384", w, a, an, b, bn);
    if (k && sn == 2 * w) {
      ECDSA_SIG* s = ECDSA_SIG_new();
      ECDSA_SIG_set0(s, BN_bin2bn(sig, static_cast<int>(w), nullptr), BN_bin2bn(sig + w, static_cast<int>(w), nullptr));
      uint8_t* p = nullptr;
      int n = i2d_ECDSA_SIG(s, &p);
      ok = n > 0 && digest_verify(k.get(), alg == 2 ? EVP_sha256() : EVP_sha384(), p, static_cast<size_t>(n), d, dn);
      OPENSSL_free(p);
      ECDSA_SIG_free(s);
    }
  } else if (alg == 4 && an == 32) {
    Pkey k(EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr, a, an));
    ok = k && digest_verify(k.get(), nullptr, sig, sn, d, dn);
  }
  ERR_clear_error();
  return ok;
}

// The public point (x and y, 64 bytes) of a private number on P-256. 0 if the number is out of range.
int32_t jsx_auth_public(const uint8_t* secret, size_t n, uint8_t* dst, size_t dn) {
  if (n != 32 || dn != 64) return 0;
  Big d(BN_bin2bn(secret, 32, nullptr));
  Bytes p = point_of("P-256", d.get());
  ERR_clear_error();
  if (p.size() != 65) return 0;
  memcpy(dst, p.data() + 1, 64);
  return 1;
}

// Signs with ES256.
int32_t jsx_auth_sign(const uint8_t* secret, size_t n, const uint8_t* data, size_t len, uint8_t* dst, size_t dn) {
  if (n != 32 || dn != 64) return 0;
  Big d(BN_bin2bn(secret, 32, nullptr));
  Bytes at = point_of("P-256", d.get()), out;
  ParamBld b(OSSL_PARAM_BLD_new());
  if (at.size() != 65 || !OSSL_PARAM_BLD_push_utf8_string(b.get(), OSSL_PKEY_PARAM_GROUP_NAME, "P-256", 0) || !OSSL_PARAM_BLD_push_octet_string(b.get(), OSSL_PKEY_PARAM_PUB_KEY, at.data(), at.size()) ||
      !OSSL_PARAM_BLD_push_BN_pad(b.get(), OSSL_PKEY_PARAM_PRIV_KEY, d.get(), 32))
    return 0;
  Pkey k = pkey_of("EC", b.get(), EVP_PKEY_KEYPAIR);
  MdCtx x(EVP_MD_CTX_new());
  size_t sn = 0;
  if (k && EVP_DigestSignInit(x.get(), nullptr, EVP_sha256(), nullptr, k.get()) > 0 && EVP_DigestSign(x.get(), nullptr, &sn, data, len) > 0) {
    Bytes der(sn);
    if (EVP_DigestSign(x.get(), der.data(), &sn, data, len) > 0) {
      der.resize(sn);
      out = plain_signature(der, 32);
    }
  }
  ERR_clear_error();
  if (out.size() != 64) return 0;
  memcpy(dst, out.data(), 64);
  return 1;
}

// Starts a GET that wants JSON, without following redirects. A body may have `limit` bytes.
int64_t jsx_get_open(const char* url, size_t n, uint64_t limit) {
  auto g = std::make_unique<Get>();
  g->limit = limit;
  g->f = std::make_shared<Fetch>();
  g->f->method = "GET";
  g->f->url.assign(url, n);
  g->f->headers = {"accept: application/json", "user-agent: opencvx"};
  g->f->box = std::make_shared<Inbox>();
  auto f = g->f;
  int64_t id;
  {
    std::lock_guard<std::mutex> l(g_gets_mu);
    id = ++g_get_id;
    g_gets[id] = std::move(g);
  }
  order(Order::kAdd, f);
  return id;
}

// Starts a POST. `headers` are lines. The caller looks and ends it as it does for a GET.
int64_t jsx_send_open(const char* url, size_t n, const char* headers, size_t hn, const char* body, size_t bn, uint64_t limit) {
  auto g = std::make_unique<Get>();
  g->limit = limit;
  g->f = std::make_shared<Fetch>();
  g->f->method = "POST";
  g->f->url.assign(url, n);
  g->f->fixed.assign(body, bn);
  std::string all(headers, hn);
  for (size_t at = 0; at < all.size();) {
    size_t end = std::min(all.find('\n', at), all.size());
    if (end > at) g->f->headers.push_back(all.substr(at, end - at));
    at = end + 1;
  }
  // Otherwise curl says that the body is a form.
  if (all.find("content-type:") == std::string::npos) g->f->headers.push_back("content-type:");
  g->f->box = std::make_shared<Inbox>();
  auto f = g->f;
  int64_t id;
  {
    std::lock_guard<std::mutex> l(g_gets_mu);
    id = ++g_get_id;
    g_gets[id] = std::move(g);
  }
  order(Order::kAdd, f);
  return id;
}

// 0 while it is on its way, 1 when it is here, 2 when nothing came, 3 when the body broke off.
int32_t jsx_get_poll(int64_t id) {
  std::lock_guard<std::mutex> all(g_gets_mu);
  auto it = g_gets.find(id);
  if (it == g_gets.end()) return 2;
  Get* g = it->second.get();
  {
    std::lock_guard<std::mutex> l(g->f->box->mu);
    for (auto& i : g->f->box->items) {
      if (i.kind == kHead) g->head = std::move(i.text);
      if (i.kind == kFail) return 2;
    }
    g->f->box->items.clear();
  }
  bool resume, done, broken;
  {
    std::lock_guard<std::mutex> l(g->f->mu);
    g->body += g->f->down;
    g->f->down.clear();
    resume = g->f->down_paused;
    g->f->down_paused = false;
    done = g->f->done;
    broken = !g->f->failure.empty();
  }
  if (g->body.size() > g->limit) return 3;
  if (resume) order(Order::kGo, g->f);
  // The head is put into the box before `done` is set, so it is there on the next look at the latest.
  if (!done || (g->head.empty() && !broken)) return 0;
  return broken ? 3 : 1;
}

uint64_t jsx_get_len(int64_t id, int32_t body) {
  std::lock_guard<std::mutex> l(g_gets_mu);
  auto it = g_gets.find(id);
  return it == g_gets.end() ? 0 : body ? it->second->body.size() : it->second->head.size();
}

void jsx_get_copy(int64_t id, int32_t body, uint8_t* dst, size_t n) {
  std::lock_guard<std::mutex> l(g_gets_mu);
  auto it = g_gets.find(id);
  if (it == g_gets.end()) return;
  const std::string& s = body ? it->second->body : it->second->head;
  memcpy(dst, s.data(), std::min(n, s.size()));
}

void jsx_get_close(int64_t id) {
  std::shared_ptr<Fetch> f;
  {
    std::lock_guard<std::mutex> l(g_gets_mu);
    auto it = g_gets.find(id);
    if (it == g_gets.end()) return;
    f = it->second->f;
    g_gets.erase(it);
  }
  order(Order::kDrop, f);
}

}  // extern "C"
