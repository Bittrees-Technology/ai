import { CrmDatasetPanel } from "./crm-dataset.js";
import { PrivateRelayPanel } from "./private-relay.js";
import { NewsConnectionPanel } from "./news-connection.js";
import { PrivateCheckPanel } from "./private-checks.js";
import { PrivatePermissionPanel } from "./private-permissions.js";
import { PrivatePeerPanel } from "./private-peers.js";
import { PrivateKeyPanel } from "./private-keys.js";
import { RemoteConnectionPanel } from "./remote-connection.js";
import { MailConnection } from "./mail-connection.js";
import { RolesConnection } from "./roles-connection.js";
import React, { useEffect, useState } from "react";
type Api = (
  path: string,
  method?: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<any>;
type Connection = {
  grantId: string;
  subjectId: string;
  workspaceId: string;
  recordIds?: string[];
  meetingId?: string;
  expiresAt: string;
  state: "stored" | "expired" | "disconnect_pending";
};
type ConnectionState =
  "Connected" | "Not connected" | "Expired" | "Action needed" | "Disabled";
type ConnectionStatusItem = {
  label: string;
  slug: string;
  path: string;
};
const connectionStatusItems: ConnectionStatusItem[] = [
  { label: "CRM", slug: "crm", path: "/v1/connections/crm" },
  { label: "AutoNote", slug: "autonote", path: "/v1/connections/autonote" },
  { label: "Roles", slug: "roles", path: "/v1/connections/roles" },
  { label: "Mail", slug: "mail", path: "/v1/connections/mail" },
  { label: "News", slug: "news", path: "/v1/connections/news" },
];

function connectionState(data: any): ConnectionState {
  if (data?.available === false) return "Disabled";
  if (data?.connection?.state === "disconnect_pending") return "Action needed";
  if (data?.connection?.state === "expired") return "Expired";
  return data?.connection ? "Connected" : "Not connected";
}

type Navigate = (route: "connections" | "connections/roles") => void;
function ConnectionStatusIndex({ api }: { api: Api }) {
  const [states, setStates] = useState<Record<string, ConnectionState | null>>(
    {},
  );
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  async function refresh() {
    setLoading(true);
    setFailed(false);
    const results = await Promise.allSettled(
      connectionStatusItems.map((item) => api(item.path)),
    );
    const next: Record<string, ConnectionState | null> = {};
    results.forEach((result, index) => {
      const item = connectionStatusItems[index];
      if (!item) return;
      if (result.status === "fulfilled")
        next[item.slug] = connectionState(result.value);
      else {
        next[item.slug] = "Action needed";
        setFailed(true);
      }
    });
    setStates(next);
    setLoading(false);
  }

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <div
      className="connection-status-index"
      aria-live="polite"
      aria-label="Connection status"
    >
      <div className="connection-status-heading">
        <div>
          <h3>Connection status</h3>
          <p>
            Each source is independent; connecting one does not grant another.
          </p>
        </div>
        <button type="button" disabled={loading} onClick={() => void refresh()}>
          {loading ? "Checking…" : "Refresh status"}
        </button>
      </div>
      <ul className="connection-status-list">
        {connectionStatusItems.map((item) => {
          const state = states[item.slug];
          return (
            <li key={item.slug} className="connection-status-row">
              <a
                href={
                  item.slug === "roles"
                    ? "#connections/roles"
                    : `#connection-${item.slug}`
                }
                onClick={() => {
                  if (item.slug === "roles") return;
                  const section = document.getElementById(
                    `connection-${item.slug}`,
                  );
                  if (section instanceof HTMLDetailsElement)
                    section.open = true;
                }}
              >
                {item.label}
              </a>
              <span
                className="connection-state-badge"
                data-state={state ?? "Action needed"}
              >
                {state ?? "Action needed"}
              </span>
            </li>
          );
        })}
      </ul>
      {failed && (
        <p className="hint">
          One or more source statuses could not be checked. Review the affected
          connection below.
        </p>
      )}
    </div>
  );
}

function ConnectionCard({
  app,
  api,
  onError,
  profiles,
  onCreated,
}: {
  app: "crm" | "autonote";
  profiles: { id: string; model: string }[];
  onCreated: (id: string) => void;
  api: Api;
  onError: (e: unknown) => void;
}) {
  const label = app === "crm" ? "CRM" : "AutoNote";
  const base = "/v1/connections/" + app;
  const manage = `https://${app}.bittrees.org/connect/ai`;
  const [current, setCurrent] = useState<{
    available: boolean;
    connection: Connection | null;
  } | null>(null);
  const [pending, setPending] = useState<{
    id: string;
    consentUrl: string;
    expiresAt: string;
  } | null>(null);
  const [code, setCode] = useState(""),
    [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    let active = true;
    api(base)
      .then((data) => {
        if (active) setCurrent(data);
      })
      .catch((e) => {
        if (active) {
          setLoadFailed(true);
          onError(e);
        }
      });
    return () => {
      active = false;
    };
  }, []);
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="card">
      <h3>{label}</h3>
      {!current ? (
        <p role="status">
          {loadFailed
            ? "Connection status unavailable. Reopen Connections to try again."
            : "Loading connection…"}
        </p>
      ) : !current.available ? (
        <p>Connection adapter unavailable in this build.</p>
      ) : current.connection ? (
        <>
          <p>
            {current.connection.state === "disconnect_pending"
              ? "Disconnect pending — reads are paused; retry to confirm revocation"
              : current.connection.state === "expired"
                ? "Credential expired"
                : "Credential saved on this Mac"}
            . Current access is checked with {label} on every read.
          </p>
          <dl>
            <dt>Source user</dt>
            <dd>{current.connection.subjectId}</dd>
            <dt>Workspace</dt>
            <dd>{current.connection.workspaceId}</dd>
            <dt>Selected scope</dt>
            <dd>
              {app === "crm"
                ? `${current.connection.recordIds?.length ?? 0} records`
                : "One meeting transcript"}{" "}
              · read only
            </dd>
            <dt>Expires</dt>
            <dd>{new Date(current.connection.expiresAt).toLocaleString()}</dd>
          </dl>
          <p>
            <a href={manage} target="_blank" rel="noopener noreferrer">
              Review or revoke access in {label}
            </a>
          </p>
          <button
            disabled={busy}
            onClick={() =>
              void act(async () => {
                if (
                  !confirm(
                    `Revoke this ${label} grant and remove its credential from this Mac?`,
                  )
                )
                  return;
                try {
                  await api(base + "/disconnect", "POST", {});
                } finally {
                  setCurrent(await api(base));
                }
                setPending(null);
                setCode("");
              })
            }
          >
            {current.connection.state === "disconnect_pending"
              ? "Retry disconnect"
              : `Disconnect ${label}`}
          </button>
          <p>
            Disconnect revokes the source grant before removing the credential.
            If {label} is unavailable, reads stay paused until you retry.
          </p>
          <p>
            Remove the local credential after revoking in {label}. Local removal
            alone does not revoke the source grant.
          </p>
          <button
            disabled={busy}
            onClick={() =>
              void act(async () => {
                if (
                  !confirm(
                    `Remove the ${label} credential from this Mac? Revoke the source grant in ${label} separately.`,
                  )
                )
                  return;
                await api(base + "/local", "DELETE", undefined, {
                  "X-Confirm-Delete": `local-${app}-credential`,
                });
                setCurrent({ available: true, connection: null });
                setPending(null);
                setCode("");
              })
            }
          >
            Remove local credential
          </button>
        </>
      ) : (
        <>
          <p>
            Choose {app === "crm" ? "exact records" : "one meeting transcript"}{" "}
            and an expiry in {label}. The source feature must be enabled by its
            operator; availability is not assumed.
          </p>
          <button
            disabled={busy}
            onClick={() =>
              void act(async () => {
                setCode("");
                setPending(await api(base + "/begin", "POST", {}));
              })
            }
          >
            {pending ? "Begin again" : `Begin ${label} connection`}
          </button>
          {pending && (
            <>
              <p>
                <a
                  href={pending.consentUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Select and review {app === "crm" ? "records" : "a meeting"} in{" "}
                  {label}
                </a>
              </p>
              <p>
                Return here with the one-time code within 60 seconds of
                approval. This local attempt expires at{" "}
                {new Date(pending.expiresAt).toLocaleTimeString()}.
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(async () => {
                    const attempt = pending;
                    setPending(null);
                    const submitted = code.trim();
                    setCode("");
                    try {
                      await api(base + "/finish", "POST", {
                        id: attempt.id,
                        code: submitted,
                      });
                    } finally {
                      setCurrent(await api(base));
                    }
                  });
                }}
              >
                <label htmlFor={`${app}-code`}>One-time {label} code</label>
                <input
                  id={`${app}-code`}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  maxLength={64}
                  required
                />
                <button disabled={busy || !/^[a-f0-9]{64}$/.test(code.trim())}>
                  Save connection
                </button>
              </form>
            </>
          )}
        </>
      )}
    </article>
  );
}

export function Connections(props: {
  rolesOpen: boolean;
  navigate: Navigate;
  api: Api;
  onError: (e: unknown) => void;
  profiles: { id: string; model: string }[];
  onCreated: (id: string) => void;
}) {
  return (
    <section className="content">
      <h2>Connections</h2>
      <p>
        Manage connected services and their access. Research and task controls
        are in Workflows.
      </p>
      <ConnectionStatusIndex api={props.api} />
      {navigator.userAgent.includes("BittreesNativeMCP/1") && (
        <p>
          <a href="bittrees-ai://mcp-connections">Manage MCP connections…</a>
        </p>
      )}
      <ConnectionSection
        id="connection-crm"
        title="CRM"
        description="CRM dataset: read-only dataset/project access, separate from CRM OAuth write consent."
      >
        <CrmDatasetPanel api={props.api} onError={props.onError} />
        <ConnectionCard app="crm" {...props} />
      </ConnectionSection>
      <ConnectionSection
        id="connection-autonote"
        title="AutoNote"
        description="AutoNote: read-only meeting transcript access; approval and task actions stay separate."
      >
        <ConnectionCard app="autonote" {...props} />
      </ConnectionSection>
      <ConnectionSection
        id="connection-roles"
        expanded={props.rolesOpen}
        onExpand={(open) =>
          props.navigate(open ? "connections/roles" : "connections")
        }
        title="Roles"
        description="Roles: read-only own-access observations; optional own-policy records."
      >
        <RolesConnection api={props.api} onError={props.onError} />
      </ConnectionSection>
      <ConnectionSection
        id="connection-mail"
        title="Mail"
        description="Mail: selected mailbox content stays on this Mac; sending requires separate review."
      >
        <MailConnection {...props} />
      </ConnectionSection>
      <ConnectionSection
        id="connection-news"
        title="News"
        description="News: read your account’s articles; edits and publication require separate review."
      >
        <NewsConnectionPanel api={props.api} />
      </ConnectionSection>
      <ConnectionSection
        id="connection-remote-access"
        title="Remote access"
        description="Remote access: manage private relay and peer access on this Mac."
      >
        <RemoteConnectionPanel api={props.api} />
        <PrivateRelayPanel api={props.api} />
      </ConnectionSection>
      <ConnectionSection
        id="connection-advanced-access"
        title="Advanced access settings"
        description="Advanced access: review local key, peer, check, and permission controls."
      >
        <PrivateKeyPanel api={props.api} />
        <PrivatePeerPanel api={props.api} />
        <PrivateCheckPanel api={props.api} />
        <PrivatePermissionPanel api={props.api} />
      </ConnectionSection>
    </section>
  );
}

function ConnectionSection({
  id,
  title,
  description,
  children,
  expanded,
  onExpand,
}: {
  expanded?: boolean;
  onExpand?: (open: boolean) => void;
  id: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  const [localOpen, setOpen] = useState(
    () => typeof window !== "undefined" && window.location.hash === `#${id}`,
  );
  const open = expanded ?? localOpen;
  const [everOpened, setEverOpened] = useState(open);
  useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);
  useEffect(() => {
    if (expanded !== undefined) return;
    const openFromHash = () => {
      if (window.location.hash === `#${id}`) setOpen(true);
    };
    window.addEventListener("hashchange", openFromHash);
    openFromHash();
    return () => window.removeEventListener("hashchange", openFromHash);
  }, [id, expanded]);
  return (
    <details
      id={id}
      className="card connection-section"
      open={open}
      onToggle={(e) => {
        if (e.currentTarget.open !== open)
          (onExpand ?? setOpen)(e.currentTarget.open);
      }}
    >
      <summary>{title}</summary>
      <p className="connection-section-description">{description}</p>
      {everOpened && <div hidden={!open}>{children}</div>}
    </details>
  );
}
