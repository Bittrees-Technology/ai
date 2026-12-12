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

Transport prepared, not activated. No key reads, provider calls, automatic model fallback or network policy changes. Current prepared adapter accepts only explicitly selected `:free` model IDs with zero prompt/completion/request price ceilings, no provider fallbacks, required parameters and zero-data-retention routing. These filters are not evidence of the user's account billing controls; verify account allowance and hard-stop controls before any activation. Paid models require a separately approved maximum amount and duration.

Source workflows cannot export their content to OpenRouter. A future explicit cloud draft approval must identify the selected model and exact task content; stored knowledge is not globally exportable. See the local cloud approval proposal for the pending boundary. Mock transport tests are not live cloud or remote-agent verification.

### Free-only OpenRouter connection

A dedicated cloud key is saved through the paired workspace password field into the existing encrypted local vault; no status endpoint returns it. The app checks the key's zero-dollar lifetime cap, account balance, free allowance and the pinned Phala zero-retention endpoint before enabling and again before every inference. Negative balance, missing eligibility or provider failure holds the task without paid fallback or automatic replay.

Only specialist drafts may use `xingchen-agi/xing4.0-29b-a4b:free` through Phala. Every cloud draft requires explicit approval of its task and selected profile context. Existing source-changing workflows remain local. The native cloud broker accepts only authenticated, bounded loopback requests for account checks and that fixed inference endpoint; it provides no general proxy, browser or command capability. The model/engine sandbox remains loopback-only. An owner may disable cloud execution at any time; this aborts active cloud requests and prevents further dispatch. Remote provider side effects already underway may still complete; such uncertain results are not retried automatically.

The broker key is ephemeral per native launch and distinct from workspace pairing. The broker exits with the native app. API credentials remain in the encrypted app vault, transit only over authenticated loopback and TLS to OpenRouter, and are never inherited as environment variables. A revoked or replaced configuration fences the returned result. Durable draft operation IDs prevent restart replay; interrupted operations remain held for review.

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
