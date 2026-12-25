/**
 * command-line.js — the exact arguments of a running process, its parent, and the environment it was started with.
 *
 * `ps` joins the arguments with blanks, so nothing tells where a value ends or the prompt begins. The systems keep
 * them apart: Linux in /proc/<pid>/cmdline, macOS behind sysctl KERN_PROCARGS2, for processes of the same user. The
 * environment stands beside them, in /proc/<pid>/environ and behind the arguments.
 * Node reaches no sysctl; the perl that macOS brings along does. Nothing is guessed on another system.
 */

const { spawnSync } = require("child_process");
const fs = require("fs");

/**
 * Prints the arguments of process $ARGV[0], or with a second argument what stands behind them, a NUL behind each.
 * sysctl(2) is system call 202; [1, 49, pid] stands for CTL_KERN, KERN_PROCARGS2. It gives the number of arguments, the
 * path of the program, NULs, the arguments, the environment, and a few values of the system in the same form.
 */
const MACOS_PROCESS = String.raw`
my $name = pack("i3", 1, 49, $ARGV[0] + 0);
my $size = pack("Q", 0);
syscall(202, $name, 3, 0, $size, 0, 0) == 0 or exit 1;
my $data = "\0" x unpack("Q", $size);
syscall(202, $name, 3, $data, $size, 0, 0) == 0 or exit 1;
my ($count, $rest) = unpack("i a*", substr($data, 0, unpack("Q", $size)));
$rest =~ s/^[^\0]*\0+//;
my @all = split /\0/, $rest, -1;
print map { "$_\0" } $ARGV[1] ? @all[$count .. $#all] : @all[0 .. $count - 1];
`;

const words = (text) => text.split("\0").slice(0, -1);

function onLinux(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  // "pid (name) state ppid …"; the name can hold blanks and brackets.
  const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  return { ppid, argv: words(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8")) };
}

const output = (program, args) => spawnSync(program, args, { encoding: "utf8", timeout: 2_000, maxBuffer: 8 * 1024 * 1024 }).stdout ?? "";
const onMacos = (pid) => ({
  ppid: Number(output("/bin/ps", ["-o", "ppid=", "-p", String(pid)])),
  argv: words(output("/usr/bin/perl", ["-e", MACOS_PROCESS, String(pid)])),
});

const ENVIRONMENT = {
  linux: (pid) => fs.readFileSync(`/proc/${pid}/environ`, "utf8"),
  darwin: (pid) => output("/usr/bin/perl", ["-e", MACOS_PROCESS, String(pid), "environment"]),
};

/** { ppid, argv } of a process; undefined when the system does not say both. */
function commandLineOf(pid, platform = process.platform) {
  const read = { linux: onLinux, darwin: onMacos }[platform];
  try {
    const found = read?.(pid);
    return found?.ppid >= 0 && found.argv.length ? found : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The environment a process was started with, as { name: value }; undefined when the system does not say it. It holds
 * keys and tokens: hand it to a process, never write it down.
 */
function environmentOf(pid, platform = process.platform) {
  let text;
  try { text = ENVIRONMENT[platform]?.(pid); } catch { return undefined; }
  const env = {};
  for (const entry of (text ?? "").split("\0")) {
    const at = entry.indexOf("=");
    // Of two with one name a program sees the first.
    if (at > 0) env[entry.slice(0, at)] ??= entry.slice(at + 1);
  }
  return Object.keys(env).length ? env : undefined;
}

module.exports = { commandLineOf, environmentOf };
