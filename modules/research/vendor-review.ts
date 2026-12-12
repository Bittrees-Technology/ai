import { z } from "zod";
import {
  publicPageOutcome,
  sourceURL,
  type FetchOutcome,
  type FetchFailure,
  type PageOptions,
  type PublicPage,
} from "./public-pages.js";
import {
  sameHostDiscoveryURL,
  sitemapLocations,
  storeRoutes,
  structuredProducts,
  type DiscoveryKind,
} from "./vendor-discovery.js";
import { setTimeout as delay } from "node:timers/promises";
import { addAbortListener } from "node:events";

const text = z.string().trim().min(1).max(500);
export const vendorResearchSchema = z.strictObject({
  kind: z.literal("vendor-verification"),
  version: z.literal(1),
  organizationId: z.uuid(),
  vendorName: text,
  productName: text,
  homepage: z.string().url().max(300),
  approvedHosts: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9.-]{1,253}$/),
    )
    .min(1)
    .max(8),
  aliases: z.array(text).max(16).optional(),
  sku: text.optional(),
  modelNumber: text.optional(),
  unresolved: z.array(text).max(16),
  acceptance: z.array(text).min(1).max(16),
});
const fields = [
  "productIdentity",
  "specifications",
  "price",
  "businessContact",
  "shippingNevada",
  "shippingPortugal",
  "taxes",
  "warranty",
] as const;
export const vendorAnswerSchema = z.strictObject({
  excerpts: z
    .array(
      z.strictObject({
        field: z.enum(fields),
        sourceId: z.string(),
        quote: z.string().min(1).max(500),
      }),
    )
    .max(8),
});
const discoveryPaths =
  /(?:^|\/)(?:products?|collections?|catalog|category|shop|store|buy|p|miners|gpu|server|kit)(?:[\/-]|$)/i;
const collectionPath = /(?:^|\/)(?:collections?|category|catalog)(?:\/|$)/i;
const detailPath = /(?:^|\/)(?:products?|p|buy)\/[^/]+/i;
const forbidden =
  /(?:^|\/)(?:account|login|signin|auth|checkout|cart|search|admin)(?:\/|$)/i;
const searchHosts =
  /(?:^|\.)(?:google\.[a-z.]+|bing\.com|yahoo\.com|duckduckgo\.com|search\.brave\.com)$/i;
export const VENDOR_MAX_ATTEMPTS = 6;
export const VENDOR_MAX_BYTES = 3_000_000;
export const VENDOR_HOST_SPACING_MS = 2500;
export const VENDOR_DEADLINE_MS = 600000;
type Metadata = z.infer<typeof vendorResearchSchema>;
const hostKey = (host: string) => host.toLowerCase().replace(/^www\./, "");
const approvedHosts = (input: Metadata) => [
  ...new Set(
    input.approvedHosts.flatMap((h) => [hostKey(h), `www.${hostKey(h)}`]),
  ),
];
function vendorURL(raw: string, hosts: string[]) {
  if (raw.length > 2048) throw Error("Vendor URL exceeds limit");
  const url = sourceURL(raw, hosts);
  if (
    url.search ||
    new URL(raw).hash ||
    forbidden.test(url.pathname) ||
    forbidden.test(slugText(url.pathname)) ||
    searchHosts.test(url.hostname)
  )
    throw Error("Vendor URL must be an approved public page.");
  return url;
}
/** Units are canonicalized only for identity matching, never for quotation comparison. */
export const vendorTokens = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /(\d)[\s_-]*(th|gh|mh|t|gb|tb|mb)(?:\s*[/·]\s*s)?\b/g,
      (_, n, unit) => `${n} ${unit === "t" ? "th" : unit} `,
    )
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((t) => t.length > 1) ?? [];
const slugText = (path: string) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};
const matchesTokens = (s: string, product: string) => {
  const found = new Set(vendorTokens(s)),
    wanted = vendorTokens(product);
  return wanted.length > 0 && wanted.every((t) => found.has(t));
};
const identities = (input: Metadata) =>
  [
    input.productName,
    ...(input.aliases ?? []),
    input.sku,
    input.modelNumber,
  ].filter((s): s is string => !!s);
const matchesProduct = (s: string, input: Metadata) =>
  identities(input).some((name) => matchesTokens(s, name));
const policyPatterns = {
  businessContact: /contact|dealer|business|eligib|phone|address/i,
  shippingNevada: /shippingNevada|Nevada|\bNV\b/i,
  shippingPortugal: /shippingPortugal|Portugal/i,
  taxes: /tax|VAT|IVA/i,
  warranty: /warrant|garant/i,
};
const policyPath =
  /contact|shipping|delivery|warranty|return|tax|terms|polic|envio|garant|versand|kontakt|liefer/i;
export function requestedVendorFields(input: Metadata) {
  const request = [...input.unresolved, ...input.acceptance].join(" ");
  return Object.entries(policyPatterns)
    .filter(([, pattern]) => pattern.test(request))
    .map(([field]) => field);
}
function neededPolicy(url: string, requested: string[]) {
  const path = new URL(url).pathname;
  return requested.some((field) => {
    if (field.startsWith("shipping"))
      return /ship|deliver|envio|versand|liefer|polic|terms/i.test(path);
    if (field === "businessContact") return /contact|kontakt|terms/i.test(path);
    if (field === "warranty")
      return /warrant|garant|return|polic|terms/i.test(path);
    return /tax|polic|terms/i.test(path);
  });
}
type Source = {
  id: string;
  url: string;
  text: string;
  retrievedAt: string;
  headings?: string[];
};
export type VendorFetchFailure = {
  url: string;
  status: number | null;
  retryAfter: number | null;
  failure: FetchFailure;
  discovery?: true;
};
export type VendorPages = {
  sources: Source[];
  unavailable: string[];
  productIds: string[];
  failures?: VendorFetchFailure[];
};
export class VendorFetchIssue extends Error {
  constructor(
    public code:
      FetchFailure | "product_not_found" | "structured_only_evidence",
    public failures: VendorFetchFailure[],
  ) {
    super(
      code === "product_not_found"
        ? "Product page not found by product-name tokens; task remains Open."
        : code === "structured_only_evidence"
          ? "Vendor structured-only evidence; canonical product page has no static identity plus price/specification; task remains Open."
          : `Vendor fetch ${code}; task remains Open.`,
    );
  }
}
export function vendorMetadata(raw: unknown) {
  const input = vendorResearchSchema.parse(raw);
  for (const host of input.approvedHosts) {
    if (
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/i.test(host) ||
      searchHosts.test(host)
    )
      throw Error("Vendor host is not approved.");
  }
  vendorURL(input.homepage, approvedHosts(input));
  return input;
}
export type VendorJobState = {
  cooldowns: Record<string, number>;
  retries: Record<
    string,
    { used: boolean; pending: boolean; nextCheckAt: number }
  >;
};
export type VendorRequestBudget = {
  attempts: number;
  discovery: number;
  limit: number;
};
export class VendorCooldown extends Error {
  constructor(
    public host: string,
    public nextCheckAt: number,
    public exhausted = false,
  ) {
    super(
      exhausted
        ? `Vendor transient retry exhausted for ${host}; task remains Open; owner review required.`
        : `Vendor host ${host} cooling until ${new Date(nextCheckAt).toISOString()}; task remains Open.`,
    );
  }
}
export function vendorOutputHold(error: unknown): string {
  if (error instanceof z.ZodError) {
    return (
      "Vendor model output held: " +
      error.issues
        .map(
          (issue) =>
            `${issue.path.join(".") || "answer"}: ${issue.code}${issue.code === "too_big" ? ` (maximum ${issue.maximum})` : ""}`,
        )
        .join("; ") +
      "; no result saved."
    );
  }
  return error instanceof Error ? error.message : "Vendor evidence unavailable";
}
const CACHE_TTL = 30 * 60 * 1000;
const CACHE_BYTES = 12_000_000;
type Cached = { outcome: FetchOutcome; expires: number; bytes: number };
type HostCache = { entries: Map<string, Cached> };
// One process-wide lane, including independent jobs/readers. No parallel vendor fetches.
let vendorLane: Promise<void> = Promise.resolve();
const pacingClocks = new WeakMap<() => number, Map<string, number>>();
const cooldownClocks = new WeakMap<() => number, Map<string, number>>();
type Reader = (
  url: string,
  hosts: string[],
  signal: AbortSignal,
  options?: PageOptions,
) => Promise<FetchOutcome | PublicPage>;
type VendorOptions = {
  maxAttempts?: number;
  maxBytes?: number;
  spacingMs?: number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
};
/** Serial public retrieval; redirects and retries consume the SAME attempt budget. */
export class VendorReview {
  private cache = new Map<string, HostCache>();
  private cacheBytes = 0;
  currentTime() {
    return this.now();
  }
  async waitUntil(at: number, signal: AbortSignal) {
    const ms = Math.max(0, at - this.now());
    if (this.options.wait) await this.options.wait(ms, signal);
    else await delay(ms, undefined, { signal });
  }
  private defaultState: VendorJobState = { cooldowns: {}, retries: {} };
  budget(raw: unknown, job: string): VendorRequestBudget {
    const input = vendorMetadata(raw);
    return {
      attempts: 0,
      discovery: 0,
      limit: this.cached(job, input.homepage) ? 3 : 6,
    };
  }
  restore(state: VendorJobState) {
    let cooldowns = cooldownClocks.get(this.now);
    if (!cooldowns) {
      cooldowns = new Map();
      cooldownClocks.set(this.now, cooldowns);
    }
    for (const [host, at] of cooldowns)
      if (at <= this.now()) cooldowns.delete(host);
    for (const [host, at] of Object.entries(state.cooldowns))
      if (at > this.now())
        cooldowns.set(host, Math.max(at, cooldowns.get(host) ?? 0));
    return cooldowns;
  }
  cooldown(raw: unknown, state: VendorJobState) {
    const input = vendorMetadata(raw);
    const cooldowns = this.restore(state);
    return Math.max(
      0,
      ...approvedHosts(input).map((h) => cooldowns.get(hostKey(h)) ?? 0),
    );
  }
  private cached(job: string, url: string) {
    const key = `${job}:${new URL(url).hostname}`;
    const host = this.cache.get(key);
    if (!host) return undefined;
    for (const [url, entry] of host.entries)
      if (entry.expires <= this.now()) {
        host.entries.delete(url);
        this.cacheBytes -= entry.bytes;
      }
    this.cache.delete(key);
    this.cache.set(key, host);
    return host.entries.get(url);
  }
  private remember(job: string, url: string, outcome: FetchOutcome) {
    // Cache successful discovery and stable absence, never transient/unsafe failures.
    if (
      outcome.failure !== null &&
      !(outcome.failure === "http" && outcome.status === 404)
    )
      return;
    const bytes = Buffer.byteLength(JSON.stringify(outcome));
    if (bytes > CACHE_BYTES) return;
    const key = `${job}:${new URL(url).hostname}`;
    let host = this.cache.get(key);
    if (!host) {
      host = { entries: new Map() };
      this.cache.set(key, host);
    }
    const old = host.entries.get(url);
    this.cacheBytes -= old?.bytes ?? 0;
    host.entries.delete(url);
    host.entries.set(url, { outcome, expires: this.now() + CACHE_TTL, bytes });
    this.cacheBytes += bytes;
    // Global bounds are stricter than the per-job 20-host maximum.
    while (this.cache.size > 20 || this.cacheBytes > CACHE_BYTES) {
      const first = this.cache.keys().next().value!;
      for (const entry of this.cache.get(first)!.entries.values())
        this.cacheBytes -= entry.bytes;
      this.cache.delete(first);
    }
    while (this.cache.has(key) && host.entries.size > 24) {
      const first = host.entries.keys().next().value!;
      this.cacheBytes -= host.entries.get(first)!.bytes;
      host.entries.delete(first);
    }
  }
  constructor(
    private fetchPage?: Reader,
    private now = Date.now,
    private options: VendorOptions = {},
  ) {}
  async sources(
    raw: unknown,
    signal: AbortSignal,
    job = "default",
    state = this.defaultState,
    budget?: VendorRequestBudget,
    checkpoint = () => {},
  ): Promise<VendorPages> {
    const previous = vendorLane;
    let release!: () => void;
    const slot = new Promise<void>((resolve) => {
      release = resolve;
    });
    vendorLane = previous.then(() => slot);
    let listener: ReturnType<typeof addAbortListener> | undefined;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          listener = addAbortListener(signal, () => reject(signal.reason));
        }),
      ]);
      signal.throwIfAborted();
      return await this.readSources(
        raw,
        signal,
        job,
        state,
        budget,
        checkpoint,
      );
    } finally {
      listener?.[Symbol.dispose]();
      release();
    }
  }
  private async readSources(
    raw: unknown,
    signal: AbortSignal,
    job: string,
    state: VendorJobState,
    budget: VendorRequestBudget | undefined,
    checkpoint: () => void,
  ): Promise<VendorPages> {
    const input = vendorMetadata(raw),
      hosts = approvedHosts(input);
    const cooling = this.cooldown(input, state);
    if (cooling > this.now())
      throw new VendorCooldown(
        hostKey(new URL(input.homepage).hostname),
        cooling,
      );
    const warm = !!this.cached(job, input.homepage);
    budget ??= { attempts: 0, discovery: 0, limit: warm ? 3 : 6 };
    const deadline = this.now() + VENDOR_DEADLINE_MS;
    const bounded = AbortSignal.any([
      signal,
      AbortSignal.timeout(VENDOR_DEADLINE_MS),
    ]);
    const sources: Source[] = [],
      unavailable: string[] = [],
      failures: VendorFetchFailure[] = [];
    const maxAttempts = Math.max(
      1,
      Math.min(
        budget.limit,
        6,
        Math.floor(this.options.maxAttempts ?? VENDOR_MAX_ATTEMPTS),
      ),
    );
    const maxBytes = Math.max(
      1,
      Math.min(VENDOR_MAX_BYTES, this.options.maxBytes ?? VENDOR_MAX_BYTES),
    );
    const spacing = Math.max(
      VENDOR_HOST_SPACING_MS,
      this.options.spacingMs ?? VENDOR_HOST_SPACING_MS,
    );
    const wait =
      this.options.wait ??
      (async (ms, signal) => {
        await delay(ms, undefined, { signal });
      });
    let attempts = budget.attempts,
      collections = 0,
      productRequests = 0,
      policyRequests = 0;
    let lastRequest = pacingClocks.get(this.now);
    if (!lastRequest) {
      lastRequest = new Map();
      pacingClocks.set(this.now, lastRequest);
    }
    const seen = new Set<string>();
    const productIds: string[] = [];
    const requested = requestedVendorFields(input);
    type Entry = {
      url: string;
      depth: number;
      collection: boolean;
      kind?: DiscoveryKind;
      priority?: number;
    };
    const score = (e: Entry) => {
      if (e.priority !== undefined) return e.priority;
      const path = new URL(e.url).pathname;
      return matchesProduct(slugText(path), input)
        ? 9
        : detailPath.test(path)
          ? 4
          : e.collection
            ? 2
            : discoveryPaths.test(path)
              ? 1
              : 0;
    };
    let sitemapCount = 0;
    const structuredURLs = new Set<string>();
    const discoveryStarted = new Set<string>();
    const queue: Entry[] = [
      { url: input.homepage, depth: 0, collection: false },
    ];
    const check = () => {
      bounded.throwIfAborted();
      if (this.now() >= deadline)
        throw Error("Vendor research deadline expired; task remains Open.");
    };
    const retriedURLs = new Set<string>();
    const beforeRequest = async (url: URL) => {
      check();
      if (attempts >= maxAttempts)
        throw Error("Vendor attempt budget exhausted");
      const key = hostKey(url.hostname);
      const cooling = this.restore(state).get(key) ?? 0;
      if (cooling > this.now()) throw new VendorCooldown(key, cooling);
      // Drop old pacing entries; retain all starts inside the spacing window.
      for (const [h, at] of lastRequest)
        if (at + spacing <= this.now()) lastRequest.delete(h);
      const last = lastRequest.get(key);
      const ms =
        last === undefined ? 0 : Math.max(0, last + spacing - this.now());
      if (this.now() + ms >= deadline)
        throw Error("Vendor research deadline expired");
      if (ms) await wait(ms, bounded);
      check();
      const retry = state.retries[url.href];
      if (retry?.pending) {
        if (retry.used && !retriedURLs.has(url.href))
          throw new VendorCooldown(key, retry.nextCheckAt, true);
        retry.used = true;
        retriedURLs.add(url.href);
      }
      attempts++;
      budget.attempts = attempts;
      // Reserve before dispatch so restart cannot replay an uncertain retry or reset the task cap.
      checkpoint();
      lastRequest.set(key, this.now());
    };
    while (queue.length) {
      check();
      const entry = queue.shift()!;
      if (seen.has(entry.url)) continue;
      if (
        !(
          policyPath.test(new URL(entry.url).pathname) &&
          neededPolicy(entry.url, requested)
        ) &&
        sources.some(
          (s) => productIds.includes(s.id) && hasVendorCandidates(s, input),
        )
      )
        continue;
      seen.add(entry.url);
      if (entry.collection && ++collections > 2) continue;
      const cacheable = !!entry.kind || entry.depth === 0 || entry.collection;
      const cached = cacheable ? this.cached(job, entry.url) : undefined;
      let outcome: FetchOutcome | undefined = cached?.outcome;
      if (!outcome) {
        if (attempts >= maxAttempts) continue;
        if (cacheable) {
          if (warm && budget.discovery >= 1) continue;
          budget.discovery++;
        } else if (
          policyPath.test(new URL(entry.url).pathname) &&
          neededPolicy(entry.url, requested)
        ) {
          if (policyRequests++ >= 1) continue;
        } else if (productRequests++ >= (warm ? 1 : 3)) continue;
        await beforeRequest(new URL(entry.url));
        const pageSignal = AbortSignal.any([
          bounded,
          AbortSignal.timeout(15000),
        ]);
        let listener: ReturnType<typeof addAbortListener> | undefined;
        let deferred: VendorCooldown | undefined;
        try {
          const aborted = new Promise<never>((_, reject) => {
            listener = addAbortListener(pageSignal, () =>
              reject(pageSignal.reason),
            );
          });
          const read = async (): Promise<FetchOutcome> => {
            pageSignal.throwIfAborted();
            let firstHop = true;
            const options: PageOptions = {
              maxRedirects: entry.kind ? 0 : 2,
              discovery: !!entry.kind,
              maxLinks: 100,
              maxBytes,
              beforeRequest: async (url) => {
                pageSignal.throwIfAborted();
                if (firstHop) {
                  firstHop = false;
                  return;
                }
                try {
                  await beforeRequest(url);
                } catch (error) {
                  if (error instanceof VendorCooldown) deferred = error;
                  throw error;
                }
              },
              afterRequest: (url) =>
                lastRequest.set(hostKey(url.hostname), this.now()),
              now: this.now,
              validateURL: (url) => {
                if (!entry.kind) return vendorURL(url, hosts);
                // Discovery queries can only be these exact worker-generated URLs.
                const next = sourceURL(url, hosts);
                if (next.href !== new URL(entry.url).href)
                  throw Error("Discovery redirect refused");
                return next;
              },
              linkPaths: /./,
            };
            const result = await (this.fetchPage ?? publicPageOutcome)(
              entry.url,
              hosts,
              pageSignal,
              options,
            );
            lastRequest.set(
              hostKey(
                new URL("finalUrl" in result ? result.finalUrl : result.url)
                  .hostname,
              ),
              this.now(),
            );
            if (deferred) throw deferred;
            if ("failure" in result) return result;
            return {
              status: 200,
              retryAfter: null,
              finalUrl: result.url,
              failure: null,
              page: result,
            };
          };
          outcome = await Promise.race([read(), aborted]);
          if (outcome.failure === null) {
            const url = entry.kind
              ? sourceURL(outcome.finalUrl, hosts)
              : vendorURL(outcome.finalUrl, hosts);
            if (
              outcome.page.url !== url.href ||
              Buffer.byteLength(outcome.page.text) > maxBytes
            )
              outcome = {
                status: outcome.status,
                retryAfter: null,
                finalUrl: url.href,
                failure: "size",
              };
          }
        } catch (error) {
          if (error instanceof VendorCooldown) throw error;
          check();
          outcome = {
            status: null,
            retryAfter: null,
            finalUrl: entry.url,
            failure: pageSignal.aborted ? "timeout" : "blocked",
          };
        } finally {
          listener?.[Symbol.dispose]();
        }
        check();
        if (outcome.failure !== null) {
          failures.push({
            url: outcome.finalUrl,
            status: outcome.status,
            retryAfter: outcome.retryAfter,
            failure: outcome.failure,
            ...(entry.kind ? { discovery: true as const } : {}),
          });
          if (
            outcome.status === 429 ||
            outcome.status === 503 ||
            outcome.failure === "rate_limited"
          ) {
            const host = hostKey(new URL(outcome.finalUrl).hostname);
            const seconds =
              outcome.retryAfter !== null && outcome.retryAfter >= 0
                ? Math.min(600, outcome.retryAfter)
                : 60;
            const nextCheckAt = this.now() + Math.max(spacing, seconds * 1000);
            state.cooldowns[host] = nextCheckAt;
            this.restore(state);
            if (
              !state.retries[outcome.finalUrl] &&
              Object.keys(state.retries).length >= 1000
            )
              throw new VendorCooldown(host, nextCheckAt, true);
            const retry = state.retries[outcome.finalUrl] ?? {
              used: false,
              pending: true,
              nextCheckAt,
            };
            retry.pending = true;
            retry.nextCheckAt = nextCheckAt;
            state.retries[outcome.finalUrl] = retry;
            throw new VendorCooldown(host, nextCheckAt, retry.used);
          }
        } else {
          for (const url of retriedURLs) state.retries[url]!.pending = false;
          checkpoint();
        }
        if (cacheable) this.remember(job, entry.url, outcome);
      }
      if (!outcome || outcome.failure !== null) {
        // A temporary vendor failure is an explicit hold even when another page
        // mentions the model. It must not be relabelled as missing evidence.
        if (
          outcome?.failure === "rate_limited" ||
          outcome?.failure === "server_error"
        )
          throw new VendorFetchIssue(outcome.failure, failures);
        unavailable.push(entry.url);
        continue;
      }
      const page = outcome.page;
      // Cached discovery is still untrusted and must obey this task's current allowlist.
      if (entry.kind) sourceURL(outcome.finalUrl, hosts);
      else vendorURL(outcome.finalUrl, hosts);
      seen.add(page.url);
      if (!entry.kind && structuredURLs.has(entry.url))
        structuredURLs.add(page.url);
      const enqueue = (url: string, kind?: DiscoveryKind, priority = 5) => {
        if (!seen.has(url) && !queue.some((e) => e.url === url))
          queue.push({ url, depth: 2, collection: false, kind, priority });
      };
      const local = (url: string) =>
        sameHostDiscoveryURL(url, page.url, (u) => vendorURL(u, hosts));
      const sitemapURL = (raw: string) =>
        sameHostDiscoveryURL(raw, page.url, (raw) => {
          if (raw.length > 2048 || new URL(raw).hash)
            throw Error("Unsupported sitemap URL");
          const u = sourceURL(raw, hosts);
          if (u.search) {
            if (
              !/\/sitemap[^/]*\.xml$/i.test(u.pathname) ||
              [...u.searchParams].some(
                ([key, value]) =>
                  !["from", "to"].includes(key) || !/^\d+$/.test(value),
              ) ||
              [...u.searchParams].length > 2
            )
              throw Error("Unsupported sitemap query");
          }
          const plain = new URL(u);
          plain.search = "";
          vendorURL(plain.href, hosts);
          return u;
        });
      if (entry.kind) {
        if (entry.kind === "robots") {
          let hints = 0;
          for (const match of page.text.matchAll(/^Sitemap:\s*(\S+)\s*$/gim)) {
            if (++hints > 500) break;
            try {
              enqueue(sitemapURL(match[1]!), "sitemap", 6);
            } catch {
              /* refused */
            }
          }
        } else if (entry.kind === "sitemap") {
          const parsed = sitemapLocations(page.text, 500 - sitemapCount);
          sitemapCount += parsed.entries.length;
          for (const raw of parsed.entries) {
            try {
              const url = parsed.index ? sitemapURL(raw) : local(raw),
                path = slugText(new URL(url).pathname);
              if (parsed.index)
                enqueue(url, "sitemap", /product/i.test(path) ? 5 : 1);
              else if (detailPath.test(path) || matchesProduct(path, input))
                enqueue(url, undefined, matchesProduct(path, input) ? 10 : 0);
            } catch {
              /* refused */
            }
          }
        } else {
          const parsed = structuredProducts(page.text, entry.kind, page.url);
          for (const product of parsed.products) {
            if (
              !matchesProduct(product.title, input) &&
              !matchesProduct(
                slugText(new URL(product.url, page.url).pathname),
                input,
              )
            )
              continue;
            try {
              const url = local(product.url);
              structuredURLs.add(url);
              enqueue(url, undefined, 10);
              if (product.handle && entry.kind !== "shopify-product")
                enqueue(`${url}.js`, "shopify-product", 2);
            } catch {
              /* refused */
            }
          }
          if (parsed.next) {
            const next = new URL(entry.url);
            const pageNumber = Number(next.searchParams.get("page"));
            // Fixed list pages, bounded by the global attempt budget.
            if (pageNumber < 12) {
              next.searchParams.set("page", String(pageNumber + 1));
              enqueue(next.href, "shopify-list", 4.5);
            }
          }
        }
        queue.sort((a, b) => score(b) - score(a));
        continue; // Raw JSON/XML/robots NEVER enters the evidence source list.
      }
      if (
        entry.depth === 0 &&
        !discoveryStarted.has(new URL(page.url).origin)
      ) {
        const origin = new URL(page.url).origin;
        discoveryStarted.add(origin);
        enqueue(`${origin}/robots.txt`, "robots", 1.5);
        enqueue(`${origin}/sitemap.xml`, "sitemap", 1);
        if (page.platform)
          for (const route of storeRoutes(
            origin,
            page.platform,
            vendorTokens(input.productName).join(" "),
          ))
            enqueue(
              route.url,
              route.kind,
              route.kind === "shopify-list" || route.kind === "woo" ? 6 : 5,
            );
      }
      const source = {
        id: `vendor-${sources.length + 1}`,
        url: page.url,
        text: page.text,
        headings: page.headings,
        retrievedAt: new Date(
          cached ? cached.expires - CACHE_TTL : this.now(),
        ).toISOString(),
      };
      sources.push(source);
      const pathname = new URL(page.url).pathname;
      if (
        (!policyPath.test(pathname) || detailPath.test(pathname)) &&
        (matchesProduct(slugText(pathname), input) ||
          detailPath.test(pathname) ||
          matchesProduct(page.text, input))
      )
        productIds.push(source.id);
      // Only the canonical homepage and at most two collection/category pages expand.
      if (entry.depth !== 0 && !entry.collection) {
        queue.sort((a, b) => score(b) - score(a));
        continue;
      }
      if (entry.depth >= 2) continue;
      const links = page.links.slice(0, 100).flatMap((raw): Entry[] => {
        try {
          const next = vendorURL(new URL(raw, page.url).href, hosts);
          const slug = slugText(next.pathname);
          const collection =
            collectionPath.test(slug) && !detailPath.test(slug);
          const candidate =
            matchesProduct(slug, input) ||
            detailPath.test(slug) ||
            discoveryPaths.test(slug);
          if (entry.depth === 1 && (collection || !candidate)) return [];
          if (
            !candidate &&
            !(policyPath.test(slug) && neededPolicy(next.href, requested))
          )
            return [];
          if (collection && collections >= 2) return [];
          return [{ url: next.href, depth: entry.depth + 1, collection }];
        } catch {
          return [];
        }
      });
      queue.push(...links);
      queue.sort((a, b) => score(b) - score(a));
    }
    check();
    const staticEvidence = sources.some(
      (s) => productIds.includes(s.id) && hasVendorCandidates(s, input),
    );
    if (sources.some((s) => structuredURLs.has(s.url)) && !staticEvidence)
      throw new VendorFetchIssue("structured_only_evidence", failures);
    if (!productIds.length) {
      const failure =
        failures.find((f) => f.failure === "rate_limited") ??
        failures.find((f) => f.failure === "server_error") ??
        failures.find((f) => f.failure === "size") ??
        failures.find((f) => !f.discovery) ??
        failures.find((f) => f.failure !== "http");
      throw new VendorFetchIssue(
        failure?.failure ?? "product_not_found",
        failures,
      );
    }
    return { sources, unavailable, productIds, failures };
  }
}

/** Product prefixes receive 80% of the text budget; optional policy evidence shares the rest. */
export function vendorContext(
  pages: VendorPages,
  budget: number,
  metadata: unknown,
) {
  const input = vendorMetadata(metadata),
    requested = requestedVendorFields(input);
  const products = pages.sources
    .filter((s) => pages.productIds.includes(s.id))
    .sort(
      (a, b) =>
        Number(matchesProduct(b.text, input)) -
        Number(matchesProduct(a.text, input)),
    );
  const policies = pages.sources.filter(
    (s) => !pages.productIds.includes(s.id) && neededPolicy(s.url, requested),
  );
  const productBudget = policies.length ? Math.floor(budget * 0.8) : budget;
  const select = (items: Source[], size: number) =>
    items.map((s) => ({
      ...s,
      text: s.text.slice(0, Math.floor(size / items.length)),
    }));
  return [
    ...select(products, productBudget),
    ...select(policies, budget - productBudget),
  ].map((source, i) => ({ sourceNumber: i + 1, ...source }));
}

/** Only punctuation is folded; case, whitespace and word order remain exact. */
export const normalizeVendorQuote = (s: string) =>
  s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—−]/g, "-");
const vendorFieldPatterns: Record<string, RegExp> = {
  price:
    /(?:[$€£¥]|\b(?:USD|EUR|GBP|MXN|CAD|AUD)\b)\s*\d[\d.,]*(?:[ \u00a0]\d{3})*|\d[\d.,]*(?:[ \u00a0]\d{3})*\s*(?:[$€£¥]|\b(?:USD|EUR|GBP|MXN|CAD|AUD)\b)/i,
  specifications:
    /\b(?:GB|TB|RAM|CPU|GPU|Xeon|watts?|hashrate)\b|\d\s*(?:[TGM]H\s*\/\s*s|W\b|GB\b|TB\b)/i,
  shippingNevada: /\b(?:Nevada|NV)\b/i,
  shippingPortugal: /\bPortugal\b/i,
  taxes: /\b(?:tax(?:es)?|VAT|IVA|MwSt)\b/i,
  warranty: /warrant|garant/i,
  businessContact: /@|\b(?:phone|contact|tel|address)\b/i,
};

type VendorAnswer = z.infer<typeof vendorAnswerSchema>;
type CandidateField = "productIdentity" | "price" | "specifications";
const priceContext = /\b(?:price|cost|sale|from|pre[çc]o|precio|preis|prix)\b/i;

/** All candidates are slices of one canonical static page, never joined quotations. */
export function vendorCandidates(
  source: Source,
  metadata: unknown,
): VendorAnswer {
  const input = vendorMetadata(metadata);
  const best = new Map<CandidateField, string>();
  const consider = (quote: string, protectedFields?: Set<CandidateField>) => {
    if (!quote || quote.length > 300) return;
    const identity = matchesProduct(quote, input);
    for (const [field, valid] of [
      ["productIdentity", identity],
      [
        "price",
        vendorFieldPatterns.price!.test(quote) &&
          (identity || priceContext.test(quote)),
      ],
      [
        "specifications",
        identity && vendorFieldPatterns.specifications!.test(quote),
      ],
    ] as const) {
      if (
        valid &&
        !protectedFields?.has(field) &&
        (!best.has(field) || quote.length < best.get(field)!.length)
      )
        best.set(field, quote);
    }
  };
  // Sentence/line boundaries preserve decimals and the exact intervening text.
  const starts = [0];
  for (const match of source.text.matchAll(/[.!?](?=\s|$)|\n+/g)) {
    const end = match.index + match[0].length;
    // Include adjacent sentences when product tokens and specifications are split.
    for (let i = starts.length - 1; i >= 0; i--) {
      if (end - starts[i]! > 302) break;
      consider(source.text.slice(starts[i], end).trim());
    }
    starts.push(end);
  }
  for (let i = starts.length - 1; i >= 0; i--) {
    if (source.text.length - starts[i]! > 302) break;
    consider(source.text.slice(starts[i]).trim());
  }
  // Flattened HTML can contain a single long line. Inspect bounded word windows
  // only for fields lacking a sentence candidate; no truncation of model quotes.
  const sentenceFields = new Set(best.keys());
  if (best.size < 3) {
    const words = [...source.text.matchAll(/\S+/g)];
    let end = 0;
    for (let start = 0; start < words.length; start++) {
      end = Math.max(end, start);
      while (
        end + 1 < words.length &&
        words[end + 1]!.index +
          words[end + 1]![0].length -
          words[start]!.index <=
          300
      )
        end++;
      consider(
        source.text.slice(
          words[start]!.index,
          words[end]!.index + words[end]![0].length,
        ),
        sentenceFields,
      );
    }
  }
  const heading = source.headings
    ?.filter(
      (s) =>
        s.length <= 300 && source.text.includes(s) && matchesProduct(s, input),
    )
    .sort((a, b) => a.length - b.length)[0];
  if (heading) best.set("productIdentity", heading);
  return {
    excerpts: [...best].map(([field, quote]) => ({
      field,
      sourceId: source.id,
      quote,
    })),
  };
}

function hasVendorCandidates(source: Source, input: Metadata) {
  const { excerpts } = vendorCandidates(source, input);
  return (
    excerpts.some((e) => e.field === "productIdentity") &&
    excerpts.some((e) => e.field === "price" || e.field === "specifications")
  );
}

/** Never combine identity and support from different product pages. */
export function deterministicVendorAnswer(
  metadata: unknown,
  pages: VendorPages,
) {
  for (const source of pages.sources) {
    if (!pages.productIds.includes(source.id)) continue;
    const answer = vendorCandidates(source, metadata);
    if (
      answer.excerpts.some((e) => e.field === "productIdentity") &&
      answer.excerpts.some(
        (e) => e.field === "price" || e.field === "specifications",
      )
    )
      return answer;
  }
  return undefined;
}

export function renderVendorReview(
  raw: unknown,
  metadata: unknown,
  pages: VendorPages,
) {
  const deterministic = deterministicVendorAnswer(metadata, pages);
  if (!deterministic) {
    try {
      return renderValidatedVendorReview(raw, metadata, pages);
    } catch (error) {
      throw Error(
        `Vendor no_static_evidence: no valid same-page identity plus price/specification candidate; ${vendorOutputHold(error)}`,
      );
    }
  }
  const excerpts = [...deterministic.excerpts];
  const parsed = vendorAnswerSchema.safeParse(raw);
  if (parsed.success) {
    for (const item of parsed.data.excerpts) {
      if (
        item.field === "productIdentity" ||
        item.field === "price" ||
        item.field === "specifications"
      )
        continue;
      // Optional model evidence is admitted only by the same exact quote/field
      // validator, including the final note limit. Bad optional evidence is omitted.
      try {
        renderValidatedVendorReview(
          { excerpts: [...excerpts, item] },
          metadata,
          pages,
        );
        excerpts.push(item);
      } catch {
        /* Leave this optional field unresolved. */
      }
    }
  }
  return renderValidatedVendorReview({ excerpts }, metadata, pages);
}

function renderValidatedVendorReview(
  raw: unknown,
  metadata: unknown,
  pages: VendorPages,
) {
  const input = vendorMetadata(metadata);
  const parsed = vendorAnswerSchema.safeParse(raw);
  if (!parsed.success) throw Error(vendorOutputHold(parsed.error));
  const answer = parsed.data;
  const quotes = new Map<string, { source: Source; quote: string }>();
  for (const item of answer.excerpts) {
    const source = pages.sources.find((s) => s.id === item.sourceId);
    const normalized = normalizeVendorQuote(item.quote);
    const offset = source
      ? normalizeVendorQuote(source.text).indexOf(normalized)
      : -1;
    if (
      !source ||
      (offset < 0 &&
        pages.sources.some((s) =>
          normalizeVendorQuote(s.text).includes(normalized),
        ))
    )
      throw Error("Vendor quote/source mismatch; no result saved.");
    if (offset < 0 || quotes.has(item.field))
      throw Error(
        "Vendor quotation did not match fetched text; no result saved.",
      );
    quotes.set(item.field, {
      source,
      quote: source.text.slice(offset, offset + item.quote.length),
    });
  }
  const identity = quotes.get("productIdentity");
  const support = [quotes.get("price"), quotes.get("specifications")].filter(
    (q) => q && identity && q.source.id === identity.source.id,
  );
  if (
    !identity ||
    !pages.productIds.includes(identity.source.id) ||
    !matchesProduct(identity.quote, input) ||
    !support.length
  )
    throw Error(
      "Product identity and a price/specification quote are required; task remains Open.",
    );
  for (const [field, { quote }] of quotes) {
    const shipping = field === "shippingNevada" || field === "shippingPortugal";
    if (
      (vendorFieldPatterns[field] && !vendorFieldPatterns[field].test(quote)) ||
      (shipping && !/ship|deliver|env[ií]o|versand|liefer|exped/i.test(quote))
    )
      throw Error(
        "Vendor quotation does not support its field; no result saved.",
      );
  }
  const missing = fields.filter((f) => !quotes.has(f));
  const note = [
    "AI draft; no vendor contact; stock/dealer/tax/warranty terms unconfirmed.",
    `Vendor: ${input.vendorName}\nProduct: ${input.productName}\nOrganization: ${input.organizationId}`,
    "Published claims only. Quotations are a partial evidence inventory and do not confirm stock, dealer eligibility or negotiated terms.",
    ...[...quotes].map(
      ([field, { source, quote }]) =>
        `${field}: “${quote}”\n${source.url}\nRetrieved ${source.retrievedAt}`,
    ),
    `Unresolved fields: ${missing.join(", ") || "none in this quotation inventory"}.`,
    `Original unresolved items: ${input.unresolved.join("; ") || "none supplied"}.`,
    `Unreadable pages: ${pages.unavailable.length}. Acceptance requires source/owner validation. No messages, purchases or vendor confirmation.`,
  ].join("\n\n");
  if (note.length > 3500)
    throw Error(
      "Vendor rendered result exceeds CRM note limit (maximum 3500 characters); no result saved.",
    );
  return note;
}
