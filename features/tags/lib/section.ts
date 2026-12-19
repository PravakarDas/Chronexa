// Page access of the Tags area: each page names its section (tagSections).
// The services decide on every read and write.
import "server-only";
import { redirect } from "next/navigation";
import { requireStaffPage } from "@/server/core/authz/current-actor";
import {
  type TagSections,
  tagSections,
} from "@/server/modules/tags/options-service";

/** Without `section`: any part of the area. */
export async function requireTagSection(section?: keyof TagSections) {
  const actor = await requireStaffPage();
  const sections = tagSections(actor);
  const open = section
    ? sections[section]
    : Object.values(sections).some(Boolean);
  if (!open) redirect("/forbidden");
  return { actor, sections };
}
