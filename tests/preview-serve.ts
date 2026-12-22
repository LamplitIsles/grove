// Isolated full Peer/Chord browser fixture: only temporary files and FakeRuntime.
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { Workspace } from "../server/workspace";
import { DeliveryRejected } from "../server/runtime";
import { HostService } from "../server/hosts";
import { createHandler, createUpgrade } from "../server/http";
import type { ServerWebSocket } from "bun";
import { groveWebsocket, type SocketData } from "../server/chord-socket";
import {
  FakeRuntime,
  memberPresetsFixtureSync,
  writeMemberPreset,
} from "../server/testing";
import { GroveAuth } from "../server/auth";
import { InstanceControls } from "../server/instance-controls";
import { OrganizationReviewStore } from "../server/organization-review";
import { fixtureAuth } from "./fixture-auth";
const directory = await mkdtemp(join(tmpdir(), "grove-file-browser-"));
const assets = resolve(
  process.env.PREVIEW_ASSETS ?? ".scratch/flickgrove-browser/assets",
);
const filename =
  "Hourly profiles 图表 with a very long descriptive filename and spaces (final report).png";
const cdn = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () =>
    new Response("window.cdnLoaded=true", {
      headers: {
        "Content-Type": "text/javascript",
        "Access-Control-Allow-Origin": "*",
      },
    }),
});
const defaults = {
  fast: false,
  orc: { model: "sol", effort: "medium" },
};
async function unit(name: string, color: string, origin: () => string) {
  const cwd = join(directory, crypto.randomUUID(), name);
  const reports = join(cwd, "reports");
  const workerCwd = join(cwd, "worker");
  await mkdir(join(reports, "sub"), { recursive: true });
  await mkdir(workerCwd);
  const project = { alias: "fixture", name: "Fixture", path: cwd };
  const workerProject = {
    alias: "reporter",
    name: "Reporter",
    path: workerCwd,
  };
  const runtime = new FakeRuntime();
  const history = {
    delay: 0,
    fail: false,
    skipDetailSync: false,
    reads: [] as (string | undefined)[],
  };
  const readHistory = runtime.historyMessages.bind(runtime);
  runtime.historyMessages = async (threadId, cursor) => {
    history.reads.push(cursor);
    if (history.delay) await Bun.sleep(history.delay);
    if (history.fail) throw new Error("Fixture history unavailable");
    return readHistory(threadId, cursor);
  };
  const readWindow = runtime.messageWindow.bind(runtime);
  runtime.messageWindow = async (thread, read) => {
    if (history.delay) await Bun.sleep(history.delay);
    if (history.fail) throw new Error("Fixture navigation unavailable");
    return readWindow(thread, read);
  };
  const memberPresets = memberPresetsFixtureSync(join(cwd, "config"), {
    name: "Codex only",
  });
  await writeMemberPreset(memberPresets.directory, "alternative", {
    name: "Alternative",
  });
  const app = new Workspace({
    directory: join(cwd, "state"),
    runtime,
    projects: async () => [project, workerProject],
    branches: { read: async () => null },
    memberPresets,
  });
  const agent = await app.createOrc("fixture", defaults);
  const owner = runtime.agents.get(agent.id)!;
  owner.title = name + " reports";
  runtime.names.set(owner.threadId!, owner.title);
  await app.rename(agent.id, owner.title);
  const image = await sharp({
    create: { width: 900, height: 550, channels: 4, background: color },
  })
    .composite([
      {
        input: Buffer.from(
          `<svg width="900" height="550"><text x="80" y="160" fill="white" font-size="60">${name} report</text><path d="M80 400 L200 290 L350 370 L500 180 L650 260 L800 100" stroke="white" fill="none" stroke-width="5"/></svg>`,
        ),
      },
    ])
    .png()
    .toBuffer();
  await writeFile(join(reports, filename), image);
  await writeFile(join(reports, "plot.png"), image);
  await writeFile(join(workerCwd, "plot.png"), image);
  await writeFile(
    join(reports, "sub", "data.json"),
    JSON.stringify({ host: name }),
  );
  await writeFile(
    join(reports, "sub", "module.js"),
    "export const label='Local module loaded';",
  );
  await writeFile(
    join(reports, "style.css"),
    "body{font:16px system-ui;background:#fafafa;color:#24314a;margin:0;padding:24px}button{padding:10px 20px}img{max-width:100%;height:220px;object-fit:contain}h1{margin-top:0}",
  );
  // Font is a test build artifact, not installed user data.
  const font = (
    await Array.fromAsync(
      new Bun.Glob("*.woff2").scan({ cwd: assets + "/assets", absolute: true }),
    )
  )[0];
  await writeFile(
    join(reports, "report.woff2"),
    new Uint8Array(await Bun.file(font).arrayBuffer()),
  );
  await writeFile(
    join(reports, "page.html"),
    `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="style.css"><style>@font-face{font-family:Report;src:url('report.woff2')}h1{font-family:Report,system-ui}</style><h1>${name} interactive report</h1><button id="increment">Count 0</button>
<nav><a href="#overview">Overview</a><a href="#method">Method</a><a href="#meter-a">Meter A</a></nav>
<label><input type="radio" name="meter" data-meter-tab="a">Meter A tab</label>
<label><input type="radio" name="meter" data-meter-tab="b">Meter B tab</label>
<section id="overview">Overview section</section><section id="method">Method section</section>
<section id="meter-a">Meter A section</section><section id="meter-b">Meter B section</section>
<p id="active-meter"></p>
<script>
  function followHash(){
    document.querySelector('#active-meter').textContent=location.hash;
    document.querySelector(location.hash||'#overview')?.scrollIntoView();
  }
  document.querySelectorAll('[data-meter-tab]').forEach(tab=>tab.addEventListener('change',()=>{
    if(tab.checked)location.hash='meter-'+tab.dataset.meterTab;
  }));
  addEventListener('hashchange',followHash);
</script><p id="module">Loading local data</p><img src="plot.png"><pre id="isolation"></pre><script src="${cdn.url.origin}/chart.js"></script><script type="module">
  import {label} from './sub/module.js'; let count=0;increment.onclick=()=>increment.textContent='Count '+(++count);
  const data=await fetch('./sub/data.json').then(r=>r.json()); document.querySelector('#module').textContent=label+' / '+data.host;
  const results={cdn:window.cdnLoaded, parent:false, storage:false, api:false, ws:false, font:false};
  try{void parent.document;results.parent=true}catch{}try{localStorage.setItem('escape','yes');results.storage=true}catch{}
  try{const r=await fetch('/api/identity');results.api=r.ok}catch{}
  await new Promise(resolve=>{const ws=new WebSocket('${origin().replace("http:", "ws:")}/api/socket');ws.onopen=()=>{results.ws=true;ws.close();resolve()};ws.onerror=()=>resolve();setTimeout(resolve,1000)});
  try{await document.fonts.load('16px Report');results.font=document.fonts.check('16px Report')}catch{}
  document.querySelector('#isolation').textContent=JSON.stringify(results); window.instance=crypto.randomUUID();
  </script>`,
  );
  await writeFile(
    join(reports, "notes.md"),
    `# ${name} analysis\n\nThis report keeps the conversation nearby while showing the complete file.\n\n![Local chart](plot.png)\n\n<script>window.markdownUnsafe=true</script>\n\n| Measure | ${"Very long column ".repeat(12)} |\n| --- | --- |\n| Result | ${"UnbrokenData".repeat(25)} |\n\n\`\`\`json\n${JSON.stringify({ note: "long code ".repeat(30) })}\n\`\`\`\n\n${"## Reading notes\n\nA readable paragraph with the original report content and local links.\n\n".repeat(15)}[Interactive](page.html)`,
  );
  await writeFile(
    join(cwd, "generated.ts"),
    "// Generated client\n".repeat(8971) +
      "export const putShareLike = request;\n" +
      `// ${"A long source line ".repeat(24)}\n` +
      "export const deleteShareLike = request;\n" +
      "// Generated client\n".repeat(40),
  );
  await writeFile(
    join(cwd, "mutator.ts"),
    `${"// Request options\n".repeat(11)}export type WechatOptions = { baseUrl: string };\n`,
  );
  const turn = await app.send(agent.id, "Prepare reports", "fixture-input");
  const emit = (id: string, text: string) =>
    runtime.emit(agent.id, {
      type: "item",
      turnId: app.detail(agent.id).turnId!,
      item: { id, type: "agentMessage", phase: "final_answer", text },
    });
  emit(
    "links",
    `[Chart](reports/${encodeURIComponent(filename)}) · [HTML](reports/page.html) · [Markdown](reports/notes.md) · [Missing](reports/missing.png) · [Other file](reports/plot.png) · [Web](https://example.com)\n\n[Absolute chart](${join(reports, "plot.png")}) · [File URL](file://${join(reports, "plot.png")})\n\n[SDK 函数](${join(cwd, "generated.ts")}:8972) · [WechatOptions 定义](${join(cwd, "mutator.ts")}:12) · [Relative source line](mutator.ts:12) · [Source from top](mutator.ts) · [Outdated source line](mutator.ts:30)`,
  );
  runtime.emit(agent.id, {
    type: "completed",
    turnId: app.detail(agent.id).turnId!,
    status: "completed",
  });
  const worker = (await app.tool(owner.token, "worker_start", {
    project: "reporter",
    title: name + " reporter",
    spec: "Prepare plot",
    message: "Prepare plot",
  })) as { id: string };
  await app.tool(runtime.agents.get(worker.id)!.token, "worker_report", {
    message: "Completed.\n\n[Worker chart](plot.png)",
  });
  runtime.emit(worker.id, {
    type: "completed",
    turnId: app.detail(worker.id).turnId!,
    status: "completed",
  });
  await app.tool(owner.token, "worker_close", { workerId: worker.id });
  if (process.env.PREVIEW_INSTANCE && app.detail(agent.id).turnId)
    runtime.emit(agent.id, {
      type: "completed",
      turnId: app.detail(agent.id).turnId!,
      status: "completed",
      verified: true,
    });
  const service = new HostService(app, {
    directory: join(cwd, "peer"),
    name,
    origin,
  });
  const synchronize = service.synchronizeDetail.bind(service);
  service.synchronizeDetail = (id) =>
    history.skipDetailSync ? service.detail(id) : synchronize(id);
  // Test-only Chord provider patches exercise growing text on the same message
  // ID. Native final answers remain buffered until completion in Workspace.
  const patches = new Map<string, string>();
  let largeHover: { id: string; deliveryId: string } | undefined;
  let memberAnchor:
    | { id: string; confirmed: boolean; combined?: boolean }
    | undefined;
  const readers = new Set<() => void>();
  const detail = service.detail.bind(service),
    subscribe = service.subscribe.bind(service);
  service.detail = async (id) => {
    const value = await detail(id),
      text = patches.get(id);
    if (memberAnchor?.id === id) {
      const delivery = {
        id: "anchor-member",
        source: "worker" as const,
        status: "sent" as const,
        text: "Member delivery",
        at: 1000,
        questionIds: [],
      };
      return {
        ...value,
        deliveries: [...value.deliveries, delivery],
        messages: [
          ...value.messages,
          {
            id: delivery.id,
            clientId: delivery.id,
            provisional: !memberAnchor.confirmed,
            role: "user" as const,
            text: "Member delivery",
            at: delivery.at,
            delivery,
          },
          ...(memberAnchor.combined
            ? [
                {
                  id: "combined-progress",
                  role: "assistant" as const,
                  kind: "progress" as const,
                  text: "Work currently being read. ".repeat(30),
                  at: 1001,
                },
                {
                  id: "combined-user",
                  role: "user" as const,
                  text: "User input after progress",
                  at: 1002,
                },
                ...(memberAnchor.confirmed
                  ? [
                      {
                        id: "combined-result",
                        role: "assistant" as const,
                        kind: "result" as const,
                        text: "Combined update result",
                        at: 1003,
                      },
                    ]
                  : []),
              ]
            : []),
          ...Array.from({ length: 12 }, (_, index) => ({
            id: `anchor-after-${index}`,
            role: "assistant" as const,
            text:
              `Reading anchor ${index} ${memberAnchor!.confirmed ? "confirmed" : "uncertain"}\n\n` +
              "Paragraph text for a stable reading position. ".repeat(18),
            at: 2000 + index,
          })),
          ...(memberAnchor.combined && memberAnchor.confirmed
            ? Array.from({ length: 12 }, (_, index) => ({
                id: `combined-tail-${index}`,
                role: "assistant" as const,
                text: "Extra room after the result. ".repeat(35),
                at: 3000 + index,
              }))
            : []),
        ],
      };
    }
    if (largeHover?.id === id) {
      const delivery = value.deliveries.find(
        (item) => item.id === largeHover?.deliveryId,
      );
      if (!delivery) throw new Error("Fixture delivery missing");
      return {
        ...value,
        messages: [
          {
            id: delivery.id,
            clientId: delivery.id,
            role: "user" as const,
            text: "Oversized member report",
            at: delivery.at,
            bodyRef: "large-member-body",
            delivery,
          },
        ],
      };
    }
    return text === undefined
      ? value
      : {
          ...value,
          messages: value.messages.map((message) =>
            message.id === "live-item" ? { ...message, text } : message,
          ),
        };
  };
  service.subscribe = (listener) => {
    readers.add(listener);
    const unsubscribe = subscribe(listener);
    return () => {
      readers.delete(listener);
      return unsubscribe();
    };
  };
  const patch = (id: string, text: string) => {
    patches.set(id, text);
    for (const reader of readers) reader();
  };
  const auth = process.env.PREVIEW_AUTH
    ? new GroveAuth(app.store, join(cwd, "state"), origin())
    : undefined;
  let organizationRemoteUnavailable = false;
  const handler = createHandler(app, {
    service,
    assets,
    origin,
    auth,
    instance: process.env.PREVIEW_INSTANCE
      ? new InstanceControls(app, null, {
          available: async () => true,
          request: async () => {},
        })
      : undefined,
    voice: process.env.PREVIEW_VOICE
      ? { configPath: join(cwd, "config.toml") }
      : undefined,
    organizationReview: process.env.PREVIEW_ORGANIZATIONS
      ? {
          store: new OrganizationReviewStore(join(cwd, "state")),
          environments: async () => [
            { id: "local", name: "Local" },
            { id: "remote", name: "Remote" },
          ],
          projects: async (id) => {
            if (id === "remote") {
              if (organizationRemoteUnavailable)
                throw new Error("Fixture environment unavailable");
              return [];
            }
            return [
              { ...project, owner: "guionai" },
              { ...workerProject, owner: "lamplitisles" },
            ];
          },
        }
      : undefined,
  });
  return {
    app,
    runtime,
    agent,
    worker,
    service,
    handler,
    auth,
    emit,
    turn,
    history,
    patch,
    setOrganizationRemoteUnavailable: (value: boolean) => {
      organizationRemoteUnavailable = value;
    },
    setLargeHover: (value: { id: string; deliveryId: string }) => {
      largeHover = value;
    },
    setMemberAnchor: (value: {
      id: string;
      confirmed: boolean;
      combined?: boolean;
    }) => {
      memberAnchor = value;
      for (const reader of readers) reader();
    },
  };
}
const origin = process.env.PREVIEW_AUTH
  ? "http://localhost:14320"
  : "http://127.0.0.1:14320";
let offline = false;
const sockets = new Set<ServerWebSocket<SocketData>>();
let local = await unit("Local", "#355d98", () => origin);
let recoveryFixture:
  | { agent: string; worker: string; operation: string }
  | undefined;
let recoveryRetryGate: { resolve: () => void } | undefined;
let memberGapFixture: { agent: string; worker: string } | undefined;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 14320,
  websocket: {
    ...groveWebsocket,
    open(socket) {
      sockets.add(socket);
      groveWebsocket.open(socket);
    },
    close(socket) {
      sockets.delete(socket);
      groveWebsocket.close(socket);
    },
  },
  async fetch(request, server) {
    if (offline && new URL(request.url).pathname.startsWith("/api/"))
      return new Response("Synthetic outage", { status: 503 });
    const auth = fixtureAuth(request, local.service);
    if (auth) return auth;
    const upgraded = createUpgrade(local.app, {
      service: local.service,
      origin: () => origin,
      auth: local.auth,
    })(
      request,
      server,
      local.auth ? await local.auth.session(request.headers) : undefined,
    );
    if (upgraded) return upgraded === true ? undefined : upgraded;
    const url = new URL(request.url);
    if (
      url.pathname === "/fixture/organizations-remote" &&
      request.method === "POST" &&
      process.env.PREVIEW_ORGANIZATIONS
    ) {
      const { unavailable } = (await request.json()) as {
        unavailable: boolean;
      };
      local.setOrganizationRemoteUnavailable(unavailable);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/fixture/member-gap" && request.method === "POST") {
      const { older } = (await request.json()) as { older: boolean };
      const agent = await local.app.createOrc("fixture", defaults);
      await local.app.rename(agent.id, "Gap diagnostic");
      const owner = local.runtime.agents.get(agent.id)!;
      const worker = (await local.app.tool(owner.token, "worker_start", {
        project: "fixture",
        title: "Gap reporter",
        spec: "fixture",
        message: "task",
      })) as { id: string };
      if (older)
        for (let i = 0; i < 35; i++)
          await local.app.send(
            agent.id,
            `Earlier gap ${i}`,
            `gap-earlier-${i}`,
          );
      await local.app.send(agent.id, "Old gap #150", "gap-old");
      memberGapFixture = { agent: agent.id, worker: worker.id };
      return Response.json({ id: `${local.service.identity.id}:${agent.id}` });
    }
    if (
      url.pathname === "/fixture/member-gap-append" &&
      request.method === "POST"
    ) {
      const d = memberGapFixture!;
      await local.app.send(d.agent, "Middle gap #150", "gap-middle");
      const token = local.runtime.agents.get(d.worker)!.token;
      for (let i = 0; i < 135; i++)
        await local.app.tool(token, "worker_report", {
          message: `Gap hidden report ${i}`,
        });
      return Response.json({ ok: true });
    }
    if (
      url.pathname === "/fixture/member-recovery" &&
      request.method === "POST"
    ) {
      const { mode } = (await request.json()) as {
        mode: "failure" | "unknown";
      };
      const agent = await local.app.createOrc("fixture", defaults);
      await local.app.rename(agent.id, "Recovery diagnostic");
      const owner = local.runtime.agents.get(agent.id)!;
      const worker = (await local.app.tool(owner.token, "worker_start", {
        project: "fixture",
        title: "Recovery reporter",
        spec: "fixture",
        message: "task",
      })) as { id: string };
      const token = local.runtime.agents.get(worker.id)!.token;
      local.runtime.sendOverride = async (id, text, turn) => {
        if (id !== agent.id) return turn ?? "worker-turn";
        if (text.includes("Target old report") && mode === "unknown")
          throw new Error("Target uncertain #150");
        throw new DeliveryRejected(
          text.includes("Target old report")
            ? "Target failed #150"
            : "Filler failure #150",
        );
      };
      try {
        await local.app.tool(token, "worker_report", {
          message: "Target old report",
        });
        const operation = local.app
          .detail(agent.id)
          .deliveries.find((d) => d.source === "worker")!.id;
        await Bun.sleep(5);
        for (let i = 0; i < 101; i++)
          await local.app.tool(token, "worker_report", {
            message: `Filler ${i}`,
          });
        recoveryFixture = { agent: agent.id, worker: worker.id, operation };
      } finally {
        local.runtime.sendOverride = undefined;
      }
      return Response.json({ id: `${local.service.identity.id}:${agent.id}` });
    }
    if (
      url.pathname === "/fixture/member-recovery-hold" &&
      request.method === "POST"
    ) {
      const d = recoveryFixture!;
      const { outcome } = (await request.json()) as {
        outcome: "failed" | "uncertain";
      };
      const gate = Promise.withResolvers<void>();
      recoveryRetryGate = gate;
      local.runtime.sendOverride = async (id, _text, turn) => {
        if (id !== d.agent) return turn ?? "worker-turn";
        await gate.promise;
        local.runtime.sendOverride = undefined;
        if (outcome === "failed")
          throw new DeliveryRejected("Retry rejected #150");
        throw new Error("Retry uncertain #150");
      };
      return Response.json({ ok: true });
    }
    if (
      url.pathname === "/fixture/member-recovery-release" &&
      request.method === "POST"
    ) {
      recoveryRetryGate?.resolve();
      recoveryRetryGate = undefined;
      return Response.json({ ok: true });
    }
    if (
      url.pathname === "/fixture/member-recovery-retry" &&
      request.method === "POST"
    ) {
      const d = recoveryFixture!;
      void local.app.retryDelivery(d.agent, d.operation).catch(() => {});
      return Response.json({ ok: true });
    }
    if (
      url.pathname === "/fixture/member-recovery-questions" &&
      request.method === "POST"
    ) {
      const d = recoveryFixture!;
      local.runtime.emit(d.worker, {
        type: "item",
        turnId: local.app.detail(d.worker).turnId!,
        item: {
          type: "agentMessage",
          id: "member-ask-150",
          delivery: "async",
          text: "Member context #150",
          questions: [{ question: "Member question #150" }],
        },
      });
      local.runtime.emit(d.agent, {
        type: "item",
        turnId: local.app.detail(d.agent).turnId ?? "fixture-turn",
        item: {
          type: "agentMessage",
          id: "orc-ask-150",
          delivery: "async",
          text: "Orc context #150",
          questions: [{ question: "Orc question #150" }],
        },
      });
      return Response.json({ ok: true });
    }
    if (
      url.pathname === "/fixture/member-recovery-confirm" &&
      request.method === "POST"
    ) {
      const d = recoveryFixture!;
      const raw = local.app.recovery(d.agent, d.operation);
      local.runtime.emit(d.agent, {
        type: "item",
        turnId: "confirmed-recovery",
        item: {
          type: "userMessage",
          id: "recovery-native",
          clientId: d.operation,
          text: raw.text,
        },
      });
      return Response.json({
        status: local.app.recovery(d.agent, d.operation).status,
      });
    }
    if (
      url.pathname === "/fixture/member-recovery-error" &&
      request.method === "POST"
    ) {
      const d = recoveryFixture!;
      local.runtime.emit(d.agent, {
        type: "submission",
        operationId: d.operation,
        turnId: "late-recovery-error",
        status: "unanswered",
        reason: "aborted",
      });
      return Response.json({
        error: local.app.recovery(d.agent, d.operation).error,
      });
    }
    if (url.pathname === "/fixture/member-recovery-state") {
      const d = recoveryFixture!;
      return Response.json({
        status: local.app.recovery(d.agent, d.operation).status,
        orcQuestion: local.app
          .detail(d.agent)
          .questions.find((q) => q.id === "orc-ask-150:0")?.state,
        sends: local.runtime.inputs.filter(
          (i) => i.agentId === d.agent && i.clientId === d.operation,
        ).length,
      });
    }
    if (
      url.pathname === "/fixture/member-anchor" &&
      request.method === "POST"
    ) {
      local.history.skipDetailSync = true;
      local.setMemberAnchor(await request.json());
      return Response.json({ ok: true });
    }
    if (
      url.pathname === "/fixture/hover-large-report" &&
      request.method === "POST"
    ) {
      local.setLargeHover(await request.json());
      return Response.json({ ok: true });
    }
    if (
      url.pathname === "/fixture/bootstrap" &&
      request.method === "POST" &&
      local.auth
    )
      return Response.json(local.auth.issue("bootstrap"));
    if (
      url.pathname === "/fixture/reading-transition" &&
      request.method === "POST"
    ) {
      const body = await request.json();
      const agent = await local.app.createOrc("fixture", defaults);
      await local.app.rename(agent.id, "First reading transition");
      const owner = local.runtime.agents.get(agent.id)!;
      const worker = (await local.app.tool(owner.token, "worker_start", {
        project: "fixture",
        title: "Transition reporter",
        spec: "fixture",
        message: "Fixture only",
      })) as { id: string };
      const reporter = local.runtime.agents.get(worker.id)!;
      const send = local.runtime.sendOverride;
      local.runtime.sendOverride = async (id, text, turn) => {
        if (id === agent.id) throw new Error("Fixture unconfirmed submission");
        return send ? send(id, text, turn) : (turn ?? "fixture-turn");
      };
      try {
        for (let i = 0; i < 3; i++) {
          if (body.source === "user")
            await local.app.send(
              agent.id,
              `Submission ${i}`,
              `transition-${i}`,
            );
          else
            await local.app.tool(reporter.token, "worker_report", {
              message: body.reportText ?? `Report ${i}`,
            });
        }
      } finally {
        local.runtime.sendOverride = send;
      }
      const deliveries = local.app.detail(agent.id).deliveries;
      local.runtime.historyItems.set(
        local.app.detail(agent.id).threadId!,
        deliveries.map((d, i) => ({
          id: `transition-native-${i}`,
          clientId: body.unlinked ? undefined : d.id,
          role: "user" as const,
          text: `Native report ${i}\n\n` + "body ".repeat(20000),
          at: i + 1,
        })),
      );
      return Response.json({
        id: local.service.identity.id + ":" + agent.id,
        provisional: deliveries[0].id,
      });
    }
    if (url.pathname === "/fixture/cold-reading" && request.method === "POST") {
      const body = await request.json();
      const agent = await local.app.createOrc("fixture", defaults);
      await local.app.rename(agent.id, "Cold reading");
      local.runtime.historyItems.set(
        local.app.detail(agent.id).threadId!,
        body.empty
          ? []
          : [
              {
                id: "cold-native",
                role: "assistant",
                text: "Native history survives empty server memory",
                at: 1,
              },
            ],
      );
      local.history.delay = body.delay ?? 0;
      local.history.fail = body.fail ?? false;
      return Response.json({ id: local.service.identity.id + ":" + agent.id });
    }
    if (
      url.pathname === "/fixture/clear-reading" &&
      request.method === "POST"
    ) {
      const body = await request.json();
      // Fixture-only cold-window reset; native history remains authoritative.
      const owner = (
        local.app as unknown as {
          state: { agents: import("../server/runtime").RuntimeAgent[] };
        }
      ).state.agents.find((a) => a.id === body.id.split(":")[1])!;
      owner.messages = [];
      owner.readingRevision = body.revision ?? 0;
      local.history.fail = body.fail ?? true;
      if (body.continuation)
        local.runtime.historyItems.get(owner.threadId!)!.push({
          id: "cold-native-later",
          role: "assistant",
          text: "External continuation after reconnect",
          at: 2,
        });
      local.runtime.emit(owner.id, {
        type: "working",
        turnId: "fixture-reset",
      });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/fixture/reset" && request.method === "POST") {
      offline = false;
      for (const unit of [local]) {
        unit.auth?.close();
        unit.app.dispose();
      }
      local = await unit("Local", "#355d98", () => origin);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/fixture/outline" && request.method === "POST") {
      const options = request.headers
        .get("content-type")
        ?.includes("application/json")
        ? ((await request.json()) as { count?: number })
        : {};
      const a = await local.app.createOrc("fixture", defaults);
      await local.app.rename(a.id, "Outline fixture");
      for (let i = 0; i < (options.count ?? 90); i++) {
        const text =
          i === 45
            ? ""
            : i === 30 || i === 60
              ? "Same instruction"
              : i === 20
                ? "Long input " + "word ".repeat(900)
                : `Instruction ${String(i).padStart(3, "0")}`;
        const images =
          i === 45
            ? await local.app.images.upload(a.id, `outline-${i}`, text, [
                new File(
                  [
                    await Bun.file(
                      join(
                        local.app.detail(local.agent.id).project.path,
                        "reports/plot.png",
                      ),
                    ).arrayBuffer(),
                  ],
                  "owned.png",
                  { type: "image/png" },
                ),
              ])
            : undefined;
        await local.app.send(a.id, text, `outline-${i}`, images);
        local.runtime.emit(a.id, {
          type: "item",
          turnId: `turn-${i}`,
          item: {
            type: "agentMessage",
            id: `reply-${i}`,
            text:
              `Context ${i}\n\n` + "Read the surrounding context. ".repeat(15),
          },
        });
        local.runtime.emit(a.id, {
          type: "completed",
          turnId: local.app.detail(a.id).turnId!,
          status: "completed",
        });
      }
      return Response.json({
        id: local.service.identity.id + ":" + a.id,
        inputs: local.runtime.inputs.length,
      });
    }
    if (url.pathname === "/fixture/input-count")
      return Response.json({ inputs: local.runtime.inputs.length });
    if (url.pathname === "/fixture/history" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const target = local;
      const title = body.title ?? "Historical reports";
      const project = target.app.detail(target.agent.id).project;
      const threadId = crypto.randomUUID();
      target.runtime.historySessions.set(threadId, {
        threadId,
        title,
        preview: "History chart",
        cwd: project.path,
        role: "session",
        archived: false,
        source: "cli",
        updatedAt: Date.now(),
      });
      target.runtime.names.set(threadId, title);
      target.runtime.historyItems.set(
        threadId,
        body.messages ??
          (body.count
            ? Array.from({ length: body.count }, (_, index) => ({
                id: `history-${index}`,
                role: "assistant" as const,
                text: body.text
                  ? `${title} item ${index}\n\n${body.text}`
                  : body.rich
                    ? `${title} item ${index}\n\n` +
                      Array.from(
                        { length: 16 },
                        (_, n) =>
                          `- Group ${n}\n  - Nested alpha\n  - Nested beta\n  - Nested gamma`,
                      ).join("\n") +
                      "\n\n```typescript\nconst result = records.map(record => ({ id: record.id, value: record.value }));\n```\n\n" +
                      "| Column A | Column B | Column C | Column D | Column E | Column F |\n|---|---|---|---|---|---|\n" +
                      Array.from(
                        { length: 24 },
                        (_, n) =>
                          `| ${n} | alpha | beta | gamma | delta | epsilon |`,
                      ).join("\n")
                    : `${title} item ${index}`,
                at: Date.now(),
              }))
            : [
                {
                  id: "historical-link",
                  role: "assistant",
                  text:
                    body.text ??
                    "[History chart](reports/plot.png)\n\n" +
                      "Historical paragraph\n\n".repeat(150),
                  at: Date.now(),
                },
              ]),
      );
      const restored = await target.app.resumeHistory(
        "fixture",
        threadId,
        false,
      );
      return Response.json({
        id: target.service.identity.id + ":" + restored.id,
      });
    }
    if (
      url.pathname === "/fixture/history-control" &&
      request.method === "POST"
    ) {
      const body = await request.json();
      const target = local;
      if (body.delay !== undefined) target.history.delay = body.delay;
      if (body.fail !== undefined) target.history.fail = body.fail;
      if (body.skipDetailSync !== undefined)
        target.history.skipDetailSync = body.skipDetailSync;
      return Response.json(target.history);
    }
    if (url.pathname === "/fixture/history-live" && request.method === "POST") {
      const {
        id,
        text = "Current live response",
        stream = false,
        input = "Live input",
        report,
        progress,
      } = await request.json();
      const target = local;
      const agentId = id.split(":")[1];
      if (stream) {
        target.patch(id, text);
        return Response.json({ ok: true });
      }
      await target.app.send(agentId, input, crypto.randomUUID());
      if (progress)
        target.runtime.emit(agentId, {
          type: "item",
          turnId: target.app.detail(agentId).turnId!,
          item: {
            id: `progress-${crypto.randomUUID()}`,
            type: "agentMessage",
            phase: "commentary",
            text: progress,
          },
        });
      target.runtime.emit(agentId, {
        type: "item",
        turnId: target.app.detail(agentId).turnId!,
        item: {
          id: target.runtime.historyItems
            .get(target.app.detail(agentId).threadId!)
            ?.some((m) => m.id === "live-item")
            ? `live-item-${crypto.randomUUID()}`
            : "live-item",
          type: "agentMessage",
          phase: "final_answer",
          text,
        },
      });
      target.runtime.emit(agentId, {
        type: "completed",
        turnId: target.app.detail(agentId).turnId!,
        status: "completed",
      });
      if (report) {
        const worker = (await target.app.tool(
          target.runtime.agents.get(agentId)!.token,
          "worker_start",
          {
            project: "reporter",
            title: "Math reporter",
            spec: "Fixture math report",
            message: "Prepare math report",
          },
        )) as { id: string };
        await target.app.tool(
          target.runtime.agents.get(worker.id)!.token,
          "worker_report",
          { message: report },
        );
      }
      return Response.json({ ok: true });
    }
    if (
      ["/fixture/offline", "/fixture/online"].includes(url.pathname) &&
      request.method === "POST"
    ) {
      offline = url.pathname === "/fixture/offline";
      if (offline)
        for (const socket of sockets) socket.close(1001, "Synthetic outage");
      return Response.json({ ok: true });
    }
    if (url.pathname === "/fixture/info")
      return Response.json({
        local: local.service.identity.id + ":" + local.agent.id,
      });
    if (
      url.pathname === "/fixture/maintenance-state" &&
      request.method === "POST"
    ) {
      const { kind } = await request.json();
      const agent = await local.app.createOrc("fixture", defaults);
      const title =
        kind === "question"
          ? "Waiting for an answer"
          : kind === "unconfirmed"
            ? "Unconfirmed work"
            : kind === "stop"
              ? "Unconfirmed stop"
              : "Finished with an error";
      await local.app.rename(agent.id, title);
      await local.app.send(agent.id, "Start", crypto.randomUUID());
      const turnId = local.app.detail(agent.id).turnId!;
      if (kind === "question") {
        local.runtime.emit(agent.id, {
          type: "item",
          turnId,
          item: {
            id: "question-item",
            type: "agentMessage",
            delivery: "async",
            questions: [
              { question: "Which option?", options: [{ label: "First" }] },
            ],
          },
        });
        local.runtime.emit(agent.id, {
          type: "completed",
          turnId,
          status: "completed",
          verified: true,
        });
      } else if (kind === "unconfirmed") {
        local.runtime.emit(agent.id, {
          type: "disconnected",
          error: "Connection interrupted",
        });
      } else if (kind === "stop") {
        local.runtime.interruptOverride = async () => {
          throw new Error("Stop result unavailable");
        };
        await local.app.stop(agent.id, turnId);
        local.runtime.interruptOverride = undefined;
      } else if (kind === "error") {
        local.runtime.emit(agent.id, {
          type: "completed",
          turnId,
          status: "failed",
          verified: true,
          error: "Finished with an error",
        });
      } else {
        return new Response("Unknown kind", { status: 400 });
      }
      return Response.json({ id: local.service.identity.id + ":" + agent.id });
    }
    if (url.pathname === "/fixture/change" && request.method === "POST") {
      const body = await request.json();
      if (body.question) {
        await local.app.send(local.agent.id, "Question", crypto.randomUUID());
        local.runtime.emit(local.agent.id, {
          type: "item",
          turnId: local.app.detail(local.agent.id).turnId!,
          item: {
            id: body.question,
            type: "agentMessage",
            delivery: "async",
            questions: [
              {
                question: body.question + " question",
                options: [{ label: "First" }, { label: "Second" }],
              },
            ],
          },
        });
      } else {
        await local.app.send(
          local.agent.id,
          "Publication",
          crypto.randomUUID(),
        );
        local.emit(crypto.randomUUID(), "Unrelated publication");
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/") {
      return new Response(await Bun.file(join(assets, "index.html")).text(), {
        headers: { "Content-Type": "text/html" },
      });
    }
    return local.handler(request);
  },
});
async function cleanup() {
  server.stop(true);
  cdn.stop(true);
  for (const unit of [local]) {
    unit.auth?.close();
    unit.app.dispose();
  }
  await rm(directory, { recursive: true, force: true });
  process.exit();
}
process.on("SIGTERM", () => void cleanup());
process.on("SIGINT", () => void cleanup());
