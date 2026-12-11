# Independent evidence reviewer fixture

`modules/agents/evidence-reviewer.ts` supplies an internal, default-off role-harness
review operation. There is no HTTP route, listener, daemon startup or production
registration. Importing the module starts nothing. A caller must explicitly set
`enabled: true`, supply a separate encrypted `EvidenceReviewJournal`, and inject
an allowed local runtime, trusted current authority, Workflow verification keys
and a disposable signer labelled `fixture-only`. There is no environment,
Keychain, paid-provider or source-client lookup.

The contract is the Phase 3.1 work-item v1 protocol. Wire payloads use its exact
`criteriaResults` spelling. The validation envelope has `event`, `signature` and
`keyId`. Ed25519 key IDs hash DER SPKI public bytes. Signed messages use the shared
canonical JSON helper and `Bittrees Work Completion v1\n` or
`Bittrees Work Validation v1\n`. Both payload and envelope key IDs must agree.
Workflow's original audience remains `https://crm.bittrees.org`. This fixture
checks a copy of that completion for the same work/revision, workflow/revision,
run and result/evidence digests. It does not reinterpret the envelope as a grant
to AI. Unknown keys, fields, substituted origins/audiences and stale signatures
deny before inference.

The protected owner fixture supplies the generator principal and pinned model,
the reviewer selection and exact criteria. Its `authority` callback returns the
canonical input and selection digests and a deadline only while that exact
scope remains current. Production integration would need to obtain these facts
from an independently verified generation receipt, source-owned criteria and
current Roles/Workflow `workflow:validate` authority. A request or model output
cannot supply that authority. Generator and reviewer principals, profile IDs,
model names and model digests must differ. Alias names sharing a digest are
denied. The runtime pin must match the independently selected review profile
and digest. There is one attempt, a maximum 30-second execution window, a bounded
prompt/output and no tools. The existing Ollama interface is reused with
structured output and abort signals. It is an injected trusted dependency, not
an OS process sandbox.

Review receives only immutable metadata and source-supplied criteria. Digests
identify results but cannot establish their semantic correctness or source
truth. The deterministic test reviewer recognizes a preselected synthetic exact
digest, accepts the known good case and rejects the known bad case. This is
protocol/oracle coverage. A real semantic reviewer would require separately
reviewed evidence disclosure and independent quality evaluation before any
activation. No actual model call is made by these tests.

The model returns one bounded `{criterionId, met, evidenceDigest}` for every
declared criterion. Unknown, missing, duplicate and mismatched entries deny.
The host derives accepted/rejected from required criteria, rather than accepting
a model's decision or signature fields. `human-decision` cannot be marked met by
an agent. `approvalRef` is always null. External-write, financial and governance
work still require independent human approval at the authoritative source.

The host rechecks completion, input/selection identity, current authority,
signing key and time after each await and before journaling the decision.
Validation lifetime is at most five minutes and cannot outlive completion or
authority. A replay returns the exact original signed envelope while still
fresh. It never renews its time. A changed input under the same work/run/reviewer
revision conflicts. A new review needs the source's explicitly reviewed new
revision.

The separate SQLite journal commits an encrypted reservation before pinning or
generation. Concurrent and restarted reserved/held entries cannot call the model
again. Timeout, interruption, invalid output and uncertainty remain held. A late
noncooperative dependency cannot sign or start subsequent inference. The journal
has a 1,000-entry cap and never automatically deletes receipts. Restored or
rolled-back journals are not evidence of unused authority and must remain held
until independently reconciled by an owner.

`EvidenceReviewJournal.receive` is the fixture validation receiver. It verifies
the trusted exact scope and validator signature before persisting a decision.
Identical delivery is idempotent across reopen. A changed signed decision under
the same review revision conflicts. Its key lookup must reflect current fixture
revocation. The receiver has no CRM or Workflow write path.

The focused suite is `tests/evidence-reviewer.test.ts`. It uses generated
Ed25519 keys, synthetic principals, an encrypted disposable SQLite journal and a
deterministic local reviewer. No production key, enrollment, grant, source
activation, network write or paid model is configured. This module is ready for
contract review by Workflow/CRM owners. It does not register their validate
action or key registry.
