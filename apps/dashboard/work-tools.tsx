import React, { useState, useId } from "react";
import { DirectoryWorkflows } from "./directory-workflows.js";
import { QualificationPanel } from "./qualification.js";
import { ProjectWorkPanel } from "./project-work.js";
import { InvestorResearchPanel } from "./investor-research.js";
import { CrmDatasetPanel } from "./crm-dataset.js";
import { CrmDrafts } from "./crm-drafts.js";
import { AutoNoteDrafts } from "./autonote-drafts.js";
import { AutoNoteApprovalPanel } from "./autonote-approval.js";
import { MailSendPanel } from "./mail-send.js";
export function WorkTools(props: {
  api: (
    path: string,
    method?: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<any>;
  onError: (error: unknown) => void;
  profiles: { id: string; model: string }[];
  onCreated: (id: string) => void;
  onCentral?: () => void;
  crmDrafts: boolean;
  onCrmDrafts: (open: boolean) => void;
}) {
  const workflowId = useId();
  const [selection, setSelection] = useState("");
  const tool = props.crmDrafts ? "crm" : selection;
  return (
    <section aria-label="Work controls">
      <label htmlFor={workflowId}>Workflow</label>
      <select
        id={workflowId}
        value={tool}
        onChange={(e) => {
          const next = e.target.value;
          if (next !== "crm") setSelection(next);
          if (props.crmDrafts || next === "crm")
            props.onCrmDrafts(next === "crm");
        }}
      >
        <option value="">Choose a workflow</option>
        <option value="central">Bittrees Workflows setup</option>
        <option value="directory">Directory discovery and validation</option>
        <option value="tasks">CRM task worker</option>
        <option value="discovery">Investor discovery</option>
        <option value="evidence">Investor evidence review</option>
        <option value="dataset">Research dataset editor</option>
        <option value="crm">CRM drafts</option>
        <option value="autonote">AutoNote drafts and approvals</option>
        <option value="mail">Mail delivery</option>
      </select>
      <p>
        These controls manage existing workflows. Switching views does not stop
        background work.
      </p>
      {tool === "central" && (
        <p>
          <button type="button" onClick={props.onCentral}>
            Open Bittrees Workflows setup
          </button>
        </p>
      )}
      {tool === "directory" && <DirectoryWorkflows api={props.api} />}
      {tool === "tasks" && <ProjectWorkPanel {...props} />}
      {tool === "discovery" && <InvestorResearchPanel {...props} />}
      {tool === "evidence" && <QualificationPanel {...props} />}
      {tool === "dataset" && <CrmDatasetPanel {...props} manageData />}
      {tool === "crm" && <CrmDrafts {...props} />}
      {tool === "autonote" && (
        <>
          <AutoNoteDrafts {...props} />
          <AutoNoteApprovalPanel api={props.api} />
        </>
      )}
      {tool === "mail" && <MailSendPanel api={props.api} />}
    </section>
  );
}
