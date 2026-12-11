import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import {
  existsSync,
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Vault } from "../modules/storage/vault.js";
import { AgentQueue } from "../modules/agents/queue.js";
import {
  archiveQueueHistory,
  exportQueueHistory,
  queueHistoryHold,
  verifyQueueExport,
} from "../modules/agents/queue-history.js";
import { historyArguments, runQueueHistory } from "../scripts/queue-history.js";

const options = {
  profile: "personal",
  appVersion: "0.1.0",
  availableBytes: () => 40 * 1024 ** 3,
};
function fixture(history = 3, entries = 1) {
  const directory = mkdtempSync(join(tmpdir(), "queue-export-"));
  const path = join(directory, "agent-queue.db"),
    key = randomBytes(32),
    vault = new Vault(key);
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(
    "CREATE TABLE entries(id TEXT PRIMARY KEY,value BLOB NOT NULL); CREATE TABLE controls(id INTEGER PRIMARY KEY,value INTEGER NOT NULL); CREATE TABLE history(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,value BLOB NOT NULL)",
  );
  const originals: { table: string; id: string; value: Buffer }[] = [];
  db.transaction(() => {
    db.prepare("INSERT INTO controls VALUES(1,1)").run();
    for (const [table, size] of [
      ["history", history],
      ["entries", entries],
    ] as const) {
      for (let i = 0; i < size; i++) {
        const at = table === "history" ? i : history + i;
        const id = randomUUID(),
          value = vault.seal(
            {
              id,
              label: "Synthetic receipt",
              state: "returned",
              createdAt: at,
              updatedAt: at,
            },
            "agent-queue:" + id,
          );
        db.prepare(`INSERT INTO ${table}(id,value) VALUES(?,?)`).run(id, value);
        originals.push({ table, id, value });
      }
    }
  })();
  return {
    directory,
    path,
    key,
    vault,
    db,
    originals,
    clean() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
const count = (db: Database.Database, table: string) =>
  (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
test("10001 queue records export with exact ciphertext, authenticated manifest, metadata index and private modes", () => {
  const f = fixture(10000, 1);
  try {
    const result = exportQueueHistory(f.db, f.path, f.vault, options);
    const { manifest, data } = verifyQueueExport(
      result.manifest,
      f.path,
      f.vault,
      options,
    );
    assert.deepEqual(manifest.counts, {
      history: 10000,
      entries: 1,
      terminal: 10001,
    });
    assert.equal(manifest.profile, "personal");
    assert.equal(manifest.app_version, "0.1.0");
    assert.ok(Date.parse(manifest.created_at));
    assert.equal(
      result.manifestSha256,
      createHash("sha256").update(readFileSync(result.manifest)).digest("hex"),
    );
    assert.deepEqual(
      data.rows.map((r) => ({
        table: r.table,
        id: r.id,
        value: Buffer.from(r.ciphertext, "base64"),
      })),
      f.originals,
    );
    const folder = join(result.manifest, "..");
    for (const file of ["manifest.json", "index.json", "ciphertext.json"])
      assert.equal(lstatSync(join(folder, file)).mode & 0o777, 0o600);
    assert.equal(lstatSync(folder).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(f.directory, "exports")).mode & 0o777, 0o700);
    const index = JSON.parse(readFileSync(join(folder, "index.json"), "utf8"));
    assert.deepEqual(
      Object.keys(index[0]).sort(),
      ["table", "id", "label", "state", "createdAt", "updatedAt"].sort(),
    );
    assert.equal(count(f.db, "history"), 10000);
    assert.equal(count(f.db, "entries"), 1);
  } finally {
    f.clean();
  }
});
test("wrong key and corrupt manifest/hash never authorize retirement or expose contents", () => {
  const f = fixture();
  try {
    const result = exportQueueHistory(f.db, f.path, f.vault, options);
    assert.throws(
      () =>
        verifyQueueExport(
          result.manifest,
          f.path,
          new Vault(randomBytes(32)),
          options,
        ),
      { message: queueHistoryHold },
    );
    const manifest = JSON.parse(readFileSync(result.manifest, "utf8"));
    manifest.sha256 = "0".repeat(64);
    writeFileSync(result.manifest, JSON.stringify(manifest));
    assert.throws(
      () =>
        archiveQueueHistory(f.db, f.path, f.vault, options, result.manifest, 1),
      { message: queueHistoryHold },
    );
    assert.equal(count(f.db, "history"), 3);
    assert.equal(count(f.db, "entries"), 1);
    assert.throws(
      () =>
        exportQueueHistory(f.db, f.path, new Vault(randomBytes(32)), options),
      { message: queueHistoryHold },
    );
  } finally {
    f.clean();
  }
});
test("archive preserves original IDs/ciphertext, high-water and controls and repeated original batch retires nothing twice", () => {
  const f = fixture();
  try {
    const high = f.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name='history'")
      .get();
    const result = exportQueueHistory(f.db, f.path, f.vault, options);
    const first = archiveQueueHistory(
      f.db,
      f.path,
      f.vault,
      options,
      result.manifest,
      2,
    );
    assert.equal(first.repeated, false);
    assert.equal(count(f.db, "history") + count(f.db, "entries"), 2);
    const second = archiveQueueHistory(
      f.db,
      f.path,
      f.vault,
      options,
      result.manifest,
      2,
    );
    assert.equal(second.batchId, first.batchId);
    assert.equal(second.repeated, true);
    assert.equal(second.sha256, first.sha256);
    assert.equal(count(f.db, "history") + count(f.db, "entries"), 2);
    assert.deepEqual(
      f.db
        .prepare("SELECT seq FROM sqlite_sequence WHERE name='history'")
        .get(),
      high,
    );
    assert.deepEqual(
      f.db.prepare("SELECT value FROM controls WHERE id=1").get(),
      { value: 1 },
    );
    const archived = new Database(first.archive, { readonly: true });
    try {
      assert.equal(count(archived, "records"), 2);
      for (const row of archived
        .prepare("SELECT source_table,id,ciphertext FROM records")
        .all() as { source_table: string; id: string; ciphertext: string }[]) {
        const original = f.originals.find(
          (r) => r.table === row.source_table && r.id === row.id,
        )!;
        assert.deepEqual(Buffer.from(row.ciphertext, "base64"), original.value);
      }
      assert.equal(count(archived, "manifests"), 1);
    } finally {
      archived.close();
    }
    assert.equal(lstatSync(first.archive).mode & 0o777, 0o600);
  } finally {
    f.clean();
  }
});
test("archive commit followed by a capacity hold retains source and retries the same durable batch after reopen", () => {
  const f = fixture();
  try {
    const result = exportQueueHistory(f.db, f.path, f.vault, options);
    let checks = 0;
    const capacity = {
      ...options,
      availableBytes: () => (++checks >= 3 ? 19 * 1024 ** 3 : 40 * 1024 ** 3),
    };
    assert.throws(
      () =>
        archiveQueueHistory(
          f.db,
          f.path,
          f.vault,
          capacity,
          result.manifest,
          1,
        ),
      { message: queueHistoryHold },
    );
    assert.equal(count(f.db, "history"), 3);
    const archive = new Database(
      join(f.directory, "agent-queue-history-archive.db"),
      { readonly: true },
    );
    assert.equal(count(archive, "records"), 1);
    archive.close();
    const original = f.originals[0]!;
    assert.deepEqual(
      (
        f.db
          .prepare("SELECT value FROM history WHERE id=?")
          .get(original.id) as { value: Buffer }
      ).value,
      original.value,
    );
    const retry = archiveQueueHistory(
      f.db,
      f.path,
      f.vault,
      options,
      result.manifest,
      1,
    );
    assert.equal(retry.repeated, false);
    assert.equal(count(f.db, "history"), 2);
  } finally {
    f.clean();
  }
});
test("corrupted encrypted archive manifest or ciphertext holds without source deletion", () => {
  const f = fixture();
  try {
    const result = exportQueueHistory(f.db, f.path, f.vault, options);
    let checks = 0;
    assert.throws(() =>
      archiveQueueHistory(
        f.db,
        f.path,
        f.vault,
        {
          ...options,
          availableBytes: () => (++checks >= 3 ? 0 : 40 * 1024 ** 3),
        },
        result.manifest,
        1,
      ),
    );
    const a = new Database(join(f.directory, "agent-queue-history-archive.db"));
    a.prepare("UPDATE manifests SET value=?").run(randomBytes(48));
    a.close();
    assert.throws(
      () =>
        archiveQueueHistory(f.db, f.path, f.vault, options, result.manifest, 1),
      { message: queueHistoryHold },
    );
    assert.equal(count(f.db, "history"), 3);
  } finally {
    f.clean();
  }
});
test("disk reserve holds export/archive and a second connection invalidates the exact exported database", () => {
  const f = fixture();
  try {
    assert.throws(
      () =>
        exportQueueHistory(f.db, f.path, f.vault, {
          ...options,
          availableBytes: () => 20 * 1024 ** 3,
        }),
      { message: queueHistoryHold },
    );
    assert.equal(existsSync(join(f.directory, "exports")), false);
    const result = exportQueueHistory(f.db, f.path, f.vault, options);
    assert.throws(
      () =>
        archiveQueueHistory(
          f.db,
          f.path,
          f.vault,
          { ...options, availableBytes: () => 19 * 1024 ** 3 },
          result.manifest,
          1,
        ),
      { message: queueHistoryHold },
    );
    const writer = new Database(f.path);
    writer.prepare("UPDATE controls SET value=0 WHERE id=1").run();
    writer.close();
    assert.throws(
      () =>
        archiveQueueHistory(f.db, f.path, f.vault, options, result.manifest, 1),
      { message: queueHistoryHold },
    );
    assert.equal(count(f.db, "history"), 3);
    assert.deepEqual(
      f.db.prepare("SELECT value FROM controls WHERE id=1").get(),
      { value: 0 },
    );
  } finally {
    f.clean();
  }
});
test("history cap holds without an exact export, then queue naturally admits work without resetting pause or budgets", async () => {
  const f = fixture(10000, 1);
  f.db.prepare("UPDATE controls SET value=0 WHERE id=1").run();
  const q = new AgentQueue(f.path, f.vault, options);
  try {
    let calls = 0;
    await assert.rejects(
      q.run("new", new AbortController().signal, async () => {
        calls++;
      }),
      { message: queueHistoryHold },
    );
    assert.equal(calls, 0);
    exportQueueHistory(f.db, f.path, f.vault, options);
    await q.run("new", new AbortController().signal, async () => {
      calls++;
    });
    assert.equal(calls, 1);
    assert.equal(count(f.db, "history"), 9000);
    assert.equal(count(f.db, "entries"), 2);
  } finally {
    await q.close();
    f.clean();
  }
});
test("queued/running and protected callback rows cannot be archived", () => {
  const f = fixture(0, 2);
  try {
    const row = f.originals[0]!;
    f.db.prepare("UPDATE entries SET value=? WHERE id=?").run(
      f.vault.seal(
        {
          id: row.id,
          label: "active",
          state: "running",
          createdAt: 0,
          updatedAt: 0,
        },
        "agent-queue:" + row.id,
      ),
      row.id,
    );
    const e = exportQueueHistory(f.db, f.path, f.vault, options);
    assert.throws(
      () => archiveQueueHistory(f.db, f.path, f.vault, options, e.manifest, 2),
      { message: queueHistoryHold },
    );
    assert.throws(
      () =>
        archiveQueueHistory(
          f.db,
          f.path,
          f.vault,
          options,
          e.manifest,
          1,
          new Set([f.originals[1]!.id]),
        ),
      { message: queueHistoryHold },
    );
    assert.equal(count(f.db, "entries"), 2);
  } finally {
    f.clean();
  }
});
test("role/profile arguments are bounded, preserve the personal default and never accept a reset or key argument", () => {
  assert.equal(historyArguments(["--export-only"], {}).profile, "personal");
  const role = historyArguments(["--export-only"], {
    BITTREES_AI_PROFILE: "reviewer",
  });
  assert.ok(role.support.endsWith("Bittrees AI/profiles/reviewer"));
  assert.equal(
    historyArguments(
      ["--export-only", "--profile", "worker", "--support", "/tmp/synthetic"],
      {},
    ).support,
    "/tmp/synthetic",
  );
  for (const args of [
    [],
    ["--archive", "1"],
    ["--archive", "0", "--export", "x"],
    ["--export-only", "--profile", "../personal"],
    ["--export-only", "--key", "secret"],
    ["--export-only", "--reset"],
  ])
    assert.throws(() => historyArguments(args, {}));
});
test("CLI uses the selected existing role key, never creates a key, and returns metadata without queue labels", async () => {
  const f = fixture();
  try {
    let profile = "",
      writes = 0;
    const secret = (p: string) => {
      profile = p;
      return {
        getSecret: async () => f.key,
        setSecret: async () => {
          writes++;
        },
      };
    };
    // Reserve policy remains real for the entry point. The fixture is small.
    const result = await runQueueHistory(
      ["--export-only", "--profile", "reviewer", "--support", f.directory],
      {},
      secret,
      options.availableBytes,
    );
    assert.equal(profile, "reviewer");
    assert.equal(writes, 0);
    assert.equal(JSON.stringify(result).includes("Synthetic receipt"), false);
    assert.equal(JSON.stringify(result).includes("ciphertext"), false);
    await assert.rejects(
      runQueueHistory(["--export-only", "--support", f.directory], {}, () => ({
        getSecret: async () => undefined,
        setSecret: async () => {
          writes++;
        },
      })),
      /Original profile key unavailable/,
    );
    assert.equal(writes, 0);
  } finally {
    f.clean();
  }
});
test("CLI waits at most its SQLite busy timeout before reporting a locked archive and never asks for a key", async () => {
  const f = fixture();
  try {
    const e = exportQueueHistory(f.db, f.path, f.vault, options);
    f.db.exec("BEGIN IMMEDIATE");
    let reads = 0;
    const started = Date.now();
    await assert.rejects(
      runQueueHistory(
        ["--archive", "1", "--export", e.manifest, "--support", f.directory],
        {},
        () => ({
          getSecret: async () => {
            reads++;
            return f.key;
          },
          setSecret: async () => {
            throw Error();
          },
        }),
      ),
      /locked/,
    );
    assert.ok(Date.now() - started < 8000);
    assert.equal(reads, 0);
    f.db.exec("ROLLBACK");
  } finally {
    if (f.db.inTransaction) f.db.exec("ROLLBACK");
    f.clean();
  }
});
test("symlink destinations and modified index bytes fail closed", () => {
  const f = fixture();
  try {
    symlinkSync(f.directory, join(f.directory, "exports"));
    assert.throws(() => exportQueueHistory(f.db, f.path, f.vault, options), {
      message: queueHistoryHold,
    });
    rmSync(join(f.directory, "exports"));
    const e = exportQueueHistory(f.db, f.path, f.vault, options);
    writeFileSync(join(e.manifest, "..", "index.json"), "[]");
    assert.throws(
      () => verifyQueueExport(e.manifest, f.path, f.vault, options),
      { message: queueHistoryHold },
    );
    assert.equal(count(f.db, "history"), 3);
  } finally {
    f.clean();
  }
});

test("loose export permissions and source triggers cannot authorize retirement or change counters", () => {
  const f = fixture();
  try {
    const e = exportQueueHistory(f.db, f.path, f.vault, options);
    chmodSync(e.manifest, 0o644);
    assert.throws(
      () => archiveQueueHistory(f.db, f.path, f.vault, options, e.manifest, 1),
      { message: queueHistoryHold },
    );
    chmodSync(e.manifest, 0o600);
    f.db.exec(
      "CREATE TRIGGER unsafe AFTER DELETE ON history BEGIN UPDATE controls SET value=0; END",
    );
    assert.throws(
      () => archiveQueueHistory(f.db, f.path, f.vault, options, e.manifest, 1),
      { message: queueHistoryHold },
    );
    assert.equal(count(f.db, "history"), 3);
    assert.deepEqual(
      f.db.prepare("SELECT value FROM controls WHERE id=1").get(),
      { value: 1 },
    );
  } finally {
    f.clean();
  }
});

test("an idle callback retains a terminal entry until verified archival", async () => {
  const f = fixture(0, 0);
  f.db.prepare("UPDATE controls SET value=0 WHERE id=1").run();
  const queue = new AgentQueue(f.path, f.vault, options);
  try {
    assert.equal(
      await queue.run(
        "Local task",
        new AbortController().signal,
        async () => false,
      ),
      false,
    );
    const row = queue.list()[0]!;
    assert.equal(row.state, "returned");
    assert.equal(row.label, "Local task");
    const exported = exportQueueHistory(f.db, f.path, f.vault, options);
    archiveQueueHistory(f.db, f.path, f.vault, options, exported.manifest, 1);
    assert.equal(count(f.db, "entries"), 0);
    const archive = new Database(
      join(f.directory, "agent-queue-history-archive.db"),
      { readonly: true },
    );
    try {
      assert.equal(
        (archive.prepare("SELECT id FROM records").get() as { id: string }).id,
        row.id,
      );
    } finally {
      archive.close();
    }
  } finally {
    await queue.close();
    f.clean();
  }
});

test("missing archived rows and archive triggers cannot be repaired by signing a new batch", () => {
  for (const damage of [
    "DELETE FROM records",
    "CREATE TRIGGER unsafe AFTER INSERT ON records BEGIN DELETE FROM records; END",
  ]) {
    const f = fixture();
    try {
      const e = exportQueueHistory(f.db, f.path, f.vault, options);
      let checks = 0;
      assert.throws(() =>
        archiveQueueHistory(
          f.db,
          f.path,
          f.vault,
          {
            ...options,
            availableBytes: () => (++checks >= 3 ? 0 : 40 * 1024 ** 3),
          },
          e.manifest,
          1,
        ),
      );
      const a = new Database(
        join(f.directory, "agent-queue-history-archive.db"),
      );
      a.exec(damage);
      a.close();
      // Different N selects a new batch. Prior evidence must still verify first.
      assert.throws(
        () =>
          archiveQueueHistory(f.db, f.path, f.vault, options, e.manifest, 2),
        { message: queueHistoryHold },
      );
      assert.equal(count(f.db, "history"), 3);
      assert.equal(count(f.db, "entries"), 1);
    } finally {
      f.clean();
    }
  }
});
