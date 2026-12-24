import { expect, test } from "@playwright/test";
import { openSidebar } from "./browser-actions";

test("an unselected conversation backfills for hover and offline selection", async ({
  page,
  request,
}) => {
  await request.post("/fixture/reset");
  await request.post("/fixture/cold-reading", { data: {} });
  const before = await (await request.get("/fixture/input-count")).json();
  await page.goto("/");
  await page
    .getByRole("button", { name: "Open Local reports Orc", exact: true })
    .click();
  const input = page.getByRole("textbox", { name: "Message Orc", exact: true });
  await input.fill("Preview must not change this");
  const other = page.getByRole("button", {
    name: "Open Cold reading Orc",
    exact: true,
  });
  const text = "Native history survives empty server memory";
  await other.hover();
  await expect(page.locator(".hover-preview")).toContainText(text);
  await page.mouse.move(900, 400);
  await expect(page.locator(".hover-preview")).toHaveCount(0);
  await expect(input).toHaveValue("Preview must not change this");
  await request.post("/fixture/offline");
  await expect(page.locator(".host-outage")).toBeVisible();
  await other.click();
  await expect(page.locator(".conversation")).toContainText(text);
  await expect(input).toHaveValue("");
  expect(await (await request.get("/fixture/input-count")).json()).toEqual(
    before,
  );
});

for (const width of [1440, 390]) {
  test(`${width} initial sync failure preserves pending text and retries native identities without replay`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await request.post("/fixture/reset");
    const { id, provisional } = await (
      await request.post("/fixture/reading-transition", {
        data: { source: "user" },
      })
    ).json();
    const inputs = async () =>
      (await (await request.get("/fixture/input-count")).json()).inputs;
    const before = await inputs();
    await request.post("/fixture/history-control", { data: { fail: true } });
    await page.addInitScript((id) => {
      const pending = {
        id: "local-pending",
        agentId: id,
        at: 100,
        status: "uncertain",
        text: "Local pending stays readable",
      };
      localStorage.setItem(
        `flickgrove/${location.origin}/outgoing/${encodeURIComponent(id)}/local-pending`,
        JSON.stringify(pending),
      );
    }, id);
    await page.goto("/");
    await openSidebar(page);
    await page
      .getByRole("button", {
        name: "Open First reading transition Orc",
        exact: true,
      })
      .click();
    const input = page.getByRole("textbox", {
      name: "Message Orc",
      exact: true,
    });
    const conversation = page.locator(".conversation");
    await expect(conversation).toContainText("Local pending stays readable");
    await expect(page.locator(".history-controls [role=alert]")).toBeVisible();
    await input.fill("Retain this draft");
    await request.post("/fixture/history-control", { data: { fail: false } });
    await page
      .locator(".history-controls")
      .getByRole("button", { name: "Retry", exact: true })
      .click();
    await expect(page.locator(".history-controls [role=alert]")).toHaveCount(0);
    await input.press("Control+ArrowUp");
    await expect(
      page.locator('[data-message-id="transition-native-0"]'),
    ).toHaveCount(1);
    await expect(
      page.locator(`[data-message-id="${provisional}"]`),
    ).toHaveCount(0);
    await expect(input).toHaveValue("Retain this draft");
    expect(await inputs()).toBe(before);
  });
}
