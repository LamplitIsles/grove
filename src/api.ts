import type { LocalConnection } from "./connection";
import { routeCall } from "./chord-contract";
let client: LocalConnection | undefined;
export function setClient(value: LocalConnection | undefined) {
  client = value;
}
export function connection() {
  if (!client) throw new Error("Connection offline");
  return client;
}
export async function reserveSubmission(id: string): Promise<string> {
  const value = await connection().call<{ operationId: string }>(
    "reserveSubmission",
    { id },
  );
  if (
    typeof value?.operationId !== "string" ||
    !value.operationId.startsWith("grove-v1-") ||
    value.operationId.length > 120
  )
    throw new Error("Could not prepare the message. Try again.");
  return value.operationId;
}
export const storagePrefix = `flickgrove/${location.origin}`;
// Retired shared copies must not retain session data across accounts.
try {
  for (const key of Object.keys(localStorage)) {
    if (
      key === storagePrefix + "/snapshot" ||
      key.startsWith(storagePrefix + "/peer-cache/") ||
      key.startsWith(storagePrefix + "/detail/")
    )
      localStorage.removeItem(key);
  }
} catch {
  // Required writes still surface storage failures to their callers.
}
export async function api<T>(path: string, body?: unknown): Promise<T> {
  if (!client) throw new Error("Connection offline. Outcome unknown.");
  const call = routeCall(path, body);
  return client.call<T>(call.member, call.input);
}
export async function reading<T>(
  path: string,
  peerOrAgent: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await connection().media(peerOrAgent, `/api/read${path}`, {
    signal: AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(15_000),
    ]),
  });
  return response.json();
}
export function editable(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    !!target.closest(
      "input, textarea, select, [contenteditable=true], [role=radio], [role=listbox]",
    )
  );
}
export function elapsed(since: number | undefined, now: number) {
  const seconds = Math.max(0, Math.floor((now - (since ?? now)) / 1000));
  if (seconds >= 3600)
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
