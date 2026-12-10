"""Interpret the native entry gate with a trap in place of normal startup. No app launch."""
import hashlib
from pathlib import Path
import platform
import shlex
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
package = (root / "scripts/package-macos.sh").read_text()
line, = [line for line in package.splitlines() if "swiftc " in line and "apps/macos/Companion.swift" in line]
sources = [s for s in shlex.split(line) if s.endswith(".swift")]
frontend = subprocess.check_output(["xcrun", "--find", "swift-frontend"], text=True).strip()
sdk = subprocess.check_output(["xcrun", "--show-sdk-path"], text=True).strip()
target = platform.machine() + "-apple-macosx13.0"
subprocess.run(["xcrun", "swiftc", "-typecheck", "-target", target, *sources],
               cwd=root, check=True, timeout=90)
print("Typechecked", len(sources), "production Swift sources")

# Keep the real @main and inspection code verbatim. Neither AppKit nor a worker
# can start in this probe, including in the positive control for the trap.
source = (root / "apps/macos/Companion.swift").read_text()
gate, normal = source[source.index("@main\nstruct CompanionMain"):].split("    private static func startNormally()")
assert normal.lstrip().startswith("{\n        let app = NSApplication.shared")
assert "NSApplication.shared" not in gate and "Companion()" not in gate
program = 'import Foundation\n' + gate + """
    private static func startNormally() { print("NORMAL_START_BOUNDARY"); exit(77) }
}
"""
# Prime compiler-only modules without executing any app code on a cold machine.
subprocess.run([frontend, "-typecheck", "-parse-as-library", "-sdk", sdk, "-"],
               input=program, text=True, cwd=root, check=True, timeout=45)
profile = """
(version 1)
(allow default)
(deny network* process-fork file-write*)
(deny file-read* (subpath (param "PRIVATE")) (subpath (param "KEYS")) (subpath (param "JOBS")))
(deny mach-lookup (global-name "com.apple.securityd"))
"""
fixture = """
import Database from "better-sqlite3";
import { Vault } from "./modules/storage/vault.ts";
import { AgentQueue } from "./modules/agents/queue.ts";
import assert from "node:assert/strict";
const path = process.argv[1], vault = new Vault(Buffer.alloc(32, 7));
if (process.argv[2] === "seed") {
  const db = new Database(path);
  db.exec("CREATE TABLE entries(id TEXT PRIMARY KEY, value BLOB NOT NULL)");
  for (const state of ["queued","running"]) {
    const id = "synthetic-" + state;
    const row = {id, label:"synthetic", state, createdAt:1, updatedAt:1};
    db.prepare("INSERT INTO entries VALUES(?,?)").run(id,vault.seal(row,"agent-queue:"+id));
  }
  db.close();
} else {
  // Positive control on a disposable copy only. Constructor recovery changes both rows.
  const queue = new AgentQueue(path, vault);
  assert.deepEqual(queue.status().history.map(r => r.state), ["held","held"]);
  await queue.close();
}
"""

def snapshot(home):
    return {str(p.relative_to(home)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in home.rglob("*") if p.is_file()}

with tempfile.TemporaryDirectory(prefix="bittrees-inspect-") as tmp:
    home = Path(tmp).resolve()
    library = Path.home() / "Library"
    jobs = home / "Library/Application Support/Bittrees AI"
    jobs.mkdir(parents=True)
    queue = jobs / "agent-queue.db"
    node = ["node", "--import", "tsx", "--input-type=module", "-e", fixture]
    subprocess.run(node + [str(queue), "seed"], cwd=root, check=True, timeout=10)
    for name in ("recurring-due", "recovery-pending", "claim-ready"):
        (jobs / name).write_text("synthetic sentinel")
    before = snapshot(home)
    cmd = ["/usr/bin/sandbox-exec", "-p", profile,
           "-D", f"PRIVATE={library / 'Application Support/Bittrees AI'}",
           "-D", f"KEYS={library / 'Keychains'}", "-D", f"JOBS={jobs}",
           frontend, "-interpret", "-parse-as-library", "-sdk", sdk, "-", "--"]
    env = {"HOME": str(home), "CFFIXED_USER_HOME": str(home), "PATH": "/usr/bin:/bin",
           "BITTREES_RECOVERY_PREVIEW": "1"}
    for args, code, message in [
        (["--pilot-preflight"], 0, "HOLD · No worker started"),
        (["--pilot-preflight", "--resume"], 64, "Invalid pilot inspection"),
        (["--pilot-preflight=run"], 64, "Invalid pilot inspection"),
        ([], 77, "NORMAL_START_BOUNDARY"),
    ]:
        result = subprocess.run(cmd + args, cwd=root, env=env, input=program,
                                capture_output=True, text=True, timeout=35)
        assert result.returncode == code, (result.returncode, result.stderr[:1000])
        assert message in result.stdout and "http://" not in result.stdout
        assert snapshot(home) == before
        print(args, code, message, "queue and sentinels unchanged")
    control = home / "control.db"
    control.write_bytes(queue.read_bytes())
    subprocess.run(node + [str(control), "control"], cwd=root, check=True, timeout=10)
    assert control.read_bytes() != queue.read_bytes()
    print("Recovery control on separate copy held both rows")
