/**
 * Which stored file is a ZIP. The worker indexes by this rule, and the viewer uses the same rule to
 * know that an entry list will appear, so a `.zip` sent as `application/octet-stream` is one too.
 */

const ZIP_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/zip",
  "application/x-zip-compressed",
]);

const extensionOf = (filename: string | undefined): string => {
  const name = filename ?? "";
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

/** `true` when the file name ends in `.zip`, or the MIME type is a ZIP type. */
export const isZipFile = (filename: string | undefined, mimeType: string | undefined): boolean =>
  extensionOf(filename) === "zip" || ZIP_MIME_TYPES.has((mimeType ?? "").toLowerCase());
