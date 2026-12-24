<script lang="ts">
  import { createVirtualizer, defaultRangeExtractor, observeElementRect, measureElement as measureSize, type Virtualizer } from "@tanstack/svelte-virtual";
  import { onMount, tick, untrack, type Snippet } from "svelte";
  import { LoaderCircle } from "@lucide/svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import MessageGroup from "./MessageGroup.svelte";
  import { projectConversation } from "./conversation-projection";
  import type { Delivery, Message } from "./contracts";
  import { observeNativeMessages } from "./outgoing.svelte";
  import { transcriptPositions, saveTranscriptPosition } from "./transcript-state";
  import * as m from "./paraglide/messages";
  let { status, caughtUp, retry, agentId, boundary, live, deliveries, ready, connected, detailError = "", renderMessage, header, footer, onfollow, onanchor = () => {}, reports, closedReports, pinned }: {
    agentId: string; boundary?: string; status?: string; caughtUp:boolean; retry:()=>void; live: Message[]; deliveries: Delivery[]; ready: boolean; connected: boolean; detailError?: string;
    renderMessage: Snippet<[Message, boolean?]>; header: Snippet; footer: Snippet<[boolean]>; onfollow: (follow: boolean) => void; onanchor?: (operation:string) => void; reports: Set<string>; closedReports: Set<string>; pinned?: string;
  } = $props();
  const id = untrack(() => agentId);
  const saved = untrack(() => transcriptPositions.get(id));
  let sendSpace = $state(untrack(() => saved?.sendSpace?.size ?? 0));
  let spaceOperation = $state<string | undefined>(untrack(() => saved?.sendSpace?.operation));
  let positioningGeneration: number | undefined;
  let answerHolding = $state(false);
  let active = true;
  const readingSettled = $derived(!boundary || status==="ready" || status==="error" || !connected);
  let locationGeneration = 0;
  function cancelLocation() { locationGeneration++; positioningGeneration=undefined; }
  function userReading() { answerHolding = false; cancelLocation(); }
  export function cancelNavigation() { cancelLocation(); }
  $effect(()=>{if(!connected) untrack(cancelLocation);});
  export async function locate(operation:string) {
    cancelLocation();
    const generation = locationGeneration;
    const target = messages.find(m=>m.clientId===operation || (m.provisional && m.id===operation))?.id;
    if (!target) throw new Error(m.outline_unavailable());
    lastFollow=false; onfollow(false);
    await tick();
    // The virtualizer mounts by index, then measurements refine the coordinates.
    // Limit correction to a few frames; any deliberate reading cancels it.
    for(let attempt=0;attempt<6;attempt++) {
      if(!active || generation!==locationGeneration || !transcript?.isConnected) return false;
      const index=rows.findIndex(row=>row.type === "message" && row.message.id===target)+1;
      if(index<1) return false;
      const item=$virtualizer.getVirtualItems().find(item=>item.index===index);
      const tall=!!item && item.size>transcript.clientHeight;
      $virtualizer.scrollToIndex(index,{align:tall?"start":"center"});
      if(tall && item) $virtualizer.scrollToOffset(Math.max(0,item.start-transcript.clientHeight*0.35));
      await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
      await tick();
    }
    if(generation!==locationGeneration) return false;
    onanchor(operation); return true;
  }
  $effect(() => {
    const page = live;
    if (page.length) untrack(() => observeNativeMessages(id, page));
  });
  const messages = $derived.by(() => {
    const visible = live.filter(m => readingSettled || !m.provisional || !m.delivery?.recoveryRef || m.delivery.status === "sent");
    const byId = new Map(deliveries.map(d => [d.id, d]));
    const visibleIds = new Set(visible.map(m => m.clientId ?? m.id));
    function hasVisibleSuccessor(delivery: Delivery) {
      return !!delivery.supersededBy && delivery.supersededBy !== delivery.id && visibleIds.has(delivery.supersededBy);
    }
    return visible.filter(m => {
      const delivery = byId.get(m.clientId ?? m.id) ?? m.delivery;
      return !(m.provisional && (delivery?.source === "user" || delivery?.source === "question") && hasVisibleSuccessor(delivery));
    });
  });
  const initialLoading = $derived(connected && !detailError && !messages.length && (!ready || !readingSettled));
  const rows = $derived(projectConversation(messages, deliveries));
  const expandedGroups = untrack(() => saved?.groups ?? new Set<string>());
  let transcript = $state<HTMLDivElement>();
  let tail: HTMLDivElement;
  const headerKey = "timeline-header";
  let footerHeight = $state(0);
  let lastWidth = saved?.width ?? 800, lastHeight = saved?.height ?? 600;
  const estimate = 320;
  const initialMessages = untrack(() => rows);
  // Map a retained message anchor into newly prepended data while away. The
  // virtualizer's measured sizes seed the coordinates; ongoing compensation is
  // handled by dynamic measurement and explicit prepend anchoring.
  function initialOffset() {
    if (!saved) return initialMessages.length * estimate;
    const index = initialMessages.findIndex(row => row.id === saved.anchor?.id || (row.type === "message" && row.message.id === saved.anchor?.id) || (row.type === "group" && row.messages.some(message => message.id === saved.anchor?.id)));
    if (index < 0) return saved.scroll;
    const sizes = new Map(saved.measurements.map(item => [item.key, item.size]));
    const anchorRow = initialMessages[index];
    const offset = anchorRow.id === saved.anchor?.id || (anchorRow.type === "message" && anchorRow.message.id === saved.anchor?.id) ? saved.anchor.offset : 0;
    return (sizes.get(headerKey) ?? saved.headerHeight) + 24 + initialMessages.slice(0, index).reduce((sum, message) => sum + (sizes.get(message.id) ?? estimate), 0) + offset;
  }
  // Published core 3.17.11 takeSnapshot contains only actually measured items.
  const measuredKeys = new Set(saved?.measurements.map(item => item.key));
  let firstMeasurement: string | number | bigint | undefined;
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: initialMessages.length + 1, getScrollElement: () => transcript ?? null,
    getItemKey: index => index === 0 ? headerKey : initialMessages[index - 1].id,
    estimateSize: index => index === 0 ? (saved?.headerHeight ?? 0) : estimate,
    measureElement: (node, entry, instance) => {
      const key = instance.options.getItemKey(Number(node.dataset.index));
      firstMeasurement = measuredKeys.has(key) ? undefined : key;
      measuredKeys.add(key); // The independent flag is consumed by resizeItem's predicate.
      return measureSize(node, entry, instance);
    },
    overscan: 4, anchorTo: "start", followOnAppend: false, scrollEndThreshold: 80,
    initialOffset, initialRect: { width: saved?.width ?? 800, height: saved?.height ?? 600 },
    initialMeasurementsCache: saved?.measurements ?? [],
    // Rect callbacks may not publish when the virtual range is unchanged.
    // Wrap the documented observer, retaining its one subscription/cleanup.
    observeElementRect: (instance, changed) => observeElementRect(instance, rect => {
      if (rect.width && rect.height) { lastWidth = rect.width; lastHeight = rect.height; }
      changed(rect);
    }),
    paddingStart: 24, paddingEnd: 24 + untrack(() => sendSpace),
  });
  // Preserve the reading point when an item entirely above it changes size,
  // including while scrolling backward. Growth spanning the fold stays below
  // the reading point; measurements never pin the viewport to the end.
  const instance = $virtualizer;
  instance.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const first = firstMeasurement === item.key;
    firstMeasurement = undefined;
    return active && (first ? item.start < (instance.scrollOffset ?? 0) : item.end <= (instance.scrollOffset ?? 0));
  };
  let prependCommit = false;
  let leadingMessageAnchor: { key: string | number | bigint; offset: number } | undefined;
  let previousRows = untrack(() => rows);
  let foldingGroups = $state.raw(new Map<string, Message[]>());
  let foldingHold = $state(false);
  let foldingGeneration = 0;
  $effect.pre(() => {
    const current = rows, element = transcript, pin = pinned, end = footerHeight + 24 + sendSpace;
    untrack(() => {
      const previous = $virtualizer.options;
      const scroll = $virtualizer.scrollOffset ?? 0;
      // A result may replace a large measured progress row with a short group.
      // Reserve its current height before that removal can clamp scrollTop.
      if (element && spaceOperation) {
        const sentIndex = previousRows.findIndex(row => row.type === "message" && (row.message.clientId === spaceOperation || row.message.id === spaceOperation));
        const oldIds = new Set(previousRows.map(row => row.id));
        const folded = new Set(current.filter(row => row.type === "group" && !oldIds.has(row.id)).flatMap(row => row.type === "group" ? row.messages.map(message => message.id) : []));
        const sizes = new Map($virtualizer.takeSnapshot().map(item => [item.key, item.size]));
        const reserve = sentIndex < 0 ? 0 : previousRows.slice(sentIndex + 1).reduce((sum, row) => sum + (folded.has(row.id) ? sizes.get(row.id) ?? 0 : 0), 0);
        if (reserve) {
          sendSpace += reserve;
          foldingHold = true;
          const generation = ++foldingGeneration;
          setTimeout(() => { if (active && generation === foldingGeneration) foldingHold = false; }, 350);
        }
      }
      // Only animate live work that was actually in view before a new result.
      // History loading and virtual row remounts must not replay the transition.
      if (element && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const oldIds = new Set(previousRows.map(row => row.id));
        const virtualItems = $virtualizer.getVirtualItems();
        const reading = virtualItems.find(item => item.index > 0 && item.end > scroll);
        const visible = new Set(virtualItems.filter(item => item.index > 0 && item.start >= scroll && item.start < scroll + element.clientHeight).map(item => item.key));
        const next = new Map(foldingGroups);
        for (const row of current) {
          if (row.type !== "group" || oldIds.has(row.id) || expandedGroups.has(row.id)) continue;
          // A partially read message needs immediate anchoring, not a shrinking row.
          if (reading && reading.start < scroll && row.messages.some(message => message.id === reading.key)) continue;
          const resultId = row.id.slice("group:".length);
          if (oldIds.has(resultId) || !live.some(message => message.id === resultId && message.kind === "result")) continue;
          const shown = row.messages.filter(message => oldIds.has(message.id) && visible.has(message.id));
          if (shown.length) {
            next.set(row.id, shown);
            // A group outside the new virtual range must not animate later on scroll.
            setTimeout(() => {
              if (!active || foldingGroups.get(row.id) !== shown) return;
              const pending = new Map(foldingGroups); pending.delete(row.id); foldingGroups = pending;
            }, 500);
          }
        }
        if (next.size !== foldingGroups.size) foldingGroups = next;
      }
      const visible = $virtualizer.getVirtualItems().find(item => item.index > 0 && item.end > scroll);
      const replacement = visible && !current.some(row => row.id === visible.key)
        ? current.find(row => row.type === "group" && row.messages.some(message => message.id === visible.key))
        : undefined;
      // A result may replace the message currently being read with its group.
      // Keep the disclosure at the reading point, unless the user navigates.
      if (replacement) {
        const generation = locationGeneration, key = replacement.id;
        void tick().then(() => {
          if (!active || generation !== locationGeneration) return;
          const index = rows.findIndex(row => row.id === key);
          if (index >= 0) $virtualizer.scrollToIndex(index + 1, { align: "start" });
        });
      }
      const prepending = previous.count > 1 && current.length + 1 > previous.count && current[0]?.id !== previous.getItemKey(1);
      const currentIds = new Set(current.map(row => row.id));
      const groupedIds = new Set(current.flatMap(row => row.type === "group" ? row.messages.map(message => message.id) : []));
      const anchor = $virtualizer.getVirtualItems().find(item => item.index > 0 && item.end > scroll && currentIds.has(String(item.key)));
      const oldIndex = anchor ? previousRows.findIndex(row => row.id === anchor.key) : -1;
      const removedAbove = oldIndex > 0 && previousRows.slice(0, oldIndex).some(row => row.type === "message" && !currentIds.has(row.id) && !groupedIds.has(row.id));
      // The message being folded takes precedence over another surviving row.
      if (element && anchor && removedAbove && !prepending && !replacement) {
        const generation = locationGeneration, key = String(anchor.key), offset = anchor.start - scroll;
        // A previously visible delivery can disappear after native confirmation.
        // Keep a different message below it at the reader's current position.
        void tick().then(async () => {
          for (let attempt = 0; attempt < 3; attempt++) {
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            if (!active || generation !== locationGeneration || !transcript?.isConnected) return;
            const index = rows.findIndex(row => row.id === key);
            if (index < 0) return;
            const node = [...transcript.querySelectorAll<HTMLElement>("[data-row-key]")].find(item => item.dataset.rowKey === key);
            if (!node) { $virtualizer.scrollToIndex(index + 1, { align: "start" }); continue; }
            const delta = node.getBoundingClientRect().top - transcript.getBoundingClientRect().top - offset;
            if (Math.abs(delta) > 0.5) transcript.scrollTop += delta;
          }
        });
      }
      previousRows = current;
      if (prepending) {
        // At the top the library would retain the persistent header. Retain
        // the first message identity/relative offset, as on route restoration.
        // Capture at data commit, after any reading during the fetch.
        const snapshot = $virtualizer.takeSnapshot();
        const scroll = $virtualizer.scrollOffset ?? 0;
        const first = snapshot.find(item => item.key !== headerKey && item.end > scroll);
        if (first) leadingMessageAnchor = { key: first.key, offset: scroll - first.start };
      }
      prependCommit ||= prepending;
      $virtualizer.setOptions({
        count: current.length + 1, getItemKey: index => index === 0 ? headerKey : current[index - 1].id,
        getScrollElement: () => element ?? null, paddingEnd: Math.max(end, footerHeight + 24 + sendSpace),
        rangeExtractor: range => {
          const indexes = defaultRangeExtractor(range), messageIndex = current.findIndex(row => row.id === pin || (row.type === "message" && row.message.id === pin) || (row.type === "group" && row.messages.some(message => message.id === pin)));
          const index = messageIndex < 0 ? -1 : messageIndex + 1;
          return index < 0 || indexes.includes(index) ? indexes : [...indexes, index].sort((a, b) => a - b);
        },
        onChange: virtualChanged,
      });
    });
  });
  function virtualChanged(instance: Virtualizer<HTMLDivElement, HTMLDivElement>) {
    if (active && transcript?.isConnected && transcript.clientHeight) onfollow(instance.isAtEnd());
  }
  // Reserve only the unfilled part of the viewport beneath the sent input.
  // Ignore estimated rows: their eventual measurement may be much smaller.
  $effect(() => {
    const operation = spaceOperation, current = rows, total = $virtualizer.getTotalSize(), element = transcript, space = sendSpace, end = footerHeight, holding = foldingHold || answerHolding;
    if (!operation || !element || !space || !total || holding) return;
    untrack(() => {
      const index = current.findIndex(row => row.type === "message" && (row.message.clientId === operation || row.message.id === operation));
      if (index < 0) return;
      const measured = new Map($virtualizer.takeSnapshot().map(item => [item.key, item.size]));
      if (!measured.has(current[index].id)) return;
      const occupied = current.slice(index).reduce((height, row) => height + (measured.get(row.id) ?? 0), 0);
      const slack = Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop);
      const needed = Math.max(0, space - slack, element.clientHeight - 24 - end - 24 - occupied);
      if (needed < space - 0.5) sendSpace = needed;
    });
  });
  // The published Svelte adapter applies options before Svelte commits the
  // sizer. A public options refresh after a size commit lets the adapter retry
  // a scroll clamped against the previous DOM height. Guard the store update
  // and retain the same user callback (not its adapter wrapper). See published
  // @tanstack/svelte-virtual 3.13.39 src/index.ts; no lifecycle hook/subscription.
  let committedSize = -1;
  $effect(() => {
    const size = $virtualizer.getTotalSize();
    if (size === committedSize) return;
    committedSize = size;
    untrack(() => {
      $virtualizer.setOptions({ onChange: virtualChanged });
      // Prepend anchoring can write against the old sizer. After commit,
      // retain a leading message by index: an absolute estimated offset would
      // be retried after short preceding rows are measured, losing the anchor.
      if (prependCommit && active && transcript?.isConnected) {
        prependCommit = false;
        const item = leadingMessageAnchor && $virtualizer.takeSnapshot().find(item => item.key === leadingMessageAnchor!.key);
        if (item) {
          $virtualizer.setOptions({ onChange: virtualChanged, scrollPaddingStart: -leadingMessageAnchor!.offset });
          $virtualizer.scrollToIndex(item.index, { align: "start" });
        } else $virtualizer.scrollToOffset($virtualizer.scrollOffset ?? 0);
        leadingMessageAnchor = undefined;
      }
    });
  });
  let firstSync = true;
  $effect(() => {
    if (!firstSync || !rows.length) return;
    // The first pull may deliver several batches. Stop following as soon as
    // the initial log head is applied or the reader takes control.
    if (caughtUp || !connected || locationGeneration) firstSync = false;
    if (!saved && !locationGeneration) void tick().then(() => {
      if (active && !locationGeneration) $virtualizer.scrollToEnd();
    });
  });
  let lastScroll = initialOffset(), lastFollow = false;
  function saveReading() {
    if (!transcript?.isConnected || !transcript.clientHeight || !rows.length) return;
    lastScroll = transcript.scrollTop;
    // Remove only space that is already above the physical scroll limit, so
    // a reader moving upward never sees the browser clamp the viewport back.
    if (positioningGeneration === undefined && !foldingHold && !answerHolding && sendSpace > 0) {
      const slack = Math.max(0, transcript.scrollHeight - transcript.clientHeight - lastScroll);
      if (slack > 0.5) {
        sendSpace = Math.max(0, sendSpace - slack);
        if (!sendSpace) spaceOperation = undefined;
      }
    }
    lastFollow = transcript.scrollHeight - lastScroll - transcript.clientHeight < 80;
    onfollow(lastFollow);
    const measurements=$virtualizer.getVirtualItems();
    const midpoint=lastScroll+transcript.clientHeight/2;
    const current=measurements.find(item=>item.index>0 && item.end>=midpoint);
    const index=current ? current.index-1 : rows.length-1;
    const visibleRows=rows.slice(0,index+1).flatMap(row=>row.type === "message" ? [row.message] : row.messages);
    const user=visibleRows.reverse().find(m=>m.role==="user" && m.delivery?.source==="user");
    if(user?.clientId) onanchor(user.clientId);
  }
  function measure(node: HTMLDivElement) {
    $virtualizer.measureElement(node);
    return { destroy: () => $virtualizer.measureElement(null) };
  }
  export function beginSend() {
    cancelLocation();
    return locationGeneration;
  }
  export async function positionSent(operation: string, generation: number, answer = false) {
    if (!active || generation !== locationGeneration || !transcript?.isConnected) return;
    // The caller has journalled the provisional row. Wait for it to enter the
    // projection without letting an intervening reading action steal focus.
    for (let attempt = 0; attempt < 6; attempt++) {
      await tick();
      if (!active || generation !== locationGeneration || !transcript?.isConnected) return;
      if (rows.some(row => row.type === "message" && (row.message.clientId === operation || row.message.id === operation))) break;
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }
    if (!rows.some(row => row.type === "message" && (row.message.clientId === operation || row.message.id === operation))) return;
    positioningGeneration = generation;
    answerHolding = answer;
    spaceOperation = operation;
    sendSpace = Math.max(0, (answer ? Math.max(transcript.clientHeight, window.innerHeight) : transcript.clientHeight) - 24);
    try {
      await tick();
      let requestedRow = false;
      for (let attempt = 0; attempt < 6; attempt++) {
        if (!active || generation !== locationGeneration || !transcript?.isConnected) return;
        const index = rows.findIndex(row => row.type === "message" && (row.message.clientId === operation || row.message.id === operation));
        if (index < 0) return;
        const row = transcript.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(rows[index].id)}"]`);
        if (row) {
          const delta = row.getBoundingClientRect().top - transcript.getBoundingClientRect().top - 24;
          if (Math.abs(delta) > 0.5) transcript.scrollTop += delta;
        } else if (!requestedRow) {
          requestedRow = true;
          $virtualizer.scrollToIndex(index + 1, { align: "start" });
        }
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        await tick();
      }
    } finally { if (positioningGeneration === generation) positioningGeneration = undefined; }
  }
  export function releaseAnswerSpace() { answerHolding = false; }
  export function jumpToTop() {
    userReading();
    $virtualizer.scrollToOffset(0);
  }
  export async function jumpToBottom() {
    cancelLocation();
    answerHolding = false; sendSpace = 0; spaceOperation = undefined;
    await tick(); $virtualizer.scrollToEnd();
  }
  onMount(() => {
    footerHeight = tail.getBoundingClientRect().height;
    const readingKey=(event:KeyboardEvent)=>{
      if(!["PageUp","PageDown","Home","End","ArrowUp","ArrowDown"," "].includes(event.key) || event.isComposing) return;
      if(event.target===document.body || (event.target instanceof Node && transcript?.contains(event.target))) userReading();
    };
    window.addEventListener("keydown",readingKey,true);
    const observer = new ResizeObserver(() => {
      if (!active) return;
      footerHeight = tail.getBoundingClientRect().height;
    });
    observer.observe(tail);
    if (!saved) void tick().then(() => { if (active) $virtualizer.scrollToEnd(); });
    return () => {
      active = false; cancelLocation(); observer.disconnect(); window.removeEventListener("keydown",readingKey,true);
      if (!transcript) return;
      const scroll = lastScroll;
      const measurements = $virtualizer.takeSnapshot();
      if (!measurements.some(item => item.key !== headerKey)) return;
      const item = measurements.find(item => item.key !== headerKey && item.end > scroll);
      saveTranscriptPosition(id, {
        scroll, follow: lastFollow,
        anchor: item ? { id: String(item.key), offset: scroll - item.start } : undefined,
        measurements, headerHeight: measurements.find(item => item.key === headerKey)?.size ?? 0,
        width: lastWidth, height: lastHeight,
        ...(spaceOperation ? { sendSpace: { operation: spaceOperation, size: sendSpace } } : {}),
        reports, closedReports, groups: expandedGroups,
      });
    };
  });
</script>
<div class="conversation-region" aria-busy={initialLoading}>
<div class="conversation" role="region" aria-label={m.conversation_region()} bind:this={transcript} onscroll={saveReading} onwheel={userReading} ontouchstart={userReading} onpointerdown={userReading}>
  <div class="message-timeline" class:historical-messages={!!boundary} style:height={`${$virtualizer.getTotalSize()}px`}>
    <!-- Always mounted, but measured as the leading item so header changes
         use the same library anchoring as messages, rather than padding. -->
    <div class="timeline-header" data-index="0" use:measure>
      {@render header()}
      {#if status==="error"}<div class="history-controls">
        <span class="inline-error" role="alert">Could not load conversation history.</span>
        <Button variant="ghost" size="sm" disabled={!connected} onclick={retry}>{m.retry()}</Button>
      </div>{/if}
    </div>
    {#each $virtualizer.getVirtualItems() as row (row.key)}
      {#if row.index > 0}{@const entry = rows[row.index - 1]}<div class="timeline-message" data-index={row.index} data-message-id={entry.type === "message" ? entry.message.id : row.key} data-row-key={row.key} style:transform={`translateY(${row.start}px)`} use:measure>
        {#if entry.type === "message"}{@render renderMessage(entry.message)}
        {:else}<MessageGroup messages={entry.messages} {renderMessage} initiallyExpanded={expandedGroups.has(entry.id)} folding={foldingGroups.get(entry.id)} onfolding={() => { const next = new Map(foldingGroups); next.delete(entry.id); foldingGroups = next; }} onexpanded={value => { if (value) expandedGroups.add(entry.id); else expandedGroups.delete(entry.id); }} />{/if}
      </div>{/if}
    {/each}
    <div class="timeline-footer" bind:this={tail} style:top={`${$virtualizer.getTotalSize() - footerHeight - 24 - sendSpace}px`}>{@render footer(readingSettled)}</div>
  </div>
</div>
{#if initialLoading}<div class="conversation-loading" role="status" aria-label={m.loading_conversation()}><LoaderCircle size={28} aria-hidden="true" class="conversation-spinner" /></div>{/if}
</div>
<style>
  .conversation-region { position: relative; display: flex; flex: 1; min-width: 0; min-height: 0; }
  .conversation-loading { position: absolute; inset: 0; z-index: 2; display: grid; place-items: center; background: color-mix(in srgb, var(--background) 65%, transparent); color: var(--muted-foreground); }
  .conversation-loading :global(.conversation-spinner) { animation: conversation-spin 1s linear infinite; }
  @keyframes conversation-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .conversation-loading :global(.conversation-spinner) { animation: none; } }
  .conversation { padding: 0; overflow-anchor: none; }
  .message-timeline { position: relative; width: 100%; }
  .timeline-message, .timeline-header, .timeline-footer { position: absolute; left: 24px; right: 24px; display: flow-root; }
  .timeline-message { top: 0; }
  .timeline-header { top: 24px; }
  .history-controls { min-height: 32px; display: flex; align-items: center; gap: 8px; }
  @media (max-width: 700px) { .timeline-message, .timeline-header, .timeline-footer { left: 16px; right: 16px; } }
</style>
