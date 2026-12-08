import { RequestRefused } from "./runtime";
import { recentWindow } from "./conversation-reading";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  Agent,
  Detail,
  Host,
  Settings,
  Snapshot,
  Answer,
  MessageImage,
  MessageFile,
} from "../src/contracts";
import type { Workspace } from "./workspace";

export const qualify = (host: string, id: string) => `${host}:${id}`;
function qualified<T extends Agent>(host: Host, a: T): T {
  // Whitelist public fields at the execution boundary, including when a peer
  // accidentally returns an internal agent record. Credentials never cross it.
  const publicAgent: Agent = {
    id: qualify(host.id, a.id),
    role: a.role,
    backend: a.backend ?? "codex",
    provider: a.provider,
    reviewTarget: a.reviewTarget,
    ownerId: a.ownerId ? qualify(host.id, a.ownerId) : undefined,
    project: a.project,
    directoryBranch: a.directoryBranch,
    title: a.title,
    model: a.model,
    effort: a.effort,
    state: a.state,
    workUnconfirmed: a.workUnconfirmed,
    currentExecution: a.currentExecution,
    connection: a.connection,
    lastInterrupted: a.lastInterrupted,
    execution: a.execution,
    userHandoff: a.userHandoff,
    finalFailure: a.finalFailure,
    workingSince: a.workingSince,
    lastActivityAt: a.lastActivityAt,
    participants: a.participants,
    threadId: a.threadId,
    turnId: a.turnId,
    error: a.error,
    closed: a.closed,
    researchQuestion: a.researchQuestion,
    questions: a.questions,
    unansweredCount: a.unansweredCount,
    recoveryCount: a.recoveryCount,
    serviceTier: a.serviceTier,
    treeFast: a.treeFast,
    treeFastBusy: a.treeFastBusy,
    treeFastError: a.treeFastError,
    stop: a.stop,
    closeRequest: a.closeRequest,
    followUpPaused: a.followUpPaused,
    followUpCount: a.followUpCount,
    readingRevision: a.readingRevision,
    historyCursor: a.historyCursor,
    hostId: host.id,
  };
  if ("deliveries" in a && "messages" in a) {
    const detail = a as unknown as Detail;
    return {
      ...publicAgent,
      messages: recentWindow(
        detail.messages.map((m) => ({
          ...m,
          delivery: m.delivery
            ? {
                ...m.delivery,
                reportingWorkerId: m.delivery.reportingWorkerId
                  ? qualify(host.id, m.delivery.reportingWorkerId)
                  : undefined,
                reportingReviewerId: m.delivery.reportingReviewerId
                  ? qualify(host.id, m.delivery.reportingReviewerId)
                  : undefined,
                reportingResearcherId: m.delivery.reportingResearcherId
                  ? qualify(host.id, m.delivery.reportingResearcherId)
                  : undefined,
              }
            : undefined,
        })),
        [],
      ),
      deliveries: detail.deliveries.map((d) => ({
        ...d,
        reportingResearcherId: d.reportingResearcherId
          ? qualify(host.id, d.reportingResearcherId)
          : undefined,
        reportingReviewerId: d.reportingReviewerId
          ? qualify(host.id, d.reportingReviewerId)
          : undefined,
        reportingWorkerId: d.reportingWorkerId
          ? qualify(host.id, d.reportingWorkerId)
          : undefined,
      })),
      followUps: detail.followUps,
      canContinueFollowUps: detail.canContinueFollowUps,
    } as unknown as T;
  }
  return publicAgent as T;
}
// The instance exposes only its local workspace. Qualified IDs retain durable
// browser operation/cache identity; they never select a remote execution route.
export class HostService {
  readonly identity: { id: string; name: string };
  constructor(
    readonly workspace: Workspace,
    readonly options: {
      directory: string;
      name?: string;
      origin: () => string;
    },
  ) {
    mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    const file = join(options.directory, "hosts.json");
    const state = existsSync(file)
      ? JSON.parse(readFileSync(file, "utf8"))
      : { id: crypto.randomUUID() };
    if (typeof state.id !== "string" || !state.id || state.id.includes(":"))
      throw new Error("Invalid instance identity");
    // Keep the durable identity namespace. Existing state is read without rewriting
    // it; obsolete credential fields have no authority and need no migration.
    if (!existsSync(file)) {
      writeFileSync(file, JSON.stringify({ id: state.id }), { mode: 0o600 });
      chmodSync(file, 0o600);
    }
    this.identity = { id: state.id, name: options.name ?? "This instance" };
  }
  private local(): Host {
    return { ...this.identity, url: this.options.origin(), connected: true };
  }
  private raw(id: string) {
    const prefix = this.identity.id + ":";
    if (!id.startsWith(prefix))
      throw new RequestRefused("Conversation belongs to another Peer");
    return id.slice(prefix.length);
  }
  previewDirectory(id: string) {
    return this.workspace.previewDirectory(this.raw(id));
  }
  subscribe(f: () => void) {
    return this.workspace.subscribe(f);
  }
  snapshot(): Snapshot {
    return {
      ...this.workspace.snapshot(),
      entryId: this.identity.id,
      hosts: [this.local()],
      agents: this.workspace.snapshot().agents.map((a) =>
        qualified(this.local(), {
          ...a,
          participants:
            a.role === "orc"
              ? this.workspace.store.participants(a.id)
              : undefined,
        }),
      ),
    };
  }
  projects(environment?: string) {
    return this.workspace.projects(environment);
  }
  historyProjects() {
    return this.workspace.historyProjects();
  }
  environments() {
    return this.workspace.environmentCatalogue();
  }
  previewProject(id: string) {
    return this.workspace.previewProject(this.raw(id));
  }
  resolveWorktree(project: import("../src/contracts").Project, path: string) {
    return this.workspace.resolveWorktree(project, path);
  }
  remoteProjectRead(
    project: import("../src/contracts").Project,
    request: Record<string, unknown>,
  ) {
    return this.workspace.remoteProjectRead(project, request);
  }
  models() {
    return this.workspace.models();
  }
  async weekly() {
    return {
      ...(await this.workspace.weekly()),
      hostId: this.identity.id,
      source: this.identity.name,
    };
  }
  async history(alias: string, query: string, cursor?: string) {
    const page = await this.workspace.history(alias, query, cursor);
    return {
      ...page,
      sessions: page.sessions.map((s) => ({
        ...s,
        agentId: s.agentId ? qualify(this.identity.id, s.agentId) : undefined,
      })),
    };
  }
  async historySession(alias: string, threadId: string) {
    const session = await this.workspace.historySession(alias, threadId);
    return {
      ...session,
      agentId: session.agentId
        ? qualify(this.identity.id, session.agentId)
        : undefined,
    };
  }
  async historyMessages(alias: string, threadId: string, cursor?: string) {
    return this.workspace.historyMessages(alias, threadId, cursor, (m) =>
      this.qualifyMessage(m),
    );
  }
  async resumeHistory(alias: string, threadId: string, archived: boolean) {
    return qualified(
      this.local(),
      await this.workspace.resumeHistory(alias, threadId, archived),
    );
  }
  async createOrc(
    alias: string,
    settings?: Settings,
    classifyPreflight = false,
  ) {
    return qualified(
      this.local(),
      await this.workspace.createOrc(alias, settings, classifyPreflight),
    );
  }
  async detail(id: string) {
    return this.detailSnapshot(id);
  }
  detailSnapshot(id: string) {
    return qualified(this.local(), this.workspace.detail(this.raw(id)));
  }
  userMessageOutline(id: string) {
    return this.workspace.userMessageOutline(this.raw(id));
  }
  agentMessageWindow(
    id: string,
    selection: { operation?: string; cursor?: string; direction?: string },
  ) {
    return this.workspace.agentMessageWindow(this.raw(id), selection, (m) =>
      this.qualifyMessage(m),
    );
  }
  async agentHistory(
    id: string,
    cursor?: string,
    budget?: import("./conversation-reading").HistoryReadBudget,
  ) {
    return this.workspace.agentHistory(
      this.raw(id),
      cursor,
      (m) => this.qualifyMessage(m),
      budget,
    );
  }
  watchProvisional(
    id: string,
    messages: import("../src/contracts").Message[],
    signal: AbortSignal,
  ) {
    return this.workspace.watchProvisional(this.raw(id), messages, signal);
  }
  projectMessages(
    id: string,
    messages: import("../src/contracts").Message[],
    observed?: ReadonlySet<string>,
  ) {
    return this.workspace
      .projectMessages(this.raw(id), messages, observed)
      .map((m) => this.qualifyMessage(m));
  }
  private qualifyMessage(m: import("../src/contracts").Message) {
    return {
      ...m,
      delivery: m.delivery ? this.qualifyDelivery(m.delivery) : undefined,
    };
  }
  private qualifyDelivery(d: import("../src/contracts").Delivery) {
    return {
      ...d,
      reportingWorkerId: d.reportingWorkerId
        ? qualify(this.identity.id, d.reportingWorkerId)
        : undefined,
      reportingReviewerId: d.reportingReviewerId
        ? qualify(this.identity.id, d.reportingReviewerId)
        : undefined,
      reportingResearcherId: d.reportingResearcherId
        ? qualify(this.identity.id, d.reportingResearcherId)
        : undefined,
    };
  }
  async synchronizeDetail(id: string) {
    return qualified(
      this.local(),
      await this.workspace.synchronizeDetail(this.raw(id)),
    );
  }
  recoveryPage(id: string, cursor?: string) {
    const page = this.workspace.recoveryPage(this.raw(id), cursor);
    return {
      ...page,
      deliveries: page.deliveries.map((d) => this.qualifyDelivery(d)),
    };
  }
  browserRecoveryPage(id: string, cursor?: string) {
    const page = this.workspace.browserRecoveryPage(this.raw(id), cursor);
    return {
      ...page,
      deliveries: page.deliveries.map((d) => this.qualifyDelivery(d)),
    };
  }
  browserRecoveryCount(id: string) {
    return this.workspace.browserRecoveryCount(this.raw(id));
  }
  browserMemberOperation(id: string, operationId: string) {
    return this.workspace.browserMemberOperation(this.raw(id), operationId);
  }
  recovery(id: string, operationId: string) {
    return this.qualifyDelivery(
      this.workspace.recovery(this.raw(id), operationId),
    );
  }
  questionHistory(
    id: string,
    selection: { item?: string; operation?: string; pending?: boolean } = {},
  ) {
    return this.workspace.questionHistory(this.raw(id), selection);
  }
  historyQuestions(
    alias: string,
    threadId: string,
    selection: { item?: string; operation?: string },
  ) {
    return this.workspace.historyQuestions(alias, threadId, selection);
  }
  browserBodyMessage(
    id: string | undefined,
    alias: string,
    threadId: string,
    itemId: string,
  ) {
    return this.workspace.browserBodyMessage(
      id ? this.raw(id) : undefined,
      alias,
      threadId,
      itemId,
    );
  }
  messageBody(id: string, itemId: string) {
    return this.workspace.messageBody(this.raw(id), itemId);
  }
  liveMessageBody(id: string, itemId: string, operation?: string) {
    return this.workspace.liveMessageBody(this.raw(id), itemId, operation);
  }
  historyBody(alias: string, threadId: string, itemId: string) {
    return this.workspace.historyBody(alias, threadId, itemId);
  }
  skills(id: string) {
    return this.workspace.skills(this.raw(id));
  }
  beginAttachments(
    id: string,
    operation: string,
    input: unknown,
    authorUserId?: string,
  ) {
    return this.workspace.beginAttachments(
      this.raw(id),
      operation,
      input,
      authorUserId,
    );
  }
  discardAttachments(id: string, operation: string, authorUserId?: string) {
    return this.workspace.discardAttachments(
      this.raw(id),
      operation,
      authorUserId,
    );
  }
  putAttachment(
    id: string,
    operation: string,
    index: number,
    body: ReadableStream<Uint8Array> | null,
    authorUserId?: string,
  ) {
    return this.workspace.putAttachment(
      this.raw(id),
      operation,
      index,
      body,
      authorUserId,
    );
  }
  completeAttachments(id: string, operation: string, authorUserId?: string) {
    return this.workspace.completeAttachments(
      this.raw(id),
      operation,
      authorUserId,
    );
  }
  downloadAttachment(id: string, fileId: string) {
    return this.workspace.downloadAttachment(this.raw(id), fileId);
  }
  media(id: string, imageId: string, preview: boolean) {
    const raw = this.raw(id);
    this.workspace.detail(raw);
    return this.workspace.media(raw, imageId, preview);
  }
  async send(
    id: string,
    text: string,
    operationId: string,
    images?: MessageImage[],
    authorUserId?: string,
    predecessor?: import("./submission-admission").SubmissionEnvelope,
    claimToken?: string,
    files?: MessageFile[],
  ) {
    const result = await this.workspace.send(
      this.raw(id),
      text,
      operationId,
      images,
      authorUserId,
      true,
      predecessor,
      claimToken,
      false,
      files,
    );
    return qualified(this.local(), result);
  }
  // External user calls generate their own operation identity and never depend
  // on a client-side reservation or a replay after an uncertain response.
  async externalSend(
    id: string,
    text: string,
    operationId: string,
    userId: string,
  ) {
    return this.workspace.send(
      this.raw(id),
      text,
      operationId,
      undefined,
      userId,
      false,
      undefined,
      undefined,
      true,
    );
  }
  async externalAnswer(
    id: string,
    answers: Answer[],
    operationId: string,
    userId: string,
  ) {
    return this.workspace.answerBatch(
      this.raw(id),
      answers,
      operationId,
      userId,
      false,
      undefined,
      undefined,
      true,
    );
  }
  async enqueueFollowUp(
    id: string,
    text: string,
    operationId: string,
    images?: MessageImage[],
    authorUserId?: string,
    singleCall = false,
    files?: MessageFile[],
  ) {
    return qualified(
      this.local(),
      await this.workspace.enqueueFollowUp(
        this.raw(id),
        text,
        operationId,
        images,
        authorUserId,
        singleCall,
        files,
      ),
    );
  }
  async cancelFollowUp(id: string, operationId: string) {
    return qualified(
      this.local(),
      await this.workspace.cancelFollowUp(this.raw(id), operationId),
    );
  }
  lookupFollowUp(id: string, operationId: string) {
    return this.workspace.lookupFollowUp(this.raw(id), operationId);
  }
  inspectFollowUp(id: string, operationId: string) {
    return this.workspace.inspectFollowUp(this.raw(id), operationId);
  }
  async resumeFollowUps(id: string) {
    return qualified(
      this.local(),
      await this.workspace.resumeFollowUps(this.raw(id)),
    );
  }
  reconcileSettings(id: string) {
    return this.workspace.reconcileSettings(this.raw(id));
  }
  async updateSettings(
    id: string,
    settings: { model: string; effort: string; provider?: string },
  ) {
    return qualified(
      this.local(),
      await this.workspace.updateSettings(this.raw(id), settings),
    );
  }
  async updateTreeFast(id: string, fast: boolean, retry = false) {
    return qualified(
      this.local(),
      await this.workspace.updateTreeFast(this.raw(id), fast, retry),
    );
  }
  async rename(id: string, title: string) {
    return qualified(
      this.local(),
      await this.workspace.rename(this.raw(id), title),
    );
  }
  abandonCloseCandidate(id: string) {
    return this.workspace.abandonCloseCandidate(this.raw(id));
  }
  closeTree(
    id: string,
    abandonUnknownOperationIds?: string[],
    confirmRisks = false,
  ) {
    return this.workspace.closeTree(
      this.raw(id),
      abandonUnknownOperationIds,
      confirmRisks,
    );
  }
  closeStatus(id: string) {
    return this.workspace.closeStatus(this.raw(id));
  }
  async answerBatch(
    id: string,
    answers: Answer[],
    operationId: string,
    authorUserId?: string,
    predecessor?: import("./submission-admission").SubmissionEnvelope,
    claimToken?: string,
  ) {
    return qualified(
      this.local(),
      await this.workspace.answerBatch(
        this.raw(id),
        answers,
        operationId,
        authorUserId,
        true,
        predecessor,
        claimToken,
      ),
    );
  }
  retryDelivery(id: string, deliveryId: string) {
    return this.workspace.retryDelivery(this.raw(id), deliveryId);
  }
  lookup(id: string, operationId: string) {
    return this.workspace.inspectSubmission(this.raw(id), operationId);
  }
  reserveSubmission(id: string, authorUserId?: string) {
    return this.workspace.reserveSubmission(this.raw(id), authorUserId);
  }
  reserveRetry(id: string, operationId: string, authorUserId?: string) {
    return this.workspace.reserveRetry(this.raw(id), operationId, authorUserId);
  }
  inspectRetry(
    id: string,
    operationId: string,
    envelope: import("./submission-admission").SubmissionEnvelope,
    authorUserId?: string,
  ) {
    return this.workspace.inspectRetry(
      this.raw(id),
      operationId,
      envelope,
      authorUserId,
    );
  }
  finalizeSubmission(
    id: string,
    operationId: string,
    envelope: import("./submission-admission").SubmissionEnvelope,
    authorUserId?: string,
    predecessor?: import("./submission-admission").SubmissionEnvelope,
  ) {
    return this.workspace.finalizeSubmission(
      this.raw(id),
      operationId,
      envelope,
      authorUserId,
      predecessor,
    );
  }
  async deleteFailedSubmission(
    id: string,
    operationId: string,
    authorUserId?: string,
  ) {
    return qualified(
      this.local(),
      await this.workspace.deleteFailedSubmission(
        this.raw(id),
        operationId,
        authorUserId,
      ),
    );
  }
  async stop(id: string, turnId: string) {
    return qualified(
      this.local(),
      await this.workspace.stop(this.raw(id), turnId),
    );
  }
}
