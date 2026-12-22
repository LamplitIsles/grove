import { queueSyncHttp } from "../server/queue-sync-http";
import type { GroveAuth } from "../server/auth";
import type { HostService } from "../server/hosts";

// Opt-in synthetic session for browser fixtures that do not exercise auth.
export function fixtureAuth(request: Request, service: HostService) {
  if (!process.env.GROVE_TEST_AUTH_STUB) return;
  const url = new URL(request.url);
  const user = {
    id: request.headers.get("cookie")?.includes("fixture-alt=true")
      ? "fixture-alt"
      : "fixture-user",
    name: "Fixture",
    color: "#555555",
  };
  if (url.pathname === "/api/auth/status")
    return Response.json({ state: "signed_in", user, colors: [user.color] });
  if (url.pathname === "/api/queue-sync") {
    const session = {
      user,
      sessionId: "fixture-session",
      expiresAt: Date.now() + 30 * 86400000,
    };
    return queueSyncHttp(request, service, [url.origin], {
      session: async () => session,
      sessionActive: () => true,
      onRevoke: () => () => {},
    } as unknown as GroveAuth);
  }
}
