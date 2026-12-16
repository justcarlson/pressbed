/**
 * The export-static capability contracts. `export_site_github` runs `git` and `gh` on the
 * caller's machine, so it is offered on the command line only: never on the HTTP server, never on
 * `/mcp`.
 */
import { Schema } from "effect";
import { defineContract } from "@pressbed/capability";

/** The site did not pass the pre-publish scan, or a host step failed. */
export class SiteGithubFailure extends Schema.TaggedError<
  SiteGithubFailure,
  { readonly brand: unique symbol }
>()("SiteGithubFailure", {
  reason: Schema.Literals(["blocked", "source", "git", "invalid"]),
  message: Schema.String,
}) {}

/** `owner/name`: one slash, GitHub's name characters, no dot-only segment. */
export const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
/** A plain branch name: no leading dash, no `..`, no spaces or control characters. */
export const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

export const exportSiteGithub = defineContract("export_site_github", {
  description:
    "Publish an artifact's scrubbed static site to a branch of a GitHub repository. " +
    "Scans the pages first, never force-pushes, and turns nothing on by itself.",
  input: Schema.Struct({
    ref: Schema.String.annotate({ description: "Artifact id or slug" }),
    repo: Schema.String.annotate({ description: "Target repository as owner/name" }),
    branch: Schema.optionalKey(
      Schema.String.annotate({ description: "Target branch; defaults to gh-pages" }),
    ),
    message: Schema.optionalKey(Schema.String.annotate({ description: "Commit message" })),
  }),
  output: Schema.Struct({
    repo: Schema.String,
    branch: Schema.String,
    files: Schema.Int,
    committed: Schema.Boolean,
  }),
  failure: SiteGithubFailure,
  needsApproval: true,
  surfaces: ["cli"],
  annotations: { title: "Publish a static site to GitHub", openWorld: true },
});
