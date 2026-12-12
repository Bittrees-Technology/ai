import { test, expect, type Page, type Route } from "@playwright/test";
const first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const tasks = [first, second].map((id, index) => ({
  id,
  revision: 1,
  status: "completed",
  input: {
    prompt: index ? "Second synthetic task" : "First synthetic task",
    modelProfileId: "test",
  },
  result: { text: "Synthetic result" },
}));
const run = (model: string) => ({
  items: [{ id: model, outcome: "completed", model: { profile: { model } } }],
});
async function deliver(page: Page, route: Route, body: unknown, status = 200) {
  const response = page.waitForResponse(
    (response) => response.url() === route.request().url(),
  );
  await route.fulfill({ status, json: body });
  await (await response).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}
async function fixture(
  page: Page,
  intercept?: (route: Route, path: string) => Promise<boolean>,
) {
  const calls: string[] = [],
    errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.log("Workspace browser error:", error.message);
  });
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!(path.startsWith("/v1/") || path === "/pair" || path === "/logout"))
      return route.continue();
    calls.push(path);
    if (await intercept?.(route, path)) return;
    let body: unknown = {};
    if (path === "/v1/requests") body = { items: tasks };
    else if (path === "/v1/profiles")
      body = { items: [{ id: "test", model: "synthetic:local" }] };
    else if (path === "/v1/imports" || path === "/v1/inboxes")
      body = { items: [] };
    else if (path === "/v1/memories") body = { items: [] };
    else if (path === "/v1/device")
      body = {
        sampledAt: new Date().toISOString(),
        platform: "darwin",
        architecture: "arm64",
        logicalProcessors: 12,
        memory: {
          totalBytes: 24 * 1024 ** 3,
          freeBytes: 8 * 1024 ** 3,
          companionBytes: 100 * 1024 ** 2,
        },
        diskFreeBytes: 100 * 1024 ** 3,
        limits: {
          importFileBytes: 8 * 1024 ** 3,
          importTotalBytes: 12 * 1024 ** 3,
          importMemoryBytes: 12 * 1024 ** 3,
          parallelGenerations: 1,
        },
      };
    else if (path === "/v1/recovery-copies")
      body = { items: [], nextCursor: null };
    else if (path === "/v1/models")
      body = { items: [{ name: "synthetic:local" }] };
    else if (path.endsWith("/runs"))
      body = run(path.includes(first) ? "First model" : "Second model");
    await route.fulfill({ json: body });
  });
  await page.goto("/?workspace");
  try {
    await expect(
      page.getByRole("button", { name: "Lock workspace" }),
    ).toBeVisible();
    await expect(
      page
        .locator(".queue")
        .getByRole("button", { name: /First synthetic task/ }),
    ).toBeVisible();
  } catch (error) {
    console.log(
      "Workspace startup diagnostics:",
      JSON.stringify({
        calls,
        errors,
        visible: await page.locator("body").innerText(),
      }),
    );
    throw error;
  }
  return calls;
}
async function select(page: Page, name: "First" | "Second") {
  await page
    .locator(".queue")
    .getByRole("button", { name: new RegExp(name + " synthetic task") })
    .click();
}

test("dashboard binds run history to the selected task and conceals delayed successes and errors", async ({
  page,
}) => {
  let held: Route | undefined,
    hold = false;
  await fixture(page, async (route, path) => {
    if (hold && path.endsWith("/runs")) {
      held = route;
      return true;
    }
    return false;
  });
  await select(page, "First");
  await expect(page.getByRole("region", { name: "Run history" })).toContainText(
    "First model",
  );
  hold = true;
  await select(page, "Second");
  await expect.poll(() => !!held).toBe(true);
  await expect(page.getByRole("region", { name: "Run history" })).toContainText(
    "Loading run history",
  );
  await expect(
    page.getByRole("region", { name: "Run history" }),
  ).not.toContainText("First model");
  const old = held!;
  held = undefined;
  hold = false;
  await select(page, "First");
  await expect(page.getByRole("region", { name: "Run history" })).toContainText(
    "First model",
  );
  await deliver(page, old, run("Second model"));
  await expect(
    page.getByRole("region", { name: "Run history" }),
  ).not.toContainText("Second model");
  hold = true;
  await select(page, "Second");
  await expect.poll(() => !!held).toBe(true);
  const stale = held!;
  hold = false;
  await select(page, "First");
  await expect(page.getByRole("region", { name: "Run history" })).toContainText(
    "First model",
  );
  await deliver(page, stale, { error: "UNAUTHORIZED" }, 401);
  // Force a subsequent real dashboard navigation after consuming the old denial.
  await page.getByRole("button", { name: "Models", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Choose your local model" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("dashboard reports unavailable history and allows an explicit refresh", async ({
  page,
}) => {
  let unavailable = true;
  const calls = await fixture(page, async (route, path) => {
    if (unavailable && path.endsWith("/runs")) {
      await route.fulfill({
        status: 503,
        json: { error: "LOCAL_UNAVAILABLE" },
      });
      return true;
    }
    return false;
  });
  await select(page, "First");
  await expect(page.getByRole("region", { name: "Run history" })).toContainText(
    "Run history is unavailable",
  );
  expect(calls.filter((path) => path.endsWith("/runs"))).toHaveLength(1);
  unavailable = false;
  await page.getByRole("button", { name: "Refresh run history" }).click();
  await expect(page.getByRole("region", { name: "Run history" })).toContainText(
    "First model",
  );
});

test("locking fences delayed model-profile continuation across a fresh pairing", async ({
  page,
}) => {
  let held: Route | undefined;
  const calls = await fixture(page, async (route, path) => {
    if (path === "/v1/profiles" && route.request().method() === "POST") {
      held = route;
      return true;
    }
    return false;
  });
  await page.getByRole("button", { name: "Models", exact: true }).click();
  await expect(page.getByLabel("Installed model", { exact: true })).toHaveValue(
    "synthetic:local",
  );
  await page
    .getByRole("button", { name: "Create profile and use by default" })
    .click();
  await expect.poll(() => !!held).toBe(true);
  await page.getByRole("button", { name: "Lock workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "Connect to this Mac" }),
  ).toBeVisible();
  await page.getByLabel("Pairing code").fill("synthetic-new-pairing");
  await page.getByRole("button", { name: "Open workspace" }).click();
  await expect(
    page.getByRole("button", { name: "Lock workspace" }),
  ).toBeVisible();
  await deliver(page, held!, { id: "old-profile" });
  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(
    page
      .locator(".queue")
      .getByRole("button", { name: /First synthetic task/ }),
  ).toBeVisible();
  expect(calls.filter((path) => path === "/v1/profiles/default")).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("completed task history stays readable at desktop and narrow widths", async ({
  page,
}, info) => {
  await fixture(page);
  await select(page, "First");
  await expect(page.getByRole("region", { name: "Run history" })).toContainText(
    "First model",
  );
  for (const width of [1200, 390]) {
    await page.setViewportSize({ width, height: 950 });
    await page.screenshot({
      path: `test-results/workspace-${info.project.name}-${width}.png`,
      fullPage: true,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    ).toBe(true);
  }
});

test("locking discards a delayed export without starting a download in the new workspace", async ({
  page,
}) => {
  let held: Route | undefined,
    downloads = 0;
  page.on("download", () => {
    downloads++;
  });
  await fixture(page, async (route, path) => {
    if (path === "/v1/export") {
      held = route;
      return true;
    }
    return false;
  });
  await page.getByRole("button", { name: "Device", exact: true }).click();
  await page.getByRole("button", { name: "Export my local data" }).click();
  await expect.poll(() => !!held).toBe(true);
  await page.getByRole("button", { name: "Lock workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "Connect to this Mac" }),
  ).toBeVisible();
  await deliver(page, held!, { privateSyntheticText: "Old workspace export" });
  expect(downloads).toBe(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("confirmed deletion discards delayed reads and remounts controls with a usable request scope", async ({
  page,
}) => {
  let held: Route | undefined,
    hold = true,
    deleted = false;
  await fixture(page, async (route, path) => {
    if (path === "/v1/data") {
      deleted = true;
      await route.fulfill({ json: {} });
      return true;
    }
    if (path === "/v1/requests" && deleted) {
      await route.fulfill({ json: { items: [] } });
      return true;
    }
    if (path === "/v1/recovery-copies" && hold) {
      held = route;
      return true;
    }
    return false;
  });
  await page.getByRole("button", { name: "Device", exact: true }).click();
  await page.getByRole("button", { name: "Show saved copies" }).click();
  await expect.poll(() => !!held).toBe(true);
  await page.getByLabel("Type DELETE to confirm").fill("DELETE");
  await page
    .getByRole("button", { name: "Delete local data", exact: true })
    .click();
  await expect(page.getByLabel("Type DELETE to confirm")).toHaveValue("");
  hold = false;
  await deliver(page, held!, { error: "UNAUTHORIZED" }, 401);
  await expect(
    page.getByRole("button", { name: "Lock workspace" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Show saved copies" }).click();
  await expect(
    page.getByText("No retained copies on this page."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(
    page
      .locator(".queue")
      .getByRole("button", { name: /First synthetic task/ }),
  ).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a delayed poll cannot replace a newer task snapshot after an action", async ({
  page,
}) => {
  let held: Route | undefined,
    reads = 0;
  await fixture(page, async (route, path) => {
    if (path !== "/v1/requests" || route.request().method() !== "GET")
      return false;
    reads++;
    if (reads === 2) {
      held = route;
      return true;
    }
    if (reads > 2) {
      await route.fulfill({ json: { items: [tasks[1]] } });
      return true;
    }
    return false;
  });
  await expect.poll(() => !!held).toBe(true);
  await page.getByRole("button", { name: "Models", exact: true }).click();
  await page
    .getByRole("button", { name: "Use by default", exact: true })
    .click();
  await expect.poll(() => reads).toBeGreaterThan(2);
  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(
    page
      .locator(".queue")
      .getByRole("button", { name: /First synthetic task/ }),
  ).toHaveCount(0);
  await deliver(page, held!, { items: tasks });
  await expect(
    page
      .locator(".queue")
      .getByRole("button", { name: /First synthetic task/ }),
  ).toHaveCount(0);
  await expect(
    page
      .locator(".queue")
      .getByRole("button", { name: /Second synthetic task/ }),
  ).toBeVisible();
});

test("workflow tools show progress, recover locally and focus only their first empty or failed result", async ({
  page,
}) => {
  const reads: string[] = [];
  let held: Route | undefined;
  await fixture(page, async (route, path) => {
    if (
      ![
        "/v1/crm-projects",
        "/v1/research/qualification",
        "/v1/research/investors",
      ].includes(path)
    )
      return false;
    reads.push(route.request().method() + " " + path);
    held = route;
    return true;
  });
  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  const chooser = page.getByLabel("Workflow", { exact: true });
  for (const [tool, path, empty] of [
    ["tasks", "/v1/crm-projects", "No projects"],
    ["evidence", "/v1/research/qualification", "No qualification runs"],
    ["discovery", "/v1/research/investors", "No research runs"],
  ] as const) {
    const panel = page.locator("article.crm-dataset-panel");
    const heading = panel.getByRole("heading", { level: 3 });
    const status = panel.locator('[aria-live="polite"]').first();
    const result = { available: true, jobs: [], projects: [] };
    reads.length = 0;
    await chooser.focus();
    await chooser.selectOption(tool);
    await expect(panel).toHaveAttribute("aria-busy", "true");
    await expect(status).toContainText("Loading");
    await expect.poll(() => reads.length).toBe(1);
    await deliver(page, held!, { error: "LOCAL_UNAVAILABLE" }, 503);
    await expect(heading).toBeFocused();
    await expect(status).toContainText("unavailable");
    await panel.getByRole("button", { name: "Retry" }).click();
    await expect.poll(() => reads.length).toBe(2);
    await chooser.focus();
    await deliver(page, held!, result);
    await expect(status).toContainText(empty);
    await expect(chooser).toBeFocused();
    await expect(panel).toHaveAttribute("aria-busy", "false");
    expect(reads).toEqual(["GET " + path, "GET " + path]);
    await chooser.selectOption("");
    await chooser.selectOption(tool);
    await expect.poll(() => reads.length).toBe(3);
    await deliver(page, held!, result);
    await expect(heading).toBeFocused();
  }
});

test("a memory failure leaves task and profile updates, selection and list position intact", async ({
  page,
}) => {
  let failing = false;
  let memoryReads = 0;
  await fixture(page, async (route, path) => {
    if (path === "/v1/memories" && failing) {
      memoryReads++;
      await route.fulfill({
        status: 503,
        json: { error: "LOCAL_UNAVAILABLE" },
      });
    } else if (path === "/v1/requests") {
      const extra = Array.from({ length: 20 }, (_, i) => ({
        ...tasks[0],
        id: String(i),
        input: { prompt: "Extra " + i },
      }));
      await route.fulfill({
        json: {
          items: [
            ...tasks,
            ...extra,
            ...(failing
              ? [{ ...tasks[0], id: "new", input: { prompt: "New arrival" } }]
              : []),
          ],
        },
      });
    } else if (path === "/v1/profiles") {
      await route.fulfill({
        json: {
          items: [
            { id: "test", model: "First" },
            { id: "other", model: failing ? "Updated" : "Second" },
          ],
        },
      });
    } else return false;
    return true;
  });
  await select(page, "Second");
  const profile = page.locator("#task-model-profile");
  await profile.selectOption("other");
  const list = page.locator(".tasklist");
  await list.evaluate((element) => {
    element.scrollTop = 100;
  });
  failing = true;
  const banner = page.locator(".error");
  await expect(banner).toHaveCount(1);
  await expect(list).toContainText("New arrival");
  await expect(profile).toContainText("Updated");
  await expect(profile).toHaveValue("other");
  await expect(
    page
      .locator(".detail")
      .filter({
        has: page.getByRole("heading", { name: "Task detail", exact: true }),
      }),
  ).toContainText("Second synthetic task");
  expect(await list.evaluate((element) => element.scrollTop)).toBe(100);
  await expect(banner.getByRole("button", { name: "Retry" })).toBeVisible();
  await banner.getByRole("button", { name: "Dismiss" }).click();
  const count = memoryReads;
  await expect.poll(() => memoryReads).toBeGreaterThan(count);
  await expect(banner).toHaveCount(0);
});

for (const [code, destination] of [
  ["CONNECTION_REQUIRED", "Connections"],
  ["CONNECTION_EXPIRED", "Connections"],
  ["MODEL_UNAVAILABLE", "Models"],
] as const)
  test(`one ${code} banner opens ${destination}`, async ({ page }) => {
    await fixture(page, async (route, path) => {
      if (path !== "/v1/memories") return false;
      await route.fulfill({ status: 503, json: { error: code } });
      return true;
    });
    const banner = page.locator(".error");
    await expect(banner).toHaveCount(1);
    await banner.getByRole("button", { name: "Open " + destination }).click();
    await expect(page.locator("h1")).toHaveText(destination);
    await expect(banner).toHaveCount(0);
  });

test("dashboard links restore nested views, focus and legacy setup without writes", async ({
  page,
}) => {
  const writes: string[] = [];
  await fixture(page, async (route, path) => {
    if (route.request().method() !== "GET") writes.push(path);
    if (path !== "/v1/workflows/assignments") return false;
    await route.fulfill({ json: { phase: "disabled", assignments: [] } });
    return true;
  });
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const heading = page.locator("h1");
  await expect(page).toHaveURL(/#tasks$/);
  await button("Work activity").click();
  await expect(page).toHaveURL(/#work-activity$/);
  await button("Manage workflows").click();
  await expect(page).toHaveURL(/#workflows$/);
  await page.getByLabel("Workflow", { exact: true }).selectOption("crm");
  await expect(page).toHaveURL(/#crm\/drafts$/);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Draft from selected CRM records" }),
  ).toBeVisible();
  await expect(heading).toBeFocused();
  await button("Connections").click();
  await page.getByRole("link", { name: "Roles", exact: true }).click();
  await expect(page).toHaveURL(/#connections\/roles$/);
  const roles = page.getByRole("heading", { name: "Roles", exact: true });
  await expect(roles).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#connections$/);
  await expect(roles).toBeHidden();
  await page.goForward();
  await expect(roles).toBeVisible();
  await expect(heading).toBeFocused();
  await page.goto("/?workspace&workflow-setup");
  await expect(page).toHaveURL(/#workflows\/setup$/);
  const setup = page.getByRole("heading", {
    name: "Connect this Mac to Workflows",
  });
  await expect(setup).toBeVisible();
  await button("Central workflow status").click();
  await expect(page).toHaveURL(/#workflows\/central$/);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Central workflow status" }),
  ).toBeVisible();
  await expect(setup).toBeHidden();
  expect(writes).toEqual([]);
});

test("agents constrain workflow IDs and announce a pending assignment once", async ({
  page,
}) => {
  let pending: Route | undefined;
  await fixture(page, async (route, path) => {
    if (path === "/v1/agents/bindings") {
      pending = route;
      return true;
    }
    if (path !== "/v1/agents") return false;
    await route.fulfill({
      json: {
        queue: { waiting: [], history: [] },
        profiles: [
          {
            id: first,
            name: "Reviewer",
            role: "",
            methodology: "",
            knowledge: [],
            provider: "local",
            modelProfileId: "test",
          },
        ],
        bindings: [],
        drafts: [],
        openRouter: { enabled: false },
      },
    });
    return true;
  });
  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  await page.getByRole("button", { name: "Task queue & agents" }).click();
  const workflow = page.getByRole("combobox", { name: "Workflow identifier" });
  await expect(workflow).toBeVisible();
  expect(
    await workflow
      .locator("option")
      .evaluateAll((options) =>
        options.map((o) => (o as HTMLOptionElement).value),
      ),
  ).toEqual([
    "",
    "local-tasks",
    "investor-research",
    "crm-project-work",
    "qualification-research",
    "directory-evidence",
    "central-workflows",
    "saved-investor-evidence",
    "recurring-work",
  ]);
  await page.getByLabel("Agent profile").selectOption(first);
  const assign = page.getByRole("button", {
    name: "Assign selected agent to workflow",
  });
  await expect(assign).toBeDisabled();
  await workflow.selectOption("directory-evidence");
  await assign.click();
  await expect.poll(() => !!pending).toBe(true);
  expect(pending!.request().postDataJSON()).toEqual({
    workflow: "directory-evidence",
    profile: first,
  });
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "true");
  await expect(
    page.getByRole("button", { name: "Lock workspace" }),
  ).toBeEnabled();
  const live = page.locator('[aria-live="polite"]');
  await expect(live).toHaveText("Updating task queue and agents…");
  await expect(page.getByRole("status")).toHaveCount(0);
  await pending!.fulfill({ status: 400, json: { error: "INVALID_INPUT" } });
  const alert = page.getByRole("alert");
  await expect(
    alert.getByText("Check your entries and try again.", { exact: true }),
  ).toBeVisible();
  await expect(
    alert.getByRole("button", { name: "Dismiss", exact: true }),
  ).toBeVisible();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  await expect(live).toBeEmpty();
});

test("profile cloud controls keep keys write-only and reset export consent on connection revision", async ({
  page,
}) => {
  const profile = {
    id: first,
    name: "Cloud specialist",
    role: "Review public material",
    methodology: "Use supplied facts",
    knowledge: [],
    provider: "openrouter",
    modelProfileId: "cloud-reference",
  };
  let connection: any;
  const mutations: any[] = [];
  const savedKey = "sk-or-v1-" + "a".repeat(64);
  await fixture(page, async (route, path) => {
    if (path === "/v1/agents") {
      await route.fulfill({
        json: {
          queue: { waiting: [], history: [] },
          profiles: [profile],
          bindings: [],
          drafts: [],
          connections: connection ? [connection] : [],
        },
      });
      return true;
    }
    if (path !== "/v1/agents/connections") return false;
    const body = route.request().postDataJSON();
    mutations.push(body);
    if (route.request().method() === "POST") {
      connection = {
        id: body.id,
        profileId: first,
        status: {
          hasKey: true,
          model: body.model,
          provider: "openrouter",
          maxPricePerMillionUSD: body.maxPricePerMillionUSD,
          enabled: false,
          revision: first,
          lastCheck: null,
        },
      };
    } else {
      connection.status = {
        ...connection.status,
        revision: body.action === "enable" ? second : first,
        enabled: body.action === "enable",
        lastCheck:
          body.action === "check" || body.action === "enable"
            ? { ready: true, checkedAt: Date.now() }
            : null,
      };
    }
    await route.fulfill({ json: connection });
    return true;
  });
  await page.getByRole("button", { name: "Workflows", exact: true }).click();
  await page.getByRole("button", { name: "Task queue & agents" }).click();
  await page.getByLabel("Agent profile", { exact: true }).selectOption(first);
  const panel = page.getByRole("region", {
    name: "Profile OpenRouter connection",
  });
  await expect(panel).toBeVisible();
  await panel.getByLabel("Connection model ID").fill("test/model:free");
  await expect(
    panel.getByLabel("Max price per million tokens (USD)"),
  ).toHaveValue("0");
  await panel.getByLabel(/I consent to this profile/).check();
  await panel.getByLabel("OpenRouter API key").fill(savedKey);
  await panel.getByRole("button", { name: "Save connection securely" }).click();
  await expect(panel.getByLabel("OpenRouter API key")).toHaveValue("");
  await expect(panel).toContainText("Disabled.");
  expect(mutations[0]).toMatchObject({
    profileId: first,
    model: "test/model:free",
    maxPricePerMillionUSD: 0,
    consent: true,
    apiKey: savedKey,
  });
  await panel
    .getByRole("button", { name: "Check access (holds drafts)" })
    .click();
  await panel.getByRole("button", { name: "Enable connection" }).click();
  await expect(panel).toContainText("Enabled.");
  await page.getByLabel("Workflow identifier").selectOption("local-tasks");
  await page
    .getByLabel("Task instructions", { exact: true })
    .fill("Public synthetic draft");
  const disclosure = page.getByText("Information proposed for cloud review", {
    exact: true,
  });
  await disclosure.click();
  await expect(page.getByText(/Exact export text SHA-256:/)).toContainText(
    /[a-f0-9]{64}/,
  );
  const consent = page.getByLabel(/For this cloud draft/);
  await consent.check();
  await expect(
    page.getByRole("button", { name: "Add to queue" }),
  ).toBeEnabled();
  await panel.getByRole("button", { name: "Disable connection" }).click();
  await expect(consent).not.toBeChecked();
  await expect(
    page.getByRole("button", { name: "Add to queue" }),
  ).toBeDisabled();
  await panel
    .getByLabel("OpenRouter API key")
    .fill("sk-or-v1-" + "b".repeat(64));
  await panel.getByRole("button", { name: "Rotate key" }).click();
  await expect(panel.getByLabel("OpenRouter API key")).toHaveValue("");
  await expect(page.locator("body")).not.toContainText(savedKey);
  expect(mutations.map((m) => m.action).filter(Boolean)).toEqual([
    "check",
    "enable",
    "disable",
    "rotate",
  ]);
});
