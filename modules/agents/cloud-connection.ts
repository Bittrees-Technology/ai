import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Vault } from "../storage/vault.js";
import {
  connectionCreate,
  connectionUpdate,
  connectionDelete,
  connectionCheck,
  validatePolicy,
  safeReceipt,
} from "./connection-contract.js";
export { cloudModel, keyInput } from "./connection-contract.js";
const rowSchema = connectionCreate.extend({
  enabled: z.boolean(),
  revision: z.uuid(),
  lastCheck: connectionCheck.nullable(),
});
type Row = z.infer<typeof rowSchema>;
/** Credentials are opened only at the authenticated loopback helper boundary. */
export class CloudConnection {
  private db: Database.Database;
  private active = new Map<string, Set<AbortController>>();
  constructor(
    path: string,
    private vault: Vault,
    private transport: (body: unknown, signal: AbortSignal) => Promise<unknown>,
  ) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    // The old global connection row is retained but never read or enabled.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS model_connections(id TEXT PRIMARY KEY,profileId TEXT UNIQUE NOT NULL,value BLOB NOT NULL)",
    );
  }
  private read(id: string): Row {
    const r = this.db
      .prepare("SELECT value FROM model_connections WHERE id=?")
      .get(id) as { value: Buffer } | undefined;
    if (!r) throw Error("Model connection unavailable");
    const parsed = rowSchema.safeParse(
      this.vault.open(r.value, "model-connection:" + id),
    );
    if (!parsed.success || parsed.data.id !== id)
      throw Error("Model connection unavailable");
    validatePolicy({
      model: parsed.data.model,
      maxPricePerMillionUSD: parsed.data.maxPricePerMillionUSD,
    });
    return parsed.data;
  }
  private save(c: Row) {
    this.db
      .prepare("INSERT OR REPLACE INTO model_connections VALUES(?,?,?)")
      .run(c.id, c.profileId, this.vault.seal(c, "model-connection:" + c.id));
  }
  private view(c: Row) {
    return {
      id: c.id,
      profileId: c.profileId,
      status: {
        hasKey: !!c.apiKey,
        provider: c.provider,
        model: c.model,
        maxPricePerMillionUSD: c.maxPricePerMillionUSD,
        enabled: c.enabled,
        revision: c.revision,
        lastCheck: c.lastCheck,
      },
    };
  }
  status() {
    const rows = this.db
      .prepare("SELECT id FROM model_connections ORDER BY id")
      .all() as { id: string }[];
    return { items: rows.map((r) => this.view(this.read(r.id))) };
  }
  forProfile(profileId: string) {
    const row = this.db
      .prepare("SELECT id FROM model_connections WHERE profileId=?")
      .get(profileId) as { id: string } | undefined;
    return row ? this.view(this.read(row.id)) : undefined;
  }
  create(raw: unknown) {
    const c = connectionCreate.parse(raw);
    validatePolicy({
      model: c.model,
      maxPricePerMillionUSD: c.maxPricePerMillionUSD,
    });
    if (
      this.forProfile(c.profileId) ||
      this.status().items.some((v) => v.id === c.id)
    )
      throw Error("A connection already exists for this profile or ID");
    if (this.status().items.length >= 100)
      throw Error("Connection limit reached");
    const row = {
      ...c,
      enabled: false,
      revision: randomUUID(),
      lastCheck: null,
    };
    this.save(row);
    return this.view(row);
  }
  private current(id: string, revision: string) {
    const c = this.read(id);
    if (c.revision !== revision)
      throw Error("Connection changed; refresh before continuing");
    return c;
  }
  private controller(id: string) {
    const ctrl = new AbortController();
    if (!this.active.has(id)) this.active.set(id, new Set());
    this.active.get(id)!.add(ctrl);
    return ctrl;
  }
  private release(id: string, ctrl: AbortController) {
    this.active.get(id)?.delete(ctrl);
    if (!this.active.get(id)?.size) this.active.delete(id);
  }
  stop(id?: string) {
    for (const [key, requests] of this.active)
      if (!id || key === id)
        for (const c of requests) c.abort(Error("Cloud access revoked"));
  }
  async update(raw: unknown) {
    const i = connectionUpdate.parse(raw);
    const c = this.current(i.id, i.revision);
    if (i.action === "enable") {
      if (
        !c.lastCheck?.ready ||
        Date.now() - c.lastCheck.checkedAt > 300000 ||
        Date.now() < c.lastCheck.checkedAt
      )
        throw Error("A successful recent eligibility check is required");
      this.stop(c.id);
      const next = { ...c, enabled: true, revision: randomUUID() };
      this.save(next);
      return this.view(next);
    }
    if (i.action === "configure")
      validatePolicy({
        model: i.model,
        maxPricePerMillionUSD: i.maxPricePerMillionUSD,
      });
    this.stop(c.id);
    const next: Row = {
      ...c,
      enabled: false,
      revision: randomUUID(),
      lastCheck: null,
      ...(i.action === "rotate" ? { apiKey: i.apiKey } : {}),
      ...(i.action === "configure"
        ? { model: i.model, maxPricePerMillionUSD: i.maxPricePerMillionUSD }
        : {}),
    };
    this.save(next);
    if (i.action !== "check") return this.view(next);
    const ctrl = this.controller(c.id);
    try {
      const result = await this.transport(
        {
          action: "check",
          apiKey: next.apiKey,
          model: next.model,
          maxPricePerMillionUSD: next.maxPricePerMillionUSD,
        },
        ctrl.signal,
      );
      ctrl.signal.throwIfAborted();
      this.current(next.id, next.revision);
      const check = z.object({ ready: z.boolean() }).safeParse(result);
      if (!check.success) throw Error("Invalid eligibility receipt");
      const checked = {
        ...next,
        lastCheck: { ready: check.data.ready, checkedAt: Date.now() },
      };
      this.save(checked);
      return this.view(checked);
    } catch {
      throw Error("Cloud check held; no automatic retry");
    } finally {
      this.release(c.id, ctrl);
    }
  }
  delete(raw: unknown) {
    const i = connectionDelete.parse(raw);
    this.current(i.id, i.revision);
    this.stop(i.id);
    this.db.prepare("DELETE FROM model_connections WHERE id=?").run(i.id);
    return { id: i.id, deleted: true as const };
  }
  async generate(
    profileId: string,
    prompt: string,
    signal: AbortSignal,
    operationId: string,
    expected: { id: string; revision: string },
  ) {
    const c = this.current(expected.id, expected.revision);
    if (c.profileId !== profileId || !c.enabled || !c.consent)
      throw Error("This profile has no enabled cloud connection");
    const ctrl = this.controller(c.id),
      combined = AbortSignal.any([signal, ctrl.signal]);
    try {
      combined.throwIfAborted();
      const raw = await this.transport(
        {
          action: "generate",
          apiKey: c.apiKey,
          model: c.model,
          maxPricePerMillionUSD: c.maxPricePerMillionUSD,
          prompt,
          operationId,
        },
        combined,
      );
      combined.throwIfAborted();
      this.current(c.id, c.revision);
      const result = safeReceipt(raw);
      if (result.model !== c.model) throw Error("Unexpected remote model");
      return { ...result, connectionRevision: c.revision };
    } catch {
      throw Error("Cloud result held; no automatic retry or fallback");
    } finally {
      this.release(c.id, ctrl);
    }
  }
  close() {
    this.stop();
    this.db.close();
  }
}
export async function cloudBridge(body: unknown, signal: AbortSignal) {
  const endpoint = process.env.BITTREES_CLOUD_HELPER_URL ?? "",
    token = process.env.BITTREES_CLOUD_HELPER_TOKEN ?? "";
  if (
    !/^http:\/\/127\.0\.0\.1:\d+\/cloud$/.test(endpoint) ||
    !/^[a-f0-9]{64}$/.test(token)
  )
    throw Error("Scoped cloud helper is not installed");
  try {
    const r = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(125000)]),
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
    if (!r.ok || !r.body) throw Error("Cloud helper unavailable");
    let size = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of r.body) {
      size += chunk.length;
      if (size > 65536) throw Error("Cloud receipt too large");
      chunks.push(chunk);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString());
    if (result.error) throw Error("Cloud request held");
    return result as unknown;
  } catch {
    throw Error("Cloud request held; no automatic retry or fallback");
  }
}
