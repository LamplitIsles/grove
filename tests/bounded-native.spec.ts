import { expect, test } from "@playwright/test";
import { openSidebar } from "./browser-actions";
const origin = "http://127.0.0.1:14320";
for (const width of [1440, 390]) {
  test(`${width} synchronized native history preserves large bodies and catches reconnect arrivals`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.request.post(origin + "/fixture/reset");
    const text = "Long original paragraph. ".repeat(2200);
    const messages = Array.from({ length: 111 }, (_, i) => ({
      id: `bounded-${i}`,
      role: "assistant",
      turnId: "one-turn",
      text:
        i === 110
          ? "Latest readable result"
          : i === 109
            ? "Huge original beginning.\n\n" +
              text.repeat(22) +
              "\n\nHuge original ending."
            : `Original item ${i}\n\n${text}`,
      at: 1000 + i,
    }));
    const { id } = await (
      await page.request.post(origin + "/fixture/history", {
        data: { title: "Bounded reading", messages },
      })
    ).json();
    const reads: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/read/")) reads.push(r.url());
    });
    await page.goto(origin);
    await openSidebar(page);
    await page
      .getByRole("button", { name: "Open Bounded reading Orc" })
      .click();
    await expect(page.locator(".conversation")).toContainText(
      "Latest readable result",
    );
    await page
      .getByRole("textbox", { name: "Message Orc" })
      .fill("Draft stays available");
    await expect(
      page.getByRole("button", { name: "Send message" }),
    ).toBeEnabled();
    const conversation = page.locator(".conversation");
    await expect(page.locator('[data-message-id="bounded-109"]')).toContainText(
      "Huge original ending.",
      { timeout: 15000 },
    );
    // Earlier batches may arrive while we are reading the newest page.
    await expect
      .poll(
        async () => {
          await page.keyboard.press("Control+ArrowUp");
          return conversation.locator('[data-message-id="bounded-0"]').count();
        },
        { timeout: 15000 },
      )
      .toBe(1);
    await expect(
      conversation.locator('[data-message-id="bounded-0"]'),
    ).toContainText("Original item 0");
    expect(reads.some((url) => /\/(messages|body)\?/.test(url))).toBe(false);
    await page.getByRole("button", { name: "Jump to bottom" }).click();
    await page.request.post(origin + "/fixture/history-live", {
      data: {
        id,
        report: "Native report body.\n\nIdentical report details.",
        text: "Report request complete",
      },
    });
    await conversation.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(page.locator(".worker-report")).toHaveCount(0);
    await page.screenshot({
      path: `.scratch/bounded-native-conversation/${width}-native-card.png`,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.request.post(origin + "/fixture/offline");
    await expect(page.locator(".conversation .host-outage")).toBeVisible();
    await page.request.post(origin + "/fixture/history-live", {
      data: {
        id,
        text: "Arrived during disconnection",
        input: "Offline native input",
      },
    });
    await page.request.post(origin + "/fixture/online");
    await expect
      .poll(
        async () => {
          await page.keyboard.press("Meta+ArrowDown");
          return conversation
            .getByText("Arrived during disconnection", { exact: true })
            .isVisible();
        },
        { timeout: 15000 },
      )
      .toBe(true);
    await expect(
      page.getByRole("button", { name: "Send message" }),
    ).toBeEnabled();
    expect(
      await conversation.locator('[data-message-id^="live-item"]').count(),
    ).toBeLessThanOrEqual(2);
  });
}
