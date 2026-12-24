import contract from "../../../packages/core/env-contract.json" with { type: "json" };
import { getCallName } from "../utils.js";

const known = new Set(contract.variables.map(({ name }) => name));

export default {
  meta: { type: "problem" },
  create(context) {
    if (!/\/packages\/[^/]+\/src\//u.test(context.filename)) return {};
    function check(node, name) {
      if (typeof name === "string" && /^PRESSBED_[A-Z0-9_]+$/u.test(name) && !known.has(name)) {
        context.report({
          node,
          message: "Register " + name + " in packages/core/env-contract.json.",
        });
      }
    }
    return {
      MemberExpression(node) {
        const key = node.property;
        check(key, node.computed ? key.value : key.name);
      },
      CallExpression(node) {
        const name = getCallName(node.callee);
        const suffix = node.arguments[name === "envVar" ? 1 : 0];
        if (["envVar", "resolveEnv", "env"].includes(name) && typeof suffix?.value === "string")
          check(suffix, "PRESSBED_" + suffix.value);
      },
    };
  },
};
