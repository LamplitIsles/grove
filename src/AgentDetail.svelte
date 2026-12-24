<script lang="ts">
  import { reading } from "./api";
  import MessageBody from "./MessageBody.svelte";
  import { submissionResult } from "./outgoing.svelte";
  import { transcriptPositions } from "./transcript-state";
  import SessionSettings from "./SessionSettings.svelte";
  import FilePreview from "./FilePreview.svelte";
  import MessageImages from "./MessageImages.svelte";
  import MessageFiles from "./MessageFiles.svelte";
  import type { AttachmentRefs } from "./attachments";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { X, Square, ArrowDown, MessageCircle, ChevronDown, RotateCcw, PanelRight } from "@lucide/svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import { questionPanels, setQuestionPanel } from "./question-state.svelte";
  import { navigation, setSurface, removeQuestionDrawer, back } from "./navigation.svelte";
  import { untrack, onMount, tick } from "svelte";
  import type { Answer, Agent, Detail, Skill, Message, Delivery } from "./contracts";
  import { elapsed } from "./api";
  import { executionStatus } from "./execution-status";
  import TitleEditor from "./TitleEditor.svelte";
  import * as Sidebar from "$lib/components/ui/sidebar/index.js";
  import type { Snippet } from "svelte";
  import Markdown from "./Markdown.svelte";
  import WorkerReport from "./WorkerReport.svelte";
  import MessageOutline from "./MessageOutline.svelte";
  import ConversationTimeline from "./ConversationTimeline.svelte";
  import Composer from "./Composer.svelte";
  import Questions from "./Questions.svelte";
  import { dismissedAnswerOperations, isDismissedPending, outgoing, receiptAlreadyAccepted } from "./outgoing.svelte";
  import * as m from "./paraglide/messages";
  let { projection, retryTimeline, globalActions, showAuthors, users, detail, ready = true, queueReady = false, queueView = null, queueUser, onenqueue, oncheckqueue, onqueueaction, tree, owner, skills, now, connected, mediaConnected, workers, lastSeen, actionError, closeError, onrefresh, onstop, onupdate, onrename, onclose, onopen, onsend, onanswer, onretry, onretryuser, retryErrors = {}, dispatching = [], optimisticWorking = false }: { projection:import("./queue-replica").TimelineView|null; retryTimeline:()=>void; globalActions: Snippet; showAuthors: boolean; users?: import("./contracts").Human[]; detail: Detail; ready?: boolean; queueReady?: boolean; queueView?: import("./queue-replica").QueueView | null; queueUser: string; onenqueue: (id:string,text:string,operationId:string,refs:AttachmentRefs) => Promise<{status:"accepted" | "rejected" | "unknown"; queueProgress?:import("./queue-contract").QueueProgress; error?:string}>; oncheckqueue: (id:string,operationId:string) => Promise<import("./queue-contract").LookupFollowUpResult>; onqueueaction: (id:string,member:"cancelFollowUp" | "resumeFollowUps",operationId?:string) => Promise<void>; tree?: Agent; owner?: Agent; skills: Skill[]; now: number; connected: boolean; mediaConnected: boolean; workers: Agent[]; lastSeen?: number; actionError: string; closeError?: string; onupdate: (value: Detail) => void; onrefresh: () => Promise<void>; onstop: () => Promise<boolean>; onrename: (title: string) => Promise<string | undefined>; onclose: () => void; onopen: (id: string) => void; onsend: (agentId: string, text: string, requestId: string, refs: AttachmentRefs) => Promise<boolean>; onanswer: (answers: Answer[], operationId: string, text?: string) => Promise<void>; onretry: (id: string, delivery?: Delivery) => Promise<void>; onretryuser: (agentId:string,operationId:string,delivery?:Delivery) => Promise<void>; retryErrors?: Record<string,string>; dispatching?: string[]; optimisticWorking?: boolean; } = $props();
  let fullBatches = $state<Delivery[]>([]);
  let recoveryRecords = $state<Delivery[]>([]), recoveryCursor = $state<string | null | undefined>(undefined), recoveryError = $state("");
  async function loadRecoveries() {
    if (recoveryCursor === null) return;
    try {
      const page = await reading<{deliveries: Delivery[]; nextCursor: string | null}>(`/deliveries?${new URLSearchParams({agent: detail.id, ...(recoveryCursor ? {cursor: recoveryCursor} : {})})}`, detail.id);
      recoveryRecords = [...new Map([...recoveryRecords, ...page.deliveries].map(d => [d.id, d])).values()];
      recoveryCursor = page.nextCursor; recoveryError = "";
    } catch(e) { recoveryError = (e as Error).message; }
  }
  const recoveries = $derived([...new Map([...recoveryRecords, ...fullBatches, ...detail.deliveries].map(d => [d.id, d])).values()].map(d => (d.source === "user" || d.source === "question") && d.status !== "sent" && receiptAlreadyAccepted(detail.id, d.id) ? {...d,status:"sent" as const,error:undefined} : d));
  const timelineMessages = $derived([...detail.messages, ...recoveries.filter(d => (d.source === "user" || d.source === "question") && d.status === "failed" && !detail.messages.some(m => m.id === d.id || m.clientId === d.id)).map(d => ({id:d.id, clientId:d.id, provisional:true, role:"user" as const, text:d.text, bodyRef:d.recoveryRef ? d.id : undefined, delivery:d, images:d.images, files:d.files, at:d.at}))]);
  const visibleState = $derived(executionStatus(detail));
  const displayWorking = $derived(visibleState === "working" || (visibleState !== "stopping" && optimisticWorking));
  const previousInterrupted = $derived(detail.currentExecution ? !!detail.currentExecution.lastInterrupted : !!detail.lastInterrupted);
  const obsoleteDisconnect = $derived(detail.currentExecution?.state === "idle" && (detail.error === "App-server disconnected. Send a message to resume the thread." || detail.error === "Backend restarted. Send a message to resume."));
  const previousError = $derived(detail.currentExecution?.state === "idle" && !obsoleteDisconnect ? detail.error : undefined);
  const queued = $derived((detail.followUpCount ?? 0) > 0);
  let timeline = $state<ConversationTimeline>();
  function beginPosition() { return timeline?.beginSend(); }
  function positionSent(operation: string, generation: number) { void timeline?.positionSent(operation, generation); }
  let answerPosition = $state(false);
  function positionAnswer(operation: string, generation: number) {
    answerPosition = true;
    const target = timeline;
    void target?.positionSent(operation, generation, true).then(() => { if (!panelVisible) target.releaseAnswerSpace(); });
  }
  let follow = $state(true);
  let outlineOpen=$state(false), currentAnchor=$state<string>();
  let outlineTrigger=$state<HTMLButtonElement|null>(null);
  let pinnedImage = $state<string>();
  const expandedReports = untrack(() => transcriptPositions.get(detail.id)?.reports ?? new Set<string>());
  const closedReports = untrack(() => transcriptPositions.get(detail.id)?.closedReports ?? new Set<string>());
  let record = $state.raw<Message | null>(null);
  const recordQuestions = $derived((projection?.questions ?? []).filter(q => record?.questionItemId
    ? q.itemId === record.questionItemId : record?.delivery?.questionIds.includes(q.id)).sort((a,b)=>a.index-b.index));
  $effect(()=>{
    const pending = recordQuestions.find(q=>q.state==="unanswered");
    if (record && connected && pending) openPending(pending.itemId);
  });
  let pendingItem = $state<string>();
  let beforeRecord = false;
  const pendingOpen = $derived(!!questionPanels[detail.id]);
  const panelOpen = $derived(pendingOpen || !!record);
  function openRecord(message: Message) {
    if (!record) beforeRecord = pendingOpen;
    record = message;
  }
  function closeRecord() { record = null; setQuestionPanel(detail.id, beforeRecord && pendingCount > 0); }
  function openPending(item?: string) { record = null; pendingItem = item; setQuestionPanel(detail.id, true); }

  let narrow = $state(matchMedia("(max-width: 1100px)").matches);
  $effect(() => {
    const media = matchMedia("(max-width: 1100px)");
    const resize = () => narrow = media.matches;
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  });
  let drawerWasOpen = false;
  $effect(() => {
    const requested = panelOpen;
    const drawerOpen = navigation.surfaces.includes("questions");
    if (!requested && drawerOpen) { removeQuestionDrawer(); return; }
    if (navigation.surfaces.includes("file-preview")) return;
    if (!narrow) { drawerWasOpen = false; removeQuestionDrawer(); return; }
    if (drawerWasOpen && !drawerOpen) {
      drawerWasOpen = false;
      if (record) closeRecord(); else setQuestionPanel(detail.id, false);
      return;
    }
    drawerWasOpen = drawerOpen;
    // A fresh question waits for the currently visible foreground to dismiss.
    if (requested && !drawerOpen && !navigation.surfaces.length) setSurface("questions", true);
  });
  const panelVisible = $derived(panelOpen && (!narrow ? !navigation.surfaces.length : navigation.surfaces.at(-1) === "questions"));
  $effect(() => {
    if (answerPosition && !panelVisible) {
      answerPosition = false;
      void tick().then(() => timeline?.releaseAnswerSpace());
    }
  });
  function toggleQuestions() {
    if (record) { closeRecord(); if (!beforeRecord) removeQuestionDrawer(); return; }
    setQuestionPanel(detail.id, !pendingOpen);
    if (pendingOpen) removeQuestionDrawer();
  }
  function jumpKey(event: KeyboardEvent) {
    if (
      event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      event.metaKey === event.ctrlKey || event.altKey || event.shiftKey ||
      (event.key !== "ArrowUp" && event.key !== "ArrowDown")
    ) return;
    if (!timeline || navigation.surfaces.some(surface => surface !== "sidebar") || panelOpen) return;
    event.preventDefault();
    if (event.key === "ArrowUp") timeline.jumpToTop();
    else void timeline.jumpToBottom();
  }
  onMount(() => {
    window.addEventListener("keydown", jumpKey);
    return () => window.removeEventListener("keydown", jumpKey);
  });
  onMount(() => {
    const dismissRecord = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || !record || !panelVisible) return;
      event.preventDefault(); event.stopImmediatePropagation();
      closeRecord(); if (!beforeRecord) removeQuestionDrawer();
    };
    window.addEventListener("keydown", dismissRecord, true);
    return () => window.removeEventListener("keydown", dismissRecord, true);
  });
  let questionRetryErrors = $state<Record<string,string>>({});
  let retryingAnswers = $state<string[]>([]);
  async function retryAnswer(delivery: Delivery) {
    if (retryingAnswers.includes(delivery.id)) return;
    retryingAnswers = [...retryingAnswers, delivery.id];
    questionRetryErrors = {...questionRetryErrors, [delivery.id]: ""};
    try { await onretry(delivery.id, delivery); } catch(e) { questionRetryErrors = {...questionRetryErrors, [delivery.id]: (e as Error).message}; }
    finally { retryingAnswers = retryingAnswers.filter(id => id !== delivery.id); }
  }
  function answerSubmitted() { setQuestionPanel(detail.id, false); removeQuestionDrawer(); }
  let reasonOpen = $state(false);
  let reasonIdentity: string | undefined;
  let reasonCause: string | undefined;
  $effect(() => {
    if (reasonIdentity !== detail.id || reasonCause !== detail.error) reasonOpen = false;
    reasonIdentity = detail.id;
    reasonCause = detail.error;
  });
  const executionLabel = $derived(detail.execution?.retrying ? m.execution_retrying() : detail.execution?.kind === "capacity" ? m.execution_capacity() : m.execution_failed());
  const pausedFollowUp = $derived(detail.state === "error" && queueView?.paused && !detail.error && !detail.execution && !(queueView?.items ?? []).some(item => item.status === "failed") && !detail.deliveries.some(item => item.status === "failed" || (item.status === "uncertain" && item.mode !== "follow_up")));
  let fullQuestions = $state<import("./contracts").Question[]>([]);
  let questionError = $state("");
  let questionRevision = $state(0);
  let questionLoading = $state(false);
  let batchLoading = $state(false), batchError = $state("");
  const questionReadKey = $derived(JSON.stringify([detail.id, detail.questions.map(q => [q.id, q.state]), detail.unansweredCount]));
  $effect(() => {
    const identities = questionReadKey, revision = questionRevision;
    const id = untrack(() => detail.id);
    if (!pendingOpen || !connected) { questionLoading = false; return; }
    const controller = new AbortController();
    questionLoading = true;
    void untrack(() => reading<import("./contracts").Question[]>(`/questions?${new URLSearchParams({agent: id, pending: "true"})}`, id, controller.signal))
      .then(questions => { if (!controller.signal.aborted) { fullQuestions = questions; questionError = ""; } })
      .catch(e => { if (!controller.signal.aborted) questionError = (e as Error).message; })
      .finally(() => { if (!controller.signal.aborted) questionLoading = false; });
    return () => controller.abort();
  });
  // HTTP question identities also locate unresolved operations outside the
  // bounded detail delivery window, without copying another transcript.
  const batchReferences = $derived([...new Map([
    ...fullQuestions.flatMap(q => q.answerOperation && detail.questions.find(ref => ref.id === q.id)?.state !== "answered" ? [q.answerOperation] : []),
    ...detail.deliveries.filter(d => d.source === "question" && d.status !== "sent").map(d => ({id:d.id,status:d.status})),
  ].map(ref => [ref.id, ref])).values()].filter(ref => detail.deliveries.find(d => d.id === ref.id)?.status !== "sent" && !isDismissedPending(detail.id, ref.id, ref.status)));
  const batchReadKey = $derived(JSON.stringify(batchReferences));
  $effect(() => {
    const key = batchReadKey, revision = questionRevision;
    if (!pendingOpen || !connected) return;
    const id = untrack(() => detail.id);
    const batches = untrack(() => batchReferences.map(ref => detail.deliveries.find(d => d.id === ref.id) ?? {...ref,source:"question" as const,recoveryRef:true,text:"",at:0,questionIds:[]}));
    const controller = new AbortController();
    batchLoading = true;
    void untrack(() => Promise.all(batches.map(d => d.recoveryRef ? reading<Delivery>(`/recovery?${new URLSearchParams({agent: id, operation: d.id})}`, id, controller.signal) : d)))
      .then(deliveries => { if (!controller.signal.aborted) { fullBatches = deliveries; batchError = ""; } })
      .catch(e => { if (!controller.signal.aborted) batchError = (e as Error).message; })
      .finally(() => { if (!controller.signal.aborted) batchLoading = false; });
    return () => controller.abort();
  });
  const blockedQuestions = $derived(new Set([
    ...dismissedAnswerOperations(detail.id).flatMap(operation => operation.questionIds),
    ...outgoing.entries.filter(o => o.agentId === detail.id && o.answers).flatMap(o => o.answers!.map(a => a.questionId)),
    ...detail.deliveries.filter(d => d.source === "question" && d.status !== "sent").flatMap(d => d.questionIds),
    ...fullQuestions.filter(q => q.answerOperation && q.answerOperation.status !== "sent").map(q => q.id),
  ]));
  const shownQuestions = $derived(fullQuestions.filter(q => detail.questions.find(ref => ref.id === q.id)?.state !== "answered" && !blockedQuestions.has(q.id)));
  const shownBatches = $derived(fullBatches.filter(d => detail.deliveries.find(ref => ref.id === d.id)?.status !== "sent" && !isDismissedPending(detail.id, d.id, detail.deliveries.find(ref => ref.id === d.id)?.status ?? d.status)).map(d => ({...d,status: detail.deliveries.find(ref => ref.id === d.id)?.status ?? d.status})));
  const pending = $derived(detail.questions.filter(q => q.state !== "answered"));
  const pendingCount = $derived(detail.role === "orc" ? Math.max(0, (detail.unansweredCount ?? pending.length) - pending.filter(q => blockedQuestions.has(q.id)).length) : pending.length);
  $effect(() => {
    if (!ready || !connected || !pendingOpen || pendingCount || questionLoading || questionError || batchLoading || batchError || shownQuestions.length) return;
    setQuestionPanel(detail.id, false);
    if (!record) removeQuestionDrawer();
  });

</script>
<aside class="agent-detail" aria-label={detail.title}>
  <header class="detail-heading"><div class="detail-meta"><Sidebar.Trigger /><div class="mobile-back"><Button variant="ghost" size="sm" onclick={onclose}>{navigation.details.length > 1 ? m.back_orc() : m.back_sessions()}</Button></div><div class="role-project">{detail.role === "orc" ? m.orc() : detail.role === "reviewer" ? "Reviewer" : detail.role === "researcher" ? "Researcher" : m.worker()} / {detail.project.alias}{#if detail.project.environment && detail.project.environment.id!=="local"} · {detail.project.environment.name}{/if}</div><div class="detail-status">{#if detail.error && !optimisticWorking && visibleState !== "stopping" && detail.currentExecution?.state !== "idle" && !(detail.lastInterrupted && detail.state === "idle")}<button class="execution-feedback" class:failed={!displayWorking && !detail.execution?.retrying} class:working={displayWorking || detail.execution?.retrying} aria-expanded={reasonOpen} aria-controls="execution-reason" onclick={() => reasonOpen = !reasonOpen}><i></i>{displayWorking ? m.working() : detail.state === "error" ? m.failed() : executionLabel}{#if detail.execution?.retrying && detail.state === "working"}<span>{elapsed(detail.workingSince, now)}</span>{/if}<ChevronDown size={12} /></button>{:else}<span class:working={displayWorking} class:failed={visibleState === "error" && !displayWorking && !pausedFollowUp} class:queued={!displayWorking && ((queued && visibleState === "idle") || pausedFollowUp)}><i></i>{detail.closeRequest ? m.closing_worker() : displayWorking ? m.working() + (detail.state === "working" ? " " + elapsed(detail.workingSince, now) : "") : visibleState === "stopping" ? m.stopping() : pausedFollowUp ? "Queue paused" : visibleState === "error" ? m.failed() : queued ? queueView?.paused ? "Queue paused" : "Queued" : m.idle()}</span>{/if}{#if pendingCount}<Badge variant="outline" class="border-amber-500/30 text-amber-200">{m.needs_input()}</Badge>{/if}</div>{#if detail.role !== "reviewer" && detail.role !== "researcher"}<SessionSettings {detail} {tree} connected={connected && ready} {onupdate} />{:else}<span>{detail.backend === "pi" ? "Pi" : "Codex"} · {detail.provider ? detail.provider + "/" : ""}{detail.model} · {detail.effort}</span>{/if}{@render globalActions()}{#if detail.role==="orc"}<Button onkeydown={event=>{if(event.key==="Enter" || event.key===" ") event.stopPropagation();}} bind:ref={outlineTrigger} variant="ghost" size="icon-sm" aria-label={m.message_outline()} title={m.message_outline()} disabled={navigation.surfaces.some(surface=>surface!=="outline")} aria-expanded={outlineOpen} onclick={()=>outlineOpen=!outlineOpen}><PanelRight /></Button>{/if}</div>{#if detail.error && reasonOpen && visibleState !== "stopping" && detail.currentExecution?.state !== "idle" && !(detail.lastInterrupted && detail.state === "idle")}<div class="execution-reason" id="execution-reason" role="status">{detail.error}</div>{/if}<TitleEditor title={detail.title} editable={ready && detail.role === "orc" && connected} {onrename} />
    {#if ready && detail.connection?.state === "connecting"}<p class="session-recovery-note" role="status">{m.session_restoring()}</p>{:else if ready && detail.connection?.state === "failed"}<div class="session-recovery-note failed" role="status">{m.session_restore_failed()} <Button variant="ghost" size="sm" disabled={!connected} onclick={onrefresh}>{m.retry()}</Button>{#if detail.connection.error}<details><summary>{m.session_error_details()}</summary><div class="session-recovery-detail">{detail.connection.error}</div></details>{/if}</div>{/if}
    {#if ready && !displayWorking && (previousInterrupted || previousError)}<div class="session-recovery-note" role="status">{previousInterrupted ? m.session_interrupted() : m.session_previous_error()}{#if previousError || (detail.lastInterrupted && detail.error && !obsoleteDisconnect)}<details><summary>{m.session_error_details()}</summary><div class="session-recovery-detail">{previousError ?? detail.error}</div></details>{/if}</div>{/if}
  </header>
  {#if detail.researchQuestion}<div class="review-target">Question: {detail.researchQuestion}</div>{/if}
  {#if detail.reviewTarget}<p class="review-target">{detail.reviewTarget.profile} · {detail.reviewTarget.spec} · {detail.reviewTarget.fixedPoint} → {detail.reviewTarget.reviewedHead}</p>{/if}
  {#if closeError}<p class="detail-close-error" role="alert">{closeError}</p>{/if}
  <div class="detail-body"><div class="dialogue-column"><div class="conversation-wrap">{#key ready ? detail.threadId ?? "live" : "pending"}<ConversationTimeline bind:this={timeline} agentId={detail.id} boundary={detail.threadId} status={projection?.status} caughtUp={queueReady} retry={retryTimeline} live={timelineMessages} deliveries={recoveries} {ready} {connected} detailError={!ready ? actionError : ""} reports={expandedReports} {closedReports} pinned={pinnedImage} onfollow={value => follow = value} onanchor={operation=>currentAnchor=operation}>
    {#snippet header()}
    {#if !connected}<p class="host-outage" role="status">{m.host_offline()}{#if lastSeen}<br/>{m.last_seen({ time: new Date(lastSeen).toLocaleString() })}{/if}</p>{/if}
    {#if detail.closeRequest}<p class="model-note">{detail.closeRequest.reason}</p>{/if}
    {#if owner}<button class="owner-link" onclick={() => onopen(owner.id)}>{m.assigned_by({ title: owner.title })}</button>{/if}
    {#if !ready && (actionError || !connected)}<div class="detail-loading" role="status"><p>{actionError}</p>{#if actionError || !connected}<Button variant="ghost" size="sm" disabled={!connected} onclick={onrefresh}>{m.retry()}</Button>{/if}</div>{/if}
    {#if ready && (!detail.threadId || projection?.status==="ready") && !detail.messages.length && !detail.questions.length}<div class="first-message"><h2>{m.first_heading()}</h2><p>{m.first_help({ project: detail.project.alias })}</p></div>{/if}
    {/snippet}
    {#snippet renderMessage(message: Message, grouped = false)}
      {@const author = message.author ? users?.find(person => person.id === message.author?.id) ?? message.author : undefined}
      {@const delivery = recoveries.find(d=>d.id===(message.clientId ?? message.id)) ?? message.delivery}
      {@const report = delivery && ["worker", "reviewer", "researcher"].includes(delivery.source) ? delivery : undefined}
      {#if report}<WorkerReport at={message.at} agentId={report.reportingResearcherId ?? report.reportingReviewerId ?? report.reportingWorkerId} kind={report.source === "researcher" ? "Researcher report" : report.source === "reviewer" ? "Reviewer report" : undefined} text={message.text} bodyRef={message.bodyRef} owningAgentId={detail.id} readPath={message.provisional ? `/recovery?${new URLSearchParams({agent: detail.id, operation: message.id})}` : undefined} sender={workers.find(w => w.id === (report.reportingResearcherId ?? report.reportingReviewerId ?? report.reportingWorkerId))?.title} initiallyExpanded={expandedReports.has(message.clientId ?? message.id) || (grouped && !closedReports.has(message.clientId ?? message.id))} onexpanded={value => { const id = message.clientId ?? message.id; if (value) { expandedReports.add(id); closedReports.delete(id); } else { expandedReports.delete(id); closedReports.add(id); } }} />
      {:else}<div class:user-message={message.role === "user"} class:failed-user={message.role === "user" && (delivery?.source === "user" || delivery?.source === "question") && submissionResult(delivery) === "rejected" && !dispatching.includes(delivery.id)} class:assistant-message={message.role === "assistant"}>{#if message.role === "user" && (delivery?.source === "user" || delivery?.source === "question") && submissionResult(delivery) === "rejected" && !dispatching.includes(delivery.id)}<Button class="retry-user" variant="ghost" size="icon-sm" aria-label={m.retry()} title={delivery.error || m.retry()} disabled={!connected || retryingAnswers.includes(delivery.id)} onclick={() => delivery.source === "question" ? retryAnswer(delivery) : onretryuser(detail.id,delivery.id,delivery)}><RotateCcw /></Button>{/if}<div class="message-role">{#if showAuthors && author}<span class="message-author" style:--author-color={author.color}><span>{author.name.slice(0,1).toUpperCase()}</span>{author.name}</span>{:else}{message.role === "assistant" ? detail.role === "orc" ? m.orc() : detail.role === "reviewer" ? "Reviewer" : detail.role === "researcher" ? "Researcher" : m.worker() : ""}{/if}</div><MessageBody text={message.text} bodyRef={message.bodyRef} agentId={detail.id} copyMessage at={message.at} readPath={message.provisional ? `/recovery?${new URLSearchParams({agent: detail.id, operation: message.id})}` : undefined}>
      {#snippet actions()}
        {#if message.role === "user" && !message.provisional && (message.questionItemId || message.delivery?.source === "question")}<Button class="question-record-entry" variant="ghost" size="icon-xs" aria-label="View questions and answers" title="View questions and answers" onclick={() => openRecord(message)}><MessageCircle /></Button>{/if}
      {/snippet}
      {#if message.role !== "user" && !message.provisional && (message.questionItemId || message.delivery?.source === "question")}<Button class="question-record-entry" variant="secondary" size="sm" onclick={() => openRecord(message)}><MessageCircle />View questions and answers</Button>{/if}
      {#if message.images?.length || message.localImageIds?.length}<MessageImages connected={mediaConnected} available={!message.provisional || delivery?.status === "sent"} agentId={detail.id} operationId={message.id} images={message.images} localImageIds={message.localImageIds} onviewer={open => { if (open) pinnedImage = message.id; else if (pinnedImage === message.id) pinnedImage = undefined; }} />{/if}
      {#if message.files?.length}<MessageFiles agentId={detail.id} files={message.files} downloadable={mediaConnected && (!message.provisional || delivery?.status === "sent")} />{/if}
      {#if delivery && submissionResult(delivery) === 'rejected' && !(delivery.source === "user" && dispatching.includes(delivery.id))}<small class="failed" role="status">{m.failed()}{#if questionRetryErrors[delivery.id] || retryErrors[detail.id + "/" + delivery.id] || delivery.error}<span> · {questionRetryErrors[delivery.id] || retryErrors[detail.id + "/" + delivery.id] || delivery.error}</span>{/if}</small>{/if}
      {#if delivery?.status === "sent" && delivery.error}<small class="failed" role="status">{delivery.error}</small>{/if}
      </MessageBody></div>{/if}
    {/snippet}
    {#snippet footer(readingSettled: boolean)}
    {#each recoveries.filter(d => detail.role !== "orc" && (readingSettled || !d.recoveryRef) && d.source !== "question" && d.source !== "user" && (submissionResult(d) === "rejected" || ((d.source === "worker" || d.source === "reviewer" || d.source === "researcher") && (d.status === "uncertain" || (d.status === "sent" && d.error))))) as delivery}<details class="delivery-error"><summary>{delivery.error}</summary>{#if delivery.source !== 'user'}<MessageBody text={delivery.text} bodyRef={delivery.recoveryRef ? delivery.id : undefined} agentId={detail.id} readPath={`/recovery?${new URLSearchParams({agent: detail.id, operation: delivery.id})}`} />{/if}{#if detail.role !== "reviewer" && detail.role !== "researcher" && (delivery.source === "worker" || delivery.source === "reviewer" || delivery.source === "researcher") && submissionResult(delivery) === "rejected"}<Button variant="ghost" size="sm" disabled={!connected} onclick={() => onretry(delivery.id)}>{m.retry()}</Button>{/if}</details>{/each}
    {#if readingSettled && recoveryCursor !== null && (recoveryCursor !== undefined || (detail.recoveryCount ?? 0) > recoveries.filter(d => d.status !== "sent").length)}<Button variant="ghost" size="sm" disabled={!connected} onclick={loadRecoveries}>{m.earlier_submissions()}</Button>{/if}
    {#if recoveryError}<p class="inline-error" role="alert">{recoveryError}</p>{/if}
    {#if ready && actionError}<div class="host-outage" role="alert"><p>{actionError}</p><Button variant="ghost" size="sm" onclick={() => document.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus()}>{m.message_orc()}</Button></div>{/if}
    {#if detail.stop?.status === "confirmed"}<p class="stop-confirmed" role="status">{m.stop_confirmed()}</p>{:else if detail.stop?.status === "unknown"}<p class="host-outage" role="status">{m.stop_unknown()} <Button variant="ghost" size="sm" onclick={onrefresh}>{m.retry_connection()}</Button></p>{:else if detail.stop?.status === "completed"}<p role="status">{m.stop_completed()}</p>{/if}
    {/snippet}
  </ConversationTimeline>{/key}
  {#if !follow}<Button class="jump-bottom" variant="secondary" size="icon-sm" aria-label={m.jump_bottom()} title={m.jump_bottom()} onclick={() => timeline?.jumpToBottom()}><ArrowDown /></Button>{/if}</div>
  <div class="input-seat">
    {#if pendingCount && (!pendingOpen || record)}<Button class="pending-entry" variant="ghost" size="sm" onclick={() => openPending()}><MessageCircle />{pendingCount} pending {pendingCount === 1 ? "question" : "questions"}</Button>{/if}
    {#if panelOpen}<section class="question-panel" class:question-hidden={!panelVisible} aria-label={record ? "Questions and answers" : "Pending questions"}>
      <header class="question-panel-heading"><h2>{record ? "Questions and answers · Read only" : "Pending questions"}</h2><div class="question-header-actions">{#if detail.role === "orc" && visibleState === "working" && detail.state === "working"}<Button variant="ghost" size="icon-sm" aria-label="Stop Orc" title="Stop Orc" disabled={!ready || !connected || !detail.turnId} onclick={onstop}><Square /></Button>{/if}<Button variant="ghost" size="icon-sm" aria-label={record ? "Close" : "Collapse questions"} onclick={toggleQuestions}><X /></Button></div></header>
      {#if record}{#if recordQuestions.length}<Questions agentId={detail.id} questions={recordQuestions} readonly />{:else if projection?.status==="loading"}<p role="status">{m.loading()}</p>{:else}<div class="question-load"><p role="status">Question record unavailable.</p><Button variant="secondary" size="sm" disabled={!connected} onclick={retryTimeline}>{m.retry()}</Button></div>{/if}{/if}
      <div class:question-hidden={!!record} class="pending-content">
        {#if questionError || batchError}<div class="question-load"><p class="inline-error" role="alert">{questionError || batchError}</p><Button variant="secondary" size="sm" disabled={!connected} onclick={() => questionRevision++}>Retry</Button></div>{/if}
        {#if questionLoading && !shownQuestions.length}<p class="question-load" role="status">Loading questions…</p>{:else if !shownQuestions.length && !questionError}<p class="question-load" role="status">{!connected ? "Reconnect to load questions." : "No pending questions."}</p>{/if}
        {#if detail.role === "orc"}<Questions agentId={detail.id} questions={shownQuestions} deliveries={shownBatches} selectedItem={pendingItem} recovering={batchLoading || !!batchError} connected={ready && connected && detail.state !== "stopping"} {onanswer} {onretry} onbeginSend={beginPosition} onpositionSent={positionAnswer} onsubmitted={answerSubmitted} />
        {:else}<div class="delegated-questions">{#each shownQuestions as q}<div><Markdown text={q.text} agentId={detail.id} /><span>{m.delegated()}</span></div>{/each}</div>{/if}
      </div>
    </section>{/if}
    <div class:question-hidden={panelVisible}>
    {#if detail.role === "orc"}<Composer suspended={panelVisible} {queueReady} {queueView} {queueUser} {onenqueue} {oncheckqueue} {onqueueaction} agentId={detail.id} project={detail.project.alias} centralSkills={!!detail.project.environment && detail.project.environment.id!=="local"} allowFiles={!detail.project.environment || detail.project.environment.id === "local"} {skills} connected={connected && ready} working={visibleState === "working" && detail.state === "working" && !!detail.turnId} stopping={detail.state === "stopping"} {onstop} {onsend} onbeginSend={beginPosition} onpositionSent={positionSent} />{:else}<footer class="read-only"><p>{m.read_only()}</p>{#if owner}<button onclick={() => onopen(owner.id)}>{m.through_orc()}</button>{/if}</footer>{/if}
    </div>
  </div></div>{#if detail.role==="orc"}<MessageOutline messages={timelineMessages} deliveries={recoveries} loading={projection?.status==="loading"} {connected} {showAuthors} {users} bind:open={outlineOpen} current={currentAnchor} onselect={async operation=>timeline?.locate(operation)} oncancel={()=>timeline?.cancelNavigation()} onclose={()=>outlineTrigger?.focus({preventScroll:true})} />{/if}</div>
  {#if navigation.preview && !navigation.surfaces.includes("history-preview")}<div class:preview-hidden={navigation.surfaces.at(-1) !== "file-preview"}><FilePreview {connected} agent={navigation.preview.agent} href={navigation.preview.href} onclose={() => void back()} /></div>{/if}
</aside>

<style>
  :global(.failed-user) { position: relative; }
  :global(.user-message .retry-user) { position: absolute; right: calc(100% + 2px); top: 8px; }
  :global(.user-message small.failed) { display: block; margin-top: 6px; overflow-wrap: anywhere; }
</style>
