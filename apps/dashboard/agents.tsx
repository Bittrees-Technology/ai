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
  const cloudPreview =
    chosenProfile?.provider === "openrouter"
      ? cloudExportText(chosenProfile, instruction)
      : "";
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
          onChange={(e) => field("provider", e.target.value)}
        >
          <option value="local">Local Mac model</option>
          <option value="openrouter">OpenRouter (free-only)</option>
        </select>
      </label>
      {form.provider === "local" ? (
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
      ) : (
        <label>
          OpenRouter model ID
          <input
            value={form.modelProfileId}
            onChange={(e) => field("modelProfileId", e.target.value)}
          />
        </label>
      )}
      <button
        disabled={busy}
        onClick={() =>
          void action("/v1/agents/profiles", {
            ...form,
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
          (!!cloudPreview && (!cloudConsent || !data?.openRouter.enabled))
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
          OpenRouter and Phala. No source data is attached automatically.
        </label>
      )}
      <h3>Remote models & agents</h3>
      <p>
        Free-only model: Xing4.0 29B A4B via Phala. Zero-retention routing, no
        paid fallback. Existing source workflows remain local.
      </p>
      <label>
        OpenRouter API key
        <input
          type="password"
          autoComplete="off"
          value={cloudKey}
          onChange={(e) => setCloudKey(e.target.value)}
        />
      </label>
      <button
        disabled={busy || !cloudKey}
        onClick={() => {
          const apiKey = cloudKey;
          setCloudKey("");
          void action("/v1/agents/cloud/key", { apiKey });
        }}
      >
        Save key securely
      </button>
      <p>
        {data?.openRouter.hasKey
          ? "Key saved in the encrypted local vault."
          : "No key saved."}
      </p>
      <button
        disabled={busy || !data?.openRouter.hasKey}
        onClick={() => void action("/v1/agents/cloud/check", {})}
      >
        Check free access
      </button>
      <p>{data?.openRouter.lastCheck?.reason}</p>
      <button
        disabled={
          busy || !data?.openRouter.lastCheck?.ready || data?.openRouter.enabled
        }
        onClick={() =>
          void action("/v1/agents/cloud/enable", { confirmed: true })
        }
      >
        Enable free specialist drafts
      </button>
      <button
        disabled={busy || !data?.openRouter.enabled}
        onClick={() => void action("/v1/agents/cloud/disable", {})}
      >
        Disable cloud access
      </button>
      <p>{data?.openRouter.reason}</p>
      <p>
        Remote agent messages use an authenticated HTTPS REST transport. No
        remote peers are enrolled. The paired Mac workspace continues to use its
        existing local connection; offline restrictions are unchanged.
      </p>
    </section>
  );
}
