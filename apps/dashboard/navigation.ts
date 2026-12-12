export const pages = {
  tasks: "Tasks",
  "work-activity": "Work activity",
  workflows: "Workflows",
  inbox: "Inbox",
  memory: "Memory",
  models: "Models",
  device: "Device",
  connections: "Connections",
} as const;

const subpages = {
  "workflows/setup": "workflows",
  "workflows/central": "workflows",
  "workflows/agents": "workflows",
  "workflows/instructions": "workflows",
  "workflows/recurring": "workflows",
  "crm/drafts": "workflows",
  "connections/roles": "connections",
} as const;

export type Page = keyof typeof pages;
export type Route = Page | keyof typeof subpages;

export function pageFor(route: Route): Page {
  return Object.hasOwn(subpages, route)
    ? subpages[route as keyof typeof subpages]
    : (route as Page);
}

export function readRoute({
  hash,
  search,
}: Pick<Location, "hash" | "search">): Route {
  const route = hash.slice(1);
  if (Object.hasOwn(pages, route) || Object.hasOwn(subpages, route))
    return route as Route;
  // Preserve the existing links in the connection status index.
  if (route === "connection-roles") return "connections/roles";
  if (route.startsWith("connection-")) return "connections";
  return new URLSearchParams(search).has("workflow-setup")
    ? "workflows/setup"
    : "tasks";
}
