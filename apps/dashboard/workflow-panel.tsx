import React, { useEffect, useRef, useState } from "react";

type StatusPath =
  "/v1/crm-projects" | "/v1/research/qualification" | "/v1/research/investors";

export function useWorkflowStatus(
  api: (path: string) => Promise<any>,
  path: StatusPath,
  onError: (error: unknown) => void,
) {
  const [status, setStatus] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState("");
  const sequence = useRef(0);

  async function refresh(background = false) {
    const request = ++sequence.current;
    if (!background) setLoading(true);
    try {
      const data = await api(path);
      if (request !== sequence.current) return;
      if (data?.available === false) {
        setStatus(null);
        setFailure("This workflow is not enabled in the companion.");
      } else {
        if (
          data?.available !== true ||
          !Array.isArray(data.jobs) ||
          (path === "/v1/crm-projects" && !Array.isArray(data.projects))
        )
          throw Error("LOCAL_INVALID_RESPONSE");
        setStatus(data);
        setFailure("");
      }
    } catch (error) {
      if (request !== sequence.current) return;
      const code = error instanceof Error ? error.message : "";
      if (code === "UNAUTHORIZED") onError(error);
      setFailure(
        code === "CONNECTION_REQUIRED" || code === "CONNECTION_EXPIRED"
          ? "Check your CRM connection in Connections."
          : "The companion could not load the latest status.",
      );
    } finally {
      if (request === sequence.current) setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return () => {
      sequence.current++;
    };
  }, [api, path]);

  return { status, setStatus, refresh, loading, failure };
}

export function WorkflowPanel({
  title,
  loading,
  failure,
  refresh,
  empty,
  children,
}: {
  title: string;
  loading: boolean;
  failure: string;
  refresh: () => Promise<void>;
  empty?: string;
  children?: React.ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // WorkTools mounts a new panel on each switch. Consume focus only once,
  // even when the first response has content and a later refresh fails.
  const firstResult = useRef(true);
  const initialFocus = useRef<Element | null>(null);
  useEffect(() => {
    initialFocus.current = document.activeElement;
  }, []);
  useEffect(() => {
    if (loading || !firstResult.current) return;
    firstResult.current = false;
    if ((failure || empty) && document.activeElement === initialFocus.current)
      heading.current?.focus();
  }, [loading, failure, empty]);

  return (
    <article
      className="card crm-dataset-panel"
      aria-label={title}
      aria-busy={loading}
    >
      <h3 ref={heading} tabIndex={-1}>
        {title}
      </h3>
      <div role="status" aria-live="polite">
        {loading ? (
          <p>Loading {title}…</p>
        ) : failure ? (
          <>
            <p>
              Status unavailable for {title}. {failure}{" "}
              {children && "Previous results are still shown. "}
              You can still use Tasks and choose another workflow.
            </p>
            <button type="button" onClick={() => void refresh()}>
              Retry
            </button>
          </>
        ) : empty ? (
          <p>{empty}</p>
        ) : null}
      </div>
      {children}
    </article>
  );
}
