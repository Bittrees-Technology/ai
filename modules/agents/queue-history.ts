import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { Vault } from "../storage/vault.js";

export const queueHistoryHold =
  "Queue history needs verified export; storage reserve retained";
const reserve = 20 * 1024 ** 3;
const maximumBytes = 256 * 1024 ** 2;
const entrySchema = z.strictObject({
  id: z.string().min(1).max(128),
  label: z.string().max(160),
  state: z.enum(["queued", "running", "returned", "held", "cancelled"]),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
});
type Row = {
  table: "history" | "entries";
  position: number;
  id: string;
  ciphertext: string;
};
type Snapshot = {
  schema: unknown[];
  controls: unknown[];
  sequences: unknown[];
  rows: Row[];
};
type Manifest = {
  schema: 1;
  kind: string;
  created_at: string;
  app_version: string;
  profile: string;
  source: string;
  counts: { history: number; entries: number; terminal: number };
  sha256: string;
  index_sha256: string;
  authentication: string;
};
type Batch = { export_sha256: string; requested: number; rows: Row[] };
export type HistoryOptions = {
  profile: string;
  appVersion: string;
  /** Injectable capacity probe for disposable tests. CLI always uses statfs. */
  availableBytes?: (directory: string) => number;
};
const bytes = (value: unknown) => JSON.stringify(value);
const sha = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const terminal = (state: string) =>
  ["returned", "held", "cancelled"].includes(state);
const held = () => new Error(queueHistoryHold);

function capacity(
  directory: string,
  required: number,
  options: HistoryOptions,
) {
  const fs = statfsSync(directory);
  const available = options.availableBytes
    ? options.availableBytes(directory)
    : fs.bavail * fs.bsize;
  if (!Number.isFinite(available) || available - required < reserve)
    throw held();
}
function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const s = lstatSync(path);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    (s.mode & 0o077) !== 0 ||
    s.uid !== process.getuid?.()
  )
    throw held();
}
function regular(path: string) {
  const s = lstatSync(path);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    s.nlink !== 1 ||
    s.size > maximumBytes ||
    (s.mode & 0o077) !== 0 ||
    s.uid !== process.getuid?.()
  )
    throw held();
}
function read(path: string) {
  regular(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
function write(path: string, value: string) {
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function syncDirectory(directory: string) {
  const fd = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function snapshot(db: Database.Database): Snapshot {
  const size =
    Number(db.pragma("page_count", { simple: true })) *
    Number(db.pragma("page_size", { simple: true }));
  if (size > maximumBytes) throw held();
  const schema = db
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    )
    .all() as { type: string; name: string; sql: string }[];
  if (
    schema.some(
      (r) =>
        r.type === "trigger" ||
        r.type === "view" ||
        (r.type === "table" &&
          !["entries", "history", "controls"].includes(r.name)),
    )
  )
    throw held();
  const rows: Row[] = [];
  for (const table of ["history", "entries"] as const) {
    const position = table === "history" ? "sequence" : "rowid";
    const records = db
      .prepare(
        `SELECT ${position} AS position,id,value FROM ${table} ORDER BY ${position} LIMIT 25001`,
      )
      .all() as { position: number; id: string; value: Buffer }[];
    if (records.length > 25000) throw held();
    for (const r of records)
      rows.push({
        table,
        position: r.position,
        id: r.id,
        ciphertext: r.value.toString("base64"),
      });
  }
  return {
    schema,
    controls: db.prepare("SELECT id,value FROM controls ORDER BY id").all(),
    sequences: db
      .prepare("SELECT name,seq FROM sqlite_sequence ORDER BY name")
      .all(),
    rows,
  };
}
function indexRows(rows: Row[], vault: Vault) {
  return rows.map((r) => {
    const entry = entrySchema.parse(
      vault.open(Buffer.from(r.ciphertext, "base64"), "agent-queue:" + r.id),
    );
    if (entry.id !== r.id) throw held();
    return { table: r.table, ...entry };
  });
}
function counts(rows: Row[], vault: Vault) {
  const index = indexRows(rows, vault);
  return {
    history: rows.filter((r) => r.table === "history").length,
    entries: rows.filter((r) => r.table === "entries").length,
    terminal: index.filter((r) => terminal(r.state)).length,
  };
}
function authenticate(
  manifest: Omit<Manifest, "authentication">,
  vault: Vault,
): Manifest {
  return {
    ...manifest,
    authentication: vault.fingerprint({
      domain: "agent-queue-export-v1",
      manifest,
    }),
  };
}
function verifyManifest(
  manifest: Manifest,
  vault: Vault,
  options: HistoryOptions,
  source: string,
) {
  const { authentication, ...body } = manifest;
  if (
    manifest.schema !== 1 ||
    manifest.profile !== options.profile ||
    manifest.source !== source ||
    authentication !== authenticate(body, vault).authentication
  )
    throw held();
}

/** Reads the queue directly. Constructing AgentQueue would change interrupted entries. */
export function exportQueueHistory(
  db: Database.Database,
  path: string,
  vault: Vault,
  options: HistoryOptions,
) {
  try {
    const source = realpathSync(path),
      directory = dirname(source);
    capacity(directory, 0, options);
    const current = db.transaction(() => snapshot(db)).deferred();
    const payload = bytes(current),
      index = bytes(indexRows(current.rows, vault));
    if (
      Buffer.byteLength(payload) > maximumBytes ||
      Buffer.byteLength(index) > maximumBytes
    )
      throw held();
    capacity(
      directory,
      3 * (Buffer.byteLength(payload) + Buffer.byteLength(index)) + 1024 ** 2,
      options,
    );
    const exports = join(directory, "exports");
    privateDirectory(exports);
    const folder = join(exports, "agent-queue-" + randomUUID());
    privateDirectory(folder);
    const manifest = authenticate(
      {
        schema: 1,
        kind: "agent-queue-export",
        created_at: new Date().toISOString(),
        app_version: options.appVersion,
        profile: options.profile,
        source,
        counts: counts(current.rows, vault),
        sha256: sha(payload),
        index_sha256: sha(index),
      },
      vault,
    );
    write(join(folder, "ciphertext.json"), payload);
    write(join(folder, "index.json"), index);
    const manifestPath = join(folder, "manifest.json");
    write(manifestPath, bytes(manifest));
    syncDirectory(folder);
    syncDirectory(exports);
    syncDirectory(directory);
    verifyQueueExport(manifestPath, source, vault, options);
    if (
      sha(bytes(db.transaction(() => snapshot(db)).deferred())) !==
      manifest.sha256
    )
      throw held();
    // Immutable discovery records avoid replacing a previous verified export.
    return {
      manifest: manifestPath,
      sha256: manifest.sha256,
      manifestSha256: sha(read(manifestPath)),
      counts: manifest.counts,
    };
  } catch {
    throw held();
  }
}
export function verifyQueueExport(
  manifestPath: string,
  path: string,
  vault: Vault,
  options: HistoryOptions,
) {
  try {
    const directory = dirname(manifestPath);
    if (
      realpathSync(dirname(directory)) !==
      join(dirname(realpathSync(path)), "exports")
    )
      throw held();
    privateDirectory(directory);
    privateDirectory(dirname(directory));
    const manifest: Manifest = JSON.parse(read(manifestPath).toString());
    verifyManifest(manifest, vault, options, realpathSync(path));
    if (manifest.kind !== "agent-queue-export") throw held();
    const payload = read(join(directory, "ciphertext.json")),
      index = read(join(directory, "index.json"));
    if (
      sha(payload) !== manifest.sha256 ||
      sha(index) !== manifest.index_sha256
    )
      throw held();
    const data: Snapshot = JSON.parse(payload.toString());
    if (
      bytes(indexRows(data.rows, vault)) !== index.toString() ||
      bytes(counts(data.rows, vault)) !== bytes(manifest.counts)
    )
      throw held();
    return { manifest, data };
  } catch {
    throw held();
  }
}

export function archiveVerifiedQueueHistory(
  db: Database.Database,
  path: string,
  vault: Vault,
  protectedIds: ReadonlySet<string>,
  options: HistoryOptions,
) {
  try {
    const current = sha(bytes(snapshot(db)));
    const exports = join(dirname(realpathSync(path)), "exports");
    const names = readdirSync(exports);
    if (names.length > 1000) throw held();
    for (const name of names) {
      if (!/^agent-queue-[a-f0-9-]{36}$/.test(name)) continue;
      const file = join(exports, name, "manifest.json");
      const manifest: Manifest = JSON.parse(read(file).toString());
      if (manifest.sha256 !== current) continue;
      verifyQueueExport(file, path, vault, options);
      return archiveQueueHistory(
        db,
        path,
        vault,
        options,
        file,
        1000,
        protectedIds,
      );
    }
    throw held();
  } catch {
    throw held();
  }
}

function archivedRows(db: Database.Database) {
  return db
    .prepare(
      "SELECT source_table AS 'table',position,id,ciphertext FROM records ORDER BY source_table,id",
    )
    .all() as Row[];
}
function archiveState(db: Database.Database) {
  const schema = db
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    )
    .all() as { type: string; name: string; sql: string }[];
  if (
    schema.some(
      (r) =>
        r.type === "trigger" ||
        r.type === "view" ||
        (r.type === "table" &&
          !["records", "batches", "manifests"].includes(r.name)),
    )
  )
    throw held();
  return {
    schema,
    rows: archivedRows(db),
    batches: (
      db.prepare("SELECT id,value FROM batches ORDER BY id").all() as {
        id: string;
        value: Buffer;
      }[]
    ).map((r) => ({ id: r.id, ciphertext: r.value.toString("base64") })),
  };
}
function checkArchive(
  db: Database.Database,
  vault: Vault,
  options: HistoryOptions,
  source: string,
) {
  const row = db.prepare("SELECT value FROM manifests WHERE id=1").get() as
    { value: Buffer } | undefined;
  if (!row) throw held();
  const manifest = vault.open<Manifest>(
    row.value,
    "agent-queue-archive-manifest",
  );
  verifyManifest(manifest, vault, options, source);
  const state = archiveState(db);
  if (
    manifest.kind !== "agent-queue-archive" ||
    manifest.sha256 !== sha(bytes(state)) ||
    manifest.index_sha256 !== sha(bytes(indexRows(state.rows, vault))) ||
    bytes(manifest.counts) !== bytes(counts(state.rows, vault))
  )
    throw held();
  return manifest;
}

/** Archive commits and independent readback precede the source deletion transaction commit.
 * A crash can leave an extra verified archive copy. Original batch identity makes retry safe. */
export function archiveQueueHistory(
  db: Database.Database,
  path: string,
  vault: Vault,
  options: HistoryOptions,
  manifestPath: string,
  number: number,
  protectedIds: ReadonlySet<string> = new Set(),
) {
  try {
    if (!Number.isInteger(number) || number < 1 || number > 10000) throw held();
    const source = realpathSync(path),
      directory = dirname(source);
    capacity(directory, 0, options);
    const exported = verifyQueueExport(manifestPath, source, vault, options);
    const required = 3 * Buffer.byteLength(bytes(exported.data)) + 1024 ** 2;
    capacity(directory, required, options);
    const batchId = sha(bytes([exported.manifest.authentication, number]));
    const archivePath = join(directory, "agent-queue-history-archive.db");
    if (existsSync(archivePath)) {
      regular(archivePath);
      if ((lstatSync(archivePath).mode & 0o077) !== 0) throw held();
    }
    const archiveFile = openSync(
      archivePath,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
    closeSync(archiveFile);
    const archive = new Database(archivePath, { timeout: 5000 });
    try {
      archive.pragma("journal_mode = DELETE");
      archive.pragma("synchronous = FULL");
      archive.exec(
        "CREATE TABLE IF NOT EXISTS records(source_table TEXT NOT NULL,position INTEGER NOT NULL,id TEXT NOT NULL,ciphertext TEXT NOT NULL,PRIMARY KEY(source_table,id)); CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY,value BLOB NOT NULL); CREATE TABLE IF NOT EXISTS manifests(id INTEGER PRIMARY KEY,value BLOB NOT NULL)",
      );
      return db
        .transaction(() => {
          const existing = archive
            .prepare("SELECT value FROM batches WHERE id=?")
            .get(batchId) as { value: Buffer } | undefined;
          const total = (
            archive
              .prepare(
                "SELECT (SELECT count(*) FROM records)+(SELECT count(*) FROM batches)+(SELECT count(*) FROM manifests) AS n",
              )
              .get() as {
              n: number;
            }
          ).n;
          if (total || existing) checkArchive(archive, vault, options, source);
          let batch: Batch;
          if (existing) {
            batch = vault.open<Batch>(
              existing.value,
              "agent-queue-archive-batch:" + batchId,
            );
            if (
              batch.export_sha256 !== exported.manifest.sha256 ||
              batch.requested !== number
            )
              throw held();
          } else {
            const current = snapshot(db);
            if (sha(bytes(current)) !== exported.manifest.sha256) throw held();
            const candidates = current.rows
              .map((r) => ({
                r,
                entry: entrySchema.parse(
                  vault.open(
                    Buffer.from(r.ciphertext, "base64"),
                    "agent-queue:" + r.id,
                  ),
                ),
              }))
              .filter(
                ({ r, entry }) =>
                  terminal(entry.state) && !protectedIds.has(r.id),
              )
              .sort(
                (a, b) =>
                  a.entry.updatedAt - b.entry.updatedAt ||
                  a.entry.createdAt - b.entry.createdAt ||
                  a.r.id.localeCompare(b.r.id),
              );
            if (candidates.length < number) throw held();
            batch = {
              export_sha256: exported.manifest.sha256,
              requested: number,
              rows: candidates.slice(0, number).map(({ r }) => r),
            };
          }
          const present = batch.rows.filter(
            (r) =>
              !!db.prepare(`SELECT 1 FROM ${r.table} WHERE id=?`).get(r.id),
          );
          if (existing && present.length === 0)
            return {
              archive: archivePath,
              archived: number,
              repeated: true,
              batchId,
              sha256: checkArchive(archive, vault, options, source).sha256,
              fileSha256: sha(read(archivePath)),
            };
          if (
            present.length !== number ||
            sha(bytes(snapshot(db))) !== exported.manifest.sha256 ||
            batch.rows.some((r) => protectedIds.has(r.id))
          )
            throw held();
          archive
            .transaction(() => {
              for (const r of batch.rows) {
                archive
                  .prepare("INSERT OR IGNORE INTO records VALUES(?,?,?,?)")
                  .run(r.table, r.position, r.id, r.ciphertext);
                const copy = archive
                  .prepare(
                    "SELECT position,ciphertext FROM records WHERE source_table=? AND id=?",
                  )
                  .get(r.table, r.id) as {
                  position: number;
                  ciphertext: string;
                };
                if (
                  copy.ciphertext !== r.ciphertext ||
                  copy.position !== r.position
                )
                  throw held();
              }
              if (!existing)
                archive
                  .prepare("INSERT INTO batches VALUES(?,?)")
                  .run(
                    batchId,
                    vault.seal(batch, "agent-queue-archive-batch:" + batchId),
                  );
              const state = archiveState(archive);
              const manifest = authenticate(
                {
                  schema: 1,
                  kind: "agent-queue-archive",
                  created_at: new Date().toISOString(),
                  app_version: options.appVersion,
                  profile: options.profile,
                  source,
                  counts: counts(state.rows, vault),
                  sha256: sha(bytes(state)),
                  index_sha256: sha(bytes(indexRows(state.rows, vault))),
                },
                vault,
              );
              archive
                .prepare("INSERT OR REPLACE INTO manifests VALUES(1,?)")
                .run(vault.seal(manifest, "agent-queue-archive-manifest"));
            })
            .immediate();
          const readback = new Database(archivePath, {
            readonly: true,
            fileMustExist: true,
            timeout: 5000,
          });
          let verified: Manifest;
          try {
            verified = checkArchive(readback, vault, options, source);
            for (const r of batch.rows) {
              const copy = readback
                .prepare(
                  "SELECT position,ciphertext FROM records WHERE source_table=? AND id=?",
                )
                .get(r.table, r.id) as { position: number; ciphertext: string };
              if (
                !copy ||
                copy.ciphertext !== r.ciphertext ||
                copy.position !== r.position
              )
                throw held();
            }
          } finally {
            readback.close();
          }
          syncDirectory(directory);
          capacity(directory, 0, options);
          for (const r of batch.rows) {
            if (
              db
                .prepare(`DELETE FROM ${r.table} WHERE id=? AND value=?`)
                .run(r.id, Buffer.from(r.ciphertext, "base64")).changes !== 1
            )
              throw held();
          }
          return {
            archive: archivePath,
            archived: number,
            repeated: false,
            batchId,
            sha256: verified.sha256,
            fileSha256: sha(read(archivePath)),
          };
        })
        .immediate();
    } finally {
      archive.close();
    }
  } catch {
    throw held();
  }
}
