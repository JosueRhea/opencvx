// What DNS says about a name. Included by jsx.cpp. src/control/domains.blood asks whether a domain belongs to somebody.
#include <arpa/nameser.h>
#include <resolv.h>

namespace {
// `IP` or `IP:PORT` of the name server in OPENCVX_NAMESERVER. Otherwise the machine's own ones are asked.
bool other_server(sockaddr_in* to) {
  const char* text = getenv("OPENCVX_NAMESERVER");
  if (!text || !*text) return false;
  std::string ip = text;
  size_t colon = ip.find(':');
  int port = colon == std::string::npos ? 53 : atoi(ip.c_str() + colon + 1);
  memset(to, 0, sizeof *to);
  to->sin_family = AF_INET;
  to->sin_port = htons(static_cast<uint16_t>(port));
  return inet_pton(AF_INET, ip.substr(0, colon).c_str(), &to->sin_addr) == 1;
}
}  // namespace

extern "C" {
// Writes the answers for `name` of a kind, 5 for CNAME and 16 for TXT, one on each line, and returns their length. No
// answer and no server look the same, because both mean: not now.
uint64_t jsx_dns(const uint8_t* name, size_t name_n, int32_t kind, uint8_t* dst, size_t n) {
  std::string host(reinterpret_cast<const char*>(name), name_n), out;
  struct __res_state state{};
  if (res_ninit(&state) != 0) return 0;
  state.retrans = 2;
  state.retry = 2;
  sockaddr_in server;
  if (other_server(&server)) {
#ifdef __APPLE__
    union res_sockaddr_union all{};
    all.sin = server;
    res_setservers(&state, &all, 1);
#else
    state.nsaddr_list[0] = server;
    state.nscount = 1;
#endif
  }
  std::vector<uint8_t> answer(16384);
  int got = res_nquery(&state, host.c_str(), ns_c_in, kind, answer.data(), static_cast<int>(answer.size()));
  ns_msg message;
  if (got > 0 && ns_initparse(answer.data(), std::min(got, static_cast<int>(answer.size())), &message) == 0) {
    for (int i = 0; i < ns_msg_count(message, ns_s_an); i++) {
      ns_rr record;
      if (ns_parserr(&message, ns_s_an, i, &record) != 0 || ns_rr_type(record) != kind) continue;
      const uint8_t* data = ns_rr_rdata(record);
      if (kind == ns_t_cname) {
        char target[NS_MAXDNAME];
        if (ns_name_uncompress(ns_msg_base(message), ns_msg_end(message), data, target, sizeof target) < 0) continue;
        out += target;
      } else {
        // Pieces of up to 255 bytes, each after its length.
        for (size_t at = 0, end = ns_rr_rdlen(record); at < end;) {
          size_t piece = data[at++];
          if (piece > end - at) break;
          out.append(reinterpret_cast<const char*>(data + at), piece);
          at += piece;
        }
      }
      out += '\n';
    }
  }
  res_nclose(&state);
  size_t k = std::min(n, out.size());
  memcpy(dst, out.data(), k);
  return k;
}
}