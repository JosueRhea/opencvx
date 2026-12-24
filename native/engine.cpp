// opencvx-analytics: the process that holds one deployment's data in columns and runs SQL over it, with DuckDB.
//   opencvx-analytics DIRECTORY MEMORY_MB THREADS USER      USER 0: stay who you are
//
// A node starts it (native/analytics.cpp) and speaks with it over the descriptor 3. SQL from a deployment is code from a
// stranger: so there is one process for each, it sees nothing but its own directory, and it gives up the network, other
// programs and its user before it opens anything. The node trusts nothing that it says.
//
// Both sides send frames: u32 length of the rest, u8 kind, u64 task, and what the kind needs. Numbers are little-endian,
// and a text is its u32 length and its bytes. Each frame but `x`, `F` and `N` gets one answer, a JSON object in a frame `r`.
//   H                                    begins a round of changes: {through, token, bytes}
//   W                                    forgets the whole copy, in this round
//   T  tables                            the tables that there should be, see `take_tables`: {new}, those that are empty yet
//   L  (u32 tablet, text body)*          documents that are new for sure
//   D  (u32 tablet, text id, u8 there, text body)*   documents as they are now, or that they are gone
//   C  u64 through, text token, u8 strict   ends the round: until now nobody has seen any of it
//   F  u32 ms, u64 at                    for so long the copy is new enough to answer questions. It was complete at `at`, in ms
//   N  u8 final, text why                why it is not. When it is final, nobody waits any longer
//   q  u32 ms, text sql, u32 n, (text name, u8 type, text value)*   a question, and how long to wait for its answer
//   x                                    nobody waits for that task any more
#include <duckdb.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>
#ifdef __linux__
#include <grp.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#endif

#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <filesystem>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

using Text = std::string_view;
using Clock = std::chrono::steady_clock;

constexpr size_t kMaxFrame = size_t{64} << 20, kMaxAnswer = size_t{8} << 20, kMaxKept = size_t{32} << 20;
// Questions that run at once, and that wait.
constexpr size_t kWorkers = 4, kMaxWaiting = 200;
// What is not asked again within this time is forgotten, because `now()` goes on even if the data does not.
constexpr auto kKept = std::chrono::seconds(10);
constexpr size_t kMaxColumns = 1000;
// Rows of an appender that are held until they are written, for so many tables at once.
constexpr size_t kMaxOpen = 32;
constexpr size_t kMaxPuts = size_t{64} << 20;

struct Trouble : std::runtime_error { using std::runtime_error::runtime_error; };

// ---- Frames ---------------------------------------------------------------------------------------------------------

struct Frame { char kind; uint64_t task; std::string body; };

struct Reader {
  Text s;
  template <class T> T number() {
    T v;
    if (s.size() < sizeof v) throw Trouble("a frame is too short");
    memcpy(&v, s.data(), sizeof v);
    s.remove_prefix(sizeof v);
    return v;
  }
  Text text() {
    uint32_t n = number<uint32_t>();
    if (s.size() < n) throw Trouble("a frame is too short");
    Text out = s.substr(0, n);
    s.remove_prefix(n);
    return out;
  }
};

std::mutex g_say_mu;

bool read_all(char* p, size_t n) {
  while (n) {
    ssize_t got = read(3, p, n);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) return false;
    p += got;
    n -= static_cast<size_t>(got);
  }
  return true;
}

void say(uint64_t task, Text body) {
  std::string out(13, 'r');
  uint32_t n = static_cast<uint32_t>(body.size() + 9);
  memcpy(out.data(), &n, 4);
  memcpy(out.data() + 5, &task, 8);
  out.append(body);
  std::lock_guard<std::mutex> l(g_say_mu);
  for (size_t at = 0; at < out.size();) {
    ssize_t did = write(3, out.data() + at, out.size() - at);
    if (did < 0 && errno == EINTR) continue;
    // Without the node there is nothing to do here.
    if (did <= 0) _exit(0);
    at += static_cast<size_t>(did);
  }
}

// ---- JSON -----------------------------------------------------------------------------------------------------------

void push_json(std::string& out, Text s) {
  static const char* hex = "0123456789abcdef";
  out += '"';
  for (char c : s) {
    unsigned char u = static_cast<unsigned char>(c);
    if (c == '"' || c == '\\') out += '\\', out += c;
    else if (c == '\n') out += "\\n";
    else if (u < 0x20) out += "\\u00", out += hex[u >> 4], out += hex[u & 15];
    else out += c;
  }
  out += '"';
}

std::string refusal(Text code, Text why) {
  std::string out = "{\"code\":";
  push_json(out, code);
  out += ",\"error\":";
  push_json(out, why);
  return out + "}";
}

std::string base64(const uint8_t* p, size_t n) {
  static const char* abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = p[i] << 16 | (i + 1 < n ? p[i + 1] << 8 : 0) | (i + 2 < n ? p[i + 2] : 0);
    out += abc[v >> 18];
    out += abc[v >> 12 & 63];
    out += i + 1 < n ? abc[v >> 6 & 63] : '=';
    out += i + 2 < n ? abc[v & 63] : '=';
  }
  return out;
}

std::string unbase64(Text s) {
  std::string out;
  uint32_t v = 0;
  int bits = 0;
  for (char c : s) {
    int d = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26 : c >= '0' && c <= '9' ? c - '0' + 52 : c == '+' ? 62 : c == '/' ? 63 : -1;
    if (d < 0) break;
    v = v << 6 | static_cast<uint32_t>(d);
    if ((bits += 6) >= 8) out += static_cast<char>(v >> (bits -= 8) & 255);
  }
  return out;
}

// Goes past one value of correct, compact JSON and returns it.
Text pass(Text s, size_t& at) {
  size_t from = at, depth = 0;
  do {
    if (at >= s.size()) throw Trouble("a document is cut off");
    char c = s[at];
    if (c == '"') {
      for (at++; at < s.size() && s[at] != '"'; at++) if (s[at] == '\\') at++;
      at++;
    } else if (c == '{' || c == '[') depth++, at++;
    else if (c == '}' || c == ']') depth--, at++;
    else if (c == ',' || c == ':') at++;
    else while (at < s.size() && !strchr(",:]}", s[at])) at++;
  } while (depth);
  if (at > s.size()) throw Trouble("a document is cut off");
  return s.substr(from, at - from);
}

void push_utf8(std::string& out, uint32_t c) {
  if (c < 0x80) out += static_cast<char>(c);
  else if (c < 0x800) out += static_cast<char>(0xc0 | c >> 6), out += static_cast<char>(0x80 | (c & 63));
  else if (c < 0x10000) out += static_cast<char>(0xe0 | c >> 12), out += static_cast<char>(0x80 | (c >> 6 & 63)), out += static_cast<char>(0x80 | (c & 63));
  else out += static_cast<char>(0xf0 | c >> 18), out += static_cast<char>(0x80 | (c >> 12 & 63)), out += static_cast<char>(0x80 | (c >> 6 & 63)), out += static_cast<char>(0x80 | (c & 63));
}

// What a string in JSON, with its quotes, stands for.
Text plain(Text s, std::string& room) {
  s = s.substr(1, s.size() - 2);
  if (s.find('\\') == Text::npos) return s;
  room.clear();
  auto hex = [&](size_t i) { return i + 4 <= s.size() ? static_cast<uint32_t>(strtoul(std::string(s.substr(i, 4)).c_str(), nullptr, 16)) : 0xfffd; };
  for (size_t i = 0; i < s.size(); i++) {
    if (s[i] != '\\' || i + 1 >= s.size()) { room += s[i]; continue; }
    char c = s[++i];
    if (c != 'u') { room += c == 'n' ? '\n' : c == 't' ? '\t' : c == 'r' ? '\r' : c == 'b' ? '\b' : c == 'f' ? '\f' : c; continue; }
    uint32_t v = hex(i + 1);
    i += 4;
    if (v >= 0xd800 && v < 0xdc00 && i + 2 < s.size() && s[i + 1] == '\\' && s[i + 2] == 'u') {
      uint32_t low = hex(i + 3);
      if (low >= 0xdc00 && low < 0xe000) v = 0x10000 + ((v - 0xd800) << 10) + (low - 0xdc00), i += 6;
    }
    push_utf8(room, v >= 0xd800 && v < 0xe000 ? 0xfffd : v);
  }
  return room;
}

// The types of columns: s text, n number, i int64, b boolean, x bytes, j any JSON. And of values besides: 0 null.
char kind_of(Text v) {
  switch (v.empty() ? 'n' : v[0]) {
    case '"': return 's';
    case 't': case 'f': return 'b';
    case 'n': return 0;
    case '[': return 'j';
    case '{': return v.starts_with("{\"$integer\":\"") ? 'i' : v.starts_with("{\"$bytes\":\"") ? 'x' : v.starts_with("{\"$float\":\"") ? 'n' : 'j';
    default: return 'n';
  }
}

const char* sql_type(char t) { return t == 's' ? "VARCHAR" : t == 'n' ? "DOUBLE" : t == 'i' ? "BIGINT" : t == 'b' ? "BOOLEAN" : t == 'x' ? "BLOB" : "JSON"; }

// What `{"$integer":"..."}` and its like hold.
std::string special(Text v) {
  size_t from = v.find(':') + 2;
  return unbase64(v.substr(from, v.size() - from - 2));
}
template <class T> T bits_of(Text v) {
  std::string raw = special(v);
  T out{};
  memcpy(&out, raw.data(), std::min(raw.size(), sizeof out));
  return out;
}
double number_of(Text v) { return v[0] == '{' ? bits_of<double>(v) : strtod(std::string(v).c_str(), nullptr); }

std::string number_text(double d) {
  if (std::isnan(d)) return "\"NaN\"";
  if (std::isinf(d)) return d > 0 ? "\"Infinity\"" : "\"-Infinity\"";
  char out[40];
  if (d == std::trunc(d) && std::fabs(d) < 1e15) snprintf(out, sizeof out, "%.0f", d == 0 ? 0 : d);
  else for (int digits : {15, 16, 17}) {
    snprintf(out, sizeof out, "%.*g", digits, d);
    if (strtod(out, nullptr) == d) break;
  }
  return out;
}
std::string whole_text(int64_t n) { return n > 9007199254740991 || n < -9007199254740991 ? "\"" + std::to_string(n) + "\"" : std::to_string(n); }

// JSON as people expect it: `{"$integer":"..."}` is a number again, and bytes are base64.
void push_clean(std::string& out, Text v) {
  if (v.find("{\"$") == Text::npos) { out += v; return; }
  char kind = kind_of(v);
  if (kind == 'i') out += whole_text(bits_of<int64_t>(v));
  else if (kind == 'x') push_json(out, v.substr(11, v.size() - 13));
  else if (kind == 'n' && v[0] == '{') out += number_text(bits_of<double>(v));
  else if (kind == 'j') {
    out += v[0];
    for (size_t at = 1; at + 1 < v.size();) {
      if (v[at] == ',') { out += ','; at++; }
      if (v[0] == '{') { out += pass(v, at); out += ':'; at++; }
      push_clean(out, pass(v, at));
    }
    out += v.back();
  } else out += v;
}

std::string lower(Text s) {
  std::string out(s);
  for (char& c : out) if (c >= 'A' && c <= 'Z') c += 32;
  return out;
}

// ---- The disk ----------------------------------------------------------------------------------------------------------

struct Disk { uint64_t all, free; };
Disk disk() {
  struct statvfs v;
  if (statvfs(".", &v) != 0) return {0, 0};
  return {uint64_t{v.f_blocks} * v.f_frsize, uint64_t{v.f_bavail} * v.f_frsize};
}
// The database and the files of the apps may be on the same disk, so a part of it stays free.
void leave_room() {
  Disk d = disk();
  if (d.free < std::min(d.all / 20, uint64_t{5} << 30)) throw Trouble("The server's disk is too full for a copy of the data.");
}

// ---- The copy -------------------------------------------------------------------------------------------------------

duckdb_database g_db;

std::string named(Text s) {
  std::string out = "\"";
  for (char c : s) { if (c == '"') out += '"'; out += c; }
  return out + "\"";
}
std::string literal(Text s) {
  std::string out = "'";
  for (char c : s) { if (c == '\'') out += '\''; out += c; }
  return out + "'";
}

struct Result {
  duckdb_result r{};
  ~Result() { duckdb_destroy_result(&r); }
  Result() = default;
  Result(const Result&) = delete;
  std::string text(idx_t col, idx_t row) {
    char* p = duckdb_value_varchar(&r, col, row);
    std::string out = p ? p : "";
    duckdb_free(p);
    return out;
  }
  idx_t rows() { return duckdb_row_count(&r); }
};

struct Connection {
  duckdb_connection c{};
  Connection() {
    if (duckdb_connect(g_db, &c) != DuckDBSuccess) throw Trouble("no connection");
    if (duckdb_query(c, "USE data", nullptr) != DuckDBSuccess) throw Trouble("the copy is not there");
  }
  ~Connection() { duckdb_disconnect(&c); }
  Connection(const Connection&) = delete;
  std::unique_ptr<Result> run(const std::string& sql) {
    auto out = std::make_unique<Result>();
    if (duckdb_query(c, sql.c_str(), &out->r) != DuckDBSuccess) {
      const char* why = duckdb_result_error(&out->r);
      throw Trouble(why ? why : "a statement failed");
    }
    return out;
  }
};

struct Column { std::string name; char type; };

struct Table {
  uint32_t tablet = 0;
  std::string schema, name;
  std::vector<Column> columns;
  std::unordered_map<std::string, size_t> at;
  std::set<std::string, std::less<>> hidden;
  // As the schema of the app has them, if it is enforced.
  std::vector<Column> declared;
  bool enforced = false, fresh = false;
  duckdb_appender appender = nullptr;
  duckdb_data_chunk chunk = nullptr;
  idx_t rows = 0;
  uint64_t used = 0;
  std::string path() const { return named(schema) + "." + named(name); }
  void index() {
    at.clear();
    for (size_t i = 0; i < columns.size(); i++) at[lower(columns[i].name)] = i;
  }
};

struct Put { bool there; std::string body; };

constexpr char kRescued[] = "_convex_rescued";

// What writes. Only one thread uses it.
struct Writer {
  Connection db;
  std::map<uint32_t, Table> tables;
  std::map<std::pair<uint32_t, std::string>, Put> puts;
  size_t puts_size = 0;
  bool open = false, broken = true;
  uint64_t clock = 0;

  ~Writer() { drop_appenders(); }

  void begin() { if (!open) db.run("BEGIN TRANSACTION"), open = true; }

  void drop_appenders() {
    for (auto& [_, t] : tables) close(t, false);
  }

  // Forgets what this round has done, and looks at what there is.
  void restart() {
    drop_appenders();
    if (open) db.run("ROLLBACK"), open = false;
    puts.clear();
    puts_size = 0;
    tables.clear();
    auto all = db.run("SELECT tablet, path, name FROM _opencvx.tables");
    for (idx_t i = 0; i < all->rows(); i++) {
      Table& t = tables[static_cast<uint32_t>(std::stoul(all->text(0, i)))];
      t.tablet = static_cast<uint32_t>(std::stoul(all->text(0, i)));
      t.schema = all->text(1, i);
      t.name = all->text(2, i);
    }
    std::map<std::pair<std::string, std::string>, Table*> by;
    for (auto& [_, t] : tables) by[{t.schema, t.name}] = &t;
    auto cs = db.run("SELECT schema_name, table_name, column_name, data_type FROM duckdb_columns() WHERE database_name = current_database() ORDER BY column_index");
    for (idx_t i = 0; i < cs->rows(); i++) {
      auto it = by.find({cs->text(0, i), cs->text(1, i)});
      if (it == by.end()) continue;
      std::string type = cs->text(3, i);
      char k = type == "VARCHAR" ? 's' : type == "DOUBLE" ? 'n' : type == "BIGINT" ? 'i' : type == "BOOLEAN" ? 'b' : type == "BLOB" ? 'x' : 'j';
      it->second->columns.push_back({cs->text(2, i), k});
    }
    for (auto& [_, t] : tables) t.index();
    broken = false;
  }

  std::string state() {
    auto r = db.run("SELECT through, token FROM _opencvx.state");
    std::string out = "{\"through\":\"" + r->text(0, 0) + "\",\"token\":";
    push_json(out, r->text(1, 0));
    auto size = db.run("SELECT block_size * total_blocks FROM pragma_database_size() WHERE database_name = 'data'");
    return out + ",\"bytes\":" + size->text(0, 0) + "}";
  }

  void close(Table& t, bool keep = true) {
    if (!t.appender) return;
    if (keep) flush(t);
    duckdb_state done = keep ? duckdb_appender_close(t.appender) : DuckDBSuccess;
    std::string why;
    if (done != DuckDBSuccess) {
      duckdb_error_data e = duckdb_appender_error_data(t.appender);
      const char* text = duckdb_error_data_message(e);
      why = text ? text : "rows cannot be written";
      duckdb_destroy_error_data(&e);
    }
    if (!keep) duckdb_appender_clear(t.appender);
    duckdb_appender_destroy(&t.appender);
    duckdb_destroy_data_chunk(&t.chunk);
    t.appender = nullptr;
    t.chunk = nullptr;
    t.rows = 0;
    if (!why.empty()) throw Trouble(why);
  }

  void flush(Table& t) {
    if (!t.rows) return;
    duckdb_data_chunk_set_size(t.chunk, t.rows);
    if (duckdb_append_data_chunk(t.appender, t.chunk) != DuckDBSuccess) {
      duckdb_error_data e = duckdb_appender_error_data(t.appender);
      std::string why = duckdb_error_data_message(e) ?: "rows cannot be added";
      duckdb_destroy_error_data(&e);
      t.rows = 0;
      throw Trouble(why);
    }
    duckdb_data_chunk_reset(t.chunk);
    t.rows = 0;
  }

  void ready(Table& t) {
    t.used = ++clock;
    if (t.appender) return;
    size_t many = 0;
    Table* oldest = nullptr;
    for (auto& [_, o] : tables) if (o.appender) {
      many++;
      if (!oldest || o.used < oldest->used) oldest = &o;
    }
    if (many >= kMaxOpen) close(*oldest);
    if (duckdb_appender_create(db.c, t.schema.c_str(), t.name.c_str(), &t.appender) != DuckDBSuccess) {
      duckdb_appender_destroy(&t.appender);
      t.appender = nullptr;
      throw Trouble("no appender for " + t.path());
    }
    std::vector<duckdb_logical_type> types;
    for (idx_t i = 0; i < t.columns.size(); i++) types.push_back(duckdb_appender_column_type(t.appender, i));
    t.chunk = duckdb_create_data_chunk(types.data(), types.size());
    for (auto& x : types) duckdb_destroy_logical_type(&x);
    t.rows = 0;
  }

  void add_column(Table& t, Text name, char type) {
    begin();
    close(t);
    db.run("ALTER TABLE " + t.path() + " ADD COLUMN " + named(name) + " " + sql_type(type));
    t.columns.push_back({std::string(name), type});
    t.index();
  }

  // A column whose values have more than one type is JSON from now on.
  void widen(Table& t, Column& c) {
    begin();
    close(t);
    std::string n = named(c.name), as = "to_json(" + n + ")";
    if (c.type == 'x') as = "to_json(to_base64(" + n + "))";
    if (c.type == 'n') as = "CASE WHEN NOT isfinite(" + n + ") THEN to_json(CASE WHEN isnan(" + n + ") THEN 'NaN' WHEN " + n + " > 0 THEN 'Infinity' ELSE '-Infinity' END) WHEN " + n + " = trunc(" + n + ") AND abs(" + n + ") < 1e15 THEN to_json(" + n + "::BIGINT) ELSE to_json(" + n + ") END";
    db.run("ALTER TABLE " + t.path() + " ALTER COLUMN " + n + " TYPE JSON USING CASE WHEN " + n + " IS NULL THEN NULL ELSE " + as + " END");
    c.type = 'j';
  }

  // The other way round, once the schema of the app says so and all values agree.
  void narrow(Table& t, Column& c, char to) {
    const char* kinds = to == 's' ? "'VARCHAR'" : to == 'n' ? "'DOUBLE','BIGINT','UBIGINT'" : to == 'i' ? "'BIGINT','UBIGINT'" : to == 'b' ? "'BOOLEAN'" : nullptr;
    if (!kinds) return;
    begin();
    close(t);
    std::string n = named(c.name);
    if (db.run("SELECT 1 FROM " + t.path() + " WHERE json_type(" + n + ") NOT IN (" + kinds + ") LIMIT 1")->rows()) return;
    // Rows that are deleted already are changed too, and those need not agree.
    db.run("ALTER TABLE " + t.path() + " ALTER COLUMN " + n + " TYPE " + sql_type(to) + " USING TRY_CAST(" + n + "->>'$' AS " + sql_type(to) + ")");
    c.type = to;
  }

  // u32 n, then of each: u32 tablet, text schema, text name, u8 enforced, u32 n of columns: (text name, u8 type)*, u32 n: text hidden*
  std::string take_tables(Reader r) {
    begin();
    std::string out = "{\"new\":[";
    std::map<uint32_t, Table> want;
    for (uint32_t n = r.number<uint32_t>(); n; n--) {
      Table t;
      t.tablet = r.number<uint32_t>();
      t.schema = r.text();
      t.name = r.text();
      t.enforced = r.number<uint8_t>();
      for (uint32_t m = r.number<uint32_t>(); m; m--) {
        std::string name(r.text());
        t.declared.push_back({name, static_cast<char>(r.number<uint8_t>())});
      }
      for (uint32_t m = r.number<uint32_t>(); m; m--) t.hidden.insert(std::string(r.text()));
      want[t.tablet] = std::move(t);
    }
    // Names are free before others take them.
    std::vector<uint32_t> gone;
    for (auto& [n, t] : tables) {
      auto it = want.find(n);
      if (it != want.end() && it->second.schema == t.schema && it->second.name == t.name) continue;
      close(t, false);
      db.run("DROP TABLE " + t.path());
      db.run("DELETE FROM _opencvx.tables WHERE tablet = " + std::to_string(n));
      gone.push_back(n);
    }
    for (uint32_t n : gone) tables.erase(n);
    for (auto& [n, w] : want) {
      auto [it, fresh] = tables.try_emplace(n);
      Table& t = it->second;
      if (fresh) {
        out += (out.back() == '[' ? "" : ",") + std::to_string(n);
        t.tablet = n;
        t.schema = w.schema;
        t.name = w.name;
        t.fresh = true;
        t.columns = {{"_id", 's'}, {"_creationTime", 'n'}};
        std::set<std::string> known = {"_id", "_creationtime"};
        for (auto& c : w.declared) if (t.columns.size() < kMaxColumns && known.insert(lower(c.name)).second) t.columns.push_back(c);
        std::string list;
        for (auto& c : t.columns) list += (list.empty() ? "" : ", ") + named(c.name) + " " + sql_type(c.type);
        db.run("CREATE SCHEMA IF NOT EXISTS " + named(t.schema));
        db.run("CREATE TABLE " + t.path() + " (" + list + ")");
        db.run("INSERT INTO _opencvx.tables VALUES (" + std::to_string(n) + ", " + literal(t.schema) + ", " + literal(t.name) + ")");
        t.index();
      }
      t.hidden = std::move(w.hidden);
      t.declared = std::move(w.declared);
      t.enforced = w.enforced;
      for (auto& c : t.declared) if (!fresh && !t.at.contains(lower(c.name)) && t.columns.size() < kMaxColumns) add_column(t, c.name, c.type);
    }
    return out + "]}";
  }

  struct Cell { size_t column; Text value; char kind; };
  // The fields of documents, with the end of each document.
  std::vector<Cell> cells;
  std::vector<size_t> ends;
  // Fields that got no column of their own.
  std::vector<std::string> rest;

  // Adds documents to a table. What they need of columns comes first, so that they are written without a stop.
  void append(Table& t, const std::vector<Text>& bodies) {
    cells.clear();
    ends.clear();
    rest.clear();
    std::string room;
    // Only positions of columns that stay are noted: columns are added at the end.
    for (Text b : bodies) {
      std::string extra;
      for (size_t at = 1; at + 1 < b.size();) {
        if (b[at] == ',') at++;
        Text key = pass(b, at);
        at++;
        Text value = pass(b, at);
        char kind = kind_of(value);
        Text name = plain(key, room);
        if (t.hidden.contains(name)) continue;
        auto it = t.at.find(lower(name));
        if (it == t.at.end()) {
          if (!kind) continue;
          if (t.columns.size() < kMaxColumns) {
            add_column(t, name, kind);
            it = t.at.find(lower(name));
          }
        }
        if (it == t.at.end() || t.columns[it->second].name != name) {
          extra += extra.empty() ? "{" : ",";
          extra += key;
          extra += ':';
          push_clean(extra, value);
          continue;
        }
        Column& c = t.columns[it->second];
        if (kind && c.type != 'j' && c.type != kind) widen(t, c);
        if (kind) cells.push_back({it->second, value, kind});
      }
      ends.push_back(cells.size());
      if (!extra.empty()) {
        extra += '}';
        if (!t.at.contains(kRescued)) add_column(t, kRescued, 'j');
      }
      rest.push_back(std::move(extra));
    }
    ready(t);
    size_t from = 0;
    std::string made;
    for (size_t i = 0; i < bodies.size(); i++) {
      for (size_t c = 0; c < t.columns.size(); c++) {
        duckdb_vector v = duckdb_data_chunk_get_vector(t.chunk, c);
        duckdb_vector_ensure_validity_writable(v);
        duckdb_validity_set_row_invalid(duckdb_vector_get_validity(v), t.rows);
      }
      auto put = [&](size_t column, auto write) {
        duckdb_vector v = duckdb_data_chunk_get_vector(t.chunk, column);
        write(v, duckdb_vector_get_data(v));
        duckdb_validity_set_row_valid(duckdb_vector_get_validity(v), t.rows);
      };
      auto text = [&](size_t column, Text s) { put(column, [&](duckdb_vector v, void*) { duckdb_vector_assign_string_element_len(v, t.rows, s.data(), s.size()); }); };
      for (; from < ends[i]; from++) {
        const Cell& x = cells[from];
        switch (t.columns[x.column].type) {
          case 's': text(x.column, plain(x.value, room)); break;
          case 'x': text(x.column, special(x.value)); break;
          case 'n': put(x.column, [&](duckdb_vector, void* p) { static_cast<double*>(p)[t.rows] = number_of(x.value); }); break;
          case 'i': put(x.column, [&](duckdb_vector, void* p) { static_cast<int64_t*>(p)[t.rows] = bits_of<int64_t>(x.value); }); break;
          case 'b': put(x.column, [&](duckdb_vector, void* p) { static_cast<bool*>(p)[t.rows] = x.value[0] == 't'; }); break;
          default:
            made.clear();
            push_clean(made, x.value);
            text(x.column, made);
        }
      }
      if (!rest[i].empty()) text(t.at.at(kRescued), rest[i]);
      if (++t.rows == duckdb_vector_size()) flush(t);
    }
  }

  void load(Reader r) {
    leave_room();
    begin();
    std::map<uint32_t, std::vector<Text>> of;
    while (!r.s.empty()) {
      uint32_t tablet = r.number<uint32_t>();
      of[tablet].push_back(r.text());
    }
    for (auto& [n, bodies] : of) if (auto it = tables.find(n); it != tables.end()) append(it->second, bodies);
  }

  void change(Reader r) {
    leave_room();
    begin();
    while (!r.s.empty()) {
      uint32_t tablet = r.number<uint32_t>();
      std::string id(r.text());
      bool there = r.number<uint8_t>();
      Text body = r.text();
      if (!tables.contains(tablet)) continue;
      puts_size += body.size() + id.size() + 64;
      // The last one counts.
      puts[{tablet, std::move(id)}] = {there, std::string(body)};
    }
    if (puts_size > kMaxPuts) settle();
  }

  // Writes what has changed.
  void settle() {
    for (auto it = puts.begin(); it != puts.end();) {
      Table& t = tables.at(it->first.first);
      std::vector<Text> bodies;
      close(t);
      db.run("CREATE OR REPLACE TEMP TABLE changed (id VARCHAR)");
      duckdb_appender a;
      if (duckdb_appender_create_ext(db.c, "temp", nullptr, "changed", &a) != DuckDBSuccess) {
        duckdb_appender_destroy(&a);
        throw Trouble("no appender for what has changed");
      }
      for (; it != puts.end() && it->first.first == t.tablet; ++it) {
        duckdb_append_varchar_length(a, it->first.second.data(), it->first.second.size());
        duckdb_appender_end_row(a);
        if (it->second.there) bodies.push_back(it->second.body);
      }
      duckdb_state done = duckdb_appender_close(a);
      duckdb_appender_destroy(&a);
      if (done != DuckDBSuccess) throw Trouble("what has changed cannot be noted");
      db.run("DELETE FROM " + t.path() + " WHERE _id IN (SELECT id FROM temp.changed)");
      append(t, bodies);
    }
    puts.clear();
    puts_size = 0;
  }

  void finish(Reader r) {
    begin();
    uint64_t through = r.number<uint64_t>();
    std::string token(r.text());
    bool strict = r.number<uint8_t>();
    settle();
    for (auto& [_, t] : tables) {
      close(t);
      // Documents come in the order of their IDs, but most questions are about a time.
      if (t.fresh && db.run("SELECT 1 FROM (SELECT _creationTime AS a, lag(_creationTime) OVER () AS b FROM " + t.path() + ") WHERE a < b LIMIT 1")->rows()) {
        db.run("CREATE TABLE _opencvx.sorted AS FROM " + t.path() + " ORDER BY _creationTime");
        db.run("DROP TABLE " + t.path());
        // A table cannot move to another schema.
        db.run("CREATE TABLE " + t.path() + " AS FROM _opencvx.sorted");
        db.run("DROP TABLE _opencvx.sorted");
      }
      t.fresh = false;
      if (!strict || !t.enforced) continue;
      std::map<std::string, char> is;
      for (auto& c : t.declared) is[c.name] = c.type;
      for (size_t i = 2; i < t.columns.size();) {
        Column& c = t.columns[i];
        auto it = is.find(c.name);
        if (it == is.end() && c.name != kRescued) {
          db.run("ALTER TABLE " + t.path() + " DROP COLUMN " + named(c.name));
          t.columns.erase(t.columns.begin() + static_cast<long>(i));
          t.index();
          continue;
        }
        if (it != is.end() && c.type == 'j' && it->second != 'j') narrow(t, c, it->second);
        i++;
      }
    }
    db.run("UPDATE _opencvx.state SET through = " + std::to_string(through) + ", token = " + literal(token));
    db.run("COMMIT");
    open = false;
  }
};

// ---- Questions ------------------------------------------------------------------------------------------------------

struct Parameter { std::string name; char type; std::string value; };

struct Question {
  std::string key, sql;
  std::vector<Parameter> with;
  std::vector<uint64_t> tasks;
  Clock::time_point until;
  uint32_t patience = 0;
  // Of the worker that has it.
  duckdb_connection runs = nullptr;
  bool late = false;
};

struct Kept { std::string answer; uint64_t version; Clock::time_point at; };

// `g_mu` guards all of this.
std::mutex g_mu;
std::condition_variable g_some;
std::deque<std::shared_ptr<Question>> g_waiting;
std::vector<std::shared_ptr<Question>> g_running;
std::map<std::string, Kept> g_kept;
size_t g_kept_size = 0;
uint64_t g_version = 0;
Clock::time_point g_fresh{};
uint64_t g_as_of = 0;
std::string g_why = "The copy of this deployment's data is being made. Ask again in a moment.";

// `:name` is how Convex writes parameters, and `$name` how DuckDB does. Only names that were given count, so that `a[1:n]` and
// casts stay what they are, and nothing inside of quotes and comments is touched.
std::string with_dollars(Text s, const std::vector<Parameter>& with) {
  std::string out;
  auto word = [](char c) { return isalnum(static_cast<unsigned char>(c)) || c == '_'; };
  for (size_t i = 0; i < s.size();) {
    char c = s[i];
    size_t end = i + 1;
    if (c == '\'' || c == '"') {
      // With an E before it a string has escapes.
      bool escapes = c == '\'' && i > 0 && (s[i - 1] == 'e' || s[i - 1] == 'E') && (i == 1 || !word(s[i - 2]));
      while (end < s.size() && s[end] != c) end += escapes && s[end] == '\\' ? 2 : 1;
      end++;
    } else if (s.substr(i, 2) == "--") {
      end = s.find('\n', i);
    } else if (s.substr(i, 2) == "/*") {
      size_t depth = 1;
      for (end = i + 2; end < s.size() && depth; end++) {
        if (s.substr(end, 2) == "/*") depth++, end++;
        else if (s.substr(end, 2) == "*/") depth--, end++;
      }
    } else if (c == '$' && (i == 0 || !word(s[i - 1]))) {
      size_t close = i + 1;
      while (close < s.size() && word(s[close])) close++;
      if (close < s.size() && s[close] == '$') {
        Text tag = s.substr(i, close - i + 1);
        size_t last = s.find(tag, close + 1);
        end = last == Text::npos ? s.size() : last + tag.size();
      }
    } else if (s.substr(i, 2) == "::") {
      end = i + 2;
    } else if (c == ':') {
      while (end < s.size() && word(s[end])) end++;
      Text name = s.substr(i + 1, end - i - 1);
      bool known = false;
      for (auto& p : with) known = known || p.name == name;
      if (known) { out += '$'; out += name; i = end; continue; }
      end = i + 1;
    }
    end = std::min(end, s.size());
    out += s.substr(i, end - i);
    i = end;
  }
  return out;
}

struct Buffer {
  std::string out;
  void check() { if (out.size() > kMaxAnswer) throw Trouble("The answer has more than 8 MiB. Add a LIMIT, or let the query count and sum."); }
};

std::string day_text(int32_t days) {
  duckdb_date_struct d = duckdb_from_date({days});
  char out[40];
  snprintf(out, sizeof out, d.year < 0 || d.year > 9999 ? "%+07d-%02d-%02d" : "%04d-%02d-%02d", d.year, d.month, d.day);
  return out;
}
std::string clock_text(int64_t us) {
  char out[40];
  int n = snprintf(out, sizeof out, "%02d:%02d:%02d", static_cast<int>(us / 3600000000), static_cast<int>(us / 60000000 % 60), static_cast<int>(us / 1000000 % 60));
  int part = static_cast<int>(us % 1000000);
  if (part % 1000 == 0) snprintf(out + n, sizeof out - static_cast<size_t>(n), ".%03d", part / 1000);
  else snprintf(out + n, sizeof out - static_cast<size_t>(n), ".%06d", part);
  return out;
}
std::string moment_text(int64_t us) {
  if (us == INT64_MAX) return "infinity";
  if (us == -INT64_MAX) return "-infinity";
  int64_t day = us / 86400000000, rest = us % 86400000000;
  if (rest < 0) rest += 86400000000, day--;
  return day_text(static_cast<int32_t>(day)) + "T" + clock_text(rest) + "Z";
}

std::string wide_text(unsigned __int128 v, bool minus) {
  std::string out;
  do out.insert(out.begin(), static_cast<char>('0' + static_cast<int>(v % 10))); while (v /= 10);
  return minus ? "-" + out : out;
}
// A number that JavaScript would round is a text.
void push_wide(std::string& out, unsigned __int128 v, bool minus, uint8_t scale = 0) {
  std::string digits = wide_text(v, false);
  if (scale) {
    if (digits.size() <= scale) digits.insert(0, scale + 1 - digits.size(), '0');
    digits.insert(digits.size() - scale, ".");
  }
  if (minus) digits.insert(0, "-");
  bool safe = v <= 9007199254740991;
  out += safe ? digits : "\"" + digits + "\"";
}

std::string type_name(duckdb_logical_type t) {
  if (char* alias = duckdb_logical_type_get_alias(t)) {
    std::string out = alias;
    duckdb_free(alias);
    return out;
  }
  switch (duckdb_get_type_id(t)) {
    case DUCKDB_TYPE_BOOLEAN: return "BOOLEAN";
    case DUCKDB_TYPE_TINYINT: return "TINYINT";
    case DUCKDB_TYPE_SMALLINT: return "SMALLINT";
    case DUCKDB_TYPE_INTEGER: return "INTEGER";
    case DUCKDB_TYPE_BIGINT: return "BIGINT";
    case DUCKDB_TYPE_UTINYINT: return "UTINYINT";
    case DUCKDB_TYPE_USMALLINT: return "USMALLINT";
    case DUCKDB_TYPE_UINTEGER: return "UINTEGER";
    case DUCKDB_TYPE_UBIGINT: return "UBIGINT";
    case DUCKDB_TYPE_FLOAT: return "FLOAT";
    case DUCKDB_TYPE_DOUBLE: return "DOUBLE";
    case DUCKDB_TYPE_HUGEINT: return "HUGEINT";
    case DUCKDB_TYPE_UHUGEINT: return "UHUGEINT";
    case DUCKDB_TYPE_DECIMAL: return "DECIMAL(" + std::to_string(duckdb_decimal_width(t)) + "," + std::to_string(duckdb_decimal_scale(t)) + ")";
    case DUCKDB_TYPE_VARCHAR: return "VARCHAR";
    case DUCKDB_TYPE_BLOB: return "BLOB";
    case DUCKDB_TYPE_DATE: return "DATE";
    case DUCKDB_TYPE_TIME: return "TIME";
    case DUCKDB_TYPE_TIMESTAMP: return "TIMESTAMP";
    case DUCKDB_TYPE_TIMESTAMP_S: return "TIMESTAMP_S";
    case DUCKDB_TYPE_TIMESTAMP_MS: return "TIMESTAMP_MS";
    case DUCKDB_TYPE_TIMESTAMP_NS: return "TIMESTAMP_NS";
    case DUCKDB_TYPE_TIMESTAMP_TZ: return "TIMESTAMP WITH TIME ZONE";
    case DUCKDB_TYPE_INTERVAL: return "INTERVAL";
    case DUCKDB_TYPE_UUID: return "UUID";
    case DUCKDB_TYPE_ENUM: return "ENUM";
    case DUCKDB_TYPE_LIST: return "LIST";
    case DUCKDB_TYPE_ARRAY: return "ARRAY";
    case DUCKDB_TYPE_STRUCT: return "STRUCT";
    case DUCKDB_TYPE_MAP: return "MAP";
    case DUCKDB_TYPE_SQLNULL: return "NULL";
    default: return "";
  }
}

struct Type {
  duckdb_logical_type t;
  explicit Type(duckdb_logical_type t) : t(t) {}
  ~Type() { duckdb_destroy_logical_type(&t); }
  Type(const Type&) = delete;
};

void push_value(Buffer& b, duckdb_vector v, duckdb_logical_type type, idx_t i) {
  uint64_t* valid = duckdb_vector_get_validity(v);
  if (valid && !duckdb_validity_row_is_valid(valid, i)) { b.out += "null"; return; }
  void* p = duckdb_vector_get_data(v);
  auto at = [&]<class T>(T) { return static_cast<T*>(p)[i]; };
  auto quoted = [&](const std::string& s) { b.out += '"'; b.out += s; b.out += '"'; };
  auto text = [&] {
    duckdb_string_t* s = static_cast<duckdb_string_t*>(p) + i;
    return Text(duckdb_string_t_data(s), duckdb_string_t_length(*s));
  };
  auto huge = [&](duckdb_hugeint h, uint8_t scale) {
    __int128 n = static_cast<__int128>(h.upper) << 64 | h.lower;
    push_wide(b.out, n < 0 ? -static_cast<unsigned __int128>(n) : static_cast<unsigned __int128>(n), n < 0, scale);
  };
  switch (duckdb_get_type_id(type)) {
    case DUCKDB_TYPE_SQLNULL: b.out += "null"; break;
    case DUCKDB_TYPE_BOOLEAN: b.out += at(bool{}) ? "true" : "false"; break;
    case DUCKDB_TYPE_TINYINT: b.out += std::to_string(at(int8_t{})); break;
    case DUCKDB_TYPE_SMALLINT: b.out += std::to_string(at(int16_t{})); break;
    case DUCKDB_TYPE_INTEGER: b.out += std::to_string(at(int32_t{})); break;
    case DUCKDB_TYPE_BIGINT: b.out += whole_text(at(int64_t{})); break;
    case DUCKDB_TYPE_UTINYINT: b.out += std::to_string(at(uint8_t{})); break;
    case DUCKDB_TYPE_USMALLINT: b.out += std::to_string(at(uint16_t{})); break;
    case DUCKDB_TYPE_UINTEGER: b.out += std::to_string(at(uint32_t{})); break;
    case DUCKDB_TYPE_UBIGINT: push_wide(b.out, at(uint64_t{}), false); break;
    case DUCKDB_TYPE_FLOAT: b.out += number_text(at(float{})); break;
    case DUCKDB_TYPE_DOUBLE: b.out += number_text(at(double{})); break;
    case DUCKDB_TYPE_HUGEINT: huge(at(duckdb_hugeint{}), 0); break;
    case DUCKDB_TYPE_UHUGEINT: {
      duckdb_uhugeint h = at(duckdb_uhugeint{});
      push_wide(b.out, static_cast<unsigned __int128>(h.upper) << 64 | h.lower, false);
      break;
    }
    case DUCKDB_TYPE_DECIMAL: {
      uint8_t scale = duckdb_decimal_scale(type);
      duckdb_type inner = duckdb_decimal_internal_type(type);
      if (inner == DUCKDB_TYPE_HUGEINT) { huge(at(duckdb_hugeint{}), scale); break; }
      int64_t n = inner == DUCKDB_TYPE_SMALLINT ? at(int16_t{}) : inner == DUCKDB_TYPE_INTEGER ? at(int32_t{}) : at(int64_t{});
      push_wide(b.out, n < 0 ? -static_cast<unsigned __int128>(n) : static_cast<unsigned __int128>(n), n < 0, scale);
      break;
    }
    case DUCKDB_TYPE_VARCHAR:
      if (type_name(type) == "JSON") b.out += text(); else push_json(b.out, text());
      break;
    case DUCKDB_TYPE_BLOB: quoted(base64(reinterpret_cast<const uint8_t*>(text().data()), text().size())); break;
    case DUCKDB_TYPE_DATE: {
      int32_t d = at(int32_t{});
      quoted(d == INT32_MAX ? "infinity" : d == -INT32_MAX ? "-infinity" : day_text(d));
      break;
    }
    case DUCKDB_TYPE_TIME: quoted(clock_text(at(int64_t{}))); break;
    case DUCKDB_TYPE_TIMESTAMP:
    case DUCKDB_TYPE_TIMESTAMP_TZ: quoted(moment_text(at(int64_t{}))); break;
    // What does not fit into microseconds is infinite there too.
    case DUCKDB_TYPE_TIMESTAMP_S: { int64_t n = at(int64_t{}); quoted(moment_text(std::abs(n) > INT64_MAX / 1000000 ? n : n * 1000000)); break; }
    case DUCKDB_TYPE_TIMESTAMP_MS: { int64_t n = at(int64_t{}); quoted(moment_text(std::abs(n) > INT64_MAX / 1000 ? n : n * 1000)); break; }
    case DUCKDB_TYPE_TIMESTAMP_NS: { int64_t n = at(int64_t{}); quoted(moment_text(std::abs(n) == INT64_MAX ? n : n / 1000)); break; }
    case DUCKDB_TYPE_INTERVAL: {
      duckdb_interval n = at(duckdb_interval{});
      b.out += "{\"months\":" + std::to_string(n.months) + ",\"days\":" + std::to_string(n.days) + ",\"microseconds\":" + whole_text(n.micros) + "}";
      break;
    }
    case DUCKDB_TYPE_UUID: {
      duckdb_hugeint h = at(duckdb_hugeint{});
      char out[40];
      uint64_t hi = static_cast<uint64_t>(h.upper) ^ uint64_t{1} << 63;
      snprintf(out, sizeof out, "%08x-%04x-%04x-%04x-%012llx", static_cast<unsigned>(hi >> 32), static_cast<unsigned>(hi >> 16 & 0xffff), static_cast<unsigned>(hi & 0xffff), static_cast<unsigned>(h.lower >> 48), static_cast<unsigned long long>(h.lower & 0xffffffffffff));
      quoted(out);
      break;
    }
    case DUCKDB_TYPE_ENUM: {
      duckdb_type inner = duckdb_enum_internal_type(type);
      char* s = duckdb_enum_dictionary_value(type, inner == DUCKDB_TYPE_UTINYINT ? at(uint8_t{}) : inner == DUCKDB_TYPE_USMALLINT ? at(uint16_t{}) : at(uint32_t{}));
      push_json(b.out, s ? s : "");
      duckdb_free(s);
      break;
    }
    case DUCKDB_TYPE_LIST:
    case DUCKDB_TYPE_MAP: {
      bool map = duckdb_get_type_id(type) == DUCKDB_TYPE_MAP;
      duckdb_list_entry e = at(duckdb_list_entry{});
      duckdb_vector inner = duckdb_list_vector_get_child(v);
      Type key(map ? duckdb_map_type_key_type(type) : duckdb_list_type_child_type(type));
      Type value(map ? duckdb_map_type_value_type(type) : nullptr);
      b.out += '[';
      for (idx_t n = 0; n < e.length; n++) {
        if (n) b.out += ',';
        if (!map) push_value(b, inner, key.t, e.offset + n);
        else {
          b.out += '[';
          push_value(b, duckdb_struct_vector_get_child(inner, 0), key.t, e.offset + n);
          b.out += ',';
          push_value(b, duckdb_struct_vector_get_child(inner, 1), value.t, e.offset + n);
          b.out += ']';
        }
        b.check();
      }
      b.out += ']';
      break;
    }
    case DUCKDB_TYPE_ARRAY: {
      idx_t size = duckdb_array_type_array_size(type);
      Type inner(duckdb_array_type_child_type(type));
      b.out += '[';
      for (idx_t n = 0; n < size; n++) {
        if (n) b.out += ',';
        push_value(b, duckdb_array_vector_get_child(v), inner.t, i * size + n);
        b.check();
      }
      b.out += ']';
      break;
    }
    case DUCKDB_TYPE_STRUCT: {
      b.out += '{';
      for (idx_t n = 0; n < duckdb_struct_type_child_count(type); n++) {
        if (n) b.out += ',';
        char* name = duckdb_struct_type_child_name(type, n);
        push_json(b.out, name);
        duckdb_free(name);
        b.out += ':';
        Type inner(duckdb_struct_type_child_type(type, n));
        push_value(b, duckdb_struct_vector_get_child(v, n), inner.t, i);
      }
      b.out += '}';
      break;
    }
    default: throw Trouble("A value in the answer has a type that cannot be sent. Cast it, for example to VARCHAR.");
  }
}

struct Statement {
  duckdb_extracted_statements all = nullptr;
  duckdb_prepared_statement one = nullptr;
  ~Statement() { duckdb_destroy_prepare(&one); duckdb_destroy_extracted(&all); }
};

std::string answer(Connection& db, const Question& q, uint64_t as_of) {
  auto began = Clock::now();
  Statement s;
  std::string sql = with_dollars(q.sql, q.with);
  idx_t n = duckdb_extract_statements(db.c, sql.c_str(), &s.all);
  if (const char* why = duckdb_extract_statements_error(s.all); why && n == 0) throw Trouble(why);
  if (n != 1) throw Trouble(n ? "Send one statement at a time." : "There is no SQL in this request.");
  if (duckdb_prepare_extracted_statement(db.c, s.all, 0, &s.one) != DuckDBSuccess) throw Trouble(duckdb_prepare_error(s.one));
  // The transaction is read-only besides. This keeps away statements that change no data but do something else.
  duckdb_statement_type is = duckdb_prepared_statement_type(s.one);
  if (is != DUCKDB_STATEMENT_TYPE_SELECT && is != DUCKDB_STATEMENT_TYPE_EXPLAIN) throw Trouble("Only queries are allowed here: this is a copy of the data, and it cannot be changed.");
  for (auto& p : q.with) {
    idx_t i;
    if (duckdb_bind_parameter_index(s.one, &i, p.name.c_str()) != DuckDBSuccess) continue;
    duckdb_state did = DuckDBSuccess;
    if (p.type == '0') did = duckdb_bind_null(s.one, i);
    else if (p.type == 'b') did = duckdb_bind_boolean(s.one, i, p.value == "true");
    else if (p.type == 's') did = duckdb_bind_varchar_length(s.one, i, p.value.data(), p.value.size());
    // A whole number can be a LIMIT, and be compared with both kinds of numbers.
    else if (p.type == 'i') did = duckdb_bind_int64(s.one, i, strtoll(p.value.c_str(), nullptr, 10));
    else did = duckdb_bind_double(s.one, i, strtod(p.value.c_str(), nullptr));
    if (did != DuckDBSuccess) throw Trouble("The parameter " + p.name + " cannot be used.");
  }
  Result r;
  if (duckdb_execute_prepared_streaming(s.one, &r.r) != DuckDBSuccess) {
    const char* why = duckdb_result_error(&r.r);
    throw Trouble(why ? why : "The query failed.");
  }
  Buffer b;
  b.out = "{\"columns\":[";
  std::vector<std::unique_ptr<Type>> types;
  for (idx_t c = 0; c < duckdb_column_count(&r.r); c++) {
    types.push_back(std::make_unique<Type>(duckdb_column_logical_type(&r.r, c)));
    std::string type = type_name(types.back()->t);
    std::string name = duckdb_column_name(&r.r, c);
    if (type.empty()) throw Trouble("The column " + name + " has a type that cannot be sent. Cast it, for example to VARCHAR.");
    b.out += c ? ",{\"name\":" : "{\"name\":";
    push_json(b.out, name);
    b.out += ",\"type\":";
    push_json(b.out, type);
    b.out += '}';
  }
  b.out += "],\"rows\":[";
  bool first = true;
  while (duckdb_data_chunk chunk = duckdb_fetch_chunk(r.r)) {
    std::unique_ptr<duckdb_data_chunk, void (*)(duckdb_data_chunk*)> held(&chunk, [](duckdb_data_chunk* c) { duckdb_destroy_data_chunk(c); });
    for (idx_t i = 0; i < duckdb_data_chunk_get_size(chunk); i++) {
      b.out += first ? "[" : ",[";
      first = false;
      for (idx_t c = 0; c < types.size(); c++) {
        if (c) b.out += ',';
        push_value(b, duckdb_data_chunk_get_vector(chunk, c), types[c]->t, i);
      }
      b.out += ']';
      b.check();
    }
  }
  if (const char* why = duckdb_result_error(&r.r); why && *why) throw Trouble(why);
  b.out += "],\"stats\":{\"elapsedMs\":" + std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - began).count()) + ",\"bytesScanned\":null},\"asOf\":" + std::to_string(as_of) + "}";
  return std::move(b.out);
}

// Whether somebody still waits for the answer. The lock is held.
void tell(const Question& q, Text body) { for (uint64_t t : q.tasks) say(t, body); }

void work() {
  Connection db;
  for (;;) {
    std::shared_ptr<Question> q;
    uint64_t version, as_of;
    {
      std::unique_lock<std::mutex> l(g_mu);
      g_some.wait(l, [] { return !g_waiting.empty() && Clock::now() < g_fresh; });
      q = g_waiting.front();
      g_waiting.pop_front();
      q->runs = db.c;
      g_running.push_back(q);
      version = g_version;
      as_of = g_as_of;
    }
    std::string said;
    bool well = false;
    try {
      db.run("BEGIN TRANSACTION READ ONLY");
      said = answer(db, *q, as_of);
      well = true;
    } catch (const std::exception& e) { said = refusal("InvalidAnalyticsQuery", e.what()); }
    try { db.run("ROLLBACK"); } catch (const Trouble&) { /* It has ended by itself. */ }
    std::lock_guard<std::mutex> l(g_mu);
    q->runs = nullptr;
    std::erase(g_running, q);
    if (q->late) said = refusal("AnalyticsQueryTimedOut", "The query took longer than " + std::to_string(q->patience) + " ms.");
    else if (well && version == g_version && said.size() <= kMaxAnswer) {
      if (g_kept_size + said.size() > kMaxKept) g_kept.clear(), g_kept_size = 0;
      auto [it, fresh] = g_kept.try_emplace(q->key);
      if (!fresh) g_kept_size -= it->second.answer.size();
      it->second = {said, version, Clock::now()};
      g_kept_size += said.size();
    }
    tell(*q, said);
  }
}

void ask(uint64_t task, Reader r) {
  auto q = std::make_shared<Question>();
  q->patience = r.number<uint32_t>();
  q->key = r.s;
  q->sql = r.text();
  for (uint32_t n = r.number<uint32_t>(); n; n--) {
    Parameter p;
    p.name = r.text();
    p.type = static_cast<char>(r.number<uint8_t>());
    p.value = r.text();
    q->with.push_back(std::move(p));
  }
  q->tasks = {task};
  q->until = Clock::now() + std::chrono::milliseconds(q->patience);
  std::lock_guard<std::mutex> l(g_mu);
  auto it = g_kept.find(q->key);
  if (it != g_kept.end() && it->second.version == g_version && Clock::now() < it->second.at + kKept && Clock::now() < g_fresh) return say(task, it->second.answer);
  // Whoever asks what is being asked already gets the same answer.
  for (auto& o : g_waiting) if (o->key == q->key) { o->tasks.push_back(task); return; }
  for (auto& o : g_running) if (o->key == q->key && !o->late) { o->tasks.push_back(task); return; }
  if (g_waiting.size() >= kMaxWaiting) return say(task, refusal("AnalyticsTooBusy", "Too many analytics queries are waiting. Try again later."));
  g_waiting.push_back(std::move(q));
  g_some.notify_one();
}

void forget(uint64_t task) {
  std::lock_guard<std::mutex> l(g_mu);
  for (auto& q : g_running) std::erase(q->tasks, task);
  for (auto& q : g_waiting) std::erase(q->tasks, task);
  std::erase_if(g_waiting, [](auto& q) { return q->tasks.empty(); });
}

// Ends what has taken too long, or what nobody waits for. Twenty times a second.
void look_at_the_clock() {
  std::lock_guard<std::mutex> l(g_mu);
  auto now = Clock::now();
  for (auto& q : g_running) {
    if (now > q->until) q->late = true;
    // Again and again, because it does nothing between two statements.
    if (q->runs && (q->late || q->tasks.empty())) duckdb_interrupt(q->runs);
  }
  std::erase_if(g_waiting, [&](auto& q) {
    if (now <= q->until) return false;
    tell(*q, now < g_fresh ? refusal("AnalyticsTooBusy", "Other analytics queries took all the time. Try again later.") : refusal("AnalyticsNotReady", g_why));
    return true;
  });
  std::erase_if(g_kept, [&](auto& k) {
    if (now < k.second.at + kKept) return false;
    g_kept_size -= k.second.answer.size();
    return true;
  });
  if (now < g_fresh && !g_waiting.empty()) g_some.notify_all();
}

// ---- The process ----------------------------------------------------------------------------------------------------

std::mutex g_write_mu;
std::condition_variable g_write_some;
std::deque<Frame> g_writes;

void write_copy() {
  Writer w;
  for (;;) {
    Frame f;
    {
      std::unique_lock<std::mutex> l(g_write_mu);
      g_write_some.wait(l, [] { return !g_writes.empty(); });
      f = std::move(g_writes.front());
      g_writes.pop_front();
    }
    try {
      if (f.kind == 'H') {
        w.restart();
        say(f.task, w.state());
        continue;
      }
      if (w.broken) throw Trouble("the round has failed");
      if (f.kind == 'T') {
        say(f.task, w.take_tables({f.body}));
        continue;
      }
      if (f.kind == 'W') w.take_tables({std::string_view("\0\0\0\0", 4)});
      if (f.kind == 'L') w.load({f.body});
      if (f.kind == 'D') w.change({f.body});
      if (f.kind == 'C') {
        w.finish({f.body});
        std::lock_guard<std::mutex> l(g_mu);
        g_version++;
        g_kept.clear();
        g_kept_size = 0;
      }
      say(f.task, "{}");
    } catch (const std::exception& e) {
      w.broken = true;
      say(f.task, refusal("AnalyticsCopyFailed", e.what()));
    }
  }
}

#ifdef __linux__
// From here on this process and its threads reach the files under `dir`, and nothing else: no other file, no network, no other
// program, no other process. Kernels that cannot do that leave it to the user it runs as and to DuckDB's own settings.
void wall_in(const char* dir) {
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return;
  long version = syscall(SYS_landlock_create_ruleset, nullptr, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (version > 0) {
    // All rights of the first version, and of the third the right to cut a file.
    landlock_ruleset_attr all{};
    all.handled_access_fs = (uint64_t{1} << 13) - 1;
    if (version >= 3) all.handled_access_fs |= uint64_t{1} << 14;
    int rules = static_cast<int>(syscall(SYS_landlock_create_ruleset, &all, sizeof all.handled_access_fs, 0));
    if (rules >= 0) {
      landlock_path_beneath_attr mine{};
      mine.allowed_access = all.handled_access_fs & ~uint64_t{1};
      mine.parent_fd = open(dir, O_PATH | O_CLOEXEC);
      syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &mine, 0);
      close(mine.parent_fd);
      // DuckDB asks how much memory and time the group of this process has, and does not start when it may not know. The first of
      // these stays open, because a file in /proc is another one after it was forgotten.
      for (const char* limits : {"/proc/self/cgroup", "/sys/fs/cgroup"}) {
        landlock_path_beneath_attr read{};
        read.allowed_access = LANDLOCK_ACCESS_FS_READ_FILE;
        read.parent_fd = open(limits, O_PATH | O_CLOEXEC);
        if (read.parent_fd >= 0) syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &read, 0);
      }
      syscall(SYS_landlock_restrict_self, rules, 0);
      close(rules);
    }
  }
#if defined(__x86_64__)
  constexpr uint32_t kArch = AUDIT_ARCH_X86_64;
#else
  constexpr uint32_t kArch = AUDIT_ARCH_AARCH64;
#endif
  std::vector<sock_filter> code = {BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(seccomp_data, arch)), BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, kArch, 1, 0), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
                                   BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(seccomp_data, nr))};
#if defined(__x86_64__)
  // The other names of the same calls.
  code.push_back(BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1));
  code.push_back(BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM));
#endif
  for (long n : {SYS_socket, SYS_socketpair, SYS_connect, SYS_bind, SYS_listen, SYS_accept, SYS_accept4, SYS_execve, SYS_execveat, SYS_ptrace, SYS_process_vm_readv, SYS_process_vm_writev, SYS_kill, SYS_tkill, SYS_pidfd_open, SYS_pidfd_getfd, SYS_pidfd_send_signal, SYS_io_uring_setup, SYS_bpf, SYS_unshare, SYS_setns, SYS_mount, SYS_keyctl, SYS_add_key, SYS_request_key, SYS_userfaultfd, SYS_perf_event_open}) {
    code.push_back(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, static_cast<uint32_t>(n), 0, 1));
    code.push_back(BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM));
  }
  code.push_back(BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
  sock_fprog filter{static_cast<unsigned short>(code.size()), code.data()};
  prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter);
}
#endif

// Becomes the user for this deployment, who owns the directory and nothing else.
void settle_in(const std::string& dir, unsigned long user) {
  if (mkdir(dir.c_str(), 0700) != 0 && errno != EEXIST) throw Trouble("cannot make " + dir + ": " + strerror(errno));
  setpriority(PRIO_PROCESS, 0, 19);
#ifdef __linux__
  // When memory runs out it goes first, and the disk serves others before it.
  if (FILE* f = fopen("/proc/self/oom_score_adj", "w")) fputs("1000", f), fclose(f);
  syscall(SYS_ioprio_set, 1, 0, 2 << 13 | 7);
  if (user) {
    uid_t id = static_cast<uid_t>(user);
    if (chown(dir.c_str(), id, id) != 0 || setgroups(0, nullptr) != 0 || setresgid(id, id, id) != 0 || setresuid(id, id, id) != 0) throw Trouble(std::string("cannot become another user: ") + strerror(errno));
  }
  if (chdir(dir.c_str()) != 0) throw Trouble("user " + std::to_string(user) + " cannot use " + dir + ". Every directory above it needs the permission x for others");
  wall_in(".");
#else
  if (chdir(dir.c_str()) != 0) throw Trouble("cannot use " + dir);
  (void)user;
#endif
}

void open_copy(const char* memory, const char* threads) {
  duckdb_config config;
  duckdb_create_config(&config);
  std::string most = std::string(memory) + "MiB";
  // What a question may put on the disk when it needs more than the memory.
  std::string spill = std::to_string(std::min(disk().free / 4, uint64_t{20} << 30)) + "B";
  std::error_code none;
  std::filesystem::remove_all("tmp", none);
  for (auto [k, v] : std::initializer_list<std::pair<const char*, const char*>>{
           {"memory_limit", most.c_str()}, {"threads", threads}, {"temp_directory", "tmp"}, {"max_temp_directory_size", spill.c_str()}, {"preserve_insertion_order", "true"}, {"autoinstall_known_extensions", "false"}, {"autoload_known_extensions", "false"}, {"allow_community_extensions", "false"}, {"allow_unsigned_extensions", "false"}, {"extension_directory", "none"}, {"secret_directory", "none"}, {"allow_persistent_secrets", "false"}}) {
    if (duckdb_set_config(config, k, v) != DuckDBSuccess) throw Trouble(std::string("no setting ") + k);
  }
  // Its functions are there only once a database is open, and the copy may need them to finish what a crash has cut off. So
  // the first one is empty, and the copy comes to it.
  char* e = nullptr;
  if (duckdb_open_ext(nullptr, &g_db, config, &e) != DuckDBSuccess) throw Trouble(e ? e : "DuckDB does not start");
  duckdb_destroy_config(&config);
  duckdb_connection first;
  if (duckdb_connect(g_db, &first) != DuckDBSuccess) throw Trouble("DuckDB does not start");
  std::string why;
  auto run = [&](const char* sql) {
    Result r;
    if (duckdb_query(first, sql, &r.r) == DuckDBSuccess) return true;
    const char* text = duckdb_result_error(&r.r);
    why = text ? text : "";
    return false;
  };
  for (int tries = 0; tries < 2; tries++) {
    if (run("ATTACH 'copy.db' AS data") && run("USE data") && run("CREATE SCHEMA IF NOT EXISTS _opencvx; CREATE TABLE IF NOT EXISTS _opencvx.state (through UBIGINT, token VARCHAR); CREATE TABLE IF NOT EXISTS _opencvx.tables (tablet UINTEGER, path VARCHAR, name VARCHAR); INSERT INTO _opencvx.state SELECT 0, '' WHERE NOT EXISTS (FROM _opencvx.state)") &&
        // Times in Convex are numbers of milliseconds.
        run("CREATE OR REPLACE MACRO ms_to_timestamp(ms) AS make_timestamp_ms(ms::BIGINT)") && run("SET GLOBAL TimeZone = 'UTC'") && run("SET GLOBAL enable_external_access = false") && run("SET GLOBAL lock_configuration = true")) {
      duckdb_disconnect(&first);
      return;
    }
    if (why.find("lock") != std::string::npos) break;
    // It is only a copy.
    fprintf(stderr, "opencvx-analytics: a copy cannot be opened and is made again: %s\n", why.c_str());
    run("USE memory");
    run("DETACH data");
    for (const char* f : {"copy.db", "copy.db.wal"}) unlink(f);
  }
  throw Trouble(why);
}

}  // namespace

int main(int argc, char** argv) {
  if (argc != 5) return 2;
  try {
    settle_in(argv[1], strtoul(argv[4], nullptr, 10));
    open_copy(argv[2], argv[3]);
    std::thread(write_copy).detach();
    for (size_t i = 0; i < kWorkers; i++) std::thread(work).detach();
    std::thread([] {
      for (;;) {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        look_at_the_clock();
      }
    }).detach();
    for (;;) {
      char head[13];
      if (!read_all(head, sizeof head)) break;
      uint32_t n;
      Frame f;
      memcpy(&n, head, 4);
      f.kind = head[4];
      memcpy(&f.task, head + 5, 8);
      if (n < 9 || n > kMaxFrame) break;
      f.body.resize(n - 9);
      if (!read_all(f.body.data(), f.body.size())) break;
      if (f.kind == 'q') ask(f.task, {f.body});
      else if (f.kind == 'x') forget(f.task);
      else if (f.kind == 'F' || f.kind == 'N') {
        Reader r{f.body};
        std::lock_guard<std::mutex> l(g_mu);
        if (f.kind == 'F') {
          g_fresh = Clock::now() + std::chrono::milliseconds(r.number<uint32_t>());
          g_as_of = r.number<uint64_t>();
          g_some.notify_all();
        } else {
          bool final = r.number<uint8_t>();
          g_why = r.text();
          if (final && Clock::now() >= g_fresh) {
            for (auto& q : g_waiting) tell(*q, refusal("AnalyticsNotReady", g_why));
            g_waiting.clear();
          }
        }
      } else {
        std::lock_guard<std::mutex> l(g_write_mu);
        g_writes.push_back(std::move(f));
        g_write_some.notify_one();
      }
    }
  } catch (const std::exception& e) {
    fprintf(stderr, "opencvx-analytics: %s\n", e.what());
    return 1;
  }
  // DuckDB's file is right at every moment, so there is nothing to put away.
  fflush(nullptr);
  _exit(0);
}
