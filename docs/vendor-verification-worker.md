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
    "unresolved": ["Stock and dealer eligibility"],
    "acceptance": ["Exact product identity and public price or specification evidence"]
  }
}
```

`unresolved` and `acceptance` are bounded arrays of strings. Acceptance is source/owner metadata. The model cannot change it or establish independent validation. The fixed result gate requires a product-identity quote containing all product-name tokens and a price/specification quote from the same fetched product page. Missing fields are listed as unresolved in the draft.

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

The reader uses the existing public HTTPS/DNS-pinned transport without cookies, authorization headers or browser state. It fetches the homepage and at most seven approved same-host product/contact/shipping/warranty/tax-policy links from that homepage. It does not recursively crawl policy pages. Product-name tokens prioritize links within the page budget. Product identity must appear on a fetched linked page. Every redirect is refused, including same-host redirects. Queries, fragments, authentication/search paths, IP hosts and nonpublic DNS answers are refused.

Limits are eight attempted pages, one million response bytes per page, 15 seconds per page and ten minutes for the claimed vendor research/model turn. Cancellation also interrupts waiting on an unresponsive reader. Model input contains bounded page prefixes. Evidence outside those prefixes can cause a hold rather than an invented result. The configured pinned local Ollama profile remains subject to ordinary context/output and model-change admission. No hosted model or fallback is added.

Model output contains only field/sourceId/quote entries. All quotes must match contiguous fetched page text byte-for-byte, with one entry per field. Shared public-page extraction decodes HTML and collapses whitespace before this comparison. The note records the resulting exact text, URL and retrieval timestamp. Price/specification evidence must share the product identity's page. Destination shipping quotes must explicitly name Nevada/NV or Portugal. Generic international shipping supplies neither destination. Field keyword checks are conservative and do not establish applicability, stock, tax treatment or vendor confirmation.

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

`tests/vendor-review.test.ts` uses synthetic pages for the eight vendor families in the private inventory. It covers exact and invented quotes, missing product/price, specifications without a price, no shipping page, host/redirect/public-DNS denial, eight-page/byte/deadline limits and cancellation. `tests/vendor-project-work.test.ts` exercises the normal ProjectWork entry with synthetic CRM/model adapters, eligibility, default-off denial, substituted claims, held issues, duplicate tasks and lost-reply restart. Existing supplier and ordinary project work tests remain in the focused gate. Tests perform no production source requests or paid inference.
