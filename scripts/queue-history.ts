import Database from "better-sqlite3";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import {
  loadStorageKey,
  macKeychainEntry,
  type SecretEntry,
} from "../modules/storage/keychain.js";
import { Vault } from "../modules/storage/vault.js";
import {
  archiveQueueHistory,
  exportQueueHistory,
  queueHistoryHold,
} from "../modules/agents/queue-history.js";

export const usage =
  "queue-history (--export-only | --archive N --export MANIFEST) [--profile personal] [--support DIRECTORY]\nUse the existing profile key. Exports never start a worker. Archive only retires verified terminal ciphertext. SQLite lock timeout is five seconds.";
export function historyArguments(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const values = new Map<string, string>();
  let exportOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--export-only" && !exportOnly) {
      exportOnly = true;
      continue;
    }
    if (
      !["--profile", "--support", "--archive", "--export"].includes(arg) ||
      values.has(arg) ||
      !args[i + 1] ||
      args[i + 1]!.startsWith("--")
    )
      throw Error(usage);
    values.set(arg, args[++i]!);
  }
  const profile =
    values.get("--profile") ?? env.BITTREES_AI_PROFILE ?? "personal";
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(profile)) throw Error(usage);
  const count = values.has("--archive")
    ? Number(values.get("--archive"))
    : undefined;
  if (
    exportOnly === (count !== undefined) ||
    (count !== undefined &&
      (!Number.isInteger(count) ||
        count < 1 ||
        count > 10000 ||
        !values.has("--export"))) ||
    (exportOnly && values.has("--export"))
  )
    throw Error(usage);
  const base = join(homedir(), "Library", "Application Support", "Bittrees AI");
  const support = resolve(
    values.get("--support") ??
      env.BITTREES_AI_SUPPORT ??
      (profile === "personal" ? base : join(base, "profiles", profile)),
  );
  return { profile, support, count, manifest: values.get("--export") };
}
/** Injectable credential provider lets tests prove no creation/rotation on failure. */
export async function runQueueHistory(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  secret: (profile: string) => SecretEntry = macKeychainEntry,
  availableBytes?: (directory: string) => number,
) {
  const input = historyArguments(args, env);
  const path = realpathSync(join(input.support, "agent-queue.db"));
  const db = new Database(path, {
    readonly: input.count === undefined,
    fileMustExist: true,
    timeout: 5000,
  });
  try {
    // Probe a writer lock before prompting for credentials in archive mode.
    if (input.count !== undefined) {
      db.exec("BEGIN IMMEDIATE");
      db.exec("ROLLBACK");
    }
    let vault: Vault;
    try {
      vault = new Vault(await loadStorageKey(secret(input.profile), true));
    } catch {
      throw Error(
        "Original profile key unavailable. Run this same command as the app owner and approve the macOS Keychain prompt. No key was created or replaced.",
      );
    }
    const options = {
      profile: input.profile,
      appVersion: "0.1.0",
      availableBytes,
    };
    const exported = input.manifest
      ? { manifest: resolve(input.manifest) }
      : exportQueueHistory(db, path, vault, options);
    if (input.count === undefined)
      return { state: "verified-export", ...exported };
    return {
      state: "verified-archive",
      ...exported,
      ...archiveQueueHistory(
        db,
        path,
        vault,
        options,
        exported.manifest,
        input.count,
      ),
    };
  } finally {
    db.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  if (process.argv.length === 3 && process.argv[2] === "--help")
    console.log(usage);
  else
    try {
      console.log(JSON.stringify(await runQueueHistory(process.argv.slice(2))));
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const code = (error as { code?: string })?.code;
      console.error(
        code === "SQLITE_BUSY" || code === "SQLITE_LOCKED"
          ? "Queue DB is locked. Waited at most five seconds. Retry after the owning operation finishes."
          : message === usage ||
              message.startsWith("Original profile key unavailable.")
            ? message
            : queueHistoryHold,
      );
      process.exitCode = 1;
    }
}
