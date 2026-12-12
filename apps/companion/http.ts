import { RoleRoutingError } from "../../modules/agents/profiles.js";
import { connectionCreate } from "../../modules/agents/connection-contract.js";
import { savedInvestorInput } from "../../modules/workflows/local-investor-review.js";
import { checkForUpdates } from "./updates.js";
import type { QualificationResearch } from "../../modules/research/qualification.js";
import {
  type ProjectWork,
  VendorHoldConflict,
  vendorHoldReleaseInput,
} from "../../modules/research/project-work.js";
import type { InvestorResearch } from "../../modules/research/investors.js";
import type { CrmDatasetConnector } from "../../modules/connectors/crm-dataset.js";
import { memorySelectionSchema } from "../../modules/contracts/index.js";
import { memorySelectionGuard } from "./memory-selection.js";
import { memoryUseAppsSchema } from "../../modules/memory/scope.js";
import { AutoNoteDecisionError } from "../../modules/remote/private-autonote-decisions.js";
import { ApprovalOutboxError } from "../../modules/remote/private-autonote-approval-outbox.js";
import { AutoNotePeerApprovalError } from "../../modules/remote/private-autonote-approval-consent.js";
import type { AutoNoteApprovalConnector } from "../../modules/connectors/autonote-approval.js";
import { ResumeOfferError } from "../../modules/remote/private-resume-offers.js";
import { PrivateResumeConsentError } from "../../modules/remote/private-resume-consent.js";
import { PrivateResumeDeliveryError } from "../../modules/remote/private-resume-delivery.js";
import { ConversationContentError } from "../../modules/remote/private-conversation-content.js";
import { conversationTaskAccess } from "./conversation-access.js";
import { ConversationOfferError } from "../../modules/remote/private-conversation-offers.js";
import { PrivateConversationConsentError } from "../../modules/remote/private-conversation-consent.js";
import {
  CompanionRelayError,
  type CompanionPrivateRelay,
} from "./private-relay.js";
import type { MailSendConnector } from "../../modules/connectors/mail-send.js";
import type { NewsConnector } from "../../modules/connectors/news.js";
import { localTaskDependencies, taskDependencyGuard } from "./memory.js";
import type { ExecutionControls } from "./execution-limits.js";
import { PrivatePeerCheckError } from "../../modules/remote/private-peer-checks.js";
import { PrivateKeyError } from "../../modules/remote/private-endpoint-keys.js";
import { PrivateTaskError } from "../../modules/remote/private-task-receiver.js";
import { PrivateResponseError } from "../../modules/remote/private-task-responses.js";
import { PrivateConsentError } from "../../modules/remote/private-task-consent.js";
import type { CompanionPrivateKeys } from "./private-keys.js";
import { PrivateKeyLifecycleError } from "../../modules/remote/private-key-lifecycle.js";
import { readMailEvidence } from "./mail-evidence.js";
import { contentIdPattern, type retainedContent } from "./retained-content.js";
import { MemoryCandidateError } from "../../modules/memory/candidates.js";
import type { RemoteTemplateReceiver } from "../../modules/remote/template-receiver.js";
import { shareTemplateSchema } from "../../modules/remote/template-client-state.js";
import type { RemoteReceiver } from "../../modules/remote/receiver.js";
import {
  RemoteClient,
  RemoteClientError,
} from "../../modules/remote/client.js";
import type { MailConnector } from "../../modules/connectors/mail.js";
import type { MailTasks } from "../../modules/connectors/mail-tasks.js";
import type { RolesConnector } from "../../modules/connectors/roles.js";
import { AutoNoteReviews } from "../../modules/connectors/autonote-reviews.js";
import type { AutoNoteConnector } from "../../modules/connectors/autonote.js";
import type { AutoNoteTasks } from "../../modules/connectors/autonote-tasks.js";
import { SourceTasks } from "../../modules/connectors/source-tasks.js";
import { ImportError } from "../../modules/models/imports.js";
import type { ImportJobs } from "../../modules/models/jobs.js";
import { CrmPublications } from "../../modules/connectors/crm-publications.js";
import express, { type ErrorRequestHandler } from "express";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { z, ZodError } from "zod";
import { Store, StoreError, type Owner } from "../../modules/storage/store.js";
import { requestSchema } from "../../modules/contracts/index.js";
import {
  taskQuestionViewSchema,
  taskAnswerInputSchema,
  taskAnswerReceiptSchema,
} from "../../modules/contracts/task-answer.js";
import { MemoryStore } from "../../modules/memory/store.js";
import { Ollama, ModelError } from "../../modules/models/ollama.js";
import type { CrmTasks } from "../../modules/connectors/crm-tasks.js";
import type { Task } from "../../modules/storage/store.js";
import { CrmConnector, ConnectorError } from "../../modules/connectors/crm.js";
export interface LocalApiOptions {
  myCloudHelperToken?: string;
  storageActivityToken?: string;
  storageActivityApproval?: (id: string) => unknown;
  agents?: import("../../modules/agents/coordinator.js").AgentCoordinator;
  privateRelay?: CompanionPrivateRelay;
  privateKeys?: CompanionPrivateKeys;
  privateKeyCleanup?: () => Promise<void>;
  retainedCopies?: ReturnType<typeof retainedContent>;
  backupDownload?: () => Promise<Buffer>;
  remote?: RemoteClient;
  receiver?: RemoteReceiver;
  templateReceiver?: RemoteTemplateReceiver;
  executionControls?: ExecutionControls;
  activeTasks?: () => number;
  workflows?: ReturnType<typeof import("./workflows.js").localWorkflows>;
  deviceStatus?: () => Promise<import("./device.js").DeviceStatus>;
  imports?: ImportJobs;
  news?: NewsConnector;
  roles?: RolesConnector;
  mail?: MailConnector;
  mailSend?: MailSendConnector;
  mailSources?: MailTasks;
  crm?: CrmConnector;
  dataset?: CrmDatasetConnector;
  investorResearch?: InvestorResearch;
  qualificationResearch?: QualificationResearch;
  projectWork?: ProjectWork;
  myCloudSource?: import("../../modules/workflows/recurring-mycloud-source.js").MyCloudSource;
  storageMaintenance?: import("../../modules/workflows/recurring-storage-maintenance.js").StorageMaintenance;
  localInvestorReview?: import("../../modules/workflows/local-investor-review.js").LocalInvestorReview;
  recurring?: import("../../modules/workflows/recurring.js").RecurringWorkflows;
  assignments?: import("../../modules/task-sync/assignment-service.js").AssignmentService;
  taskSync?: import("../../modules/task-sync/runner.js").TaskSyncRunner;
  centralEnrollment?: Pick<
    import("../../modules/workflows/central-enrollment-client.js").CentralEnrollmentClient,
    "execute"
  >;
  centralWorkflows?: import("../../modules/workflows/central-worker.js").CentralWorkflowWorker;
  directoryResearch?: import("../../modules/research/crypto-directory.js").CryptoDirectoryResearch;
  sources?: CrmTasks;
  autonote?: AutoNoteConnector;
  autonoteApproval?: AutoNoteApprovalConnector;
  autonoteSources?: AutoNoteTasks;
  cancelSourceRun?: (app?: "crm" | "autonote" | "mail") => void;
  store: Store;
  owner: Owner;
  token: string;
  port: number;
  memory?: MemoryStore;
  runtime?: Pick<Ollama, "listModels" | "pin">;
  cancelRun?: (id: string) => void;
}
export function localApi({
  privateRelay,
  privateKeys,
  privateKeyCleanup,
  retainedCopies,
  backupDownload,
  store,
  remote,
  receiver,
  templateReceiver,
  owner,
  token,
  port,
  memory,
  runtime,
  cancelRun,
  crm,
  dataset,
  investorResearch,
  qualificationResearch,
  projectWork,
  directoryResearch,
  centralWorkflows,
  centralEnrollment,
  taskSync,
  assignments,
  recurring,
  agents,
  localInvestorReview,
  myCloudSource,
  storageMaintenance,
  myCloudHelperToken,
  storageActivityToken,
  storageActivityApproval,
  roles,
  news,
  mail,
  mailSend,
  mailSources,
  sources,
  autonote,
  autonoteApproval,
  autonoteSources,
  cancelSourceRun,
  workflows,
  deviceStatus,
  executionControls,
  activeTasks,
  imports,
}: LocalApiOptions) {
  if (token.length < 32) throw new Error("A strong local token is required");
  const publications =
    crm && sources
      ? new CrmPublications(store, owner, crm, sources)
      : undefined;
  const autoReviews =
    autonote && autonoteSources
      ? new AutoNoteReviews(
          store,
          owner,
          autonote,
          autonoteSources,
          autonoteApproval,
        )
      : undefined;
  const sourceRouter = new SourceTasks(sources, autonoteSources, mailSources);
  const app = express();
  app.disable("x-powered-by");
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([...hosts].map((h) => "http://" + h));
  app.use((req, res, next) => {
    res.locals.correlationId = randomUUID();
    res.set("X-Correlation-ID", res.locals.correlationId);
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    const reject = (status: number, error: string) => {
      res
        .status(status)
        .json({ error, correlationId: res.locals.correlationId });
    };
    if (
      !hosts.has(req.headers.host ?? "") ||
      (req.headers.origin && !origins.has(req.headers.origin))
    )
      return reject(403, "FORBIDDEN");
    if (req.path === "/internal/storage-activity-approval") {
      const actual = Buffer.from(req.headers.authorization ?? ""),
        expected = Buffer.from("Bearer " + (storageActivityToken ?? ""));
      if (
        req.method !== "GET" ||
        req.headers.origin ||
        !storageActivityToken ||
        !/^[a-f0-9]{64}$/.test(storageActivityToken) ||
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        return reject(403, "FORBIDDEN");
      const query = z
        .strictObject({ operationId: z.string().uuid() })
        .safeParse(req.query);
      const approval = query.success
        ? storageActivityApproval?.(query.data.operationId)
        : null;
      if (!approval) return reject(403, "FORBIDDEN");
      res.json(approval);
      return;
    }
    // Dedicated revision callback for the launch-owned helper, never general API access.
    if (req.path === "/internal/mycloud-approval") {
      const actual = Buffer.from(req.headers.authorization ?? ""),
        expected = Buffer.from("Bearer " + (myCloudHelperToken ?? ""));
      if (
        req.method !== "GET" ||
        req.headers.origin ||
        !myCloudHelperToken ||
        !/^[a-f0-9]{64}$/.test(myCloudHelperToken) ||
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        return reject(403, "FORBIDDEN");
      const row = recurring
        ?.status()
        .find((item) => item.id === "mycloud-health-checks");
      if (
        !myCloudSource?.authorized() ||
        !row?.approved ||
        !/^[a-f0-9]{64}$/.test(row.revision)
      )
        return reject(403, "FORBIDDEN");
      res.json({ revision: row.revision });
      return;
    }
    const actual = Buffer.from(req.headers.authorization ?? ""),
      expected = Buffer.from("Bearer " + token);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return reject(401, "UNAUTHORIZED");
    next();
  });
  // A 64KiB envelope payload expands under base64url. Only this authenticated
  // ciphertext route gets the larger bound; ordinary local requests remain 64KiB.
  app.post(
    "/v1/private-tasks/receive",
    express.json({ limit: "96kb", strict: true }),
  );
  // Only explicit, authenticated reviewed-mail preparation accepts the full attachment envelope.
  app.post(
    "/v1/connections/mail-send/prepare",
    express.json({ limit: 1500000, strict: true }),
  );
  // Match the bounded CRM dataset envelope without widening other local routes.
  app.post(
    ["/v1/connections/dataset/save", "/v1/connections/dataset/patch"],
    express.json({ limit: 2_000_000, strict: true }),
  );
  // Reviewed task batches include full source evidence and destination mappings.
  // Keep the larger bound confined to this authenticated, schema-validated route.
  app.post(
    "/v1/workflows/task-sync/review",
    express.json({ limit: 2_000_000, strict: true }),
  );
  app.post(
    "/v1/workflows/recurring/review",
    express.json({ limit: 3_000_000, strict: true }),
  );
  app.use(express.json({ limit: "64kb", strict: true }));
  app.get("/v1/private-relay", (_req, res) =>
    res.json(
      privateRelay?.status() ?? {
        available: false,
        canSetup: false,
        canCheckRemote: false,
        transportActive: false,
        state: store.exportPrivateRelayCredentials(owner),
      },
    ),
  );
  app.post("/v1/private-relay/review", async (req, res) => {
    if (!privateRelay) throw new StoreError("CONFLICT");
    res.json(await privateRelay.prepare(req.body));
  });
  app.post("/v1/private-relay/confirm", async (req, res) => {
    if (!privateRelay) throw new StoreError("CONFLICT");
    res.json(await privateRelay.confirm(req.body));
  });
  app.post("/v1/private-relay/inspect-task", async (req, res) => {
    if (!privateRelay || !privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.inspectRelayedTask(privateRelay, req.body));
  });
  app.post("/v1/private-relay/check-task", async (req, res) => {
    if (!privateRelay || !privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.checkRelayedTask(privateRelay, req.body));
  });
  app.post("/v1/private-relay/inspect-conversation", async (req, res) => {
    if (!privateRelay || !privateKeys) throw new StoreError("CONFLICT");
    res.json(
      await privateKeys.inspectRelayedConversation(privateRelay, req.body),
    );
  });
  app.post("/v1/private-relay/check-conversation", async (req, res) => {
    if (!privateRelay || !privateKeys) throw new StoreError("CONFLICT");
    res.json(
      await privateKeys.receiveRelayedConversation(privateRelay, req.body),
    );
  });
  app.post("/v1/private-relay/responses/prepare", async (req, res) => {
    if (!privateRelay || !privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.prepareRelayedResponse(privateRelay, req.body));
  });
  app.post("/v1/private-relay/responses/send", async (req, res) => {
    if (!privateRelay || !privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.sendRelayedResponse(privateRelay, req.body));
  });
  app.post("/v1/private-relay/cancel-review", (req, res) => {
    z.strictObject({ confirmed: z.literal(true) }).parse(req.body);
    privateRelay?.invalidate();
    res.status(204).end();
  });
  app.get("/v1/private-tasks", (_req, res) =>
    res.json(
      privateKeys?.taskStatus() ?? {
        available: false,
        enabled: false,
        transportActive: false,
        acceptedTasks: [],
        responses: [],
      },
    ),
  );
  app.post("/v1/private-tasks/receive", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.receiveTask(req.body));
  });
  app.post("/v1/private-tasks/responses/prepare", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.prepareTaskResponse(req.body));
  });
  app.post("/v1/private-tasks/responses/resume", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.resumeTaskResponse(req.body));
  });
  app.post("/v1/private-tasks/responses/envelope", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.taskResponseEnvelope(req.body));
  });
  app.post("/v1/private-tasks/responses/stop", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.stopTaskResponse(req.body));
  });
  app.get("/v1/private-keys", (_req, res) =>
    res.json(
      privateKeys?.status() ?? {
        available: false,
        canSetup: false,
        state: store.exportPrivateEndpointKeys(owner),
      },
    ),
  );
  app.post("/v1/private-keys/review", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.prepare(req.body));
  });
  app.post("/v1/private-keys/confirm", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.confirm(req.body));
  });
  app.get("/v1/private-peers", (_req, res) => {
    res.json(
      privateKeys?.peerStatus() ?? {
        available: false,
        canSetup: false,
        revision: 0,
        keyRevision: 0,
        needsFreshPairing: false,
        hasSelectedKey: false,
        peers: [],
      },
    );
  });
  app.post("/v1/private-peers/invitation", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.peerInvitation(req.body));
  });
  app.post("/v1/private-peers/review", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.preparePeer(req.body));
  });
  app.post("/v1/private-peers/confirm", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.confirmPeer(req.body));
  });
  app.get("/v1/private-peer-checks", (_req, res) =>
    res.json(
      privateKeys?.peerCheckStatus() ?? {
        available: false,
        enabled: false,
        checks: [],
      },
    ),
  );
  app.post("/v1/private-peer-checks/begin", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.beginPeerCheck(req.body));
  });
  app.post("/v1/private-peer-checks/respond", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.respondPeerCheck(req.body));
  });
  app.post("/v1/private-peer-checks/complete", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.completePeerCheck(req.body));
  });
  app.post("/v1/private-peer-checks/resume", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.resumePeerCheck(req.body));
  });
  app.post("/v1/private-peer-checks/envelope", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.peerCheckEnvelope(req.body));
  });
  app.post("/v1/private-peer-checks/stop", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.stopPeerCheck(req.body));
  });
  app.get("/v1/private-autonote-approvals/:operationId", (req, res) => {
    if (!privateKeys) throw new ApprovalOutboxError("DENIED");
    res.json(
      privateKeys.autoNoteApprovalStatus(
        z.uuid().parse(req.params.operationId),
      ),
    );
  });
  app.post("/v1/private-autonote-approvals/prepare", async (req, res) => {
    if (!privateKeys) throw new ApprovalOutboxError("DENIED");
    res.json(await privateKeys.prepareAutoNoteApproval(req.body, privateRelay));
  });
  app.post("/v1/private-autonote-approvals/confirm", async (req, res) => {
    if (!privateKeys) throw new ApprovalOutboxError("DENIED");
    res.json(await privateKeys.confirmAutoNoteApproval(req.body, privateRelay));
  });
  app.post("/v1/private-autonote-approvals/cancel", (req, res) => {
    z.strictObject({}).parse(req.body);
    privateKeys?.cancelAutoNoteApproval();
    res.json({ cancelled: true });
  });
  app.get("/v1/private-resume", (_req, res) =>
    res.json(
      privateKeys?.resumePermissionStatus() ?? {
        available: false,
        canSetup: false,
        grants: [],
      },
    ),
  );
  app.post("/v1/private-resume/prepare", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.prepareResumePermission(req.body));
  });
  app.post("/v1/private-resume/confirm", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.confirmResumePermission(req.body));
  });
  app.get("/v1/private-resume/offers", (_req, res) =>
    res.json(
      privateKeys?.resumeOfferStatus() ?? {
        available: false,
        canSetup: false,
        offers: [],
      },
    ),
  );
  app.post("/v1/private-resume/offers/prepare", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.prepareResumeOffer(req.body));
  });
  app.post("/v1/private-resume/offers/confirm", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.confirmResumeOffer(req.body));
  });
  app.post("/v1/private-relay/inspect-resume", async (req, res) => {
    if (!privateKeys || !privateRelay) throw new StoreError("CONFLICT");
    res.json(await privateKeys.inspectRelayedResume(privateRelay, req.body));
  });
  app.post("/v1/private-relay/check-resume", async (req, res) => {
    if (!privateKeys || !privateRelay) throw new StoreError("CONFLICT");
    res.json(await privateKeys.receiveRelayedResume(privateRelay, req.body));
  });
  app.post("/v1/private-relay/send-resume-receipt", async (req, res) => {
    if (!privateKeys || !privateRelay) throw new StoreError("CONFLICT");
    res.json(
      await privateKeys.sendRelayedResumeReceipt(privateRelay, req.body),
    );
  });
  app.post("/v1/private-resume/receive", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.receivePrivateResume(req.body));
  });
  app.post("/v1/private-resume/receipt", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.privateResumeReceipt(req.body));
  });
  app.get("/v1/private-conversation-content", (_req, res) => {
    res.json(
      privateKeys?.conversationContentStatus() ?? {
        available: false,
        enabled: false,
        transportActive: false,
        items: [],
      },
    );
  });
  app.post("/v1/private-conversation-content/prepare", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.prepareConversationContent(req.body));
  });
  app.post("/v1/private-conversation-content/envelope", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.conversationContentEnvelope(req.body));
  });
  app.post("/v1/private-conversation-content/receive", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.receiveConversationContent(req.body));
  });
  app.post("/v1/private-conversation-content/reconcile", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.reconcileConversationReceipt(req.body));
  });
  app.post(
    "/v1/private-conversation-content/relay-review",
    async (req, res) => {
      if (!privateKeys) throw new StoreError("CONFLICT");
      res.json(
        await privateKeys.prepareConversationRelay(req.body, privateRelay),
      );
    },
  );
  app.post(
    "/v1/private-conversation-content/relay-confirm",
    async (req, res) => {
      if (!privateKeys) throw new StoreError("CONFLICT");
      res.json(
        await privateKeys.confirmConversationRelay(req.body, privateRelay),
      );
    },
  );
  app.get("/v1/private-conversation-offers", (_req, res) => {
    res.json(
      privateKeys?.conversationOfferStatus() ?? {
        available: false,
        canSetup: false,
        offers: [],
      },
    );
  });
  app.post("/v1/private-conversation-offers/review", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(
      await privateKeys.prepareConversationOffer(req.body, privateRelay),
    );
  });
  app.post("/v1/private-conversation-offers/confirm", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(
      await privateKeys.confirmConversationOffer(req.body, privateRelay),
    );
  });
  app.get("/v1/private-conversation-permissions", (_req, res) => {
    res.json(
      privateKeys?.conversationPermissionStatus() ?? {
        available: false,
        canSetup: false,
        revision: 0,
        keyRevision: 0,
        peerRevision: 0,
        needsFreshPairing: false,
        hasSelectedKey: false,
        peers: [],
        grants: [],
      },
    );
  });
  app.post("/v1/private-conversation-permissions/review", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.prepareConversationPermission(req.body));
  });
  app.post("/v1/private-conversation-permissions/confirm", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.confirmConversationPermission(req.body));
  });
  app.get("/v1/private-task-permissions", (_req, res) => {
    res.json(
      privateKeys?.permissionStatus() ?? {
        available: false,
        canSetup: false,
        revision: 0,
        keyRevision: 0,
        peerRevision: 0,
        needsFreshPairing: false,
        hasSelectedKey: false,
        peers: [],
        profiles: [],
        grants: [],
      },
    );
  });
  app.post("/v1/private-task-permissions/review", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.preparePermission(req.body));
  });
  app.post("/v1/private-task-permissions/confirm", async (req, res) => {
    if (!privateKeys) throw new StoreError("CONFLICT");
    res.json(await privateKeys.confirmPermission(req.body));
  });
  app.get("/v1/remote", async (_req, res) =>
    res.json({
      available: !!remote,
      connection: remote ? await remote.status() : null,
      automaticSharing: false,
      ...(receiver ? { receiver: receiver.status() } : {}),
      ...(templateReceiver
        ? { templateReceiver: templateReceiver.status() }
        : {}),
    }),
  );
  const receivingPaused = async <T>(action: () => Promise<T>) => {
    await Promise.all([receiver?.pause(), templateReceiver?.pause()]);
    try {
      return await action();
    } finally {
      receiver?.start();
      templateReceiver?.start();
    }
  };
  if (remote) {
    if (receiver)
      app.post("/v1/remote/controls/receiving", async (req, res) => {
        const input = z
          .strictObject({ enabled: z.boolean(), confirmed: z.literal(true) })
          .parse(req.body);
        res.json(
          await receivingPaused(() => receiver.configure(input.enabled)),
        );
      });
    const confirmed = z.strictObject({ confirmed: z.literal(true) });
    app.post("/v1/remote/begin", async (req, res) => {
      confirmed.parse(req.body);
      res.json(await remote.begin());
    });
    app.post("/v1/remote/finish", async (req, res) => {
      const input = z
        .strictObject({ expectedOwnerId: z.uuid(), confirmed: z.literal(true) })
        .parse(req.body);
      res.json(await remote.finish(input.expectedOwnerId));
    });
    app.post("/v1/remote/publish", async (req, res) => {
      const input = z
        .strictObject({
          confirmed: z.literal(true),
          tasks: z
            .array(
              z.strictObject({
                id: z.uuid(),
                revision: z.number().int().positive(),
              }),
            )
            .min(1)
            .max(100)
            .refine(
              (items) => new Set(items.map((x) => x.id)).size === items.length,
            ),
        })
        .parse(req.body);
      const tasks = input.tasks.map((selected) => {
        const task = store.get(owner, selected.id);
        if (task.revision !== selected.revision)
          throw new StoreError("CONFLICT");
        return task;
      });
      res.json(await receivingPaused(() => remote.publish(tasks)));
    });
    app.post("/v1/remote/retry", async (req, res) => {
      confirmed.parse(req.body);
      res.json(
        await remote.retryPending(async (ids) => {
          for (const id of ids) store.get(owner, id);
        }),
      );
    });
    app.post("/v1/remote/controls/enable", async (req, res) => {
      confirmed.parse(req.body);
      res.json(await receivingPaused(() => remote.enableControls()));
    });
    app.post("/v1/remote/controls/disable", async (req, res) => {
      confirmed.parse(req.body);
      res.json(await receivingPaused(() => remote.disableControls()));
    });
    app.post("/v1/remote/controls/check", async (req, res) => {
      confirmed.parse(req.body);
      res.json(await receivingPaused(() => remote.pollControls()));
    });
    if (templateReceiver)
      app.post("/v1/remote/templates/receiving", async (req, res) => {
        const input = z
          .strictObject({
            permissionId: z.uuid(),
            enabled: z.boolean(),
            confirmed: z.literal(true),
          })
          .parse(req.body);
        res.json(
          await receivingPaused(() =>
            templateReceiver.configure(input.permissionId, input.enabled),
          ),
        );
      });
    app.post("/v1/remote/templates/share", async (req, res) => {
      const input = shareTemplateSchema.parse(req.body);
      res.json(await receivingPaused(() => remote.shareTemplate(input)));
    });
    for (const action of ["retry", "revoke", "check"] as const)
      app.post(`/v1/remote/templates/${action}`, async (req, res) => {
        const input = z
          .strictObject({ permissionId: z.uuid(), confirmed: z.literal(true) })
          .parse(req.body);
        res.json(
          await receivingPaused<unknown>(() =>
            action === "retry"
              ? remote.retryTemplatePublication(input.permissionId)
              : action === "revoke"
                ? remote.revokeTemplate(input.permissionId)
                : remote.pollTemplate(input.permissionId),
          ),
        );
      });
    app.post("/v1/remote/rotate", async (req, res) => {
      confirmed.parse(req.body);
      res.json(await receivingPaused(() => remote.rotate()));
    });
    app.delete("/v1/remote/local", async (req, res) => {
      if (req.header("X-Confirm-Delete") !== "local-remote-connection-only")
        throw new StoreError("INVALID_INPUT");
      res.json(await receivingPaused(() => remote.forgetLocal()));
    });
  }
  if (executionControls) {
    app.get("/v1/device/execution", (_req, res) =>
      res.json(executionControls.admission(activeTasks?.() ?? 0)),
    );
    app.put("/v1/device/execution", (req, res) => {
      executionControls.update(req.body);
      res.json(executionControls.admission(activeTasks?.() ?? 0));
    });
  }
  if (workflows) {
    app.get("/v1/workflows/readiness", (_req, res) =>
      res.json(workflows.readiness()),
    );
    app.post("/v1/workflows/sync", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await workflows.sync());
    });
    app.get("/v1/workflows", async (_req, res) =>
      res.json(await workflows.status()),
    );
    app.post("/v1/workflows/register", async (req, res) =>
      res.json(await workflows.register(req.body)),
    );
    app.post("/v1/workflows/control", async (req, res) =>
      res.json(await workflows.control(req.body)),
    );
  }
  if (deviceStatus)
    app.get("/v1/device", async (_req, res) => res.json(await deviceStatus()));
  if (imports) {
    app.get("/v1/imports", (_req, res) => res.json({ items: imports.list() }));
    app.post("/v1/imports/local", (req, res) =>
      res.status(202).json(imports.local(req.body)),
    );
    app.post("/v1/imports/huggingface", (req, res) =>
      res.status(202).json(imports.huggingface(req.body)),
    );
    for (const action of ["download", "install"] as const)
      app.post(`/v1/imports/:id/${action}`, (req, res) => {
        const { digest } = z
          .strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/) })
          .parse(req.body);
        res.status(202).json(imports[action](req.params.id, digest));
      });
    app.post("/v1/imports/:id/reconcile", (req, res) => {
      z.strictObject({}).parse(req.body);
      res.status(202).json(imports.reconcile(req.params.id));
    });
    app.post("/v1/imports/:id/cancel", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await imports.cancel(req.params.id));
    });
    app.post("/v1/imports/:id/cleanup", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await imports.cleanup(req.params.id));
    });
    app.delete("/v1/imports/:id", async (req, res) => {
      if (req.header("X-Confirm-Delete") !== "local-import-record-and-files")
        throw new StoreError("INVALID_INPUT");
      await imports.remove(req.params.id);
      res.status(204).end();
    });
  }
  app.get("/v1/updates", async (_req, res) =>
    res.json(await checkForUpdates()),
  );
  app.get("/v1/health", (_req, res) =>
    res.json({
      status: "ok",
      mode: "local",
      connectorsEnabled: !!crm || !!autonote || !!roles || !!mail,
    }),
  );
  app.get("/v1/crm-projects/status", (_req, res) =>
    res.json({
      available: !!projectWork,
      jobs: projectWork?.status() || [],
      automatic: projectWork?.automaticStatus?.() || { enabled: false },
    }),
  );
  app.get("/v1/crm-projects", async (_req, res) =>
    res.json({
      available: !!projectWork,
      ...(projectWork ? await projectWork.projects() : { projects: [] }),
      jobs: projectWork?.status() || [],
      automatic: projectWork?.automaticStatus?.() || { enabled: false },
    }),
  );
  if (projectWork) {
    app.post("/v1/crm-projects/automatic", async (req, res) =>
      res.json(await projectWork.configureAutomatic(req.body)),
    );
    app.get("/v1/crm-projects/:projectId/tasks", async (req, res) =>
      res.json(await projectWork.tasks(req.params.projectId)),
    );
    app.post("/v1/crm-projects/tasks", async (req, res) =>
      res.json(await projectWork.saveTask(req.body)),
    );
    app.post("/v1/crm-projects/start", async (req, res) =>
      res.json(await projectWork.create(req.body)),
    );
    app.post("/v1/crm-projects/pause", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await projectWork.pause());
    });
    app.post("/v1/crm-projects/resume", async (req, res) => {
      const a = z.strictObject({ id: z.uuid() }).parse(req.body);
      res.json(await projectWork.resume(a.id));
    });
    app.post("/v1/crm-projects/vendor/release", async (req, res) => {
      const { id, ...input } = vendorHoldReleaseInput
        .extend({ id: z.uuid() })
        .parse(req.body);
      res.json(await projectWork.releaseVendorHold(id, input));
    });
  }
  app.get("/v1/research/directory", (_req, res) =>
    res.json(
      directoryResearch?.status() || {
        configured: false,
        workflows: [],
        results: [],
      },
    ),
  );
  if (agents) {
    app.get("/v1/agents/roles", (_req, res) =>
      res.json({ items: agents.profiles.roles() }),
    );
    app.post("/v1/agents/roles", (req, res) =>
      res.json(agents.profiles.saveRole(req.body)),
    );
    app.delete("/v1/agents/roles/:slug", (req, res) => {
      z.strictObject({}).parse(req.body ?? {});
      agents.profiles.removeRole(req.params.slug);
      res.status(204).end();
    });
    for (const action of ["enable", "disable"] as const)
      app.post(`/v1/agents/roles/:slug/${action}`, (req, res) => {
        z.strictObject({}).parse(req.body ?? {});
        res.json(
          agents.profiles.enableRole(req.params.slug, action === "enable"),
        );
      });
    app.post("/v1/agents/cloud/key", (req, res) => {
      if (!agents.cloud) throw Error("Cloud unavailable");
      res.json(agents.cloud.install(req.body));
    });
    app.get("/v1/agents/connections", (_req, res) => {
      res.json(agents.cloud?.status() ?? { items: [] });
    });
    });
    app.post("/v1/agents/connections", (req, res) => {
      if (!agents.cloud) throw Error("Cloud unavailable");
      const input = connectionCreate.parse(req.body);
      if (agents.profiles.get(input.profileId).provider !== "openrouter")
        throw Error("Select an OpenRouter agent profile first");
      res.status(201).json(agents.cloud.create(input));
    });
    app.put("/v1/agents/connections", async (req, res) => {
      if (!agents.cloud) throw Error("Cloud unavailable");
      res.json(await agents.cloud.update(req.body));
    });
    app.delete("/v1/agents/connections", (req, res) => {
      if (!agents.cloud) throw Error("Cloud unavailable");
      res.json(agents.cloud.delete(req.body));
    });
    app.get("/v1/agents", (_req, res) => res.json(agents.status()));
    app.post("/v1/agents/profiles", (req, res) =>
      res.json(agents.profiles.save(req.body)),
    );
    app.post("/v1/agents/bindings", (req, res) =>
      res.json(agents.profiles.bind(req.body)),
    );
    app.post("/v1/agents/tasks", (req, res) =>
      res.status(202).json(agents.submit(req.body)),
    );
    app.post("/v1/agents/queue", (req, res) => {
      const input = z
        .strictObject({
          action: z.enum(["pause", "resume", "cancel"]),
          id: z.uuid().optional(),
        })
        .parse(req.body);
      if (input.action === "cancel" && !input.id)
        throw Error("Task ID required");
      res.json(
        input.action === "pause"
          ? agents.queue.pause()
          : input.action === "resume"
            ? agents.queue.resume()
            : agents.queue.cancel(input.id!),
      );
    });
  }
  if (myCloudSource)
    app.get("/v1/workflows/mycloud-health", (_req, res) =>
      res.json(myCloudSource.status()),
    );
  if (storageMaintenance)
    app.get("/v1/workflows/storage-maintenance", (_req, res) =>
      res.json(storageMaintenance.status()),
    );
  if (localInvestorReview) {
    app.get("/v1/research/local-investor-drafts", (_req, res) =>
      res.json(localInvestorReview.outbox()),
    );
    app.post("/v1/research/local-investor-drafts", async (req, res) => {
      const input = z
        .strictObject({
          evidence: savedInvestorInput,
          modelProfileId: z.uuid(),
        })
        .parse(req.body);
      const controller = new AbortController();
      const cancel = () => {
        if (!res.writableEnded) controller.abort(Error("Client disconnected"));
      };
      res.on("close", cancel);
      try {
        res.json(
          await localInvestorReview.review(
            input.evidence,
            store.profile(owner, input.modelProfileId),
            controller.signal,
          ),
        );
      } finally {
        res.off("close", cancel);
      }
    });
    app.post("/v1/research/local-investor-drafts/cancel", (req, res) => {
      const input = z
        .strictObject({
          operationId: z.string().regex(/^investor-draft:[a-f0-9]{64}$/),
        })
        .parse(req.body);
      res.json(localInvestorReview.cancel(input.operationId));
    });
  }
  if (recurring) {
    app.get("/v1/workflows/recurring", (_req, res) =>
      res.json(recurring.status()),
    );
    app.get("/v1/workflows/recurring/:id", (req, res) =>
      res.json(recurring.detail(req.params.id)),
    );
    app.post("/v1/workflows/recurring/review", (req, res) =>
      res.json(recurring.review(req.body)),
    );
    app.post("/v1/workflows/recurring/control", async (req, res) => {
      const input = z
        .discriminatedUnion("action", [
          z.strictObject({
            action: z.literal("approve"),
            id: z.string(),
            revision: z.string(),
            confirmed: z.literal(true),
          }),
          z.strictObject({
            action: z.literal("enable"),
            id: z.string(),
            revision: z.string(),
          }),
          z.strictObject({
            action: z.enum(["verify", "pause", "revoke"]),
            id: z.string(),
          }),
        ])
        .parse(req.body);
      if (input.action === "approve")
        return res.json(
          recurring.approve(input.id, input.revision, input.confirmed),
        );
      if (input.action === "enable")
        return res.json(await recurring.enable(input.id, input.revision));
      if (input.action === "verify")
        return res.json(await recurring.verify(input.id));
      if (input.action === "pause") return res.json(recurring.pause(input.id));
      res.json(recurring.revoke(input.id));
    });
  }
  if (assignments) {
    app.get("/v1/workflows/assignments", (_req, res) =>
      res.json(assignments.status()),
    );
    app.post("/v1/workflows/assignments/pause", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await assignments.pause());
    });
    app.post("/v1/workflows/assignments/resume", (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(assignments.resume());
    });
  }
  if (taskSync) {
    app.post("/v1/workflows/task-sync/retry-connection", (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(taskSync.retryConnection());
    });
    app.post("/v1/workflows/task-sync/review", (req, res) =>
      res.json(taskSync.configureReview(req.body)),
    );
    app.post("/v1/workflows/task-sync/enroll", async (req, res) => {
      z.strictObject({}).parse(req.body);
      const status = await workflows?.status(),
        g = status?.grant;
      if (!g?.signed_at || !g.wallet_address || g.paused_at || g.revoked_at)
        throw Error("Connect and approve this Mac first");
      res.json(
        await taskSync.startEnrollment({
          authorityId: g.id,
          deviceId: g.device_id,
          ownerWallet: g.wallet_address,
        }),
      );
    });
    app.post("/v1/workflows/task-sync/activation-review", (req, res) =>
      res.json(taskSync.prepareActivation(req.body)),
    );
    app.post("/v1/workflows/task-sync/activate", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await taskSync.requestActivation());
    });
    app.get("/v1/workflows/task-sync", (_req, res) =>
      res.json(taskSync.status()),
    );
    app.post("/v1/workflows/task-sync/pause", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await taskSync.pause());
    });
    app.post("/v1/workflows/task-sync/resume", (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(taskSync.resume());
    });
  }
  app.get("/v1/workflows/central/connection", async (_req, res) => {
    if (!centralEnrollment) return res.json({ available: false });
    try {
      return res.json({
        available: true,
        ready: true,
        ...((await centralEnrollment.execute(
          { action: "status" },
          AbortSignal.timeout(5000),
        )) as object),
      });
    } catch {
      return res.json({
        available: true,
        ready: false,
        message:
          "Review the current native enrollment scope in the Bittrees AI menu.",
      });
    }
  });
  app.post("/v1/workflows/central/connection", async (req, res) => {
    if (!centralEnrollment)
      return res
        .status(409)
        .json({ error: "Native central enrollment setup is unavailable" });
    const command = z
      .discriminatedUnion("action", [
        z.strictObject({ action: z.literal("start") }),
        z.strictObject({ action: z.literal("poll") }),
        z.strictObject({ action: z.literal("reconcile") }),
        z.strictObject({ action: z.literal("resume-completion") }),
      ])
      .parse(req.body);
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableEnded) controller.abort();
    };
    req.once("aborted", abort);
    res.once("close", abort);
    try {
      res.json({
        available: true,
        ready: true,
        ...((await centralEnrollment.execute(
          command,
          AbortSignal.any([controller.signal, AbortSignal.timeout(50000)]),
        )) as object),
      });
    } finally {
      req.removeListener("aborted", abort);
      res.removeListener("close", abort);
    }
  });
  if (centralWorkflows) {
    app.get("/v1/workflows/central", (_req, res) =>
      res.json(centralWorkflows.status()),
    );
    app.post("/v1/workflows/central/enrollment", (req, res) =>
      res.json(
        centralWorkflows.enrollment(
          z.strictObject({ profileId: z.uuid() }).parse(req.body).profileId,
        ),
      ),
    );
    app.post("/v1/workflows/central/configure", (req, res) =>
      res.json(centralWorkflows.configure(req.body)),
    );
    app.post("/v1/workflows/central/resume", (_req, res) =>
      res.json(centralWorkflows.resume()),
    );
    app.post("/v1/workflows/central/pause", async (_req, res) =>
      res.json(await centralWorkflows.pause()),
    );
  }
  if (directoryResearch) {
    app.post("/v1/research/directory/retry", (req, res) => {
      const input = z
        .strictObject({ runId: z.uuid().optional() })
        .parse(req.body);
      res.json(directoryResearch.retryLatestValidation(input.runId));
    });
    app.post("/v1/research/directory/configure", async (req, res) =>
      res.json(await directoryResearch.configure(req.body)),
    );
    app.post("/v1/research/directory/pause", async (_req, res) =>
      res.json(await directoryResearch.pause()),
    );
  }
  app.get("/v1/research/qualification", (_req, res) =>
    res.json({
      available: !!qualificationResearch,
      jobs: qualificationResearch?.status() || [],
    }),
  );
  if (qualificationResearch) {
    app.post("/v1/research/qualification/context", async (req, res) => {
      const a = z.strictObject({ projectId: z.uuid() }).parse(req.body);
      res.json(await qualificationResearch.context(a.projectId));
    });
    app.post("/v1/research/qualification/start", async (req, res) =>
      res.json(await qualificationResearch.create(req.body)),
    );
    app.post("/v1/research/qualification/sync", async (req, res) =>
      res.json(await qualificationResearch.sync(req.body)),
    );
    app.post("/v1/research/qualification/pause", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await qualificationResearch.pause());
    });
    app.post("/v1/research/qualification/resume", async (req, res) => {
      const a = z.strictObject({ id: z.uuid() }).parse(req.body);
      res.json(await qualificationResearch.resume(a.id));
    });
  }
  app.get("/v1/research/investors", (_req, res) =>
    res.json({
      available: !!investorResearch,
      jobs: investorResearch?.status() || [],
    }),
  );
  if (investorResearch) {
    app.post("/v1/research/investors/automatic", async (req, res) =>
      res.json(await investorResearch.configureAutomatic(req.body)),
    );
    app.post("/v1/research/investors/extend", async (req, res) =>
      res.json(await investorResearch.extend(req.body)),
    );
    app.post("/v1/research/investors/start", async (req, res) =>
      res.json(await investorResearch.create(req.body)),
    );
    app.post("/v1/research/investors/pause", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await investorResearch.pause());
    });
    app.post("/v1/research/investors/resume", async (req, res) => {
      const a = z.strictObject({ id: z.uuid() }).parse(req.body);
      res.json(await investorResearch.resume(a.id));
    });
  }
  app.get("/v1/connections/dataset", async (_req, res) =>
    res.json({
      available: !!dataset,
      connection: dataset ? await dataset.status() : null,
    }),
  );
  if (dataset) {
    app.post("/v1/connections/dataset/connect", async (req, res) =>
      res.json(await dataset.connect(req.body)),
    );
    app.post("/v1/connections/dataset/read", async (req, res) =>
      res.json(await dataset.read(req.body)),
    );
    app.post("/v1/connections/dataset/schema", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await dataset.schema());
    });
    app.post("/v1/connections/dataset/save", async (req, res) =>
      res.json(await dataset.save(req.body)),
    );
    app.post("/v1/connections/dataset/patch", async (req, res) =>
      res.json(await dataset.patch(req.body)),
    );
    app.post("/v1/connections/dataset/forget", async (req, res) => {
      z.strictObject({ confirmed: z.literal(true) }).parse(req.body);
      res.json(await dataset.forget());
    });
  }
  for (const [name, connector] of [
    ["crm", crm],
    ["autonote", autonote],
    ["roles", roles],
    ["mail", mail],
  ] as const) {
    app.get(`/v1/connections/${name}`, async (_req, res) => {
      res.json({
        available: !!connector,
        connection: connector ? await connector.status() : null,
      });
    });
    if (connector) {
      app.post(`/v1/connections/${name}/begin`, async (req, res) => {
        if (name === "roles" && roles) {
          const options = z
            .strictObject({ includePolicy: z.boolean().optional() })
            .parse(req.body);
          res.json(await roles.begin(options));
        } else {
          z.strictObject({}).parse(req.body);
          res.json(await connector.begin());
        }
      });
      app.post(`/v1/connections/${name}/finish`, async (req, res) => {
        const body = z
          .strictObject({
            id: z.uuid(),
            code: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .parse(req.body);
        res.json(await connector.finish(body.id, body.code));
      });
      app.post(`/v1/connections/${name}/disconnect`, async (req, res) => {
        z.strictObject({}).parse(req.body);
        if (name !== "roles") cancelSourceRun?.(name);
        await connector.disconnect();
        res.status(204).end();
      });
      app.delete(`/v1/connections/${name}/local`, async (req, res) => {
        if (req.header("X-Confirm-Delete") !== `local-${name}-credential`)
          throw new StoreError("INVALID_INPUT");
        if (name !== "roles") cancelSourceRun?.(name);
        await connector.forgetLocal();
        res.status(204).end();
      });
    }
  }
  if (roles) {
    app.post("/v1/connections/roles/policy", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await roles.readPolicy());
    });
    app.post("/v1/connections/roles/access", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await roles.read());
    });
  }
  app.get("/v1/connections/mail-send", async (_req, res) =>
    res.json(
      mailSend
        ? { available: true, ...(await mailSend.status()) }
        : { available: false },
    ),
  );
  if (mailSend) {
    app.post("/v1/connections/mail-send/prepare", async (req, res) =>
      res.json(await mailSend.prepare(req.body)),
    );
    app.post("/v1/connections/mail-send/reconnect", async (req, res) =>
      res.json(await mailSend.reconnect(req.body)),
    );
    app.post("/v1/connections/mail-send/finish", async (req, res) =>
      res.json(await mailSend.finish(req.body)),
    );
    app.post("/v1/connections/mail-send/review", async (req, res) =>
      res.json(await mailSend.prepareSend(req.body)),
    );
    app.post("/v1/connections/mail-send/confirm", async (req, res) =>
      res.json(await mailSend.confirm(req.body)),
    );
    app.post("/v1/connections/mail-send/cancel", (req, res) =>
      res.json(mailSend.cancelReview(req.body)),
    );
    app.post("/v1/connections/mail-send/reconcile", async (req, res) =>
      res.json(await mailSend.reconcile(req.body)),
    );
    app.get("/v1/connections/mail-send/history", (_req, res) =>
      res.json(mailSend.history()),
    );
    app.get("/v1/connections/mail-send/history/:operationId", (req, res) =>
      res.json(mailSend.record({ operationId: req.params.operationId })),
    );
    app.post("/v1/connections/mail-send/delete", async (req, res) =>
      res.json(await mailSend.remove(req.body)),
    );
    app.post("/v1/connections/mail-send/disconnect", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await mailSend.disconnect());
    });
    app.post("/v1/connections/mail-send/forget", async (req, res) => {
      z.strictObject({ confirmed: z.literal(true) }).parse(req.body);
      res.json(await mailSend.forgetLocal());
    });
  }
  app.get("/v1/connections/news", async (_req, res) => {
    res.json(
      news
        ? { available: true, ...(await news.status()) }
        : { available: false, connection: null },
    );
  });
  if (news) {
    if (news.publicationAvailable) {
      app.post("/v1/connections/news/publication/review", async (req, res) => {
        z.strictObject({}).parse(req.body);
        res.json(await news.reviewPublication());
      });
      app.post("/v1/connections/news/publication/confirm", async (req, res) =>
        res.json(await news.confirmPublication(req.body)),
      );
      app.post("/v1/connections/news/publication/cancel", (req, res) =>
        res.json(news.cancelPublication(req.body)),
      );
      app.post("/v1/connections/news/publication/reconcile", async (req, res) =>
        res.json(await news.reconcilePublication(req.body)),
      );
      app.get("/v1/connections/news/publication/history", (_req, res) =>
        res.json(news.publicationHistory()),
      );
      app.get(
        "/v1/connections/news/publication/history/:operationId",
        (req, res) =>
          res.json(
            news.publicationRecord({ operationId: req.params.operationId }),
          ),
      );
      app.post("/v1/connections/news/publication/delete", async (req, res) =>
        res.json(await news.deletePublication(req.body)),
      );
    }
    app.post("/v1/connections/news/review", async (req, res) =>
      res.json(await news.prepare(req.body)),
    );
    app.post("/v1/connections/news/confirm", async (req, res) =>
      res.json(await news.confirm(req.body)),
    );
    app.post("/v1/connections/news/cancel", async (req, res) => {
      z.strictObject({}).parse(req.body);
      await news.cancel();
      res.status(204).end();
    });
    app.post("/v1/connections/news/articles", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await news.read());
    });
    app.post("/v1/connections/news/preview", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await news.preview());
    });
    app.post("/v1/connections/news/curation/review", async (req, res) =>
      res.json(await news.reviewEdit(req.body)),
    );
    app.post("/v1/connections/news/curation/confirm", async (req, res) =>
      res.json(await news.confirmEdit(req.body)),
    );
    app.post("/v1/connections/news/forget", async (req, res) =>
      res.json(await news.forget(req.body)),
    );
  }
  const dependenciesCurrent = (id: string) =>
    localTaskDependencies(store, owner, id, memory);
  const requireDependencies = (id: string) => {
    if (!dependenciesCurrent(id)) throw new StoreError("NOT_FOUND");
  };
  const concealed = (task: Task) => {
    if (!dependenciesCurrent(task.id)) {
      let sourceLinked = false;
      const structured = localTaskDependencies(
        store,
        owner,
        task.id,
        memory,
        () => {
          sourceLinked = true;
          return true;
        },
      );
      const inspectSource = structured && sourceLinked;
      return {
        ...task,
        input: {
          ...task.input,
          prompt: inspectSource
            ? "Source-linked task. Open to check current access."
            : "Local reference unavailable",
          sourceRefs: [],
          memoryIds: [],
        },
        result: null,
        dependencyAccess: "unavailable" as const,
        ...(inspectSource
          ? {
              sourceBound: true,
              sourceApp: "memory",
              memoryExtraction: !!store.memoryExtractions.dependency(
                owner,
                task.id,
              ),
            }
          : {}),
      };
    }
    return task.input.sourceRefs.length
      ? {
          ...task,
          input: { ...task.input, sourceRefs: [] },
          result: null,
          sourceAccess: "unavailable",
          sourceBound: true,
          sourceApp: task.input.sourceRefs[0]?.app,
        }
      : task;
  };
  const projectionGuards = new WeakMap<Task, () => void>();
  const project = async (task: Task) => {
    try {
      const dependencyGuard = await taskDependencyGuard(
        store,
        owner,
        task.id,
        memory,
        sourceRouter,
      );
      const binding = store.sourceBinding(owner, task.id);
      if (task.input.sourceRefs.length && !binding) return concealed(task);
      const sourceCheck = binding
        ? await sourceRouter.commitGuard(binding)
        : () => {};
      const check = () => {
        dependencyGuard();
        sourceCheck();
      };
      check();
      const current = store.get(owner, task.id);
      if (current.revision !== task.revision) throw new StoreError("CONFLICT");
      const projected = binding
        ? {
            ...current,
            sourceAccess: "current",
            sourceBound: true,
            sourceApp: binding.authority.sourceApp,
          }
        : current;
      projectionGuards.set(projected, check);
      return projected;
    } catch {
      return concealed(store.get(owner, task.id));
    }
  };
  // Recheck after awaiting projection so local invalidation cannot land between
  // its resolved value and the response/export/review assembled by the handler.
  const finalProject = <T extends Task>(task: T) => {
    const current = store.get(owner, task.id);
    try {
      const check = projectionGuards.get(task);
      if (check) check();
      else requireDependencies(task.id);
      return current.revision !== task.revision ? concealed(current) : task;
    } catch {
      return concealed(current);
    }
  };
  const unavailable = (task: ReturnType<typeof concealed>) =>
    ("dependencyAccess" in task && task.dependencyAccess === "unavailable") ||
    ("sourceAccess" in task && task.sourceAccess === "unavailable");
  const concealMessage = (message: ReturnType<Store["message"]>) => ({
    ...message,
    input: { ...message.input, content: "Task reference unavailable" },
    taskAccess: "unavailable" as const,
  });
  const exportedMessage = (message: ReturnType<Store["message"]>) =>
    message.input.requestId &&
    unavailable(concealed(store.get(owner, message.input.requestId)))
      ? concealMessage(message)
      : message;
  const exportedConversationContent = (
    entry: ReturnType<Store["exportPrivateConversationContent"]>[number],
  ) => {
    try {
      const message = store.message(owner, entry.value.localMessageId);
      if (
        message.input.requestId &&
        unavailable(concealed(store.get(owner, message.input.requestId)))
      )
        throw new StoreError("NOT_FOUND");
      return entry;
    } catch {
      // The journal duplicates text and encrypted content. Hide the entire value
      // when its linked Inbox/task is unavailable, using the existing export policy.
      return {
        id: entry.id,
        revision: entry.revision,
        locked: entry.locked,
        contentAccess: "unavailable" as const,
      };
    }
  };
  if (sources) {
    app.post("/v1/connections/crm/records", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json({ items: await sources.choices() });
    });
    app.post("/v1/connections/crm/drafts", async (req, res) => {
      const body = z
        .strictObject({
          conversationId: z.uuid(),
          recordIds: z
            .array(z.uuid())
            .min(1)
            .max(100)
            .refine((ids) => new Set(ids).size === ids.length),
          prompt: z.string().min(1).max(32000),
          modelProfileId: z.string().min(1).max(128),
          allowQuestions: z.boolean().optional(),
          workflow: z.literal("crm-summary-v1").optional(),
          memorySelection: memorySelectionSchema.optional(),
        })
        .parse(req.body);
      store.profile(owner, body.modelProfileId);
      const checkMemories = await memorySelectionGuard(
        store,
        owner,
        memory,
        sourceRouter,
        body.memorySelection,
        "crm",
      );
      const task = await sources.create(
        store,
        {
          conversationId: body.conversationId,
          kind: body.workflow ? "summarize" : "draft",
          ...(body.workflow ? { workflow: body.workflow } : {}),
          prompt: body.prompt,
          modelProfileId: body.modelProfileId,
          ...(body.memorySelection
            ? { memorySelection: body.memorySelection }
            : {}),
          ...(body.allowQuestions === undefined
            ? {}
            : { allowQuestions: body.allowQuestions }),
          dependencies: [],
          priority: "normal",
          tags: [],
        },
        body.recordIds,
        req.header("Idempotency-Key") ?? "",
        checkMemories,
      );
      res.status(202).json(concealed(task));
    });
  }
  if (mail) {
    app.post("/v1/connections/mail/selection", async (req, res) => {
      z.strictObject({}).parse(req.body);
      // Selection display reads metadata only; body scope is never exercised implicitly.
      const source = await mail.read("metadata");
      res.json({
        mailbox: source.mailbox,
        folder: source.folder,
        scopes: source.scopes,
        expiresAt: source.expiresAt,
        message: source.message,
      });
    });
  }
  if (mailSources) {
    app.post("/v1/connections/mail/drafts", async (req, res) => {
      const body = z
        .strictObject({
          conversationId: z.uuid(),
          kind: z.enum(["summarize", "draft"]),
          content: z.enum(["metadata", "plain", "attachment-text"]),
          prompt: z.string().min(1).max(32000),
          modelProfileId: z.string().min(1).max(128),
          allowQuestions: z.boolean().optional(),
          memorySelection: memorySelectionSchema.optional(),
        })
        .parse(req.body);
      store.profile(owner, body.modelProfileId);
      const checkMemories = await memorySelectionGuard(
        store,
        owner,
        memory,
        sourceRouter,
        body.memorySelection,
        "mail",
      );
      const task = await mailSources.create(
        store,
        {
          conversationId: body.conversationId,
          kind: body.kind,
          prompt: body.prompt,
          modelProfileId: body.modelProfileId,
          ...(body.memorySelection
            ? { memorySelection: body.memorySelection }
            : {}),
          ...(body.allowQuestions === undefined
            ? {}
            : { allowQuestions: body.allowQuestions }),
          dependencies: [],
          priority: "normal",
          tags: [],
        },
        body.content,
        req.header("Idempotency-Key") ?? "",
        checkMemories,
      );
      res.status(202).json(concealed(task));
    });
  }
  app.get("/v1/connections/autonote-approval", async (_req, res) =>
    res.json({
      available: !!autonoteApproval,
      connection: autonoteApproval ? await autonoteApproval.status() : null,
    }),
  );
  if (autonoteApproval) {
    for (const action of ["begin", "cancel"] as const) {
      app.post(
        `/v1/connections/autonote-approval/${action}`,
        async (req, res) => {
          z.strictObject({}).parse(req.body);
          res.json((await autonoteApproval[action]()) ?? { ok: true });
        },
      );
    }
    app.post("/v1/connections/autonote-approval/finish", async (req, res) => {
      const body = z
        .strictObject({
          id: z.uuid(),
          code: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .parse(req.body);
      res.json(await autonoteApproval.finish(body.id, body.code));
    });
    app.delete("/v1/connections/autonote-approval/local", async (req, res) => {
      if (
        req.header("X-Confirm-Delete") !== "local-autonote-approval-credential"
      )
        throw new StoreError("INVALID_INPUT");
      await autonoteApproval.forgetLocal();
      res.status(204).end();
    });
  }
  if (autonoteSources) {
    app.post("/v1/connections/autonote/meetings", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json({ items: await autonoteSources.choices() });
    });
    app.post("/v1/connections/autonote/drafts", async (req, res) => {
      const body = z
        .strictObject({
          conversationId: z.uuid(),
          meetingId: z.uuid(),
          prompt: z.string().min(1).max(32000),
          modelProfileId: z.string().min(1).max(128),
          allowQuestions: z.boolean().optional(),
          memorySelection: memorySelectionSchema.optional(),
        })
        .parse(req.body);
      store.profile(owner, body.modelProfileId);
      const checkMemories = await memorySelectionGuard(
        store,
        owner,
        memory,
        sourceRouter,
        body.memorySelection,
        "autonote",
      );
      const task = await autonoteSources.create(
        store,
        {
          conversationId: body.conversationId,
          kind: "summarize",
          prompt: body.prompt,
          modelProfileId: body.modelProfileId,
          ...(body.memorySelection
            ? { memorySelection: body.memorySelection }
            : {}),
          ...(body.allowQuestions === undefined
            ? {}
            : { allowQuestions: body.allowQuestions }),
          dependencies: [],
          priority: "normal",
          tags: [],
        },
        body.meetingId,
        req.header("Idempotency-Key") ?? "",
        checkMemories,
      );
      res.status(202).json(concealed(task));
    });
  }
  if (publications) {
    // Receipt metadata is available for reconciliation even when current source content is hidden.
    const summary = (
      item: import("../../modules/storage/store.js").Publication,
    ) => ({
      id: item.id,
      state: item.state,
      prepared: item.prepared
        ? {
            expiresAt: item.prepared.expiresAt,
            reviewUrl:
              "https://crm.bittrees.org/connect/ai?review=" +
              item.prepared.reviewId,
          }
        : null,
      receipt: item.receipt,
    });
    app.get("/v1/requests/:id/publications", (req, res) => {
      res.json({
        items: store.publications(owner, req.params.id).map(summary),
      });
    });
    app.post("/v1/requests/:id/write-permission", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(await publications.permission(req.params.id));
    });
    app.post("/v1/requests/:id/publications", async (req, res) => {
      res
        .status(201)
        .json(summary(await publications.reserve(req.params.id, req.body)));
    });
    app.post("/v1/publications/:id/prepare", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(summary(await publications.prepare(req.params.id)));
    });
    app.post("/v1/publications/:id/publish", async (req, res) => {
      z.strictObject({}).parse(req.body);
      res.json(summary(await publications.publish(req.params.id)));
    });
  }
  if (autoReviews) {
    const summary = (
      item: import("../../modules/storage/store.js").AutoNoteReview,
    ) => ({
      id: item.id,
      state: item.state,
      review: item.response
        ? {
            expiresAt: item.response.expiresAt,
            reviewUrl:
              "https://autonote.bittrees.org/connect/ai?review=" +
              item.response.reviewId,
          }
        : null,
      receipt: item.response?.receipt ?? null,
      approvalAvailable: !!autonoteApproval,
      approvalAttempt: item.approvalAttempt ?? null,
    });
    if (autonoteApproval) {
      app.post("/v1/autonote-reviews/:id/approval-review", async (req, res) => {
        z.strictObject({}).parse(req.body);
        res.json(await autoReviews.reviewApproval(req.params.id));
      });
      app.post("/v1/autonote-reviews/:id/approval-cancel", (req, res) => {
        z.strictObject({}).parse(req.body);
        store.autoNoteReview(owner, req.params.id);
        res.json(autoReviews.cancelApproval(req.params.id));
      });
      app.post("/v1/autonote-reviews/:id/approve", async (req, res) => {
        res.json(summary(await autoReviews.approve(req.params.id, req.body)));
      });
    }
    app.get("/v1/requests/:id/autonote-reviews", (req, res) =>
      res.json({
        items: store.autoNoteReviews(owner, req.params.id).map(summary),
      }),
    );
    app.post("/v1/requests/:id/autonote-reviews", async (req, res) =>
      res
        .status(201)
        .json(summary(await autoReviews.reserve(req.params.id, req.body))),
    );
    app.get("/v1/autonote-reviews/:id/content", async (req, res) => {
      const item = store.autoNoteReview(owner, req.params.id),
        binding = store.sourceBinding(owner, item.taskId);
      if (!binding) throw new ConnectorError("SOURCE_DENIED");
      await autonoteSources!.validate(binding);
      res.json({ proposal: item.proposal });
    });
    for (const action of ["prepare", "reconcile"] as const)
      app.post(`/v1/autonote-reviews/:id/${action}`, async (req, res) => {
        z.strictObject({}).parse(req.body);
        res.json(summary(await autoReviews[action](req.params.id)));
      });
  }
  app.post("/v1/requests/:id/mail-evidence", async (req, res) => {
    res.json(
      await readMailEvidence(
        store,
        owner,
        mailSources,
        req.params.id,
        req.body,
      ),
    );
  });
  app.get("/v1/requests/:id/export", async (req, res) => {
    const task = finalProject(await project(store.get(owner, req.params.id)));
    if (unavailable(task)) throw new ConnectorError("SOURCE_DENIED");
    res.json({
      task,
      runs: store.runHistory(owner, req.params.id),
      publications: store.publications(owner, req.params.id),
      autonoteReviews: store.autoNoteReviews(owner, req.params.id),
      qualityReview: store.taskFeedback.exportTask(owner, req.params.id),
    });
  });
  app.get("/v1/templates", (_req, res) =>
    res.json({ items: store.templates(owner) }),
  );
  app.put("/v1/templates", (req, res) =>
    res.json(store.saveTemplate(owner, req.body)),
  );
  app.delete("/v1/templates/:id", (req, res) => {
    store.deleteTemplate(owner, req.params.id, req.body);
    res.status(204).end();
  });
  app.post("/v1/templates/:id/run", (req, res) =>
    res.status(202).json(store.runTemplate(owner, req.params.id, req.body)),
  );
  app.post("/v1/requests", (req, res) => {
    const body = requestSchema.parse(req.body);
    // Source authority is constructed only through the dedicated trusted adapter.
    if (body.sourceRefs.length)
      return res
        .status(403)
        .json({ error: "FORBIDDEN", correlationId: res.locals.correlationId });
    if (body.memoryIds?.length && !memory)
      throw new StoreError("INVALID_INPUT");
    res
      .status(202)
      .json(store.create(owner, body, req.header("Idempotency-Key") ?? ""));
  });
  app.get("/v1/requests", (_req, res) =>
    res.json({ items: store.list(owner).map(concealed) }),
  );
  app.get("/v1/requests/:id", async (req, res) =>
    res.json(finalProject(await project(store.get(owner, req.params.id)))),
  );
  const checkFeedbackAccess = async (id: string, destination?: string) => {
    const initial = store.get(owner, id),
      binding = store.sourceBinding(owner, id);
    const dependencies = await taskDependencyGuard(
      store,
      owner,
      id,
      memory,
      sourceRouter,
      undefined,
      undefined,
      destination,
    );
    if (initial.input.sourceRefs.length && !binding)
      throw new ConnectorError("SOURCE_DENIED");
    const sourceCheck = binding
      ? await sourceRouter.commitGuard(binding)
      : () => {};
    const check = () => {
      dependencies();
      sourceCheck();
      if (store.get(owner, id).revision !== initial.revision)
        throw new StoreError("CONFLICT");
    };
    check();
    return check;
  };
  const taskQuestion = (messageId: string) => {
    const message = store.message(owner, messageId),
      id = message.input.requestId;
    if (!id) throw new StoreError("NOT_FOUND");
    const task = store.get(owner, id),
      wait = store
        .inputWaitHistory(owner, id)
        .find((w) => w.questionId === messageId);
    if (!wait) throw new StoreError("NOT_FOUND");
    return { message, task, wait };
  };
  app.get("/v1/messages/:id/task-question", async (req, res) => {
    const before = taskQuestion(req.params.id);
    const check = await checkFeedbackAccess(before.task.id);
    check();
    const { message, task, wait } = taskQuestion(req.params.id);
    if (before.task.revision !== task.revision)
      throw new StoreError("CONFLICT");
    res.json(
      taskQuestionViewSchema.parse({
        taskId: task.id,
        questionId: message.id,
        revision: task.revision,
        inboxId: message.input.recipientInboxId,
        conversationId: message.input.conversationId,
        status: task.status,
        question: message.input.content,
        deadline: wait.deadline,
        replyId: wait.replyId,
        canAnswer:
          !wait.replyId &&
          ["awaiting_input", "paused"].includes(task.status) &&
          Date.now() >= message.createdAt &&
          Date.now() < wait.deadline,
      }),
    );
  });
  app.post("/v1/messages/:id/task-answer", async (req, res) => {
    const { confirmed: _confirmed, ...body } = taskAnswerInputSchema.parse(
      req.body,
    );
    const key = z.uuid().parse(req.header("Idempotency-Key"));
    if (body.questionId !== req.params.id) throw new StoreError("CONFLICT");
    const { task } = taskQuestion(req.params.id);
    const check = await conversationTaskAccess(
      store,
      owner,
      sourceRouter,
      memory,
    )(task.id);
    const answer = store.answerInput(owner, task.id, body, key, check);
    res.json(
      taskAnswerReceiptSchema.parse({
        taskId: task.id,
        questionId: body.questionId,
        replyId: answer.reply.id,
        revision: answer.task.revision,
        status: answer.task.status,
        duplicate: answer.duplicate,
      }),
    );
  });
  app.get("/v1/requests/:id/quality-review", async (req, res) => {
    const check = await checkFeedbackAccess(req.params.id);
    check();
    res.json(store.taskFeedback.read(owner, req.params.id));
  });
  app.put("/v1/requests/:id/quality-review", async (req, res) => {
    const check = await checkFeedbackAccess(req.params.id);
    check();
    res.json(store.taskFeedback.save(owner, req.params.id, req.body));
  });
  app.post("/v1/requests/:id/commands", async (req, res) => {
    const task = store.command(owner, req.params.id, req.body);
    if (task.status === "cancelled" || task.status === "paused")
      cancelRun?.(task.id);
    res.json(finalProject(await project(task)));
  });
  app.get("/v1/requests/:id/runs", async (req, res) => {
    const task = finalProject(await project(store.get(owner, req.params.id)));
    res.json({
      items: unavailable(task) ? [] : store.runHistory(owner, req.params.id),
    });
  });
  app.post("/v1/requests/:id/model", async (req, res) => {
    const body = z
      .strictObject({
        profileId: z.string(),
        expectedRevision: z.number().int().positive(),
      })
      .parse(req.body);
    const task = store.switchModel(
      owner,
      req.params.id,
      body.profileId,
      body.expectedRevision,
    );
    cancelRun?.(task.id);
    res.json(finalProject(await project(task)));
  });
  app.get("/v1/models", async (_req, res) => {
    if (!runtime) throw new ModelError("MODEL_UNAVAILABLE");
    res.json({ items: await runtime.listModels() });
  });
  app.get("/v1/profiles", (_req, res) =>
    res.json({
      items: store.profiles(owner),
      defaultProfile: store.defaultProfile(owner),
    }),
  );
  app.post("/v1/profiles", async (req, res) => {
    if (!runtime) throw new ModelError("MODEL_UNAVAILABLE");
    const pinned = await runtime.pin(req.body);
    res.status(201).json(store.addProfile(owner, pinned.profile));
  });
  app.put("/v1/profiles/default", (req, res) => {
    const body = z.strictObject({ profileId: z.string() }).parse(req.body);
    store.setDefaultProfile(owner, body.profileId);
    res.status(204).end();
  });
  if (memory) {
    app.post("/v1/requests/:id/memory-suggestions", async (req, res) => {
      // Extraction runs as a local task, so inherited memories must permit local use.
      const check = await checkFeedbackAccess(req.params.id, "local");
      res
        .status(201)
        .json(
          store.memoryExtractions.create(owner, req.params.id, req.body, check),
        );
    });
    app.get("/v1/requests/:id/memory-suggestions", async (req, res) => {
      const check = await checkFeedbackAccess(req.params.id);
      res.json(store.memoryExtractions.review(owner, req.params.id, check));
    });
    app.post("/v1/requests/:id/memory-suggestions/save", async (req, res) => {
      const check = await checkFeedbackAccess(req.params.id);
      const body = z
        .strictObject({
          expectedRevision: z.number().int().positive(),
          index: z.number().int().min(0).max(7),
          confirmed: z.literal(true),
        })
        .parse(req.body);
      const review = store.memoryExtractions.review(
        owner,
        req.params.id,
        check,
      );
      const selected = review.candidates[body.index];
      if (review.revision !== body.expectedRevision || !selected)
        throw new StoreError("CONFLICT");
      const item = await memory.add(
        owner,
        {
          type: selected.type,
          text: selected.text,
          origin: "model",
          sources: [
            {
              app: "local",
              tenantId: owner.tenantId,
              resourceId: review.parentId,
              revision: String(review.parentRevision),
            },
          ],
        },
        () => {
          check();
          const current = store.memoryExtractions.review(
            owner,
            req.params.id,
            check,
          );
          if (JSON.stringify(current) !== JSON.stringify(review))
            throw new StoreError("CONFLICT");
        },
      );
      res.status(201).json(item);
    });
    app.get("/v1/memories", async (_req, res) =>
      res.json({ items: await memory.export(owner) }),
    );
    app.post("/v1/memories/search", async (req, res) => {
      const body = z
        .strictObject({ query: z.string().max(512) })
        .parse(req.body);
      res.json({ items: await memory.search(owner, body.query) });
    });
    app.post("/v1/requests/:id/memories", async (req, res) => {
      const body = z
        .strictObject({
          text: z.string().min(1).max(16000),
          expectedRevision: z.number().int().positive().optional(),
          type: z.enum([
            "preference",
            "fact",
            "decision",
            "outcome",
            "procedure",
          ]),
        })
        .parse(req.body);
      const check = await checkFeedbackAccess(req.params.id);
      const task = store.get(owner, req.params.id);
      if (
        (store.sourceBinding(owner, task.id) ||
          body.expectedRevision !== undefined) &&
        body.expectedRevision !== task.revision
      )
        throw new StoreError("CONFLICT");
      if (task.status !== "completed") throw new StoreError("CONFLICT");
      res.status(201).json(
        await memory.add(
          owner,
          {
            text: body.text,
            type: body.type,
            origin: "user",
            sources: [
              {
                app: "local",
                tenantId: owner.tenantId,
                resourceId: task.id,
                revision: String(task.revision),
              },
            ],
          },
          check,
        ),
      );
    });
    app.patch("/v1/memories/:id", async (req, res) => {
      const body = z
        .strictObject({
          revision: z.number().int().positive(),
          approve: z.boolean().optional(),
          text: z.string().min(1).max(16000).optional(),
          pinned: z.boolean().optional(),
          useApps: memoryUseAppsSchema.optional(),
          scopeConfirmed: z.literal(true).optional(),
        })
        .parse(req.body);
      const { revision, ...change } = body;
      res.json(await memory.review(owner, req.params.id, revision, change));
    });
    app.delete("/v1/memories/:id", (req, res) => {
      memory.forget(owner, req.params.id);
      res.status(204).end();
    });
    app.post("/v1/memories/:id/feedback", async (req, res) => {
      const body = z
        .strictObject({
          id: z.string(),
          revision: z.number().int().positive(),
          outcome: z.enum(["accepted", "edited", "rejected"]),
        })
        .parse(req.body);
      await memory.feedback(
        owner,
        req.params.id,
        body.id,
        body.outcome,
        body.revision,
      );
      res.status(204).end();
    });
    app.delete("/v1/memories", (req, res) => {
      if (req.header("X-Confirm-Delete") !== "all-local-memory")
        throw new StoreError("INVALID_INPUT");
      memory.deleteAll(owner);
      res.status(204).end();
    });
  }
  app.get("/v1/events", (req, res) => {
    const after = Number(req.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new StoreError("INVALID_INPUT");
    res.json({ items: store.events(owner, after) });
  });

  app.get("/v1/inboxes", (_req, res) =>
    res.json({ items: store.inboxes(owner) }),
  );
  app.post("/v1/inboxes/personal", (_req, res) =>
    res.status(201).json(
      store.createInbox(owner, {
        id: "personal",
        tenantId: owner.tenantId,
        ownerId: owner.userId,
        ownerType: "user",
        memberUserIds: [owner.userId],
      }),
    ),
  );
  app.get("/v1/inboxes/:id/conversations", (req, res) => {
    if (req.query.cursor !== undefined && typeof req.query.cursor !== "string")
      throw new StoreError("INVALID_INPUT");
    res.json(
      store.inboxConversationPage(
        owner,
        req.params.id,
        req.query.cursor,
        (message) => exportedMessage(message).input.content.slice(0, 100),
      ),
    );
  });
  app.post("/v1/inboxes", (req, res) =>
    res.status(201).json(store.createInbox(owner, req.body)),
  );
  app.post("/v1/messages", (req, res) =>
    res
      .status(201)
      .json(
        store.appendMessage(
          owner,
          req.body,
          req.header("Idempotency-Key") ?? "",
        ),
      ),
  );
  app.get("/v1/messages", async (req, res) => {
    const after = Number(req.query.after ?? 0);
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      typeof req.query.inboxId !== "string" ||
      typeof req.query.conversationId !== "string"
    )
      throw new StoreError("INVALID_INPUT");
    const taskToken = store.changeToken(),
      memoryToken = memory?.changeToken();
    const messages = store.messages(
      owner,
      req.query.inboxId,
      req.query.conversationId,
      after,
    );
    const references = new Map<string, Awaited<ReturnType<typeof project>>>();
    for (const message of messages) {
      const id = message.input.requestId;
      if (id && !references.has(id))
        references.set(id, await project(store.get(owner, id)));
    }
    const items = messages.map((message) =>
      message.input.requestId &&
      unavailable(finalProject(references.get(message.input.requestId)!))
        ? concealMessage(message)
        : message,
    );
    if (
      taskToken !== store.changeToken() ||
      memoryToken !== memory?.changeToken()
    )
      throw new StoreError("CONFLICT");
    res.json({ items });
  });
  app.get("/v1/messages/:id", async (req, res) => {
    const taskToken = store.changeToken(),
      memoryToken = memory?.changeToken();
    const message = store.message(owner, req.params.id);
    if (
      message.input.requestId &&
      unavailable(
        finalProject(await project(store.get(owner, message.input.requestId))),
      )
    )
      throw new ConnectorError("SOURCE_DENIED");
    if (
      taskToken !== store.changeToken() ||
      memoryToken !== memory?.changeToken()
    )
      throw new StoreError("CONFLICT");
    res.json(message);
  });
  app.post("/v1/messages/:id/receipts", (req, res) => {
    const kind = req.body?.kind;
    if (!["delivered", "read", "acknowledged"].includes(kind))
      throw new StoreError("INVALID_INPUT");
    store.receipt(owner, req.params.id, kind);
    res.status(204).end();
  });
  app.get("/v1/checkins", (_req, res) =>
    res.json({ items: store.checkins(owner) }),
  );
  app.get("/v1/recovery-copies", async (req, res) => {
    if (!retainedCopies) throw new StoreError("NOT_FOUND");
    const { after } = z
      .strictObject({ after: z.string().regex(contentIdPattern).optional() })
      .parse(req.query);
    res.json(await retainedCopies.list(after));
  });
  app.post("/v1/recovery-copies/delete", async (req, res) => {
    if (!retainedCopies) throw new StoreError("NOT_FOUND");
    const body = z
      .strictObject({
        id: z.string().regex(contentIdPattern),
        review: z.string().regex(/^[a-f0-9]{64}$/),
        confirmed: z.literal(true),
      })
      .parse(req.body);
    res.json(await retainedCopies.remove(body.id, body.review));
  });
  app.post("/v1/backup", async (req, res) => {
    z.strictObject({ confirmed: z.literal(true) }).parse(req.body);
    if (!backupDownload) throw new StoreError("NOT_FOUND");
    if (privateKeys?.busy) throw new StoreError("CONFLICT");
    const bytes = await backupDownload();
    res.set(
      "Content-Disposition",
      'attachment; filename="bittrees-ai-content.aib"',
    );
    res.type("application/octet-stream").send(bytes);
  });
  app.get("/v1/export", async (_req, res) => {
    const taskToken = store.changeToken(),
      memoryToken = memory?.changeToken();
    const memories = memory ? await memory.export(owner) : [];
    const payload = {
      tasks: store.export(owner).map(concealed),
      messages: store.exportMessages(owner).map(exportedMessage),
      inputWaits: store.exportInputWaits(owner),
      remoteControls: store.exportRemoteControls(owner),
      remoteResumes: {
        permissions: store.remoteResumes.history(owner),
        receipts: store.remoteResumes.receipts(owner),
      },
      privateRelayCredentials: store.exportPrivateRelayCredentials(owner),
      privateTaskConsent: store.exportPrivateTaskConsent(owner),
      privateConversationConsent: store.exportPrivateConversationConsent(owner),
      privateResumeConsent: store.exportPrivateResumeConsent(owner),
      privateResumeDelivery: store.exportPrivateResumeDelivery(owner),
      privateResumeOffers: store.exportPrivateResumeOffers(owner),
      privateConversationOffers: store.exportPrivateConversationOffers(owner),
      privateConversationContent: store
        .exportPrivateConversationContent(owner)
        .map(exportedConversationContent),
      privateIncomingReplay: store.exportPrivateIncomingReplay(owner),
      privatePeerChecks: store.exportPrivatePeerChecks(owner),
      privatePeerTrust: store.exportPrivatePeerTrust(owner),
      privateEndpointKeys: store.exportPrivateEndpointKeys(owner),
      privateTaskReceipts: store.exportPrivateTaskReceipts(owner),
      privateTaskOutbox: store.exportPrivateTaskOutbox(owner),
      privateTaskResponses: store.exportPrivateTaskResponses(owner),
      newsPublications: store.newsPublications.list(owner),
      mailSends: store.mailSends.list(owner),
      templates: store.templates(owner),
      remoteTemplates: store.remoteTemplates.export(owner),
      memoryExtractions: store.memoryExtractions
        .export(owner)
        .filter((item) => dependenciesCurrent(item.taskId)),
      qualityReviews: store.taskFeedback
        .exportLocal(owner)
        .filter((item) => dependenciesCurrent(item.taskId)),
      profiles: store.profiles(owner),
      defaultProfile: store.defaultProfile(owner),
      memories,
    };
    if (
      taskToken !== store.changeToken() ||
      memoryToken !== memory?.changeToken()
    )
      throw new StoreError("CONFLICT");
    res.json(payload);
  });
  app.delete("/v1/data", async (req, res) => {
    if (req.header("X-Confirm-Delete") !== "all-local-task-data")
      throw new StoreError("INVALID_INPUT");
    await receivingPaused(async () => {
      if (
        mailSend?.busy ||
        news?.publicationBusy ||
        publications?.busy ||
        autoReviews?.busy ||
        remote?.running ||
        privateKeys?.busy ||
        privateRelay?.busy
      )
        throw new StoreError("CONFLICT");
      privateKeys?.invalidate();
      privateRelay?.invalidate();
      const relayState = store.exportPrivateRelayCredentials(owner);
      if (relayState.items.length) {
        if (!privateRelay) throw new StoreError("CONFLICT");
        await privateRelay.clearAll();
      }
      const keyState = store.exportPrivateEndpointKeys(owner);
      if (
        keyState.slots.some((v) => v.state !== "deleted") ||
        keyState.pendingKeyDeletionCount
      ) {
        if (privateKeys) await privateKeys.clearAll();
        else if (privateKeyCleanup) await privateKeyCleanup();
        else throw new StoreError("CONFLICT");
        const remaining = store.exportPrivateEndpointKeys(owner);
        if (
          remaining.slots.some((v) => v.state !== "deleted") ||
          remaining.pendingKeyDeletionCount
        )
          throw new StoreError("CONFLICT");
      }
      const remove = () => {
        store.deleteAll(owner, () => {
          if (mailSend?.busy) throw new StoreError("CONFLICT");
          mailSend?.invalidateReview();
          news?.invalidatePublicationReview();
          // Remote journal cleanup may await storage. Fence another connection's
          // new key selection at the actual deletion commit, under a write lock.
          const relayRecords = store.exportPrivateRelayCredentials(owner);
          if (relayRecords.items.some((r) => r.phase !== "deleted"))
            throw new StoreError("CONFLICT");
          const currentKeys = store.exportPrivateEndpointKeys(owner);
          if (
            currentKeys.slots.some((v) => v.state !== "deleted") ||
            currentKeys.pendingKeyDeletionCount
          )
            throw new StoreError("CONFLICT");
          memory?.deleteAll(owner);
        });
      };
      if (remote) await remote.clearTaskData(remove);
      else remove();
    });
    res.status(204).end();
  });
  app.use((_req, res) =>
    res
      .status(404)
      .json({ error: "NOT_FOUND", correlationId: res.locals.correlationId }),
  );
  const errors: ErrorRequestHandler = (err, _req, res, _next) => {
    const code =
      err?.type === "entity.too.large"
        ? "PAYLOAD_TOO_LARGE"
        : err instanceof RoleRoutingError ||
            err instanceof VendorHoldConflict ||
            err instanceof CompanionRelayError ||
            err instanceof PrivatePeerCheckError ||
            err instanceof PrivateTaskError ||
            err instanceof PrivateResponseError ||
            err instanceof PrivateConsentError ||
            err instanceof PrivateConversationConsentError ||
            err instanceof PrivateResumeConsentError ||
            err instanceof PrivateResumeDeliveryError ||
            err instanceof ConversationOfferError ||
            err instanceof ResumeOfferError ||
            err instanceof ApprovalOutboxError ||
            err instanceof AutoNotePeerApprovalError ||
            err instanceof AutoNoteDecisionError ||
            err instanceof ConversationContentError ||
            err instanceof PrivateKeyError ||
            err instanceof PrivateKeyLifecycleError ||
            err instanceof RemoteClientError ||
            err instanceof ImportError ||
            err instanceof MemoryCandidateError ||
            err instanceof StoreError ||
            err instanceof ModelError ||
            err instanceof ConnectorError
          ? err.code
          : err instanceof ZodError || err instanceof SyntaxError
            ? "INVALID_INPUT"
            : "INTERNAL";
    const status =
      code === "SOURCE_RATE_LIMITED"
        ? 429
        : code === "PAYLOAD_TOO_LARGE"
          ? 413
          : code === "MODEL_UNAVAILABLE" ||
              ((err instanceof CompanionRelayError ||
                err instanceof PrivateKeyError ||
                err instanceof PrivateKeyLifecycleError ||
                err instanceof ConversationOfferError ||
                err instanceof ResumeOfferError ||
                err instanceof ApprovalOutboxError ||
                err instanceof AutoNotePeerApprovalError ||
                err instanceof AutoNoteDecisionError ||
                err instanceof ConversationContentError ||
                err instanceof PrivateResumeConsentError ||
                err instanceof PrivateResumeDeliveryError) &&
                code === "STORAGE_UNAVAILABLE")
            ? 503
            : code === "NOT_FOUND"
              ? 404
              : code === "CONFLICT" ||
                  code === "STALE_CLAIM" ||
                  code === "PARENT_PENDING"
                ? 409
                : code === "INTERNAL"
                  ? 500
                  : 400;
    // Do not echo parser errors, submitted content, headers or secrets into responses/logs.
    res
      .status(status)
      .json({ error: code, correlationId: res.locals.correlationId });
  };
  app.use(errors);
  return app;
}
