import React, { useEffect, useRef, useState } from "react";
import type { CentralEnrollmentStatus } from "../../modules/workflows/central-enrollment-contract.js";

type View = {
  available: boolean;
  ready?: boolean;
  savedStartLookup?: CentralEnrollmentStatus["savedStartLookup"];
  savedStartEvidence?: CentralEnrollmentStatus["savedStartEvidence"];
  state?: CentralEnrollmentStatus["state"];
  originalReviewExpiresAt?: number;
  originalReviewExpired?: boolean;
  deferredOwnerReview?: boolean;
  deferredReplacement?: boolean;
  ownerRecoveryPriorId?: string;
  savedCompletionId?: string;
  deferredReplacementExpiresAt?: number;
  replacementLimitReached?: boolean;
  reconciliation?: CentralEnrollmentStatus["reconciliation"];
  replacementReviewReady?: CentralEnrollmentStatus["replacementReviewReady"];
  recoveryReviewExpiresAt?: number;
};
type GatewayView = {
  configured?: boolean;
  enabled?: boolean;
  progress?: { state?: string } | null;
};
type NativeReview = { postMessage: (body: null) => Promise<boolean> };
const connection = "/v1/workflows/central/connection";

export function CentralEnrollment({
  api,
}: {
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
}) {
  const [view, setView] = useState<View>(),
    [gateway, setGateway] = useState<GatewayView | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [rolesOpened, setRolesOpened] = useState(false),
    [now, setNow] = useState(Date.now);
  const active = useRef(false);
  const inFlight = useRef(false);
  const nativeReview = (
    window as Window & {
      webkit?: {
        messageHandlers?: { reviewWorkflowEnrollment?: NativeReview };
      };
    }
  ).webkit?.messageHandlers?.reviewWorkflowEnrollment;
  useEffect(() => {
    active.current = true;
    void api(connection).then(
      (result) => {
        if (active.current) setView(result);
      },
      () => {
        if (active.current) setError("Could not check the Mac connection.");
      },
    );
    void api("/v1/workflows/central").then(
      (result) => {
        if (active.current) setGateway(result);
      },
      () => {
        if (active.current) setGateway(null);
      },
    );
    return () => {
      active.current = false;
    };
  }, []);

  const state = view?.state;
  const complete = state?.status === "complete";
  const waiting = state?.status === "pending" || state?.status === "approved";
  const sourceDeadline = waiting
    ? Date.parse(state.expiresAt) || Infinity
    : Infinity;
  const deadline = waiting
    ? Math.min(view?.originalReviewExpiresAt ?? Infinity, sourceDeadline)
    : Infinity;
  const renewConsent =
    waiting &&
    view?.deferredOwnerReview &&
    Number.isFinite(sourceDeadline) &&
    now < sourceDeadline &&
    now >= deadline;
  const expired =
    !renewConsent &&
    (view?.originalReviewExpired ||
      state?.status === "expired" ||
      now >= deadline);
  const recoveryDeadline = view?.deferredReplacementExpiresAt ?? Infinity;
  const recoveryClosed = now >= recoveryDeadline;
  const lookup = view?.savedStartLookup;
  const lookupDeadline = lookup
    ? now < lookup.availableAfter
      ? lookup.availableAfter
      : now < lookup.expiresAt
        ? lookup.expiresAt
        : Infinity
    : Infinity;
  const displayDeadline = Math.min(
    lookupDeadline,
    recoveryClosed ? Infinity : recoveryDeadline,
    view?.recoveryReviewExpiresAt && view.recoveryReviewExpiresAt > now
      ? view.recoveryReviewExpiresAt
      : renewConsent
        ? sourceDeadline
        : deadline,
  );
  useEffect(() => {
    if (!Number.isFinite(displayDeadline)) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, displayDeadline - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [displayDeadline]);

  async function act(
    action:
      | "review"
      | "start"
      | "poll"
      | "status"
      | "reconcile"
      | "lookup"
      | "resume-completion",
  ) {
    if (inFlight.current) return;
    if (action === "poll" && (expired || Date.now() >= deadline)) {
      setNow(Date.now());
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (action === "lookup") {
        if (
          !lookup ||
          Date.now() < lookup.availableAfter ||
          Date.now() >= lookup.expiresAt
        )
          return;
        if (!(await nativeReview?.postMessage(null)) || !active.current) return;
        const current: View = await api(connection);
        if (!active.current) return;
        setView(current);
        if (
          !current.ready ||
          current.savedStartLookup?.operationId !== lookup.operationId ||
          current.savedStartLookup.candidateDigest !== lookup.candidateDigest
        )
          return;
        action = "reconcile";
      }
      if (action === "review") {
        if (!(await nativeReview?.postMessage(null)) || !active.current) return;
        const current: View = await api(connection);
        if (!active.current) return;
        setView(current);
        if (
          !current.available ||
          !current.ready ||
          current.originalReviewExpired ||
          current.state?.status !== "not-started"
        )
          return;
        action = "start";
      }
      const result =
        action === "status"
          ? await api(connection)
          : await api(connection, "POST", { action });
      // A local status read without active consent cannot supersede a known
      // expired request. Keep the existing review visible for reconciliation.
      if (active.current && action === "start") setRolesOpened(false);
      if (active.current && action !== "status") {
        void api("/v1/workflows/central").then(
          (current) => {
            if (active.current) setGateway(current);
          },
          () => undefined,
        );
      }
      if (
        active.current &&
        (action !== "status" ||
          result.ready ||
          (!expired && !renewConsent && !lookup && !view?.savedStartEvidence))
      )
        setView(result);
    } catch {
      if (active.current)
        setError(
          "The app could not confirm the last step. Check its status before continuing.",
        );
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  const reviewUrl = state && "reviewUrl" in state ? state.reviewUrl : null;
  const readyToConfirm = rolesOpened || state?.status === "approved";
  const step = complete || (waiting && readyToConfirm) ? 3 : waiting ? 2 : 1;
  const button = (label: string, action: Parameters<typeof act>[0]) => (
    <button
      type="button"
      className="primary"
      disabled={busy}
      onClick={() => void act(action)}
    >
      {label}
    </button>
  );

  return (
    <section
      className="connection-setup"
      aria-labelledby="workflow-connection-title"
      aria-busy={busy}
    >
      <h3 id="workflow-connection-title">Connect this Mac to Workflows</h3>
      <ol className="connection-steps" aria-label="Connection steps">
        {["Review this Mac", "Approve in Roles", "Confirm connection"].map(
          (label, index) => (
            <li
              key={label}
              aria-current={index + 1 === step ? "step" : undefined}
            >
              {label}
            </li>
          ),
        )}
      </ol>
      {busy ? (
        <p role="status">Working on the connection…</p>
      ) : error ? (
        <>
          <p role="alert">{error}</p>
          {button("Check connection status", "status")}
        </>
      ) : !view ? (
        <p role="status">Checking the Mac connection…</p>
      ) : complete ? (
        <>
          <p role="status">
            This Mac is registered. CRM access and task permissions are set up
            separately.
          </p>
          <section
            className="workflow-next-step"
            role="status"
            aria-labelledby="workflow-next-step-title"
          >
            <h4 id="workflow-next-step-title">One native step remains</h4>
            <p>
              In the Bittrees AI menu, choose{" "}
              <strong>Prepare Workflows gateway…</strong>. This is a separate
              60-second review; enrollment alone does not prepare the gateway
              credential.
            </p>
            {gateway && (
              <p>
                Current gateway state:{" "}
                {gateway.configured
                  ? gateway.enabled
                    ? "configured and active"
                    : "configured and paused"
                  : "not configured"}
                {gateway.progress?.state ? ` (${gateway.progress.state})` : ""}.
              </p>
            )}
          </section>
        </>
      ) : view.reconciliation === "not-committed" ? (
        <>
          <p role="status">
            Roles confirmed the original enrollment did not complete. The Mac
            saved the outcome with the original request.
          </p>
          {view.deferredReplacement && !recoveryClosed && (
            <p>
              The next Roles review can stay open for two hours. Completing it
              still requires current consent on this Mac.
            </p>
          )}
          {view.savedCompletionId && (
            <>
              <a
                href={`https://roles.bittrees.org/profile?runtimeRequest=${view.savedCompletionId}`}
                target="_blank"
                rel="noreferrer"
                onClick={() => setRolesOpened(true)}
              >
                Review saved completion in Roles
              </a>
              {rolesOpened &&
                button("Resume this saved request", "resume-completion")}
            </>
          )}
          {view.ownerRecoveryPriorId && (
            <p>
              <a
                href={`https://roles.bittrees.org/profile?runtimeRequest=${view.ownerRecoveryPriorId}`}
                target="_blank"
                rel="noreferrer"
                onClick={() => setRolesOpened(true)}
              >
                Allow recovery in Roles
              </a>
              . After Roles verifies your sign-in, return here to send the
              request.
            </p>
          )}
          {view.savedCompletionId ? null : recoveryClosed ? (
            <p>
              The one-day Roles recovery window has closed. An owner-assisted
              enrollment recovery is required.
            </p>
          ) : view.replacementLimitReached ? (
            <p>The recovery limit for this Mac has been reached.</p>
          ) : view.replacementReviewReady ? (
            view.ownerRecoveryPriorId ? (
              rolesOpened && button("Send one recovery request", "start")
            ) : (
              button("Request a new review in Roles", "start")
            )
          ) : view.recoveryReviewExpiresAt &&
            now < view.recoveryReviewExpiresAt ? (
            <p>
              A separate native review becomes available when this review
              closes.
            </p>
          ) : nativeReview ? (
            button("Review this Mac for a new request", "review")
          ) : null}
        </>
      ) : view.savedStartEvidence?.status === "no-start-record" &&
        view.replacementReviewReady ? (
        <>
          <p>
            Roles confirmed it has no record of the previous request. This Mac
            has approval for one new enrollment request.
          </p>
          {button("Send one new enrollment request", "start")}
        </>
      ) : view.savedStartEvidence ? (
        <p role="status">
          {view.savedStartEvidence.status === "start-recorded"
            ? "Roles found this exact start. The Mac is missing its approval receipt. Enrollment is paused."
            : "Roles checked this exact attempt and found no start record. The Mac saved that result. Enrollment is paused."}
        </p>
      ) : lookup ? (
        <>
          <p role="status">
            Allow the status check in Roles, then return here to check your
            saved request.
          </p>
          {now < lookup.availableAfter ? (
            <p>The earlier request is still closing.</p>
          ) : now >= lookup.expiresAt ? (
            <p>The source verification window has closed.</p>
          ) : (
            <>
              <a
                href={
                  "https://roles.bittrees.org/profile?deferredStart=" +
                  encodeURIComponent(lookup.operationId) +
                  "&candidateDigest=" +
                  encodeURIComponent(lookup.candidateDigest)
                }
                target="_blank"
                rel="noreferrer"
                onClick={() => setRolesOpened(true)}
              >
                Allow status check in Roles
              </a>
              {nativeReview && button("Check saved request", "lookup")}
            </>
          )}
        </>
      ) : state?.status === "held" ? (
        <p role="status">
          The Mac saved the enrollment attempt but has no Roles approval link.
          Setup is paused until the original request can be verified with Roles.
        </p>
      ) : expired || state?.status === "failed" ? (
        <>
          <p role="status">
            {expired
              ? "The connection review expired."
              : "This request needs attention."}{" "}
            The original request is saved.
          </p>
          {button("Check connection status", "status")}
          {expired && view.ready && state && "expiresAt" in state
            ? button("Check original enrollment outcome", "reconcile")
            : null}
        </>
      ) : !view.available ? (
        <>
          <p>
            Workflow setup is unavailable. Open the installed Bittrees AI app
            with a current setup window.
          </p>
          {button("Check connection status", "status")}
        </>
      ) : !view.ready ? (
        <>
          <p>Review this Mac and the scope of its connection request.</p>
          {nativeReview ? (
            button("Review this Mac", "review")
          ) : (
            <>
              <p>
                In the Bittrees AI menu, choose{" "}
                <strong>Set up Workflows…</strong> to continue in the Mac app.
              </p>
              {button("Check connection status", "status")}
            </>
          )}
        </>
      ) : state?.status === "not-started" ? (
        <>
          <p>This Mac is ready to send its connection request to Roles.</p>
          {button("Request review in Roles", "start")}
        </>
      ) : waiting && reviewUrl ? (
        <>
          <p>
            Approve this Mac in Roles, then return here to confirm the
            connection.
          </p>
          {view.deferredOwnerReview && (
            <p>
              Roles keeps this request open until{" "}
              {new Date(sourceDeadline).toLocaleTimeString()}. After approving
              in Roles, renew Mac consent here if needed.
            </p>
          )}
          {!renewConsent && Number.isFinite(deadline) && (
            <p>
              Confirm on this Mac by{" "}
              <time dateTime={new Date(deadline).toISOString()}>
                {new Intl.DateTimeFormat(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                  second: "2-digit",
                  timeZoneName: "short",
                }).format(deadline)}
              </time>
              .
            </p>
          )}
          <a
            className={readyToConfirm ? undefined : "primary"}
            href={reviewUrl}
            target="_blank"
            rel="noreferrer"
            onClick={() => setRolesOpened(true)}
          >
            {readyToConfirm ? "Reopen Roles review" : "Open Roles review"}
          </a>
          <div>
            {renewConsent && nativeReview ? (
              button("Review this Mac to confirm", "review")
            ) : readyToConfirm ? (
              button("Confirm connection", "poll")
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void act("poll")}
              >
                Already approved? Confirm connection
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <p>The connection status is unclear. Check the saved request.</p>
          {button("Check connection status", "status")}
        </>
      )}
    </section>
  );
}
