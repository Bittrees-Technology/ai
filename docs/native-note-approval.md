# Native note-only admission

The optional `requireCommittedNoteApproval: true` field in the protected assignment configuration selects the one-task gate. The native launcher must receive a private provider bound to the reviewed gateway actor and original assignment. It accepts the offer, publish and inspect protocol from gateway commit `9eca580`. A missing provider holds the assignment. The launcher exposes neither a public approval endpoint nor the gateway ticket to the worker.

The native broker rechecks its pinned review after each asynchronous read. It requires the same assignment, epoch, validator and note-only review. After publication it asks the gateway to authenticate eligibility again. The worker checks the resulting deadline at the SQLite write lock and records the review digest and original attempt together. Expiration, uncertainty or a lost publication before reservation leaves zero attempts. A consumed handoff cannot be used again after restart. A pending assignment can become eligible within its original review window.

After reservation, existing Roles, CRM, validator, model and finite-budget checks still govern each effect. An interrupted intake holds. If a journaled CRM write or Workflows completion may already have committed, the worker can read the original receipt under current authorization without another model call or mutation. Recovering a CRM receipt alone holds the assignment for review.

Integration requires both native pinned review/evidence files and the existing per-action gateway allowlist. The gateway needs authenticated committed Workflows approval, current Roles and signed source consent, and durable one-use publication storage. The native reservation and runner journals must persist across restarts. A production transport supplying this private provider requires separate review. A gateway protocol revision with acknowledgments or different replay behavior needs its own compatibility test.

## Durable receipt for the private gateway

For the version at `11747ac`, explicitly initialize the original service SQLite journal with `initializeNoteAcceptance(db)` during preparation. It returns a randomly generated journal identity and rejects a second initialization. Pin that identity and the SHA-256 of the entire canonical, reviewed gateway pin as `nativeNoteAcceptance: {journalId,pinDigest}` in the protected launcher configuration, alongside `requireCommittedNoteApproval: true`. The launcher takes the principal and runtime lease from its verified activation. A changed actor, lease, operation, review epoch or deadline requires the existing authority review.

After authenticated offer, publication and inspection, the service persists the metadata, acceptance timestamp, receipt digest and original attempt in one immediate SQLite transaction. The digest covers the scoped journal identity, principal, runtime lease, full gateway pin digest, native review digest and receipt body under the domain `bittrees.native.note-acceptance.v1`. The receipt contains only version, handoffId, originalOperationId, nativeEpoch, pinDigest, validUntil, acceptedAt and receiptDigest. It contains no subject credential, task content or lease token.

Supply the native launcher's private `readNativeAcceptance(pin, metadata)` callback to the credential-owning gateway after gateway actor, Roles and source verification. The existing gateway controls offer, publication and acknowledgement. This reader is available only on the trusted launch handle for the opted-in mode. It is absent from the child environment and has no HTTP endpoint. Direct local composition can use `nativeAcceptanceReader(path,current,now)` with a current trusted native scope. Anyone bridging these processes must authenticate both sides before forwarding the callback.

An exact existing receipt returns `accepted`. Only an authoritative snapshot of the pinned journal with no attempt, reservation or receipt returns `absent`. Stale authority, mismatches, missing schema, a partial row or inaccessible storage returns `unknown`; the gateway must hold. An unconfirmed reply reconciles through the original handoff. No new reservation is needed to acknowledge acceptance. An acceptance receipt proves reservation only. CRM and Workflows outcome evidence is separate.

The journal identity detects an empty replacement. Restoring an older snapshot of the *same* journal can roll back its identity and rows together. Keep the receiver held whenever journal history is uncertain or restored; reconcile both systems independently before allowing positive absence. A digest provides stable binding and corruption detection; transport authentication, current source authority and custody of the journal remain required.

The worker now records a `reserved` intake boundary in the original reservation
transaction. Before calling the private native broker it checks the original
deadline and admission again and commits `may-have-forwarded`. The latter
state is deliberately conservative, even if a transport error occurred before
the actual send. Existing reservations without the marker are also uncertain.
Neither case retries or charges another attempt. The proven pre-send case also
holds today: the provider's general eligibility read cannot re-admit the
exact consumed handoff with the original deadline and current Roles/source
authority, and a restarted broker must not republish it. Missing runner state
or a 404 does not establish source-side absence. Previously journaled result
and completion reconciliation remain read-only by their original identifiers.

## Main-based native bootstrap boundary

The private provider is a host capability, not a configuration string or input
from the core worker. Ordinary companion startup does not supply one. If the
profile selects committed note approval but lacks an exact one-task, note-only
review, validator, original acceptance pin or complete private provider, the
launcher returns no assignment service before it reads evidence, unlocks the
vault, opens assignment storage, or creates the broker listener. Existing
non-note launch remains unchanged. A composed fixture supplies inert provider
ports to the real native launcher and checks the one original handoff through
the private loopback client without starting a worker. The in-process
acceptance reader is not in the worker environment and does not grant admission.

This slice excludes the separate AppKit inspection / installer release,
agent-directory, scoped-agent router and observer changes. Live note authority
remains blocked on the reviewed, exactly pinned provider host: an existing
enrolled MAC device/lease must produce a fresh device-signed and runtime-attested
Roles decision through MCP; separately authenticate current CRM/Workflow source
evidence and the private acceptance bridge. Do not use generic task claim to
obtain a proof and do not treat a persisted receipt as new authority. Do not
enable normal startup or publish this fixture as a service.

A generic assignment service creates exactly its original baseline SQLite
tables, even on first tick. The note reservation and intake marker tables
belong to explicitly prepared note journals. An old note reservation without
a marker remains uncertain (receipt-only when already eligible); it is never
silently migrated into a new admission. A prepared note journal with a missing
marker table holds before provider calls and must be reviewed by custody.

## Confined broker entry (no worker)

A trusted, separately reviewed native host can call
`launchConfinedNoteAssignments` without invoking the normal companion launcher.
Pass the independently reviewed SHA-256 of the exact protected assignment
configuration and the authenticated private provider described above. The
ordinary `launchAssignments` entry cannot select note-only admission. A missing
or replaced configuration, generic assignment profile, incomplete provider or
loss of exact one-task note-only review holds before reading evidence or
opening the vault, storage or listener. A matching hash is an integrity check,
not evidence of current Roles or source authority; the existing checks still
apply.

This entry owns only the native assignment broker. Its private handle exposes
the typed client, acceptance readback and close; it exports no loopback
credential material or environment variables. The entry does not construct an
assignment runner, register a CLI or start the dashboard, recovery, cloud
fallback, schedules, successor work or any worker. The authenticated MCP
provider, explicitly approved one-task runner and current protected scope
still have to be supplied and validated separately. Do not copy fixture
providers or use normal startup to fill a missing host.

## Passive readiness inspection

`readNativeNoteReadiness` in `apps/companion/native-note-readiness.ts` is a
private diagnostic for a **single preselected note-only assignment**. It has
no route, listener, worker, polling client or credential lookup. A trusted
native host can pass a previously reviewed target, independently pinned public
verification keys and a single promise for a redacted JSON snapshot already
being delivered. Leave the delivery absent when no passive source exists.
Never pass a request through a supervisor that can restart or reconnect on
failure. Do not call the approval provider to populate a status screen.

The target includes the exact assignment and revision, enrolled principal,
device, authority, source workspace, connection, credential digest, native
epoch, runtime lease, original operation and protected configuration hash.
Keep these private. Each observation signs `noteObservationMessage(body)`
with `targetDigest = digest(target)`. The host must authenticate each source
and pin the corresponding public key independently of the snapshot.

| Private observation | Required evidence |
| --- | --- |
| central | Existing device enrollment matching the selected agent |
| roles | Current runtime lease, its deadline and current permission |
| workflows | Exact reviewed assignment or authenticated absence |
| crm | Current note-only source consent for that task revision |

These are proposed diagnostic projections. No deployed producer or live
signing capability is assumed. The probe waits at most one second, checks
freshness again on delivery and rejects observations aged 30 seconds or
more. A missing row is unavailable. Only a verified Workflows observation
can report `no-assignment`. A stale observation cannot establish revocation.
The report contains status codes and `mayDispatch: false` even when every
observation is current. The review state describes only its local time window.

Live operation still requires the separate authenticated one-use approval
provider and confined runner above, fresh per-action checks and independent
receipt validation. Neither the supervisor's paired flag nor an old activation
receipt establishes current permission.
