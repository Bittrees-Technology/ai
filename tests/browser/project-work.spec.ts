import { test, expect } from "@playwright/test";
test("project work uses explicit project/model choices and confirms automatic task saves", async ({
  page,
}) => {
  let submitted: any = null;
  const jobs: any[] = [];
  await page.route("**/v1/crm-projects**", async (route) => {
    if (route.request().url().endsWith("/tasks")) {
      await route.fulfill({
        json: { tasks: [], checkedAt: new Date().toISOString() },
      });
      return;
    }
    if (route.request().url().endsWith("/start")) {
      submitted = route.request().postDataJSON();
      jobs.push({
        id: "test",
        state: "complete",
        input: submitted,
        completed: 2,
        receipts: [],
      });
    }
    await route.fulfill({
      json: {
        available: true,
        projects: [
          { id: "project", name: "Connected project", tasks: true },
          { id: "read-only", name: "No task permission", tasks: false },
        ],
        jobs,
      },
    });
  });
  await page.goto("/?project-work");
  await expect(
    page.getByRole("button", { name: "Create tasks with local AI" }),
  ).toBeDisabled();
  await page.getByLabel("Project", { exact: true }).selectOption("project");
  await expect(
    page.getByRole("option", { name: "No task permission" }),
  ).toHaveCount(0);
  await page.getByLabel("Local model profile").selectOption("local-test");
  await page
    .getByLabel("What tasks should")
    .fill("Draft investor qualification questions.");
  page.once("dialog", (d) => d.dismiss());
  await page
    .getByRole("button", { name: "Create tasks with local AI" })
    .click();
  expect(submitted).toBeNull();
  page.once("dialog", (d) => d.accept());
  await page
    .getByRole("button", { name: "Create tasks with local AI" })
    .click();
  await expect(
    page.getByText("complete · 2 confirmed CRM saves"),
  ).toBeVisible();
  expect(submitted).toMatchObject({
    projectId: "project",
    profileId: "local-test",
    mode: "plan",
    confirmed: true,
  });
  for (const width of [1180, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
});

test("CRM task editor preserves drafts on conflict and writes current versions", async ({
  page,
}) => {
  let version = 1;
  let saved: any;
  let conflict = true;
  await page.route("**/v1/crm-projects**", async (route) => {
    if (route.request().url().endsWith("/tasks")) {
      if (route.request().method() === "POST") {
        saved = route.request().postDataJSON();
        if (conflict) {
          await route.fulfill({ status: 409, json: { error: "conflict" } });
          return;
        }
        version++;
        await route.fulfill({ json: { id: "task", version } });
        return;
      }
      await route.fulfill({
        json: {
          tasks: [
            {
              id: "task",
              version,
              name: "Review evidence",
              description: "Original",
              mode: "AI review",
              status: "Open",
              dueDate: "",
            },
          ],
          checkedAt: new Date().toISOString(),
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        available: true,
        projects: [{ id: "project", name: "Connected project", tasks: true }],
        jobs: [],
      },
    });
  });
  await page.goto("/?project-work");
  await page.getByLabel("Project", { exact: true }).selectOption("project");
  await page.getByRole("button", { name: "Edit Review evidence" }).click();
  await page.getByLabel("Task description").fill("Owner's revised brief");
  await page.getByRole("button", { name: "Save task to CRM" }).click();
  await expect(
    page.getByText("Save could not be confirmed", { exact: false }),
  ).toBeVisible();
  await expect(page.getByLabel("Task description")).toHaveValue(
    "Owner's revised brief",
  );
  const first = saved;
  conflict = false;
  await page.getByRole("button", { name: "Save task to CRM" }).click();
  await expect(page.getByLabel("Task description")).toHaveCount(0);
  expect(saved).toEqual(first);
  expect(saved.version).toBe(1);
  expect(saved.projectId).toBe("project");
});

test("running job progress does not repeatedly discover remote CRM projects", async ({
  page,
}) => {
  let discoveries = 0,
    polls = 0;
  test.setTimeout(60000);
  await page.route("**/v1/crm-projects**", async (route) => {
    const local = route.request().url().endsWith("/status");
    if (local) polls++;
    else discoveries++;
    await route.fulfill({
      json: {
        available: true,
        ...(local
          ? {}
          : {
              projects: [
                { id: "project", name: "Connected project", tasks: true },
              ],
            }),
        jobs: [
          {
            id: "run",
            state: "running",
            input: { mode: "work" },
            completed: polls,
            receipts: [],
          },
        ],
      },
    });
  });
  await page.goto("/?project-work");
  await expect(page.getByLabel("Project", { exact: true })).toContainText(
    "Connected project",
  );
  // Exercise real refresh intervals: virtual time can advance before React
  // installs its passive effect, especially in WebKit.
  await expect.poll(() => polls, { timeout: 45000 }).toBeGreaterThanOrEqual(3);
  await expect(
    page.getByText(`running · ${polls} confirmed CRM saves`),
  ).toBeVisible();
  expect(discoveries).toBe(1);
  await expect(page.getByLabel("Project", { exact: true })).toContainText(
    "Connected project",
  );
});

test("a confirmed task save stays confirmed when its refresh is rate limited", async ({
  page,
}) => {
  let saved = false;
  await page.route("**/v1/crm-projects**", async (route) => {
    if (route.request().url().endsWith("/tasks")) {
      if (route.request().method() === "POST") {
        saved = true;
        await route.fulfill({ json: { id: "task", version: 1 } });
      } else if (saved) {
        await route.fulfill({
          status: 429,
          json: { error: "SOURCE_RATE_LIMITED" },
        });
      } else {
        await route.fulfill({
          json: { tasks: [], checkedAt: new Date().toISOString() },
        });
      }
      return;
    }
    await route.fulfill({
      json: {
        available: true,
        projects: [{ id: "project", name: "Connected project", tasks: true }],
        jobs: [],
      },
    });
  });
  await page.goto("/?project-work");
  await page.getByLabel("Project", { exact: true }).selectOption("project");
  await page.getByRole("button", { name: "New CRM task" }).click();
  await page
    .getByLabel("Task name", { exact: true })
    .fill("Review new research");
  await page.getByRole("button", { name: "Save task to CRM" }).click();
  await expect(
    page.getByText(
      "Task saved to CRM. The list will refresh after CRM's request cooldown.",
    ),
  ).toBeVisible();
  await expect(page.getByLabel("Task name", { exact: true })).toHaveCount(0);
  await expect(
    page.getByText("Save could not be confirmed", { exact: false }),
  ).toHaveCount(0);
});

test("automatic CRM task work is explicitly enabled and shows waiting and saved progress", async ({
  page,
}) => {
  let automatic: any = { enabled: false };
  await page.route("**/v1/crm-projects**", async (route) => {
    if (route.request().url().endsWith("/automatic")) {
      const body = route.request().postDataJSON();
      automatic = { ...body, jobId: "auto" };
      await route.fulfill({ json: automatic });
      return;
    }
    if (route.request().url().endsWith("/tasks")) {
      await route.fulfill({
        json: { tasks: [], checkedAt: new Date().toISOString() },
      });
      return;
    }
    await route.fulfill({
      json: {
        available: true,
        projects: [{ id: "project", name: "Connected project", tasks: true }],
        automatic,
        jobs: automatic.enabled
          ? [
              {
                id: "auto",
                state: "waiting",
                phase: "Watching CRM for eligible tasks",
                completed: 2,
                input: { mode: "work" },
                receipts: [],
              },
            ]
          : [],
      },
    });
  });
  await page.goto("/?project-work");
  await page.getByLabel("Project", { exact: true }).selectOption("project");
  await page.getByLabel("Local model profile").selectOption("local-test");
  page.once("dialog", (d) => d.dismiss());
  await page
    .getByRole("button", { name: "Turn on automatic task work" })
    .click();
  expect(automatic.enabled).toBe(false);
  page.once("dialog", (d) => d.accept());
  await page
    .getByRole("button", { name: "Turn on automatic task work" })
    .click();
  await expect(page.getByText("Watching CRM for eligible tasks")).toBeVisible();
  await expect(page.getByText("waiting · 2 confirmed CRM saves")).toBeVisible();
  expect(automatic).toMatchObject({
    enabled: true,
    confirmed: true,
    projectId: "project",
    profileId: "local-test",
  });
  await page
    .getByRole("button", { name: "Turn off automatic task work" })
    .click();
  await expect(page.getByText("Automatic task worker: Off")).toBeVisible();
});

test("another approved project can be watched while the first is working", async ({
  page,
}) => {
  let watchPosts = 0;
  let automatic: any = {
    enabled: true,
    jobId: "first-job",
    projectId: "first",
    profileId: "local-test",
    projects: [
      { jobId: "first-job", projectId: "first", profileId: "local-test" },
    ],
  };
  await page.route("**/v1/crm-projects**", async (route) => {
    const request = route.request();
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/v1/crm-projects/automatic"
    ) {
      watchPosts++;
      const submitted = request.postDataJSON();
      automatic.projects.push({
        jobId: "second-job",
        projectId: submitted.projectId,
        profileId: submitted.profileId,
      });
    }
    if (route.request().url().endsWith("/tasks")) {
      await route.fulfill({ json: { tasks: [] } });
      return;
    }
    await route.fulfill({
      json: {
        available: true,
        projects: [
          { id: "first", name: "Investor research", tasks: true },
          { id: "second", name: "Supplier research", tasks: true },
        ],
        automatic,
        jobs: [
          {
            id: "first-job",
            state: "running",
            input: { mode: "work" },
            completed: 2,
            receipts: [],
          },
        ],
      },
    });
  });
  await page.goto("/?project-work");
  await page.getByLabel("Project", { exact: true }).selectOption("second");
  await page.getByLabel("Local model profile").selectOption("local-test");
  page.once("dialog", (d) => d.accept());
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === "POST" &&
        candidate.url() === new URL("/v1/crm-projects/automatic", page.url()).href,
    ),
    page.getByRole("button", { name: "Watch this project too" }).click(),
  ]);
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({
    enabled: true,
    additional: true,
    projectId: "second",
    profileId: "local-test",
    confirmed: true,
  });
  const result = await response.json();
  expect(result.automatic.projects).toEqual([
    { jobId: "first-job", projectId: "first", profileId: "local-test" },
    { jobId: "second-job", projectId: "second", profileId: "local-test" },
  ]);
  await expect(
    page.getByText("Watching: Investor research, Supplier research"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Watch this project too" }),
  ).toBeDisabled();
  expect(automatic.jobId).toBe("first-job");
  expect(watchPosts).toBe(1);
});
