// The processes that answer analytics queries (native/engine.cpp), one for each deployment that asks, and the copies of the
// data that they hold. src/analytics says what goes into the copies. Included at the end of jsx.cpp.
//
// A copy has a name, and a directory of that name. A question for it waits here until its process runs, and the process keeps it
// until the copy is new enough. The tag of a question, whose answer shows up in jsx_ready like that of a run in V8, is its number
// with the highest bit set. Nothing here waits, because a thread of Blood that waits in C holds up others.
#include <dirent.h>
#include <dlfcn.h>
#include <sys/file.h>

#include <filesystem>

namespace {

using AnClock = std::chrono::steady_clock;
using std::chrono::milliseconds;

// Nobody has to follow a deployment that has not asked for so long, and its process ends.
constexpr auto kAnWanted = std::chrono::minutes(10);
// After so many days without a question a copy is deleted.
constexpr auto kAnKept = std::chrono::hours(24 * 7);
// Processes at once, and the least memory for each. A process has at least a second before another may take its place.
constexpr size_t kAnEngines = 3, kAnLeast = 256;
constexpr auto kAnTurn = std::chrono::seconds(1);
constexpr size_t kAnWaiting = 200, kAnMaxSaid = size_t{10} << 20;
constexpr int kAnSlots = 64;
// A node that is only being restarted finds its copies again. The file `lock` says when it was last there.
constexpr auto kAnAway = std::chrono::minutes(5);

struct AnEngine {
  int fd = -1;
  pid_t pid = 0;
  size_t memory = 0;
  // It gets no more questions, and ends after those that it has.
  bool leaving = false, dead = false;
  // It runs, and has opened its copy.
  bool spoke = false;
  AnClock::time_point since;
  // A long frame holds up only those who send to the same process.
  std::mutex write;
  ~AnEngine() { close(fd); }
};
using AnProcess = std::shared_ptr<AnEngine>;

struct AnCopy {
  AnProcess engine;
  AnClock::time_point asked, due, fresh;
  // Somebody brings it up to date.
  bool round = false;
  uint64_t as_of = 0;
  std::string why;
};

struct AnTask {
  std::string copy;
  AnProcess engine;
  bool question = false, done = false;
  std::string body, said;
  // Until when a question may wait.
  AnClock::time_point until;
};

// Guards all of this.
std::mutex g_an_mu;
std::map<std::string, AnCopy> g_an_copies;
std::map<uint64_t, AnTask> g_an_tasks;
uint64_t g_an_last = 0;
// 0: not begun, 1: ready, -1: not possible here.
int g_an_state = 0;
std::string g_an_dir, g_an_program;
size_t g_an_memory = 0;

std::string an_refusal(const char* code, const std::string& why) { return "{\"code\":\"" + std::string(code) + "\",\"error\":" + json_text(why) + "}"; }

std::string an_root() {
  const char* dir = getenv("OPENCVX_ANALYTICS_DIR");
  return dir && *dir == '/' ? dir : cache_dir("analytics");
}

std::vector<std::string> an_list(const std::string& dir) {
  std::vector<std::string> out;
  std::error_code none;
  for (std::filesystem::directory_iterator it(dir, none), end; !none && it != end; it.increment(none)) if (it->is_directory(none)) out.push_back(it->path().filename().string());
  return out;
}

void an_remove(const std::string& name) {
  std::error_code none;
  std::filesystem::remove_all(g_an_dir + "/" + name, none);
}

int an_lock(const std::string& slot) {
  int fd = open((slot + "/lock").c_str(), O_CREAT | O_RDWR | O_CLOEXEC, 0600);
  if (fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) == 0) return fd;
  if (fd >= 0) close(fd);
  return -1;
}

// Nodes on one machine share a directory, and each has a part of it for as long as it runs. What a node leaves behind
// goes to those that are still there, so that an update of the server does not cost every deployment its copy.
void an_adopt() {
  std::string root = an_root();
  for (auto& slot : an_list(root)) {
    std::string from = root + "/" + slot;
    if (from == g_an_dir) continue;
    int lock = an_lock(from);
    if (lock < 0) continue;
    struct stat last;
    if (fstat(lock, &last) != 0 || time(nullptr) - last.st_mtime < std::chrono::duration_cast<std::chrono::seconds>(kAnAway).count()) {
      close(lock);
      continue;
    }
    for (auto& name : an_list(from)) {
      std::error_code none;
      if (g_an_copies.contains(name) || rename((from + "/" + name).c_str(), (g_an_dir + "/" + name).c_str()) != 0) std::filesystem::remove_all(from + "/" + name, none);
    }
    close(lock);
  }
}

void an_tick();

// The lock is held.
bool an_begin() {
  if (g_an_state) return g_an_state > 0;
  g_an_state = -1;
  Dl_info here;
  char real[PATH_MAX];
  if (!dladdr(reinterpret_cast<void*>(&an_begin), &here) || !realpath(here.dli_fname, real)) return false;
  g_an_program = std::string(real).substr(0, std::string(real).rfind('/')) + "/opencvx-analytics";
  if (access(g_an_program.c_str(), X_OK) != 0) {
    fprintf(stderr, "opencvx: there is no %s, so there are no analytics\n", g_an_program.c_str());
    return false;
  }
  std::string root = an_root();
  for (int i = 0; i < kAnSlots && g_an_dir.empty(); i++) {
    std::string slot = root + "/" + std::to_string(i);
    if (!make_dirs(slot)) break;
    // It stays locked until this process is gone.
    if (an_lock(slot) >= 0) g_an_dir = slot, utimes((slot + "/lock").c_str(), nullptr);
  }
  if (g_an_dir.empty()) {
    fprintf(stderr, "opencvx: no directory for analytics can be made in %s (%s): see docs/analytics.md\n", root.c_str(), strerror(errno));
    return false;
  }
  const char* given = getenv("OPENCVX_ANALYTICS_MEMORY");
  g_an_memory = given && atoll(given) > 0 ? static_cast<size_t>(atoll(given)) : std::max(machine_memory() / 4 >> 20, kAnLeast);
  an_adopt();
  std::thread(an_tick).detach();
  g_an_state = 1;
  return true;
}

void an_finish(uint64_t id, AnTask& t, std::string said) {
  t.said = std::move(said);
  t.done = true;
  t.engine = nullptr;
  if (t.question) ready(id | uint64_t{1} << 63);
}

// Sends a frame, without the lock over everything.
bool an_send(AnEngine& e, char kind, uint64_t task, const std::string& body) {
  std::string out(13, kind);
  uint32_t n = static_cast<uint32_t>(body.size() + 9);
  memcpy(out.data(), &n, 4);
  memcpy(out.data() + 5, &task, 8);
  std::lock_guard<std::mutex> l(e.write);
  if (send_all(e.fd, out) && send_all(e.fd, body)) return true;
  // Half a frame ruins the rest.
  shutdown(e.fd, SHUT_RDWR);
  return false;
}

// Sends the questions that wait for the process of this copy.
void an_hand_over(const std::string& name) {
  std::vector<std::pair<uint64_t, std::string>> all;
  AnProcess e;
  {
    std::lock_guard<std::mutex> l(g_an_mu);
    auto it = g_an_copies.find(name);
    if (it == g_an_copies.end() || !it->second.engine || it->second.engine->leaving) return;
    e = it->second.engine;
    auto now = AnClock::now();
    for (auto& [id, t] : g_an_tasks) {
      if (t.copy != name || !t.question || t.done || t.engine) continue;
      uint32_t left = static_cast<uint32_t>(std::max<int64_t>(1, std::chrono::duration_cast<milliseconds>(t.until - now).count()));
      std::string body(4, 0);
      memcpy(body.data(), &left, 4);
      all.emplace_back(id, body + t.body);
      t.engine = e;
    }
  }
  for (auto& [id, body] : all) an_send(*e, 'q', id, body);
}

void an_read(AnProcess e, std::string name) {
  auto all = [&](char* p, size_t n) {
    while (n) {
      ssize_t got = read(e->fd, p, n);
      if (got < 0 && errno == EINTR) continue;
      if (got <= 0) return false;
      p += got;
      n -= static_cast<size_t>(got);
    }
    return true;
  };
  char head[13];
  while (all(head, sizeof head)) {
    uint32_t n;
    uint64_t id;
    memcpy(&n, head, 4);
    memcpy(&id, head + 5, 8);
    if (n < 9 || n > kAnMaxSaid) break;
    std::string said(n - 9, 0);
    if (!all(said.data(), said.size())) break;
    std::lock_guard<std::mutex> l(g_an_mu);
    e->spoke = true;
    auto it = g_an_tasks.find(id);
    // One deployment's process cannot answer for another.
    if (it != g_an_tasks.end() && it->second.engine == e && !it->second.done) an_finish(id, it->second, std::move(said));
  }
  shutdown(e->fd, SHUT_RDWR);
  kill(e->pid, SIGKILL);
  waitpid(e->pid, nullptr, 0);
  std::lock_guard<std::mutex> l(g_an_mu);
  e->dead = true;
  auto c = g_an_copies.find(name);
  if (c != g_an_copies.end() && c->second.engine == e) {
    c->second.engine = nullptr;
    c->second.fresh = {};
    c->second.due = AnClock::now();
  }
  for (auto& [id, t] : g_an_tasks) if (t.engine == e && !t.done) {
    an_finish(id, t, e->spoke ? an_refusal("AnalyticsQueryFailed", "The process for analytics has ended while it worked on this. A query that needs less memory may help.") : an_refusal("AnalyticsNotReady", "The process for analytics does not start. The server's log says why."));
  }
}

bool an_start(const std::string& name, AnCopy& c, uint64_t user, size_t memory) {
  std::string home = g_an_dir + "/" + name;
  if (mkdir(home.c_str(), 0711) != 0 && errno != EEXIST) return false;
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) return false;
  for (int fd : pair) fcntl(fd, F_SETFD, FD_CLOEXEC);
#ifdef SO_NOSIGPIPE
  int one = 1;
  setsockopt(pair[0], SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
  timeval patience{30, 0};
  setsockopt(pair[0], SOL_SOCKET, SO_SNDTIMEO, &patience, sizeof patience);
  std::string dir = home + "/data", most = std::to_string(memory), threads = std::to_string(std::max(1u, std::thread::hardware_concurrency() / 2)), who = std::to_string(getuid() == 0 ? user : 0);
  char* argv[] = {g_an_program.data(), dir.data(), most.data(), threads.data(), who.data(), nullptr};
  // Nothing of the server's environment, which has the way to the database in it.
  char* envp[] = {nullptr};
  pid_t pid = spawn_with(g_an_program.c_str(), argv, envp, pair[1]);
  close(pair[1]);
  if (!pid) {
    close(pair[0]);
    return false;
  }
  c.engine = std::make_shared<AnEngine>();
  c.engine->fd = pair[0];
  c.engine->pid = pid;
  c.engine->memory = memory;
  c.engine->since = AnClock::now();
  std::thread(an_read, c.engine, name).detach();
  return true;
}

bool an_wanted(const AnCopy& c) { return AnClock::now() < c.asked + kAnWanted; }

// Ten times a second.
void an_tick() {
  for (;;) {
    std::this_thread::sleep_for(milliseconds(100));
    std::lock_guard<std::mutex> l(g_an_mu);
    auto now = AnClock::now();
    std::map<AnEngine*, size_t> busy;
    for (auto& [id, t] : g_an_tasks) {
      if (t.done) continue;
      if (t.engine) busy[t.engine.get()]++;
      else if (t.question && now > t.until) {
        const std::string& why = g_an_copies[t.copy].why;
        an_finish(id, t, an_refusal("AnalyticsNotReady", why.empty() ? "Analytics for other deployments took all the time. Try again later." : why));
      }
    }
    for (auto& [_, c] : g_an_copies) {
      if (!c.engine || busy.contains(c.engine.get()) || c.round) continue;
      if (c.engine->leaving || !an_wanted(c)) shutdown(c.engine->fd, SHUT_RDWR);
    }
  }
}

std::string an_text(const uint8_t* p, size_t n) { return std::string(reinterpret_cast<const char*>(p), n); }

}  // namespace

extern "C" {

// A number for a question, so that its answer finds whoever asks.
uint64_t jsx_an_id() {
  std::lock_guard<std::mutex> l(g_an_mu);
  return ++g_an_last;
}

// Asks a copy: `body` is that of the frame `q` without its time. 0 if too many wait, and -1 if this node has no analytics.
int32_t jsx_an_ask(uint64_t id, const uint8_t* name, size_t name_n, const uint8_t* body, size_t body_n, uint64_t ms) {
  std::string copy = an_text(name, name_n);
  {
    std::lock_guard<std::mutex> l(g_an_mu);
    if (!an_begin()) return -1;
    size_t waiting = 0;
    for (auto& [_, t] : g_an_tasks) waiting += t.question && !t.done && t.copy == copy;
    if (waiting >= kAnWaiting) return 0;
    auto now = AnClock::now();
    AnCopy& c = g_an_copies[copy];
    c.asked = now;
    // It says so in the directory too, for the next node.
    utimes((g_an_dir + "/" + copy).c_str(), nullptr);
    if (!c.round && now >= c.fresh) c.due = std::min(c.due, now);
    AnTask& t = g_an_tasks[id];
    t.copy = copy;
    t.question = true;
    t.body = an_text(body, body_n);
    t.until = now + milliseconds(ms);
  }
  an_hand_over(copy);
  return 1;
}

// The length of the answer to a task, 0 if there is none yet, -1 if there never will be.
int64_t jsx_an_len(uint64_t id) {
  std::lock_guard<std::mutex> l(g_an_mu);
  auto it = g_an_tasks.find(id);
  if (it == g_an_tasks.end()) return -1;
  return it->second.done ? static_cast<int64_t>(it->second.said.size()) : 0;
}

// Takes the answer, if there is one, and ends the task.
void jsx_an_take(uint64_t id, uint8_t* dst, size_t n) {
  AnProcess e;
  {
    std::lock_guard<std::mutex> l(g_an_mu);
    auto it = g_an_tasks.find(id);
    if (it == g_an_tasks.end()) return;
    if (it->second.done) memcpy(dst, it->second.said.data(), std::min(n, it->second.said.size()));
    else e = it->second.engine;
    g_an_tasks.erase(it);
  }
  if (e) an_send(*e, 'x', id, "");
}

// A copy that should be brought up to date: returns the length of its name, or 0 if there is none. Until jsx_an_done nobody else gets it.
size_t jsx_an_next(uint8_t* dst, size_t n) {
  std::lock_guard<std::mutex> l(g_an_mu);
  auto now = AnClock::now();
  auto best = g_an_copies.end();
  for (auto it = g_an_copies.begin(); it != g_an_copies.end(); ++it) {
    if (it->second.round || it->second.due > now || !an_wanted(it->second)) continue;
    if (best == g_an_copies.end() || it->second.due < best->second.due) best = it;
  }
  if (best == g_an_copies.end()) return 0;
  best->second.round = true;
  size_t len = std::min(n, best->first.size());
  memcpy(dst, best->first.data(), len);
  return len;
}

// Sees to it that the process of a copy runs, as `user`. 1 if it does, 0 if others have to make room first, -1 if it does not start.
int32_t jsx_an_open(const uint8_t* name, size_t name_n, uint64_t user) {
  std::string copy = an_text(name, name_n);
  {
    std::lock_guard<std::mutex> l(g_an_mu);
    if (!an_begin()) return -1;
    AnCopy& c = g_an_copies[copy];
    if (c.engine) return c.engine->leaving ? 0 : 1;
    // As many share the memory as want it.
    size_t want = 0, used = 0, many = 0;
    for (auto& [_, o] : g_an_copies) {
      want += an_wanted(o);
      if (o.engine) many++, used += o.engine->memory;
    }
    size_t most = std::clamp(g_an_memory / kAnLeast, size_t{1}, kAnEngines);
    size_t memory = g_an_memory / std::clamp(want, size_t{1}, most);
    if (many >= most || used + memory > g_an_memory) {
      // The one that was asked the longest ago goes, once it has answered what it was asked.
      AnCopy* oldest = nullptr;
      for (auto& [_, o] : g_an_copies) {
        if (!o.engine) continue;
        if (o.engine->leaving) return 0;
        if (AnClock::now() > o.engine->since + kAnTurn && (!oldest || o.asked < oldest->asked)) oldest = &o;
      }
      if (oldest) oldest->engine->leaving = true;
      return 0;
    }
    if (!an_start(copy, c, user, memory)) return -1;
  }
  an_hand_over(copy);
  return 1;
}

// Sends a frame to the process of a copy, and returns the task for its answer. 0 if there is no such process.
uint64_t jsx_an_call(const uint8_t* name, size_t name_n, uint32_t kind, const uint8_t* body, size_t body_n) {
  std::string copy = an_text(name, name_n);
  AnProcess e;
  uint64_t id;
  {
    std::lock_guard<std::mutex> l(g_an_mu);
    auto it = g_an_copies.find(copy);
    if (it == g_an_copies.end() || !it->second.engine || it->second.engine->dead) return 0;
    e = it->second.engine;
    id = ++g_an_last;
    AnTask& t = g_an_tasks[id];
    t.copy = copy;
    t.engine = e;
  }
  an_send(*e, static_cast<char>(kind), id, an_text(body, body_n));
  return id;
}

// The end of a round. With `fresh`, the copy was complete at `as_of`, and may answer for so many milliseconds. The next round is due
// after `again`.
void jsx_an_done(const uint8_t* name, size_t name_n, uint64_t again, uint32_t fresh, uint64_t as_of) {
  std::string copy = an_text(name, name_n), body(12, 0);
  AnProcess e;
  {
    std::lock_guard<std::mutex> l(g_an_mu);
    AnCopy& c = g_an_copies[copy];
    c.round = false;
    auto now = AnClock::now();
    c.due = now + milliseconds(again);
    if (fresh) {
      c.fresh = now + milliseconds(fresh);
      c.as_of = as_of;
      c.why.clear();
      e = c.engine;
    }
  }
  memcpy(body.data(), &fresh, 4);
  memcpy(body.data() + 4, &as_of, 8);
  if (e) an_send(*e, 'F', 0, body);
}

// Why a copy cannot answer yet. If that is `final`, nobody waits any longer.
void jsx_an_why(const uint8_t* name, size_t name_n, const uint8_t* why, size_t why_n, int32_t final) {
  std::string copy = an_text(name, name_n), text = an_text(why, why_n), body(1, static_cast<char>(final != 0));
  AnProcess e;
  {
    std::lock_guard<std::mutex> l(g_an_mu);
    AnCopy& c = g_an_copies[copy];
    c.why = text;
    e = c.engine;
    if (final) for (auto& [id, t] : g_an_tasks) if (t.copy == copy && t.question && !t.done && !t.engine) an_finish(id, t, an_refusal("AnalyticsNotReady", text));
  }
  uint32_t n = static_cast<uint32_t>(text.size());
  body.append(reinterpret_cast<char*>(&n), 4);
  if (e) an_send(*e, 'N', 0, body + text);
}

// When the copy was complete the last time, in ms, or 0. `dst` gets why it cannot answer, if it cannot.
uint64_t jsx_an_state(const uint8_t* name, size_t name_n, uint8_t* dst, size_t n) {
  std::lock_guard<std::mutex> l(g_an_mu);
  auto it = g_an_copies.find(an_text(name, name_n));
  if (it == g_an_copies.end()) return 0;
  memcpy(dst, it->second.why.data(), std::min(n, it->second.why.size()));
  return it->second.as_of;
}

// The names of the copies that this node has, one on each line, and their length. Those that nobody has asked for a week are deleted.
size_t jsx_an_names(uint8_t* dst, size_t n) {
  std::lock_guard<std::mutex> l(g_an_mu);
  // A node that nobody asks makes no directory. But it takes over what is there.
  if (g_an_state == 0 && access(an_root().c_str(), F_OK) != 0) return 0;
  if (!an_begin()) return 0;
  utimes((g_an_dir + "/lock").c_str(), nullptr);
  an_adopt();
  std::string out;
  for (auto& name : an_list(g_an_dir)) {
    struct stat s;
    if (stat((g_an_dir + "/" + name).c_str(), &s) != 0) continue;
    auto it = g_an_copies.find(name);
    bool open = it != g_an_copies.end() && (it->second.engine || it->second.round);
    if (!open && time(nullptr) - s.st_mtime > std::chrono::duration_cast<std::chrono::seconds>(kAnKept).count()) an_remove(name);
    else out += name + "\n";
  }
  memcpy(dst, out.data(), std::min(n, out.size()));
  return out.size();
}

// Deletes a copy. While it is used, it only ends that.
void jsx_an_drop(const uint8_t* name, size_t name_n) {
  std::string copy = an_text(name, name_n);
  if (copy.empty() || copy.find('/') != std::string::npos || copy[0] == '.') return;
  std::lock_guard<std::mutex> l(g_an_mu);
  if (g_an_state <= 0) return;
  auto it = g_an_copies.find(copy);
  if (it != g_an_copies.end()) {
    if (it->second.engine) {
      it->second.engine->leaving = true;
      shutdown(it->second.engine->fd, SHUT_RDWR);
      return;
    }
    if (it->second.round) return;
    for (auto& [_, t] : g_an_tasks) if (t.copy == copy && t.question && !t.done) return;
    g_an_copies.erase(it);
  }
  an_remove(copy);
}

}  // extern "C"
