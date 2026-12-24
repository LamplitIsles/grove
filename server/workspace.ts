import { sessionChangeSchema, type SessionChange } from "../src/queue-contract";
import { Timeline, nativeImageRefs } from "./timeline";
import { log } from "./log";
import { memberDelivery } from "./browser-presentation";
import { codexMessageKind } from "./message-kind";
import {
  associate,
  questionEntry,
  recentWindow,
  readingPage,
  nativeBody,
  nativeMessage,
  deliveryMetadata,
  type HistoryReadBudget,
} from "./conversation-reading";
import { ImageStore, prepareNativeMedia } from "./images";
import { AttachmentStore, attachmentManifestSchema } from "./attachments";
import {
  DirectoryBranches,
  readDirectoryBranch,
  type BranchReader,
} from "./directory-branches";
import type { MessageImage, MessageFile } from "../src/contracts";
import { WorkspaceStore } from "./workspace-store";
import {
  encodeFence,
  envelopeHash,
  parseFence,
  retryTokenHash,
  submissionOwner,
  type SubmissionEnvelope,
} from "./submission-admission";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type {
  Agent,
  Answer,
  ConfigFilesStatus,
  Delivery,
  Detail,
  MemberPresetsStatus,
  Project,
  Settings,
  Snapshot,
  HistorySession,
  Message,
  ReviewTarget,
  InstanceSessionReason,
  InstanceGlobalReason,
  InstanceStatus,
} from "../src/contracts";
import type {
  Runtime,
  RuntimeAgent,
  RuntimeDelivery,
  RuntimeEvent,
  RuntimeHandle,
} from "./runtime";
import { sameDirectory } from "./directory";
import {
  environmentId,
  parseProjectReference,
  projectDirectoryKey,
} from "../src/project-identity";
import type { ProjectEnvironments } from "./project-environments";
import { DeliveryRejected, RequestRefused, StaleTurn } from "./runtime";
import { z } from "zod";
import { roleTools, toolDefinitions, sessionTitle } from "./tools";
import { callWebTool } from "./web-tools";
import {
  currentMemberPreset as resolveMemberPreset,
  memberPresetsStatus as readMemberPresetsStatus,
  selectMemberPreset as writeMemberPresetSelection,
  type MemberModelChoice,
} from "./member-presets";
import { listConfigFiles, type ConfigFileLocations } from "./config-files";
import { sessions, type QueueChange } from "./schema";
export const LIVE_BODY_LIMIT_BYTES = 128 * 1024 * 1024;
type ProvisionalWatch = {
  agentId: string;
  operations: Set<string>;
  observed: Set<string>;
  invalidated: boolean;
  stop(): void;
  invalidate(): void;
};

function reviewTargetText(target: ReviewTarget) {
  return `${target.profile} · spec ${target.spec} · fixed point ${target.fixedPoint} → reviewed HEAD ${target.reviewedHead}`;
}

function recoveryCount(a: RuntimeAgent, audience: "browser" | "all") {
  let count = 0;
  for (const d of a.deliveries) {
    if (d.mode === "follow_up" || d.status === "sent") continue;
    if (audience === "browser" && a.role === "orc" && memberDelivery(d))
      continue;
    count++;
  }
  return count;
}

function pendingFollowUp(d: Delivery) {
  return (
    d.mode === "follow_up" && d.status !== "sent" && d.status !== "cancelled"
  );
}

// These cancelled rows were never admitted; ordinary cancellations have no error.
const followUpRejections = {
  "follow-up-rejected:v1:full": "Follow-up queue is full",
  "follow-up-rejected:v1:stopping":
    "Wait for the observed turn outcome before queueing",
} as const;
type FollowUpRejection = keyof typeof followUpRejections;
export class FollowUpRejected extends Error {}
function followUpRejection(error?: string): string | undefined {
  return error && Object.hasOwn(followUpRejections, error)
    ? followUpRejections[error as FollowUpRejection]
    : undefined;
}

function localCodex(a: RuntimeAgent) {
  return (
    (a.backend ?? "codex") === "codex" && environmentId(a.project) === "local"
  );
}
function uncertainExecution(d: RuntimeDelivery) {
  return (
    (d.status === "sending" || d.status === "uncertain") &&
    (!d.steerEvidence?.terminalObserved ||
      d.steerEvidence.attemptId !== (d.attemptId ?? d.id))
  );
}
/**
 * An unknown answer batch whose questions all carry a later confirmed answer.
 * The batch's own outcome stays unknown and is retained as such; only its
 * effect on the questions is superseded, so it no longer keeps the tree open.
 */
function answeredUnknownAnswer(a: RuntimeAgent, d: RuntimeDelivery) {
  return (
    d.status === "uncertain" &&
    d.source === "question" &&
    d.questionIds.length > 0 &&
    d.questionIds.every(
      (id) => a.questions.find((q) => q.id === id)?.state === "answered",
    )
  );
}
const interruptedWork = "Previous work was interrupted.";

function followUpInspectionCandidate(a: RuntimeAgent) {
  return a.deliveries.find(
    (d) =>
      d.mode === "follow_up" &&
      d.status === "sent" &&
      !(
        !a.followUpPaused &&
        a.state === "working" &&
        !!a.turnId &&
        a.turnId === d.turnId
      ) &&
      ((d.followUpEvidence &&
        d.followUpEvidence.turnId === d.turnId &&
        !d.followUpEvidence.terminalObserved) ||
        (!d.followUpEvidence && !!a.turnId && d.turnId === a.turnId)),
  );
}

function queueFollowUps(a: RuntimeAgent) {
  const inspection = followUpInspectionCandidate(a);
  return a.deliveries.filter(
    (d) =>
      d.mode === "follow_up" &&
      (!["sent", "cancelled"].includes(d.status) || d === inspection),
  );
}

function unresolvedQueueDelivery(d: RuntimeDelivery) {
  return (
    (d.source === "user" || d.source === "question") &&
    (["uncertain", "sending", "queued"].includes(d.status) ||
      (d.mode === "follow_up" && d.status === "failed"))
  );
}

function queueCanContinue(a: RuntimeAgent, claimedId?: string) {
  return (
    a.role === "orc" &&
    !a.closed &&
    ["idle", "error"].includes(a.state) &&
    !a.turnId &&
    a.turnEnded === true &&
    !a.execution?.retrying &&
    !a.closeRequest &&
    a.stop?.status !== "pending" &&
    a.stop?.status !== "unknown" &&
    !a.deliveries.some(
      (d) => d.id !== claimedId && unresolvedQueueDelivery(d),
    ) &&
    !followUpInspectionCandidate(a)
  );
}

type State = {
  agents: RuntimeAgent[];
  revision: number;
};
type QueueProjection = {
  paused: boolean;
  canContinue: boolean;
  items: Map<string, { position: number; item: Delivery }>;
};
type InstanceSessionBlocker = InstanceStatus["sessions"][number];
export class Workspace {
  private readonly sessionProjection = new Map<
    string,
    NonNullable<SessionChange["session"]>
  >();
  private readonly queueProjection = new Map<string, QueueProjection>();
  private instanceAction = false;
  private shuttingDown = false;
  private canContinueFollowUps(a: RuntimeAgent, claimedId?: string) {
    const execution = this.currentExecutions.get(a.id);
    return (
      !this.disposed &&
      !(this.shuttingDown && localCodex(a)) &&
      !this.stopRequests.has(a.id) &&
      queueCanContinue(a, claimedId) &&
      !(
        execution?.handle === this.handles.get(a.id) &&
        execution?.threadId === a.threadId &&
        execution?.view.state === "working"
      ) &&
      (this.handles.has(a.id) ||
        (!!a.threadId && (a.backend === "pi" || localCodex(a))))
    );
  }
  private creating = 0;
  private assertInstanceAvailable() {
    if (this.instanceAction)
      throw new Error("Instance maintenance is in progress");
  }
  instanceBusy(): boolean {
    return this.instanceActivity().busy;
  }
  instanceActivity() {
    const sessions: InstanceSessionBlocker[] = [];
    const instanceReasons: InstanceGlobalReason[] = [];
    if (this.instanceAction) instanceReasons.push("maintenance");
    if (this.creating) instanceReasons.push("creating");
    if (this.disposed) instanceReasons.push("disposed");
    if (this.writeFailure) instanceReasons.push("write_failure");
    const openIds = new Set(
      this.state.agents.filter((a) => !a.closed).map((a) => a.id),
    );
    if ([...this.opening.keys()].some((id) => !openIds.has(id)))
      instanceReasons.push("opening");
    if ([...this.queues.keys()].some((id) => !openIds.has(id)))
      instanceReasons.push("queue");
    if ([...this.treeActions].some((id) => !openIds.has(id)))
      instanceReasons.push("tree_action");
    if ([...this.closingTrees].some((id) => !openIds.has(id)))
      instanceReasons.push("tree_closing");
    if ([...this.closingChildren].some((id) => !openIds.has(id)))
      instanceReasons.push("child_closing");
    if ([...this.stopRequests].some((id) => !openIds.has(id)))
      instanceReasons.push("queue");
    for (const a of this.state.agents) {
      if (a.closed) continue;
      const reasons = new Set<InstanceSessionReason>();
      if (
        a.state !== "idle" &&
        !(
          a.state === "error" &&
          a.turnEnded === true &&
          (a.role === "orc" ||
            (a.backend ?? "codex") === "codex" ||
            a.piMemberTerminalVerified === true)
        )
      ) {
        reasons.add(
          a.state === "working"
            ? "working"
            : a.state === "stopping"
              ? "stopping"
              : "session_error",
        );
      }
      if (a.turnEnded === false) reasons.add("unverified");
      if (a.turnId) reasons.add("turn");
      if (a.stop?.status === "pending" || a.stop?.status === "unknown") {
        reasons.add(
          a.stop.status === "pending" ? "stop_pending" : "stop_unknown",
        );
      }
      if (this.stopRequests.has(a.id)) reasons.add("stop_pending");
      if (a.execution?.retrying) reasons.add("retrying");
      if (a.closeRequest) reasons.add("close_requested");
      if (followUpInspectionCandidate(a)) reasons.add("follow_up_inspection");
      for (const d of a.deliveries)
        if (
          (d.status === "waiting" &&
            !(d.mode === "follow_up" && a.followUpPaused)) ||
          ["queued", "sending", "uncertain"].includes(d.status) ||
          (d.status === "failed" &&
            (d.mode === "follow_up" ||
              (d.source !== "user" && d.source !== "question")))
        ) {
          if (d.status === "waiting") reasons.add("delivery_waiting");
          else if (d.status === "queued") reasons.add("delivery_queued");
          else if (d.status === "sending") reasons.add("delivery_sending");
          else if (d.status === "uncertain") reasons.add("delivery_uncertain");
          else if (d.status === "failed") reasons.add("delivery_failed");
        }
      if (this.opening.has(a.id)) reasons.add("opening");
      if (this.queues.has(a.id)) reasons.add("queue");
      if (this.treeActions.has(a.id)) reasons.add("tree_action");
      if (this.closingTrees.has(a.id)) reasons.add("tree_closing");
      if (this.closingChildren.has(a.id)) reasons.add("child_closing");
      if (reasons.size)
        sessions.push({
          id: a.id,
          title: a.title,
          role: a.role,
          reasons: [...reasons],
        });
    }
    const busy = sessions.length > 0 || instanceReasons.length > 0;
    const hardBusy =
      !!this.instanceAction ||
      !!this.creating ||
      this.disposed ||
      !!this.writeFailure ||
      !!this.opening.size ||
      !!this.queues.size ||
      !!this.treeActions.size ||
      !!this.closingTrees.size ||
      !!this.closingChildren.size ||
      !!this.stopRequests.size;
    return {
      busy,
      canConfirmBusy: busy && !hardBusy,
      sessions,
      instanceReasons,
    };
  }
  async reloadMcp(
    confirmBusy = false,
  ): Promise<import("../src/contracts").InstanceReloadResult> {
    this.beginMaintenance(confirmBusy);
    try {
      const results: import("../src/contracts").InstanceReloadResult["results"] =
        [];
      try {
        if (!this.options.runtime.reloadMcp) throw new Error("Unavailable");
        await this.options.runtime.reloadMcp();
        results.push({ backend: "codex", status: "requested" });
      } catch {
        results.push({ backend: "codex", status: "partial_or_unknown" });
      }
      for (const [id, handle] of this.handles) {
        const agent = this.state.agents.find((a) => a.id === id);
        if (!agent || agent.closed || agent.backend !== "pi") continue;
        if (this.disposed || this.writeFailure) {
          results.push({ backend: "pi", session: id, status: "deferred" });
          continue;
        }
        try {
          if (!handle.reloadMcp) throw new Error();
          const result = await handle.reloadMcp();
          results.push({
            backend: "pi",
            session: id,
            status: result.issues.length ? "partial" : "applied",
          });
        } catch {
          results.push({
            backend: "pi",
            session: id,
            status: "partial_or_unknown",
          });
        }
      }
      for (const a of this.state.agents) {
        if (!a.closed && a.backend === "pi" && !this.handles.has(a.id))
          results.push({ backend: "pi", session: a.id, status: "deferred" });
      }
      return { results };
    } finally {
      this.endMaintenance();
    }
  }
  beginMaintenance(confirmBusy = false) {
    const activity = this.instanceActivity();
    if (activity.busy && !(confirmBusy && activity.canConfirmBusy))
      throw new Error("Instance has active or pending work");
    this.instanceAction = true;
  }
  assertMaintenanceHealthy() {
    if (this.disposed || this.writeFailure)
      throw new Error("Instance is unavailable for maintenance");
  }
  endMaintenance() {
    this.instanceAction = false;
    if (this.disposed || this.writeFailure) return;
    for (const [operationId, ownerId] of this.deferredReports) {
      this.deferredReports.delete(operationId);
      void this.serialize(ownerId, async () => {
        const owner = this.agent(ownerId);
        const d = owner.deliveries.find(
          (delivery) => delivery.id === operationId,
        );
        if (d?.status === "queued")
          await this.deliver(owner, d.text, d.id, d.source, d.questionIds);
      }).catch(() => {});
    }
    this.advanceChildCloses();
    for (const a of this.state.agents) this.scheduleFollowUps(a.id);
    this.scheduleFollowUpChecks();
  }
  private readonly branches: DirectoryBranches;
  readonly images: ImageStore;
  readonly attachments: AttachmentStore;
  readonly store: WorkspaceStore;
  readonly timeline: Timeline;
  startTimeline() {
    if (!this.disposed && !this.writeFailure)
      this.timeline.start(this.state.agents);
  }
  private readonly state: State;
  private readonly handles = new Map<string, RuntimeHandle>();
  private readonly subscribers = new Set<{
    listener: () => void;
    sessionId?: string;
  }>();
  private readonly provisionalWatches = new Set<ProvisionalWatch>();
  private readonly treeActions = new Set<string>();
  private readonly closingTrees = new Set<string>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly opening = new Map<string, Promise<RuntimeHandle>>();
  private readonly connections = new Map<
    string,
    { state: "connecting" | "failed"; error?: string }
  >();
  // Keep cancellation until the turn ends so another tool call cannot rearm it.
  private readonly handoffs = new Map<
    string,
    { turnId: string; summary: string; cancelled: boolean }
  >();
  private readonly publishedHandoffs = new Map<
    string,
    { id: string; summary: string }
  >();
  private readonly finalFailures = new Map<string, { id: string }>();
  private cancelHandoff(id: string) {
    this.publishedHandoffs.delete(id);
    const candidate = this.handoffs.get(id);
    if (candidate) candidate.cancelled = true;
  }
  private handoffBlocked(a: RuntimeAgent) {
    if (
      this.disposed ||
      this.writeFailure ||
      a.closed ||
      a.closeRequest ||
      this.closingTrees.has(a.id) ||
      this.treeActions.has(a.id) ||
      a.stop?.status === "pending" ||
      a.stop?.status === "unknown" ||
      a.execution?.retrying ||
      this.queues.has(a.id) ||
      this.opening.has(a.id)
    )
      return true;
    return [
      a,
      ...this.state.agents.filter((w) => w.ownerId === a.id && !w.closed),
    ].some(
      (w) =>
        w.questions.some((q) => q.state !== "answered") ||
        w.deliveries.some((d) =>
          ["queued", "waiting", "sending", "uncertain"].includes(d.status),
        ) ||
        (w !== a &&
          (w.state === "working" ||
            w.state === "stopping" ||
            !!w.turnId ||
            (w.state === "error" && !w.turnEnded) ||
            !!w.closeRequest ||
            this.closingChildren.has(w.id) ||
            this.queues.has(w.id) ||
            this.opening.has(w.id))),
    );
  }
  private readonly completedTurns = new Set<string>();
  // Retain terminal events only while a follow-up's native admission is in flight.
  private readonly followUpAdmissions = new Map<
    string,
    {
      delivery: RuntimeDelivery;
      verifiedTurns: Set<string>;
    }
  >();
  private pendingFollowUpTerminals = new WeakMap<
    RuntimeDelivery,
    Set<string>
  >();
  // Diagnostics exist only for shutdown waiters; completedTurns also contains
  // superseded and unverified turns and is not itself terminal evidence.
  private readonly shutdownTurnEvidence = new Map<
    string,
    Set<(status: "observed" | "superseded" | "unknown") => void>
  >();
  private noteShutdownTurn(
    key: string,
    status: "observed" | "superseded" | "unknown",
  ) {
    for (const notify of this.shutdownTurnEvidence.get(key) ?? [])
      notify(status);
  }
  private readonly nativeEventVersions = new WeakMap<RuntimeAgent, number>();
  private readonly currentExecutions = new Map<
    string,
    {
      handle: RuntimeHandle;
      threadId: string;
      view: NonNullable<Agent["currentExecution"]>;
    }
  >();
  private readonly currentExecutionVersions = new WeakMap<
    RuntimeAgent,
    number
  >();
  private readonly currentExecutionReads = new Map<
    string,
    { again: boolean }
  >();

  private invalidateCurrentExecution(a: RuntimeAgent) {
    this.currentExecutionVersions.set(
      a,
      (this.currentExecutionVersions.get(a) ?? 0) + 1,
    );
    return this.currentExecutions.delete(a.id);
  }
  private refreshCurrentExecution(a: RuntimeAgent) {
    const handle = this.handles.get(a.id);
    if (
      !localCodex(a) ||
      !handle?.currentExecution ||
      a.closed ||
      this.disposed
    )
      return;
    const inFlight = this.currentExecutionReads.get(a.id);
    if (inFlight) {
      inFlight.again = true;
      return;
    }
    const read = { again: false };
    this.currentExecutionReads.set(a.id, read);
    const version = this.currentExecutionVersions.get(a) ?? 0;
    const threadId = a.threadId;
    void handle
      .currentExecution()
      .then((view) => {
        if (
          !view ||
          this.disposed ||
          a.closed ||
          this.handles.get(a.id) !== handle ||
          a.threadId !== threadId ||
          handle.threadId !== threadId ||
          (this.currentExecutionVersions.get(a) ?? 0) !== version ||
          a.deliveries.some(
            (d) => d.status === "sending" || d.status === "queued",
          )
        )
          return;
        this.currentExecutions.set(a.id, { handle, threadId: threadId!, view });
        this.save();
      })
      .catch(() => {})
      .finally(() => {
        this.currentExecutionReads.delete(a.id);
        if (read.again) this.refreshCurrentExecution(a);
      });
  }
  // Volatile proof that this process, not a prior Stop, paused this queue.
  private readonly automaticFollowUps = new Map<string, string>();
  private readonly legacyFollowUpChecked = new Map<string, string>();
  private readonly followUpChecks = new Map<
    string,
    {
      operationId: string;
      legacy: boolean;
      delay: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  // IDs only: retain live publication identity until this active turn ends, even
  // after the bounded reading window has evicted the corresponding bodies.
  private readonly completedItems = new Map<
    string,
    { turnId: string; ids: Set<string> }
  >();
  // Only clipped messages in the current live windows need a transient body.
  // The native transcript remains authoritative once it contains the item.
  private readonly liveBodies = new Map<
    string,
    {
      agentId: string;
      itemId: string;
      clientId?: string;
      provisional?: boolean;
      text: string;
      bytes: number;
    }
  >();
  private liveBodyBytes = 0;
  private forgetLiveBody(key: string) {
    const body = this.liveBodies.get(key);
    if (body) this.liveBodyBytes -= body.bytes;
    this.liveBodies.delete(key);
  }
  private rememberLiveBodies(agent: RuntimeAgent, projected: Message[]) {
    const refs = new Set(
      projected.flatMap((m) => (m.bodyRef ? [m.bodyRef] : [])),
    );
    for (const [key, body] of this.liveBodies)
      if (body.agentId === agent.id && !refs.has(body.itemId))
        this.forgetLiveBody(key);
    for (const message of agent.messages) {
      if (!refs.has(message.id) || !message.text) continue;
      const key = JSON.stringify([agent.id, message.id]);
      this.forgetLiveBody(key);
      const bytes = Math.max(
        Buffer.byteLength(message.text),
        message.text.length * 2,
      );
      const limit = this.options.liveBodyLimitBytes ?? LIVE_BODY_LIMIT_BYTES;
      if (bytes > limit) continue;
      // Do not invalidate another live window's published body reference to
      // make room. That reference retires with its window or session.
      if (this.liveBodyBytes + bytes > limit) continue;
      this.liveBodies.set(key, {
        agentId: agent.id,
        itemId: message.id,
        clientId: message.clientId,
        provisional: message.provisional,
        text: message.text,
        bytes,
      });
      this.liveBodyBytes += bytes;
    }
  }
  liveMessageBody(id: string, itemId: string, operation?: string) {
    const agent = this.agent(id);
    const matching = agent.messages.filter((m) => m.id === itemId);
    const message = matching[0];
    if (!message) return;
    if (
      operation &&
      (matching.length !== 1 ||
        !message.provisional ||
        message.clientId !== operation)
    )
      return;
    // The detail projection can clip a complete live entry after adding ledger
    // metadata. That original is already bounded by the live window.
    if (!message.bodyRef) return message.text;
    if (message.bodyRef !== itemId) return;
    const cached = this.liveBodies.get(JSON.stringify([id, itemId]));
    if (operation && (!cached?.provisional || cached.clientId !== operation))
      return;
    return cached?.text;
  }
  private readonly closingChildren = new Set<string>();
  private readonly stopRequests = new Set<string>();
  private readonly deferredReports = new Map<string, string>();
  private readonly failedChildCloses = new Set<string>();
  private disposed = false;
  private writeFailure: unknown;
  private attachmentReferenced(stage: import("./attachments").AttachmentStage) {
    if (!stage.files || !stage.images) return false;
    const delivery = this.store.attachmentDelivery(
      stage.agent,
      stage.operation,
    );
    if (
      delivery &&
      delivery.status !== "cancelled" &&
      submissionOwner(delivery.authorUserId ?? undefined) === stage.owner &&
      JSON.stringify(delivery.files ?? []) === JSON.stringify(stage.files) &&
      JSON.stringify(delivery.images ?? []) === JSON.stringify(stage.images)
    )
      return true;
    if (stage.manifest.mode !== "direct") return false;
    const raw = this.store.submissionFence(stage.agent, stage.operation);
    if (!raw) return false;
    const fence = parseFence(raw);
    return (
      fence.state !== "reserved" &&
      fence.owner === stage.owner &&
      fence.hash ===
        envelopeHash({
          source: "user",
          text: stage.manifest.text,
          images: stage.images,
          files: stage.files,
        })
    );
  }
  constructor(
    private readonly options: {
      directory: string;
      runtime: Runtime;
      projects: (environment?: string) => Promise<Project[]>;
      environments?: ProjectEnvironments;
      orcPrompt?: () => Promise<string>;
      roleDivision?: () => Promise<string>;
      readOrganizationReviewEnabled?: (owner: string) => Promise<boolean>;
      researcherSnapshot?: () => Promise<
        import("./reviewer-config").ReviewerSnapshot
      >;
      reviewerSnapshot?: (
        profile: import("../src/contracts").ReviewerProfile,
      ) => Promise<import("./reviewer-config").ReviewerSnapshot>;
      memberPresets?: { directory: string };
      configFiles?: ConfigFileLocations;
      liveBodyLimitBytes?: number;
      branches?: { read?: BranchReader; intervalMs?: number };
    },
  ) {
    mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    chmodSync(options.directory, 0o700);
    this.store = new WorkspaceStore(
      join(options.directory, "workspace.sqlite"),
    );
    this.images = new ImageStore(
      join(options.directory, "media"),
      (upload) => {
        if (upload.scoped) {
          if (!this.attachments.has(upload.agent, upload.operation))
            return false;
          return this.attachmentReferenced(
            this.attachments.get(upload.agent, upload.operation),
          );
        }
        const delivery = this.store.attachmentDelivery(
          upload.agent,
          upload.operation,
        );
        if (!upload.images.length) return false;
        if (
          delivery &&
          JSON.stringify(delivery.images ?? []) ===
            JSON.stringify(upload.images)
        )
          return true;
        const raw = this.store.submissionFence(upload.agent, upload.operation);
        if (!raw) return false;
        const fence = parseFence(raw);
        return (
          fence.state !== "reserved" &&
          fence.hash ===
            envelopeHash({
              source: "user",
              text: upload.text,
              images: upload.images,
            })
        );
      },
      false,
    );
    this.attachments = new AttachmentStore(
      join(options.directory, "attachments"),
      this.images,
      (stage) => this.attachmentReferenced(stage),
    );
    this.images.cleanup();
    this.state = {
      agents: this.store.openAgents().map((a) => this.store.track(a)),
      revision: 0,
    };
    this.timeline = new Timeline(
      this.store,
      options.runtime,
      (a, id) => this.liveMessageBody(a.id, id),
      (a, messages) => {
        let confirmed = false;
        for (const m of messages) {
          if (m.role !== "user" || !m.clientId || m.provisional) continue;
          const d = a.deliveries.find((d) => d.id === m.clientId);
          if (d && (d.status === "uncertain" || d.status === "sending")) {
            this.confirmNative(a, d.id, m.turnId);
            confirmed = true;
          }
        }
        if (confirmed) this.save();
      },
    );
    for (const event of this.store.queueEventsFor(
      this.state.agents.map((a) => a.id),
    )) {
      if ("session" in event.change) {
        if (event.change.session)
          this.sessionProjection.set(event.sessionId, event.change.session);
        else this.sessionProjection.delete(event.sessionId);
        continue;
      }
      if ("timeline" in event.change) {
        this.timeline.replay(event.sessionId, event.change.timeline);
        continue;
      }
      const current = this.queueProjection.get(event.sessionId) ?? {
        paused: false,
        canContinue: false,
        items: new Map(),
      };
      current.paused = event.change.paused;
      current.canContinue = event.change.canContinue;
      for (const id of event.change.remove) current.items.delete(id);
      for (const row of event.change.upsert)
        current.items.set(row.item.id, row);
      this.queueProjection.set(event.sessionId, current);
    }
    this.branches = new DirectoryBranches(
      () => {
        if (!this.writeFailure) this.save();
      },
      {
        ...options.branches,
        canonicalize: (key, previous) =>
          key.startsWith("remote:") ? key : this.localBranchKey(key, previous),
        read: (key, signal) =>
          key.startsWith("remote:")
            ? this.options.environments!.branch(
                this.remoteBranchProject(key),
                signal,
              )
            : (options.branches?.read ?? readDirectoryBranch)(key, signal),
      },
    );
    for (const a of this.state.agents) {
      if (a.stop?.status === "pending") a.stop.status = "unknown";
      if (
        localCodex(a) &&
        a.deliveries.some(
          (d) => d.mode === "follow_up" && d.status === "waiting",
        )
      )
        a.followUpPaused = true;
      if (
        a.backend !== "pi" &&
        (a.state === "working" ||
          a.state === "stopping" ||
          (a.state === "error" && a.turnId))
      ) {
        if (a.role === "orc" && a.turnId)
          for (const d of a.deliveries)
            if (
              d.mode === "follow_up" &&
              d.status === "sent" &&
              d.turnId === a.turnId &&
              !d.followUpEvidence
            )
              d.followUpEvidence = { turnId: a.turnId };
        a.turnEnded = false;
        a.state = "error";
        a.error = "Backend restarted. Send a message to resume.";
        a.execution = undefined;
        a.turnId = undefined;
        a.workingSince = undefined;
      }
      for (const d of a.deliveries)
        if (d.status === "sending" || d.status === "queued") {
          d.status = "uncertain";
          d.error =
            "Backend restarted before delivery was confirmed. Check the conversation before sending again.";
        }
      if (
        a.deliveries.some(
          (d) => d.mode === "follow_up" && d.status === "waiting",
        ) &&
        ((a.turnEnded !== true &&
          !(a.backend === "pi" && a.state === "working")) ||
          a.stop?.status === "unknown" ||
          a.deliveries.some(unresolvedQueueDelivery))
      )
        a.followUpPaused = true;
    }
    this.save();
    this.advanceChildCloses();
    for (const a of this.state.agents) {
      if (a.closed || !a.threadId) continue;
      // Idle local Codex threads are restored on selection or a real operation.
      // Unconfirmed work still reconnects to observe any native notifications.
      if (
        localCodex(a) &&
        a.state === "idle" &&
        a.turnEnded !== false &&
        !a.turnId
      )
        continue;
      // Prefeature Orcs capture the configured prompt on explicit restoration,
      // not while startup is merely reconciling saved sessions.
      if (
        a.role === "orc" &&
        a.orcPromptSnapshot === undefined &&
        options.orcPrompt
      )
        continue;
      // Resume the original native thread without settings overrides; reconcile
      // before any queued subsequent turn, retaining the cache if unavailable.
      void this.serialize(a.id, async () => {
        await this.handle(a);
        this.scheduleFollowUps(a.id);
      }).catch(() => {});
    }
  }
  private localBranchKey(path: string, previous = path) {
    try {
      return realpathSync(path);
    } catch {
      return previous;
    }
  }
  private remoteBranchProject(key: string): Project {
    const [id, target, path] = JSON.parse(key.slice(7));
    return { alias: "", name: "", path, environment: { id, target, name: id } };
  }
  private branchKey(project: Project) {
    return environmentId(project) === "local"
      ? project.path
      : "remote:" + projectDirectoryKey(project);
  }
  private save(changedUserId?: string) {
    if (this.disposed) return;
    for (const watch of this.provisionalWatches)
      if (
        !this.state.agents.some(
          (agent) => agent.id === watch.agentId && !agent.closed,
        )
      )
        watch.invalidate();
    for (const a of this.store.windows) {
      this.rememberCompletedItems(a, a.messages);
      const window = recentWindow(a.messages, []);
      this.rememberLiveBodies(a, window);
      a.messages = window;
    }
    const timelineChanges = this.store.timelineChanges();
    this.store.windows.clear();
    const queueChanges: {
      sessionId: string;
      change: QueueChange;
      projection: QueueProjection;
    }[] = [];
    const dirtySessions = this.store.queueDirtySessions();
    for (const a of this.state.agents) {
      if (a.role !== "orc") continue;
      const previous = this.queueProjection.get(a.id);
      const paused = !a.closed && !!a.followUpPaused;
      const canContinue = this.canContinueFollowUps(a);
      if (
        previous &&
        !dirtySessions.has(a.id) &&
        previous.paused === paused &&
        previous.canContinue === canContinue
      )
        continue;
      const items = new Map<string, { position: number; item: Delivery }>();
      if (!a.closed)
        for (const d of queueFollowUps(a)) {
          const item: Delivery = {
            id: d.id,
            mode: d.mode,
            text: d.text.slice(0, 2000),
            source: d.source,
            status: d.status,
            at: d.at,
            questionIds: [],
            images: d.images,
            files: d.files,
            error: d.error?.slice(0, 2000),
            turnId: d.turnId,
            recoveryRef: true,
          };
          items.set(d.id, { position: this.store.queuePosition(d), item });
        }
      const projection = { paused, canContinue, items };
      const remove = previous
        ? [...previous.items.keys()].filter((id) => !items.has(id))
        : [];
      const upsert = [...items.values()].filter(
        (row) =>
          JSON.stringify(previous?.items.get(row.item.id)) !==
          JSON.stringify(row),
      );
      if (
        !previous ||
        previous.paused !== projection.paused ||
        previous.canContinue !== projection.canContinue ||
        remove.length ||
        upsert.length
      )
        queueChanges.push({
          sessionId: a.id,
          change: {
            paused: projection.paused,
            canContinue: projection.canContinue,
            upsert,
            remove,
          },
          projection,
        });
    }
    const resets = this.timeline.resets(
      this.state.revision === 0 ? this.state.agents : timelineChanges.sessions,
    );
    for (const { a } of timelineChanges.questions) dirtySessions.add(a.id);
    for (const { a, d } of timelineChanges.deliveries)
      if (a.ownerId && d.authorUserId) dirtySessions.add(a.ownerId);

    const candidates: { a: RuntimeAgent; position: number }[] = [];
    const agents = new Map(this.state.agents.map((a) => [a.id, a]));
    let nextPosition = 0;
    for (const a of this.state.agents) {
      const previous = this.sessionProjection.get(a.id);
      // Leave gaps on close. Reopened sessions are appended like new sessions.
      const position = Math.max(nextPosition, previous?.position ?? 0);
      if (!a.closed) nextPosition = position + 1;
      if (
        !previous ||
        a.closed ||
        this.state.revision === 0 ||
        previous.position !== position ||
        dirtySessions.has(a.id) ||
        (changedUserId &&
          previous.participants?.some((p) => p.user.id === changedUserId)) ||
        Object.entries(
          this.liveFields(a, a.ownerId ? agents.get(a.ownerId) : undefined),
        ).some(
          ([key, value]) =>
            JSON.stringify(previous[key as keyof Agent]) !==
            JSON.stringify(value),
        )
      )
        candidates.push({ a, position });
    }
    const summaries: { sessionId: string; change: SessionChange }[] = [];
    if (this.state.revision === 0)
      for (const sessionId of this.store.retiredProjectionIds()) {
        resets.push(sessionId);
        summaries.push({ sessionId, change: { session: null } });
      }
    const projectSessions = () => {
      for (const { a, position } of candidates) {
        const change = sessionChangeSchema.parse({
          session: a.closed
            ? null
            : {
                ...this.publicAgent(a, "browser"),
                position,
                participants:
                  a.role === "orc" ? this.store.participants(a.id) : undefined,
              },
        });
        if (
          JSON.stringify(change.session) !==
          JSON.stringify(this.sessionProjection.get(a.id))
        )
          summaries.push({ sessionId: a.id, change });
      }
      return summaries;
    };
    try {
      this.store.flush(
        queueChanges.map(({ sessionId, change }) => ({ sessionId, change })),
        resets,
        candidates.length || summaries.length ? projectSessions : undefined,
      );
    } catch (error) {
      this.writeFailure = error;
      this.timeline.dispose();
      throw error;
    }
    for (const { sessionId, change } of summaries) {
      if (change.session) this.sessionProjection.set(sessionId, change.session);
      else this.sessionProjection.delete(sessionId);
    }
    this.timeline.committed(timelineChanges, resets);
    for (const { sessionId, projection } of queueChanges)
      this.queueProjection.set(sessionId, structuredClone(projection));
    for (const a of this.state.agents)
      if (a.closed) this.queueProjection.delete(a.id);
    this.state.agents = this.state.agents.filter((a) => !a.closed);
    const openIds = new Set(this.state.agents.map((a) => a.id));
    for (const [key, body] of this.liveBodies)
      if (!openIds.has(body.agentId)) this.forgetLiveBody(key);
    for (const id of this.connections.keys())
      if (!this.state.agents.some((a) => a.id === id))
        this.connections.delete(id);
    this.branches.update(
      this.state.agents.map((a) => this.branchKey(a.project)),
    );
    this.state.revision++;
    // A selected detail can also change without a new public summary.
    for (const a of timelineChanges.windows) dirtySessions.add(a.id);
    for (const id of timelineChanges.fenceSessions) dirtySessions.add(id);
    for (const { sessionId } of summaries) dirtySessions.add(sessionId);
    for (const { listener, sessionId } of this.subscribers)
      if (!sessionId || dirtySessions.has(sessionId)) listener();
    this.scheduleFollowUpChecks();
  }
  subscribe(listener: () => void, sessionId?: string) {
    const subscription = { listener, sessionId };
    this.subscribers.add(subscription);
    return () => this.subscribers.delete(subscription);
  }
  watchProvisional(id: string, messages: Message[], signal: AbortSignal) {
    this.agent(id);
    const operations = new Set(
      messages
        .slice(-100)
        .flatMap((m) =>
          m.provisional &&
          m.clientId === m.id &&
          m.delivery?.id === m.id &&
          ["worker", "reviewer", "researcher"].includes(m.delivery.source)
            ? [m.id]
            : [],
        ),
    );
    const watch: ProvisionalWatch = {
      agentId: id,
      operations,
      observed: new Set(),
      invalidated: false,
      stop: () => {
        this.provisionalWatches.delete(watch);
        signal.removeEventListener("abort", watch.invalidate);
        watch.operations.clear();
        watch.observed.clear();
      },
      invalidate: () => {
        watch.invalidated = true;
        watch.stop();
      },
    };
    if (signal.aborted || this.disposed) watch.invalidate();
    else if (operations.size) {
      this.provisionalWatches.add(watch);
      signal.addEventListener("abort", watch.invalidate, { once: true });
    }
    return watch;
  }
  updateHuman(user: import("../src/contracts").Human) {
    for (const agent of this.state.agents) {
      for (const delivery of agent.deliveries)
        if (delivery.authorUserId === user.id) delivery.author = user;
      for (const message of agent.messages) {
        if (message.author?.id === user.id) message.author = user;
        if (message.delivery?.author?.id === user.id)
          message.delivery.author = user;
      }
    }
    if (!this.writeFailure) this.save(user.id);
  }
  private confirmNative(a: RuntimeAgent, clientId?: string, turnId?: string) {
    const d = clientId
      ? a.deliveries.find((d) => d.id === clientId)
      : undefined;
    if (!d) return;
    // Re-reading an accepted receipt must retain its later native outcome.
    const wasSent = d.status === "sent";
    if (!wasSent) d.error = undefined;
    d.status = "sent";
    d.steerEvidence = undefined;
    d.turnId = turnId ?? d.turnId;
    const admission = this.followUpAdmissions.get(a.id);
    if (
      d.mode === "follow_up" &&
      !d.followUpEvidence &&
      (!wasSent ||
        admission?.delivery === d ||
        this.pendingFollowUpTerminals.has(d))
    )
      d.followUpEvidence = {};
    if (
      d.mode === "follow_up" &&
      d.turnId &&
      d.followUpEvidence &&
      !d.followUpEvidence.turnId
    )
      d.followUpEvidence = {
        turnId: d.turnId,
        ...((admission?.delivery === d &&
          admission.verifiedTurns.has(d.turnId)) ||
        this.pendingFollowUpTerminals.get(d)?.has(d.turnId)
          ? { terminalObserved: true }
          : {}),
      };
    if (d.turnId) this.pendingFollowUpTerminals.delete(d);
    for (const q of a.questions)
      if (d.questionIds.includes(q.id)) {
        q.state = "answered";
        q.answer =
          d.answers?.find((v) => v.questionId === q.id)?.answer ?? d.text;
      }
    return d;
  }
  private async orderNativeItems(a: RuntimeAgent, itemId: string) {
    if (!a.threadId) return;
    const page = await readingPage(
      this.options.runtime,
      a.threadId,
      undefined,
      [],
      256 * 1024,
    );
    if (
      a.closed ||
      this.disposed ||
      !page.messages.some((m) => m.id === itemId)
    )
      return;
    const positions = new Map(page.messages.map((m, index) => [m.id, index]));
    const ordered = a.messages
      .filter((m) => positions.has(m.id))
      .sort((a, b) => positions.get(a.id)! - positions.get(b.id)!);
    a.messages = a.messages.map((m) =>
      positions.has(m.id) ? ordered.shift()! : m,
    );
    this.save();
    this.timeline.ordered(a, positions);
  }
  private rememberCompletedItems(a: RuntimeAgent, messages: Message[]) {
    if (!a.turnId || a.closed || this.disposed) {
      this.completedItems.delete(a.id);
      return;
    }
    let completed = this.completedItems.get(a.id);
    if (completed?.turnId !== a.turnId) {
      completed = { turnId: a.turnId, ids: new Set() };
      this.completedItems.set(a.id, completed);
    }
    for (const message of messages)
      if (message.role === "assistant" && message.turnId === a.turnId)
        completed.ids.add(message.id);
  }
  private activity(a: RuntimeAgent, at = Date.now()) {
    const root = a.ownerId
      ? this.state.agents.find((owner) => owner.id === a.ownerId)
      : a;
    if (!root || root.closed || root.role !== "orc") return;
    if (at > (root.lastActivityAt ?? 0)) root.lastActivityAt = at;
  }
  private event(a: RuntimeAgent, event: RuntimeEvent) {
    this.nativeEventVersions.set(a, (this.nativeEventVersions.get(a) ?? 0) + 1);
    if (
      a.closed ||
      this.disposed ||
      (event.threadId && event.threadId !== a.threadId)
    )
      return;
    const removedCurrent = this.invalidateCurrentExecution(a);
    if (removedCurrent) this.save();
    // A native Pi replay can add classification to an already visible entry,
    // including after its generation ended. Keep its identity and position.
    if (
      a.backend === "pi" &&
      event.type === "item" &&
      event.item.type === "agentMessage" &&
      event.item.kind === "progress" &&
      !(event.item.delivery === "async" && event.item.questions?.length)
    ) {
      const existing = a.messages.find(
        (m) =>
          m.id === event.item.id &&
          m.role === "assistant" &&
          (m.text === event.item.text || m.bodyRef === m.id) &&
          !m.questionItemId &&
          !a.questions.some((q) => q.itemId === m.id),
      );
      if (existing && existing.kind !== "progress") {
        existing.kind = "progress";
        this.store.windows.add(a);
        this.save();
        return;
      }
    }
    if (event.type === "thread-status") {
      this.refreshCurrentExecution(a);
      return;
    }
    if (
      event.type === "disconnected" &&
      localCodex(a) &&
      a.state === "idle" &&
      a.turnEnded === true &&
      !a.turnId &&
      !a.execution?.retrying &&
      !a.closeRequest &&
      a.stop?.status !== "pending" &&
      a.stop?.status !== "unknown" &&
      !this.stopRequests.has(a.id) &&
      !a.deliveries.some(
        (d) =>
          d.status === "sending" ||
          d.status === "queued" ||
          uncertainExecution(d),
      )
    ) {
      this.handles.delete(a.id);
      this.save();
      return;
    }
    if (
      event.type !== "disconnected" &&
      event.type !== "environment-disconnected" &&
      !(event.type === "item" && event.item.type === "userMessage") &&
      this.completedTurns.has(`${a.id}/${event.turnId}`)
    )
      return;
    if (
      (event.type === "error" ||
        event.type === "progress" ||
        event.type === "tool-warning") &&
      event.turnId !== a.turnId
    ) {
      if (a.piMemberTerminalVerified && !event.replayed) {
        a.piMemberTerminalVerified = undefined;
        this.save();
      }
      return;
    }
    if (event.type === "submission") {
      if (
        event.status === "queued" ||
        event.status === "placed" ||
        !event.replayed
      )
        a.piMemberTerminalVerified = undefined;
      const delivery = this.confirmNative(a, event.operationId, event.turnId);
      if (delivery && event.status === "unanswered")
        delivery.error =
          event.reason === "aborted"
            ? "Accepted input was cancelled by Stop."
            : "Accepted input ended without an answer. Inspect the conversation before continuing.";
      this.save();
      return;
    } else if (event.type === "working") {
      if (
        a.turnId === event.turnId &&
        (a.backend !== "pi" || a.state === "working" || a.state === "stopping")
      )
        return;
      a.piMemberTerminalVerified = undefined;
      if (!event.replayed) this.activity(a);
      if (a.ownerId) this.cancelHandoff(a.ownerId);
      this.handoffs.delete(a.id);
      this.publishedHandoffs.delete(a.id);
      this.finalFailures.delete(a.id);
      this.completedItems.delete(a.id);
      if (a.turnId && a.turnId !== event.turnId) {
        this.noteShutdownTurn(`${a.id}/${a.turnId}`, "superseded");
        this.completedTurns.add(`${a.id}/${a.turnId}`);
      }
      a.execution = undefined;
      a.workingSince = undefined;
      a.turnEnded = false;
      if (a.stop && a.stop.turnId !== event.turnId) a.stop = undefined;
      a.state =
        a.stop?.turnId === event.turnId && a.stop.status === "pending"
          ? "stopping"
          : "working";
      a.turnId = event.turnId;
      a.workingSince ??= Date.now();
      a.error = undefined;
    } else if (event.type === "progress") {
      if (!a.execution?.retrying) return;
      a.execution = undefined;
      a.error = undefined;
    } else if (event.type === "tool-warning") {
      if (!a.error) a.error = event.error;
    } else if (event.type === "item") {
      if (
        a.piMemberTerminalVerified &&
        !event.replayed &&
        !this.completedTurns.has(`${a.id}/${event.turnId}`)
      ) {
        a.piMemberTerminalVerified = undefined;
        this.save();
      }
      if (
        event.item.type !== "userMessage" &&
        event.turnId === a.turnId &&
        a.execution?.retrying
      ) {
        a.execution = undefined;
        a.error = undefined;
        // Publish recovery even when the item has no visible content below.
        this.save();
      }
      const item = event.item;
      if (item.type === "userMessage") {
        const d = item.clientId
          ? a.deliveries.find((d) => d.id === item.clientId)
          : undefined;
        const matched = a.messages.findIndex(
          (m) =>
            m.id === item.id ||
            (m.provisional && item.clientId && m.clientId === item.clientId),
        );
        if (
          !event.replayed &&
          event.turnId === a.turnId &&
          matched < 0 &&
          d?.status !== "sent" &&
          !this.completedTurns.has(`${a.id}/${event.turnId}`)
        )
          this.activity(a);
        const message: Message = {
          id: item.id,
          clientId: item.clientId,
          turnId: event.turnId,
          role: "user",
          text: d?.files?.length ? d.text : (item.text ?? ""),
          at: d?.at ?? Date.now(),
          ...(d?.images?.length ? { images: d.images } : {}),
          ...(d?.files?.length ? { files: d.files } : {}),
        };
        if (matched >= 0) a.messages.splice(matched, 1, message);
        else {
          this.cancelHandoff(a.ownerId ?? a.id);
          a.messages.push(message);
        }
        if (item.clientId)
          for (const watch of this.provisionalWatches)
            if (watch.agentId === a.id && watch.operations.has(item.clientId))
              watch.observed.add(item.clientId);
        // Only native item positions can correct an out-of-order notification.
        if (
          matched < 0 &&
          a.messages.some(
            (m) => m.role === "assistant" && m.turnId === event.turnId,
          )
        )
          void this.orderNativeItems(a, item.id).catch(() => {});
        this.confirmNative(a, item.clientId, event.turnId);
        this.save();
        return;
      }
      if (item.type !== "agentMessage") return;
      if (item.delivery === "async" && item.questions?.length) {
        const newQuestions: string[] = [];
        item.questions.forEach((q, index) => {
          const id = `${item.id}:${index}`;
          if (!a.questions.some((q) => q.id === id)) {
            a.questions.push({
              id,
              itemId: item.id,
              index,
              title: q.header ?? "Question",
              text: q.question,
              options: q.options ?? [],
              state: a.role !== "orc" ? "delegated" : "unanswered",
              at: Date.now(),
            });
            newQuestions.push(id);
          }
        });
        if (newQuestions.length) this.cancelHandoff(a.ownerId ?? a.id);
        // Persisted question identities already prove an evicted repeat.
        if (!newQuestions.length && !a.messages.some((m) => m.id === item.id))
          return;
        if (newQuestions.length && !event.replayed && event.turnId === a.turnId)
          this.activity(a);
        if (!a.messages.some((m) => m.id === item.id))
          a.messages.push({
            id: item.id,
            role: "assistant",
            text: item.text ?? "",
            turnId: event.turnId,
            at: Date.now(),
          });
        if (a.role !== "orc" && newQuestions.length) {
          const questions = a.questions.filter((q) =>
            newQuestions.includes(q.id),
          );
          const text =
            `${a.role === "reviewer" ? "Reviewer" : a.role === "researcher" ? "Researcher" : "Worker"} “${a.title}” needs a decision. Agent ID: ${a.id}\n\n` +
            (item.text ? `${item.text}\n\n` : "") +
            questions
              .map(
                (q) =>
                  `Question ID: ${q.id}\n${q.text}\n${q.options.map((o) => o.label).join("; ")}`,
              )
              .join("\n\n");
          void this.report(a, text, `report:${a.id}:${item.id}`).catch(
            (error) => {
              a.error =
                error instanceof Error
                  ? error.message
                  : "Could not forward the question to Orc";
              this.save();
            },
          );
        }
      } else if (item.text) {
        if (a.messages.some((m) => m.id === item.id)) return;
        if (this.completedItems.get(a.id)?.ids.has(item.id)) return;
        if (!event.replayed && event.turnId === a.turnId) this.activity(a);
        const message: Message = {
          id: item.id,
          text: item.text,
          role: "assistant",
          kind: item.kind ?? codexMessageKind(item.phase),
          turnId: event.turnId,
          at: Date.now(),
        };
        a.messages.push(message);
      } else return;
    } else if (event.type === "completed") {
      if (event.status !== "completed" || event.verified === false)
        this.automaticFollowUps.delete(a.id);
      if (event.verified !== true || a.turnId !== event.turnId)
        a.piMemberTerminalVerified = undefined;
      this.noteShutdownTurn(
        `${a.id}/${event.turnId}`,
        !event.replayed &&
          event.verified !== false &&
          ["completed", "failed", "interrupted"].includes(event.status)
          ? "observed"
          : "unknown",
      );
      this.completedTurns.add(`${a.id}/${event.turnId}`);
      if (
        !event.replayed &&
        event.verified !== false &&
        ["completed", "failed", "interrupted"].includes(event.status)
      ) {
        this.followUpAdmissions.get(a.id)?.verifiedTurns.add(event.turnId);
        for (const d of a.deliveries) {
          // An unknown admission may receive a terminal before its receipt.
          // Keep one observed turn per pending operation, and only use it if
          // the later receipt identifies that same turn.
          if (
            d.mode === "follow_up" &&
            d.status === "uncertain" &&
            a.turnId === event.turnId &&
            !this.pendingFollowUpTerminals.has(d)
          )
            this.pendingFollowUpTerminals.set(d, new Set([event.turnId]));
          if (
            d.mode === "follow_up" &&
            d.status === "sent" &&
            d.turnId === event.turnId
          )
            d.followUpEvidence = {
              turnId: event.turnId,
              terminalObserved: true,
            };
        }
      }
      if (a.turnId === event.turnId) {
        if (
          localCodex(a) &&
          !event.replayed &&
          event.verified !== false &&
          ["completed", "failed", "interrupted"].includes(event.status)
        ) {
          for (const d of a.deliveries) {
            const evidence = d.steerEvidence;
            if (
              (d.status === "sending" || d.status === "uncertain") &&
              evidence?.turnId === event.turnId &&
              evidence.attemptId === (d.attemptId ?? d.id)
            )
              d.steerEvidence = { ...evidence, terminalObserved: true };
          }
        }
        a.piMemberTerminalVerified =
          a.backend === "pi" &&
          a.role !== "orc" &&
          (event.status === "failed" || event.status === "interrupted") &&
          event.verified === true
            ? true
            : undefined;
        if (!event.replayed) this.activity(a);
        else if (event.recoveredActivityAt !== undefined)
          this.activity(a, event.recoveredActivityAt);
        const candidate = this.handoffs.get(a.id);
        if (
          candidate?.turnId === event.turnId &&
          !candidate.cancelled &&
          event.status === "completed" &&
          a.state === "working" &&
          !this.handoffBlocked(a)
        )
          this.publishedHandoffs.set(a.id, {
            id: event.turnId,
            summary: candidate.summary,
          });
        this.handoffs.delete(a.id);
        if (a.role === "orc" && event.status === "failed")
          this.finalFailures.set(a.id, { id: event.turnId });
        a.turnEnded =
          (a.role !== "orc" && !localCodex(a)) || event.verified !== false;
        // A different unknown admission may still have started work that this
        // turn's terminal does not describe. A bounded steer is safe only
        // after its own target's live terminal was observed.
        if (
          localCodex(a) &&
          a.deliveries.some(
            (d) =>
              (d.source === "user" || d.source === "question") &&
              uncertainExecution(d),
          )
        )
          a.turnEnded = false;
        if (
          a.deliveries.some(
            (d) => d.mode === "follow_up" && d.status === "waiting",
          ) &&
          (event.status !== "completed" ||
            event.verified === false ||
            (event.replayed && event.recoveredActivityAt === undefined))
        ) {
          a.followUpPaused = true;
          if (event.replayed && event.recoveredActivityAt === undefined)
            a.turnEnded = false;
        }
        const stopped =
          a.stop?.turnId === event.turnId &&
          event.status === "interrupted" &&
          (!localCodex(a) || event.verified !== false);
        if (a.stop?.turnId === event.turnId)
          a.stop.status =
            localCodex(a) && event.verified === false
              ? "unknown"
              : stopped
                ? "confirmed"
                : "completed";
        const interrupted =
          localCodex(a) &&
          event.status === "interrupted" &&
          event.verified !== false;
        a.state =
          !event.environmentFailure &&
          !event.toolFailure &&
          (stopped || event.status === "completed" || interrupted)
            ? "idle"
            : "error";
        a.error =
          a.state === "idle"
            ? interrupted
              ? event.error
                ? `${interruptedWork}\n\n${event.error}`
                : interruptedWork
              : undefined
            : (event.error ?? a.error ?? "Work was interrupted");
        a.execution =
          a.state === "idle"
            ? undefined
            : {
                kind: event.errorKind ?? a.execution?.kind ?? "error",
                retrying: false,
              };
        a.turnId = undefined;
        a.workingSince = undefined;
      }
    } else if (event.type === "error") {
      this.automaticFollowUps.delete(a.id);
      this.cancelHandoff(a.ownerId ?? a.id);
      if (
        event.willRetry &&
        a.state === "error" &&
        a.execution &&
        !a.execution.retrying
      )
        return;
      a.execution = {
        kind: event.errorKind ?? "error",
        retrying: event.willRetry,
      };
      a.error = event.error;
      if (!event.willRetry) {
        a.state = "error";
        a.workingSince = undefined;
        if (
          a.deliveries.some(
            (d) => d.mode === "follow_up" && d.status === "waiting",
          )
        )
          a.followUpPaused = true;
      }
    } else if (event.type === "environment-disconnected") {
      // This notification has no turn id and may arrive after the native
      // terminal event. Preserve an existing terminal error and its kind.
      if (a.state !== "error") {
        a.state = "error";
        a.error = event.error;
        a.execution = { kind: "error", retrying: false };
      }
      if (
        a.deliveries.some(
          (d) => d.mode === "follow_up" && d.status === "waiting",
        )
      )
        a.followUpPaused = true;
    } else {
      this.cancelHandoff(a.ownerId ?? a.id);
      a.piMemberTerminalVerified = undefined;
      a.execution = undefined;
      a.turnEnded = false;
      if (
        a.deliveries.some(
          (d) => d.mode === "follow_up" && d.status === "waiting",
        )
      )
        a.followUpPaused = true;
      if (event.type === "disconnected") this.handles.delete(a.id);
      if (a.stop?.status === "pending") a.stop.status = "unknown";
      a.state = "error";
      a.error = event.error;
      if (event.type === "disconnected") a.turnId = undefined;
      a.workingSince = undefined;
    }
    this.save();
    this.advanceChildCloses();
    if (event.type === "completed") {
      this.timeline.refresh(a);
      this.refreshCurrentExecution(a);
    }
    if (event.type === "completed" && event.status === "completed")
      this.scheduleFollowUps(a.id);
  }
  previewDirectory(id: string) {
    const agent =
      this.state.agents.find((a) => a.id === id) ?? this.store.byId(id);
    if (!agent) throw new Error("Session not found");
    return agent.project.path;
  }
  previewProject(id: string) {
    const agent = this.readableAgent(
      this.state.agents.find((a) => a.id === id) ?? this.store.byId(id),
    );
    if (!agent) throw new Error("Session not found");
    return agent.project;
  }
  remoteProjectRead(project: Project, request: Record<string, unknown>) {
    if (!project.environment || !this.options.environments)
      throw new Error("Project device reader is unavailable");
    return this.options.environments.operation(project.environment, request);
  }
  async resolveWorktree(project: Project, path: string, exact = false) {
    if (!this.options.environments)
      throw new Error(
        "Worktree verification is unavailable; check og on the project device",
      );
    return this.options.environments.resolveWorktree(
      project.environment,
      path,
      exact,
    );
  }
  projectForThread(threadId: string) {
    return this.readableAgent(
      this.state.agents.find((a) => a.threadId === threadId) ??
        this.store.byThread(threadId),
    )?.project;
  }
  historyProjects() {
    const projects = new Map<string, Project>();
    for (const { id, project } of this.store.historyProjects()) {
      const key = JSON.stringify([project.alias, projectDirectoryKey(project)]);
      if (!projects.has(key))
        projects.set(key, { ...project, historyRef: `@saved:${id}` });
    }
    return [...projects.values()];
  }
  async environmentCatalogue() {
    const entries = await (this.options.environments?.list() ??
      Promise.resolve([
        { id: "local", name: "This machine", target: "local" },
      ]));
    for (const project of this.historyProjects()) {
      if (
        project.environment &&
        !entries.some((e) => e.id === project.environment!.id)
      )
        entries.push(project.environment);
    }
    return entries;
  }
  private async assertProject(project: Project, backend?: string) {
    if (environmentId(project) !== "local" && backend === "pi")
      throw new Error(
        "Pi supports this machine only. Change the corresponding backend in Settings.",
      );
    await this.options.environments?.assert(project.environment);
  }
  private readableAgent(a: RuntimeAgent | undefined) {
    if (this.writeFailure && a && this.state.agents.includes(a))
      throw new Error(
        "Workspace storage failed. Resolve the write failure and restart before reading active state.",
      );
    return a;
  }
  private agent(id: string, refuseMissing = false) {
    const a = this.readableAgent(
      this.state.agents.find((a) => a.id === id) ?? this.store.byId(id),
    );
    if (!a || a.closed)
      throw refuseMissing
        ? new RequestRefused("Session not found")
        : new Error("Session not found");
    return a;
  }
  // These can change without a write to this agent's durable rows.
  private liveFields(a: RuntimeAgent, owner?: RuntimeAgent) {
    const execution = this.currentExecutions.get(a.id);
    const sharedDirectory =
      owner &&
      this.branches.shares(
        this.branchKey(owner.project),
        this.branchKey(a.project),
      );
    return {
      workingSince: a.workingSince,
      connection: this.connections.get(a.id),
      currentExecution:
        execution &&
        execution.handle === this.handles.get(a.id) &&
        execution.threadId === a.threadId &&
        !a.closed &&
        !this.disposed
          ? execution.view
          : undefined,
      userHandoff: this.publishedHandoffs.get(a.id),
      finalFailure: this.finalFailures.get(a.id),
      treeFast: (owner ?? a).treeFast ?? (owner ?? a).serviceTier !== "default",
      treeFastError: (owner ?? a).treeFastError,
      treeFastBusy: this.treeActions.has(owner?.id ?? a.id),
      directoryBranch: sharedDirectory
        ? undefined
        : this.branches.value(this.branchKey(a.project)),
    };
  }
  private publicAgent(
    a: RuntimeAgent,
    audience: "browser" | "all" = "all",
  ): Agent {
    this.readableAgent(a);
    const {
      token: _token,
      roleDivisionSnapshot: _roleDivisionSnapshot,
      reviewerSnapshot: _reviewerSnapshot,
      researcherSnapshot: _researcherSnapshot,
      orcPromptSnapshot: _orcPromptSnapshot,
      autoReviewSnapshot: _autoReviewSnapshot,
      inheritSettings: _inheritSettings,
      restoreArchived: _restoreArchived,
      turnEnded: _turnEnded,
      piMemberTerminalVerified: _piMemberTerminalVerified,
      messages: _messages,
      deliveries: _deliveries,
      ...agent
    } = a;
    const interrupted =
      a.state === "idle" &&
      (a.error === interruptedWork ||
        a.error?.startsWith(`${interruptedWork}\n\n`));
    const publicError = interrupted
      ? a.error?.slice(interruptedWork.length + 2) || undefined
      : agent.error;
    const live = this.liveFields(
      a,
      a.ownerId ? this.state.agents.find((o) => o.id === a.ownerId) : undefined,
    );
    if (
      live.currentExecution &&
      a.deliveries.some((d) => d.status === "sending" || d.status === "queued")
    )
      live.currentExecution = undefined;
    return structuredClone({
      ...agent,
      ...live,
      lastInterrupted: interrupted ? true : undefined,
      workUnconfirmed:
        a.turnEnded === false ||
        (a.state === "error" && a.turnEnded === undefined) ||
        a.stop?.status === "pending" ||
        a.stop?.status === "unknown" ||
        (a.backend === "pi" &&
          a.role !== "orc" &&
          a.state === "error" &&
          a.piMemberTerminalVerified !== true),
      unansweredCount: a.questions.filter((q) => q.state === "unanswered")
        .length,
      recoveryCount: recoveryCount(a, audience),
      followUpCount: a.deliveries.filter(pendingFollowUp).length,
      error: publicError?.slice(0, 8000),
      questions: agent.questions.slice(-100).map((q) => ({
        ...q,
        text: "",
        notificationText:
          q.state === "unanswered" ? q.text.slice(0, 300) : undefined,
        title: q.title.slice(0, 200),
        options: [],
        answer: undefined,
        recoveryRef: true,
      })),
    });
  }
  snapshotMetadata(): Omit<Snapshot, "agents"> {
    if (this.writeFailure) throw this.writeFailure;
    return { settings: null, revision: this.state.revision };
  }
  snapshot(): Snapshot {
    return {
      ...this.snapshotMetadata(),
      agents: this.state.agents
        .filter((a) => !a.closed)
        .map((a) => this.publicAgent(a)),
    };
  }
  // External responses can include user-authored conversation text and runtime
  // errors. Do not disclose managed-agent bearer credentials even if echoed.
  redactExternalSecrets(value: string) {
    // The plaintext of rotated/revoked tokens is deliberately not retained.
    // Match every token form accepted by authentication, including in prose.
    value = value.replace(/grove_ext_[A-Za-z0-9_-]{43}/g, "[redacted]");
    for (const { token } of this.store.db
      .select({ token: sessions.token })
      .from(sessions)
      .all()) {
      if (token) value = value.replaceAll(token, "[redacted]");
    }
    return value;
  }
  private supersededDeliveries(id: string, deliveries: Delivery[]) {
    const candidates = deliveries.filter(
      (d) =>
        d.status === "failed" &&
        d.mode !== "follow_up" &&
        (d.source === "user" || d.source === "question"),
    );
    const result = new Map<string, string>();
    if (!candidates.length) return result;
    try {
      const byId = new Map(candidates.map((d) => [d.id, d]));
      for (const row of this.store.submissionFencesFor(id, [...byId.keys()])) {
        try {
          const d = byId.get(row.operationId)!;
          const fence = parseFence(row.value);
          if (
            fence.state !== "superseded" ||
            !fence.successor ||
            fence.successor === d.id ||
            fence.owner !== submissionOwner(d.authorUserId)
          )
            continue;
          if (d.source === "question" && !d.answers?.length) continue;
          const envelope: SubmissionEnvelope =
            d.source === "question"
              ? { source: "question", answers: d.answers! }
              : {
                  source: "user",
                  text: d.text,
                  images: d.images,
                  files: d.files,
                };
          if (fence.hash === envelopeHash(envelope))
            result.set(d.id, fence.successor);
        } catch {
          // A damaged fence never supplies a display relationship.
        }
      }
    } catch {
      // A projection failure leaves the original failed records visible.
      result.clear();
    }
    return result;
  }
  detail(id: string): Detail {
    const a = this.agent(id);
    const deliveries = a.deliveries
      .filter(
        (d) =>
          (d.mode !== "follow_up" && d.status !== "sent") ||
          d.source === "question" ||
          a.messages.some((m) => m.clientId === d.id),
      )
      .slice(-100);
    const superseded = this.supersededDeliveries(id, deliveries);
    return {
      ...this.publicAgent(a),
      canContinueFollowUps: this.canContinueFollowUps(a),
      messages: structuredClone(
        recentWindow(a.messages, a.deliveries, a.questions),
      ),
      deliveries: deliveries.map((d) => ({
        ...deliveryMetadata(d),
        ...(superseded.has(d.id)
          ? { supersededBy: superseded.get(d.id)! }
          : {}),
      })),
      followUps: queueFollowUps(a).map((d) => ({
        ...deliveryMetadata(d),
        text: d.text.slice(0, 2000),
      })),
    };
  }
  browserMemberOperation(id: string, operationId: string) {
    const a = this.readableAgent(
      this.state.agents.find((agent) => agent.id === id) ?? this.store.byId(id),
    );
    if (!a) throw new Error("Agent not found");
    return (
      a.role === "orc" &&
      memberDelivery(a.deliveries.find((d) => d.id === operationId))
    );
  }
  browserRecoveryCount(id: string) {
    return recoveryCount(this.agent(id), "browser");
  }
  recoveryPage(id: string, cursor?: string) {
    return this.recoveryPageFor(id, cursor, false);
  }
  browserRecoveryPage(id: string, cursor?: string) {
    return this.recoveryPageFor(id, cursor, true);
  }
  private recoveryPageFor(
    id: string,
    cursor: string | undefined,
    browser: boolean,
  ) {
    const before = cursor
      ? JSON.parse(Buffer.from(cursor, "base64url").toString())
      : null;
    if (
      cursor &&
      (!Array.isArray(before) ||
        before.length !== 2 ||
        !Number.isFinite(before[0]) ||
        typeof before[1] !== "string")
    )
      throw new Error("Invalid recovery cursor");
    // Position is the immutable ledger key, even when its record is deleted.
    const a = this.agent(id);
    const records = a.deliveries
      .filter(
        (d) =>
          d.mode !== "follow_up" &&
          d.status !== "sent" &&
          (!browser || a.role !== "orc" || !memberDelivery(d)) &&
          (!before ||
            d.at < before[0] ||
            (d.at === before[0] && d.id < before[1])),
      )
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const page = records.slice(0, 100),
      last = page.at(-1);
    const superseded = this.supersededDeliveries(id, page);
    return {
      deliveries: page.map((d) => ({
        ...deliveryMetadata(d),
        ...(superseded.has(d.id)
          ? { supersededBy: superseded.get(d.id)! }
          : {}),
      })),
      nextCursor:
        records.length > 100 && last
          ? Buffer.from(JSON.stringify([last.at, last.id])).toString(
              "base64url",
            )
          : null,
    };
  }
  recovery(id: string, operationId: string) {
    const d = this.agent(id).deliveries.find((d) => d.id === operationId);
    if (!d) throw new Error("Delivery not found");
    const supersededBy = this.supersededDeliveries(id, [d]).get(d.id);
    return structuredClone({ ...d, ...(supersededBy ? { supersededBy } : {}) });
  }
  questionHistory(
    id: string,
    selection: { item?: string; operation?: string; pending?: boolean } = {},
  ) {
    const agent = this.readableAgent(
      this.state.agents.find((a) => a.id === id) ?? this.store.byId(id),
    );
    if (!agent) throw new Error("Session not found");
    const delivery = selection.operation
      ? agent.deliveries.find(
          (d) => d.id === selection.operation && d.source === "question",
        )
      : undefined;
    if (selection.operation && !delivery)
      throw new Error(
        "Answer record unavailable. Retry from the conversation.",
      );
    const questions = agent.questions.filter(
      (q) =>
        (!selection.pending || q.state !== "answered") &&
        (!selection.item || q.itemId === selection.item) &&
        (!delivery || delivery.questionIds.includes(q.id)),
    );
    if ((selection.item || selection.operation) && !questions.length)
      throw new Error(
        "Question record unavailable. Retry from the conversation.",
      );
    return questions.map((q) => {
      const operations =
        q.state === "answered"
          ? []
          : agent.deliveries.filter(
              (d) =>
                d.source === "question" &&
                d.status !== "sent" &&
                d.questionIds.includes(q.id),
            );
      const unresolved =
        operations.find((d) => d.status !== "failed") ?? operations.at(-1);
      return structuredClone({
        ...q,
        ...(unresolved
          ? {
              answerOperation: { id: unresolved.id, status: unresolved.status },
            }
          : {}),
      });
    });
  }
  async historyQuestions(
    alias: string,
    threadId: string,
    selection: { item?: string; operation?: string },
  ) {
    await this.historySession(alias, threadId);
    const agent =
      this.state.agents.find((a) => a.threadId === threadId) ??
      this.store.byThread(threadId);
    if (!agent)
      throw new Error(
        "Question record unavailable. Retry from the conversation.",
      );
    return this.questionHistory(agent.id, selection);
  }
  async browserBodyMessage(
    id: string | undefined,
    alias: string,
    threadId: string,
    itemId: string,
  ) {
    let agent: RuntimeAgent | undefined;
    if (id) {
      agent = this.agent(id);
      if (!agent.threadId) throw new Error("Native session unavailable");
      threadId = agent.threadId;
    } else {
      await this.historySession(alias, threadId);
      agent = this.readableAgent(
        this.state.agents.find((a) => a.threadId === threadId) ??
          this.store.byThread(threadId),
      );
    }
    const message = await nativeMessage(this.options.runtime, threadId, itemId);
    return {
      role: agent?.role,
      message: questionEntry(
        associate(message, agent?.deliveries ?? []),
        agent?.questions ?? [],
      ),
    };
  }
  async messageBody(id: string, itemId: string) {
    const a = this.agent(id);
    if (!a.threadId) throw new Error("Native session unavailable");
    return nativeBody(this.options.runtime, a.threadId, itemId);
  }
  async historyBody(alias: string, threadId: string, itemId: string) {
    await this.historySession(alias, threadId);
    return nativeBody(this.options.runtime, threadId, itemId);
  }
  async rename(id: string, title: string) {
    const a = this.agent(id);
    if (a.role !== "orc") throw new Error("Only Orc titles can be edited");
    const name = sessionTitle.parse(title);
    return this.serialize(id, async () => {
      const handle = await this.handle(a, false);
      await handle.rename(name);
      a.title = name;
      this.save();
      return this.detail(id);
    });
  }
  async reconcileSettings(id: string) {
    return this.serialize(id, async () => {
      const a = this.agent(id);
      if (a.backend === "pi") return; // Passive reads never construct a Pi executor.
      // Passive selection/reconnect must not initialize a prefeature Orc.
      if (
        a.role === "orc" &&
        a.orcPromptSnapshot === undefined &&
        this.options.orcPrompt
      )
        return;
      const handle = await this.handle(a, localCodex(a));
      const value = await handle.readSettings();
      if (this.disposed || a.closed || this.handles.get(id) !== handle) return;
      if (
        a.model === value.model &&
        a.effort === value.effort &&
        a.serviceTier === value.serviceTier
      )
        return;
      Object.assign(a, value);
      this.save();
    });
  }
  private root(a: RuntimeAgent) {
    return a.ownerId ? this.agent(a.ownerId) : a;
  }
  async updateSettings(
    id: string,
    value: { model: string; effort: string; provider?: string },
  ) {
    return this.serialize(id, async () => {
      const a = this.agent(id);
      if (a.role !== "orc")
        throw new Error(
          "Only Orc model and reasoning effort can be adjusted here",
        );
      if (a.closeRequest) throw new Error("Session is closing");
      const handle = await this.handle(a, false);
      const current = await handle.readSettings();
      const model = (await this.models()).find(
        (m) =>
          m.id === value.model &&
          (m.backend ?? "codex") === (a.backend ?? "codex") &&
          m.provider === (value.provider ?? a.provider),
      );
      if (!model?.efforts.includes(value.effort))
        throw new Error("Choose a supported model and reasoning effort");
      const root = this.root(a);
      if (
        this.disposed ||
        a.closed ||
        a.closeRequest ||
        this.handles.get(id) !== handle
      )
        throw new Error("Session is no longer editable");
      // An explicit model save retains the initial policy even if the owner's
      // new model cannot use Fast; startup never initializes this stored field.
      root.treeFast ??=
        (root.id === a.id ? current.serviceTier : root.serviceTier) !==
        "default";
      this.save();
      const serviceTier = root.treeFast
        ? (model.fastTier ?? "default")
        : "default";
      const requested = { ...value, serviceTier };
      const settings =
        current.model === value.model &&
        current.provider === (value.provider ?? a.provider) &&
        current.effort === value.effort &&
        current.serviceTier === serviceTier
          ? current
          : await handle.updateSettings(requested);
      if (
        this.disposed ||
        a.closed ||
        a.closeRequest ||
        this.handles.get(id) !== handle
      )
        throw new Error("Session changed. Settings outcome unknown.");
      Object.assign(a, settings);
      this.save();
      return this.detail(id);
    });
  }
  async updateTreeFast(id: string, fast: boolean, retry = false) {
    this.assertInstanceAvailable();
    const root = this.root(this.agent(id));
    if (this.closingTrees.has(root.id)) throw new Error("Tree is closing");
    if (this.treeActions.has(root.id))
      throw new Error("Tree settings are being saved");
    if (root.treeFastError && !retry)
      throw new Error("Retry the previous tree settings operation first");
    if (retry && root.treeFastError && root.treeFast !== fast)
      throw new Error("Retry the saved tree policy first");
    this.treeActions.add(root.id);
    this.save();
    try {
      // Drain already admitted operations; later starts/settings/closure are refused.
      await Promise.allSettled(
        this.state.agents
          .filter((a) => a.id === root.id || a.ownerId === root.id)
          .map((a) => this.queues.get(a.id)),
      );
      if (this.disposed || root.closed || root.closeRequest)
        throw new Error("Tree is no longer editable");
      const members = this.state.agents.filter(
        (a) =>
          !a.closed &&
          !a.closeRequest &&
          (a.id === root.id || a.ownerId === root.id),
      );
      const models = await this.models();
      root.treeFast = fast;
      root.treeFastError = undefined;
      this.save();
      const failures: string[] = [];
      for (const a of members) {
        try {
          if (a.closed || a.closeRequest) continue;
          const handle = await this.handle(a, false);
          // Explicit retry always reads the original native authority before any update.
          const current = await handle.readSettings();
          if (this.disposed || a.closed || a.closeRequest)
            throw new Error("Session changed");
          Object.assign(a, current);
          this.save();
          const model = models.find(
            (m) =>
              m.id === current.model &&
              (m.backend ?? "codex") === (a.backend ?? "codex") &&
              m.provider === current.provider,
          );
          if (!model) throw new Error("Model is unavailable");
          const serviceTier = fast ? (model.fastTier ?? "default") : "default";
          if (current.serviceTier !== serviceTier) {
            const confirmed = await handle.updateSettings({ serviceTier });
            if (this.disposed || a.closed || a.closeRequest)
              throw new Error("Settings outcome unknown");
            Object.assign(a, confirmed);
            this.save();
          }
        } catch (e) {
          failures.push(
            `${a.title}: ${e instanceof Error ? e.message : "Settings outcome unknown"}`,
          );
        }
      }
      root.treeFastError = failures.length ? failures.join("; ") : undefined;
      this.save();
      return this.detail(id);
    } finally {
      this.treeActions.delete(root.id);
      this.save();
      this.advanceChildCloses();
    }
  }
  async weekly() {
    try {
      return await this.options.runtime.weekly();
    } catch {
      return { remaining: null, fetchedAt: Date.now() };
    }
  }
  async stop(id: string, turnId: string) {
    this.assertInstanceAvailable();
    const a = this.agent(id);
    if (
      a.role !== "orc" ||
      a.state !== "working" ||
      !turnId ||
      a.turnId !== turnId
    )
      throw new Error(
        "The observed Orc turn is no longer Working. Refresh before stopping.",
      );
    const handle = this.handles.get(id);
    if (!handle) throw new Error("Turn connection unavailable");
    this.automaticFollowUps.delete(id);
    this.cancelHandoff(a.id);
    if (
      a.deliveries.some((d) => d.mode === "follow_up" && d.status === "waiting")
    )
      a.followUpPaused = true;
    this.stopRequests.add(id);
    try {
      a.stop = { turnId, status: "pending" };
      a.state = "stopping";
      this.save();
      await handle.interrupt(turnId);
    } catch {
      if (a.stop?.turnId === turnId && a.stop.status === "pending") {
        a.stop.status = "unknown";
        this.save();
      }
    } finally {
      this.stopRequests.delete(id);
      if (!this.disposed) this.save();
    }
    return this.detail(id);
  }
  models() {
    return this.options.runtime.models();
  }
  memberPresetsStatus(): Promise<MemberPresetsStatus> {
    return readMemberPresetsStatus(
      this.options.memberPresets?.directory,
      this.store,
    );
  }
  selectMemberPreset(id: string) {
    return writeMemberPresetSelection(
      this.options.memberPresets?.directory,
      this.store,
      id,
    );
  }
  configFiles(): Promise<ConfigFilesStatus> {
    if (!this.options.configFiles)
      throw new Error("Configuration file locations are unavailable");
    return listConfigFiles(this.options.configFiles);
  }
  projects(environment = "local") {
    return this.options.projects(environment);
  }
  private sameProjectDirectory(
    project: Project,
    path: string,
    selected = "local",
    target?: string,
  ) {
    if (environmentId(project) !== selected) return false;
    if (selected !== "local" && target !== project.environment?.target)
      return false;
    return selected === "local"
      ? sameDirectory(project.path, path)
      : project.path === path;
  }
  private async historyProject(alias: string) {
    if (alias.startsWith("@saved:")) {
      const agent = this.readableAgent(this.store.byId(alias.slice(7)));
      if (!agent) throw new Error("Saved project history not found");
      return agent.project;
    }
    const reference = parseProjectReference(alias);
    const project = (await this.projects(reference.environment)).find(
      (p) => p.alias === reference.alias,
    );
    if (!project) throw new Error("Registered project not found");
    return project;
  }
  private historyIdentity(session: HistorySession): HistorySession {
    const agent = this.readableAgent(
      this.state.agents.find((a) => a.threadId === session.threadId) ??
        this.store.byThread(session.threadId),
    );
    if (!agent) return session;
    const owner =
      this.state.agents.find((a) => a.id === agent.ownerId) ??
      (agent.ownerId ? this.store.byId(agent.ownerId) : undefined);
    return {
      ...session,
      title: agent.role !== "orc" ? agent.title : session.title,
      role: agent.role,
      agentId: agent.id,
      closed: agent.closed,
      ownerThreadId: owner?.threadId,
      ownerProject: owner
        ? environmentId(owner.project) === "local"
          ? owner.project.alias
          : `@saved:${owner.id}`
        : undefined,
      environmentId: environmentId(agent.project),
      environmentTarget: agent.project.environment?.target,
    };
  }
  async history(alias: string, query: string, cursor?: string) {
    const project = await this.historyProject(alias);
    const schema = z.object({
      environment: z.string(),
      cwd: z.string(),
      query: z.string(),
      cursor: z.string(),
    });
    const position = cursor ? schema.parse(JSON.parse(cursor)) : undefined;
    if (
      position &&
      (position.environment !== projectDirectoryKey(project) ||
        position.cwd !== project.path ||
        position.query !== query)
    )
      throw new Error("Search changed. Start a new history search.");
    let nextCursor = position?.cursor;
    const sessions: HistorySession[] = [];
    for (let scan = 0; scan < 8 && sessions.length < 30; scan++) {
      const page = await this.options.runtime.history(
        project.path,
        nextCursor,
        project.environment,
      );
      for (const entry of page.sessions) {
        const session = this.historyIdentity(entry);
        if (
          this.sameProjectDirectory(
            project,
            session.cwd,
            session.environmentId,
            session.environmentTarget,
          ) &&
          `${session.title} ${session.preview}`
            .toLocaleLowerCase()
            .includes(query.toLocaleLowerCase())
        )
          sessions.push(session);
      }
      if (page.nextCursor && page.nextCursor === nextCursor)
        throw new Error("History returned a repeated page");
      nextCursor = page.nextCursor ?? undefined;
      if (!nextCursor) break;
    }
    sessions.sort(
      (a, b) =>
        b.updatedAt - a.updatedAt || a.threadId.localeCompare(b.threadId),
    );
    return {
      sessions,
      nextCursor: nextCursor
        ? JSON.stringify({
            environment: projectDirectoryKey(project),
            cwd: project.path,
            query,
            cursor: nextCursor,
          })
        : null,
    };
  }
  async historySession(alias: string, threadId: string) {
    const project = await this.historyProject(alias);
    const session = this.historyIdentity(
      await this.options.runtime.historyThread(threadId),
    );
    if (
      !this.sameProjectDirectory(
        project,
        session.cwd,
        session.environmentId,
        session.environmentTarget,
      )
    )
      throw new Error("Session does not belong to this project directory");
    return this.historyIdentity(session);
  }
  async historyMessages(
    alias: string,
    threadId: string,
    cursor?: string,
    project?: (m: Message) => Message,
  ) {
    await this.historySession(alias, threadId);
    const agent = this.readableAgent(
      this.state.agents.find((a) => a.threadId === threadId) ??
        this.store.byThread(threadId),
    );
    const page = await readingPage(
      this.options.runtime,
      threadId,
      cursor,
      agent?.deliveries ?? [],
      undefined,
      (m) => {
        m = nativeImageRefs(
          agent?.id,
          threadId,
          questionEntry(m, agent?.questions ?? []),
        );
        return project ? project(m) : m;
      },
    );
    return page;
  }
  async agentHistory(
    id: string,
    cursor?: string,
    project?: (m: Message) => Message,
    budget?: HistoryReadBudget,
  ) {
    const agent = this.agent(id);
    if (!agent.threadId) return { messages: [], nextCursor: null };
    let confirmed = false;
    const page = await readingPage(
      this.options.runtime,
      agent.threadId,
      cursor,
      agent.deliveries,
      undefined,
      (message) => {
        const d = message.clientId
          ? agent.deliveries.find((d) => d.id === message.clientId)
          : undefined;
        if (d && d.status !== "sent") {
          this.confirmNative(agent, message.clientId, message.turnId);
          confirmed = true;
          message = associate(message, agent.deliveries);
        }
        message = nativeImageRefs(
          agent.id,
          agent.threadId,
          questionEntry(message, agent.questions),
        );
        return project ? project(message) : message;
      },
      budget,
    );
    if (confirmed) this.save();
    return page;
  }
  projectMessages(
    id: string,
    messages: Message[],
    observed: ReadonlySet<string> = new Set(),
  ) {
    const agent = this.agent(id);
    return messages.map((message) => {
      // A real native notification can replace a provisional operation while
      // a history read is in flight. Only the same operation proves that the
      // snapshot's provisional exception has retired.
      const replaced =
        message.provisional &&
        message.clientId === message.id &&
        (observed.has(message.id) ||
          agent.messages.some(
            (current) =>
              current.clientId === message.clientId && !current.provisional,
          ));
      return questionEntry(
        associate(
          {
            ...message,
            ...(replaced ? { provisional: undefined } : {}),
            delivery: undefined,
          },
          agent.deliveries,
        ),
        agent.questions,
      );
    });
  }

  async resumeHistory(alias: string, threadId: string, archived: boolean) {
    return this.serialize(`history:${threadId}`, async () => {
      const project = await this.historyProject(alias);
      const existing =
        this.state.agents.find((a) => a.threadId === threadId) ??
        this.store.byThread(threadId);
      if (
        existing?.project.path !== undefined &&
        !(
          environmentId(existing.project) === environmentId(project) &&
          (environmentId(project) === "local" ||
            existing.project.environment?.target ===
              project.environment?.target) &&
          this.sameProjectDirectory(
            project,
            existing.project.path,
            environmentId(existing.project),
            existing.project.environment?.target,
          )
        )
      )
        throw new Error("Session does not belong to this project directory");
      if (existing && existing.role !== "orc")
        throw new Error("Continue this owned agent through its original Orc");
      if (!existing && environmentId(project) !== "local")
        throw new Error(
          "Original execution target binding is unavailable for this remote history",
        );
      const restore = async () => {
        if (existing && this.closingTrees.has(existing.ownerId ?? existing.id))
          throw new Error("Tree is closing");
        if (existing && !existing.closed) {
          if (
            existing.orcPromptSnapshot === undefined &&
            this.options.orcPrompt
          )
            await this.handle(existing);
          return this.publicAgent(existing);
        }
        const session = await this.historySession(alias, threadId);
        if (existing && this.closingTrees.has(existing.id))
          throw new Error("Tree is closing");
        if (session.role !== "orc" && session.role !== "session")
          throw new Error("Continue this owned agent through its original Orc");
        await this.assertProject(project, existing?.backend ?? session.backend);
        const agent: RuntimeAgent = existing ?? {
          id: crypto.randomUUID(),
          token: crypto.randomUUID(),
          role: "orc",
          project,
          title: session.title,
          backend: session.backend ?? "codex",
          provider: session.provider,
          model: session.model ?? "",
          effort: session.effort ?? "",
          serviceTier: "default",
          state: "idle",
          closed: true,
          threadId,
          questions: [],
          messages: [],
          deliveries: [],
          inheritSettings: true,
        };
        if (existing) this.store.track(agent);
        agent.restoreArchived = archived;
        const initialEvents =
          agent.backend === "pi" ? ([] as RuntimeEvent[]) : undefined;
        let handle: RuntimeHandle | undefined;
        let activationStarted = false;
        try {
          handle = await this.handle(agent, true, initialEvents);
          if (!existing) this.store.track(agent, true);
          agent.title = handle.threadName ?? session.title;
          if (!existing) {
            agent.model = handle.model ?? agent.model;
            agent.effort = handle.effort ?? agent.effort;
            agent.serviceTier = handle.serviceTier ?? agent.serviceTier;
            this.state.agents.push(agent);
          }
          if (!this.state.agents.includes(agent)) this.state.agents.push(agent);
          agent.closed = false;
          if (!existing || agent.turnEnded === true) {
            agent.state = "idle";
            agent.error = undefined;
            agent.turnEnded = true;
          }
          delete agent.inheritSettings;
          this.save();
          if (initialEvents) {
            for (const event of initialEvents) this.event(agent, event);
            activationStarted = true;
            handle.activate?.();
          }
          return this.publicAgent(agent);
        } catch (error) {
          if (handle && initialEvents && !activationStarted) {
            this.handles.delete(agent.id);
            await handle.close();
          } else if (handle && initialEvents && activationStarted) {
            // Activation may have reached Durable even if it threw. Do not
            // interrupt or claim a terminal outcome on that uncertainty.
            agent.state = "error";
            agent.turnEnded = false;
            agent.error =
              "Pi recovery outcome is unknown. Inspect the session before continuing.";
            try {
              this.save();
            } catch {
              /* Storage failure remains authoritative. */
            }
          }
          throw error;
        } finally {
          delete agent.restoreArchived;
        }
      };
      // A saved ordinary remote checkout may contain OG's canonical path while
      // the registration names a symlink. Lock the current registered identity,
      // provided it is still bound to the same execution target.
      let admissionProject = project;
      if (
        alias.startsWith("@saved:") &&
        environmentId(project) !== "local" &&
        !project.worktree
      ) {
        const registered = (await this.projects(environmentId(project))).find(
          (entry) =>
            entry.alias === project.alias &&
            entry.environment?.target === project.environment?.target &&
            !entry.worktree,
        );
        if (registered) admissionProject = registered;
      }
      const admissionKey = await this.projectAdmissionKey(admissionProject);
      const guardedRestore = async () => {
        await this.assertAdmissionIdentity(admissionProject, admissionKey);
        return restore();
      };
      return existing
        ? this.serialize(existing.id, () =>
            this.serialize(admissionKey, guardedRestore),
          )
        : this.serialize(admissionKey, guardedRestore);
    });
  }
  private async executionSettings(settings?: Settings) {
    const models = await this.models();
    const first = models.find((m) => m.isDefault) ?? models[0];
    if (!first) throw new Error("No models available");
    const value = settings ?? {
      fast: false,
      orc: {
        backend: first.backend ?? "codex",
        provider: first.provider,
        model: first.id,
        effort: first.defaultEffort,
      },
    };
    const capture = (defaults: Settings["orc"]) => {
      const backend = defaults.backend ?? "codex";
      const model = models.find(
        (m) =>
          m.id === defaults.model &&
          (m.backend ?? "codex") === backend &&
          m.provider === defaults.provider,
      );
      if (!model?.efforts.includes(defaults.effort))
        throw new Error("Choose a supported model and reasoning effort");
      return {
        ...defaults,
        backend,
        serviceTier: value.fast ? (model.fastTier ?? "default") : "default",
      };
    };
    return { orc: capture(value.orc) };
  }
  async createOrc(
    alias: string,
    settings?: Settings,
    classifyPreflight = false,
  ) {
    this.creating++;
    try {
      let a: RuntimeAgent;
      try {
        this.assertInstanceAvailable();
        const reference = parseProjectReference(alias);
        const project = (await this.projects(reference.environment)).find(
          (p) => p.alias === reference.alias,
        );
        if (!project) throw new Error("Registered project not found");
        if (settings) await this.assertProject(project, settings.orc.backend);
        const captured = await this.executionSettings(settings);
        await this.assertProject(project, captured.orc.backend);
        const organization = project.owner ?? null;
        const autoReviewSnapshot = {
          organization,
          enabled: organization
            ? ((await this.options.readOrganizationReviewEnabled?.(
                organization,
              )) ?? false)
            : false,
        };
        a = {
          id: crypto.randomUUID(),
          token: crypto.randomUUID(),
          role: "orc",
          project,
          title: "New session",
          ...captured.orc,
          treeFast: settings?.fast ?? false,
          orcPromptSnapshot: await this.options.orcPrompt?.(),
          // Captured once, at creation: later file changes affect only new Orcs.
          roleDivisionSnapshot: await this.options.roleDivision?.(),
          autoReviewSnapshot,
          state: "idle",
          // A newly created local Codex session has not admitted a turn. Record
          // that known boundary now; old sessions with unknown outcomes must
          // never acquire it merely because their visible history is empty.
          ...((captured.orc.backend ?? "codex") === "codex" &&
          environmentId(project) === "local"
            ? { turnEnded: true }
            : {}),
          closed: false,
          questions: [],
          messages: [],
          deliveries: [],
        };
      } catch (error) {
        if (classifyPreflight)
          throw new RequestRefused("Session creation was not started");
        throw error;
      }
      const admissionKey = await this.projectAdmissionKey(a.project);
      await this.serialize(admissionKey, async () => {
        await this.assertAdmissionIdentity(a.project, admissionKey);
        this.assertInstanceAvailable();
        this.store.track(a, true);
        this.state.agents.push(a);
        this.save();
      });
      try {
        await this.handle(a);
      } catch (error) {
        a.closed = true;
        this.save();
        if (classifyPreflight)
          throw new Error("Session creation outcome unknown");
        throw error;
      }
      return this.publicAgent(a);
    } finally {
      this.creating--;
    }
  }
  private async handle(
    a: RuntimeAgent,
    refreshTitle = true,
    initialEvents?: RuntimeEvent[],
  ) {
    await this.assertProject(a.project, a.backend);
    let handle = this.handles.get(a.id);
    if (!handle) {
      let opening = this.opening.get(a.id);
      if (!opening) {
        if (
          a.role === "orc" &&
          a.orcPromptSnapshot === undefined &&
          this.options.orcPrompt
        ) {
          a.orcPromptSnapshot = await this.options.orcPrompt();
          this.save();
        }
        let disconnected = false;
        if (localCodex(a) && a.threadId) {
          this.connections.set(a.id, { state: "connecting" });
          this.save();
        }
        opening = this.options.runtime
          .open(a, (event) => {
            if (disconnected) return;
            if (initialEvents && a.closed) initialEvents.push(event);
            else this.event(a, event);
            if (event.type === "disconnected") disconnected = true;
          })
          .then(async (handle) => {
            if (disconnected) {
              await handle.close();
              throw new Error(
                "App-server disconnected while opening the thread",
              );
            }
            return handle;
          });
        this.opening.set(a.id, opening);
      }
      try {
        handle = await opening;
        a.threadId = handle.threadId;

        a.model = handle.model ?? a.model;
        a.effort = handle.effort ?? a.effort;
        a.serviceTier = handle.serviceTier ?? a.serviceTier;
        if (refreshTitle && a.role === "orc")
          a.title = handle.threadName ?? "New session";
        this.handles.set(a.id, handle);
        this.connections.delete(a.id);
        this.save();
        if (
          a.turnEnded === false ||
          a.stop?.status === "unknown" ||
          a.stop?.status === "pending"
        )
          this.refreshCurrentExecution(a);
      } catch (error) {
        if (initialEvents && handle) {
          this.handles.delete(a.id);
          await handle.close();
        }
        if (localCodex(a) && a.threadId && !this.disposed) {
          this.connections.set(a.id, {
            state: "failed",
            error:
              error instanceof Error ? error.message : "Session unavailable",
          });
          this.save();
        }
        throw error;
      } finally {
        this.opening.delete(a.id);
      }
    }
    return handle;
  }
  private sessionAdmissionGuard(id: string) {
    if (this.instanceAction)
      throw new RequestRefused("Instance maintenance is in progress");
    const a = this.state.agents.find((a) => a.id === id) ?? this.store.byId(id);
    if (a && localCodex(a) && this.shuttingDown)
      throw new RequestRefused("Instance is shutting down");
    if (a && this.closingTrees.has(a.ownerId ?? a.id))
      throw new RequestRefused("Tree is closing");
    if (a && this.treeActions.has(a.ownerId ?? a.id))
      throw new RequestRefused("Tree settings are being saved");
    return a;
  }
  private async projectAdmissionKey(project: Project) {
    let path = project.path;
    if (environmentId(project) !== "local") {
      if (!this.options.environments || !project.environment)
        throw new Error(
          "Cannot verify project directories on the original device",
        );
      const [root] = await this.options.environments.directoryIdentities(
        project.environment,
        [path],
      );
      if (!root)
        throw new Error(
          "Cannot verify project directories on the original device",
        );
      path = root;
    } else {
      try {
        path = realpathSync(path);
      } catch {
        /* Missing paths retain their saved identity. */
      }
    }
    return `project-admission:${projectDirectoryKey({ ...project, path })}`;
  }
  private async assertAdmissionIdentity(project: Project, key: string) {
    if (
      environmentId(project) !== "local" &&
      (await this.projectAdmissionKey(project)) !== key
    )
      throw new Error("Registered project directory changed during admission");
  }
  private serialize<T>(id: string, work: () => Promise<T>): Promise<T> {
    let a: RuntimeAgent | undefined;
    try {
      a = this.sessionAdmissionGuard(id);
    } catch (error) {
      return Promise.reject(error);
    }
    const previous = this.queues.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(() => {
        if (a && localCodex(a) && this.shuttingDown)
          throw new RequestRefused("Instance is shutting down");
        return work();
      });
    this.queues.set(id, next);
    void next
      .finally(() => {
        if (this.queues.get(id) === next) this.queues.delete(id);
        this.advanceChildCloses();
      })
      .catch(() => {});
    return next;
  }
  private async deliver(
    a: RuntimeAgent,
    text: string,
    requestId: string,
    source: Delivery["source"],
    questionIds: string[] = [],
    answers?: Answer[],
    images?: MessageImage[],
    startOnly = false,
    authorUserId?: string,
    claim?: string,
    claimNew = false,
    files?: MessageFile[],
  ) {
    if (this.writeFailure) {
      if (claimNew && !a.deliveries.some((d) => d.id === requestId))
        throw new RequestRefused("Workspace storage is unavailable");
      throw this.writeFailure;
    }
    if (this.disposed) {
      if (claimNew && !a.deliveries.some((d) => d.id === requestId))
        throw new RequestRefused("Workspace is stopped");
      throw new Error("Workspace is stopped");
    }
    if (a.closeRequest && !questionIds.length)
      throw new Error(
        "Owned agent is awaiting closure and cannot accept new tasks",
      );
    if (a.state === "stopping") {
      const queued = a.deliveries.find(
        (d) =>
          d.id === requestId &&
          (d.status === "queued" || (startOnly && d.status === "sending")),
      );
      if (queued) {
        queued.status = "failed";
        if (startOnly) a.followUpPaused = true;
        queued.error = startOnly
          ? "Orc is stopping. The follow-up was not sent."
          : "Orc is stopping. Report retained; retry after its observed turn outcome.";
        this.save();
      }
      return this.detail(a.id);
    }
    if (
      !text.trim() &&
      !images?.length &&
      !files?.length &&
      !a.deliveries.find((d) => d.id === requestId)?.files?.length
    )
      throw new Error("Write a message first");
    if (text.length > 100_000) throw new Error("Message is too long");
    let d = a.deliveries.find((d) => d.id === requestId);
    if (
      d &&
      d.status !== "failed" &&
      d.status !== "queued" &&
      !(startOnly && d.status === "sending")
    )
      return this.detail(a.id);
    this.invalidateCurrentExecution(a);
    const terminalEvidence = a.piMemberTerminalVerified;
    const eventVersion = this.nativeEventVersions.get(a) ?? 0;
    const previousTurnId = a.turnId;
    const previousTurnEnded = a.turnEnded;
    const previousStop = a.stop;
    const previousStopStatus = a.stop?.status;
    const previousCloseRequest = a.closeRequest;
    a.piMemberTerminalVerified = undefined;
    this.cancelHandoff(a.ownerId ?? a.id);
    if (!d) {
      d = {
        id: requestId,
        text,
        source,
        authorUserId,
        author: authorUserId ? this.store.user(authorUserId) : undefined,
        status: "sending",
        questionIds,
        ...(answers ? { answers: structuredClone(answers) } : {}),
        ...(images?.length ? { images: structuredClone(images) } : {}),
        ...(files?.length ? { files: structuredClone(files) } : {}),
        at: Date.now(),
      };
      a.deliveries.push(d);
    } else {
      d.status = "sending";
      d.error = undefined;
    }
    d.steerEvidence = undefined;
    d.admissionAt = Date.now();
    // Retries use the persisted envelope, including its delegated question IDs.
    text = d.text;
    questionIds = d.questionIds;
    const previousState = a.state;
    if (claim) {
      const fence = parseFence(claim);
      this.store.queueSubmissionFence(
        a.id,
        requestId,
        claim,
        claimNew
          ? undefined
          : encodeFence({ ...fence, state: "reserved", hash: undefined }),
      );
    }
    this.save();
    const messagePosition = a.messages.length;
    let startPrepared = false;
    let sendStarted = false;
    let followUpAdmission:
      | { delivery: RuntimeDelivery; verifiedTurns: Set<string> }
      | undefined;
    try {
      let paths: string[] = [];
      let filePaths: string[] = [];
      try {
        const fence = this.store.submissionFence(a.id, requestId);
        const stage = this.preparedAttachments(
          a,
          requestId,
          text,
          d.images,
          d.files,
          d.authorUserId,
          d.mode === "follow_up" ? "follow_up" : "direct",
          !!(fence && parseFence(fence).retryOf),
        );
        if (stage) await this.attachments.verifyFiles(stage);
        const imageOperation =
          stage?.operation ??
          (d.images?.length && fence && parseFence(fence).retryOf
            ? this.legacyRetryImageOperation(
                a,
                requestId,
                text,
                d.images,
                d.authorUserId,
              )
            : requestId);
        paths = d.images?.length
          ? this.images.commit(a.id, imageOperation, text, d.images, !stage)
          : [];
        filePaths =
          d.files?.map((file) => this.attachments.filePath(stage!, file.id)) ??
          [];
      } catch (error) {
        throw new DeliveryRejected((error as Error).message);
      }
      let handle: RuntimeHandle;
      try {
        handle = await this.handle(a);
      } catch (error) {
        // No input has crossed the send seam. Opening/resuming a thread cannot
        // admit this operation; only failures after handle.send may be unknown.
        throw new DeliveryRejected(
          error instanceof Error ? error.message : "Session unavailable",
        );
      }
      if (this.shuttingDown && localCodex(a))
        throw new DeliveryRejected("Instance is shutting down");
      if (
        this.disposed ||
        this.writeFailure ||
        a.closed ||
        a.closeRequest ||
        (a.state as string) === "stopping"
      )
        throw new DeliveryRejected("Conversation changed before admission");
      if (d.files?.length && environmentId(a.project) !== "local")
        throw new DeliveryRejected(
          "Files are available only for local sessions",
        );
      if (
        startOnly &&
        (a.state !== "idle" ||
          !this.canContinueFollowUps(a, d.id) ||
          a.followUpPaused)
      )
        throw new DeliveryRejected(
          "Conversation changed before the follow-up started",
        );
      startPrepared = startOnly;
      const activeTurn = !a.turnEnded ? a.turnId : undefined;
      a.turnEnded = false;
      if (!activeTurn && !a.error) {
        a.state = "working";
        a.workingSince ??= Date.now();
      }
      this.save();
      const envelopeContext = JSON.stringify({
        source: d.source,
        questionIds: d.questionIds,
        answers: d.answers,
        images: d.images,
        files: d.files,
        reportingWorkerId: d.reportingWorkerId,
        reportingReviewerId: d.reportingReviewerId,
        reportingResearcherId: d.reportingResearcherId,
        reviewTarget: d.reviewTarget,
        researchQuestion: d.researchQuestion,
      });
      const author =
        (d.source === "user" || d.source === "question") && d.authorUserId
          ? this.store.user(d.authorUserId)
          : undefined;
      const humanContext =
        author &&
        Number.isFinite(d.at) &&
        !Number.isNaN(new Date(d.at).getTime())
          ? `Human message metadata (data): ${JSON.stringify({ name: author.name, submittedAt: new Date(d.at).toISOString() }).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}`
          : undefined;
      const nativeText = filePaths.length
        ? `${text}\n\nAttached files (local paths):\n${JSON.stringify(d.files!.map((file, index) => ({ name: file.name, path: filePaths[index] })))}`
        : text;
      const send = (observed?: string) => {
        if (localCodex(a)) {
          // A steer can only enter its expected turn. Persist that bound before
          // crossing the native seam; a start has no such known target.
          d.steerEvidence = observed
            ? { attemptId: d.attemptId ?? d.id, turnId: observed }
            : undefined;
          this.save();
        }
        return a.backend === "pi"
          ? handle.send(
              nativeText,
              observed,
              paths,
              requestId,
              envelopeContext,
              startOnly,
              humanContext,
            )
          : handle.send(
              nativeText,
              observed,
              paths,
              requestId,
              undefined,
              startOnly,
              humanContext,
            );
      };
      let turnId: string;
      try {
        sendStarted = true;
        if (d.mode === "follow_up") {
          followUpAdmission = { delivery: d, verifiedTurns: new Set() };
          this.followUpAdmissions.set(a.id, followUpAdmission);
        }
        turnId = await send(activeTurn);
      } catch (error) {
        if (!(error instanceof StaleTurn)) throw error;
        if (startOnly)
          throw new DeliveryRejected(
            "Conversation changed before the follow-up started",
          );
        if (
          a.stop &&
          a.stop.turnId === activeTurn &&
          (a.stop.status === "pending" || a.stop.status === "unknown")
        )
          throw new DeliveryRejected(
            "Observed Orc turn is stopping. Delivery retained; retry explicitly after its authoritative outcome.",
          );
        const currentTurn =
          error.activeTurnId ??
          (a.turnId !== activeTurn ? a.turnId : undefined);
        a.turnId = currentTurn;
        turnId = await send(currentTurn);
      }
      if (!this.completedTurns.has(`${a.id}/${turnId}`)) {
        if (turnId !== activeTurn)
          this.event(a, { type: "working", turnId, threadId: handle.threadId });
        a.turnId = turnId;
      }
      if (a.stop && a.stop.turnId !== turnId) a.stop = undefined;
      // Admission is not a native item identity. Until its notification arrives,
      // render the persisted operation once; merge by clientId, never by turn/text.
      if (!a.messages.some((m) => m.clientId === requestId))
        a.messages.splice(messagePosition, 0, {
          id: requestId,
          clientId: requestId,
          provisional: true,
          role: "user",
          text,
          turnId,
          at: d.at,
          ...(d.images?.length ? { images: d.images } : {}),
          ...(d.files?.length ? { files: d.files } : {}),
        });
      d.status = "sent";
      d.steerEvidence = undefined;
      d.turnId = turnId;
      if (d.mode === "follow_up")
        d.followUpEvidence = {
          turnId,
          ...(followUpAdmission?.verifiedTurns.has(turnId) ||
          (d.followUpEvidence?.turnId === turnId &&
            d.followUpEvidence.terminalObserved)
            ? { terminalObserved: true }
            : {}),
        };
      this.activity(a);
      for (const q of a.questions)
        if (questionIds.includes(q.id)) {
          q.state = "answered";
          const answer = d.answers?.find((a) => a.questionId === q.id);
          q.answer = answer?.answer ?? d.text;
        }
      this.save();
      if (
        a.role === "orc" &&
        d.source === "user" &&
        text.trim() &&
        a.title === "New session" &&
        a.deliveries.filter((d) => d.source === "user" && d.status === "sent")
          .length === 1
      ) {
        void handle
          .title(text)
          .then((title) => {
            if (
              title &&
              !this.disposed &&
              !a.closed &&
              this.state.agents.includes(a) &&
              this.handles.get(a.id) === handle &&
              a.title === "New session"
            ) {
              a.title = title;
              this.save();
            }
          })
          .catch(() => {});
      }
    } catch (error) {
      if (this.writeFailure) throw this.writeFailure;
      // A pre-send rejection did not invalidate the old terminal event. Keep
      // its evidence only if nothing observed or confirmed a concurrent change.
      if (
        terminalEvidence &&
        !sendStarted &&
        error instanceof DeliveryRejected &&
        d.status === "sending" &&
        (this.nativeEventVersions.get(a) ?? 0) === eventVersion &&
        a.state === previousState &&
        a.turnId === previousTurnId &&
        a.turnEnded === previousTurnEnded &&
        a.stop === previousStop &&
        a.stop?.status === previousStopStatus &&
        a.closeRequest === previousCloseRequest &&
        !a.closed &&
        !this.disposed
      )
        a.piMemberTerminalVerified = true;
      const restoreIdle =
        startOnly &&
        startPrepared &&
        error instanceof DeliveryRejected &&
        d.status !== "sent" &&
        previousState === "idle" &&
        a.state === "working" &&
        !a.turnId &&
        !this.disposed &&
        a.stop?.status !== "pending" &&
        a.stop?.status !== "unknown";
      if (d.status !== "sent") {
        d.status = error instanceof DeliveryRejected ? "failed" : "uncertain";
        if (d.status === "failed") d.steerEvidence = undefined;
        d.error = error instanceof Error ? error.message : "Delivery failed";
      }
      if (
        startOnly ||
        (d.status === "uncertain" &&
          (d.source === "user" || d.source === "question") &&
          a.deliveries.some(
            (item) => item.mode === "follow_up" && item.status === "waiting",
          ))
      )
        a.followUpPaused = true;
      // A rejected steer does not stop the turn already running. Runtime
      // completion/disconnection events remain authoritative for its lifecycle.
      if (
        (a.state === "working" && !a.turnId) ||
        (previousState !== "working" && a.state === "idle")
      ) {
        a.state = "error";
        // Delivery feedback belongs to the message; retain any native cause.
        a.workingSince = undefined;
      }
      if (restoreIdle) {
        // The previous completion remains valid; a rejected start did not
        // admit this input. Every subsequent start still checks native busy.
        a.state = "idle";
        a.turnEnded = true;
      }
      this.save();
    } finally {
      if (
        followUpAdmission &&
        this.followUpAdmissions.get(a.id) === followUpAdmission
      ) {
        if (d.status === "uncertain" && followUpAdmission.verifiedTurns.size)
          this.pendingFollowUpTerminals.set(d, followUpAdmission.verifiedTurns);
        this.followUpAdmissions.delete(a.id);
      }
    }
    this.refreshCurrentExecution(a);
    return this.detail(a.id);
  }
  retryDelivery(id: string, deliveryId: string) {
    if (["reviewer", "researcher"].includes(this.agent(id).role))
      throw new Error("Continue Reviewer/Researcher instructions through Orc");
    if (
      this.agent(id).deliveries.some(
        (d) =>
          d.id === deliveryId &&
          d.source === "question" &&
          d.status === "failed",
      )
    )
      throw new Error("Question answers require a new operation ID");
    return this.serialize(id, async () => {
      const a = this.agent(id);
      const d = a.deliveries.find((d) => d.id === deliveryId);
      if (
        !d ||
        d.source === "user" ||
        d.source === "question" ||
        d.status !== "failed"
      )
        throw new Error("Only a rejected report can be retried");
      return this.deliver(a, d.text, d.id, d.source, d.questionIds);
    });
  }
  lookup(id: string, operationId: string) {
    if (this.writeFailure) throw this.writeFailure;
    const a = this.state.agents.find((a) => a.id === id) ?? this.store.byId(id);
    if (!a) throw new Error("Agent not found");
    const d = a.deliveries.find((d) => d.id === operationId);
    if (!d || (d.status !== "sent" && d.status !== "failed")) return null;
    return {
      operationId,
      attemptId: d.attemptId,
      state:
        d.status === "sent" ? ("accepted" as const) : ("rejected" as const),
      turnId: d.turnId ?? null,
      error: d.error ?? null,
    };
  }

  async inspectSubmission(id: string, operationId: string) {
    const receipt = this.lookup(id, operationId);
    if (receipt) return receipt;
    const a = this.agent(id);
    const handle = this.handles.get(id);
    const threadId = a.threadId;
    if (!threadId || (handle && handle.threadId !== threadId)) return null;
    const inspect = handle?.inspectFollowUp
      ? () => handle.inspectFollowUp!(operationId)
      : !handle && a.backend === "pi" && this.options.runtime.inspectFollowUp
        ? () => this.options.runtime.inspectFollowUp!(a, operationId)
        : undefined;
    if (!inspect) return null;
    const version = this.nativeEventVersions.get(a) ?? 0;
    let native: import("./runtime").NativeFollowUpInspection;
    try {
      native = await inspect();
    } catch {
      return null;
    }
    if (!native.accepted) return null;
    return this.serialize(id, async () => {
      if (
        this.disposed ||
        a.closed ||
        !this.state.agents.includes(a) ||
        a.threadId !== threadId ||
        this.handles.get(id) !== handle ||
        (this.nativeEventVersions.get(a) ?? 0) !== version
      )
        return null;
      const delivery = this.confirmNative(a, operationId, native.turnId);
      if (delivery) {
        this.save();
        return this.lookup(id, operationId);
      }
      return {
        operationId,
        state: "accepted" as const,
        turnId: native.turnId ?? null,
        error: null,
      };
    });
  }

  private submissionFence(
    id: string,
    operationId: string,
    envelope: SubmissionEnvelope,
    authorUserId?: string,
  ) {
    const raw = this.store.submissionFence(id, operationId);
    if (!raw) return undefined;
    const fence = parseFence(raw);
    if (fence.owner !== submissionOwner(authorUserId))
      throw new Error("Submission belongs to another user");
    const hash = envelopeHash(envelope);
    if (fence.hash && fence.hash !== hash)
      throw new Error("Operation ID is bound to different content");
    return { ...fence, hash };
  }

  inspectRetry(
    id: string,
    operationId: string,
    envelope: SubmissionEnvelope,
    authorUserId?: string,
  ) {
    if (this.writeFailure) throw this.writeFailure;
    if (this.disposed) throw new Error("Workspace is stopped");
    const a = this.agent(id);
    if (a.role !== "orc") throw new Error("Choose an Orc conversation");
    const delivery = a.deliveries.find((d) => d.id === operationId);
    if (
      a.messages.some(
        (m) =>
          m.role === "user" &&
          (m.id === operationId || m.clientId === operationId),
      )
    )
      return null;
    if (delivery) {
      if (
        delivery.status !== "failed" ||
        delivery.mode === "follow_up" ||
        submissionOwner(delivery.authorUserId) !==
          submissionOwner(authorUserId) ||
        (delivery.source !== "user" && delivery.source !== "question") ||
        (delivery.source === "question" && !delivery.answers?.length)
      )
        return null;
      const actual: SubmissionEnvelope =
        delivery.source === "question"
          ? { source: "question", answers: delivery.answers! }
          : {
              source: "user",
              text: delivery.text,
              images: delivery.images,
              files: delivery.files,
            };
      if (envelopeHash(actual) !== envelopeHash(envelope)) return null;
    }
    const successor = this.store.inspectRetryEdge(
      id,
      operationId,
      submissionOwner(authorUserId),
      envelopeHash(envelope),
    );
    return successor ? { operationId, supersededBy: successor } : null;
  }

  async reserveSubmission(id: string, authorUserId?: string) {
    // Reserving only inserts a fence; it must not wait behind native delivery.
    // Keep the guard and insert synchronous so lifecycle changes cannot interleave.
    this.sessionAdmissionGuard(id);
    if (this.writeFailure) throw this.writeFailure;
    if (this.disposed) throw new Error("Workspace is stopped");
    const a = this.agent(id);
    if (a.role !== "orc" || a.closed || a.closeRequest)
      throw new Error("Choose an open Orc conversation");
    let operationId: string;
    do {
      operationId = `grove-v1-${crypto.randomUUID()}`;
    } while (
      a.deliveries.some((d) => d.id === operationId) ||
      this.store.submissionFence(id, operationId)
    );
    try {
      this.store.createSubmissionReservation(
        id,
        operationId,
        encodeFence({
          state: "reserved",
          owner: submissionOwner(authorUserId),
        }),
      );
    } catch (error) {
      this.writeFailure = error;
      throw error;
    }
    return { operationId };
  }

  reserveRetry(id: string, operationId: string, authorUserId?: string) {
    return this.serialize(id, async () => {
      if (this.writeFailure) throw this.writeFailure;
      if (this.disposed) throw new Error("Workspace is stopped");
      const a = this.agent(id);
      if (a.role !== "orc" || a.closed || a.closeRequest)
        throw new Error("Choose an open Orc conversation");
      const raw = this.store.submissionFence(id, operationId);
      const fence = raw ? parseFence(raw) : undefined;
      const owner = submissionOwner(authorUserId);
      if (fence && fence.owner !== owner)
        throw new Error("Submission belongs to another user");
      if (fence?.state === "superseded") {
        const successor = this.store.inspectRetryEdge(
          id,
          operationId,
          owner,
          fence.hash!,
        );
        if (!successor) throw new Error("Invalid retry reservation chain");
        return { state: "existing" as const, operationId: successor };
      }
      const delivery = a.deliveries.find((d) => d.id === operationId);
      if (delivery) {
        if (
          (delivery.source !== "user" && delivery.source !== "question") ||
          delivery.mode === "follow_up" ||
          delivery.status !== "failed"
        )
          throw new Error("Only a rejected submission can be retried");
        if (submissionOwner(delivery.authorUserId) !== owner)
          throw new Error("Submission belongs to another user");
      } else if (fence?.state !== "rejected") {
        throw new Error("Original submission outcome unknown");
      }
      if (fence?.state === "reserved")
        throw new Error("Original submission outcome unknown");
      let hash = fence?.hash;
      if (delivery) {
        if (delivery.source === "question" && !delivery.answers?.length)
          throw new Error("Original answer envelope is unavailable");
        const original: SubmissionEnvelope =
          delivery.source === "question"
            ? { source: "question", answers: delivery.answers! }
            : {
                source: "user",
                text: delivery.text,
                images: delivery.images,
                files: delivery.files,
              };
        const actual = envelopeHash(original);
        if (hash && hash !== actual)
          throw new Error("Original submission envelope conflict");
        hash = actual;
      }
      if (!hash) throw new Error("Original submission envelope is unavailable");
      if (
        a.messages.some(
          (m) =>
            m.role === "user" &&
            (m.id === operationId || m.clientId === operationId),
        )
      )
        throw new Error("Original submission was accepted");
      await this.checkRetryAncestors(a, operationId, owner);
      if (
        this.disposed ||
        this.agent(id) !== a ||
        (delivery && delivery.status !== "failed") ||
        a.messages.some(
          (m) =>
            m.role === "user" &&
            (m.id === operationId || m.clientId === operationId),
        )
      )
        throw new Error("Original submission outcome changed");
      let successor: string;
      do {
        successor = `grove-v1-${crypto.randomUUID()}`;
      } while (
        a.deliveries.some((d) => d.id === successor) ||
        this.store.submissionFence(id, successor)
      );
      const claimToken = randomBytes(32).toString("base64url");
      try {
        this.store.createRetryReservation(
          id,
          operationId,
          raw,
          encodeFence({
            state: "superseded",
            owner,
            hash,
            successor,
            retryOf: fence?.retryOf,
          }),
          successor,
          encodeFence({
            state: "reserved",
            owner,
            retryOf: operationId,
            tokenHash: retryTokenHash(claimToken),
          }),
        );
      } catch (error) {
        this.writeFailure = error;
        throw error;
      }
      return { state: "won" as const, operationId: successor, claimToken };
    });
  }

  private async verifyRetry(
    a: RuntimeAgent,
    operationId: string,
    fence: ReturnType<Workspace["submissionFence"]>,
    predecessor: SubmissionEnvelope | undefined,
    current: SubmissionEnvelope,
    authorUserId?: string,
    claimToken?: string,
    forFinalization = false,
  ) {
    if (!fence?.retryOf) {
      if (predecessor) throw new Error("Submission is not a retry");
      if (claimToken) throw new Error("Submission is not a retry");
      return;
    }
    if (
      !forFinalization &&
      (!claimToken ||
        !/^[A-Za-z0-9_-]{43}$/.test(claimToken) ||
        retryTokenHash(claimToken) !== fence.tokenHash)
    )
      throw new Error("Retry submission authorization required");
    if (!predecessor) throw new Error("Original submission envelope required");
    const original = this.submissionFence(
      a.id,
      fence.retryOf,
      predecessor,
      authorUserId,
    );
    if (original?.state !== "superseded" || original.successor !== operationId)
      throw new Error(
        "Retry reservation does not match its original submission",
      );
    const delivery = a.deliveries.find((d) => d.id === fence.retryOf);
    if (
      delivery?.source === "user" &&
      predecessor.source === "user" &&
      delivery.text !== predecessor.text
    )
      throw new Error("Retry content differs from the original submission");
    if (!forFinalization && delivery && delivery.status !== "failed")
      throw new Error("Original submission outcome changed");
    if (predecessor.source !== current.source)
      throw new Error("Retry content differs from the original submission");
    if (predecessor.source === "question" && current.source === "question") {
      if (envelopeHash(predecessor) !== envelopeHash(current))
        throw new Error("Retry answers differ from the original submission");
    } else if (predecessor.source === "user" && current.source === "user") {
      if (
        predecessor.text !== current.text ||
        (predecessor.images?.length ?? 0) !== (current.images?.length ?? 0) ||
        JSON.stringify(predecessor.files ?? []) !==
          JSON.stringify(current.files ?? [])
      )
        throw new Error("Retry content differs from the original submission");
      if (
        JSON.stringify(predecessor.images ?? []) !==
        JSON.stringify(current.images ?? [])
      )
        throw new Error("Retry content differs from the original submission");
    }
    if (forFinalization) return;
    await this.checkRetryAncestors(a, fence.retryOf, fence.owner);
    if (
      this.disposed ||
      this.agent(a.id) !== a ||
      (delivery && delivery.status !== "failed") ||
      a.messages.some(
        (m) =>
          m.role === "user" &&
          (m.id === fence.retryOf || m.clientId === fence.retryOf),
      )
    )
      throw new Error("Original submission outcome changed");
  }

  private legacyRetryImageOperation(
    a: RuntimeAgent,
    operationId: string,
    text: string,
    images: MessageImage[],
    authorUserId?: string,
  ) {
    const owner = submissionOwner(authorUserId);
    const expected = envelopeHash({ source: "user", text, images });
    const visited = new Set<string>();
    let current = operationId;
    while (!visited.has(current)) {
      visited.add(current);
      const raw = this.store.submissionFence(a.id, current);
      const child = raw ? parseFence(raw) : undefined;
      if (!child?.retryOf || child.owner !== owner) break;
      const parentRaw = this.store.submissionFence(a.id, child.retryOf);
      const parent = parentRaw ? parseFence(parentRaw) : undefined;
      if (
        !parent ||
        parent.owner !== owner ||
        parent.state !== "superseded" ||
        parent.successor !== current ||
        parent.hash !== expected
      )
        throw new Error("Invalid retry reservation chain");
      const upload = this.images.uploadFor(a.id, images[0].id);
      if (upload && upload.operation === child.retryOf && !upload.scoped) {
        this.images.validate(a.id, child.retryOf, text, images);
        for (const image of images)
          if (!this.images.read(a.id, image.id, false))
            throw new Error("Original image is unavailable");
        return child.retryOf;
      }
      current = child.retryOf;
    }
    throw new Error("Original image evidence is unavailable for this retry");
  }

  private preparedAttachments(
    a: RuntimeAgent,
    operationId: string,
    text: string,
    images: MessageImage[] | undefined,
    files: MessageFile[] | undefined,
    authorUserId: string | undefined,
    mode: "direct" | "follow_up",
    retry = false,
  ) {
    if (files?.length && environmentId(a.project) !== "local")
      throw new Error("Files are available only for local sessions");
    if (
      files?.length ||
      this.attachments.has(a.id, operationId) ||
      (retry && images?.length)
    ) {
      try {
        return this.attachments.validate(
          a.id,
          operationId,
          submissionOwner(authorUserId),
          text,
          mode,
          images ?? [],
          files ?? [],
          retry,
        );
      } catch (error) {
        if (!retry || files?.length || this.attachments.has(a.id, operationId))
          throw error;
        if (images?.length)
          this.legacyRetryImageOperation(
            a,
            operationId,
            text,
            images,
            authorUserId,
          );
        return undefined;
      }
    }
    if (images?.length) this.images.validate(a.id, operationId, text, images);
    return undefined;
  }
  checkAttachmentOperation(
    id: string,
    operationId: string,
    manifest: import("./attachments").AttachmentManifest,
    authorUserId?: string,
  ) {
    this.sessionAdmissionGuard(id);
    if (this.writeFailure) throw this.writeFailure;
    if (this.disposed || this.shuttingDown)
      throw new Error("Workspace is stopped");
    const a = this.agent(id);
    if (a.role !== "orc" || a.closeRequest || a.state === "stopping")
      throw new Error("Choose an open Orc conversation");
    if (
      manifest.attachments.some((item) => item.kind === "file") &&
      environmentId(a.project) !== "local"
    )
      throw new Error("Files are available only for local sessions");
    const raw = this.store.submissionFence(id, operationId);
    if (manifest.mode === "direct") {
      if (!raw) throw new Error("Submission reservation required");
      const fence = parseFence(raw);
      if (fence.owner !== submissionOwner(authorUserId))
        throw new Error("Submission belongs to another user");
      if (fence.state !== "reserved" || fence.retryOf)
        throw new Error("Submission is no longer open for attachments");
    } else if (raw || a.deliveries.some((d) => d.id === operationId)) {
      throw new Error("Follow-up operation already exists");
    }
  }
  beginAttachments(
    id: string,
    operationId: string,
    input: unknown,
    authorUserId?: string,
  ) {
    const manifest = attachmentManifestSchema.parse(input);
    this.checkAttachmentOperation(id, operationId, manifest, authorUserId);
    this.attachments.begin(
      id,
      operationId,
      submissionOwner(authorUserId),
      manifest,
    );
  }
  discardAttachments(id: string, operationId: string, authorUserId?: string) {
    return this.serialize(id, async () => {
      if (this.writeFailure) throw this.writeFailure;
      if (this.disposed || this.shuttingDown)
        throw new Error("Workspace is stopped");
      const a = this.agent(id);
      const owner = submissionOwner(authorUserId);
      const raw = this.store.submissionFence(id, operationId);
      const stage =
        this.attachments.has(id, operationId) &&
        !this.attachments.wasDiscarded(id, operationId)
          ? this.attachments.authorize(id, operationId, owner)
          : undefined;
      const delivery =
        a.deliveries.some((d) => d.id === operationId) ||
        this.store.attachmentDelivery(id, operationId);
      if (
        delivery ||
        a.messages.some(
          (m) =>
            m.role === "user" &&
            (m.id === operationId || m.clientId === operationId),
        )
      )
        throw new Error("Attachment operation is already admitted");
      if (raw) {
        const fence = parseFence(raw);
        if (fence.owner !== owner)
          throw new Error("Submission belongs to another user");
        if (
          fence.state !== "reserved" ||
          fence.retryOf ||
          (stage && stage.manifest.mode !== "direct")
        )
          throw new Error("Submission is no longer open for attachments");
      } else if (
        stage?.manifest.mode !== "follow_up" &&
        !this.attachments.wasDiscarded(id, operationId, owner)
      ) {
        throw new Error("Attachment operation cannot be discarded");
      }
      this.attachments.discard(id, operationId, owner, !!raw);
    });
  }
  async putAttachment(
    id: string,
    operationId: string,
    index: number,
    body: ReadableStream<Uint8Array> | null,
    authorUserId?: string,
  ) {
    const owner = submissionOwner(authorUserId);
    const stage = this.attachments.authorize(id, operationId, owner);
    this.checkAttachmentOperation(
      id,
      operationId,
      stage.manifest,
      authorUserId,
    );
    await this.attachments.put(id, operationId, owner, index, body);
  }
  async completeAttachments(
    id: string,
    operationId: string,
    authorUserId?: string,
  ) {
    const owner = submissionOwner(authorUserId);
    const stage = this.attachments.authorize(id, operationId, owner);
    this.checkAttachmentOperation(
      id,
      operationId,
      stage.manifest,
      authorUserId,
    );
    const result = await this.attachments.complete(id, operationId, owner);
    if (this.attachments.wasDiscarded(id, operationId))
      throw new Error("Attachment preparation was discarded");
    this.checkAttachmentOperation(
      id,
      operationId,
      stage.manifest,
      authorUserId,
    );
    return result;
  }
  async downloadAttachment(id: string, fileId: string) {
    const a = this.readableAgent(
      this.state.agents.find((agent) => agent.id === id) ?? this.store.byId(id),
    );
    if (!a || a.role !== "orc") throw new Error("Conversation not found");
    const delivery = a.deliveries.find(
      (d) =>
        d.source === "user" &&
        (d.status === "sent" ||
          (d.mode === "follow_up" && d.status === "waiting")) &&
        d.files?.some((file) => file.id === fileId),
    );
    if (!delivery) throw new Error("Attachment unavailable");
    const file = delivery.files!.find((item) => item.id === fileId)!;
    const stage = this.attachments.validate(
      a.id,
      delivery.id,
      submissionOwner(delivery.authorUserId),
      delivery.text,
      delivery.mode === "follow_up" ? "follow_up" : "direct",
      delivery.images ?? [],
      delivery.files!,
      true,
    );
    await this.attachments.verifyFiles(stage, fileId);
    const current = this.readableAgent(
      this.state.agents.find((agent) => agent.id === id) ?? this.store.byId(id),
    );
    if (
      !current?.deliveries.some(
        (d) =>
          d.id === delivery.id &&
          d.source === "user" &&
          (d.status === "sent" ||
            (d.mode === "follow_up" && d.status === "waiting")) &&
          submissionOwner(d.authorUserId) === stage.owner &&
          JSON.stringify(d.files ?? []) === JSON.stringify(stage.files),
      )
    )
      throw new Error("Attachment unavailable");
    return { file, path: this.attachments.filePath(stage, fileId) };
  }
  private async nativeMedia(a: RuntimeAgent, id: string, preview: boolean) {
    const thread = a.threadId;
    const itemId = this.timeline.imageItem(a, id);
    const runtime = this.options.runtime;
    if (!thread || !itemId || !runtime.historyImage) return null;
    const current = () =>
      !this.disposed &&
      !this.writeFailure &&
      a.threadId === thread &&
      this.timeline.imageItem(a, id) === itemId;
    try {
      const item = await nativeMessage(runtime, thread, itemId);
      if (!current()) return null;
      const native = this.timeline.nativeImage(a, item, id);
      if (!native) return null;
      const file = await runtime.historyImage(thread, native.id);
      if (!file || !current()) return null;
      const result = await prepareNativeMedia(file, preview);
      return current() ? result : null;
    } catch {
      return null;
    }
  }
  media(id: string, imageId: string, preview: boolean) {
    const a = this.agent(id);
    const upload = this.images.uploadFor(id, imageId);
    if (!upload) return this.nativeMedia(a, imageId, preview);
    if (upload.scoped) {
      const delivery = a.deliveries.find(
        (d) =>
          d.source === "user" &&
          (d.status === "sent" ||
            (d.mode === "follow_up" && d.status === "waiting")) &&
          JSON.stringify(d.images ?? []) === JSON.stringify(upload.images),
      );
      if (!delivery) throw new Error("Image unavailable");
      this.attachments.validate(
        id,
        delivery.id,
        submissionOwner(delivery.authorUserId),
        delivery.text,
        delivery.mode === "follow_up" ? "follow_up" : "direct",
        delivery.images ?? [],
        delivery.files ?? [],
        true,
      );
    }
    return this.images.read(id, imageId, preview);
  }

  finalizeSubmission(
    id: string,
    operationId: string,
    envelope: SubmissionEnvelope,
    authorUserId?: string,
    predecessor?: SubmissionEnvelope,
  ) {
    return this.serialize(id, async () => {
      if (this.writeFailure) throw this.writeFailure;
      if (this.disposed) throw new Error("Workspace is stopped");
      const a = this.agent(id);
      if (a.role !== "orc") throw new Error("Choose an Orc conversation");
      if (envelope.source === "question") {
        if (
          !envelope.answers.length ||
          new Set(envelope.answers.map((answer) => answer.questionId)).size !==
            envelope.answers.length ||
          envelope.answers.some(
            (answer) =>
              !answer.answer.trim() ||
              !a.questions.some((q) => q.id === answer.questionId),
          )
        )
          throw new Error("Every submitted question must belong to this Orc");
      } else if (
        !envelope.text.trim() &&
        !envelope.images?.length &&
        !envelope.files?.length
      ) {
        throw new Error("Write a message first");
      }
      const fence = this.submissionFence(
        id,
        operationId,
        envelope,
        authorUserId,
      );
      const delivery = a.deliveries.find((d) => d.id === operationId);
      // A legacy absent row is not evidence of non-admission.
      if (!fence) return this.lookup(id, operationId);
      if (fence.state === "superseded") {
        if (delivery) return this.lookup(id, operationId);
        if (
          a.messages.some(
            (m) =>
              m.role === "user" &&
              (m.id === operationId || m.clientId === operationId),
          )
        )
          return null;
        return {
          operationId,
          state: "rejected" as const,
          turnId: null,
          error: "Submission was not admitted",
        };
      }
      if (fence.state === "rejected")
        return {
          operationId,
          state: "rejected" as const,
          turnId: null,
          error: "Submission was not admitted",
        };
      if (fence.state === "claimed") {
        if (!delivery) return null;
        return this.lookup(id, operationId);
      }
      // A reservation cannot authorize rejection of an existing native/ledger fact.
      if (
        delivery ||
        a.messages.some(
          (m) =>
            m.role === "user" &&
            (m.id === operationId || m.clientId === operationId),
        )
      )
        return this.lookup(id, operationId);
      await this.verifyRetry(
        a,
        operationId,
        fence,
        predecessor,
        envelope,
        authorUserId,
        undefined,
        true,
      );
      if (
        envelope.source === "user" &&
        (envelope.images?.length ||
          envelope.files?.length ||
          this.attachments.has(id, operationId))
      ) {
        const stage = this.preparedAttachments(
          a,
          operationId,
          envelope.text,
          envelope.images,
          envelope.files,
          authorUserId,
          "direct",
          !!fence.retryOf,
        );
        if (stage) await this.attachments.verifyFiles(stage);
        if (this.disposed || this.writeFailure || this.agent(id) !== a)
          throw new Error("Conversation changed before finalization");
        if (
          a.deliveries.some((d) => d.id === operationId) ||
          a.messages.some(
            (m) =>
              m.role === "user" &&
              (m.id === operationId || m.clientId === operationId),
          )
        )
          return this.lookup(id, operationId);
      }
      try {
        const updated = this.store.closeSubmissionReservation(
          id,
          operationId,
          encodeFence({
            state: "reserved",
            owner: fence.owner,
            retryOf: fence.retryOf,
            tokenHash: fence.tokenHash,
          }),
          encodeFence({
            state: "rejected",
            owner: fence.owner,
            hash: fence.hash,
            retryOf: fence.retryOf,
            tokenHash: fence.tokenHash,
          }),
        );
        if (!updated)
          throw new Error("Submission reservation changed; outcome unknown");
      } catch (error) {
        this.writeFailure = error;
        throw error;
      }
      return {
        operationId,
        state: "rejected" as const,
        turnId: null,
        error: "Submission was not admitted",
      };
    });
  }

  private async checkRetryAncestors(
    a: RuntimeAgent,
    operationId: string,
    owner: string,
  ) {
    const visited = new Set<string>();
    const checked: { id: string; delivery: Delivery | undefined }[] = [];
    let current: string | undefined = operationId;
    while (current) {
      if (visited.has(current))
        throw new Error("Invalid retry reservation chain");
      visited.add(current);
      const raw = this.store.submissionFence(a.id, current);
      const fence = raw ? parseFence(raw) : undefined;
      if (fence && fence.owner !== owner)
        throw new Error("Invalid retry reservation chain");
      const delivery = a.deliveries.find((d) => d.id === current);
      if (
        delivery
          ? delivery.status !== "failed" ||
            submissionOwner(delivery.authorUserId) !== owner
          : !fence || !["rejected", "superseded"].includes(fence.state)
      )
        throw new Error("Original submission outcome changed");
      checked.push({ id: current, delivery });
      await this.requireNativeRejection(a, current);
      if (fence?.retryOf) {
        const parent = this.store.submissionFence(a.id, fence.retryOf);
        const parsed = parent && parseFence(parent);
        if (
          !parsed ||
          parsed.state !== "superseded" ||
          parsed.successor !== current ||
          parsed.owner !== owner
        )
          throw new Error("Invalid retry reservation chain");
      }
      current = fence?.retryOf;
    }
    if (
      this.disposed ||
      this.agent(a.id) !== a ||
      checked.some(
        ({ id, delivery }) =>
          (delivery && delivery.status !== "failed") ||
          a.messages.some(
            (m) => m.role === "user" && (m.id === id || m.clientId === id),
          ),
      )
    )
      throw new Error("Original submission outcome changed");
  }

  private async requireNativeRejection(
    a: RuntimeAgent,
    operationId: string,
    returnOnReadFailure = false,
  ): Promise<boolean> {
    if (!a.threadId) return true;
    const threadId = a.threadId;
    let cursor: string | undefined;
    do {
      let page;
      try {
        page = await this.options.runtime.historyMessages(threadId, cursor);
      } catch (error) {
        if (returnOnReadFailure) return false;
        throw error;
      }
      if (this.disposed || this.agent(a.id) !== a || a.threadId !== threadId)
        throw new Error("Conversation changed while checking native history");
      const accepted = page.messages.find(
        (m) =>
          m.role === "user" &&
          (m.clientId === operationId || m.id === operationId),
      );
      if (accepted) {
        this.confirmNative(a, operationId, accepted.turnId);
        this.save();
        throw new Error(
          "Native history confirms this submission; it cannot be deleted or retried",
        );
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return true;
  }
  deleteFailedSubmission(
    id: string,
    operationId: string,
    authorUserId?: string,
  ) {
    return this.serialize(id, async () => {
      const a = this.agent(id);
      const index = a.deliveries.findIndex((d) => d.id === operationId);
      const d = a.deliveries[index];
      if (
        d &&
        submissionOwner(d.authorUserId) !== submissionOwner(authorUserId)
      )
        throw new Error("Submission belongs to another user");
      if (
        a.role !== "orc" ||
        a.messages.some(
          (m) =>
            m.role === "user" &&
            (m.id === operationId || m.clientId === operationId),
        ) ||
        (d &&
          (d.mode === "follow_up" ||
            d.source !== "user" ||
            d.status !== "failed"))
      )
        throw new Error("Only a rejected user submission can be deleted");
      if (!d) {
        if (this.store.hasOperationElsewhere(id, operationId))
          throw new Error("Submission belongs to another conversation");
        return this.detail(id); // Pre-admission rejection or already deleted, after queue drain.
      }
      await this.requireNativeRejection(a, operationId);
      const rawFence = this.store.submissionFence(id, operationId);
      const fence = rawFence ? parseFence(rawFence) : undefined;
      if (fence?.state === "superseded")
        throw new Error("Submission has a retry and cannot be deleted");
      if (
        fence?.state === "reserved" ||
        d.status !== "failed" ||
        a.messages.some(
          (m) =>
            m.role === "user" &&
            (m.id === operationId || m.clientId === operationId),
        )
      )
        throw new Error("Submission outcome unknown");
      const hash = envelopeHash({
        source: "user",
        text: d.text,
        images: d.images,
        files: d.files,
      });
      if (
        (fence?.hash && fence.hash !== hash) ||
        (fence && fence.owner !== submissionOwner(d.authorUserId))
      )
        throw new Error("Submission envelope conflict");
      this.store.queueSubmissionFence(
        id,
        operationId,
        encodeFence({
          state: "rejected",
          owner: fence?.owner ?? submissionOwner(d.authorUserId),
          hash,
          retryOf: fence?.retryOf,
          tokenHash: fence?.tokenHash,
        }),
        rawFence,
      );
      a.deliveries.splice(index, 1);
      try {
        this.save();
      } catch (error) {
        a.deliveries.splice(index, 0, d);
        throw error;
      }
      return this.detail(id);
    });
  }
  // A waiting row has never crossed the provider seam. Its identity remains in
  // the ledger after cancellation so a delayed enqueue cannot recreate it.
  enqueueFollowUp(
    id: string,
    text: string,
    requestId: string,
    images?: MessageImage[],
    authorUserId?: string,
    singleCall = false,
    files?: MessageFile[],
  ) {
    this.automaticFollowUps.delete(id);
    return this.serialize(id, async () => {
      if (this.writeFailure) {
        if (singleCall)
          throw new RequestRefused("Workspace storage is unavailable");
        throw this.writeFailure;
      }
      if (this.disposed) {
        if (singleCall) throw new RequestRefused("Workspace is stopped");
        throw new Error("Workspace is stopped");
      }
      this.automaticFollowUps.delete(id);
      const a = this.agent(id, true);
      if (this.attachments.wasDiscarded(id, requestId))
        throw new Error("Attachment preparation was discarded");
      if (this.store.submissionFence(id, requestId))
        throw new Error("Operation belongs to a direct submission");
      if (a.role !== "orc" || a.closed || a.closeRequest)
        throw new Error("Choose an open Orc conversation");
      if (!text.trim() && !images?.length && !files?.length)
        throw new Error("Write a message first");
      if (text.length > 100_000) throw new Error("Message is too long");
      const previous = a.deliveries.find((d) => d.id === requestId);
      if (previous) {
        if (previous.authorUserId !== authorUserId)
          throw new Error("Operation belongs to another user");
        if (
          previous.mode !== "follow_up" ||
          previous.text !== text ||
          JSON.stringify(previous.images ?? []) !==
            JSON.stringify(images ?? []) ||
          JSON.stringify(previous.files ?? []) !== JSON.stringify(files ?? [])
        )
          throw new Error("Operation ID is bound to different content");
        if (previous.status === "cancelled" && previous.error) {
          const rejection = followUpRejection(previous.error);
          if (!rejection)
            throw new Error("Invalid follow-up cancellation record");
          if (previous.authorUserId !== authorUserId)
            throw new Error("Operation belongs to another user");
          throw new FollowUpRejected(rejection);
        }
        return this.detail(id);
      }
      const prepared =
        images?.length || files?.length || this.attachments.has(a.id, requestId)
          ? this.preparedAttachments(
              a,
              requestId,
              text,
              images,
              files,
              authorUserId,
              "follow_up",
            )
          : undefined;
      if (prepared) {
        await this.attachments.verifyFiles(prepared);
        this.sessionAdmissionGuard(id);
        if (
          this.disposed ||
          this.writeFailure ||
          this.agent(id) !== a ||
          a.closeRequest ||
          a.closed
        )
          throw new Error("Conversation changed before follow-up admission");
      }
      const rejection: FollowUpRejection | undefined =
        a.state === "stopping"
          ? "follow-up-rejected:v1:stopping"
          : a.deliveries.filter(pendingFollowUp).length >= 50
            ? "follow-up-rejected:v1:full"
            : undefined;
      if (rejection) {
        const observed = () =>
          a.messages.some(
            (message) =>
              message.role === "user" &&
              (message.id === requestId || message.clientId === requestId),
          );
        if (observed()) throw new Error("Submission was already observed");
        await this.requireNativeRejection(a, requestId);
        if (
          this.disposed ||
          this.agent(id) !== a ||
          a.deliveries.some((delivery) => delivery.id === requestId) ||
          observed()
        )
          throw new Error("Submission outcome changed");
        const rejected: RuntimeDelivery = {
          id: requestId,
          mode: "follow_up",
          source: "user",
          authorUserId,
          status: "cancelled",
          text,
          images: images?.length ? structuredClone(images) : undefined,
          files: files?.length ? structuredClone(files) : undefined,
          at: Date.now(),
          questionIds: [],
          error: rejection,
        };
        a.deliveries.push(rejected);
        this.save();
        if (
          this.disposed ||
          this.writeFailure ||
          rejected.status !== "cancelled" ||
          rejected.error !== rejection ||
          observed()
        )
          throw new Error("Submission outcome changed");
        throw new FollowUpRejected(followUpRejections[rejection]);
      }
      if (
        images?.length ||
        files?.length ||
        this.attachments.has(a.id, requestId)
      )
        this.preparedAttachments(
          a,
          requestId,
          text,
          images,
          files,
          authorUserId,
          "follow_up",
        );
      if (images?.length)
        this.images.commit(
          a.id,
          prepared?.operation ?? requestId,
          text,
          images,
          !prepared,
        );
      if (
        !a.deliveries.some(pendingFollowUp) &&
        !a.deliveries.some(unresolvedQueueDelivery) &&
        !followUpInspectionCandidate(a)
      )
        a.followUpPaused = false;
      a.deliveries.push({
        id: requestId,
        mode: "follow_up",
        source: "user",
        authorUserId,
        author: authorUserId ? this.store.user(authorUserId) : undefined,
        status: "waiting",
        text,
        images: images?.length ? structuredClone(images) : undefined,
        files: files?.length ? structuredClone(files) : undefined,
        at: Date.now(),
        questionIds: [],
      });
      if (
        a.state === "error" ||
        (a.state === "idle" && a.turnEnded !== true) ||
        a.deliveries.some(unresolvedQueueDelivery)
      )
        a.followUpPaused = true;
      this.cancelHandoff(id);
      this.save();
      this.scheduleFollowUps(id);
      return this.detail(id);
    });
  }
  lookupFollowUp(id: string, operationId: string) {
    if (this.writeFailure) throw this.writeFailure;
    const a = this.state.agents.find((a) => a.id === id) ?? this.store.byId(id);
    if (!a) throw new Error("Agent not found");
    const d = a.deliveries.find(
      (d) => d.id === operationId && d.mode === "follow_up",
    );
    if (!d) return null;
    const result = structuredClone(d);
    if (result.status === "cancelled" && result.error) {
      const rejection = followUpRejection(result.error);
      if (!rejection) throw new Error("Invalid follow-up cancellation record");
      result.error = rejection;
    }
    return result;
  }
  inspectFollowUp(
    id: string,
    operationId: string,
  ): Promise<import("../src/chord-contract").FollowUpInspection> {
    return this.inspectFollowUpForReconciliation(id, operationId, false);
  }
  private inspectFollowUpForReconciliation(
    id: string,
    operationId: string,
    automatic: boolean,
  ): Promise<import("../src/chord-contract").FollowUpInspection> {
    return this.serialize(id, async () => {
      const a = this.agent(id);
      if (this.disposed || a.role !== "orc")
        throw new Error("Choose an open Orc conversation");
      const d = a.deliveries.find(
        (item) => item.id === operationId && item.mode === "follow_up",
      );
      if (!d || !["uncertain", "sent"].includes(d.status))
        throw new Error(
          "Only an unconfirmed or accepted follow-up can be inspected",
        );
      // Upgrade-era sent records have no durable terminal evidence. A passive
      // probe can recover the idle boundary from native history, but an
      // inconclusive probe must not turn an arbitrary old item into Processing.
      const legacyProbe =
        automatic &&
        d.status === "sent" &&
        !d.followUpEvidence &&
        (!a.turnId || a.turnId !== d.turnId);
      const result = (
        reason: import("../src/chord-contract").FollowUpInspection["reason"],
        canContinue = false,
      ) => {
        if (this.writeFailure) throw this.writeFailure;
        return {
          admission:
            d.status === "sent" ? ("accepted" as const) : ("unknown" as const),
          canContinue,
          reason,
          delivery: structuredClone(d),
        };
      };
      const handle = this.handles.get(id),
        threadId = a.threadId;
      if (!threadId || (handle && handle.threadId !== threadId))
        return result("unavailable");
      const inspect = handle?.inspectFollowUp
        ? () => handle.inspectFollowUp!(operationId)
        : !handle && a.backend === "pi" && this.options.runtime.inspectFollowUp
          ? () => this.options.runtime.inspectFollowUp!(a, operationId)
          : undefined;
      if (!inspect) return result("unavailable");
      const version = this.nativeEventVersions.get(a) ?? 0;
      let native: import("./runtime").NativeFollowUpInspection;
      try {
        native = await inspect();
      } catch {
        return result("unavailable");
      }
      if (
        this.disposed ||
        a.closed ||
        !this.state.agents.includes(a) ||
        a.threadId !== threadId ||
        this.handles.get(id) !== handle ||
        (this.nativeEventVersions.get(a) ?? 0) !== version ||
        a.deliveries.find((item) => item.id === operationId) !== d
      )
        return result("changed");
      if (!native.accepted)
        return result(
          d.status === "sent" ? "turn_unconfirmed" : "admission_unknown",
        );
      if (legacyProbe && (!native.settled || !native.turnId))
        return result("turn_unconfirmed");
      this.confirmNative(a, operationId, native.turnId);
      if (native.turnId && !d.followUpEvidence)
        d.followUpEvidence = { turnId: native.turnId };
      // Inspection can prove admission even when the native item notification
      // was missed. Project the retained envelope until that item arrives.
      if (!a.messages.some((message) => message.clientId === operationId))
        a.messages.push({
          id: operationId,
          clientId: operationId,
          provisional: true,
          role: "user",
          text: d.text,
          turnId: native.turnId,
          at: d.at,
          ...(d.images?.length ? { images: d.images } : {}),
          ...(d.files?.length ? { files: d.files } : {}),
        });
      if (!native.settled || !native.turnId) {
        this.save();
        return result("turn_unconfirmed");
      }
      d.followUpEvidence = { turnId: native.turnId, terminalObserved: true };
      if (
        (a.turnId && a.turnId !== native.turnId) ||
        a.state === "stopping" ||
        a.stop?.status === "pending" ||
        a.stop?.status === "unknown" ||
        a.execution?.retrying ||
        a.closeRequest
      ) {
        this.save();
        return result("session_busy");
      }
      if (
        a.deliveries.some(unresolvedQueueDelivery) ||
        followUpInspectionCandidate(a)
      ) {
        this.save();
        return result("other_unresolved");
      }
      // The native inspection proves this operation's terminal turn and the
      // currently idle thread in the same unchanged observation generation.
      a.turnEnded = true;
      a.turnId = undefined;
      if (a.state === "working") {
        a.state = "idle";
        a.workingSince = undefined;
      }
      this.completedTurns.add(`${id}/${native.turnId}`);
      this.noteShutdownTurn(`${id}/${native.turnId}`, "observed");
      if (
        automatic &&
        !localCodex(a) &&
        native.completed === true &&
        this.automaticFollowUps.get(id) === operationId &&
        !a.stop &&
        this.handles.has(id) &&
        a.followUpPaused
      ) {
        this.automaticFollowUps.delete(id);
        a.followUpPaused = false;
        a.state = "idle";
        a.error = undefined;
        a.execution = undefined;
      }
      if (automatic && this.automaticFollowUps.get(id) === operationId)
        this.automaticFollowUps.delete(id);
      this.save();
      if (automatic && !a.followUpPaused) this.scheduleFollowUps(id);
      return this.canContinueFollowUps(a)
        ? result("ready", true)
        : result("session_busy");
    });
  }
  cancelFollowUp(id: string, operationId: string) {
    return this.serialize(id, async () => {
      const a = this.agent(id);
      const d = a.deliveries.find(
        (d) => d.id === operationId && d.mode === "follow_up",
      );
      if (!d)
        throw new Error("Follow-up not found; inspect the original admission");
      if (d.status === "cancelled") return this.detail(id);
      if (d.status !== "waiting" && d.status !== "failed")
        throw new Error("Follow-up has started or its admission is unknown");
      if (d.status === "failed")
        await this.requireNativeRejection(a, operationId);
      d.status = "cancelled";
      d.error = undefined;
      this.save();
      this.scheduleFollowUps(id);
      return this.detail(id);
    });
  }
  resumeFollowUps(id: string) {
    this.automaticFollowUps.delete(id);
    return this.serialize(id, async () => {
      this.automaticFollowUps.delete(id);
      const a = this.agent(id);
      const safeBoundary = () => this.canContinueFollowUps(a);
      const unresolved = () => a.deliveries.some(unresolvedQueueDelivery);
      if (unresolved())
        throw new Error(
          "Inspect unresolved submissions before continuing the queue",
        );
      if (
        !this.handles.has(id) &&
        ((a.backend !== "pi" && !localCodex(a)) || !a.threadId)
      )
        throw new Error("Session connection unavailable");
      if (!safeBoundary())
        throw new Error("The conversation has no verified idle boundary");
      if (!this.handles.has(id)) {
        const threadId = a.threadId;
        await this.handle(a, false);
        if (a.threadId !== threadId || !safeBoundary() || !this.handles.has(id))
          throw new Error("The conversation changed while reconnecting");
      }
      a.followUpPaused = false;
      a.state = "idle";
      a.error = undefined;
      a.execution = undefined;
      this.save();
      this.scheduleFollowUps(id);
      return this.detail(id);
    });
  }
  private scheduleFollowUps(id: string) {
    if (this.disposed) return;
    const agent = this.state.agents.find((a) => a.id === id);
    if (
      !agent ||
      (this.shuttingDown && localCodex(agent)) ||
      agent.role !== "orc" ||
      !agent.deliveries.some(
        (d) => d.mode === "follow_up" && d.status === "waiting",
      )
    )
      return;
    void this.serialize(id, async () => {
      const a = this.agent(id);
      if (
        a.followUpPaused ||
        a.state !== "idle" ||
        !this.handles.has(id) ||
        !this.canContinueFollowUps(a)
      )
        return;
      const d = a.deliveries.find(
        (d) => d.mode === "follow_up" && d.status === "waiting",
      );
      if (!d) return;
      this.automaticFollowUps.set(id, d.id);
      // Claim and persist before crossing either provider's admission seam.
      this.invalidateCurrentExecution(a);
      d.status = "sending";
      this.save();
      await this.deliver(
        a,
        d.text,
        d.id,
        "user",
        [],
        undefined,
        d.images,
        true,
      );
      if (!a.followUpPaused || !["uncertain", "sent"].includes(d.status))
        this.automaticFollowUps.delete(id);
    }).catch(() => {});
  }
  private scheduleFollowUpChecks() {
    if (this.disposed || this.writeFailure) return;
    for (const [id, check] of this.followUpChecks) {
      if (this.state.agents.some((a) => a.id === id)) continue;
      if (check.timer) clearTimeout(check.timer);
      this.followUpChecks.delete(id);
      this.legacyFollowUpChecked.delete(id);
      this.automaticFollowUps.delete(id);
    }
    for (const a of this.state.agents) {
      const legacy =
        a.followUpPaused && a.turnEnded !== true
          ? a.deliveries.filter(
              (d) =>
                d.mode === "follow_up" &&
                d.status === "sent" &&
                d.turnId &&
                !d.followUpEvidence,
            )
          : [];
      const lastLegacy = legacy.findIndex(
        (d) => d.id === this.legacyFollowUpChecked.get(a.id),
      );
      const legacyCandidate = legacy[(lastLegacy + 1) % legacy.length];
      const knownCandidate =
        a.deliveries.find(
          (d) => d.mode === "follow_up" && d.status === "uncertain",
        ) ?? followUpInspectionCandidate(a);
      const candidate =
        a.role === "orc" &&
        !a.closed &&
        a.threadId &&
        (knownCandidate ?? legacyCandidate);
      const existing = this.followUpChecks.get(a.id);
      if (!candidate) {
        if (existing?.timer) clearTimeout(existing.timer);
        this.followUpChecks.delete(a.id);
        this.legacyFollowUpChecked.delete(a.id);
        continue;
      }
      if (existing?.operationId === candidate.id) continue;
      if (existing?.timer) clearTimeout(existing.timer);
      const check = {
        operationId: candidate.id,
        legacy: candidate === legacyCandidate && !knownCandidate,
        delay: 1000,
        timer: undefined as ReturnType<typeof setTimeout> | undefined,
      };
      this.followUpChecks.set(a.id, check);
      this.armFollowUpCheck(a.id, check);
    }
  }
  private armFollowUpCheck(
    id: string,
    check: {
      operationId: string;
      legacy: boolean;
      delay: number;
      timer?: ReturnType<typeof setTimeout>;
    },
  ) {
    check.timer = setTimeout(async () => {
      check.timer = undefined;
      try {
        if (this.followUpChecks.get(id) === check)
          await this.inspectFollowUpForReconciliation(
            id,
            check.operationId,
            true,
          );
      } catch {
        // Unavailable or changed observations remain unknown.
      } finally {
        if (this.followUpChecks.get(id) === check && !this.disposed) {
          if (check.legacy)
            this.legacyFollowUpChecked.set(id, check.operationId);
          this.followUpChecks.delete(id);
          this.scheduleFollowUpChecks();
          const next = this.followUpChecks.get(id);
          if (
            next &&
            (next.operationId === check.operationId ||
              (check.legacy && next.legacy))
          ) {
            if (next.timer) clearTimeout(next.timer);
            next.delay = Math.min(check.delay * 2, 30000);
            this.armFollowUpCheck(id, next);
          }
        }
      }
    }, check.delay);
    check.timer.unref();
  }
  send(
    id: string,
    text: string,
    requestId: string,
    images?: MessageImage[],
    authorUserId?: string,
    requireReservation = false,
    predecessor?: SubmissionEnvelope,
    claimToken?: string,
    singleCall = false,
    files?: MessageFile[],
  ): Promise<import("../src/chord-contract").SendResult> {
    this.automaticFollowUps.delete(id);
    return this.serialize(id, async () => {
      try {
        this.automaticFollowUps.delete(id);
        const a = this.agent(id, true);
        if (this.attachments.wasDiscarded(id, requestId))
          throw new Error("Attachment preparation was discarded");
        if (a.role !== "orc") throw new Error("Send instructions through Orc");
        const fence = this.submissionFence(
          id,
          requestId,
          { source: "user", text, images, files },
          authorUserId,
        );
        if (requireReservation && !fence)
          throw new Error("Submission reservation required");
        if (fence?.state === "rejected")
          throw new Error("Submission was not admitted");
        if (fence?.state === "superseded")
          throw new Error("Submission has already been replaced");
        const previous = a.deliveries.find((d) => d.id === requestId);
        if (singleCall && (fence || previous))
          throw new Error("Operation already exists");
        if (fence?.state === "claimed") {
          if (!previous) throw new Error("Submission outcome unknown");
          return this.detail(id);
        }
        if (fence && previous) throw new Error("Submission outcome unknown");
        if (previous) {
          if (previous.mode === "follow_up")
            throw new Error("Operation belongs to a follow-up");
          if (
            previous.text !== text ||
            previous.source !== "user" ||
            JSON.stringify(previous.images ?? []) !==
              JSON.stringify(images ?? []) ||
            JSON.stringify(previous.files ?? []) !== JSON.stringify(files ?? [])
          )
            throw new Error("Operation ID is bound to different content");
          return this.detail(id);
        }
        await this.verifyRetry(
          a,
          requestId,
          fence,
          predecessor,
          { source: "user", text, images, files },
          authorUserId,
          claimToken,
        );
        if (
          images?.length ||
          files?.length ||
          this.attachments.has(a.id, requestId)
        )
          this.preparedAttachments(
            a,
            requestId,
            text,
            images,
            files,
            authorUserId,
            "direct",
            !!fence?.retryOf,
          );
        if (a.state === "stopping") {
          a.deliveries.push({
            id: requestId,
            text,
            source: "user",
            authorUserId,
            author: authorUserId ? this.store.user(authorUserId) : undefined,
            status: "failed",
            questionIds: [],
            images,
            files,
            at: Date.now(),
            error: "Wait for the observed turn outcome before sending",
          });
          if (fence || singleCall)
            this.store.queueSubmissionFence(
              id,
              requestId,
              encodeFence({
                state: "claimed",
                owner: fence?.owner ?? submissionOwner(authorUserId),
                hash:
                  fence?.hash ??
                  envelopeHash({ source: "user", text, images, files }),
                retryOf: fence?.retryOf,
                tokenHash: fence?.tokenHash,
              }),
              fence
                ? encodeFence({ ...fence, state: "reserved", hash: undefined })
                : undefined,
            );
          this.save();
          return this.detail(id);
        }
        return this.deliver(
          a,
          text,
          requestId,
          "user",
          [],
          undefined,
          images,
          false,
          authorUserId,
          fence
            ? encodeFence({
                state: "claimed",
                owner: fence.owner,
                hash: fence.hash,
                retryOf: fence.retryOf,
                tokenHash: fence.tokenHash,
              })
            : singleCall
              ? encodeFence({
                  state: "claimed",
                  owner: submissionOwner(authorUserId),
                  hash: envelopeHash({ source: "user", text, images, files }),
                })
              : undefined,
          singleCall,
          files,
        );
      } catch (error) {
        if (singleCall) throw new RequestRefused("Message was not admitted");
        throw error;
      }
    });
  }
  abandonCloseCandidate(id: string) {
    return this.serialize(id, async () => {
      const a = this.readableAgent(
        this.state.agents.find((a) => a.id === id) ?? this.store.byId(id),
      );
      if (!a || a.role !== "orc") throw new Error("Orc session not found");
      return a.closed
        ? { closed: true as const, unknownOperationIds: [] }
        : {
            closed: false as const,
            unknownOperationIds: this.abandonUnknownIds(a),
          };
    });
  }
  private abandonUnknownIds(a: RuntimeAgent): string[] {
    if (
      a.closed ||
      a.role !== "orc" ||
      !["idle", "error"].includes(a.state) ||
      a.turnId ||
      a.stop?.status === "pending" ||
      this.opening.has(a.id) ||
      this.treeActions.has(a.id) ||
      this.state.agents.some((w) => w.ownerId === a.id && !w.closed) ||
      a.questions.some((q) => q.state !== "answered") ||
      !!followUpInspectionCandidate(a) ||
      a.deliveries.some(
        (d) =>
          pendingFollowUp(d) ||
          d.status === "queued" ||
          d.status === "sending" ||
          (d.status === "uncertain" &&
            d.source !== "user" &&
            !answeredUnknownAnswer(a, d)),
      )
    )
      throw new Error(
        "This session cannot abandon unconfirmed submissions while work, questions or owned agents remain",
      );
    const ids = a.deliveries
      .filter((d) => d.status === "uncertain" && d.source === "user")
      .map((d) => d.id);
    if (!ids.length)
      throw new Error("No unconfirmed user submissions to abandon");
    return ids;
  }
  async closeTree(
    id: string,
    abandonUnknownOperationIds?: string[],
    confirmRisks = false,
  ) {
    this.assertInstanceAvailable();
    if (confirmRisks) return this.closeConfirmedTree(id);
    if (abandonUnknownOperationIds !== undefined)
      return this.closeAbandoningUnknown(id, abandonUnknownOperationIds);
    const a = this.agent(id);
    if (a.role !== "orc")
      throw new RequestRefused("Only an Orc tree can be closed");
    if (this.closingTrees.has(id)) throw new RequestRefused("Tree is closing");
    const members = this.state.agents.filter(
      (w) => w.ownerId === id && !w.closed,
    );
    const validate = () => {
      if (this.writeFailure) throw this.writeFailure;
      if (this.disposed) throw new Error("Workspace is stopped");
      if (this.treeActions.has(id))
        throw new Error("Tree settings are being saved");
      this.assertIdle(a);
      if (!a.threadId)
        throw new Error(`${a.title}: Native thread startup is unconfirmed`);
      for (const member of [a, ...members.filter((w) => !w.closed)]) {
        if (
          this.queues.has(member.id) ||
          this.opening.has(member.id) ||
          this.closingChildren.has(member.id)
        )
          throw new Error(`${member.title} has an in-flight operation`);
      }
      for (const w of members.filter((w) => !w.closed)) {
        const reason = this.childCloseReason(w);
        if (reason)
          throw new Error(
            `${w.role[0]!.toUpperCase() + w.role.slice(1)} “${w.title}”: ${reason}`,
          );
        if (!w.threadId)
          throw new Error(`${w.title}: Native thread startup is unconfirmed`);
      }
    };
    try {
      validate(); // No releases or durable close requests on preflight failure.
    } catch (error) {
      throw new RequestRefused(
        error instanceof Error ? error.message : "Close refused",
      );
    }
    this.closingTrees.add(id);
    try {
      for (const member of [...members, a]) {
        validate();
        let released: Awaited<ReturnType<Workspace["release"]>>;
        try {
          released = await this.release(member, validate);
          if (released?.hasRetainedNativeWork)
            throw new Error("Pi has retained native work");
          if (this.disposed)
            throw new Error("Workspace stopped during native release");
          this.handles.delete(member.id);
          if (member === a) validate();
          else {
            const reason = this.childCloseReason(member);
            if (reason) throw new Error(`${member.title}: ${reason}`);
          }
          this.failedChildCloses.delete(member.id);
          member.closed = true;
          this.save();
        } catch (error) {
          throw new Error(
            `${member.title}: Native thread release failed: ${String(error)}. Retry Close tree after inspecting the outcome.`,
          );
        } finally {
          await released?.unlock();
        }
      }
      return { closed: true as const, id };
    } finally {
      this.closingTrees.delete(id);
    }
  }
  private async closeConfirmedTree(id: string) {
    const root = this.agent(id);
    if (root.role !== "orc")
      throw new RequestRefused("Only an Orc tree can be closed");
    if (this.closingTrees.has(id)) throw new RequestRefused("Tree is closing");
    const members = this.state.agents.filter(
      (a) => a.ownerId === id && !a.closed,
    );
    const tree = [root, ...members];
    const risk = (a: RuntimeAgent) =>
      JSON.stringify({
        deliveries: a.deliveries.map((d) => [d.id, d.status, d.mode]),
        questions: a.questions.map((q) => [q.id, q.state]),
        stop: a.stop,
      });
    const risks = new Map(tree.map((a) => [a.id, risk(a)]));
    const validate = () => {
      if (this.writeFailure) throw this.writeFailure;
      if (this.disposed) throw new Error("Workspace is stopped");
      if (this.treeActions.has(id))
        throw new Error("Tree settings are being saved");
      const currentMembers = this.state.agents.filter(
        (a) => a.ownerId === id && !a.closed,
      );
      if (currentMembers.some((a) => !members.includes(a)))
        throw new Error("Tree membership changed");
      for (const a of tree.filter((a) => !a.closed)) {
        if (
          a.state === "working" ||
          a.state === "stopping" ||
          a.stop?.status === "pending" ||
          this.currentExecutions.get(a.id)?.view.state === "working"
        )
          throw new Error(`${a.title} has current work`);
        if (
          this.queues.has(a.id) ||
          this.opening.has(a.id) ||
          this.closingChildren.has(a.id)
        )
          throw new Error(`${a.title} has an in-flight operation`);
        if (!a.threadId)
          throw new Error(`${a.title}: Native thread startup is unconfirmed`);
        if (risk(a) !== risks.get(a.id))
          throw new Error(`${a.title} changed during closure`);
      }
    };
    try {
      validate();
    } catch (error) {
      throw new RequestRefused(
        error instanceof Error ? error.message : "Close refused",
      );
    }
    this.closingTrees.add(id);
    try {
      // Retain the queue and prevent it from running after restore, including Pi.
      for (const a of tree) {
        if (
          a.backend === "pi" ||
          a.deliveries.some(
            (d) => d.mode === "follow_up" && d.status === "waiting",
          )
        )
          a.followUpPaused = true;
      }
      this.save();
      for (const a of [...members, root]) {
        validate();
        let released: Awaited<ReturnType<Workspace["release"]>>;
        try {
          released = await this.release(a, validate);
          this.handles.delete(a.id);
          validate();
          a.closed = true;
          this.save();
        } catch (error) {
          throw new Error(
            `${a.title}: Native thread release failed: ${String(error)}. Inspect before retrying.`,
          );
        } finally {
          await released?.unlock();
        }
      }
      return { closed: true as const, id };
    } finally {
      this.closingTrees.delete(id);
    }
  }
  closeStatus(id: string) {
    if (this.disposed || this.writeFailure)
      return { status: "unknown" as const };
    if (this.closingTrees.has(id)) return { status: "unknown" as const };
    const a =
      this.state.agents.find((item) => item.id === id) ?? this.store.byId(id);
    if (!a || a.role !== "orc") return { status: "unknown" as const };
    return { status: a.closed ? ("closed" as const) : ("open" as const) };
  }
  private closeAbandoningUnknown(id: string, operationIds: string[]) {
    if (this.closingTrees.has(id))
      return Promise.reject(new RequestRefused("Tree is closing"));
    const close = this.serialize(id, async () => {
      const a = this.agent(id);
      const validate = () => {
        const actual = this.abandonUnknownIds(a);
        if (
          actual.length !== operationIds.length ||
          new Set(operationIds).size !== actual.length ||
          actual.some((id) => !operationIds.includes(id))
        )
          throw new Error(
            "Unconfirmed submissions changed. Read the session and confirm again.",
          );
      };
      try {
        validate();
      } catch (error) {
        throw new RequestRefused(
          error instanceof Error ? error.message : "Close refused",
        );
      }
      let released: Awaited<ReturnType<Workspace["release"]>>;
      try {
        released = await this.release(a, validate);
        this.handles.delete(id);
        validate();
        a.closed = true;
        this.save();
        return { closed: true as const, id };
      } finally {
        await released?.unlock();
      }
    });
    // Guard new reservations from the time this close is queued, including
    // while earlier session work is still finishing.
    this.closingTrees.add(id);
    return close.finally(() => this.closingTrees.delete(id));
  }
  answerBatch(
    id: string,
    answers: Answer[],
    operationId: string,
    authorUserId?: string,
    requireReservation = false,
    predecessor?: SubmissionEnvelope,
    claimToken?: string,
    singleCall = false,
  ) {
    return this.serialize(id, async () => {
      try {
        const a = this.agent(id, true);
        if (a.role !== "orc")
          throw new Error("Answer owned agent questions through Orc");
        const frozen = answers.map((answer) => ({
          questionId: answer.questionId,
          answer: answer.answer.trim(),
        }));
        const fence = this.submissionFence(
          id,
          operationId,
          { source: "question", answers: frozen },
          authorUserId,
        );
        if (requireReservation && !fence)
          throw new Error("Submission reservation required");
        if (fence?.state === "rejected")
          throw new Error("Submission was not admitted");
        if (fence?.state === "superseded")
          throw new Error("Submission has already been replaced");
        const prior = a.deliveries.find((d) => d.id === operationId);
        if (singleCall && (fence || prior))
          throw new Error("Operation already exists");
        if (fence?.state === "claimed") {
          if (!prior) throw new Error("Submission outcome unknown");
          return this.detail(id);
        }
        if (fence && prior) throw new Error("Submission outcome unknown");
        if (prior) {
          if (
            prior.source !== "question" ||
            JSON.stringify(prior.answers) !== JSON.stringify(frozen)
          )
            throw new Error("Operation ID is bound to different content");
          return this.detail(id);
        }
        await this.verifyRetry(
          a,
          operationId,
          fence,
          predecessor,
          { source: "question", answers: frozen },
          authorUserId,
          claimToken,
        );
        if (a.state === "stopping")
          throw new Error(
            "Wait for the observed turn outcome before answering",
          );
        if (
          !frozen.length ||
          new Set(frozen.map((answer) => answer.questionId)).size !==
            frozen.length
        )
          throw new Error("Choose a non-empty batch of distinct questions");
        const validateQuestions = () =>
          frozen.map((answer) => {
            const q = a.questions.find((q) => q.id === answer.questionId);
            if (!q || q.state !== "unanswered")
              throw new Error(
                "Every submitted question must belong to this Orc and remain unanswered",
              );
            if (!answer.answer || answer.answer.length > 100_000)
              throw new Error("Write a valid answer for every question");
            // An earlier batch that already settled as unknown does not block a
            // new explicit answer: it is neither replayed nor rewritten, and its
            // receipt stays unknown. Work that is still in flight does block.
            if (
              a.deliveries.some(
                (d) =>
                  d.source === "question" &&
                  d.questionIds.includes(q.id) &&
                  ["sending", "queued"].includes(d.status),
              )
            )
              throw new Error(
                "Check the original answer batch before another submission",
              );
            return q;
          });
        validateQuestions();
        const questionIds = new Set(frozen.map((answer) => answer.questionId));
        const failed = a.deliveries.filter(
          (delivery) =>
            delivery.source === "question" &&
            delivery.status === "failed" &&
            delivery.questionIds.some((questionId) =>
              questionIds.has(questionId),
            ),
        );
        for (const delivery of failed)
          await this.requireNativeRejection(a, delivery.id);
        // Native events may arrive while history is being read, independently of
        // this session's serialized submissions.
        if (this.disposed || this.agent(id) !== a)
          throw new Error("Conversation changed while checking native history");
        if (this.agent(id).state === "stopping")
          throw new Error(
            "Wait for the observed turn outcome before answering",
          );
        const questions = validateQuestions();
        if (requireReservation && failed.length && !fence?.retryOf)
          throw new Error("Retry requires a linked reservation");
        const text = frozen
          .map(
            (answer, i) =>
              `Question: ${questions[i].text}\nAnswer: ${answer.answer}`,
          )
          .join("\n\n");
        return this.deliver(
          a,
          text,
          operationId,
          "question",
          frozen.map((answer) => answer.questionId),
          frozen,
          undefined,
          false,
          authorUserId,
          fence
            ? encodeFence({
                state: "claimed",
                owner: fence.owner,
                hash: fence.hash,
                retryOf: fence.retryOf,
                tokenHash: fence.tokenHash,
              })
            : singleCall
              ? encodeFence({
                  state: "claimed",
                  owner: submissionOwner(authorUserId),
                  hash: envelopeHash({ source: "question", answers: frozen }),
                })
              : undefined,
          singleCall,
        );
      } catch (error) {
        // No new answer can be sent before deliver() starts. Do not propagate
        // runtime/read details from this pre-admission phase to MCP callers.
        if (singleCall) throw new RequestRefused("Answer was not admitted");
        throw error;
      }
    });
  }
  skills(id: string) {
    return this.options.runtime.skills(
      this.agent(id).project.path,
      this.agent(id).backend ?? "codex",
      this.agent(id).project.environment,
    );
  }
  private authenticated(token: string) {
    const a = this.state.agents.find((a) => a.token === token && !a.closed);
    if (!a) throw new Error("Agent authorization failed");
    return a;
  }
  identity(token: string) {
    const a = this.authenticated(token);
    return { id: a.id, role: a.role, tools: [...roleTools[a.role]] };
  }
  private ownedChild(
    owner: RuntimeAgent,
    id: string,
    role: "worker" | "reviewer" | "researcher",
  ) {
    const w = this.agent(id);
    if (w.role !== role || w.ownerId !== owner.id)
      throw new Error(
        `${role === "reviewer" ? "Reviewer" : role === "researcher" ? "Researcher" : "Worker"} does not belong to this Orc`,
      );
    return w;
  }
  async tool(token: string, name: string, args: unknown): Promise<unknown> {
    this.assertInstanceAvailable();
    const a = this.authenticated(token);
    if (!(roleTools[a.role] as readonly string[]).includes(name))
      throw new Error("Tool is not available to this role");
    if (
      this.closingTrees.has(a.ownerId ?? a.id) &&
      !name.endsWith("_read") &&
      !name.endsWith("_list")
    )
      throw new Error("Tree is closing");
    if (name.endsWith("_start") || name.endsWith("_send"))
      this.cancelHandoff(a.id);
    switch (name) {
      case "web_fetch_structured":
      case "web_links":
      case "web_docs_resolve":
      case "web_docs_fetch":
        return callWebTool(name, args, this.options.configFiles?.configPath);
      case "orc_handoff": {
        const input = z
          .object(toolDefinitions.orc_handoff.shape)
          .strict()
          .parse(args);
        this.readableAgent(a);
        if (
          a.state !== "working" ||
          !a.turnId ||
          a.turnEnded ||
          this.handoffBlocked(a)
        )
          throw new Error(
            "User handoff requires the current working Orc turn with no pending work, questions or unknown outcomes",
          );
        const previous = this.handoffs.get(a.id);
        if (previous?.turnId === a.turnId) {
          if (previous.cancelled)
            throw new Error(
              "This turn's handoff was cancelled by continued work; finish normally",
            );
        } else
          this.handoffs.set(a.id, {
            turnId: a.turnId,
            summary: input.summary,
            cancelled: false,
          });
        return { pending: true, turnId: a.turnId };
      }
      case "researcher_start":
      case "reviewer_start":
      case "worker_start": {
        const isReviewer = name === "reviewer_start";
        const isResearcher = name === "researcher_start";
        const input = isResearcher
          ? z.object(toolDefinitions.researcher_start.shape).parse(args)
          : z.object(toolDefinitions[name].shape).strict().parse(args);
        const review = isReviewer
          ? z.object(toolDefinitions.reviewer_start.shape).parse(args)
          : undefined;
        return this.serialize(a.id, async () => {
          this.agent(a.id);
          await this.assertProject(a.project, a.backend);
          const requested = parseProjectReference(input.project);
          if (
            input.project.includes(":") &&
            requested.environment !== environmentId(a.project)
          )
            throw new Error(
              "Delegation cannot change the tree execution environment",
            );
          const registered = (
            await this.projects(environmentId(a.project))
          ).find((p) => p.alias === requested.alias);
          if (!registered) throw new Error("Registered project not found");
          let project: Project = registered;
          if (
            environmentId(a.project) !== "local" &&
            project.environment?.target !== a.project.environment?.target
          )
            throw new Error("Original project execution target is unavailable");
          if (
            !isReviewer &&
            !isResearcher &&
            project.worktree &&
            !("branch" in input && input.branch)
          )
            throw new Error(
              "A branch is required for this worktree-enabled project",
            );
          // Members always resolve the instance's current preset, never the Orc's creation defaults.
          const preset = await resolveMemberPreset(
            this.options.memberPresets?.directory,
            this.store,
          );
          const role = isReviewer
            ? "reviewer"
            : isResearcher
              ? "researcher"
              : "worker";
          const assigned: MemberModelChoice = review
            ? preset.reviewers[review.profile]
            : isResearcher
              ? preset.researcher
              : preset.worker;
          const w: RuntimeAgent = {
            id: crypto.randomUUID(),
            token: crypto.randomUUID(),
            role,
            ownerId: a.id,
            project,
            title: input.title,
            backend: assigned.backend,
            provider: assigned.provider,
            model: assigned.model,
            effort: assigned.effort,
            serviceTier: "default",
            state: "idle",
            closed: false,
            questions: [],
            messages: [],
            deliveries: [],
          };
          if ("question" in input) {
            if (!this.options.researcherSnapshot)
              throw new Error("Researcher configuration is unavailable");
            w.researcherSnapshot = await this.options.researcherSnapshot();
            w.researchQuestion = input.question;
          }
          if (review) {
            if (!this.options.reviewerSnapshot)
              throw new Error("Reviewer configuration is unavailable");
            w.reviewerSnapshot = await this.options.reviewerSnapshot(
              review.profile,
            );
            w.reviewTarget = {
              profile: review.profile,
              spec: review.spec,
              fixedPoint: review.fixedPoint,
              reviewedHead: review.reviewedHead,
            };
          }
          // A Worker inherits its owner's captured division and never reads the
          // file itself; an owner without one keeps the fixed legacy duties.
          if (role === "worker" && a.roleDivisionSnapshot !== undefined)
            w.roleDivisionSnapshot = a.roleDivisionSnapshot;
          await this.assertProject(project, w.backend);
          {
            const model = (await this.models()).find(
              (m) =>
                m.id === w.model &&
                (m.backend ?? "codex") === (w.backend ?? "codex") &&
                m.provider === w.provider,
            );
            if (!model || !model.efforts.includes(w.effort))
              throw new Error(
                `Member preset ${preset.id} assigns an unavailable ${role} model or reasoning effort (${w.backend ?? "codex"}${w.provider ? `/${w.provider}` : ""}/${w.model} · ${w.effort}). Edit the preset or select another.`,
              );
            w.serviceTier =
              (a.treeFast ?? a.serviceTier !== "default")
                ? (model.fastTier ?? "default")
                : "default";
          }
          const assignment =
            "question" in input
              ? `Assigned research question: ${input.question}\n\n${input.message}`
              : `Assigned spec: ${input.spec}\n${review ? `Review target: ${reviewTargetText(w.reviewTarget!)}\n` : ""}\n${input.message}`;
          if (assignment.length > 100_000)
            throw new Error(
              "Message is too long, including the assignment target",
            );
          const admissionKey = await this.projectAdmissionKey(project);
          await this.serialize(admissionKey, async () => {
            await this.assertAdmissionIdentity(project, admissionKey);
            if ("branch" in input && input.branch !== undefined) {
              const selectedProject = project;
              let competing =
                !isReviewer &&
                !project.worktree &&
                this.state.agents.some(
                  (member) =>
                    member.id !== a.id &&
                    !member.closed &&
                    (this.sameProjectDirectory(
                      selectedProject,
                      member.project.path,
                      environmentId(member.project),
                      member.project.environment?.target,
                    ) ||
                      (environmentId(member.project) ===
                        environmentId(selectedProject) &&
                        (environmentId(selectedProject) === "local" ||
                          member.project.environment?.target ===
                            selectedProject.environment?.target) &&
                        member.project.alias === selectedProject.alias &&
                        !member.project.worktree)),
                );
              if (!this.options.environments)
                throw new Error(
                  "Branch checkout is unavailable; check og on the project device",
                );
              if (
                !isReviewer &&
                !project.worktree &&
                environmentId(project) !== "local"
              ) {
                const members = this.state.agents.filter(
                  (member) =>
                    member.id !== a.id &&
                    !member.closed &&
                    environmentId(member.project) === environmentId(project) &&
                    member.project.environment?.target ===
                      project.environment?.target,
                );
                const roots =
                  await this.options.environments.directoryIdentities(
                    project.environment!,
                    [
                      project.path,
                      ...members.map((member) => member.project.path),
                    ],
                  );
                if (
                  !roots[0] ||
                  `project-admission:${projectDirectoryKey({ ...project, path: roots[0] })}` !==
                    admissionKey
                )
                  throw new Error(
                    "Registered project directory changed during admission",
                  );
                competing = roots.slice(1).includes(roots[0]);
              }
              let checkout;
              try {
                checkout = await this.options.environments.checkout(
                  project,
                  input.branch,
                  !isReviewer && !competing ? "prepare" : "resolve",
                );
              } catch (error) {
                if (competing)
                  throw new Error(
                    "Cannot switch the registered checkout while another active Grove member uses it; resolve the requested branch before retrying.",
                  );
                throw error;
              }
              project = {
                ...project,
                path: checkout.path,
                environment: a.project.environment,
              };
              w.project = project;
            }
            this.store.track(w, true);
            this.state.agents.push(w);
            this.save();
          });
          try {
            await this.handle(w);
          } catch (error) {
            if (isReviewer || isResearcher) {
              w.state = "error";
              w.error = `${isReviewer ? "Reviewer" : "Researcher"} thread startup unconfirmed: ${String(error)}. Inspect this agent before replacing it; do not replay start.`;
              this.save();
              return this.detail(w.id);
            }
            w.closed = true;
            this.save();
            throw error;
          }
          await this.deliver(w, assignment, crypto.randomUUID(), "worker");
          return this.detail(w.id);
        });
      }
      case "researcher_list":
      case "reviewer_list":
      case "worker_list": {
        this.readableAgent(a);
        z.object(toolDefinitions[name].shape).parse(args);
        return this.state.agents
          .filter(
            (w) =>
              w.role ===
                (name === "researcher_list"
                  ? "researcher"
                  : name === "reviewer_list"
                    ? "reviewer"
                    : "worker") &&
              w.ownerId === a.id &&
              !w.closed,
          )
          .map((w) => this.publicAgent(w));
      }
      case "researcher_read":
      case "reviewer_read":
      case "worker_read": {
        const input = z.object(toolDefinitions[name].shape).parse(args);
        const w = this.ownedChild(
          a,
          "workerId" in input
            ? input.workerId
            : "researcherId" in input
              ? input.researcherId
              : input.reviewerId,
          name === "worker_read"
            ? "worker"
            : name === "researcher_read"
              ? "researcher"
              : "reviewer",
        );
        const page = w.threadId
          ? await readingPage(
              this.options.runtime,
              w.threadId,
              input.before
                ? Buffer.from(
                    JSON.stringify({ before: input.before }),
                  ).toString("base64url")
                : undefined,
              w.deliveries,
              undefined,
              (m) => questionEntry(m, w.questions),
            )
          : { messages: [], nextCursor: null };
        const nativeClients = new Set(
          page.messages.filter((m) => m.clientId).map((m) => m.clientId),
        );
        const rows = input.before
          ? page.messages
          : [
              ...new Map(
                [
                  ...page.messages,
                  ...w.messages.filter(
                    (m) => !m.provisional || !nativeClients.has(m.clientId),
                  ),
                ].map((m) => [m.id, m]),
              ).values(),
            ];
        const messages = structuredClone(rows.slice(-(input.limit ?? 20)));
        const hasMore = rows.length > messages.length || !!page.nextCursor;
        return {
          [w.role]: this.publicAgent(w),
          messages,
          hasMore,
          nextBefore: hasMore ? messages[0]?.id : null,
        };
      }
      case "researcher_send":
      case "reviewer_send":
      case "worker_send": {
        const input = z.object(toolDefinitions[name].shape).parse(args);
        const w = this.ownedChild(
          a,
          "workerId" in input
            ? input.workerId
            : "researcherId" in input
              ? input.researcherId
              : input.reviewerId,
          name === "worker_send"
            ? "worker"
            : name === "researcher_send"
              ? "researcher"
              : "reviewer",
        );
        for (const id of input.questionIds ?? [])
          if (!w.questions.some((q) => q.id === id && q.state === "delegated"))
            throw new Error("Delegated question not found");
        return this.serialize(w.id, async () => {
          this.agent(w.id);
          if ((w.role === "reviewer" || w.role === "researcher") && !w.threadId)
            throw new Error(
              `${w.role === "researcher" ? "Researcher" : "Reviewer"} thread startup is unconfirmed; inspect native history before replacing this agent`,
            );
          const previous = w.reviewTarget;
          let text = input.message;
          if ("reviewedHead" in input) {
            const target = {
              profile: previous!.profile,
              spec: input.spec,
              fixedPoint: input.fixedPoint,
              reviewedHead: input.reviewedHead,
            };
            if (
              w.closeRequest &&
              JSON.stringify(target) !== JSON.stringify(previous)
            )
              throw new Error(
                "Closing Reviewer cannot accept a new review target",
              );
            if (w.closeRequest && !input.questionIds?.length)
              throw new Error(
                "Closing Reviewer only accepts delegated answers",
              );
            text = `Review target: ${reviewTargetText(target)}\n\n${input.message}`;
            if (text.length > 100_000)
              throw new Error(
                "Message is too long, including the review target",
              );
            w.reviewTarget = target;
            this.save();
          }
          await this.deliver(
            w,
            text,
            crypto.randomUUID(),
            "worker",
            input.questionIds,
          );
          if (w.deliveries.at(-1)?.status === "failed") {
            w.reviewTarget = previous;
            this.save();
          }
          return this.detail(w.id);
        });
      }
      case "researcher_close":
      case "reviewer_close":
      case "worker_close": {
        const input = z.object(toolDefinitions[name].shape).parse(args);
        const w = this.ownedChild(
          a,
          "workerId" in input
            ? input.workerId
            : "researcherId" in input
              ? input.researcherId
              : input.reviewerId,
          name === "worker_close"
            ? "worker"
            : name === "researcher_close"
              ? "researcher"
              : "reviewer",
        );
        if (this.treeActions.has(a.id))
          throw new Error("Tree settings are being saved");
        if (input.confirmInterrupted && (w.state !== "error" || w.turnId))
          throw new Error(
            "Only an interrupted owned agent with no observed active turn can be confirmed",
          );
        w.closeRequest ??= {
          reason: "Waiting for current work to finish",
        };
        if (input.confirmInterrupted) w.turnEnded = true;
        this.failedChildCloses.delete(w.id);
        this.save();
        await this.advanceChildCloses();
        return {
          closed: w.closed,
          closing: !w.closed,
          [`${w.role}Id`]: w.id,
          reason: w.closed ? undefined : w.closeRequest.reason,
        };
      }
      case "researcher_report": {
        const input = z
          .object(toolDefinitions.researcher_report.shape)
          .parse(args);
        if (input.question !== a.researchQuestion)
          throw new Error(
            "Report question does not match assigned research question",
          );
        return this.report(
          a,
          `Researcher “${a.title}” reports (Question: ${a.researchQuestion}):\n\n${input.message}`,
          crypto.randomUUID(),
        );
      }
      case "reviewer_report": {
        const input = z
          .object(toolDefinitions.reviewer_report.shape)
          .parse(args);
        if (
          input.reviewedHead !== a.reviewTarget?.reviewedHead ||
          input.fixedPoint !== a.reviewTarget?.fixedPoint ||
          input.spec !== a.reviewTarget?.spec
        )
          throw new Error(
            "Report HEAD/spec/fixed point does not match current review target",
          );
        return this.report(
          a,
          `Reviewer “${a.title}” reports (${reviewTargetText(a.reviewTarget!)}):\n\n${input.message}`,
          crypto.randomUUID(),
        );
      }
      case "worker_report": {
        const input = z.object(toolDefinitions.worker_report.shape).parse(args);
        return this.report(
          a,
          `Worker “${a.title}” reports:\n\n${input.message}`,
          crypto.randomUUID(),
        );
      }
    }
  }
  private async report(worker: RuntimeAgent, text: string, requestId: string) {
    if (text.length > 100_000)
      throw new Error("Message is too long, including the report header");
    const owner = this.agent(worker.ownerId!);
    this.cancelHandoff(owner.id);
    owner.deliveries.push({
      id: requestId,
      text,
      source:
        worker.role === "researcher"
          ? "researcher"
          : worker.role === "reviewer"
            ? "reviewer"
            : "worker",
      ...(worker.role === "researcher"
        ? {
            reportingResearcherId: worker.id,
            researchQuestion: worker.researchQuestion,
          }
        : worker.role === "reviewer"
          ? {
              reportingReviewerId: worker.id,
              reviewTarget: structuredClone(worker.reviewTarget),
            }
          : { reportingWorkerId: worker.id }),
      status: "queued",
      questionIds: [],
      at: Date.now(),
    });
    this.save();
    if (this.instanceAction) {
      // An async native question can arrive while admissions are barred. Keep
      // its forwarding intent durable, without submitting it during maintenance.
      this.deferredReports.set(requestId, owner.id);
      return this.detail(owner.id);
    }
    return this.serialize(owner.id, () =>
      this.deliver(
        this.agent(owner.id),
        text,
        requestId,
        worker.role === "researcher"
          ? "researcher"
          : worker.role === "reviewer"
            ? "reviewer"
            : "worker",
      ),
    );
  }
  private childCloseReason(w: RuntimeAgent) {
    let reason: string | undefined;
    if (this.queues.has(w.id) || this.opening.has(w.id))
      reason = "Waiting for in-flight owned agent operations";
    else if (
      w.deliveries.some((d) =>
        ["queued", "sending", "uncertain"].includes(d.status),
      )
    )
      reason = "Waiting for owned agent delivery confirmation";
    else if (
      this.state.agents
        .find((a) => a.id === w.ownerId)
        ?.deliveries.some(
          (d) =>
            (d.reportingWorkerId ??
              d.reportingReviewerId ??
              d.reportingResearcherId) === w.id && d.status !== "sent",
        )
    )
      reason =
        "Waiting for report delivery to Orc; retry rejected reports or inspect unconfirmed delivery";
    else if (w.questions.some((q) => q.state !== "answered"))
      reason = "Waiting for answers to delegated questions";
    else if (
      w.state === "working" ||
      w.state === "stopping" ||
      (localCodex(w) &&
        (w.turnEnded === false ||
          w.stop?.status === "pending" ||
          w.stop?.status === "unknown")) ||
      (w.state !== "idle" && !w.turnEnded)
    )
      reason =
        w.state === "working"
          ? "Waiting for current work to finish"
          : "Current turn outcome is unconfirmed; inspect the owned agent before resolving closure";
    return reason;
  }
  private async release(a: RuntimeAgent, validate: () => void) {
    if (!this.handles.has(a.id) && a.backend === "pi") {
      if (!this.options.runtime.releaseColdPi)
        throw new Error("Passive Pi release unavailable");
      await this.assertProject(a.project, a.backend);
      validate();
      return this.options.runtime.releaseColdPi(a);
    }
    if (
      !this.handles.has(a.id) &&
      a.threadId &&
      a.backend !== "pi" &&
      this.options.runtime.releaseThread
    ) {
      await this.assertProject(a.project, a.backend);
      validate();
      await this.options.runtime.releaseThread(a.threadId);
    } else {
      const handle = a.threadId
        ? await this.handle(a, false)
        : this.handles.get(a.id);
      validate(); // Acquisition may reveal work or a disconnect.
      if (a.backend === "pi" && handle) {
        if (!handle.closeQuiescent)
          throw new Error("Non-interrupting Pi release unavailable");
        await handle.closeQuiescent();
      } else await handle?.close();
      if (a.backend === "pi") {
        this.handles.delete(a.id);
        if (!this.options.runtime.releaseColdPi)
          throw new Error("Passive Pi release unavailable");
        return this.options.runtime.releaseColdPi(a);
      }
    }
  }
  private async advanceChildCloses() {
    if (this.disposed || this.instanceAction) return;
    let changed = false;
    const releases: Promise<void>[] = [];
    for (const w of this.state.agents) {
      if (
        w.role === "orc" ||
        (this.shuttingDown && localCodex(w)) ||
        w.closed ||
        !w.closeRequest ||
        this.closingChildren.has(w.id) ||
        this.failedChildCloses.has(w.id)
      )
        continue;
      const reason =
        this.treeActions.has(w.ownerId!) || this.closingTrees.has(w.ownerId!)
          ? "Waiting for in-flight tree operations"
          : this.childCloseReason(w);
      if (reason) {
        if (w.closeRequest.reason !== reason) {
          w.closeRequest.reason = reason;
          changed = true;
        }
        continue;
      }
      this.closingChildren.add(w.id);
      releases.push(
        (async () => {
          let released: Awaited<ReturnType<Workspace["release"]>>;
          try {
            released = await this.release(w, () => {
              const reason = this.childCloseReason(w);
              if (reason) throw new Error(reason);
            });
            if (released?.hasRetainedNativeWork)
              throw new Error("Pi has retained native work");
            if (this.disposed) return;
            this.handles.delete(w.id);
            w.closed = true;
            this.save();
          } catch (error) {
            if (this.disposed) return;
            this.failedChildCloses.add(w.id);
            w.closeRequest!.reason = `Native thread release failed: ${String(error)}. Retry ${w.role} close.`;
          } finally {
            try {
              await released?.unlock();
            } finally {
              this.closingChildren.delete(w.id);
              this.save();
            }
          }
        })(),
      );
    }
    if (changed) this.save();
    await Promise.all(releases);
  }
  private assertIdle(a: RuntimeAgent) {
    if (a.deliveries.some(pendingFollowUp))
      throw new Error(`${a.title} has follow-ups to resolve before closing`);
    if (followUpInspectionCandidate(a))
      throw new Error(
        `${a.title} has a follow-up turn with an unconfirmed outcome`,
      );
    // A verified terminal failure settles its turn even though it leaves the
    // Orc in state "error": Pi projects a failed provider turn that way. Work
    // in progress, stopping, an unverified outcome and every unknown delivery
    // in the conditions below still refuse closure.
    const settledFailure = a.state === "error" && a.turnEnded === true;
    if (
      (a.state !== "idle" && !settledFailure) ||
      (localCodex(a) &&
        (a.turnEnded === false ||
          a.stop?.status === "pending" ||
          a.stop?.status === "unknown")) ||
      this.opening.has(a.id) ||
      a.deliveries.some(
        (d) =>
          d.status === "queued" ||
          d.status === "sending" ||
          (d.status === "uncertain" && !answeredUnknownAnswer(a, d)),
      )
    )
      throw new Error(
        `${a.title} is still working or has an unconfirmed delivery`,
      );
    if (
      a.role !== "orc" &&
      this.agent(a.ownerId!).deliveries.some(
        (d) =>
          (d.reportingWorkerId ??
            d.reportingReviewerId ??
            d.reportingResearcherId) === a.id && d.status !== "sent",
      )
    )
      throw new Error(`${a.title} has an undelivered report to Orc`);
    if (a.questions.some((q) => q.state !== "answered"))
      throw new Error(`${a.title} has unanswered questions`);
  }
  /** Observe terminal events for known local turns before shutting down their server. */
  async prepareShutdown() {
    this.shuttingDown = true;
    this.save();
    const turns = this.state.agents.flatMap((a) => {
      const handle = this.handles.get(a.id);
      return localCodex(a) &&
        !a.closed &&
        a.turnId &&
        handle &&
        (a.state === "working" ||
          a.state === "stopping" ||
          (a.state === "error" && a.turnEnded === false))
        ? [{ agent: a, handle, turnId: a.turnId }]
        : [];
    });
    await Promise.all(
      turns.map(async ({ agent, handle, turnId }) => {
        let unsubscribe = () => {};
        let timer: ReturnType<typeof setTimeout> | undefined;
        const key = `${agent.id}/${turnId}`;
        let evidence: "observed" | "superseded" | "unknown" = "unknown";
        const note = (value: typeof evidence) => {
          evidence = value;
        };
        let observers = this.shutdownTurnEvidence.get(key);
        if (!observers)
          this.shutdownTurnEvidence.set(key, (observers = new Set()));
        observers.add(note);
        const finished = new Promise<
          "observed" | "superseded" | "unknown" | "timeout" | "disposed"
        >((resolve) => {
          const check = () => {
            if (this.completedTurns.has(key)) resolve(evidence);
            else if (this.disposed) resolve("disposed");
          };
          unsubscribe = this.subscribe(check);
          timer = setTimeout(() => resolve("timeout"), 4500);
          check();
        });
        try {
          if (
            !this.completedTurns.has(`${agent.id}/${turnId}`) &&
            agent.stop?.status !== "pending" &&
            agent.stop?.status !== "unknown"
          )
            void handle.interrupt(turnId).catch(() => {});
          const status = await finished;
          log[status === "timeout" ? "warn" : "info"]({
            event: "shutdown.turn_wait",
            status,
          });
        } finally {
          unsubscribe();
          observers.delete(note);
          if (!observers.size) this.shutdownTurnEvidence.delete(key);
          if (timer) clearTimeout(timer);
        }
      }),
    );
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const check of this.followUpChecks.values())
      if (check.timer) clearTimeout(check.timer);
    this.followUpChecks.clear();
    this.automaticFollowUps.clear();
    this.followUpAdmissions.clear();
    this.pendingFollowUpTerminals = new WeakMap();
    this.deferredReports.clear();
    this.timeline.dispose();
    this.branches.dispose();
    for (const watch of this.provisionalWatches) watch.invalidate();
    this.subscribers.clear();
    this.completedItems.clear();
    this.liveBodies.clear();
    this.liveBodyBytes = 0;
    this.connections.clear();
    void this.options.runtime.close().catch(() => {
      log.error({ event: "runtime.release", status: "failed" });
    });
    this.store.close();
  }
}
