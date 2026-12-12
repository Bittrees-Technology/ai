import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { gzipSync, brotliCompressSync } from "node:zlib";
import {
  publicPageOutcome,
  exactPublicPageReader,
  pageText,
} from "../modules/research/public-pages.js";
import {
  VendorReview,
  vendorMetadata,
  renderVendorReview,
  vendorContext,
  vendorTokens,
  VendorFetchIssue,
  VendorCooldown,
  vendorOutputHold,
} from "../modules/research/vendor-review.js";

const metadata = (extra = {}) => ({
  kind: "vendor-verification",
  version: 1,
  organizationId: "11111111-1111-4111-8111-111111111111",
  vendorName: "Synthetic vendor",
  productName: "Example Miner 200TH",
  homepage: "https://vendor.example/",
  approvedHosts: ["vendor.example"],
  unresolved: [],
  acceptance: ["Exact product identity and public price/spec evidence"],
  ...extra,
});
const signal = () => new AbortController().signal;
const product =
  "Example Miner 200 TH/s. Price €1999. Specifications: 32 GB RAM.";
type Response = {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  address?: string;
  error?: boolean;
};
/** HTTPS/DNS fixture: exercises the production transport with no sockets or public DNS. */
function fixture(
  routes: Record<string, Response | Response[]>,
  extra = {},
  options = {},
) {
  let now = 1_800_000_000_000,
    active = 0;
  const calls: { url: string; at: number }[] = [],
    waits: number[] = [];
  const transport: any = {
    lookup: async (host: string) => [
      {
        address:
          (routes[`dns:${host}`] as Response | undefined)?.address ??
          "93.184.216.34",
        family: 4,
      },
    ],
    get: (url: URL, opts: any, callback: any) => {
      assert.equal(active++, 0, "network requests must stay serial");
      assert.equal(opts.headers["Accept-Encoding"], "identity");
      assert.equal(opts.headers.Authorization, undefined);
      assert.equal(opts.headers.Cookie, undefined);
      opts.lookup(url.hostname, { all: true }, (_err: any, addresses: any[]) =>
        assert.equal(addresses[0].family, 4),
      );
      calls.push({ url: url.href, at: now });
      const route = routes[url.href];
      const response = (Array.isArray(route) ? route.shift() : route) ?? {
        status: 404,
      };
      const req = new EventEmitter();
      queueMicrotask(() => {
        if (response.error) {
          active--;
          req.emit("error", Error("synthetic network error"));
          return;
        }
        const res: any = new EventEmitter();
        res.statusCode = response.status ?? 200;
        res.headers = {
          "content-type": "text/html; charset=utf-8",
          ...response.headers,
        };
        let destroyed = false;
        res.destroy = () => {
          destroyed = true;
          active--;
        };
        callback(res);
        if (response.body)
          res.emit(
            "data",
            Buffer.isBuffer(response.body)
              ? response.body
              : Buffer.from(response.body),
          );
        if (!destroyed) {
          active--;
          res.emit("end");
        }
      });
      return req;
    },
  };
  const m = metadata(extra);
  const reader = new VendorReview(
    (url, hosts, signal, opts) =>
      publicPageOutcome(url, hosts, signal, opts, transport),
    () => now,
    {
      wait: async (ms, s) => {
        s.throwIfAborted();
        waits.push(ms);
        now += ms;
      },
      ...options,
    },
  );
  return {
    m,
    reader,
    calls,
    waits,
    transport,
    run: (extra = {}) => reader.sources({ ...m, ...extra }, signal()),
    advance: (ms: number) => {
      now += ms;
    },
  };
}
const home = (links: string[]) => ({
  body: links.map((url) => `<a href="${url}">link</a>`).join(""),
});
function note(
  pages: Awaited<ReturnType<VendorReview["sources"]>>,
  m: unknown,
  id = pages.productIds[0]!,
  identity = "Example Miner 200 TH/s",
  price = "Price €1999.",
) {
  return renderVendorReview(
    {
      excerpts: [
        { field: "productIdentity", sourceId: id, quote: identity },
        { field: "price", sourceId: id, quote: price },
      ],
    },
    m,
    pages,
  );
}

test("all approved hosts and www/apex canonical redirects resolve once before discovery", async () => {
  const f = fixture(
    {
      "https://vendor.example/": {
        status: 301,
        headers: { location: "https://www.vendor.example/en/" },
      },
      "https://www.vendor.example/en/": home([
        "https://shop.example/products/example-miner",
        "https://outside.example/products/example-miner",
      ]),
      "https://shop.example/products/example-miner": {
        status: 308,
        headers: { location: "/products/example-miner/" },
      },
      "https://shop.example/products/example-miner/": { body: product },
    },
    { approvedHosts: ["WWW.VENDOR.EXAMPLE", "shop.example"] },
  );
  const pages = await f.run();
  assert.equal(f.calls.length, 4);
  assert.equal(pages.sources[0]!.url, "https://www.vendor.example/en/");
  assert.equal(
    pages.sources[1]!.url,
    "https://shop.example/products/example-miner/",
  );
  assert.match(note(pages, f.m), /Price €1999/);
  assert.ok(f.calls[1]!.at - f.calls[0]!.at >= 2500);
  assert.ok(f.calls[3]!.at - f.calls[2]!.at >= 2500);
});

test("every allowlist entry is used without admitting subdomains or lookalikes", async () => {
  const hosts = Array.from({ length: 8 }, (_, i) => `vendor${i}.example`);
  const routes: Record<string, Response> = {
    "https://vendor0.example/": home(
      hosts.slice(1).map((h) => `https://${h}/products/miner`),
    ),
  };
  for (const host of hosts.slice(1))
    routes[`https://${host}/products/miner`] = { body: product };
  const f = fixture(routes, {
    homepage: "https://vendor0.example/",
    approvedHosts: hosts,
  });
  assert.equal((await f.run()).productIds.length, 1);
  assert.deepEqual(
    f.calls.map((c) => new URL(c.url).hostname),
    hosts.slice(0, 2),
  );
  assert.throws(() =>
    vendorMetadata(metadata({ approvedHosts: [...hosts, "ninth.example"] })),
  );
});

for (const target of [
  "https://evil.example/products/miner",
  "https://sub.vendor.example/products/miner",
  "https://vendor.example.evil.example/",
  "http://vendor.example/",
  "https://vendor.example/login",
  "https://vendor.example/%61ccount",
  "https://vendor.example/products/miner?token=x",
  "https://vendor.example/products/miner#x",
  "https://127.0.0.1/",
]) {
  test(`redirect stays blocked before second request: ${target}`, async () => {
    const f = fixture({
      "https://vendor.example/": { status: 302, headers: { location: target } },
    });
    await assert.rejects(f.run(), (e: any) => e.code === "blocked");
    assert.equal(f.calls.length, 1);
  });
}

test("two redirects allowed; a third hop, loops and private DNS are refused", async () => {
  for (const loop of [false, true]) {
    const f = fixture({
      "https://vendor.example/": { status: 301, headers: { location: "/en" } },
      "https://vendor.example/en": {
        status: 302,
        headers: { location: loop ? "/" : "/en/" },
      },
      "https://vendor.example/en/": {
        status: 308,
        headers: { location: "/store/" },
      },
    });
    await assert.rejects(f.run(), (e: any) => e.code === "redirect");
    assert.equal(f.calls.length, loop ? 2 : 3);
  }
  const good = fixture({
    "https://vendor.example/": { status: 301, headers: { location: "/en" } },
    "https://vendor.example/en": { status: 302, headers: { location: "/en/" } },
    "https://vendor.example/en/": { body: product },
  });
  assert.match(note(await good.run(), good.m), /Price/);
  const privateDNS = fixture({
    "dns:vendor.example": { address: "192.168.1.1" },
  });
  await assert.rejects(privateDNS.run(), (e: any) => e.code === "blocked");
  assert.equal(privateDNS.calls.length, 0);
});

test("exact-URL supplier reader still refuses canonical redirects", async () => {
  const f = fixture({
    "https://vendor.example/": { status: 301, headers: { location: "/en/" } },
  });
  await assert.rejects(
    exactPublicPageReader(["https://vendor.example/"], f.transport)(
      "https://vendor.example/",
      signal(),
    ),
    /redirect/,
  );
  assert.equal(f.calls.length, 1);
});

for (const status of [429, 503]) {
  test(`${status} records cooldown, refuses early reentry, retries only once after expiry`, async () => {
    const f = fixture({
      "https://vendor.example/": [
        { status, headers: { "retry-after": "60" } },
        { body: product },
      ],
    });
    await assert.rejects(
      f.run(),
      (e: any) => e instanceof VendorCooldown && !e.exhausted,
    );
    await assert.rejects(f.run(), VendorCooldown);
    assert.equal(f.calls.length, 1);
    f.advance(60000);
    assert.match(note(await f.run(), f.m), /Price/);
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls[1]!.at - f.calls[0]!.at >= 60000);
    const held = fixture({
      "https://vendor.example/": { status, headers: { "retry-after": "0" } },
    });
    await assert.rejects(held.run(), VendorCooldown);
    held.advance(2500);
    await assert.rejects(
      held.run(),
      (e: any) => e instanceof VendorCooldown && e.exhausted,
    );
    held.advance(2500);
    await assert.rejects(held.run(), (e: any) => e.exhausted);
    assert.equal(held.calls.length, 2);
  });
}
for (const retryAfter of [undefined, "garbage", "61", "-1", "900"]) {
  test(`Retry-After ${retryAfter} sets bounded cooldown without inline retry`, async () => {
    const f = fixture({
      "https://vendor.example/": {
        status: 429,
        headers: retryAfter ? { "retry-after": retryAfter } : {},
      },
    });
    const expected =
      retryAfter === "61" ? 61000 : retryAfter === "900" ? 600000 : 60000;
    await assert.rejects(
      f.run(),
      (e: any) =>
        e instanceof VendorCooldown &&
        e.nextCheckAt === 1_800_000_000_000 + expected,
    );
    assert.equal(f.calls.length, 1);
  });
}
test("Retry-After HTTP dates are respected", async () => {
  const date = new Date(1_800_000_000_000 + 60000).toUTCString();
  const f = fixture({
    "https://vendor.example/": [
      { status: 503, headers: { "retry-after": date } },
      { body: product },
    ],
  });
  await assert.rejects(
    f.run(),
    (e: any) => e.nextCheckAt === 1_800_000_060_000,
  );
  f.advance(60000);
  await f.run();
  assert.equal(f.calls[1]!.at - f.calls[0]!.at, 60000);
});

for (const status of [404, 500, 502]) {
  test(`${status} retains typed fetch status instead of product-not-found`, async () => {
    const f = fixture({ "https://vendor.example/": { status } });
    await assert.rejects(
      f.run(),
      (e: any) =>
        e.code === (status === 404 ? "http" : "server_error") &&
        e.failures[0]!.status === status,
    );
    assert.equal(f.calls.length, 1);
  });
}

test("redirects consume the shared cold request budget, capped at six", async () => {
  for (const cap of [3, 6, 12, 99]) {
    const f = fixture(
      {
        "https://vendor.example/": home(
          Array.from({ length: 20 }, (_, i) => `/products/${i}`),
        ),
      },
      {},
      { maxAttempts: cap },
    );
    await assert.rejects(f.run());
    assert.equal(f.calls.length, Math.min(cap, 6));
  }
  const f = fixture(
    {
      "https://vendor.example/": { status: 301, headers: { location: "/en/" } },
      "https://vendor.example/en/": home(["/products/miner"]),
      "https://vendor.example/products/miner": { status: 503 },
    },
    {},
    { maxAttempts: 3 },
  );
  await assert.rejects(f.run(), VendorCooldown);
  assert.equal(f.calls.length, 3);
});

test("depth-2 discovery expands at most two collection/category pages, prioritizing products", async () => {
  const f = fixture(
    {
      "https://vendor.example/": home([
        "/shipping",
        "/collections/miners",
        "/category/hardware",
        "/catalog/other",
      ]),
      "https://vendor.example/collections/miners": home([
        "/products/example-miner",
        "/collections/deeper",
      ]),
      "https://vendor.example/category/hardware": home([
        "/p/example-miner",
        "/category/deeper",
      ]),
      "https://vendor.example/products/example-miner": { body: product },
      "https://vendor.example/p/example-miner": { body: product },
      "https://vendor.example/shipping": { body: "Shipping to Portugal." },
    },
    { unresolved: ["Shipping to Portugal"] },
  );
  const pages = await f.run();
  assert.equal(pages.productIds.length, 1);
  assert.deepEqual(
    f.calls.map((c) => new URL(c.url).pathname),
    ["/", "/collections/miners", "/products/example-miner", "/shipping"],
  );
  assert.match(note(pages, f.m), /Price/);
});

for (const path of [
  "product",
  "collection",
  "collections",
  "catalog",
  "category",
  "shop",
  "store",
  "buy",
  "p",
  "products",
  "miners",
  "gpu",
  "server",
  "kit",
  "custom/example-miner-200-th",
]) {
  test(`discovery path ${path} reaches model identity text`, async () => {
    const url = `https://vendor.example/${path}/miner`;
    const f = fixture({
      "https://vendor.example/": home([url]),
      [url]: { body: product },
    });
    assert.match(note(await f.run(), f.m), /Price/);
  });
}

test("homepage product, reviewed aliases, SKU and modelNumber can establish identity", async () => {
  for (const extra of [
    {},
    { aliases: ["Machine-XYZ"] },
    { sku: "SKU-12345" },
    { modelNumber: "Model-ABC" },
  ]) {
    const identity =
      "aliases" in extra
        ? "Machine-XYZ"
        : "sku" in extra
          ? "SKU-12345"
          : "modelNumber" in extra
            ? "Model-ABC"
            : "Example Miner 200 T";
    const f = fixture(
      { "https://vendor.example/": { body: `${identity}. Price €1999.` } },
      extra,
    );
    const pages = await f.run();
    assert.deepEqual(pages.productIds, ["vendor-1"]);
    assert.match(note(pages, f.m, "vendor-1", identity), /Price/);
  }
  assert.deepEqual(
    vendorTokens("Miner 200TH/s 16-GB"),
    vendorTokens("MINER 200 T 16 GB"),
  );
  assert.deepEqual(vendorTokens("10GH/s 20MH/s"), vendorTokens("10 GH 20 MH"));
  assert.deepEqual(vendorTokens("200-T 32GB"), vendorTokens("200 TH/s 32 GB"));
});

for (const encoding of ["identity", "gzip", "br"]) {
  for (const charset of ["utf-8", "latin1", "iso-8859-1"]) {
    test(`entity and text fidelity: ${encoding}/${charset}`, async () => {
      const html =
        "<h1>Example Miner 200 TH/s</h1><p>Price &euro;1999. caf&#233; &pound; &trade; &ndash; &mdash; &hellip; &rsquo; &ldquo; &rdquo; &#x1F600; café</p>";
      const bytes = Buffer.from(html, charset === "utf-8" ? "utf8" : "latin1");
      const body =
        encoding === "gzip"
          ? gzipSync(bytes)
          : encoding === "br"
            ? brotliCompressSync(bytes)
            : bytes;
      const f = fixture({
        "https://vendor.example/": {
          body,
          headers: {
            "content-type": `text/html; charset=${charset}`,
            "content-encoding": encoding,
          },
        },
      });
      const pages = await f.run();
      assert.ok(
        pages.sources[0]!.text.includes(
          "Price €1999. café £ ™ – — … ’ “ ” 😀 café",
        ),
      );
      assert.match(note(pages, f.m), /Price €1999/);
      assert.throws(
        () => note(pages, f.m, "vendor-1", "Example miner 200 TH/s"),
        /did not match/,
      );
    });
  }
}

test("encoded and decoded body limits, unsupported charset/compression and corrupt data fail closed", async () => {
  for (const [body, headers, failure] of [
    [Buffer.alloc(3_000_001, 65), {}, "size"],
    [
      gzipSync(Buffer.alloc(3_000_001, 65)),
      { "content-encoding": "gzip" },
      "size",
    ],
    [
      brotliCompressSync(Buffer.alloc(3_000_001, 65)),
      { "content-encoding": "br" },
      "size",
    ],
    [
      Buffer.from(product),
      { "content-type": "text/html; charset=utf-16" },
      "encoding",
    ],
    [Buffer.from(product), { "content-encoding": "deflate" }, "encoding"],
    [Buffer.from(product), { "content-encoding": "gzip" }, "encoding"],
  ] as const) {
    const f = fixture(
      { "https://vendor.example/": { body, headers } },
      {},
      { maxBytes: 4_000_000 },
    );
    await assert.rejects(f.run(), (e: any) => e.code === failure);
  }
  assert.equal(
    pageText("&amp;euro; &#xD800; &constructor; &toString; &apos; &AMP;"),
    "&euro; � &constructor; &toString; ' &",
  );
});

test("candidate paths never bypass identity, same-page price/spec, or exact contiguous quotes", async () => {
  const f = fixture(
    {
      "https://vendor.example/": home(["/products/wrong", "/shipping"]),
      "https://vendor.example/products/wrong": {
        body: "Different Miner 100TH. Price €1999.",
      },
      "https://vendor.example/shipping": {
        body: "Example Miner 200TH. Price €1999.",
      },
    },
    { unresolved: ["Shipping Portugal"] },
  );
  const pages = await f.run();
  assert.throws(
    () => note(pages, f.m, "vendor-2", "Different Miner 100TH"),
    /identity/,
  );
  const valid = fixture({ "https://vendor.example/": { body: product } });
  const good = await valid.run();
  good.sources.push({
    id: "policy",
    url: "https://vendor.example/shipping",
    text: "Price €1999.",
    retrievedAt: "now",
  });
  assert.throws(
    () =>
      renderVendorReview(
        {
          excerpts: [
            {
              field: "productIdentity",
              sourceId: "vendor-1",
              quote: "Example Miner 200 TH/s",
            },
            { field: "price", sourceId: "policy", quote: "Price €1999." },
          ],
        },
        valid.m,
        good,
      ),
    /same|price\/specification/,
  );
  for (const quote of [
    "Example Miner 200TH/s",
    "Example Miner 200  TH/s",
    "Example Miner 200 TH / s",
  ])
    assert.throws(
      () => note(good, valid.m, "vendor-1", quote),
      /did not match/,
    );
});

test("model context sends product prefixes first with 80% share and only requested policies", async () => {
  const f = fixture(
    {
      "https://vendor.example/": home([
        "/shipping",
        "/warranty",
        "/products/miner",
      ]),
      "https://vendor.example/products/miner": {
        body: product + "x".repeat(9000),
      },
      "https://vendor.example/shipping": {
        body: "Shipping to Portugal. " + "p".repeat(9000),
      },
      "https://vendor.example/warranty": { body: "Warranty terms" },
    },
    { unresolved: ["Shipping Portugal"] },
  );
  const pages = await f.run();
  assert.equal(f.calls.length, 3);
  const context = vendorContext(pages, 1000, f.m);
  assert.equal(context[0]!.id, pages.productIds[0]);
  assert.equal(context[0]!.text.length, 800);
  assert.equal(context[1]!.text.length, 200);
  assert.ok(
    context.every((s) =>
      pages.sources.find((p) => p.id === s.id)!.text.startsWith(s.text),
    ),
  );
});

test("a homepage model mention does not disguise a product-page temporary failure", async () => {
  for (const status of [429, 503, 502]) {
    const f = fixture({
      "https://vendor.example/": {
        body: `Example Miner 200TH <a href="/products/miner">Details</a>`,
      },
      "https://vendor.example/products/miner": { status },
    });
    await assert.rejects(f.run(), (e: any) =>
      status === 502 ? e.code === "server_error" : e instanceof VendorCooldown,
    );
  }
});

test("cancellation interrupts explicit cooldown waiting and prevents a retry", async () => {
  const abort = new AbortController();
  const reader = new VendorReview();
  const pending = reader.waitUntil(Date.now() + 60000, abort.signal);
  abort.abort(Error("Owner cancelled retry"));
  await assert.rejects(pending, /abort/i);
});

test("unrelated pages still hold for product-not-found; common named entities decode once", async () => {
  const f = fixture({
    "https://vendor.example/": { body: "Unrelated vendor homepage" },
  });
  await assert.rejects(
    f.run(),
    (e: any) =>
      e.code === "product_not_found" &&
      e.failures.every((f: any) => f.discovery && f.status === 404),
  );
  assert.equal(
    pageText("&eacute; &auml; &micro; &times; &copy; &reg; &lt;literal&gt;"),
    "é ä µ × © ® <literal>",
  );
});

test("oversized temporary-error bodies retain the HTTP rate-limit/server issue", async () => {
  for (const status of [429, 503, 502]) {
    const f = fixture({
      "https://vendor.example/": { status, body: Buffer.alloc(3_000_001, 65) },
    });
    await assert.rejects(f.run(), (e: any) =>
      status === 502
        ? e.code === "server_error" && e.failures[0].status === status
        : e instanceof VendorCooldown,
    );
  }
});

test("3 MB streamed page boundary; shared compatibility reader still defaults to 1 MB", async () => {
  const body = product + "x".repeat(3_000_000 - Buffer.byteLength(product));
  const f = fixture({ "https://vendor.example/": { body } });
  assert.equal((await f.run()).sources.length, 1);
  const tooLarge = fixture({ "https://vendor.example/": { body: body + "x" } });
  await assert.rejects(tooLarge.run(), (e: any) => e.code === "size");
  const legacy = await publicPageOutcome(
    "https://vendor.example/",
    ["vendor.example"],
    signal(),
    {},
    f.transport,
  );
  assert.equal(legacy.failure, "size");
});

const jsonResponse = (value: unknown) => ({
  body: JSON.stringify(value),
  headers: { "content-type": "application/json" },
});
const xmlResponse = (body: string) => ({
  body,
  headers: { "content-type": "application/xml" },
});
const shopHome = {
  body: '<script>Shopify.shop="vendor.example";</script>Welcome',
};
const wooHome = {
  body: '<link href="/wp-content/plugins/woocommerce/style.css">Welcome',
};
const shopList = "https://vendor.example/products.json?limit=250&page=1";
const suggest =
  "https://vendor.example/search/suggest.json?q=example%20miner%20200%20th&resources[type]=product&resources[limit]=10";
const wooSearch =
  "https://vendor.example/wp-json/wc/store/v1/products?search=example%20miner%20200%20th";

test("robots Sitemap and sitemap index locate same-host canonical product HTML only", async () => {
  const f = fixture({
    "https://vendor.example/": { body: "Welcome" },
    "https://vendor.example/robots.txt": {
      body: "User-agent: *\nSitemap: https://vendor.example/index.xml\n",
      headers: { "content-type": "text/plain" },
    },
    "https://vendor.example/index.xml": xmlResponse(
      "<sitemapindex><sitemap><loc>https://vendor.example/sitemap_products_1.xml?bad=1</loc></sitemap><sitemap><loc>https://vendor.example/products-map.xml</loc></sitemap></sitemapindex>",
    ),
    "https://vendor.example/products-map.xml": xmlResponse(
      "<urlset><url><loc>https://vendor.example/products/example-miner-200th</loc></url></urlset>",
    ),
    "https://vendor.example/products/example-miner-200th": { body: product },
  });
  const pages = await f.run();
  assert.match(note(pages, f.m), /Price/);
  assert.deepEqual(
    pages.sources.map((s) => new URL(s.url).pathname),
    ["/", "/products/example-miner-200th"],
  );
  assert.ok(
    f.calls.findIndex((c) => c.url.endsWith("/index.xml")) <
      f.calls.findIndex((c) => c.url.endsWith("/sitemap.xml")) ||
      !f.calls.some((c) => c.url.endsWith("/sitemap.xml")),
  );
  assert.ok(f.calls.every((c) => !c.url.includes("bad=1")));
});

test("sitemap.xml fallback and global 500-entry cap", async () => {
  const f = fixture({
    "https://vendor.example/": { body: "Welcome" },
    "https://vendor.example/sitemap.xml": xmlResponse(
      `<urlset>${Array.from({ length: 500 }, (_, i) => `<url><loc>https://vendor.example/about/${i}</loc></url>`).join("")}<url><loc>https://vendor.example/products/example-miner-200th</loc></url></urlset>`,
    ),
    "https://vendor.example/products/example-miner-200th": { body: product },
  });
  await assert.rejects(f.run(), (e: any) => e.code === "product_not_found");
  assert.ok(!f.calls.some((c) => c.url.includes("/products/")));
  const found = fixture({
    "https://vendor.example/": { body: "Welcome" },
    "https://vendor.example/sitemap.xml": xmlResponse(
      "<urlset><url><loc>https://vendor.example/products/example-miner-200th</loc></url></urlset>",
    ),
    "https://vendor.example/products/example-miner-200th": { body: product },
  });
  assert.match(note(await found.run(), found.m), /Price/);
});

test("Shopify products.json pagination maps handle to HTML; JSON never becomes evidence", async () => {
  const f = fixture({
    "https://vendor.example/": shopHome,
    [shopList]: jsonResponse({
      products: Array.from({ length: 250 }, (_, i) => ({
        title: "Other product",
        handle: `other-${i}`,
      })),
    }),
    "https://vendor.example/products.json?limit=250&page=2": jsonResponse({
      products: [
        {
          title: "Example Miner 200TH",
          handle: "opaque-handle",
          variants: [{ price: "1.00" }],
        },
      ],
    }),
    "https://vendor.example/products/opaque-handle": { body: product },
  });
  const pages = await f.run();
  assert.match(note(pages, f.m), /Price €1999/);
  assert.ok(pages.sources.every((s) => !/json|\.js$/.test(s.url)));
  assert.equal(
    pages.sources.find((s) => s.id === pages.productIds[0])!.url,
    "https://vendor.example/products/opaque-handle",
  );
  assert.ok(f.calls.length <= 12);
});

test("Shopify fixed suggest and product.js locate canonical HTML and never supply quotes", async () => {
  const f = fixture({
    "https://vendor.example/": shopHome,
    [shopList]: jsonResponse({ products: [] }),
    [suggest]: jsonResponse({
      resources: {
        results: {
          products: [
            {
              title: "Example Miner 200TH",
              handle: "opaque",
              url: "/products/opaque",
            },
          ],
        },
      },
    }),
    "https://vendor.example/products/opaque": {
      body: '<div id="app">Example Miner 200TH</div><script>renderPrice()</script>',
    },
    "https://vendor.example/products/opaque.js": jsonResponse({
      title: "Example Miner 200TH",
      handle: "opaque",
      price: 199900,
    }),
  });
  await assert.rejects(
    f.run(),
    (e: any) =>
      e.code === "structured_only_evidence" &&
      /structured-only evidence/.test(e.message),
  );
  assert.ok(f.calls.some((c) => c.url.endsWith("/products/opaque.js")));
});

test("Woo fixed store search maps permalink to HTML with exact page evidence", async () => {
  const f = fixture({
    "https://vendor.example/": wooHome,
    [wooSearch]: jsonResponse([
      {
        name: "Example Miner 200TH",
        permalink: "https://vendor.example/shop/opaque",
        prices: { price: "100" },
      },
    ]),
    "https://vendor.example/shop/opaque": { body: product },
  });
  const pages = await f.run();
  assert.match(note(pages, f.m), /Price €1999/);
  assert.equal(pages.sources[1]!.url, "https://vendor.example/shop/opaque");
  assert.ok(
    f.calls.every((c) => !c.url.includes("search=") || c.url === wooSearch),
  );
});

test("structured off-host, blocked, auth and external-search results never trigger a request", async () => {
  const products = [
    {
      title: "Example Miner 200TH",
      handle: "miner",
      url: "https://evil.example/products/miner",
    },
    { title: "Example Miner 200TH", handle: "../../login" },
    {
      title: "Example Miner 200TH",
      handle: "search",
      url: "https://google.com/search?q=miner",
    },
    {
      title: "Example Miner 200TH",
      handle: "miner",
      url: "https://other.example/products/miner",
    },
  ];
  const f = fixture(
    {
      "https://vendor.example/": shopHome,
      [shopList]: jsonResponse({ products }),
      "https://vendor.example/robots.txt": {
        body: "Sitemap: https://other.example/map.xml",
        headers: { "content-type": "text/plain" },
      },
      "https://vendor.example/sitemap.xml": xmlResponse(
        "<urlset><url><loc>https://other.example/products/miner</loc></url><url><loc>https://vendor.example/login</loc></url><url><loc>https://google.com/search</loc></url></urlset>",
      ),
    },
    { approvedHosts: ["vendor.example", "other.example"] },
  );
  await assert.rejects(f.run(), (e: any) => e.code === "product_not_found");
  assert.ok(f.calls.every((c) => new URL(c.url).hostname === "vendor.example"));
  assert.ok(f.calls.every((c) => !/\/login|\/products\/miner/.test(c.url)));
  const unknown = fixture({
    "https://vendor.example/": home([
      "/search?q=miner",
      "https://bing.com/search?q=miner",
    ]),
  });
  await assert.rejects(unknown.run());
  assert.ok(
    unknown.calls.every((c) => !/search|products\.json|wp-json/.test(c.url)),
  );
});

test("structured discovery redirects cannot escape the fixed endpoint", async () => {
  const f = fixture({
    "https://vendor.example/": wooHome,
    [wooSearch]: {
      status: 302,
      headers: { location: "https://evil.example/" },
    },
  });
  await assert.rejects(f.run());
  assert.ok(f.calls.every((c) => new URL(c.url).hostname === "vendor.example"));
});

test("quote/source attribution has its own issue; curly punctuation folds without fuzzy matching", async () => {
  const f = fixture(
    {
      "https://vendor.example/": {
        body: "Example Miner 200TH — “Ice Angel” Edition. Price €1999.",
      },
    },
    { productName: 'Example Miner 200TH - "Ice Angel" Edition' },
  );
  const pages = await f.run();
  assert.match(
    note(pages, f.m, "vendor-1", 'Example Miner 200TH - "Ice Angel" Edition'),
    /— “Ice Angel”/,
  );
  pages.sources.push({
    id: "other",
    url: "https://vendor.example/products/other",
    text: "Other unique quotation",
    retrievedAt: "now",
  });
  for (const id of ["vendor-1", "missing"]) {
    assert.throws(
      () =>
        renderVendorReview(
          {
            excerpts: [
              {
                field: "productIdentity",
                sourceId: id,
                quote: "Other unique quotation",
              },
            ],
          },
          f.m,
          pages,
        ),
      /quote\/source mismatch/,
    );
  }
  assert.throws(
    () =>
      note(pages, f.m, "vendor-1", 'example Miner 200TH - "Ice Angel" Edition'),
    /did not match/,
  );
  const context = vendorContext(pages, 1000, f.m);
  assert.equal(context[0]!.sourceNumber, 1);
  assert.equal(context[0]!.id, "vendor-1");
});

test("quotes accept 500 characters and map 501 to its exact field", async () => {
  const { vendorAnswerSchema } =
    await import("../modules/research/vendor-review.js");
  const answer = (n: number) => ({
    excerpts: [
      { field: "productIdentity", sourceId: "vendor-1", quote: "x".repeat(n) },
    ],
  });
  assert.ok(vendorAnswerSchema.safeParse(answer(500)).success);
  const parsed = vendorAnswerSchema.safeParse(answer(501));
  assert.ok(!parsed.success);
  assert.match(
    vendorOutputHold(parsed.error),
    /excerpts.0.quote: too_big \(maximum 500\)/,
  );
  const many = vendorAnswerSchema.safeParse({
    excerpts: Array(9).fill(answer(1).excerpts[0]),
  });
  assert.ok(!many.success);
  assert.match(vendorOutputHold(many.error), /excerpts: too_big \(maximum 8\)/);
});

test("Shopify partition sitemap queries are bounded locators, not arbitrary searches", async () => {
  const f = fixture({
    "https://vendor.example/": { body: "Welcome" },
    "https://vendor.example/sitemap.xml": xmlResponse(
      "<sitemapindex><sitemap><loc>https://vendor.example/sitemap_products_1.xml?from=1&amp;to=250</loc></sitemap></sitemapindex>",
    ),
    "https://vendor.example/sitemap_products_1.xml?from=1&to=250": xmlResponse(
      "<urlset><url><loc>https://vendor.example/products/example-miner-200th</loc></url></urlset>",
    ),
    "https://vendor.example/products/example-miner-200th": { body: product },
  });
  assert.match(note(await f.run(), f.m), /Price/);
});

test("structured-only hold requires a readable HTML page; fetch size/blocked reasons survive", async () => {
  for (const [response, code] of [
    [{ body: "x".repeat(3_000_001) }, "size"],
    [{ status: 403 }, "http"],
    [
      { body: "<script>renderProductAndPrice()</script>" },
      "structured_only_evidence",
    ],
  ] as const) {
    const f = fixture({
      "https://vendor.example/": shopHome,
      [shopList]: jsonResponse({
        products: [{ title: "Example Miner 200TH", handle: "opaque" }],
      }),
      "https://vendor.example/products/opaque": response,
    });
    await assert.rejects(f.run(), (e: any) => e.code === code);
  }
});

test("job cache reuses Shopify catalog across products; TTL expiry and job isolation refetch", async () => {
  const second = "Second Miner 100TH. Price €2000.";
  const f = fixture({
    "https://vendor.example/": shopHome,
    [shopList]: jsonResponse({
      products: [
        { title: "Example Miner 200TH", handle: "opaque-one" },
        { title: "Second Miner 100TH", handle: "opaque-two" },
      ],
    }),
    "https://vendor.example/products/opaque-one": { body: product },
    "https://vendor.example/products/opaque-two": { body: second },
  });
  await f.run();
  assert.equal(f.calls.length, 3);
  const before = f.calls.length;
  const pages = await f.run({ productName: "Second Miner 100TH" });
  assert.equal(pages.sources.at(-1)!.text, second);
  assert.equal(f.calls.length - before, 1);
  assert.equal(f.calls.filter((c) => c.url === shopList).length, 1);
  f.advance(30 * 60 * 1000);
  await f.run();
  assert.equal(f.calls.filter((c) => c.url === shopList).length, 2);
  await f.reader.sources(f.m, signal(), "different-job");
  assert.equal(f.calls.filter((c) => c.url === shopList).length, 3);
});

test("sitemap and Woo search caches are reused and rematched without quoting discovery", async () => {
  for (const kind of ["woo", "sitemap"] as const) {
    const locator =
      kind === "woo" ? wooSearch : "https://vendor.example/sitemap.xml";
    const f = fixture({
      "https://vendor.example/": kind === "woo" ? wooHome : { body: "Home" },
      [locator]:
        kind === "woo"
          ? jsonResponse([
              {
                name: "Example Miner 200TH",
                permalink: "https://vendor.example/products/opaque",
              },
            ])
          : xmlResponse(
              "<urlset><url><loc>https://vendor.example/products/example-miner-200-th</loc></url></urlset>",
            ),
      "https://vendor.example/products/opaque": { body: product },
      "https://vendor.example/products/example-miner-200-th": { body: product },
    });
    await f.run();
    const before = f.calls.length;
    assert.match(note(await f.run(), f.m), /Price/);
    assert.equal(f.calls.filter((c) => c.url === locator).length, 1);
    assert.ok(f.calls.length - before <= 3);
  }
});

test("host spacing survives task boundaries and concurrent callers use one network lane", async () => {
  const f = fixture({
    "https://vendor.example/": home(["/products/miner"]),
    "https://vendor.example/products/miner": { body: product },
  });
  await Promise.all([f.run(), f.run(), f.run()]);
  assert.equal(f.calls.length, 4);
  for (let i = 1; i < f.calls.length; i++)
    assert.ok(f.calls[i]!.at - f.calls[i - 1]!.at >= 2500);
});

test("cold six and warm three include redirects; warm network discovery is at most one", async () => {
  const f = fixture(
    {
      "https://vendor.example/": home(["/products/start", "/shipping"]),
      "https://vendor.example/products/start": {
        status: 301,
        headers: { location: "/products/second" },
      },
      "https://vendor.example/products/second": {
        status: 301,
        headers: { location: "/products/final" },
      },
      "https://vendor.example/products/final": { body: product },
      "https://vendor.example/shipping": { body: "Shipping to Portugal." },
    },
    { unresolved: ["Shipping Portugal"] },
  );
  await f.run();
  assert.ok(f.calls.length <= 6);
  const before = f.calls.length;
  await f.run();
  assert.equal(f.calls.length - before, 3);
  assert.ok(!f.calls.slice(before).some((c) => c.url.endsWith("/shipping")));
});

test("cache evicts beyond twenty hosts and caps retained bytes", async () => {
  const routes: Record<string, Response> = {};
  for (let i = 0; i < 21; i++)
    routes[`https://vendor${i}.example/`] = { body: product };
  const f = fixture(routes);
  const run = (i: number) =>
    f.run({
      homepage: `https://vendor${i}.example/`,
      approvedHosts: [`vendor${i}.example`],
    });
  for (let i = 0; i < 21; i++) await run(i);
  await run(0);
  assert.equal(
    f.calls.filter((c) => c.url === "https://vendor0.example/").length,
    2,
  );
  assert.ok((f.reader as any).cache.size <= 20);
  assert.ok((f.reader as any).cacheBytes <= 12_000_000);
});

test("redirect destination shares one retry across different entry URLs", async () => {
  const f = fixture({
    "https://vendor.example/": {
      status: 301,
      headers: { location: "/canonical" },
    },
    "https://vendor.example/other": {
      status: 301,
      headers: { location: "/canonical" },
    },
    "https://vendor.example/canonical": { status: 429 },
  });
  await assert.rejects(f.run(), VendorCooldown);
  f.advance(60000);
  await assert.rejects(
    f.run({ homepage: "https://vendor.example/other" }),
    (e: any) => e.exhausted,
  );
  f.advance(60000);
  await assert.rejects(f.run(), (e: any) => e.exhausted);
  assert.equal(f.calls.filter((c) => c.url.endsWith("/canonical")).length, 2);
});

test("cancelled lane waiter does not release another caller into an active fetch", async () => {
  let entered!: () => void, unblock!: () => void;
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  const blocked = new Promise<void>((r) => {
    unblock = r;
  });
  let calls = 0;
  const reader = new VendorReview(async (url) => {
    calls++;
    if (calls === 1) {
      entered();
      await blocked;
    }
    return { url, text: product, links: [] };
  });
  const first = reader.sources(metadata(), signal(), "first");
  await ready;
  const abort = new AbortController();
  const second = reader.sources(metadata(), abort.signal, "second");
  abort.abort(Error("cancel queued reader"));
  await assert.rejects(second, /cancel queued/);
  const third = reader.sources(metadata(), signal(), "third");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  unblock();
  await Promise.all([first, third]);
  assert.equal(calls, 2);
});

test("rendered note stays at 3500 even when every quote is within 500", async () => {
  const { vendorAnswerSchema } =
    await import("../modules/research/vendor-review.js");
  const quotes = [
    ["productIdentity", "Example Miner 200TH"],
    ["price", "Price USD 100"],
    ["specifications", "32 GB RAM"],
    ["businessContact", "Contact sales@example.com"],
    ["shippingNevada", "Shipping to Nevada"],
    ["shippingPortugal", "Shipping to Portugal"],
    ["taxes", "Taxes and VAT"],
    ["warranty", "Warranty"],
  ].map(([field, prefix]) => ({
    field,
    sourceId: "vendor-1",
    quote: (prefix! + " ").padEnd(500, "x"),
  }));
  assert.ok(vendorAnswerSchema.safeParse({ excerpts: quotes }).success);
  assert.throws(
    () =>
      renderVendorReview({ excerpts: quotes }, metadata(), {
        sources: [
          {
            id: "vendor-1",
            url: "https://vendor.example/products/miner",
            text: quotes.map((q) => q.quote).join(" "),
            retrievedAt: "now",
          },
        ],
        unavailable: [],
        productIds: ["vendor-1"],
      }),
    /rendered result.*maximum 3500/,
  );
});

test("request and retry reservations are checkpointed before an uncertain dispatch", async () => {
  const f = fixture({ "https://vendor.example/": { status: 429 } });
  const state = { cooldowns: {}, retries: {} };
  const budget = f.reader.budget(f.m, "durable");
  const receipts: any[] = [];
  const checkpoint = () => {
    receipts.push(structuredClone({ state, budget, calls: f.calls.length }));
  };
  await assert.rejects(
    f.reader.sources(f.m, signal(), "durable", state, budget, checkpoint),
    VendorCooldown,
  );
  assert.equal(receipts[0].budget.attempts, 1);
  assert.equal(receipts[0].calls, 0);
  f.advance(60000);
  await assert.rejects(
    f.reader.sources(f.m, signal(), "durable", state, budget, checkpoint),
    (e: any) => e.exhausted,
  );
  assert.equal(receipts.at(-1).state.retries[f.m.homepage].used, true);
  assert.equal(receipts.at(-1).calls, 1);
  assert.equal(budget.attempts, 2);
});

test("host cooldown applies to another job and reader on the same process clock", async () => {
  const f = fixture({ "https://vendor.example/": { status: 429 } });
  await assert.rejects(f.run(), VendorCooldown);
  await assert.rejects(
    f.reader.sources(f.m, signal(), "another-job", {
      cooldowns: {},
      retries: {},
    }),
    VendorCooldown,
  );
  assert.equal(f.calls.length, 1);
});
