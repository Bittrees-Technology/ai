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
        quote: z.string().min(1).max(300),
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
export const VENDOR_MAX_ATTEMPTS = 12;
export const VENDOR_MAX_BYTES = 3_000_000;
export const VENDOR_HOST_SPACING_MS = 500;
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
type Source = { id: string; url: string; text: string; retrievedAt: string };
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
  constructor(
    private fetchPage?: Reader,
    private now = Date.now,
    private options: VendorOptions = {},
  ) {}
  async sources(raw: unknown, signal: AbortSignal): Promise<VendorPages> {
    const input = vendorMetadata(raw),
      hosts = approvedHosts(input);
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
      Math.min(12, Math.floor(this.options.maxAttempts ?? VENDOR_MAX_ATTEMPTS)),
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
    let attempts = 0,
      collections = 0;
    const lastRequest = new Map<string, number>(),
      seen = new Set<string>();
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
    const beforeRequest = async (url: URL) => {
      check();
      if (attempts >= maxAttempts)
        throw Error("Vendor attempt budget exhausted");
      const key = hostKey(url.hostname),
        last = lastRequest.get(key);
      const ms =
        last === undefined ? 0 : Math.max(0, last + spacing - this.now());
      if (this.now() + ms >= deadline)
        throw Error("Vendor research deadline expired");
      if (ms) await wait(ms, bounded);
      check();
      attempts++;
      lastRequest.set(key, this.now());
    };
    while (queue.length && attempts < maxAttempts) {
      check();
      const entry = queue.shift()!;
      if (seen.has(entry.url)) continue;
      if (
        entry.kind &&
        sources.some(
          (s) =>
            productIds.includes(s.id) &&
            matchesProduct(s.text, input) &&
            (vendorFieldPatterns.price!.test(s.text) ||
              vendorFieldPatterns.specifications!.test(s.text)),
        )
      )
        continue;
      seen.add(entry.url);
      if (entry.collection && ++collections > 2) continue;
      let outcome: FetchOutcome | undefined;
      for (let retry = 0; retry <= 1; retry++) {
        const pageSignal = AbortSignal.any([
          bounded,
          AbortSignal.timeout(15000),
        ]);
        let listener: ReturnType<typeof addAbortListener> | undefined;
        try {
          const aborted = new Promise<never>((_, reject) => {
            listener = addAbortListener(pageSignal, () =>
              reject(pageSignal.reason),
            );
          });
          const read = async (): Promise<FetchOutcome> => {
            await beforeRequest(new URL(entry.url));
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
                await beforeRequest(url);
              },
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
            if (!this.fetchPage)
              return publicPageOutcome(entry.url, hosts, pageSignal, options);
            // Injected transports use the hook for each redirect, just like the public transport.
            const result = await this.fetchPage(
              entry.url,
              hosts,
              pageSignal,
              options,
            );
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
        } catch {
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
        if (outcome.failure === null) break;
        failures.push({
          url: outcome.finalUrl,
          status: outcome.status,
          retryAfter: outcome.retryAfter,
          failure: outcome.failure,
          ...(entry.kind ? { discovery: true as const } : {}),
        });
        if (
          outcome.failure !== "rate_limited" ||
          retry ||
          outcome.retryAfter === null ||
          outcome.retryAfter > 60 ||
          outcome.retryAfter < 0 ||
          attempts >= maxAttempts ||
          this.now() + outcome.retryAfter * 1000 + spacing + 15000 >= deadline
        )
          break;
        await wait(outcome.retryAfter * 1000, bounded);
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
        retrievedAt: new Date(this.now()).toISOString(),
      };
      sources.push(source);
      const pathname = new URL(page.url).pathname;
      if (
        matchesProduct(slugText(pathname), input) ||
        detailPath.test(pathname) ||
        matchesProduct(page.text, input)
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
      (s) =>
        productIds.includes(s.id) &&
        matchesProduct(s.text, input) &&
        (vendorFieldPatterns.price!.test(s.text) ||
          vendorFieldPatterns.specifications!.test(s.text)),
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
    /(?:[$€£¥]|\b(?:USD|EUR|GBP|MXN|CAD|AUD)\b).*\d|\d.*\b(?:USD|EUR|GBP|MXN|CAD|AUD)\b/i,
  specifications:
    /\d.*(?:\b(?:GB|TB|RAM|CPU|GPU|Xeon|watts?|hashrate|specifications?)\b|[TGM]H\s*\/\s*s)/i,
  shippingNevada: /\b(?:Nevada|NV)\b/i,
  shippingPortugal: /\bPortugal\b/i,
  taxes: /\b(?:tax(?:es)?|VAT|IVA|MwSt)\b/i,
  warranty: /warrant|garant/i,
  businessContact: /@|\b(?:phone|contact|tel|address)\b/i,
};

export function renderVendorReview(
  raw: unknown,
  metadata: unknown,
  pages: VendorPages,
) {
  const input = vendorMetadata(metadata),
    answer = vendorAnswerSchema.parse(raw);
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
    throw Error("Vendor evidence exceeds CRM note limit; no result saved.");
  return note;
}
