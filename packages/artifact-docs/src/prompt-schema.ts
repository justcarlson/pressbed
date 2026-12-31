import { Schema } from "effect";

export const PromptStatus = Schema.Literals(["draft", "active", "promoted", "archived"]).annotate({
  description: "Lifecycle stage of the prompt. New prompts default to active.",
});
const Variable = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_]*$/u)).annotate({
    description: "Name between the double braces in the template.",
  }),
  description: Schema.optionalKey(Schema.String).annotate({
    description: "Help text for the argument.",
  }),
  required: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Require a value if there is no default.",
  }),
  default: Schema.optionalKey(Schema.String).annotate({
    description: "Value to use when the argument is absent.",
  }),
});

export const VariableList = Schema.Array(Variable).annotate({
  description: "Arguments for the template and their defaults.",
});
export const PromptDocument = Schema.Struct({
  body: Schema.String,
  when_to_use: Schema.String,
  source: Schema.optionalKey(Schema.String),
  variables: VariableList,
  status: PromptStatus,
  outcome_notes: Schema.optionalKey(Schema.String),
});

export const decodePrompt = Schema.decodeUnknownOption(Schema.fromJsonString(PromptDocument));
