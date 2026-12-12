import { Agents } from "./agents.js";
import { RecurringWork } from "./recurring.js";
import React from "react";
import type { Route } from "./navigation.js";
import { CentralWorkflows } from "./central-workflows.js";
import { Templates } from "./templates.js";
import { WorkTools } from "./work-tools.js";
import { Workflows } from "./workflows.js";
export function WorkflowWorkspace(props: {
  route: Route;
  navigate: (route: Route) => void;
  busy: boolean;
  runAction: (fn: () => Promise<void>, message: string) => Promise<void>;
  api: (
    path: string,
    method?: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<any>;
  profiles: { id: string; model: string }[];
  onError: (error: unknown) => void;
  onTask: (id: string) => void;
  onActivity: () => void;
}) {
  const view = props.route === "crm/drafts" ? "workflows" : props.route;
  return (
    <section className="content" aria-label="Workflows">
      <h2>Workflows</h2>
      <p>
        Choose the work, its instructions and model, and the access it can use.
        Track execution and results in Work activity.
      </p>
      <nav aria-label="Workflow views">
        {(
          [
            ["workflows", "Task sequences"],
            ["workflows/agents", "Task queue & agents"],
            ["workflows/instructions", "Saved instructions"],
            ["workflows/recurring", "Recurring work"],
            ["workflows/setup", "Bittrees Workflows"],
            ["workflows/central", "Central workflow status"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            aria-current={view === id ? "page" : undefined}
            onClick={() => props.navigate(id)}
          >
            {label}
          </button>
        ))}
        <button onClick={props.onActivity}>View work activity</button>
      </nav>
      {view === "workflows" && (
        <>
          <p>
            Existing workflows control research, evidence checks, CRM work and
            follow-up tasks. Each keeps its own trigger, model and completion
            rules.
          </p>
          <WorkTools
            {...props}
            onCreated={props.onTask}
            onCentral={() => props.navigate("workflows/setup")}
            crmDrafts={props.route === "crm/drafts"}
            onCrmDrafts={(open) =>
              props.navigate(open ? "crm/drafts" : "workflows")
            }
          />
        </>
      )}
      {view === "workflows/agents" && (
        <Agents
          api={props.api}
          models={props.profiles}
          busy={props.busy}
          runAction={props.runAction}
          onError={props.onError}
        />
      )}
      {view === "workflows/central" && <CentralWorkflows api={props.api} />}
      {view === "workflows/instructions" && <Templates {...props} />}
      {view === "workflows/recurring" && <RecurringWork api={props.api} />}
      {view === "workflows/setup" && <Workflows api={props.api} />}
    </section>
  );
}
