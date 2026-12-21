import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { PortalProjectPage } from "@/server/modules/portal/query-service";
import { PortalLinkPending } from "./portal-link-pending";
import { PortalProgress, PortalProjectBadges, PortalProjectFacts } from "./portal-project-parts";

export function PortalProjects({ basePath, list }: { basePath: string; list: PortalProjectPage }) {
  const { rows, total, page, pages } = list;
  if (total === 0) {
    return (
      <div className="rounded-md border border-dashed p-8 text-center">
        <p className="font-medium">No projects to show yet</p>
        <p className="text-sm text-muted-foreground">Projects shared with your company will appear here.</p>
      </div>
    );
  }
  return (
    <>
      <ul className="grid gap-4 md:grid-cols-2">
        {rows.map((p) => (
          <li key={p.id}>
            <Card className="h-full">
              <CardHeader className="space-y-2">
                <CardTitle className="text-base">
                  <Link
                    href={`${basePath}/projects/${p.id}`}
                    className="inline-flex items-center gap-2 wrap-anywhere underline-offset-4 hover:underline"
                  >
                    {p.name}
                    <PortalLinkPending />
                  </Link>
                </CardTitle>
                <PortalProjectBadges p={p} />
              </CardHeader>
              <CardContent className="space-y-4">
                {p.progress && <PortalProgress progress={p.progress} />}
                <PortalProjectFacts p={p} className="grid grid-cols-2 gap-3" />
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
      {pages > 1 && (
        <nav aria-label="Project pages" className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            {total} projects · page {page} of {pages}
          </p>
          <div className="flex gap-2">
            {page > 1 && (
              <Button asChild size="sm" variant="outline">
                <Link href={`${basePath}?page=${page - 1}`}>
                  Previous
                  <PortalLinkPending />
                </Link>
              </Button>
            )}
            {page < pages && (
              <Button asChild size="sm" variant="outline">
                <Link href={`${basePath}?page=${page + 1}`}>
                  Next
                  <PortalLinkPending />
                </Link>
              </Button>
            )}
          </div>
        </nav>
      )}
    </>
  );
}
