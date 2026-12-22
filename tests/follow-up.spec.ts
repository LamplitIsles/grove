import { expect, test } from "@playwright/test";
import { join } from "node:path";
import sharp from "sharp";
import type { Page } from "@playwright/test";
import { openSidebar } from "./browser-actions";

for (const width of [1440, 390]) {
  test(`stopped queue remains active until continued at ${width}`, async ({
    page,
    request,
  }, testInfo) => {
    await request.post("/fixture/reset", { data: { mode: "working" } });
    // The fixture's activity is outside the selected window, so the queue itself
    // must keep this session in Recent after its native turn stops.
    await page.clock.setFixedTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto("/");
    await openSidebar(page);
    const recent = page.getByRole("region", { name: "Recent activity" });
    const row = recent.getByRole("button", {
      name: "Open Streaming voice input Orc",
    });
    await row.click();
    const input = page.getByRole("textbox", {
      name: "Message Orc",
      exact: true,
    });
    await input.fill("Continue after stopping");
    await input.press("Tab");
    const queue = page.getByRole("region", { name: "Queued messages" });
    await expect(queue).toContainText("Continue after stopping");
    await page.getByRole("button", { name: "Stop Orc", exact: true }).click();
    await request.post("/fixture/change", {
      data: { complete: "interrupted" },
    });
    await expect(queue).toContainText("Queued · paused");
    await expect(page.locator(".detail-status")).toContainText("Queue paused");
    await openSidebar(page);
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("img", { name: "Queue paused" })).toBeVisible();
    if (width === 390) {
      await row.click();
      await expect(page.locator('[data-slot="sheet-overlay"]')).toHaveCount(0);
    }
    await page.screenshot({
      path: testInfo.outputPath(`paused-queue-${width}.png`),
    });
    const before = await (await request.get("/fixture/info")).json();
    expect(
      before.inputs.some(
        (item: { text: string }) => item.text === "Continue after stopping",
      ),
    ).toBe(false);
    await queue.getByRole("button", { name: "Continue" }).click();
    await expect
      .poll(async () =>
        (await (await request.get("/fixture/info")).json()).inputs.some(
          (item: { text: string }) => item.text === "Continue after stopping",
        ),
      )
      .toBe(true);
    await expect(queue).toHaveCount(0);
  });
}

async function holdQueueResponse(page: Page) {
  const control = (action: string) =>
    page.request.post("/fixture/queue-gates", { data: { action } });
  const info = async () => (await page.request.get("/fixture/info")).json();
  await control("arm");
  return {
    held: async () => (await info()).queueAckWaiting,
    lookupCount: async () => (await info()).queueLookupCount,
    release: () => control("release"),
    pauseLookups: () => control("pause-lookups"),
    releaseLookups: () => control("release-lookups"),
  };
}

test("normal queue admission does not briefly ask to check the message", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const gate = await holdQueueResponse(page);
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Normal follow-up");
  await input.press("Tab");
  await expect.poll(gate.held).toBe(true);
  await expect(
    page.getByText("Check the queued message before sending this draft."),
  ).toHaveCount(0);
  await expect(page.getByText("Queueing…", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toContainText("Normal follow-up");
  await expect(
    page.getByRole("button", { name: "Check", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Send message", exact: true }),
  ).toBeDisabled();
  await gate.release();
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toContainText("Normal follow-up");
  await expect(input).toHaveValue("");
});

test("fast queue admission never flashes the check warning", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  await page.evaluate(() => {
    const state = window as unknown as { queueWarningCount: number };
    state.queueWarningCount = 0;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (
            node.textContent?.includes(
              "Check the queued message before sending this draft.",
            )
          )
            state.queueWarningCount++;
    }).observe(document.body, { childList: true, subtree: true });
  });
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Fast follow-up");
  await input.press("Tab");
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toContainText("Fast follow-up");
  await expect(input).toHaveValue("");
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { queueWarningCount: number }).queueWarningCount,
    ),
  ).toBe(0);
});

test("a rejected queue request clears its pending state after switching back", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await request.post("/fixture/queue-rejection", { data: { action: "arm" } });
  await page.goto("/");
  const session = (title: string) =>
    page.locator(".session-open").filter({ hasText: title }).first();
  await session("Streaming voice input").click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await page.getByLabel("Choose message attachments").setInputFiles({
    name: "draft.png",
    mimeType: "image/png",
    buffer: await sharp({
      create: { width: 10, height: 10, channels: 3, background: "#6488a5" },
    })
      .png()
      .toBuffer(),
  });
  await expect(page.locator(".image-draft")).toHaveCount(1);
  await input.fill("Retain rejected draft");
  await input.press("Tab");
  await expect
    .poll(
      async () =>
        (await (await request.get("/fixture/info")).json())
          .queueRejectionWaiting,
    )
    .toBe(true);
  await session("Reader performance").click();
  await session("Streaming voice input").click();
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toContainText("Retain rejected draft");
  await request.post("/fixture/queue-rejection", {
    data: { action: "release" },
  });
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toContainText("Failed");
  await expect(
    page
      .getByRole("region", { name: "Queued messages" })
      .getByText("Follow-up queue is full"),
  ).toBeVisible();
  await expect(input).toHaveValue("Retain rejected draft");
  await expect(page.locator(".image-draft")).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Send message", exact: true }),
  ).toBeEnabled();
  await page.reload();
  await expect(input).toHaveValue("Retain rejected draft");
  await expect(page.locator(".image-draft")).toHaveCount(0);
  const failed = page
    .getByRole("region", { name: "Queued messages" })
    .locator(".follow-up-item")
    .filter({ hasText: "Retain rejected draft" });
  await expect(failed).toContainText("Failed");
  await failed.getByRole("button", { name: "Remove failed message" }).click();
  await expect(failed).toHaveCount(0);
});

test("switching sessions before queue acknowledgement preserves original identity", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const gate = await holdQueueResponse(page);
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await expect(
    page.getByRole("button", { name: "Add attachments", exact: true }),
  ).toBeEnabled();
  await page.getByLabel("Choose message attachments").setInputFiles({
    name: "draft.png",
    mimeType: "image/png",
    buffer: await sharp({
      create: { width: 10, height: 10, channels: 3, background: "#6488a5" },
    })
      .png()
      .toBuffer(),
  });
  await expect(page.locator(".image-draft")).toHaveCount(1);
  await input.fill("Queued before switching");
  await input.press("Tab");
  await expect.poll(gate.held).toBe(true);
  await page
    .locator(".session-open")
    .filter({ hasText: "Reader performance" })
    .first()
    .click();
  await gate.release();
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(input).toHaveValue("");
  await expect(page.locator(".image-draft")).toHaveCount(0);
  await expect(queue).toContainText("Queued before switching");
});

test("a delayed queue acknowledgement is reconciled without another enqueue", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const gate = await holdQueueResponse(page);
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Delivery to check");
  await input.press("Tab");
  await expect.poll(gate.held).toBe(true);
  await request.post("/fixture/change", { data: { outage: true } });
  await request.post("/fixture/change", { data: { outage: false } });
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(queue).not.toContainText("reconnect to update");
  await expect(
    queue.locator(".follow-up-item").filter({ hasText: "Delivery to check" }),
  ).toHaveCount(1);
  await expect.poll(gate.lookupCount, { timeout: 15000 }).toBeGreaterThan(0);
  await expect(input).toHaveValue("", { timeout: 15000 });
  const info = await (await request.get("/fixture/info")).json();
  const detail = await (
    await request.get(
      `/fixture/agents/${encodeURIComponent(`${info.hub}:orc`)}`,
    )
  ).json();
  expect(
    detail.followUps.filter(
      (item: { text: string }) => item.text === "Delivery to check",
    ),
  ).toHaveLength(1);
});

test("image follow-up is recovered after switching sessions", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const gate = await holdQueueResponse(page);
  await page.goto("/");
  const session = (name: string) =>
    page.locator(".session-open").filter({ hasText: name }).first();
  await session("Streaming voice input").click();
  await page.getByLabel("Choose message attachments").setInputFiles({
    name: "draft.png",
    mimeType: "image/png",
    buffer: await sharp({
      create: { width: 10, height: 10, channels: 3, background: "#6488a5" },
    })
      .png()
      .toBuffer(),
  });
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Pending with attachment");
  await input.press("Tab");
  await expect.poll(gate.held).toBe(true);
  await session("Reader performance").click();
  await gate.release();
  await session("Streaming voice input").click();
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(
    queue
      .locator(".follow-up-item")
      .filter({ hasText: "Pending with attachment" }),
  ).toHaveCount(1);
  await expect(queue).toContainText("1 image");
  await expect(input).toHaveValue("");
  await expect(page.locator(".image-draft")).toHaveCount(0);
});

for (const width of [1440, 390]) {
  test(`queue waits for the current turn and can be cancelled at ${width}`, async ({
    page,
    request,
  }) => {
    await request.post("/fixture/reset", { data: { mode: "working" } });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto("/");
    if (width === 390)
      await page.getByRole("button", { name: "Toggle Sidebar" }).click();
    await page
      .locator(".session-open")
      .filter({ hasText: "Streaming voice input" })
      .first()
      .click();
    const input = page.getByRole("textbox", {
      name: "Message Orc",
      exact: true,
    });
    await expect(
      page.getByRole("button", { name: "Queue for next turn" }),
    ).toBeVisible();
    await input.fill("First follow-up");
    await input.press("Tab");
    const queue = page.getByRole("region", { name: "Queued messages" });
    await expect(queue).toContainText("First follow-up");
    const first = queue
      .locator(".follow-up-item")
      .filter({ hasText: "First follow-up" });
    await expect(first).not.toContainText("Waiting");
    await expect(
      first.getByRole("button", { name: "Remove queued message" }),
    ).toBeVisible();
    const textBox = await first.locator(".follow-up-text").boundingBox();
    const removeBox = await first
      .getByRole("button", { name: "Remove queued message" })
      .boundingBox();
    expect(
      textBox && removeBox && textBox.x + textBox.width <= removeBox.x,
    ).toBeTruthy();
    await expect(input).toHaveValue("");
    if (process.env.GROVE_TEST_SCREENSHOTS)
      await page.screenshot({
        path: join(
          process.env.GROVE_TEST_SCREENSHOTS,
          `follow-up-${width}.png`,
        ),
      });
    await request.post("/fixture/change", { data: { outage: true } });
    await expect(queue).toContainText("reconnect to update");
    await expect(
      queue.getByRole("button", { name: "Remove queued message" }),
    ).toBeDisabled();
    await request.post("/fixture/change", { data: { outage: false } });
    await expect(queue).not.toContainText("reconnect to update");
    const longText = "A long queued message ".repeat(12) + "end";
    await input.fill(longText);
    await page.getByRole("button", { name: "Queue for next turn" }).click();
    await expect(queue).toContainText(longText);
    const longItem = queue
      .locator(".follow-up-item")
      .filter({ hasText: longText });
    const longRemove = longItem.getByRole("button", {
      name: "Remove queued message",
    });
    await expect(longRemove).toBeVisible();
    const longBox = await longItem.locator(".follow-up-text").boundingBox();
    const longRemoveBox = await longRemove.boundingBox();
    expect(
      longBox && longRemoveBox && longBox.x + longBox.width <= longRemoveBox.x,
    ).toBeTruthy();
    expect(longBox && longBox.height > 20).toBeTruthy();
    await longItem.screenshot({
      path: test.info().outputPath(`long-queue-${width}.png`),
    });
    await longRemove.click();
    await expect(queue).not.toContainText(longText);
    const before = await (await request.get("/fixture/info")).json();
    expect(
      before.inputs.some(
        (item: { text: string }) => item.text === "First follow-up",
      ),
    ).toBe(false);
    await request.post("/fixture/change", { data: { complete: "completed" } });
    await expect
      .poll(async () =>
        (await (await request.get("/fixture/info")).json()).inputs.some(
          (item: { text: string }) => item.text === "First follow-up",
        ),
      )
      .toBe(true);
    await expect(queue).toHaveCount(0);
  });
}

test("an unconfirmed queue request can be checked after reload without sending again", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Check original operation");
  await input.press("Tab");
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toContainText("Check original operation");
  await expect(input).toHaveValue("");
  const info = await (await request.get("/fixture/info")).json();
  const agent = `${info.hub}:orc`;
  const detail = await (
    await request.get(`/fixture/agents/${encodeURIComponent(agent)}`)
  ).json();
  const operation = detail.followUps.find(
    (item: { text: string }) => item.text === "Check original operation",
  ).id;
  await page.evaluate(
    ({ agent, operation }) => {
      const prefix = `flickgrove/${location.origin}`;
      localStorage.setItem(
        `${prefix}/follow-up/${encodeURIComponent(agent)}/${encodeURIComponent(operation)}`,
        JSON.stringify({
          id: operation,
          text: "Check original operation",
          userId: "fixture-user",
          attachmentIds: [],
        }),
      );
      localStorage.setItem(
        `${prefix}/user/fixture-user/composer/${agent}`,
        "Check original operation",
      );
    },
    { agent, operation },
  );
  await page.reload();
  await expect(input).toHaveValue("");
  const after = await (
    await request.get(`/fixture/agents/${encodeURIComponent(agent)}`)
  ).json();
  expect(
    after.followUps.filter((item: { id: string }) => item.id === operation),
  ).toHaveLength(1);
});

test("queue preserves an image attachment and its text", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  await expect(
    page.getByRole("button", { name: "Add attachments", exact: true }),
  ).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "pixel.png",
    mimeType: "image/png",
    buffer: await sharp({
      create: { width: 10, height: 10, channels: 3, background: "#6488a5" },
    })
      .png()
      .toBuffer(),
  });
  await expect(page.locator(".image-draft")).toHaveCount(1);
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Image follow-up");
  await input.press("Tab");
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(queue).toContainText("Image follow-up");
  await expect(queue).toContainText("1 image");
  await expect(page.locator(".image-draft")).toHaveCount(0);
  const info = await (await request.get("/fixture/info")).json();
  const detail = await (
    await request.get(
      `/fixture/agents/${encodeURIComponent(`${info.hub}:orc`)}`,
    )
  ).json();
  expect(
    detail.followUps.find(
      (item: { text: string }) => item.text === "Image follow-up",
    ).images,
  ).toHaveLength(1);
});

test("Tab while composing does not queue a partial message", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("中文草稿");
  await input.dispatchEvent("compositionstart", { data: "" });
  await input.dispatchEvent("keydown", {
    key: "Tab",
    code: "Tab",
    isComposing: true,
    keyCode: 229,
  });
  await expect(input).toHaveValue("中文草稿");
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toHaveCount(0);
  await input.dispatchEvent("compositionend", { data: "中文草稿" });
  await input.press("Tab");
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toContainText("中文草稿");
});

test("local queue waits for confirmed completion and explicit Continue", async ({
  page,
  request,
}) => {
  test.setTimeout(45000);
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Uncertain follow-up");
  await input.press("Tab");
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(queue).toContainText("Uncertain follow-up");
  await input.fill("Next follow-up");
  await input.press("Tab");
  await expect(queue).toContainText("Next follow-up");
  await request.post("/fixture/change", {
    data: { sendMode: "uncertain", complete: "completed" },
  });
  await expect(queue).toContainText("Sending…");
  // This fake has no authoritative current-execution view, so main's
  // presentation keeps unresolved work in the Working state.
  await expect(page.locator(".detail-heading .detail-status")).toContainText(
    "Working",
  );
  await expect(queue).not.toContainText("Synthetic native outcome unknown");
  await expect(queue.getByRole("button", { name: "Continue" })).toBeDisabled();
  await request.post("/fixture/change", {
    data: {
      inspection: { accepted: true, settled: false, turnId: "recovered-turn" },
    },
  });
  await expect(queue).toContainText("Processing…", { timeout: 15000 });
  await expect(page.locator(".detail-heading .detail-status")).toContainText(
    "Working",
  );
  await expect(queue.getByRole("button", { name: "Continue" })).toBeDisabled();
  await request.post("/fixture/change", {
    data: {
      inspection: {
        accepted: true,
        settled: true,
        completed: true,
        turnId: "recovered-turn",
      },
      sendMode: "accepted",
    },
  });
  // Local Codex requires an explicit Continue after inspection, even when
  // native evidence confirms the previous follow-up completed.
  await expect(queue.getByRole("button", { name: "Continue" })).toBeEnabled({
    timeout: 15000,
  });
  expect(
    (await (await request.get("/fixture/info")).json()).inputs.filter(
      (item: { text: string }) => item.text === "Next follow-up",
    ),
  ).toHaveLength(0);
  await queue.getByRole("button", { name: "Continue" }).click();
  await expect
    .poll(async () => {
      const info = await (await request.get("/fixture/info")).json();
      return info.inputs.filter(
        (item: { text: string }) => item.text === "Next follow-up",
      ).length;
    })
    .toBe(1);
  const info = await (await request.get("/fixture/info")).json();
  expect(
    info.inputs.filter(
      (item: { text: string }) => item.text === "Uncertain follow-up",
    ),
  ).toHaveLength(1);
});

test("a settled follow-up that needs Continue keeps a neutral paused heading", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Unconfirmed original");
  await input.press("Tab");
  await input.fill("Waiting next");
  await input.press("Tab");
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(queue).toContainText("Waiting next");
  await request.post("/fixture/change", {
    data: { sendMode: "uncertain", complete: "completed" },
  });
  await expect(queue).toContainText("Sending…");
  await request.post("/fixture/change", {
    data: {
      inspection: {
        accepted: true,
        settled: true,
        completed: false,
        turnId: "recovered-turn",
      },
    },
  });
  await expect(queue).not.toContainText("Unconfirmed original", {
    timeout: 15000,
  });
  await expect(queue).toContainText("Waiting next");
  await expect(page.locator(".detail-heading .detail-status")).toContainText(
    "Queue paused",
  );
  await expect(queue.getByRole("button", { name: "Continue" })).toBeEnabled();
});

test("a separate execution error remains visible while a queued message is unconfirmed", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  await page
    .locator(".session-open")
    .filter({ hasText: "Streaming voice input" })
    .first()
    .click();
  await page
    .getByRole("textbox", { name: "Message Orc", exact: true })
    .fill("Unconfirmed message");
  await page
    .getByRole("textbox", { name: "Message Orc", exact: true })
    .press("Tab");
  await request.post("/fixture/change", {
    data: { sendMode: "uncertain", complete: "completed" },
  });
  await expect(
    page.getByRole("region", { name: "Queued messages" }),
  ).toContainText("Sending…");
  await request.post("/fixture/change", {
    data: {
      execution: {
        event: {
          type: "error",
          willRetry: false,
          errorKind: "error",
          error: "Synthetic execution failure",
        },
      },
    },
  });
  const feedback = page.locator(".detail-heading .execution-feedback");
  await expect(feedback).toContainText("Working");
  await feedback.click();
  await expect(page.locator(".execution-reason")).toContainText(
    "Synthetic execution failure",
  );
});

test("two independent queue replicas catch up after disconnect and reload without resending", async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  await request.post("/fixture/reset", { data: { mode: "queue-recovery" } });
  const second = await browser.newContext({ baseURL, serviceWorkers: "block" });
  try {
    let pause = false;
    let blocked = false;
    let overlap = false;
    const cursors: number[] = [];
    await second.route("**/api/queue-sync?*", async (route) => {
      const url = new URL(route.request().url());
      const after = Number(url.searchParams.get("after"));
      if (pause && after > 0) {
        blocked = true;
        return route.abort();
      }
      cursors.push(after);
      // Replay the last committed event as the prefix of the catch-up page.
      if (blocked && !overlap && after > 0) {
        overlap = true;
        url.searchParams.set("after", String(after - 1));
        url.searchParams.set("wait", "0");
        return route.continue({ url: url.href });
      }
      return route.continue();
    });
    const reader = await second.newPage();
    for (const tab of [page, reader]) {
      await tab.goto("/");
      await tab
        .getByRole("button", { name: "Open Streaming voice input Orc" })
        .click();
    }
    const input = page.getByRole("textbox", {
      name: "Message Orc",
      exact: true,
    });
    const queue = reader.getByRole("region", { name: "Queued messages" });
    await input.fill("First replicated entry");
    await input.press("Tab");
    await expect(queue).toContainText("First replicated entry");
    pause = true;
    await input.fill("Boundary entry");
    await input.press("Tab");
    await expect.poll(() => blocked).toBe(true);
    await input.fill("Second replicated entry");
    await input.press("Tab");
    await expect(input).toHaveValue("");
    await expect(queue).toContainText("First replicated entry");
    await expect(queue).not.toContainText("Second replicated entry");
    pause = false;
    await expect(queue).toContainText("Second replicated entry", {
      timeout: 15000,
    });
    await expect(queue).not.toContainText("Completed old follow-up");
    await expect(
      page.getByRole("region", { name: "Queued messages" }),
    ).not.toContainText("Completed old follow-up");
    expect(overlap).toBe(true);
    cursors.length = 0;
    await reader.reload();
    await expect.poll(() => cursors.some((cursor) => cursor > 0)).toBe(true);
    await expect(queue.locator(".follow-up-item")).toHaveCount(3);
    await expect(queue).toContainText("First replicated entry");
    await request.post("/fixture/change", { data: { complete: "completed" } });
    await expect(queue.locator(".follow-up-item")).toHaveCount(2);
    await expect(queue).toContainText("Second replicated entry");
    const info = await (await request.get("/fixture/info")).json();
    expect(
      info.inputs.filter(
        (i: { text: string }) => i.text === "First replicated entry",
      ),
    ).toHaveLength(1);
    expect(
      info.inputs.filter(
        (i: { text: string }) => i.text === "Second replicated entry",
      ),
    ).toHaveLength(0);
  } finally {
    await second.close();
  }
});

test("expiry hides the queue and reuses its replica while revocation retires it", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const key = "flickgrove/queue-replica";
  const binding = () =>
    page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? "null")?.storeId,
      key,
    );
  let expired = false;
  await page.context().route("**/api/queue-sync?*", (route) => {
    if (!expired) return route.continue();
    return route.fulfill({ status: 401, json: { error: "session_expired" } });
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Open Streaming voice input Orc" })
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  const queue = page.getByRole("region", { name: "Queued messages" });
  await input.fill("Persistent entry");
  await input.press("Tab");
  await expect(
    queue.getByRole("button", { name: "Remove queued message" }),
  ).toBeEnabled();
  const original = await binding();
  expect(original).toBeTruthy();
  expired = true;
  await input.fill("Before expiry");
  await input.press("Tab");
  await expect(input).toHaveCount(0);
  expect(await binding()).toBe(original);
  expired = false;
  await page.reload();
  await expect(queue).toContainText("Persistent entry");
  expect(await binding()).toBe(original);
  await page
    .context()
    .route("**/api/queue-sync?*", (route) =>
      route.fulfill({ status: 401, json: { error: "session_revoked" } }),
    );
  await input.fill("Before revocation");
  await input.press("Tab");
  await expect(input).toHaveCount(0);
  await expect.poll(binding).toBeUndefined();
  await expectReplicaRemoved(page, original);
});

async function expectReplicaRemoved(page: Page, storeId: string) {
  await expect
    .poll(
      () =>
        page.evaluate(async (id) => {
          const root = await navigator.storage.getDirectory();
          const dir = root as FileSystemDirectoryHandle & {
            keys(): AsyncIterable<string>;
          };
          for await (const name of dir.keys())
            if (name.startsWith("livestore-" + id + "@")) return true;
          return false;
        }, storeId),
      { timeout: 15000 },
    )
    .toBe(false);
}

test("explicit sign-out hides the replica in a second tab and releases the stored queue", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const context = page.context();
  await context.route("**/api/auth/sign-out", (route) =>
    route.fulfill({ status: 200, json: { success: true } }),
  );
  await page.goto("/");
  const second = await context.newPage();
  await second.goto("/");
  for (const tab of [page, second])
    await tab
      .getByRole("button", { name: "Open Streaming voice input Orc" })
      .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Shared across tabs");
  await input.press("Tab");
  const queue = second.getByRole("region", { name: "Queued messages" });
  await expect(queue).toContainText("Shared across tabs");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Sign out?" })
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(input).toHaveCount(0);
  await expect(queue).toHaveCount(0);
  expect(
    await second.evaluate(() =>
      localStorage.getItem("flickgrove/queue-replica"),
    ),
  ).toBeNull();
});

test("account switch isolates an old replica even when its first cleanup fails", async ({
  page,
  request,
  baseURL,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Open Streaming voice input Orc" })
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Already queued");
  await input.press("Tab");
  await expect(
    page.getByRole("button", { name: "Remove queued message" }),
  ).toBeEnabled();
  const readScope = () =>
    page.evaluate(() =>
      JSON.parse(localStorage.getItem("flickgrove/queue-replica") ?? "null"),
    );
  const old = await readScope();
  expect(old.userId).toBe("fixture-user");
  const unowned = await page.evaluate((instanceId) => {
    const prefix = `flickgrove/${location.origin}/follow-up/${encodeURIComponent(instanceId + ":orc")}/`;
    localStorage.setItem(
      `flickgrove/${location.origin}/user/fixture-user/composer/${instanceId}:orc`,
      "Other account draft",
    );
    const records = [
      {
        id: "rejected",
        userId: "fixture-user",
        text: "Rejected by instance",
        error: "Not accepted",
        attachmentIds: [],
      },
      { id: "unattributed", text: "Unattributed draft", attachmentIds: [] },
      {
        id: "other-owner",
        userId: "fixture-user",
        text: "Other account draft",
        attachmentIds: [],
      },
    ];
    return records.map((item) => {
      const key = prefix + item.id;
      const value = JSON.stringify(item);
      localStorage.setItem(key, value);
      return { key, value };
    });
  }, old.instanceId);
  await page.addInitScript(() => {
    const remove = FileSystemDirectoryHandle.prototype.removeEntry;
    FileSystemDirectoryHandle.prototype.removeEntry = async function (
      name,
      options,
    ) {
      if (
        name.startsWith("livestore-grove-queue-") &&
        !sessionStorage.getItem("cleanup-tried")
      ) {
        sessionStorage.setItem("cleanup-tried", name);
        throw new DOMException("fixture lock", "InvalidStateError");
      }
      return remove.call(this, name, options);
    };
  });
  await page
    .context()
    .addCookies([{ name: "fixture-alt", value: "true", url: baseURL! }]);
  await page.reload();
  await expect
    .poll(async () => (await readScope())?.userId)
    .toBe("fixture-alt");
  expect((await readScope()).storeId).not.toBe(old.storeId);
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem("cleanup-tried")))
    .toContain(old.storeId);
  await expect
    .poll(
      () =>
        page.evaluate(
          (id) => localStorage.getItem("flickgrove/retired-queue/" + id),
          old.storeId,
        ),
      { timeout: 15000 },
    )
    .toBeNull();
  for (const { key, value } of unowned) {
    expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBe(
      value,
    );
  }
  // Both fixture users have independent access to the same conversation.
  await expect(
    page
      .getByRole("region", { name: "Queued messages" })
      .locator(".follow-up-item"),
  ).toHaveCount(1);

  await expect(input).toHaveValue("");
  await page.context().clearCookies();
  await page.reload();
  await expect(input).toHaveValue("Other account draft");
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(queue).toContainText("Rejected by instance");
  await expect(queue).toContainText("Other account draft");
  await expect(queue).not.toContainText("Unattributed draft");
});

test("lookup receipt bridges stalled pulls and a remount without Processing or replay", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const gate = await holdQueueResponse(page);
  let blocked = false,
    resume = false;
  await page.context().route("**/api/queue-sync?*", (route) => {
    if (!resume && (blocked || route.request().url().includes("wait=1"))) {
      blocked = true;
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Open Streaming voice input Orc" })
    .click();
  await expect.poll(() => blocked).toBe(true);
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  const row = page
    .locator(".follow-up-item")
    .filter({ hasText: "Receipt bridge" });
  await input.fill("Receipt bridge");
  await input.press("Tab");
  await expect.poll(gate.held).toBe(true);
  await expect.poll(gate.lookupCount).toBeGreaterThan(0);
  await expect(input).toHaveValue("");
  await expect(row).toHaveCount(1);
  await expect(row).not.toContainText("Processing");
  await gate.release();
  await page.reload();
  await expect(row).toHaveCount(1);
  await expect(row).not.toContainText("Processing");
  resume = true;
  await expect(
    row.getByRole("button", { name: "Remove queued message" }),
  ).toBeEnabled({ timeout: 15000 });
  await expect(row).toHaveCount(1);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          Object.keys(localStorage).filter((k) => k.includes("/follow-up/"))
            .length,
      ),
    )
    .toBe(0);
  const info = await (await request.get("/fixture/info")).json();
  const detail = await (
    await request.get(
      `/fixture/agents/${encodeURIComponent(info.hub + ":orc")}`,
    )
  ).json();
  expect(info.enqueueCount).toBe(1);
  expect(detail.followUps).toHaveLength(1);
});

test("Chord revocation retires the binding before a delayed queue pull returns", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const hold = Promise.withResolvers<void>();
  let waiting = false;
  await page.context().route("**/api/queue-sync?*", async (route) => {
    if (!route.request().url().includes("wait=1")) return route.continue();
    waiting = true;
    await hold.promise;
    await route
      .fulfill({ status: 401, json: { error: "session_revoked" } })
      .catch(() => {});
  });
  try {
    await page.goto("/");
    await page
      .getByRole("button", { name: "Open Streaming voice input Orc" })
      .click();
    await expect.poll(() => waiting).toBe(true);
    const binding = () =>
      page.evaluate(() => localStorage.getItem("flickgrove/queue-replica"));
    expect(await binding()).toBeTruthy();
    await request.post("/fixture/change", { data: { revokeChord: true } });
    await expect(page.locator(".composer")).toHaveCount(0);
    await expect.poll(binding).toBeNull();
  } finally {
    hold.resolve();
  }
});

test("a delayed disconnect check cannot sign out a subsequent login", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  await page.goto("/");
  const open = page.getByRole("button", {
    name: "Open Streaming voice input Orc",
  });
  await open.click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  const delayed = Promise.withResolvers<void>();
  let held = false;
  await page.route("**/api/auth/status", async (route) => {
    if (held) return route.continue();
    held = true;
    await delayed.promise;
    await route.fulfill({ json: { state: "signed_out" } });
  });
  try {
    await request.post("/fixture/change", { data: { outage: true } });
    await expect.poll(() => held).toBe(true);
    await request.post("/fixture/change", { data: { outage: false } });
    await expect(
      page.getByRole("button", { name: "Stop Orc", exact: true }),
    ).toBeEnabled();
    await request.post("/fixture/change", { data: { revokeChord: true } });
    await fixtureLogin(page);
    await expect(input).toBeVisible();
    const returned = page.waitForResponse("**/api/auth/status");
    delayed.resolve();
    await (await returned).finished();
    await input.fill("Still signed in");
    await expect(input).toHaveValue("Still signed in");
  } finally {
    delayed.resolve();
  }
});
async function fixtureLogin(page: Page) {
  const login = page.getByRole("button", { name: "Sign in with passkey" });
  await expect(login).toBeVisible();
  await page.route("**/api/auth/passkey/generate-authenticate-options", (r) =>
    r.fulfill({ json: { challenge: "dGVzdA" } }),
  );
  await page.route("**/api/auth/passkey/verify-authentication", (r) =>
    r.fulfill({ json: { success: true } }),
  );
  await page.evaluate(() => {
    const bytes = new Uint8Array([1]).buffer;
    Object.defineProperty(navigator.credentials, "get", {
      value: async () => ({
        id: "fixture",
        type: "public-key",
        rawId: bytes,
        getClientExtensionResults: () => ({}),
        response: {
          clientDataJSON: bytes,
          authenticatorData: bytes,
          signature: bytes,
        },
      }),
    });
  });
  await login.click();
}

test("a receipt across tabs unlocks both composers without replacing edits", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset", { data: { mode: "working" } });
  const gate = await holdQueueResponse(page);
  await gate.pauseLookups();
  await page.goto("/");
  await page
    .getByRole("button", { name: "Open Streaming voice input Orc" })
    .click();
  const input = (tab: Page) =>
    tab.getByRole("textbox", { name: "Message Orc", exact: true });
  const queue = (tab: Page) =>
    tab.getByRole("button", { name: "Queue for next turn" });
  await input(page).fill("Shared receipt");
  await input(page).press("Tab");
  await expect.poll(gate.held).toBe(true);
  const second = await page.context().newPage();
  await second.goto("/");
  await input(second).fill("New edit");
  await expect(queue(second)).toBeDisabled();
  await expect.poll(gate.lookupCount).toBeGreaterThanOrEqual(2);
  await gate.release();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage).some((key) => key.includes("/follow-up/")),
      ),
    )
    .toBe(false);
  await gate.releaseLookups();
  await input(page).fill("Another draft");
  await expect(queue(page)).toBeEnabled();
  await expect(queue(second)).toBeEnabled();
  await expect(input(second)).toHaveValue("New edit");
  expect((await (await request.get("/fixture/info")).json()).enqueueCount).toBe(
    1,
  );
  await queue(second).click();
  await expect(input(second)).toHaveValue("");
  for (const tab of [page, second])
    await expect(tab.locator(".follow-up-item")).toHaveCount(2);
  expect((await (await request.get("/fixture/info")).json()).enqueueCount).toBe(
    2,
  );
});

for (const loginFirst of [false, true])
  test(`late logout retires its original replica with re-login first = ${loginFirst}`, async ({
    page,
    request,
  }) => {
    await request.post("/fixture/reset", { data: { mode: "working" } });
    const logout = Promise.withResolvers<void>(),
      pull = Promise.withResolvers<void>();
    let waiting = false,
      held = false;
    await page.context().route("**/api/queue-sync?*", async (route) => {
      if (waiting || !route.request().url().includes("wait=1"))
        return route.continue();
      waiting = true;
      await pull.promise;
      await route.fulfill({
        status: 401,
        json: { error: "authentication_required" },
      });
    });
    await page.route("**/api/auth/sign-out", async (route) => {
      held = true;
      await logout.promise;
      await route.fulfill({ json: { success: true } });
    });
    const store = () =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("flickgrove/queue-replica") ?? "null")
            ?.storeId,
      );
    try {
      await page.goto("/");
      await page
        .getByRole("button", { name: "Open Streaming voice input Orc" })
        .click();
      await expect.poll(() => waiting).toBe(true);
      const old = await store();
      expect(old).toBeTruthy();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Sign out", exact: true })
        .click();
      await expect.poll(() => held).toBe(true);
      await request.post("/fixture/change", { data: { outage: true } });
      pull.resolve();
      await expect(page.locator(".auth-panel")).toBeVisible();
      await request.post("/fixture/change", { data: { outage: false } });
      let fresh: string | undefined;
      if (loginFirst) {
        await fixtureLogin(page);
        await expect.poll(store).not.toBe(old);
        await expect.poll(store).toBeTruthy();
        fresh = await store();
        await expect(page.locator(".composer")).toBeVisible();
      }
      const returned = page.waitForResponse("**/api/auth/sign-out");
      logout.resolve();
      await (await returned).finished();
      await expect.poll(store).not.toBe(old);
      if (loginFirst) {
        await expect(page.locator(".composer")).toBeVisible();
        expect(await store()).toBe(fresh);
      } else expect(await store()).toBeUndefined();
      await expectReplicaRemoved(page, old);
    } finally {
      logout.resolve();
      pull.resolve();
    }
  });
