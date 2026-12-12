import { htmlEntities as entities } from "./html-entities.js";
import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
export function publicIPv4(ip: string) {
  if (isIP(ip) !== 4) return false;
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return !(
    [0, 10, 127].includes(a) ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0 || b === 2)) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0)
  );
}
export function sourceURL(value: string, hosts: string[]) {
  const u = new URL(value);
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    (u.port && u.port !== "443") ||
    !hosts.includes(u.hostname) ||
    isIP(u.hostname)
  )
    throw new Error("Source host is not approved");
  u.hash = "";
  return u;
}
// One pass: an encoded ampersand never causes a second entity expansion.
export const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (whole, name: string) => {
    if (!name.startsWith("#"))
      return Object.hasOwn(entities, name) ? entities[name]! : whole;
    const c = /^#x/i.test(name)
      ? parseInt(name.slice(2), 16)
      : Number(name.slice(1));
    return c > 0 && c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff)
      ? String.fromCodePoint(c)
      : "�";
  });
export function pageText(html: string) {
  return decode(
    html
      .replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}
const publicTransport = { lookup, get };
export const PUBLIC_PAGE_MAX_BYTES = 3_000_000;
const DEFAULT_PAGE_MAX_BYTES = 1_000_000;
export type PublicPage = {
  url: string;
  text: string;
  links: string[];
  /** Exact title/H1 text, used only when it also occurs in the extracted text. */
  headings?: string[];
  platform?: "shopify" | "woocommerce";
};
export type FetchFailure =
  | "blocked"
  | "redirect"
  | "rate_limited"
  | "server_error"
  | "http"
  | "size"
  | "encoding"
  | "network"
  | "unsupported"
  | "timeout"
  | "budget";
export type FetchOutcome = {
  status: number | null;
  /** Seconds, parsed from delta-seconds or HTTP-date; null means absent/invalid. */
  retryAfter: number | null;
  finalUrl: string;
} & ({ failure: null; page: PublicPage } | { failure: FetchFailure });
export type PageOptions = {
  /** Raw bounded JSON/XML/text for discovery only; never quote evidence. */
  discovery?: boolean;
  maxRedirects?: number;
  maxBytes?: number;
  linkPaths?: RegExp;
  validateURL?: (raw: string) => URL;
  /** Runs before EACH network attempt, including redirects. */
  beforeRequest?: (url: URL) => Promise<void>;
  /** Completion hook, including redirects/failures; vendor pacing is conservative from completion. */
  afterRequest?: (url: URL) => void;
  now?: () => number;
  maxLinks?: number;
};
const defaultPaths =
  /team|people|leadership|professionals|partners|about|contact|location|investments|strategies|philosophy/i;
export async function publicPageOutcome(
  raw: string,
  hosts: string[],
  signal: AbortSignal,
  options: PageOptions = {},
  transport = publicTransport,
): Promise<FetchOutcome> {
  let finalUrl = raw,
    status: number | null = null,
    retryAfter: number | null = null;
  const fail = (failure: FetchFailure): FetchOutcome => ({
    failure,
    status,
    retryAfter,
    finalUrl,
  });
  const maxBytes = Math.max(
    1,
    Math.min(PUBLIC_PAGE_MAX_BYTES, options.maxBytes ?? DEFAULT_PAGE_MAX_BYTES),
  );
  const validate = (raw: string) => {
    const url = sourceURL(raw, hosts);
    options.validateURL?.(raw);
    return url;
  };
  const visited = new Set<string>();
  for (let hop = 0; ; hop++) {
    let url: URL;
    try {
      url = validate(finalUrl);
      if (visited.has(url.href)) return fail("redirect");
      visited.add(url.href);
    } catch {
      return fail("blocked");
    }
    try {
      await options.beforeRequest?.(url);
    } catch {
      return fail(signal.aborted ? "timeout" : "budget");
    }
    let response: {
      location?: string;
      type: string;
      encoding: string;
      body: Buffer;
    };
    try {
      signal.throwIfAborted();
      const addresses = await transport.lookup(url.hostname, {
        all: true,
        family: 4,
      });
      if (!addresses.length || addresses.some((a) => !publicIPv4(a.address)))
        return fail("blocked");
      const address = addresses[0]!;
      signal.throwIfAborted();
      response = await new Promise((resolve, reject) => {
        const req = transport.get(
          url,
          {
            signal,
            family: 4,
            agent: false,
            headers: {
              "User-Agent": "BittreesResearch/1.0 (public investor research)",
              Accept: options.discovery
                ? "application/json,application/xml,text/xml,text/plain"
                : "text/html,text/plain",
              "Accept-Encoding": "identity",
            },
            lookup: ((_host: any, opts: any, cb: any) =>
              opts.all
                ? cb(null, [{ address: address.address, family: 4 }])
                : cb(null, address.address, 4)) as any,
          },
          (res) => {
            status = res.statusCode || 0;
            const retry = String(res.headers["retry-after"] ?? "").trim();
            const seconds = /^\d+$/.test(retry)
              ? Number(retry)
              : /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(retry)
                ? Math.max(
                    0,
                    Math.ceil(
                      (Date.parse(retry) - (options.now ?? Date.now)()) / 1000,
                    ),
                  )
                : NaN;
            retryAfter = Number.isFinite(seconds) ? seconds : null;
            let size = 0;
            const chunks: Buffer[] = [];
            res.on("data", (chunk) => {
              size += chunk.length;
              if (size > maxBytes) {
                reject(new Error("size"));
                res.destroy();
                return;
              }
              chunks.push(Buffer.from(chunk));
            });
            res.on("error", reject);
            res.on("aborted", () => reject(new Error("network")));
            res.on("end", () =>
              resolve({
                location: res.headers.location,
                type: String(res.headers["content-type"] || ""),
                encoding: String(res.headers["content-encoding"] || "identity")
                  .toLowerCase()
                  .trim(),
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on("error", reject);
      });
    } catch (error) {
      return fail(
        signal.aborted
          ? "timeout"
          : status === 429 || status === 503
            ? "rate_limited"
            : status !== null && status >= 500
              ? "server_error"
              : error instanceof Error && error.message === "size"
                ? "size"
                : "network",
      );
    } finally {
      options.afterRequest?.(url);
    }
    if ([301, 302, 303, 307, 308].includes(status!)) {
      if (!response.location || hop >= (options.maxRedirects ?? 2))
        return fail("redirect");
      try {
        const next = validate(new URL(response.location, url).href);
        finalUrl = next.href;
      } catch {
        return fail("blocked");
      }
      continue;
    }
    if (status === 429 || status === 503) return fail("rate_limited");
    if (status! >= 500) return fail("server_error");
    if (status !== 200) return fail("http");
    if (
      !(
        options.discovery
          ? /^(?:application\/(?:json|xml)|text\/(?:xml|plain))(?:;|$)/i
          : /^text\/(html|plain)(?:;|$)/i
      ).test(response.type)
    )
      return fail("unsupported");
    let html: string;
    try {
      let body = response.body;
      if (response.encoding === "gzip")
        body = gunzipSync(body, { maxOutputLength: maxBytes });
      else if (response.encoding === "br")
        body = brotliDecompressSync(body, { maxOutputLength: maxBytes });
      else if (response.encoding !== "identity") return fail("encoding");
      if (body.length > maxBytes) return fail("size");
      const charset =
        /charset\s*=\s*["']?([^;\s"']+)/i
          .exec(response.type)?.[1]
          ?.toLowerCase() ?? "utf-8";
      if (!["utf-8", "utf8", "latin1", "iso-8859-1"].includes(charset))
        return fail("encoding");
      html = body.toString(
        charset === "latin1" || charset === "iso-8859-1" ? "latin1" : "utf8",
      );
    } catch (error) {
      return fail(
        (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
          ? "size"
          : "encoding",
      );
    }
    if (options.discovery)
      return {
        status,
        retryAfter,
        finalUrl: url.href,
        failure: null,
        page: { url: url.href, text: html, links: [] },
      };
    const platform =
      /cdn\.shopify\.com|\bShopify\.(?:shop|routes)|name=["']shopify/i.test(
        html,
      )
        ? ("shopify" as const)
        : /woocommerce|wp-content\/plugins\/woo|wp-json\/wc\/store/i.test(html)
          ? ("woocommerce" as const)
          : undefined;
    const links = [...html.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)].flatMap(
      (m) => {
        try {
          const u = validate(new URL(decode(m[1]!), url).href);
          return (options.linkPaths ?? defaultPaths).test(u.pathname)
            ? [u.href]
            : [];
        } catch {
          return [];
        }
      },
    );
    return {
      status,
      retryAfter,
      finalUrl: url.href,
      failure: null,
      page: {
        url: url.href,
        text: pageText(html),
        headings: [...html.matchAll(/<(title|h1)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
          .slice(0, 20)
          .map((m) => pageText(m[2]!))
          .filter(Boolean),
        ...(platform ? { platform } : {}),
        links: [...new Set(links)].slice(0, options.maxLinks ?? 30),
      },
    };
  }
}

/** Compatibility reader: other research paths retain their existing contract. */
export async function publicPage(
  raw: string,
  hosts: string[],
  signal: AbortSignal,
  redirects = 0,
  transport = publicTransport,
  maxRedirects = 3,
  linkPaths = defaultPaths,
): Promise<PublicPage> {
  const result = await publicPageOutcome(
    raw,
    hosts,
    signal,
    {
      maxRedirects: Math.max(0, maxRedirects - redirects),
      linkPaths,
    },
    transport,
  );
  if (result.failure !== null)
    throw Error(`Source unavailable or not public: ${result.failure}`);
  return result.page;
}

/** Exact-URL reader: resolve only an approved URL and never follow a redirect. */
export function exactPublicPageReader(
  approved: readonly string[],
  transport = publicTransport,
) {
  const urls = new Set(
    approved.map((raw) => {
      const url = new URL(raw);
      if (url.hash) throw Error("Source URL contains a fragment");
      return sourceURL(raw, [url.hostname]).href;
    }),
  );
  return async (raw: string, signal: AbortSignal) => {
    if (!urls.has(raw)) throw Error("Source URL is outside the reviewed scope");
    const { url, text } = await publicPage(
      raw,
      [new URL(raw).hostname],
      signal,
      0,
      transport,
      0,
    );
    return { url, text };
  };
}
