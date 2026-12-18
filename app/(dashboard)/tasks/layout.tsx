import { requirePagePermission } from "@/server/core/authz/current-actor";

// Access to every tasks page is decided here, before anything is rendered
// or streamed: signed in, an active staff member, tasks.view with the Tasks
// module (and so Projects and Clients) enabled. Each page checks again and
// applies the record scope (missing and out of scope are both 404).
//
// No loading.tsx in this segment: a Suspense boundary here would start a 200
// response before the pages' checks run, so their redirects and not-found
// would reach the browser only as streamed instructions (the same reason the
// Clients and Projects segments have none).
export default async function TasksLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("tasks.view");
  return <div className="space-y-6 px-4 py-4 lg:px-6">{children}</div>;
}
