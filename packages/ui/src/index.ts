/** `@pressbed/ui`: Pigment color solver, token builder, HTML bundler, lint, and catalog. */
export * from "./bundler.ts";
export * as Solve from "./color/solve.ts";
export * as Tokens from "./color/tokens.ts";
export * as Validate from "./color/validate.ts";
export * as Contract from "./contract.ts";
export * as Dither from "./dither.ts";
export * as VizTier1 from "./viz-tier1.ts";
export { renderMeteredComparison, type MeteredComparisonOptions } from "./viz-tier1.ts";
export { getCloseMatches } from "./difflib.ts";
export { HtmlParser, unescape } from "./html-parser.ts";
export { iconNames, iconSprite, UnknownIcon } from "./icons.ts";
export { lint } from "./lint.ts";
export type { LintIssue } from "./lint.ts";
export { dumps } from "./pyjson.ts";
export { CATEGORIES, catalog, getItem, knownSlots } from "./registry.ts";
export type { Catalog, RegistryItem } from "./registry.ts";
export { verifyHtml } from "./verify.ts";
export type { VerifyReport } from "./verify.ts";
export {
  renderPlotFigure,
  renderPlotFigureEffect,
  renderPlotJsonEffect,
  PlotSpecSchema,
  PlotSpecDecodeError,
  PlotRenderError,
  type PlotSpec,
} from "./viz/plot-adapter.ts";
