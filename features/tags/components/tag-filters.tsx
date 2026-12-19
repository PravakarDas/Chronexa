"use client";

import { type Filter, Filters } from "@/features/finance/components/filters";
import { clientLoad, developerLoad, projectLoad } from "../lib/pickers";

const LOADS = {
  project: projectLoad("filter"),
  client: clientLoad,
  developer: developerLoad,
};

/** The shared URL filters, with the record pickers of Tags. */
export function TagFilters({ filters }: { filters: Filter[] }) {
  return <Filters filters={filters} loads={LOADS} />;
}
