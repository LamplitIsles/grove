import type { Agent } from "./contracts";
import { composerKey } from "./queue-journal";
import { dismissedAnswerOperations, outgoing } from "./outgoing.svelte";

// Disclosure belongs to this visit. Answer drafts remain in the existing
// Peer-qualified question store. Text drafts take precedence over auto-opening.
export const questionPanels = $state<Record<string, boolean>>({});
const composerDrafts = new Map<string, { text: string }>();
export function registerComposerDraft(id: string, text: string) {
  const draft = { text };
  composerDrafts.set(id, draft);
  return {
    update(value: string) {
      draft.text = value;
    },
    dispose() {
      if (composerDrafts.get(id) === draft) composerDrafts.delete(id);
    },
  };
}
function hasComposerText(id: string, userId: string): boolean {
  const live = composerDrafts.get(id);
  if (live) return live.text.length > 0;
  try {
    return (localStorage.getItem(composerKey(userId, id)) ?? "").length > 0;
  } catch {
    return false;
  }
}
export function setQuestionPanel(id: string, open: boolean) {
  questionPanels[id] = open;
}
let selected: string | null = null;
let items = new Set<string>();
export function observeQuestions(
  agents: Agent[],
  selectedId: string | null,
  userId: string,
  entering = false,
) {
  for (const id of Object.keys(questionPanels))
    if (!agents.some((a) => a.id === id)) delete questionPanels[id];
  const agent = agents.find((a) => a.id === selectedId);
  const enteringVisit = entering || selected !== selectedId;
  if (enteringVisit) {
    selected = selectedId;
    items = new Set();
  }
  if (!agent) return;
  const blocked = new Set([
    ...dismissedAnswerOperations(agent.id).flatMap((o) => o.questionIds),
    ...outgoing.entries
      .filter((o) => o.agentId === agent.id && o.answers)
      .flatMap((o) => o.answers!.map((a) => a.questionId)),
  ]);
  const pending = agent.questions.filter(
    (q) => q.state === "unanswered" && !blocked.has(q.id),
  );
  const next = new Set(pending.map((q) => q.itemId));
  const hasText = hasComposerText(agent.id, userId);
  if (enteringVisit && hasText) setQuestionPanel(agent.id, false);
  else if (
    !hasText &&
    ((enteringVisit &&
      Math.max(
        0,
        (agent.unansweredCount ??
          agent.questions.filter((q) => q.state === "unanswered").length) -
          agent.questions.filter(
            (q) => q.state === "unanswered" && blocked.has(q.id),
          ).length,
      ) > 0) ||
      [...next].some((id) => !items.has(id)))
  )
    setQuestionPanel(agent.id, true);
  items = next;
}
