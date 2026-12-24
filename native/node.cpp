// The way to the processes that run actions in Node.js: a socket to node-executor/keeper.mjs, which is started
// when the first action needs it and again if it is ever lost. Included at the end of jsx.cpp.
//
// Whoever wants something opens a task and sends lines of JSON for it. What the keeper answers waits here, and
// the tag of the task shows up in jsx_ready like that of a run in V8.
#include <spawn.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>

#include <climits>
#include <csignal>
#include <deque>

namespace {

constexpr char kKeeperText[] = {
#embed "../node-executor/keeper.mjs"
};
constexpr char kWorkerText[] = {
#embed "../node-executor/worker.mjs"
};

struct NodeTask {
  uint64_t tag = 0;
  // The keeper that knows of it, by number. It is lost with that one.
  uint64_t keeper = 0;
  std::deque<std::string> said;
};

// `g_node_mu` guards all of this but the socket's writing side, which has a lock of its own, so that a long
// message holds up only those who send too.
std::mutex g_node_mu, g_node_write_mu;
std::map<int64_t, NodeTask> g_node_tasks;
int64_t g_node_last = 0;
int g_node_fd = -1;
uint64_t g_node_keeper = 0;
int g_node_port = 0;

bool make_dirs(const std::string& path) {
  for (size_t end = 1; end != std::string::npos;) {
    end = path.find('/', end + 1);
    if (mkdir(path.substr(0, end).c_str(), 0711) != 0 && errno != EEXIST) return false;
  }
  return true;
}

bool write_file(const std::string& path, const char* text, size_t n) {
  FILE* f = fopen(path.c_str(), "wx");
  if (!f) return false;
  bool ok = fwrite(text, 1, n, f) == n;
  return fclose(f) == 0 && ok;
}

// Where files go that may be lost.
std::string cache_dir(const char* what) {
  const char *cache = getenv("XDG_CACHE_HOME"), *home = getenv("HOME");
  std::string base = "/var/tmp";
  if (cache && *cache == '/') base = cache;
  else if (home && *home == '/' && getuid() != 0) base = std::string(home) + "/.cache";
  return base + "/opencvx/" + what;
}

// A new directory for a keeper, named after this process so that a later one can tell when it is abandoned.
std::string node_root() {
  std::string base = cache_dir("node");
  if (!make_dirs(base)) return "";
  char real[PATH_MAX];
  if (!realpath(base.c_str(), real)) return "";
  std::string dir = std::string(real) + "/" + std::to_string(getpid()) + "-XXXXXX";
  if (!mkdtemp(dir.data())) return "";
  if (!write_file(dir + "/keeper.mjs", kKeeperText, sizeof kKeeperText) || !write_file(dir + "/worker.mjs", kWorkerText, sizeof kWorkerText)) return "";
  return dir;
}

std::string json_text(const std::string& s) {
  std::string out = "\"";
  for (char c : s) {
    if (c == '"' || c == '\\') out += '\\';
    out += c;
  }
  return out + "\"";
}

void read_keeper(int fd, uint64_t keeper, pid_t pid) {
  std::string rest;
  std::vector<char> buf(1 << 16);
  for (;;) {
    ssize_t n = read(fd, buf.data(), buf.size());
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    size_t from = 0;
    for (size_t i = 0; i < static_cast<size_t>(n); i++) {
      if (buf[i] != '\n') continue;
      rest.append(buf.data() + from, i - from);
      from = i + 1;
      size_t space = rest.find(' ');
      uint64_t tag = 0;
      if (space != std::string::npos) {
        std::lock_guard<std::mutex> l(g_node_mu);
        auto it = g_node_tasks.find(strtoll(rest.c_str(), nullptr, 10));
        if (it != g_node_tasks.end()) {
          it->second.said.push_back(rest.substr(space + 1));
          tag = it->second.tag;
        }
      }
      if (tag) ready(tag);
      rest.clear();
    }
    rest.append(buf.data() + from, static_cast<size_t>(n) - from);
  }
  std::vector<uint64_t> tags;
  {
    std::lock_guard<std::mutex> w(g_node_write_mu);
    std::lock_guard<std::mutex> l(g_node_mu);
    if (g_node_keeper == keeper && g_node_fd == fd) g_node_fd = -1;
    close(fd);
    for (auto& [_, t] : g_node_tasks) if (t.keeper == keeper && t.tag) tags.push_back(t.tag);
  }
  for (uint64_t t : tags) ready(t);
  kill(pid, SIGKILL);
  waitpid(pid, nullptr, 0);
}

// Starts a program that speaks with this one over its descriptor 3. 0 if that fails.
pid_t spawn_with(const char* program, char* const argv[], char* const envp[], int its) {
  posix_spawn_file_actions_t files;
  posix_spawnattr_t how;
  posix_spawn_file_actions_init(&files);
  posix_spawnattr_init(&how);
  // No descriptor of the server may reach it, and no signal that the server has blocked stays blocked.
  sigset_t none, all;
  sigemptyset(&none);
  sigfillset(&all);
  posix_spawnattr_setsigmask(&how, &none);
  posix_spawnattr_setsigdefault(&how, &all);
  posix_spawnattr_setpgroup(&how, 0);
  short flags = POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETPGROUP;
  posix_spawn_file_actions_addopen(&files, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_adddup2(&files, 2, 1);
  posix_spawn_file_actions_adddup2(&files, its, 3);
#ifdef __APPLE__
  posix_spawn_file_actions_addinherit_np(&files, 2);
  flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#else
  posix_spawn_file_actions_addclosefrom_np(&files, 4);
#endif
  posix_spawnattr_setflags(&how, flags);
  pid_t pid = 0;
  int e = posix_spawnp(&pid, program, &files, &how, argv, envp);
  posix_spawn_file_actions_destroy(&files);
  posix_spawnattr_destroy(&how);
  return e == 0 ? pid : 0;
}

// Starts a keeper. Both locks are held.
bool start_keeper() {
  std::string root = node_root();
  if (root.empty()) {
    // The answer to the app says that there is no Node.js, so the operator has to hear the rest.
    fprintf(stderr, "opencvx: no directory for actions in Node.js can be made (%s): see docs/deploy.md\n", strerror(errno));
    return false;
  }
  int pair[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) return false;
  for (int fd : pair) fcntl(fd, F_SETFD, FD_CLOEXEC);
#ifdef SO_NOSIGPIPE
  int one = 1;
  setsockopt(pair[0], SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
  // A keeper that takes nothing for this long is broken.
  timeval patience{30, 0};
  setsockopt(pair[0], SOL_SOCKET, SO_SNDTIMEO, &patience, sizeof patience);

  // Its environment is made up, because the server's has the way to the database in it.
  std::vector<std::string> env;
  for (const char* name : {"PATH", "HOME"}) if (const char* v = getenv(name)) env.push_back(std::string(name) + "=" + v);
  std::vector<char*> envp;
  for (auto& e : env) envp.push_back(e.data());
  envp.push_back(nullptr);
  std::string script = root + "/keeper.mjs";
  std::string told = "{\"root\":" + json_text(root) + ",\"port\":" + std::to_string(g_node_port) + ",\"open\":" + (g_allow_private ? "true" : "false") + "}";
  char* argv[] = {const_cast<char*>("node"), script.data(), told.data(), nullptr};
  pid_t pid = spawn_with("node", argv, envp.data(), pair[1]);
  close(pair[1]);
  if (!pid) {
    close(pair[0]);
    for (const char* f : {"/keeper.mjs", "/worker.mjs", ""}) remove((root + f).c_str());
    return false;
  }
  g_node_fd = pair[0];
  g_node_keeper++;
  std::thread(read_keeper, pair[0], g_node_keeper, pid).detach();
  return true;
}

bool send_all(int fd, const std::string& s) {
#ifdef MSG_NOSIGNAL
  constexpr int kFlags = MSG_NOSIGNAL;
#else
  constexpr int kFlags = 0;
#endif
  for (size_t at = 0; at < s.size();) {
    ssize_t n = send(fd, s.data() + at, s.size() - at, kFlags);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return false;
    at += static_cast<size_t>(n);
  }
  return true;
}

}  // namespace

extern "C" {

// Before anything else. Actions may reach servers of this machine if `open`, and else only `port`.
void jsx_node_init(int32_t port) {
  std::lock_guard<std::mutex> l(g_node_mu);
  g_node_port = port;
}

int64_t jsx_node_open(uint64_t tag) {
  std::lock_guard<std::mutex> l(g_node_mu);
  g_node_tasks[++g_node_last].tag = tag;
  return g_node_last;
}

// Sends one line of JSON for a task. 0 if there is no keeper to send it to: no Node.js, or the one that knew
// the task is lost.
int32_t jsx_node_send(int64_t id, const uint8_t* p, size_t n) {
  std::string line = std::to_string(id) + " " + std::string(reinterpret_cast<const char*>(p), n) + "\n";
  std::lock_guard<std::mutex> w(g_node_write_mu);
  int fd;
  {
    std::lock_guard<std::mutex> l(g_node_mu);
    auto it = g_node_tasks.find(id);
    if (it == g_node_tasks.end()) return 0;
    if (it->second.keeper == 0) {
      if (g_node_fd < 0 && !start_keeper()) return 0;
      it->second.keeper = g_node_keeper;
    }
    if (it->second.keeper != g_node_keeper || g_node_fd < 0) return 0;
    fd = g_node_fd;
  }
  // Nobody closes it while the lock for writing is held. A message that was cut off ruins the rest.
  if (send_all(fd, line)) return 1;
  shutdown(fd, SHUT_RDWR);
  return 0;
}

// The length of the next message for a task, 0 if there is none, -1 if there never will be.
int64_t jsx_node_len(int64_t id) {
  std::lock_guard<std::mutex> l(g_node_mu);
  auto it = g_node_tasks.find(id);
  if (it == g_node_tasks.end()) return -1;
  if (!it->second.said.empty()) return static_cast<int64_t>(it->second.said.front().size());
  return it->second.keeper != 0 && (it->second.keeper != g_node_keeper || g_node_fd < 0) ? -1 : 0;
}

void jsx_node_take(int64_t id, uint8_t* dst, size_t n) {
  std::lock_guard<std::mutex> l(g_node_mu);
  auto it = g_node_tasks.find(id);
  if (it == g_node_tasks.end() || it->second.said.empty()) return;
  memcpy(dst, it->second.said.front().data(), std::min(n, it->second.said.front().size()));
  it->second.said.pop_front();
}

// Ends a task, whatever has become of it.
void jsx_node_close(int64_t id) {
  static const std::string stop = "{\"op\":\"stop\"}";
  bool known;
  {
    std::lock_guard<std::mutex> l(g_node_mu);
    auto it = g_node_tasks.find(id);
    known = it != g_node_tasks.end() && it->second.keeper != 0;
  }
  if (known) jsx_node_send(id, reinterpret_cast<const uint8_t*>(stop.data()), stop.size());
  std::lock_guard<std::mutex> l(g_node_mu);
  g_node_tasks.erase(id);
}

}  // extern "C"
