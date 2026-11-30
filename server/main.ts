import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  initializeReviewerConfig,
  reviewerSnapshot,
  researcherSnapshot,
  orcPrompt,
  roleDivision,
} from "./reviewer-config";
import { MixedRuntime } from "./mixed-runtime";
import { PiRuntime } from "./pi";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { CodexRuntime } from "./codex";
import { Workspace } from "./workspace";
import {
  initializeMemberPresets,
  memberPresetsDirectory,
} from "./member-presets";
import { ProjectEnvironments } from "./project-environments";
import { HostService } from "./hosts";
import { servePeer } from "./http";
import { WorkspaceStore } from "./workspace-store";
import { GroveAuth } from "./auth";
import { chmodSync, mkdirSync } from "node:fs";
import { instanceVersion } from "./instance-version";
import { instanceManager } from "./instance-manager";
import { InstanceControls } from "./instance-controls";
import { OrganizationReviewStore } from "./organization-review";
import { log, shutdownPhase } from "./log";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    listen: { type: "string", default: "127.0.0.1" },
    origin: { type: "string" },
    name: { type: "string" },
    port: { type: "string", default: "4318" },
    config: { type: "string" },
    state: { type: "string" },
    codex: { type: "string", default: "codex" },
    "pi-agent-dir": { type: "string" },
    auth: { type: "string" },
    user: { type: "string" },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Use a port between 1 and 65535");
const localOrigin = `http://127.0.0.1:${port}`;
const configuredOrigin = values.origin ?? `http://localhost:${port}`;
let parsedOrigin: URL;
try {
  parsedOrigin = new URL(configuredOrigin);
} catch {
  throw new Error(
    "Use an HTTP(S) origin without credentials, path, query, or fragment",
  );
}
if (
  !["http:", "https:"].includes(parsedOrigin.protocol) ||
  parsedOrigin.username ||
  parsedOrigin.password ||
  parsedOrigin.pathname !== "/" ||
  parsedOrigin.search ||
  parsedOrigin.hash ||
  parsedOrigin.origin !== configuredOrigin
)
  throw new Error(
    "Use an HTTP(S) origin without credentials, path, query, or fragment",
  );
const origin = parsedOrigin.origin;
const directory =
  values.state ?? join(homedir(), ".local", "share", "flickgrove");
const configPath =
  values.config ?? join(homedir(), ".config", "flickgrove", "config.toml");
if (values.auth) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const store = new WorkspaceStore(join(directory, "workspace.sqlite"));
  const auth = new GroveAuth(store, directory, origin);
  try {
    if (values.auth === "users") console.log(JSON.stringify(auth.users()));
    else if (values.auth === "bootstrap" || values.auth === "recovery")
      console.log(JSON.stringify(auth.issue(values.auth, values.user)));
    else
      throw new Error("Use --auth bootstrap, users, or recovery --user <id>");
  } finally {
    auth.close();
    store.close();
  }
  process.exit(0);
}
await initializeReviewerConfig(configPath);
const presetsDirectory = memberPresetsDirectory(configPath);
await initializeMemberPresets(presetsDirectory);
const environments = new ProjectEnvironments(configPath);
const organizationReviewStore = new OrganizationReviewStore(directory);
const codexRuntime = new CodexRuntime({
  environments,
  projectForThread: (id) => app.projectForThread(id),
  cwd: process.cwd(),
  origin: () => localOrigin,
  codexPath: values.codex,
});
if (values["pi-agent-dir"])
  process.env.PI_CODING_AGENT_DIR = values["pi-agent-dir"];
// The same resolved locations drive Pi sessions and the configuration catalog.
const piAgentDir = getAgentDir();
const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
const piRuntime = new PiRuntime({
  agentDir: piAgentDir,
  tool: (token, name, args) => app.tool(token, name, args),
});
const runtime: MixedRuntime = new MixedRuntime(codexRuntime, piRuntime);
const app: Workspace = new Workspace({
  directory,
  runtime,
  projects: (id) => environments.projects(id),
  environments,
  orcPrompt: () => orcPrompt(configPath),
  roleDivision: () => roleDivision(configPath),
  readOrganizationReviewEnabled: (owner) =>
    organizationReviewStore.readEnabled(owner),
  researcherSnapshot: () => researcherSnapshot(configPath),
  reviewerSnapshot: (profile) => reviewerSnapshot(configPath, profile),
  memberPresets: { directory: presetsDirectory },
  configFiles: {
    configPath,
    memberPresetsDirectory: presetsDirectory,
    piAgentDir,
    codexHome,
  },
});
const auth = new GroveAuth(app.store, directory, origin);
const service = new HostService(app, {
  directory,
  name: values.name,
  origin: () => origin,
});
const httpOptions = {
  auth,
  organizationReview: {
    store: organizationReviewStore,
    environments: () => environments.list(),
    projects: (id: string) => environments.projects(id),
  },
  instance: new InstanceControls(
    app,
    instanceVersion(
      fileURLToPath(new URL("..", import.meta.url)),
      fileURLToPath(new URL("../dist", import.meta.url)),
    ),
    instanceManager(),
  ),
  voice: { configPath },
  origin: () => origin,
  localOrigin: () => localOrigin,
  service,
  assets: fileURLToPath(new URL("../dist", import.meta.url)),
};
const server = servePeer(app, {
  ...httpOptions,
  hostname: values.listen!,
  port,
});
log.info({ event: "server.started", origin });
let stopping = false;
const stop = async (signal: "SIGINT" | "SIGTERM") => {
  if (stopping) return;
  stopping = true;
  log.info({
    event: "shutdown.started",
    signal,
    uptimeMs: Math.round(process.uptime() * 1000),
    ...codexRuntime.shutdownSnapshot(),
    ...piRuntime.shutdownSnapshot(),
  });
  await shutdownPhase("http.stop", () => server.stop(true));
  await shutdownPhase("workspace.prepare", () => app.prepareShutdown());
  await runtime.closeForShutdown();
  await shutdownPhase("auth.close", () => auth.close());
  await shutdownPhase("workspace.dispose", () => app.dispose());
  log.info({ event: "shutdown.complete" });
  process.exit(0);
};
const onSignal = (signal: "SIGINT" | "SIGTERM") => {
  void stop(signal).catch(() => {
    log.error({ event: "shutdown.failed" });
    process.exit(1);
  });
};
process.on("SIGINT", () => onSignal("SIGINT"));
process.on("SIGTERM", () => onSignal("SIGTERM"));
