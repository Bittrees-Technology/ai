import { WorkflowPanel, useWorkflowStatus } from "./workflow-panel.js";
import { CrmTaskEditor } from "./crm-task-editor.js";
import React, { useState, useEffect } from "react";
export function ProjectWorkPanel({ api, onError, profiles }: any) {
  const panel = {
    title: "CRM project tasks",
    ...useWorkflowStatus(api, "/v1/crm-projects", onError),
  };
  const { status, refresh, setStatus } = panel;
  const [project, setProject] = useState(""),
    [profile, setProfile] = useState(""),
    [prompt, setPrompt] = useState(""),
    [busy, setBusy] = useState(false);
  function updateJobs(local: any) {
    if (!local?.available || !Array.isArray(local.jobs))
      throw Error("LOCAL_INVALID_RESPONSE");
    // A late local poll cannot restore a panel without its project list.
    setStatus(
      (previous: any) =>
        previous && {
          ...previous,
          jobs: local.jobs,
          automatic: local.automatic,
        },
    );
  }
  const running = status?.jobs?.some((j: any) => j.state === "running");
  useEffect(() => {
    if (!running && !status?.automatic?.enabled) return;
    let active = true,
      inFlight = false;
    const poll = async () => {
      if (!active || inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const local = await api("/v1/crm-projects/status");
        if (active) updateJobs(local);
      } catch (error) {
        if (active) onError(error);
      } finally {
        inFlight = false;
      }
    };
    const visible = () => void poll();
    const id = setInterval(visible, 10000);
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [running, status?.automatic?.enabled]);
  async function act(fn: () => Promise<any>) {
    setBusy(true);
    try {
      await fn();
      updateJobs(await api("/v1/crm-projects/status"));
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  }
  async function start(mode: string) {
    if (
      !confirm(
        mode === "plan"
          ? "Let the local model create up to five draft/review tasks in this connected CRM project?"
          : "Work on up to 20 open AI draft/review tasks assigned to you, saving results as CRM notes and marking completed drafts/reviews done?",
      )
    )
      return;
    await api("/v1/crm-projects/start", "POST", {
      confirmed: true,
      mode,
      profileId: profile,
      projectId: project,
      prompt,
    });
  }
  async function automatic(enabled: boolean, additional = false) {
    if (
      enabled &&
      !confirm(
        additional
          ? "Also watch this connected project for your AI draft/review tasks, keeping existing projects and research running? Results are saved to CRM; outside actions still require separate approval."
          : "Automatically work on your open AI draft/review tasks in this project, including while research runs and after app restarts? Results are saved to CRM. Outside actions still require separate approval.",
      )
    )
      return;
    await api(
      "/v1/crm-projects/automatic",
      "POST",
      enabled
        ? {
            enabled: true,
            confirmed: true,
            additional,
            projectId: project,
            profileId: profile,
          }
        : { enabled: false },
    );
  }
  if (!status) return <WorkflowPanel {...panel} />;
  return (
    <WorkflowPanel
      {...panel}
      empty={
        !status.projects.some((p: any) => p.tasks)
          ? "No projects are connected for task work. Enable tasks for a project in CRM, then refresh connected projects."
          : !status.jobs.length
            ? "No task runs yet. Choose a project and model to plan or work on tasks."
            : undefined
      }
    >
      <p>
        Plan tasks and complete drafts or reviews using your local model and
        connected project records. Results return to CRM automatically. This
        cannot send messages, delete records, change access or carry out outside
        actions.
      </p>
      <a
        href="https://crm.bittrees.org/connect/ai/projects"
        target="_blank"
        rel="noreferrer"
      >
        Manage connected projects in CRM
      </a>
      <button disabled={busy || panel.loading} onClick={() => void refresh()}>
        Refresh connected projects
      </button>
      <p role="status">
        Automatic task worker:{" "}
        {status.automatic?.enabled
          ? status.jobs?.some(
              (j: any) =>
                (status.automatic.projects || [status.automatic]).some(
                  (p: any) => p.jobId === j.id,
                ) && j.state === "needs_attention",
            )
            ? "Needs attention — see the task run below"
            : "On — watches connected projects, including during research"
          : "Off"}
      </p>
      {status.automatic?.enabled && (
        <p>
          Watching:{" "}
          {(status.automatic.projects || [status.automatic])
            .map(
              (p: any) =>
                status.projects?.find((x: any) => x.id === p.projectId)?.name ||
                "Connected project",
            )
            .join(", ")}
        </p>
      )}
      {status.automatic?.enabled && (
        <button
          disabled={busy}
          onClick={() => void act(() => automatic(false))}
        >
          Turn off automatic task work
        </button>
      )}
      <fieldset disabled={busy}>
        <label>
          Project
          <select
            aria-label="Project"
            value={project}
            onChange={(e) => setProject(e.target.value)}
          >
            <option value="">Choose a connected project</option>
            {status.projects
              .filter((p: any) => p.tasks)
              .map((p: any) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          Local model profile
          <select
            aria-label="Local model profile"
            value={profile}
            onChange={(e) => setProfile(e.target.value)}
          >
            <option value="">Choose a model</option>
            {profiles.map((p: any) => (
              <option key={p.id} value={p.id}>
                {p.model} ·{" "}
                {p.contextTokens?.toLocaleString() || p.id.slice(0, 8)} context
              </option>
            ))}
          </select>
        </label>
        {!status.automatic?.enabled && (
          <button
            disabled={!project || !profile}
            onClick={() => void act(() => automatic(true))}
          >
            Turn on automatic task work
          </button>
        )}
        {status.automatic?.enabled && (
          <button
            disabled={
              !project ||
              !profile ||
              (status.automatic.projects || [status.automatic]).some(
                (p: any) => p.projectId === project,
              )
            }
            onClick={() => void act(() => automatic(true, true))}
          >
            Watch this project too
          </button>
        )}
        <label>
          What tasks should the local AI create?
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            maxLength={2000}
            placeholder="Draft qualification questions and review missing evidence for this project’s investors."
          />
        </label>
        <button
          disabled={
            running || !project || !profile || prompt.trim().length < 10
          }
          onClick={() => void act(() => start("plan"))}
        >
          Create tasks with local AI
        </button>
        <button
          disabled={running || !project || !profile}
          onClick={() => void act(() => start("work"))}
        >
          Work on queued AI tasks
        </button>
      </fieldset>
      <p>
        Only open tasks assigned to you and categorized “AI draft” or “AI
        review” are eligible. Ordinary tasks stay with you. Research and project
        tasks take turns on the local model; neither needs to be paused.
      </p>
      {project && <CrmTaskEditor key={project} api={api} projectId={project} />}
      {status.jobs.map((j: any) => (
        <section key={j.id}>
          <h4>
            {j.input.mode === "plan" ? "Task planning" : "Project task work"}
          </h4>
          <p>
            {j.state} · {j.completed} confirmed CRM saves
          </p>
          {j.phase && (
            <p>
              {j.phase}
              {j.currentTask ? ` · ${j.currentTask}` : ""}
            </p>
          )}
          {j.error && <p role="status">{j.error}</p>}
          {!!j.supplierIssues?.length && (
            <details>
              <summary>
                {j.supplierIssues.length} supplier tasks need evidence
              </summary>
              <p>
                These tasks stay open while other queued work continues.
                Unavailable evidence is retried after the current CRM claim
                expires.
              </p>
              <ul>
                {j.supplierIssues.map((issue: any) => (
                  <li key={issue.taskId}>
                    {issue.name}: {issue.error}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {j.state === "running" ? (
            <button
              onClick={() =>
                void act(() => api("/v1/crm-projects/pause", "POST", {}))
              }
            >
              Pause project work
            </button>
          ) : (
            j.state !== "complete" && (
              <button
                onClick={() =>
                  void act(() =>
                    api("/v1/crm-projects/resume", "POST", { id: j.id }),
                  )
                }
              >
                Resume project work
              </button>
            )
          )}
          <details>
            <summary>Results and receipts</summary>
            {j.pendingResults?.map((r: string, i: number) => (
              <pre key={i}>{r}</pre>
            ))}
            <pre>{JSON.stringify(j.receipts, null, 2)}</pre>
          </details>
        </section>
      ))}
    </WorkflowPanel>
  );
}
