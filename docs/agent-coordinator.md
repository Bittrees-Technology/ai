# Task coordinator and agent profiles

The Mac task coordinator serializes whole execution bodies, not just model calls: local inbox tasks, investor research, qualification, CRM project work, directory checks, central workflow work, CRM task sync, recurring runs/verification and saved investor reviews. Source discovery/status synchronization and user edits can continue; they do not execute a second model task. Model downloads and explicit model diagnostics are not task execution.

Workflows → Task queue & agents shows the active task, waiting tasks, recent returns/holds, agent profiles and draft results. Queue pause prevents new execution; cancel signals the active worker and retains the slot until it actually returns. Source-specific adapters retain authority, cancellation and evidence rules. A worker return is not proof of external task completion.

Queue metadata and profiles use the existing encrypted local vault. Queue pause persists. After restart, interrupted queue records are held for source reconciliation, never blindly replayed. Original source schedulers remain responsible for durable retries and current authorization. No original schedule is activated or paused by this feature.

Profiles specify role, methodology, bounded reference knowledge, and local model profile. Assignments select the model at the next pin and append supporting context without replacing fixed workflow validation. Source workflow IDs are `local-tasks`, `investor-research`, `crm-project-work`, `qualification-research`, `directory-evidence`, `central-workflows`, `saved-investor-evidence`, and `recurring-work`. Changed assignments/profiles invalidate active reasoning. Existing workflows without assignments retain their current model and prompt. Profiles confer no source or tool authority.

Draft tasks have caller-generated immutable operation IDs, pinned profile revisions, local model digest and output receipts. Resubmission is idempotent; a conflicting input is denied. Drafts cannot write sources or mark CRM tasks complete. All active specialists share the same single task slot under the deterministic coordinator; no separate always-running coordinator model is required.

## REST transport

Existing authenticated local workspace endpoints: GET `/v1/agents`; POST `/v1/agents/profiles`, `/bindings`, `/tasks`, `/queue`. They inherit pairing authentication and origin checks; they are not publicly exposed.

Remote inter-agent transport is prepared in `modules/agents/rest.ts` and `rest-server.ts`: real HTTPS only, exact operator-pinned origin, scoped bearer/current authority, immutable operation/idempotency ID, bounded JSON and timeout, redirects denied, source receipt required for completion. The server does not trust forwarded headers as TLS. No remote listener or peer is enrolled. Deployment must bind existing Roles delegation to `authorize`, persist idempotency in `submit`, and recheck source authorization when executing. Do not expose the local pairing API remotely or infer remote authority from a profile.

## OpenRouter

Prepared transport and configuration; no connection is activated by this feature.
The launch-owned helper has fixed OpenRouter HTTPS egress. Its ephemeral token is
separate from pairing and is passed only over the existing authenticated loopback
boundary. It exits with the native app. The standalone launcher and offline
sandbox are unchanged; installation and native startup verification remain
separate from source/build validation.

### Per-profile connections (Phase 2.2)

Connections are separate from agent and local model profiles. `AgentProfile.provider`
continues to select local or OpenRouter execution. For OpenRouter drafts, the
profile's own enabled connection selects the actual model; `modelProfileId` is
not a cloud credential or dispatch authority. Missing or disabled connections hold
closed. Role seeding and local model defaults are unchanged.

Each connection has an immutable UUID and profile UUID, provider `openrouter`,
explicit model, `maxPricePerMillionUSD` (default zero), `consent:true`, enabled
state (initially false), opaque UUID revision and last eligibility check. One
connection is allowed per profile. Keys must match `sk-or-v1-` followed by 32–128
alphanumeric characters. The complete private row is sealed in the local vault
with purpose `model-connection:<id>`; keys never enter profile records, status,
model receipts, history or error messages. Provider responses are projected to
bounded receipt fields and rejected if they reflect a credential. The old global
connection row is preserved for recovery but is never inherited or activated;
old `/v1/agents/cloud/*` mutations are removed.

Lifecycle in Workflows → Task queue & agents → Agent profiles: save an OpenRouter
profile, enter its connection model, ceiling and explicit connection consent,
then save its key securely. Check access, inspect readiness and explicitly enable
within five minutes. Check, configure, rotate, disable and delete abort that
connection's active requests; late replies and queued tasks are fenced by its
revision. Checking starts with the connection disabled. Model/ceiling edits and
rotation clear readiness and require a fresh check and explicit enablement.
Updates carry the current revision so stale UI actions cannot replace new keys.
Changes to one connection do not revoke another profile's connection.

Every cloud draft separately requires `cloudConsent:true` and `cloudContextHash`,
the SHA-256 of the exact `cloudExportText(profile, instruction, connection)` UTF-8
text shown in the disclosure. This binds the task, role, methodology, knowledge,
connection ID/revision, provider, actual model and price ceiling. Changing any of
these requires renewed task consent. The fixed specialist instruction wrapper is
unchanged. Receipts contain a SHA-256 digest of the provider receipt, actual model
and connection revision. Remote failure, mismatched model/provider, cancellation,
authority change or uncertain completion holds without a retry, local fallback,
another model or another connection.

The standalone Mac launcher must use `cloud-launch.js` outside the model sandbox and forward only its validated loopback URL/token through the native host. Compile the unchanged sandbox and verify native startup before installation. No source grant, public listener, original recurring schedule change, or Acer change is part of this connector.

## In-engine roles and CRM task-kind routing (default off)

The sealed `roles` table lives in the agent-profiles database. A role is strictly
`{slug, name, provider, modelProfileId, taskKinds, workflow, projectId?, enabled, revision}`.
Slugs match `^[a-z0-9-]{2,32}$`; at most 32 roles are stored. `provider` is `local`
or `openrouter`; `taskKinds` is a unique subset of `vendor`, `supplier`, `draft`,
`review` (an empty subset grants no task scope). Revisions are positive integers:
create at 1, update with exactly the next revision. Enable/disable increments the
revision. No roles are seeded or enabled by a release. Roles select models and
scope eligibility; they grant no source access or transaction authority.

Authenticated, origin-protected local routes:

- GET `/v1/agents/roles` → `{items: Role[]}`; GET `/v1/agents` also includes `roles`.
- POST `/v1/agents/roles` accepts the complete strict role object and returns it.
- DELETE `/v1/agents/roles/:slug` accepts an empty body/object and returns 204.
- POST `/v1/agents/roles/:slug/enable` or `/disable` accepts an empty body/object
  and returns the role with its incremented revision.
- POST `/v1/agents/bindings` accepts `{workflow, profile, taskKind?}`. `profile`
  remains an existing agent-profile UUID. The separate `task_bindings` table
  preserves the legacy workflow table and its response rows unchanged.

Profile resolution precedence is explicit profile ID, then `(workflow, taskKind)`
binding, then legacy workflow binding. `resolve(workflow, id?, taskKind?)` keeps
its old two-argument behavior. Specialist draft requests can include `taskKind`.
These profile bindings are independent of CRM's opt-in role registry; they never
substitute for a missing scoped role.

Project work requests may explicitly set `roleRouting: true` in `mode: "work"`.
Omission or false preserves the existing pin, prompt, source-call and job behavior.
Automatic configuration and the dashboard do not enable routing in this release.
The existing `profileId` remains required for request compatibility, but a routed
job uses each selected role's `modelProfileId` instead. Routed planning is rejected.

For routed work, the actual role and model are selected **after the source claim**:
`vendorResearch` metadata → `vendor`; otherwise `supplierResearch` metadata →
`supplier`; otherwise category `AI review` → `review`; `AI draft` → `draft`.
The existing explicit `vendorResearch: true` job flag and exact vendor-task/version
claim remain required for vendor work. Supplier/vendor evidence validators and all
source authority checks remain in force.

Role precedence is a matching project-specific role, then a workflow-wide role
with `workflow: "crm-project-work"`. A project-specific role applies only to its
`projectId`, even if it names this workflow. Candidates must include the actual
task kind. A disabled project-specific assignment holds rather than falling back;
multiple candidates at the selected level hold as ambiguous. Source workflows
remain local-only: OpenRouter roles hold without exporting or invoking cloud.
Example role assignments are `vendor-verifier` for vendor, `evidence-reviewer` for
supplier, `research-analyst` for draft, and `reviewer` for review. These names are
operator configuration, not built-in authority or mandatory slugs.

CRM's generic claim endpoint cannot filter or fully disclose task kind before
claim. Therefore a routed generic job requires unambiguous enabled local coverage
for **all three** draft, review and supplier kinds before every claim. Vendor-only
jobs require vendor coverage. Missing, disabled or out-of-scope coverage records a
clear `roleIssue` with `state: "held"` and makes no claim. The actual claimed task
is checked again before model pin/evidence access. Unexpected vendor claims still
hold under the vendor opt-in gate. Supporting partial generic coverage would
require a reviewed source-side claim filter; this release does not add one.

A per-job Map retains distinct role/model-digest pins. Durable sealed job pins
preserve role configuration, model profile and digest across resume/restart.
Role scope/revision, model configuration and digest are rechecked before and after
generation and before a pending source save. Changing or removing a role, disabling
it, changing its model profile or changing an already pinned model digest holds
without source completion or fallback. Pending results and original claim IDs are
retained for reconciliation; a changed pin requires a new reviewed job. A source
write already underway cannot be undone by disabling a role.

One engine remains serial under the existing whole-task coordinator. The registry
does not create daemons or concurrency. Concurrency comes from separate role
daemons, whose lifecycle and source scoping are outside this change. This release
adds no dashboard UI, native installation, role activation or routing-default change.

## Per-profile inference connections

The companion remains offline. It sends bounded authenticated loopback requests
to the existing launch-owned helper; only that helper can contact the fixed
OpenRouter account/catalog and inference HTTPS endpoints. There are no generic
base URLs, new fetch paths in the companion or model runtimes, sandbox changes,
new listeners, installation steps or live activation in this phase. Source
workflows, mail drafts and the independent evidence reviewer remain local-only.

#### Spend policy

Zero requires an explicit `:free` model **before any request**, a zero-dollar
lifetime key cap, nonnegative account balance, available free allowance and a
healthy zero-price ZDR endpoint. The original Xing model remains pinned to Phala.
Other explicitly selected models use one eligible endpoint selected from the ZDR
catalog, with only that provider allowed on the inference request. No endpoint
retry occurs after failure.

A positive ceiling (finite, at most USD 1000 per million tokens) permits a paid
model after explicit connection consent, a positive account balance, current
eligibility and separate task export approval. It does not change account billing
settings or add credits. The helper rechecks eligibility before every inference.
Catalog prompt/completion prices, expressed per token, must be at or below the
configured ceiling divided by one million. Other nonzero or unknown charge
categories hold closed. Every inference passes `provider.max_price.prompt` and
`completion` in USD per million tokens, with request/image fees capped at zero,
`data_collection:"deny"`, `zdr:true`, `allow_fallbacks:false`, one provider and
`require_parameters:true`. Only bounded text input and up to 1500 output tokens
are sent; there are no tools, plugins, search or automatic model routing.

This is a **per-request token-rate ceiling**, not a dollar cap for the entire
request and not a cumulative monthly budget. Cumulative monthly budgeting is not
implemented. Repeated approved requests may accumulate charges. Provider pricing
and ZDR enforcement still depend on OpenRouter honoring its routing contract;
mock tests do not establish live billing/privacy acceptance. ZDR registry and
account-level privacy settings must be verified before an owner activates a key.
See [OpenRouter provider routing](https://openrouter.ai/docs/guides/routing/provider-selection)
for price units and ZDR/account-setting semantics. The default remains disabled
and zero-spend; no real connection was activated by this change.

#### Local API shapes

All routes retain existing pairing bearer authentication, exact loopback Host and
Origin protection and no-store responses. Bodies are strict; no arbitrary URLs,
headers, credential reads or commands are accepted. Generated schemas are in
`contracts/model-connections-v1.json`.

- `GET /v1/agents/connections` → `{items:[{id,profileId,status}]}`.
- `POST /v1/agents/connections` → 201 `{id,profileId,status}`; body
  `{id,profileId,provider:"openrouter",model,maxPricePerMillionUSD:0,consent:true,apiKey,enabled:false}`.
  Ceiling and `enabled:false` may be omitted. The profile must already exist and
  select OpenRouter.
- `PUT /v1/agents/connections` → `{id,profileId,status}`; body
  `{id,revision,action:"check"|"disable"}`, or `action:"enable",confirmed:true`,
  or `action:"rotate",apiKey`, or
  `action:"configure",model,maxPricePerMillionUSD,consent:true`.
- `DELETE /v1/agents/connections` with `{id,revision}` → `{id,deleted:true}`.

`status` contains only `hasKey`, `provider`, `model`, `maxPricePerMillionUSD`,
`enabled`, `revision`, and `lastCheck` (`null` or `{ready,checkedAt}`). IDs are in
the envelope for profile association; no saved key or provider-supplied error is
returned. `/v1/agents` includes the same connection envelopes alongside profiles
and draft receipts. Readiness is an observation, never activation or spending
authority by itself.
