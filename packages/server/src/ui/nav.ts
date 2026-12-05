/**
 * The sub-nav every page frame shows: its order, labels and paths. The hydrated shell and the
 * static pages read the same table, so a new section appears in both.
 */
import type { Nav } from "./model.ts";

export const NAVS: ReadonlyArray<Nav> = ["drafts", "connect", "keys"];

export const NAV_LABELS: Readonly<Record<Nav, string>> = {
  drafts: "Drafts",
  connect: "Connect",
  keys: "API keys",
};

export const NAV_HREFS: Readonly<Record<Nav, string>> = {
  drafts: "/dashboard",
  connect: "/connect",
  keys: "/cli/auth",
};
