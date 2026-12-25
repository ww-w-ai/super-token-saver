/**
 * command-line.js — the exact arguments of a running process, and its parent.
 *
 * `ps` joins the arguments with blanks, so nothing tells where a value ends or the prompt begins. The systems keep
 * them apart: Linux in /proc/<pid>/cmdline, macOS behind sysctl KERN_PROCARGS2, for processes of the same user.
 * Node reaches no sysctl; the perl that macOS brings along does. Nothing is guessed on another system.
 */

const { spawnSync } = require("child_process");
const fs = require("fs");

/**
 * Prints the arguments of process $ARGV[0], a NUL behind each. sysctl(2) is system call 202; [1, 49, pid] stands for
 * CTL_KERN, KERN_PROCARGS2. It gives the number of arguments, the path of the program, NULs, then the arguments.
 */
const MACOS_ARGUMENTS = String.raw`
my $name = pack("i3", 1, 49, $ARGV[0] + 0);
my $size = pack("Q", 0);
syscall(202, $name, 3, 0, $size, 0, 0) == 0 or exit 1;
my $data = "\0" x unpack("Q", $size);
syscall(202, $name, 3, $data, $size, 0, 0) == 0 or exit 1;
my ($count, $rest) = unpack("i a*", substr($data, 0, unpack("Q", $size)));
$rest =~ s/^[^\0]*\0+//;
print map { "$_\0" } (split /\0/, $rest, -1)[0 .. $count - 1];
`;

const words = (text) => text.split("\0").slice(0, -1);

function onLinux(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  // "pid (name) state ppid …"; the name can hold blanks and brackets.
  const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  return { ppid, argv: words(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8")) };
}

function onMacos(pid) {
  const run = (program, args) => spawnSync(program, args, { encoding: "utf8", timeout: 2_000, maxBuffer: 8 * 1024 * 1024 }).stdout ?? "";
  return { ppid: Number(run("/bin/ps", ["-o", "ppid=", "-p", String(pid)])), argv: words(run("/usr/bin/perl", ["-e", MACOS_ARGUMENTS, String(pid)])) };
}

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

module.exports = { commandLineOf };
