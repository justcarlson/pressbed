import { Context, Schema } from "effect";

/** The projections a capability can be served through. */
export const Surface = Schema.Literals(["http", "cli", "mcp"]);

export type Surface = typeof Surface.Type;

export const allSurfaces: readonly Surface[] = ["http", "cli", "mcp"];

/** The surface that is calling the handler right now. Defaults to `"http"`. */
export const CurrentSurface = Context.Reference<Surface>("@pressbed/capability/CurrentSurface", {
  defaultValue: () => "http",
});
