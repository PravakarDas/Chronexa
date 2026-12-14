import type { NavGroup, NavItem } from "@/lib/types";

/**
 * Removes navigation items the user lacks permission for, collapsibles with
 * no visible children, and empty groups. UI only: pages enforce access.
 */
export function filterNavGroups(
  groups: readonly NavGroup[],
  can: (key: string) => boolean,
): NavGroup[] {
  const allowed = (p?: string) => !p || can(p);
  return groups
    .map((group) => ({
      ...group,
      items: group.items
        .filter((item) => allowed(item.permission))
        .map((item): NavItem | null => {
          if (!item.items) return item;
          const children = item.items.filter((c) => allowed(c.permission));
          return children.length ? { ...item, items: children } : null;
        })
        .filter((item): item is NavItem => item !== null),
    }))
    .filter((group) => group.items.length > 0);
}

/** Flattens navigation into link entries for the command search. */
export function flattenNav(groups: readonly NavGroup[]) {
  const out: {
    title: string;
    url: string;
    group: string;
    icon?: React.ElementType;
  }[] = [];
  for (const group of groups) {
    for (const item of group.items) {
      if (item.items) {
        for (const child of item.items) {
          out.push({
            title: child.title,
            url: String(child.url),
            group: item.title,
            icon: child.icon ?? item.icon,
          });
        }
      } else {
        out.push({
          title: item.title,
          url: String(item.url),
          group: group.title,
          icon: item.icon,
        });
      }
    }
  }
  return out;
}
