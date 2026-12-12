import { cloudExportText } from "../../modules/agents/cloud-scope.js";
import React, { useEffect, useRef, useState } from "react";

const workflows = {
  "local-tasks": "Local tasks",
  "investor-research": "Investor research",
  "crm-project-work": "CRM project work",
  "qualification-research": "Qualification research",
  "directory-evidence": "Directory evidence",
  "central-workflows": "Central workflows",
  "saved-investor-evidence": "Saved investor evidence",
  "recurring-work": "Recurring work",
};

export function Agents({
  api,
  models,
  busy,
  runAction,
  onError,
}: {
  busy: boolean;
  runAction: (fn: () => Promise<void>, message: string) => Promise<void>;
  onError: (error: unknown) => void;
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
  models: { id: string; model: string }[];
}) {
  const [data, setData] = useState<any>();
  const [loadFailed, setLoadFailed] = useState(false);
  const readSequence = useRef(0);
  const [cloudKey, setCloudKey] = useState("");
  const [cloudConsent, setCloudConsent] = useState(false);
  const [connectionConsent, setConnectionConsent] = useState(false);
  const [connectionModel, setConnectionModel] = useState("");
  const [priceCap, setPriceCap] = useState("0");
  const [exportHash, setExportHash] = useState("");
  const [selected, setSelected] = useState("");
  const empty = () => ({
    id: crypto.randomUUID(),
    name: "",
    role: "",
    methodology: "",
    knowledge: [] as { name: string; text: string }[],
    provider: "local",
    modelProfileId: models[0]?.id ?? "",
  });
  const [form, setForm] = useState(empty);
  const [knowledge, setKnowledge] = useState("");
  const [workflow, setWorkflow] = useState("");
  const [instruction, setInstruction] = useState("");
  async function refresh() {
    const sequence = ++readSequence.current;
    try {
      const result = await api("/v1/agents");
      if (sequence !== readSequence.current) return;
      setData(result);
      setLoadFailed(false);
    } catch (error) {
      if (sequence !== readSequence.current) return;
      setLoadFailed(true);
      onError(error);
    }
  }
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 5000);
    return () => {
      clearInterval(t);
      readSequence.current++;
    };
  }, []);
  function action(path: string, body: unknown) {
    return runAction(async () => {
      await api(path, "POST", body);
      await refresh();
    }, "Updating task queue and agents…");
  }
  const chosenProfile = data?.profiles.find(
    (p: any) =>
      p.id ===
      (selected ||
        data?.bindings.find((b: any) => b.workflow === workflow)?.profile),
  );
  const connection = data?.connections?.find(
    (c: any) => c.profileId === form.id,
  );
  const draftConnection = data?.connections?.find(
    (c: any) => c.profileId === chosenProfile?.id,
  );
  const cloudPreview =
    chosenProfile?.provider === "openrouter"
      ? cloudExportText(chosenProfile, instruction, draftConnection)
      : "";
  useEffect(() => {
    let current = true;
    setExportHash("");
    if (cloudPreview)
      void crypto.subtle
        .digest("SHA-256", new TextEncoder().encode(cloudPreview))
        .then((bytes) => {
          if (current)
            setExportHash(
              Array.from(new Uint8Array(bytes))
                .map((b) => b.toString(16).padStart(2, "0"))
                .join(""),
            );
        });
    return () => {
      current = false;
    };
  }, [cloudPreview]);
  async function connectionAction(action: string) {
    if (!connection) return;
    const apiKey = cloudKey;
    setCloudKey("");
    await api("/v1/agents/connections", "PUT", {
      id: connection.id,
      revision: connection.status.revision,
      action,
      ...(action === "enable" ? { confirmed: true } : {}),
      ...(action === "rotate" ? { apiKey } : {}),
      ...(action === "configure"
        ? {
            model: connectionModel,
            maxPricePerMillionUSD: Number(priceCap),
            consent: true,
          }
        : {}),
    });
    setConnectionConsent(false);
    await refresh();
  }
  async function queueDraft() {
    const cloudContextHash = cloudPreview
      ? Array.from(
          new Uint8Array(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(cloudPreview),
            ),
          ),
        )
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("")
      : undefined;
    await api("/v1/agents/tasks", "POST", {
      operationId: crypto.randomUUID(),
      workflow,
      instruction,
      ...(cloudConsent ? { cloudConsent: true, cloudContextHash } : {}),
      ...(selected ? { agentProfileId: selected } : {}),
    });
    await refresh();
  }
  useEffect(() => setCloudConsent(false), [cloudPreview]);
  const field = (key: string, value: string) =>
    setForm((f) => ({ ...f, [key]: value }));
  const refreshButton = (
    <button
      disabled={busy}
      onClick={() => void runAction(refresh, "Refreshing agents…")}
    >
      Refresh
    </button>
  );
  if (!data)
    return (
      <section aria-label="Task coordinator" aria-busy={!loadFailed || busy}>
        <h3>Task queue & agents</h3>
        {loadFailed ? (
          <>
            <p>Task queue and agents could not be loaded.</p>
            {refreshButton}
          </>
        ) : (
          <p>Loading task queue and agents…</p>
        )}
      </section>
    );
  return (
    <section aria-label="Task coordinator" aria-busy={busy}>
      <h3>Task queue & agents</h3>
      <p>
        One task runs at a time. The coordinator queues specialists and keeps
        their results separate from confirmed source changes.
      </p>
      {loadFailed && <p>Queue information may be out of date.</p>}
      {refreshButton}
      <button
        disabled={busy}
        onClick={() =>
          void action("/v1/agents/queue", {
            action: data?.queue.paused ? "resume" : "pause",
          })
        }
      >
        {data?.queue.paused ? "Resume queue" : "Pause queue"}
      </button>
      <p>
        {data.queue.active || data.queue.waiting.length
          ? `Running: ${data.queue.active?.label ?? "None"}. Waiting: ${data.queue.waiting.length}.`
          : "The queue is empty."}{" "}
        Pausing holds new work and lets the current task finish.
      </p>
      <ol>
        {[
          ...(data?.queue.active ? [data.queue.active] : []),
          ...(data?.queue.waiting ?? []),
        ].map((t: any) => (
          <li key={t.id}>
            {t.label} — {t.state}{" "}
            <button
              disabled={busy}
              onClick={() =>
                void action("/v1/agents/queue", { action: "cancel", id: t.id })
              }
            >
              Cancel
            </button>
          </li>
        ))}
      </ol>
      <details>
        <summary>Recent task receipts</summary>
        {!data.queue.history.length && <p>No task receipts yet.</p>}
        {data?.queue.history.map((t: any) => (
          <p key={t.id}>
            {t.label} —{" "}
            {t.state === "returned"
              ? "Worker returned; inspect source result"
              : t.state}
          </p>
        ))}
      </details>
      <h3>Agent profiles</h3>
      {!data.profiles.length && <p>No saved agents. Create a profile below.</p>}
      <p>
        A role, method, reference knowledge and model for each kind of work.
        These settings do not grant source access. Editing a profile holds
        already queued drafts that used its previous version.
      </p>
      <select
        aria-label="Agent profile"
        value={selected}
        onChange={(e) => {
          setSelected(e.target.value);
          const p = data?.profiles.find((p: any) => p.id === e.target.value);
          setForm(p ?? empty());
          setKnowledge(p?.knowledge.map((k: any) => k.text).join("\n\n") ?? "");
          const c = data?.connections?.find((c: any) => c.profileId === p?.id);
          setConnectionModel(c?.status.model ?? "");
          setPriceCap(String(c?.status.maxPricePerMillionUSD ?? 0));
          setCloudKey("");
          setConnectionConsent(false);
        }}
      >
        <option value="">New profile</option>
        {data?.profiles.map((p: any) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <label>
        Name
        <input
          value={form.name}
          onChange={(e) => field("name", e.target.value)}
        />
      </label>
      <label>
        Role
        <textarea
          value={form.role}
          onChange={(e) => field("role", e.target.value)}
        />
      </label>
      <label>
        Methodology
        <textarea
          value={form.methodology}
          onChange={(e) => field("methodology", e.target.value)}
        />
      </label>
      <label>
        Reference knowledge
        <textarea
          maxLength={6000}
          value={knowledge}
          onChange={(e) => setKnowledge(e.target.value)}
        />
      </label>
      <label>
        Model provider
        <select
          value={form.provider}
          onChange={(e) => {
            field("provider", e.target.value);
            setCloudKey("");
            setConnectionConsent(false);
          }}
        >
          <option value="local">Local Mac model</option>
          <option value="openrouter">OpenRouter</option>
        </select>
      </label>
      {form.provider === "local" && (
        <label>
          Model
          <select
            value={form.modelProfileId}
            onChange={(e) => field("modelProfileId", e.target.value)}
          >
            <option value="">Select model</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.model}
              </option>
            ))}
          </select>
        </label>
      )}
      <button
        disabled={busy}
        onClick={() =>
          void action("/v1/agents/profiles", {
            ...form,
            modelProfileId:
              form.provider === "openrouter"
                ? form.modelProfileId || "per-profile-connection"
                : form.modelProfileId,
            knowledge: knowledge
              ? [{ name: "Reference knowledge", text: knowledge }]
              : [],
          })
        }
      >
        Save profile
      </button>
      <h3>Workflow assignments</h3>
      <p>
        Assignments take effect the next time a workflow selects its model.
        Editing a profile puts work in progress on hold. These workflows cannot
        use OpenRouter.
      </p>
      <label>
        Workflow identifier
        <select value={workflow} onChange={(e) => setWorkflow(e.target.value)}>
          <option value="">Choose a workflow</option>
          {Object.entries(workflows).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <button
        disabled={busy || !selected || !workflow}
        onClick={() =>
          void action("/v1/agents/bindings", { workflow, profile: selected })
        }
      >
        Assign selected agent to workflow
      </button>
      <h3>Queue a specialist draft</h3>
      <p>
        Drafts use supplied knowledge and the selected model. They cannot
        browse, change CRM records or mark source tasks complete. Existing
        source workflows keep their reviewed adapters and permissions.
      </p>
      <label>
        Task instructions
        <textarea
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
        />
      </label>
      <button
        disabled={
          busy ||
          !workflow ||
          !instruction ||
          (!!cloudPreview &&
            (!cloudConsent || !draftConnection?.status.enabled))
        }
        onClick={() => void runAction(queueDraft, "Adding draft to the queue…")}
      >
        Add to queue
      </button>
      {!data.drafts.length && <p>No specialist drafts yet.</p>}
      {data?.drafts.map((d: any) => (
        <details key={d.id}>
          <summary>
            {d.snapshot.profile.name}: {d.input.workflow} — {d.state}
          </summary>
          <p>{d.reason}</p>
          <pre style={{ whiteSpace: "pre-wrap" }}>{d.receipt?.output}</pre>
          {d.receipt && <p>Model: {d.receipt.model}. Source writes: none.</p>}
        </details>
      ))}
      {cloudPreview && (
        <details>
          <summary>Information proposed for cloud review</summary>
          <pre style={{ whiteSpace: "pre-wrap" }}>{cloudPreview}</pre>
          <p>
            Exact export text SHA-256:{" "}
            <code>{exportHash || "Calculating…"}</code>
          </p>
        </details>
      )}
      {cloudPreview && (
        <label>
          <input
            type="checkbox"
            checked={cloudConsent}
            onChange={(e) => setCloudConsent(e.target.checked)}
          />
          For this cloud draft, I approve sending the task instructions and
          selected agent's role, methodology and reference knowledge to
          OpenRouter and its selected zero-retention provider at the disclosed
          per-request token price ceiling. No source data is attached
          automatically.
        </label>
      )}
      {form.provider === "openrouter" && (
        <section aria-label="Profile OpenRouter connection">
          <h3>Profile OpenRouter connection</h3>
          <p>
            Save the profile first. Each profile has its own sealed key and
            model. Connections start disabled. Zero allows only :free models. A
            positive ceiling permits charges up to that USD price per million
            input and output tokens on each request. There is no cumulative
            monthly budget.
          </p>
          <label>
            Connection model ID
            <input
              value={connectionModel}
              onChange={(e) => {
                setConnectionModel(e.target.value);
                setConnectionConsent(false);
              }}
            />
          </label>
          <label>
            Max price per million tokens (USD)
            <input
              type="number"
              min="0"
              max="1000"
              step="any"
              value={priceCap}
              onChange={(e) => {
                setPriceCap(e.target.value);
                setConnectionConsent(false);
              }}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={connectionConsent}
              onChange={(e) => setConnectionConsent(e.target.checked)}
            />
            I consent to this profile's OpenRouter connection and this
            per-request price ceiling. Each draft requires separate approval of
            its exact export text and hash.
          </label>
          <label>
            OpenRouter API key
            <input
              type="password"
              autoComplete="off"
              value={cloudKey}
              onChange={(e) => setCloudKey(e.target.value)}
            />
          </label>
          <p>
            {connection?.status.hasKey
              ? "Key saved in the encrypted local vault."
              : "No key saved for this profile."}
          </p>
          {!connection && (
            <button
              disabled={
                busy ||
                !cloudKey ||
                !connectionConsent ||
                !connectionModel ||
                priceCap === "" ||
                !data.profiles.some(
                  (p: any) => p.id === form.id && p.provider === "openrouter",
                )
              }
              onClick={() => {
                const apiKey = cloudKey;
                setCloudKey("");
                void runAction(async () => {
                  await api("/v1/agents/connections", "POST", {
                    id: crypto.randomUUID(),
                    profileId: form.id,
                    provider: "openrouter",
                    model: connectionModel,
                    maxPricePerMillionUSD: Number(priceCap),
                    consent: true,
                    apiKey,
                  });
                  setConnectionConsent(false);
                  await refresh();
                }, "Saving disabled connection…");
              }}
            >
              Save connection securely
            </button>
          )}
          {connection && (
            <>
              <p>
                Saved model: {connection.status.model}. Ceiling: $
                {connection.status.maxPricePerMillionUSD}/million tokens.
                {connection.status.enabled ? " Enabled." : " Disabled."}
              </p>
              <button
                disabled={
                  busy ||
                  !connectionConsent ||
                  !connectionModel ||
                  priceCap === ""
                }
                onClick={() =>
                  void runAction(
                    () => connectionAction("configure"),
                    "Saving disabled connection policy…",
                  )
                }
              >
                Save model and ceiling
              </button>
              <button
                disabled={busy || !cloudKey}
                onClick={() =>
                  void runAction(
                    () => connectionAction("rotate"),
                    "Rotating key and holding drafts…",
                  )
                }
              >
                Rotate key
              </button>
              <button
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => connectionAction("check"),
                    "Checking access…",
                  )
                }
              >
                Check access (holds drafts)
              </button>
              <p>
                {connection.status.lastCheck
                  ? connection.status.lastCheck.ready
                    ? "Eligibility check passed."
                    : "Eligibility check held; verify account allowance, pricing and ZDR availability."
                  : "Not checked."}
              </p>
              <button
                disabled={
                  busy ||
                  !connection.status.lastCheck?.ready ||
                  connection.status.enabled
                }
                onClick={() =>
                  void runAction(
                    () => connectionAction("enable"),
                    "Enabling reviewed connection…",
                  )
                }
              >
                Enable connection
              </button>
              <button
                disabled={busy || !connection.status.enabled}
                onClick={() =>
                  void runAction(
                    () => connectionAction("disable"),
                    "Disabling connection…",
                  )
                }
              >
                Disable connection
              </button>
            </>
          )}
          <p>
            Checks, edits and key rotation disable the connection and hold
            in-flight or queued drafts. Check access and explicitly enable
            again. Provider failures hold without fallback.
          </p>
        </section>
      )}
      <p>
        Remote agent messages use an authenticated HTTPS REST transport. No
        remote peers are enrolled. The paired Mac workspace continues to use its
        existing local connection; offline restrictions are unchanged.
      </p>
    </section>
  );
}
