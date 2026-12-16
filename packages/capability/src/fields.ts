import { SchemaAST } from "effect";

import type { PlainSchema } from "./contract.ts";

/** True when the struct key may be absent. */
export const isOptionalField = (field: PlainSchema): boolean =>
  field.ast.context?.isOptional === true ||
  SchemaAST.toEncoded(field.ast).context?.isOptional === true;
