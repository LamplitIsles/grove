import { openSidebar } from "./browser-actions";
import { expect, test, type Page } from "@playwright/test";
const origin = "http://127.0.0.1:14320";
async function fixture(page: Page, body = {}) {
  return (
    await page.request.post(origin + "/fixture/history", { data: body })
  ).json();
}
async function control(page: Page, body = {}) {
  return (
    await page.request.post(origin + "/fixture/history-control", { data: body })
  ).json();
}
async function choose(page: Page, title: string) {
  const button = page.getByRole("button", {
    name: `Open ${title} Orc`,
    exact: true,
  });
  if (!(await button.isVisible())) await openSidebar(page);
  await button.click();
  await expect(page.locator(".agent-detail")).toHaveAttribute(
    "aria-label",
    title,
  );
}
async function observe(page: Page) {
  await page.evaluate(() => {
    const frames: {
      title: string | null;
      history: string;
      scroll: number;
      busy: boolean;
      bottom: number;
    }[] = [];
    (window as any).historyFrames = frames;
    const sample = () => {
      const detail = document.querySelector(".agent-detail");
      const el = detail?.querySelector(".conversation") as HTMLElement | null;
      if (el)
        frames.push({
          title: detail!.getAttribute("aria-label"),
          history:
            detail!.querySelector(".historical-messages")?.textContent ?? "",
          scroll: el.scrollTop,
          busy: !!document.querySelector(".conversation-loading"),
          bottom: el.scrollHeight - el.scrollTop - el.clientHeight,
        });
      if (frames.length < 60) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}
async function assertFrames(
  page: Page,
  title: string,
  text: string,
  scroll: number,
) {
  await page.waitForTimeout(180);
  const frames = (await page.evaluate(() => (window as any).historyFrames)) as {
    title: string;
    history: string;
    scroll: number;
    busy: boolean;
    bottom: number;
  }[];
  const target = frames.filter((frame) => frame.title === title);
  expect(target.length).toBeGreaterThan(0);
  for (const frame of target) {
    expect(frame.busy).toBe(false);
    expect(frame.history).toContain(text);
    expect(frame.scroll).toBe(scroll);
    expect(frame.bottom).toBeGreaterThan(80);
  }
}
for (const width of [1440, 390])
  test(`${width} cached history and reading position paint together, preserving drafts and live messages`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.request.post(origin + "/fixture/reset");
    const { id } = await fixture(page);
    await page.goto(origin);
    await choose(page, "Historical reports");
    const transcript = page.locator(".conversation");
    await expect(page.locator(".historical-messages")).toContainText(
      "Historical paragraph",
    );
    await expect
      .poll(() =>
        transcript.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBe(0);
    await page
      .getByRole("textbox", { name: "Message Orc" })
      .fill("Historical draft");
    await transcript.evaluate((el) => (el.scrollTop = 30));
    await expect(
      page.getByRole("button", { name: "Jump to bottom" }),
    ).toBeVisible();
    await choose(page, "Local reports");
    await page
      .getByRole("textbox", { name: "Message Orc" })
      .fill("Local draft");
    await observe(page);
    await choose(page, "Historical reports");
    await assertFrames(page, "Historical reports", "Historical paragraph", 30);
    await expect(
      page.getByRole("textbox", { name: "Message Orc" }),
    ).toHaveValue("Historical draft");
    await page.request.post(origin + "/fixture/history-live", { data: { id } });
    expect(await transcript.evaluate((el) => el.scrollTop)).toBe(30);
    await page.screenshot({
      path: `.scratch/flickgrove-switch-flash/${width}-cached-reading.png`,
    });
    await page.getByRole("button", { name: "Jump to bottom" }).click();
    await expect(page.locator(".conversation")).toContainText(
      "Current live response",
    );
  });
test("returning to a previously read bottom does not follow content added while away", async ({
  page,
}) => {
  await page.request.post(origin + "/fixture/reset");
  const { id } = await fixture(page, { count: 40 });
  await page.goto(origin);
  await choose(page, "Historical reports");
  const transcript = page.locator(".conversation");
  await expect(transcript).toContainText("item 39");
  await expect
    .poll(() =>
      transcript.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThan(2);
  const anchor = await transcript.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll<HTMLElement>(".timeline-message")].find(
      (item) => item.getBoundingClientRect().bottom > top,
    )!;
    return {
      id: row.dataset.messageId!,
      offset: row.getBoundingClientRect().top - top,
    };
  });
  await choose(page, "Local reports");
  await page.request.post(origin + "/fixture/history-live", {
    data: { id, text: "New while away ".repeat(250) },
  });
  await choose(page, "Historical reports");
  await expect
    .poll(() =>
      transcript.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeGreaterThan(100);
  await expect
    .poll(() =>
      transcript.evaluate((el, expected) => {
        const row = [
          ...el.querySelectorAll<HTMLElement>(".timeline-message"),
        ].find((item) => item.dataset.messageId === expected.id);
        return row
          ? Math.abs(
              row.getBoundingClientRect().top -
                el.getBoundingClientRect().top -
                expected.offset,
            )
          : Infinity;
      }, anchor),
    )
    .toBeLessThan(3);
});
test("confirmed member reports stay hidden across session switches", async ({
  page,
}) => {
  await page.request.post(origin + "/fixture/reset");
  const { id } = await fixture(page, { count: 5 });
  await page.goto(origin);
  await choose(page, "Historical reports");
  await page.request.post(origin + "/fixture/history-live", {
    data: {
      id,
      text: "First result",
      report: "Worker check\n\nVerified worker details",
    },
  });
  await page.keyboard.press("Meta+ArrowDown");
  await expect(page.locator(".conversation")).toContainText("First result");
  await expect(page.locator(".worker-report")).toHaveCount(0);
  await choose(page, "Local reports");
  await choose(page, "Historical reports");
  await page.keyboard.press("Meta+ArrowDown");
  await expect(page.locator(".conversation")).toContainText("First result");
  await expect(page.locator(".worker-report")).toHaveCount(0);
});
test("unconfirmed member reports stay out of both the timeline and hover preview", async ({
  page,
}) => {
  await page.request.post(origin + "/fixture/reset");
  await page.request.post(origin + "/fixture/reading-transition", {
    data: { unlinked: true, reportText: "Private report details" },
  });
  await page.goto(origin);
  await choose(page, "First reading transition");
  await expect(page.locator(".conversation")).toContainText("Native report 2");
  await expect(page.locator(".worker-report")).toHaveCount(0);
  await choose(page, "Local reports");
  await page
    .getByRole("button", {
      name: "Open First reading transition Orc",
      exact: true,
    })
    .hover();
  await expect(page.locator(".hover-preview")).toContainText("Native report 2");
  await expect(page.locator(".hover-preview")).not.toContainText(
    "Private report details",
  );
});
test("a same-ID native correction above the reader retains the visible anchor", async ({
  page,
}) => {
  await page.request.post(origin + "/fixture/reset");
  const { id } = await fixture(page, { count: 5 });
  await page.goto(origin);
  await choose(page, "Historical reports");
  await page.request.post(origin + "/fixture/history-live", {
    data: { id, text: "Initial reply" },
  });
  await expect(page.locator(".conversation")).toContainText("Initial reply");
  await page.request.post(origin + "/fixture/history-live", {
    data: { id, text: "Reading point. ".repeat(400) },
  });
  const anchor = page.locator('[data-message-id^="live-item-"]');
  await expect(anchor).toBeAttached();
  await anchor.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const top = await anchor.evaluate((el) => el.getBoundingClientRect().top);
  await page.request.post(origin + "/fixture/history-live", {
    data: { id, stream: true, text: "Corrected reply. ".repeat(40) },
  });
  await expect(page.locator('[data-message-id="live-item"]')).toContainText(
    "Corrected reply.",
  );
  await expect
    .poll(async () =>
      Math.abs(
        (await anchor.evaluate((el) => el.getBoundingClientRect().top)) - top,
      ),
    )
    .toBeLessThan(4);
  await uniqueVisibleMessages(page);
});
test("earlier reading and its anchor survive a switch and a failed native refresh", async ({
  page,
}) => {
  await page.request.post(origin + "/fixture/reset");
  await fixture(page, { count: 75 });
  await page.goto(origin);
  await choose(page, "Historical reports");
  const history = page.locator(".historical-messages");
  await expect(history).toContainText("item 74");
  await page.keyboard.press("Control+ArrowUp");
  await expect(history).toContainText("item 0");
  await page.locator(".conversation").evaluate((el) => (el.scrollTop = 50));
  await expect(
    page.getByRole("button", { name: "Jump to bottom" }),
  ).toBeVisible();
  await choose(page, "Local reports");
  await observe(page);
  await choose(page, "Historical reports");
  await assertFrames(page, "Historical reports", "item 0", 50);
  await choose(page, "Local reports");
  await control(page, { fail: true });
  await choose(page, "Historical reports");
  await expect(history.getByRole("alert")).toHaveText(
    "Could not load conversation history.",
  );
  await expect(history).toContainText("item 0");
  await control(page, { fail: false });
  await history.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(history.getByRole("alert")).toHaveCount(0);
  await expect(history).toContainText("item 0");
});
async function uniqueVisibleMessages(page: Page) {
  const ids = await page
    .locator("[data-message-id]")
    .evaluateAll((elements) =>
      elements.map((el) => el.getAttribute("data-message-id")),
    );
  expect(new Set(ids).size).toBe(ids.length);
}
test("local history is deduplicated across rapid switches and isolated from another local conversation", async ({
  page,
}) => {
  await page.request.post(origin + "/fixture/reset");
  await fixture(page, { count: 75 });
  await fixture(page, { title: "Remote history", count: 35 });
  await page.goto(origin);
  await choose(page, "Local reports");
  await control(page, { delay: 350 });
  await choose(page, "Historical reports");

  await expect(page.locator(".conversation")).toContainText(
    "Historical reports item 74",
  );
  await choose(page, "Remote history");

  await expect(page.locator(".historical-messages")).toContainText(
    "Remote history item 34",
  );
  await choose(page, "Historical reports");
  await expect(page.locator(".conversation")).toContainText(
    "Historical reports item 74",
  );
  await uniqueVisibleMessages(page);
  await expect(page.locator(".conversation")).not.toContainText(
    "Remote history item",
  );
  await choose(page, "Remote history");
  await expect(page.locator(".historical-messages")).toContainText(
    "Remote history item 34",
  );
  await expect
    .poll(() =>
      page
        .locator(".conversation")
        .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBe(0);
  await page.locator(".conversation").evaluate((el) => {
    el.scrollTop = 20;
  });
  await expect(
    page.getByRole("button", { name: "Jump to bottom" }),
  ).toBeVisible();
  await control(page, { delay: 0 });
  await expect(page.locator(".conversation")).not.toContainText(
    "Historical reports item",
  );
  await uniqueVisibleMessages(page);
  expect(
    await page.locator(".conversation").evaluate((el) => el.scrollTop),
  ).toBe(20);

  await choose(page, "Historical reports");
  await expect(page.locator(".historical-messages")).toContainText(
    "Historical reports item 74",
  );
  await uniqueVisibleMessages(page);
  await page.request.post(origin + "/fixture/offline");
  await choose(page, "Remote history");
  await expect(page.locator(".conversation .host-outage")).toBeVisible();
  await expect(page.locator(".historical-messages")).toContainText(
    "Remote history item",
  );
  await expect(page.locator(".conversation")).not.toContainText(
    "Historical reports item",
  );
  expect(
    await page.locator(".conversation").evaluate((el) => el.scrollTop),
  ).toBe(20);
});

test("offline reading survives a revisit and reconnection", async ({
  page,
}) => {
  await page.request.post(origin + "/fixture/reset");
  await fixture(page, { count: 75 });
  await page.goto(origin);
  await choose(page, "Local reports");
  const other = page.getByRole("button", {
    name: "Open Historical reports Orc",
    exact: true,
  });
  await other.hover();
  await expect(page.locator(".hover-preview")).toContainText("item 74");
  await page.mouse.move(900, 400);
  await page.request.post(origin + "/fixture/offline");
  await expect(page.locator(".host-outage")).toBeVisible();
  await choose(page, "Historical reports");
  const history = page.locator(".historical-messages");
  await expect(history).toContainText("item 74");
  await page.keyboard.press("Control+ArrowUp");
  await expect(history).toContainText("item 0");
  const transcript = page.locator(".conversation");
  await transcript.evaluate((el) => (el.scrollTop = 250));
  await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBe(250);
  await choose(page, "Local reports");
  await choose(page, "Historical reports");
  await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBe(250);
  await page.request.post(origin + "/fixture/online");
  await expect(page.locator(".host-outage")).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "Message Orc", exact: true }),
  ).toBeEnabled();
  await expect(history).toContainText("item 0");
});
