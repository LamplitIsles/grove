import type { AttachmentRefs } from "./attachments";
import { storagePrefix } from "./api";
import { queueProgressSchema, type QueueProgress } from "./queue-contract";

export type PendingQueue = AttachmentRefs & {
  userId: string;
  id: string;
  text: string;
  attachmentIds: string[];
  error?: string;
  progress?: QueueProgress;
};

export function composerKey(userId: string, agent: string) {
  return `${storagePrefix}/user/${encodeURIComponent(userId)}/composer/${agent}`;
}

export function pendingKey(agent: string, id: string) {
  return `${storagePrefix}/follow-up/${encodeURIComponent(agent)}/${encodeURIComponent(id)}`;
}

export function pendingEntries(userId: string, agent: string): PendingQueue[] {
  if (!userId) return [];
  const prefix = pendingKey(agent, "");
  try {
    return Object.keys(localStorage)
      .filter((key) => key.startsWith(prefix))
      .flatMap((key) => {
        try {
          const value = JSON.parse(localStorage.getItem(key) ?? "null");
          if (
            value?.userId !== userId ||
            typeof value.id !== "string" ||
            key !== pendingKey(agent, value.id) ||
            typeof value.text !== "string" ||
            !Array.isArray(value.attachmentIds) ||
            value.attachmentIds.some((id: unknown) => typeof id !== "string") ||
            (value.progress !== undefined &&
              !queueProgressSchema.safeParse(value.progress).success)
          )
            return [];
          return [value];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
