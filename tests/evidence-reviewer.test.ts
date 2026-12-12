import test from "node:test";
import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Vault } from "../modules/storage/vault.js";
import { canonical } from "../modules/contracts/canonical-json.js";
import {
  IndependentEvidenceReviewer,
  EvidenceReviewJournal,
  type EvidenceReviewInput,
  type ReviewerSelection,
  type EvidenceReviewerOptions,
} from "../modules/agents/evidence-reviewer.js";
import {
  completionDomain,
  validationDomain,
  workDigest,
  workKeyId,
  verifyWorkValidation,
  signFixtureWork,
  type FixtureWorkSigner,
  type WorkValidation,
} from "../modules/agents/work-validation.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ai-reviewer-test-"));
  const vault = new Vault(randomBytes(32));
  const workflow = generateKeyPairSync("ed25519");
  const validator = generateKeyPairSync("ed25519");
  let time = 1_800_000_000_000,
    allowed = true,
    signing = true,
    workflowKnown = true;
  const input: EvidenceReviewInput = {
    workId: randomUUID(),
    workRevision: 3,
    workflowId: "fixture-note",
    workflowRevision: 1,
    runId: randomUUID(),
    resultDigest: workDigest("fixture-good-result"),
    evidenceDigest: workDigest("independently-reviewed-fixture-evidence"),
    acceptanceCriteria: [
      {
        id: "exact",
        statement: "Match the preselected synthetic result digest.",
        evidenceType: "exact-outcome",
        required: true,
      },
    ],
    generatorPrincipal: "agent:" + randomUUID(),
    generatorPin: {
      profileId: "generator-profile",
      model: "fixture-generator",
      digest: "a".repeat(64),
    },
    workflowCompletion: { event: null, keyId: "", signature: "" },
  };
  const selection: ReviewerSelection = {
    validatorId: "fixture-evidence-reviewer",
    validatorRevision: 1,
    validatorPrincipal: "agent:" + randomUUID(),
    profile: {
      id: "reviewer-profile",
      runtime: "ollama",
      model: "fixture-reviewer",
      contextTokens: 8192,
      maxOutputTokens: 1024,
      temperature: 0,
    },
    modelDigest: "b".repeat(64),
  };
  function complete(patch: Record<string, unknown> = {}) {
    const {
      workId,
      workRevision,
      workflowId,
      workflowRevision,
      runId,
      resultDigest,
      evidenceDigest,
    } = input;
    input.workflowCompletion = signFixtureWork(
      {
        version: 1,
        kind: "work-completion",
        issuer: "https://workflow.bittrees.org",
        audience: "https://crm.bittrees.org",
        workId,
        workRevision,
        workflowId,
        workflowRevision,
        runId,
        resultDigest,
        evidenceDigest,
        completedAt: new Date(time).toISOString(),
        issuedAt: time,
        expiresAt: time + 300_000,
        keyId: workKeyId(workflow.publicKey),
        ...patch,
      },
      completionDomain,
      { purpose: "fixture-only", privateKey: workflow.privateKey },
    );
  }
  complete();
  let authorizedInput = workDigest(input),
    authorizedSelection = workDigest(selection);
  let pinCalls = 0,
    modelCalls = 0;
  let afterPin = async () => {},
    afterGenerate = async () => {};
  let output: string | undefined;
  const path = join(dir, "reviews.db"),
    received = join(dir, "received.db");
  let journal = new EvidenceReviewJournal(path, vault);
  let receiver = new EvidenceReviewJournal(received, vault);
  const options: EvidenceReviewerOptions = {
    enabled: true,
    selection,
    journal,
    workflowKeys: (id) =>
      workflowKnown && id === workKeyId(workflow.publicKey)
        ? workflow.publicKey
        : undefined,
    signer: () =>
      signing
        ? { purpose: "fixture-only", privateKey: validator.privateKey }
        : undefined,
    authority: (request, reviewer) =>
      allowed &&
      workDigest(request) === authorizedInput &&
      workDigest(reviewer) === authorizedSelection
        ? {
            inputDigest: authorizedInput,
            selectionDigest: authorizedSelection,
            expiresAt: 1_800_000_300_000,
          }
        : undefined,
    now: () => time,
    runtime: {
      async pin(profile) {
        pinCalls++;
        await afterPin();
        return { profile: selection.profile, digest: selection.modelDigest };
      },
      async generate(pin, prompt, signal, format) {
        modelCalls++;
        assert.deepEqual(pin.profile, selection.profile);
        assert.ok(signal);
        assert.ok(format && typeof format === "object");
        assert.ok(!("tools" in format));
        const payload = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
        assert.deepEqual(
          Object.keys(payload).sort(),
          [
            "acceptanceCriteria",
            "evidenceDigest",
            "resultDigest",
            "runId",
            "workId",
            "workRevision",
            "workflowId",
            "workflowRevision",
          ].sort(),
        );
        await afterGenerate();
        return (
          output ??
          JSON.stringify({
            criteriaResults: input.acceptanceCriteria.map((criterion) => ({
              criterionId: criterion.id,
              met: input.resultDigest === workDigest("fixture-good-result"),
              evidenceDigest: input.evidenceDigest,
            })),
          })
        );
      },
    },
  };
  const keys = (id: string) =>
    signing && id === workKeyId(validator.publicKey)
      ? validator.publicKey
      : undefined;
  const expected = () => ({ ...input, ...selection });
  return {
    input,
    selection,
    options,
    workflow,
    validator,
    complete,
    review: () => new IndependentEvidenceReviewer(options).review(input),
    verify: (envelope: Parameters<typeof verifyWorkValidation>[0]) =>
      verifyWorkValidation(envelope, expected(), keys, time),
    receive: (envelope: Parameters<EvidenceReviewJournal["receive"]>[0]) =>
      receiver.receive(envelope, expected(), keys, time),
    setTime: (value: number) => {
      time = value;
    },
    authorize: () => {
      authorizedInput = workDigest(input);
      authorizedSelection = workDigest(selection);
    },
    revoke: () => {
      allowed = false;
    },
    noKey: () => {
      signing = false;
    },
    unknownWorkflow: () => {
      workflowKnown = false;
    },
    output: (value: unknown) => {
      output = JSON.stringify(value);
    },
    afterPin: (fn: () => Promise<void>) => {
      afterPin = fn;
    },
    afterGenerate: (fn: () => Promise<void>) => {
      afterGenerate = fn;
    },
    calls: () => ({ pins: pinCalls, models: modelCalls }),
    bytes: () => readFileSync(path),
    reopen: () => {
      journal.close();
      receiver.close();
      journal = new EvidenceReviewJournal(path, vault);
      receiver = new EvidenceReviewJournal(received, vault);
      options.journal = journal;
    },
    close: () => {
      journal.close();
      receiver.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
test("independent fixture accepts an exact result, signs the contract and retains one decision across restart", async () => {
  const f = fixture();
  try {
    const envelope = await f.review(),
      event = f.verify(envelope);
    assert.equal(event.decision, "accepted");
    assert.equal(event.approvalRef, null);
    assert.equal(event.validatorKind, "agent-reviewer");
    assert.notEqual(event.validatorPrincipal, event.generatorPrincipal);
    assert.equal(event.resultDigest, f.input.resultDigest);
    assert.ok(event.expiresAt - event.issuedAt <= 300_000);
    f.receive(envelope);
    f.receive(envelope);
    f.reopen();
    assert.deepEqual(await f.review(), envelope);
    f.receive(envelope);
    assert.deepEqual(f.calls(), { pins: 1, models: 1 });
    assert.ok(!f.bytes().includes(Buffer.from("fixture-evidence-reviewer")));
  } finally {
    f.close();
  }
});
test("a deliberately bad result gets a signed rejected decision and never a human approval", async () => {
  const f = fixture();
  try {
    f.input.resultDigest = workDigest("fixture-bad-result");
    f.complete();
    f.authorize();
    const envelope = await f.review(),
      event = f.verify(envelope);
    assert.equal(event.decision, "rejected");
    assert.equal(event.criteriaResults[0]!.met, false);
    f.receive(envelope);
  } finally {
    f.close();
  }
});
test("reviewer defaults off before key, authority or runtime access", async () => {
  const f = fixture();
  try {
    delete f.options.enabled;
    f.options.signer = () => {
      throw Error("No key access allowed");
    };
    await assert.rejects(f.review(), /DISABLED/);
    assert.deepEqual(f.calls(), { pins: 0, models: 0 });
  } finally {
    f.close();
  }
});
for (const field of ["principal", "profile", "model", "digest"] as const) {
  test(`self-validation is denied for the same generator ${field}`, async () => {
    const f = fixture();
    try {
      if (field === "principal")
        f.selection.validatorPrincipal = f.input.generatorPrincipal;
      if (field === "profile")
        f.selection.profile.id = f.input.generatorPin.profileId;
      if (field === "model")
        f.selection.profile.model = f.input.generatorPin.model;
      if (field === "digest")
        f.selection.modelDigest = f.input.generatorPin.digest;
      f.authorize();
      await assert.rejects(f.review(), /NOT_INDEPENDENT/);
      assert.deepEqual(f.calls(), { pins: 0, models: 0 });
    } finally {
      f.close();
    }
  });
}
for (const field of [
  "resultDigest",
  "evidenceDigest",
  "workRevision",
  "workflowRevision",
  "runId",
] as const) {
  test(`mismatched completion ${field} is denied before inference`, async () => {
    const f = fixture();
    try {
      if (field === "workRevision" || field === "workflowRevision")
        f.input[field]++;
      else f.input[field] = field === "runId" ? randomUUID() : "c".repeat(64);
      f.authorize();
      await assert.rejects(f.review(), /MISMATCH/);
      assert.equal(f.calls().models, 0);
    } finally {
      f.close();
    }
  });
}
test("stale completion and an expired original decision cannot be renewed", async () => {
  const f = fixture();
  try {
    const envelope = await f.review();
    f.setTime(1_800_000_300_000);
    await assert.rejects(f.review(), /REVOKED|STALE/);
    assert.throws(() => f.verify(envelope), /STALE/);
    assert.equal(f.calls().models, 1);
  } finally {
    f.close();
  }
});
test("tampered signature, audience, issuer and unknown fields cannot enter the receiver", async () => {
  const f = fixture();
  try {
    const original = structuredClone(f.input.workflowCompletion);
    for (const patch of [
      { resultDigest: "c".repeat(64) },
      { audience: "https://ai.bittrees.org" },
      { issuer: "https://untrusted.invalid" },
      { approved: true },
    ]) {
      f.input.workflowCompletion = structuredClone(original);
      Object.assign(f.input.workflowCompletion.event as object, patch);
      f.authorize();
      await assert.rejects(f.review(), /INVALID_SIGNATURE/);
    }
    assert.equal(f.calls().models, 0);
  } finally {
    f.close();
  }
});
test("unknown, revoked or absent keys deny before model or signed receipt", async () => {
  for (const key of ["workflow", "validator"] as const) {
    const f = fixture();
    try {
      if (key === "workflow") f.unknownWorkflow();
      else f.noKey();
      await assert.rejects(f.review(), /UNKNOWN_KEY|NO_KEY/);
      assert.equal(f.calls().models, 0);
    } finally {
      f.close();
    }
  }
});
test("revoked scope, changed digest authority or absent criteria do not reserve inference", async () => {
  const f = fixture();
  try {
    f.revoke();
    await assert.rejects(f.review(), /REVOKED/);
    f.input.acceptanceCriteria = [];
    await assert.rejects(f.review());
    assert.equal(f.calls().models, 0);
  } finally {
    f.close();
  }
});
for (const invalid of [
  "missing",
  "extra",
  "duplicate",
  "wrong-evidence",
  "self-approval",
] as const) {
  test(`structured reviewer rejects ${invalid} criterion data and holds across restart`, async () => {
    const f = fixture();
    try {
      const row = {
        criterionId: "exact",
        met: true,
        evidenceDigest: f.input.evidenceDigest,
      };
      let results = [row];
      if (invalid === "missing") results = [];
      if (invalid === "extra")
        results.push({ ...row, criterionId: "unrequested" });
      if (invalid === "duplicate") results.push(row);
      if (invalid === "wrong-evidence") row.evidenceDigest = "c".repeat(64);
      if (invalid === "self-approval") {
        f.input.acceptanceCriteria[0]!.evidenceType = "human-decision";
        f.authorize();
      }
      f.output({ criteriaResults: results });
      await assert.rejects(f.review());
      f.reopen();
      await assert.rejects(f.review(), /HELD/);
      assert.equal(f.calls().models, 1);
    } finally {
      f.close();
    }
  });
}
test("changed signed decisions conflict under the same receiver identity", async () => {
  const f = fixture();
  try {
    const original = await f.review();
    f.receive(original);
    const changed = structuredClone(original.event) as WorkValidation;
    changed.criteriaResults[0]!.met = false;
    changed.decision = "rejected";
    const signer: FixtureWorkSigner = {
      purpose: "fixture-only",
      privateKey: f.validator.privateKey,
    };
    const different = signFixtureWork(changed, validationDomain, signer);
    f.reopen();
    assert.throws(() => f.receive(different), /REPLAY_CONFLICT/);
    f.receive(original);
    f.input.acceptanceCriteria[0]!.statement = "Changed review";
    f.authorize();
    await assert.rejects(f.review(), /REPLAY_CONFLICT/);
    assert.equal(f.calls().models, 1);
  } finally {
    f.close();
  }
});
test("scope or signer revoked during generation fences the decision and prevents rerun", async () => {
  for (const change of ["scope", "key"] as const) {
    const f = fixture();
    try {
      f.afterGenerate(async () => {
        if (change === "scope") f.revoke();
        else f.noKey();
      });
      await assert.rejects(f.review(), /REVOKED|NO_KEY/);
      f.reopen();
      await assert.rejects(f.review());
      assert.equal(f.calls().models, 1);
    } finally {
      f.close();
    }
  }
});
test("actual model pin mismatch denies generation without fallback", async () => {
  const f = fixture();
  try {
    f.options.runtime.pin = async () => ({
      profile: f.selection.profile,
      digest: "c".repeat(64),
    });
    await assert.rejects(f.review(), /MODEL_CHANGED/);
    assert.equal(f.calls().models, 0);
    f.reopen();
    await assert.rejects(f.review(), /HELD/);
  } finally {
    f.close();
  }
});
test("timeout stops a noncooperative pin and never starts late inference", async () => {
  const f = fixture();
  let release!: () => void;
  try {
    f.options.timeoutMs = 10;
    f.afterPin(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await assert.rejects(f.review(), /TIMEOUT/);
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    f.reopen();
    await assert.rejects(f.review(), /HELD/);
    assert.equal(f.calls().models, 0);
  } finally {
    f.close();
  }
});
test("unknown validation key, non-null approval and self principal are rejected independently", async () => {
  const f = fixture();
  try {
    const original = await f.review();
    const unknown = generateKeyPairSync("ed25519");
    const event = structuredClone(original.event) as WorkValidation;
    event.keyId = workKeyId(unknown.publicKey);
    const forged = signFixtureWork(event, validationDomain, {
      purpose: "fixture-only",
      privateKey: unknown.privateKey,
    });
    assert.throws(() => f.receive(forged), /UNKNOWN_KEY/);
    assert.throws(() =>
      signFixtureWork(
        { ...event, approvalRef: "model-approval" },
        validationDomain,
        { purpose: "fixture-only", privateKey: unknown.privateKey },
      ),
    );
    event.keyId = workKeyId(createPublicKey(f.validator.privateKey));
    event.validatorPrincipal = f.input.generatorPrincipal;
    const self = signFixtureWork(event, validationDomain, {
      purpose: "fixture-only",
      privateKey: f.validator.privateKey,
    });
    assert.throws(() => f.receive(self), /MISMATCH/);
  } finally {
    f.close();
  }
});
test("even authentic Workflow signatures cannot widen audience, freshness or fields", async () => {
  const f = fixture();
  try {
    const original = structuredClone(f.input.workflowCompletion);
    for (const patch of [
      { audience: "https://ai.bittrees.org" },
      { issuer: "https://crm.bittrees.org" },
      { expiresAt: 1_800_000_300_001 },
      { issuedAt: 1_800_000_000_001 },
      { approvalRef: "not-allowed" },
    ]) {
      f.input.workflowCompletion = structuredClone(original);
      Object.assign(f.input.workflowCompletion.event as object, patch);
      f.input.workflowCompletion.signature = sign(
        null,
        Buffer.from(
          completionDomain + canonical(f.input.workflowCompletion.event),
        ),
        f.workflow.privateKey,
      ).toString("base64");
      f.authorize();
      await assert.rejects(f.review());
    }
    assert.equal(f.calls().models, 0);
  } finally {
    f.close();
  }
});
test("concurrent reviewers reserve one call and malformed output stays held", async () => {
  const f = fixture();
  let release!: () => void;
  try {
    f.afterGenerate(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const first = f.review();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(f.review(), /HELD/);
    release();
    await first;
    assert.equal(f.calls().models, 1);
  } finally {
    f.close();
  }
  const bad = fixture();
  try {
    bad.output({
      criteriaResults: [
        {
          criterionId: "exact",
          met: true,
          evidenceDigest: bad.input.evidenceDigest,
        },
      ],
      tool_calls: ["forbidden"],
    });
    await assert.rejects(bad.review());
    bad.reopen();
    await assert.rejects(bad.review(), /HELD/);
    assert.equal(bad.calls().models, 1);
  } finally {
    bad.close();
  }
});
test("lost model result remains held after restart and late inference cannot sign", async () => {
  const f = fixture();
  let release!: () => void;
  try {
    f.options.timeoutMs = 10;
    f.afterGenerate(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await assert.rejects(f.review(), /TIMEOUT/);
    f.reopen();
    await assert.rejects(f.review(), /HELD/);
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(f.review(), /HELD/);
    assert.deepEqual(f.calls(), { pins: 1, models: 1 });
  } finally {
    f.close();
  }
});
test("oversized structured output is held with no automatic retry", async () => {
  const f = fixture();
  try {
    f.output({ criteriaResults: [], padding: "x".repeat(16_384) });
    await assert.rejects(f.review(), /CAPACITY/);
    f.reopen();
    await assert.rejects(f.review(), /HELD/);
    assert.equal(f.calls().models, 1);
  } finally {
    f.close();
  }
});
test("malformed output and provider errors expose only a fixed review failure", async () => {
  for (const kind of ["malformed", "provider"] as const) {
    const f = fixture();
    try {
      f.options.runtime.generate = async () => {
        if (kind === "provider") throw Error("SYNTHETIC_PRIVATE_ERROR");
        return "SYNTHETIC_PRIVATE_OUTPUT";
      };
      await assert.rejects(f.review(), (error: Error) => {
        assert.equal(error.message, "INVALID_REVIEW");
        assert.ok(!String(error).includes("SYNTHETIC_PRIVATE"));
        return true;
      });
      f.reopen();
      await assert.rejects(f.review(), /HELD/);
    } finally {
      f.close();
    }
  }
});

test("independent reviewer rejects remote runtime and provider fields before inference", async () => {
  for (const patch of [{ runtime: "openrouter" }, { provider: "openrouter" }]) {
    const f = fixture();
    try {
      Object.assign(f.selection.profile, patch);
      f.authorize();
      await assert.rejects(f.review());
      assert.deepEqual(f.calls(), { pins: 0, models: 0 });
    } finally {
      f.close();
    }
  }
});
