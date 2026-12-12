# Vendor verification worker

Phase 1.11 adds an explicitly selected vendor branch to the existing CRM project worker. It is off when `vendorResearch` is omitted from the local run input or automatic-project configuration. This change enables no existing project or schedule.

## Adapter shape

The existing authenticated local project-work create route accepts this additive input. Existing project task permission and local execution admission remain required.

```json
{
  "confirmed": true,
  "projectId": "uuid",
  "profileId": "existing-local-profile",
  "mode": "work",
  "vendorResearch": true
}
```

A source task must be Open, have category `AI review`, and carry `data.organizationId` equal to `data.vendorResearch.organizationId`. Its metadata is strict and versioned.

```json
{
  "vendorResearch": {
    "kind": "vendor-verification",
    "version": 1,
    "organizationId": "uuid",
    "vendorName": "Selected vendor",
    "productName": "Exact selected product name",
    "homepage": "https://vendor.example/",
    "approvedHosts": ["vendor.example"],
    "aliases": ["Reviewed product alias"],
    "sku": "REVIEWED-SKU",
    "modelNumber": "REVIEWED-MODEL",
    "unresolved": ["Stock and dealer eligibility"],
    "acceptance": [
      "Exact product identity and public price or specification evidence"
    ]
  }
}
```

`unresolved` and `acceptance` are bounded arrays of strings. Acceptance is source/owner metadata. The model cannot change it or establish independent validation. The fixed result gate requires a product-identity quote containing all normalized product-name tokens (or one complete reviewed alias, SKU or model number) and a price/specification quote from the same fetched product page. Missing fields are listed as unresolved in the draft.

## Source prerequisite before activation

The vendor worker selects only through the read-only `tasks.vendor` tool with exactly `{projectId, limit: 50, afterId}`. It strictly parses the flat `{tasks, truncated, nextAfterId, checkedAt}` projection; each task contains `id`, `version`, `updatedAt`, `name`, `description`, `category`, `status`, `organizationId` and `vendorResearch`. No nested `data` is expected in this inventory. It pages in increasing ID order, rejects overlapping pages or invalid cursors, and skips completed or held task/version pairs. Legacy draft/review and supplier paths continue using their existing tools and claim arguments.

The worker journals the selected task/version, original run ID and metadata digest before claiming through the existing typed connector with this exact-selection extension.

```json
{
  "tool": "tasks.claim",
  "arguments": {
    "projectId": "uuid",
    "runId": "original-operation-uuid",
    "taskId": "selected-task-uuid",
    "version": 1
  }
}
```

The authoritative vendor task contract v1 requires CRM to supply `tasks.vendor` and the additive `taskId`/`version` selector, atomically validate current project/task permission, category, Open status and exact task version, and return `claimed.task` with `id`, `version` and `data` (including status, category, organization and vendor metadata). The Phase 1.12b consumer alignment does not establish that these source additions are deployed. An exact repeated run ID must return the original claim/finish receipt. Changed parameters under that ID must conflict. No vendor activation is supported until CRM supplies this contract. The AI never retries using the older unfiltered claim after a source rejects the selector.

After an exact claim, the AI checks returned task ID/version and `claimed.task.data` Open status, category, organization and metadata digest before public retrieval. A valid draft is saved solely through `tasks.finish` with `projectId`, the original `runId` and `result`. Existing source authority, lease, result receipt and final work-item validation rules remain source responsibilities. The worker does not call task update, stock/price mutation or contact tools. A rejected or unsupported claim produces no public fetch or result.

## Retrieval and evidence

Phase 2.1 uses every owner-approved host entry (maximum eight), treating only its apex and `www.` spelling as equivalent. Other subdomains, lookalikes and unlisted hosts are refused. The public HTTPS reader remains DNS-pinned, with no cookies, authorization headers or browser state. Every hop rechecks the allowlist, URL restrictions and public IPv4 DNS answers. Up to two canonical redirects per page are allowed within that list, including homepage locale/trailing-slash redirects; loops, a third redirect and off-list redirects are refused. Discovery starts from the final canonical homepage URL and records final URLs in evidence. Fragments, authentication paths, IP hosts and nonpublic DNS answers remain refused. Queries/search remain refused except the exact worker-generated discovery routes described below.

Discovery is serial and depth-2: homepage → at most two collection/category/catalog pages → product candidates. Product links from the homepage are also allowed; policy and product pages do not expand further. Paths include product(s), collection(s), catalog, category, shop, store, buy, p/, miners, gpu, server and kit, plus URLs whose slug matches the selected identity. Product candidate classification accepts slug tokens, a product-detail path, or matching identity text. A homepage with matching identity text can qualify. Classification only selects evidence for review: an unrelated `/products/` page still fails the identity result gate. Phase 2.4 adds bounded structured discovery below. No search engine, browser or robots bypass is added.

`VENDOR_MAX_ATTEMPTS` defaults to twelve total attempts, including redirects, retries and failed reads. Constructor configuration can lower it or raise it only to twelve. `VENDOR_MAX_BYTES` and the shared transport hard ceiling are 3,000,000 bytes for both encoded and decompressed bodies (configuration can only lower this). Encoded reads stream and destroy the response immediately above that cap; gzip/br decompression has the same output ceiling. Other shared-reader callers retain their 1,000,000-byte default. Size failures retain the distinct `size` code. Quote sources need no separate 1 MB cap: model context remains bounded independently. Requests have a 15-second limit; the claimed retrieval/model turn retains its ten-minute deadline. Requests never run in parallel and have at least 500 ms between request starts on the same normalized host, including redirects and retries. Cancellation interrupts both reads and waiting.

`publicPageOutcome` returns `status`, `retryAfter` (seconds or null), `finalUrl` and a typed `failure`, or the extracted page on success. HTTP 429/503 become `rate_limited`, other 5xx become `server_error`; HTTP, redirect, blocked, network, timeout, size, encoding, unsupported and budget failures remain distinguishable. Only 429/503 with a valid Retry-After of at most 60 seconds receive one retry, provided the attempt cap and deadline leave room for the wait, host spacing and a full page timeout. HTTP-date headers are supported. An exhausted temporary response holds with its own code and status even if another page mentions the product. The durable vendor issue records `code` and bounded `fetchFailures`; it keeps the original claim. Other unreadable optional pages remain unresolved. Legacy readers retain their return/throw contract, including exact-URL supplier redirect denial.

Phase 2.4 discovery reads `robots.txt` for `Sitemap:` hints, then falls back to `/sitemap.xml` and sitemap indexes. It inspects at most 500 total `<loc>` entries across indexes and URL sets. Only same-host HTTPS product candidates proceed to HTML retrieval; sitemap-index `from`/`to` numeric queries are allowed for Shopify partitions. All discovery requests consume the same serial attempt, redirect/retry, spacing and deadline budget as pages. Structured requests do not follow redirects.

A static Shopify/WooCommerce marker enables only its fixed public routes: Shopify `/products.json?limit=250&page=n`, `/products/{handle}.js` and `/search/suggest.json?q=<encoded product tokens>&resources[type]=product&resources[limit]=10`; WooCommerce `/wp-json/wc/store/v1/products?search=<encoded product tokens>`. Shopify handles map to `/products/{handle}` HTML and WooCommerce permalinks must pass the same-host public-page gate. Other query routes, external search engines, off-host results and unsafe handles are rejected. Product-name/alias matching ranks candidates; structured content is never sent as a source to the model or rendered as quotation evidence. Discovery stops once static identity plus price/spec evidence has been located; requested HTML policy retrieval can continue.

A structured match with no usable static HTML identity plus price/specification holds with `structured_only_evidence` ("structured-only evidence"). JSON prices/specs cannot fill missing HTML evidence. Identity and supporting quotes must still come from the same canonical fetched HTML page. A static specification can satisfy support even without a price; no inference is made from JavaScript or JSON. Public Store API and Ajax product responses are location hints only; no account, checkout, admin or authenticated API is used.

The reader still requests `Accept-Encoding: identity`, but decodes bounded gzip/br responses if returned. Content-Type charset accepts UTF-8, latin1 and ISO-8859-1; unsupported encodings fail closed. HTML extraction decodes HTML 4 named references (including currency, punctuation and Latin-1 characters) and decimal/hex numeric references exactly once, removes noncontent elements and collapses whitespace.

Identity matching uses deterministic NFKC/lowercase alphanumeric tokens, common separators and a length-one token filter. Numeric TH, TH/s and T suffixes canonicalize to TH; GH and MH rates retain their units. Optional owner metadata `aliases` (up to 16), `sku` and `modelNumber` provide alternate complete identities. No model-created aliases or fuzzy quote comparison are accepted. Compact model identifiers such as M60S stay intact; unsupported spelling variants need a reviewed alias.

Model context sends product candidates first, ranking pages with matching identity text ahead of path-only candidates. Product prefixes receive 80% of the bounded text budget when requested policy evidence exists, otherwise the whole budget. Optional policy pages are discovered and included only for fields named by `unresolved`/`acceptance` (contact/dealer eligibility, destination shipping, tax and warranty). Missing or out-of-prefix evidence can still hold; the pinned local Ollama profile and ordinary context/output/model admission remain unchanged. No hosted model or fallback is added.

Model output contains only field/sourceId/quote entries. Quotes are at most 300 characters and must match contiguous fetched HTML page text after the same deterministic curly single/double quote and dash normalization on both strings, with one entry per field. Case, spaces, wording and order remain exact; no fuzzy matching is used. Notes retain the original page punctuation. Numbered sources carry their exact `id`; the model must return that value as `sourceId`. An unknown ID or text found only in another source produces a distinct `quote/source mismatch` issue. Shared public-page extraction decodes HTML and collapses whitespace before this comparison. The note records the resulting exact text, URL and retrieval timestamp. Price/specification evidence must share the product identity's page. Destination shipping quotes must explicitly name Nevada/NV or Portugal. Generic international shipping supplies neither destination. Field keyword checks are conservative and do not establish applicability, stock, tax treatment or vendor confirmation.

Every note starts with `AI draft; no vendor contact; stock/dealer/tax/warranty terms unconfirmed.` Missing fields and the original unresolved items remain visible. Missing product, missing price/specification, fabricated quote or oversized note produces no result and a durable held issue. Original claim identity is retained. Expired claims require review instead of receiving a replacement ID. Successfully handled task/version pairs are retained within a bounded history to avoid duplicate inventory delivery. When that history is full, new work holds instead of discarding deduplication evidence.

A lost finish reply preserves the exact pending result/run ID across restart. Automatic vendor runs hold for review on source failure, including unavailable or rate-limited replies. Explicit reconciliation uses the original ID and relies on source idempotency. It does not regenerate the model result. This local result submission is not an independent Workflows completion or accepted work-item validation.

## Reviewed hold release (Phase 1.13)

Vendor research remains default-off. A failed evidence or CAPACITY check retains the original claim and issue; it does not automatically retry the held task.

1. Let active project work stop (or pause it). Read authenticated `GET /v1/crm-projects/status` and review the job's `vendorIssues`, original `claim`, receipts and pending saves. A lost finish reply must be reconciled using its original operation, not released through this endpoint.
2. Submit authenticated `POST /v1/crm-projects/vendor/release` with this strict JSON body. `id` is the local job ID; the other identifiers and version come from its original claim.

```json
{
  "id": "job-uuid",
  "confirm": true,
  "runId": "original-claim-run-uuid",
  "taskId": "held-task-uuid",
  "version": 1,
  "resume": false
}
```

3. The worker requires an exact matching vendor claim and issue, with no pending result save. It rereads the task through read-only `tasks.vendor`, including pagination. The task must remain Open at the same version, category, organization and vendor metadata digest. A missing/moved task or mismatched hold returns HTTP 409 and retains the claim. Malformed input returns 400. Concurrent project work or release review is refused.
4. A successful response is `{ "id": "job-uuid", "released": true, "resumed": false }`. Only the local claim is removed (and the local save timestamp refreshed). The issue, receipts, pending data and Open CRM task/version remain unchanged. No note, result, CRM mutation or source lease release is written.
5. Resume later through `POST /v1/crm-projects/resume` with `{ "id": "job-uuid" }`, or explicitly pass `resume: true` in the release request. Omitted `resume` defaults to false. On resume, selection skips the held task/version because its issue remains, and can continue to the next eligible task. This never retries the held version. Normal work on other tasks still uses the existing claim/finish path. Release is saved before optional resume; if local admission prevents resume, inspect status and resume separately without repeating release.

The reread is a current source observation, not a CRM transaction: a later external task change can occur after it. Release grants no task, project or transaction authority and does not activate a schedule.

## Validation

`tests/vendor-review.test.ts` uses synthetic pages for the eight vendor families in the private inventory. It covers exact and invented quotes, missing product/price, specifications without a price, no shipping page, host/redirect/public-DNS denial, twelve-attempt/byte/deadline limits and cancellation. `tests/vendor-project-work.test.ts` exercises the normal ProjectWork entry with synthetic CRM/model adapters, eligibility, default-off denial, substituted claims, held issues, duplicate tasks and lost-reply restart. Existing supplier and ordinary project work tests remain in the focused gate. Tests perform no production source requests or paid inference.

## Synthetic Phase 2.1 regression fixtures

These before reasons describe the pre-change implementation at `a10f63f`; after behavior is asserted by synthetic HTTP/DNS fixtures, never live vendors. A successful fixture produces an AI draft only when exact identity plus price/spec quotes pass.

| Fixture                                               | Before hold reason                                    | After                                                          |
| ----------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------- |
| Explicit second/eighth approved host                  | Homepage-only host rejected                           | All eight entries usable; unlisted hosts still blocked         |
| Apex → www/locale/trailing slash                      | Every redirect refused; product not found             | Up to two approved redirects; canonical evidence URL           |
| Collection/category → product                         | No recursive discovery                                | Depth-2 discovery, at most two collection pages                |
| Product behind shop/store/p/miners/gpu/server/kit     | Narrow path filter                                    | Candidate fetched within shared budget                         |
| Homepage is the product                               | Homepage excluded from identity                       | Homepage eligible with matching text and same-page support     |
| `200TH` vs `200 TH/s` / reviewed alias/SKU/model      | Exact raw tokens or strict metadata rejected          | Normalized complete identity accepted; quote text still exact  |
| Currency entities / latin1 / gzip / br                | Missing currency or damaged text; price/identity hold | Correct decoded contiguous text available                      |
| 429/503 followed by success with bounded Retry-After  | Generic product not found                             | One paced retry; evidence draft can pass                       |
| Persistent 429/503 or invalid/long Retry-After        | Generic product not found                             | Distinct `rate_limited` hold with status; no generation/finish |
| Other 5xx                                             | Generic product not found                             | Distinct `server_error` hold with status                       |
| Product prefix crowded by unrelated/policy pages      | Equal-share prefix could omit evidence                | Product first, 80% share; unrequested policies omitted         |
| Off-list/private/auth redirect, loop/third redirect   | Refused                                               | Still held before forbidden request                            |
| Invented quote, wrong identity, split-page price/spec | Held                                                  | Still held; exact contiguous and same-page gates               |
| Byte, deadline, cancellation and attempt exhaustion   | Bounded hold                                          | Still bounded; redirects/retries now consume attempts          |

Remaining limits: static public HTML only, at most 100 extracted links per fetched page, twelve attempts by default and hard ceiling twelve, two collection expansions, supported charsets only, and bounded context prefixes. JavaScript-only catalogs, complex localization, uncommon model spellings and evidence beyond those prefixes may still require owner review. No installation, runtime activation, schedule or CRM changes are part of this phase; vendor research stays default-off.

## Phase 2.4 acceptance and expected effects

Synthetic transport regressions cover sitemap hints/index/fallback and the 500-entry ceiling, Shopify list pagination/canonical mapping/suggest/product.js, Woo store mapping, exact 3 MB boundary and decompressed oversize, wrong-source attribution, curly punctuation, 300-character quotes, structured-only holds, off-host/blocked results, redirect refusal and no external search. No live vendor batch is run by these tests.

The supplied fetch-v2 live summary contains 15 size holds, 18 quotation mismatches, 11 product-not-found holds, 9 identity/price holds and 1 oversized quote. The larger reader cap targets pages between 1 MB and 3 MB; structured routes target products absent from homepage/collection links, particularly Shopify catalogs. Punctuation normalization and explicit source IDs target only the corresponding quote failures; the 300-character schema removes the former 180-character ceiling. Invented, reordered, wrong-page or absent static evidence stays held. Recovery counts require a separately authorized live run. Large catalogs, the shared twelve-attempt limit, platform detection, localization, unsupported charsets and bounded model prefixes can still leave holds. Vendor remains default-off; no CRM, live job, schedule, installation or activation change is included.
