/**
 * `packages/core/env-contract.json` lists every supported `PRESSBED_*` variable. This test locks
 * the file to the code that reads them, so a new variable, a renamed flag or a changed container
 * default fails here until the file says the same.
 *
 * The server code is run with an `environ` that records every key it reads. That is the truth of
 * what the code supports: nothing here searches source text, except for the container script,
 * whose settings are shell code, and the three variables of the internet link command line.
 */
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, vi } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Audit, AuditSink, layerFromEnv } from "@pressbed/core/audit";
import { loadConfig as loadPublicCliConfig } from "../../public-share/src/config.ts";
import { BOOLEAN_FLAG_NAMES, VALUE_FLAG_NAMES, loadConfig } from "../src/http/config.ts";
import { readOnlyFromEnv } from "../src/http/context.ts";
import { PUBLIC_SHARE_SUFFIXES } from "../src/http/public-share-config.ts";
import { connectSpecs } from "../src/web/connect.ts";
import { tempDir } from "./support/harness.ts";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const read = (...parts: ReadonlyArray<string>) => readFileSync(join(ROOT, ...parts), "utf8");

const Variable = Schema.Struct({
  name: Schema.String,
  legacy: Schema.NullOr(Schema.String),
  flag: Schema.NullOr(Schema.String),
  scope: Schema.Literals(["server", "image", "cli"]),
  secret: Schema.Boolean,
  entrypoint: Schema.NullOr(Schema.Literals(["default", "staged-secret-file", "reads"])),
  entrypointDefault: Schema.NullOr(Schema.String),
  description: Schema.String,
});
type Variable = typeof Variable.Type;

const Contract = Schema.Struct({ variables: Schema.Array(Variable) });

const contract = Schema.decodeUnknownSync(Schema.fromJsonString(Contract))(
  read("packages", "core", "env-contract.json"),
);
const variables = contract.variables;
const named = (scope: Variable["scope"]) =>
  variables.filter((item) => item.scope === scope).map((item) => item.name);

/** An `environ` that records the key of every read. */
const recording = (values: Readonly<Record<string, string>> = {}) => {
  const keys = new Set<string>();
  const environ = new Proxy(values as Record<string, string | undefined>, {
    get: (target, key) => {
      if (typeof key === "string") {
        keys.add(key);
        return target[key];
      }
      return undefined;
    },
  });
  return { environ, keys };
};

/** Every `PRESSBED_*` and `TAILPLAN_*` key that the server code reads. */
const serverReads = Effect.gen(function* () {
  const dir = yield* tempDir;
  vi.stubEnv("HOME", join(dir, "home"));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const seen = new Set<string>();
  const collect = (keys: ReadonlySet<string>) => {
    for (const key of keys) {
      if (/^(PRESSBED|TAILPLAN)_/u.test(key)) {
        seen.add(key);
      }
    }
  };
  const base = { PRESSBED_DATA_DIR: join(dir, "data") };
  // Plain start: reads everything up to the OIDC secret. With an issuer, a client id and a
  // session secret, the load goes on to the OIDC client secret and the internet link settings.
  const plain = recording(base);
  const oidc = recording({
    ...base,
    PRESSBED_OIDC_ISSUER: "https://idp.example.test",
    PRESSBED_OIDC_CLIENT_ID: "client",
    PRESSBED_SESSION_SECRET: "session-secret-0123456789-aaaaaaaa",
    PRESSBED_TOKEN: "upload-token-0123456789",
  });
  const publicCli = recording();
  const audit = recording();
  const connect = recording();
  const readOnly = recording();
  const sink = Layer.succeed(AuditSink, AuditSink.of({ write: () => Effect.void }));
  yield* Effect.all(
    [
      loadConfig([], { environ: plain.environ }),
      loadConfig([], { environ: oidc.environ }),
      Effect.sync(() => {
        connectSpecs(connect.environ);
        readOnlyFromEnv(readOnly.environ);
      }),
      Effect.map(Audit, (service) => service.hash("account:local")).pipe(
        Effect.provide(layerFromEnv("test", audit.environ).pipe(Layer.provide(sink))),
      ),
      loadPublicCliConfig(undefined, publicCli.environ),
    ].map((effect) => Effect.exit(effect as Effect.Effect<unknown, unknown, never>)),
    { concurrency: 1 },
  ).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(
      Effect.sync(() => {
        vi.unstubAllEnvs();
        stderr.mockRestore();
      }),
    ),
  );
  for (const { keys } of [plain, oidc, audit, connect, readOnly]) {
    collect(keys);
  }
  return { server: seen, cli: new Set(publicCli.keys) };
});

describe("env-contract.json", () => {
  it("is sorted, unique and uses the new name with its legacy twin", () => {
    const names = variables.map((item) => item.name);
    assert.deepStrictEqual(names, [...names].sort());
    assert.strictEqual(new Set(names).size, names.length);
    for (const item of variables) {
      assert.match(item.name, /^PRESSBED_[A-Z0-9_]+$/u, item.name);
      assert.isAbove(item.description.length, 10, item.name);
      assert.isBelow(item.description.length, 140, item.name);
      if (item.legacy !== null) {
        assert.strictEqual(item.legacy, item.name.replace(/^PRESSBED_/u, "TAILPLAN_"));
      }
      if (item.scope === "server") {
        assert.isNotNull(item.legacy, `${item.name}: every server variable has a legacy twin`);
      }
    }
  });

  it.effect("lists exactly the variables that the server code reads, each with its twin", () =>
    Effect.gen(function* () {
      const { server } = yield* serverReads;
      const reads = [...server];
      const fresh = reads.filter((key) => key.startsWith("PRESSBED_")).sort();
      assert.deepStrictEqual(fresh, named("server").sort());
      // The legacy twin is read together with the new name, so an old deployment keeps working.
      for (const item of variables.filter((entry) => entry.scope === "server")) {
        assert.include(reads, item.legacy ?? "", `${item.name} is read without its legacy twin`);
      }
      const orphans = reads.filter(
        (key) =>
          key.startsWith("TAILPLAN_") &&
          !variables.some((entry) => entry.scope === "server" && entry.legacy === key),
      );
      assert.deepStrictEqual(orphans, []);
    }),
  );

  it.effect("lists the config variable of the internet link command line", () =>
    Effect.gen(function* () {
      const { cli } = yield* serverReads;
      assert.include([...cli], "PRESSBED_PUBLIC_CONFIG");
      assert.include(named("cli"), "PRESSBED_PUBLIC_CONFIG");
    }),
  );

  it("covers every internet link suffix, and the image and command line variables", () => {
    for (const suffix of PUBLIC_SHARE_SUFFIXES) {
      assert.include(named("server"), `PRESSBED_${suffix}`);
    }
    assert.deepStrictEqual(named("image"), ["PRESSBED_DASHBOARD_BUNDLE"]);
    // These are read by the command line, which has no entry point to run here. Check that the
    // source still names them, so a rename cannot pass unnoticed.
    const cliSource = read("packages", "public-share", "src", "cli.ts");
    for (const name of named("cli").filter((item) => item !== "PRESSBED_PUBLIC_CONFIG")) {
      assert.include(cliSource, `"${name}"`);
    }
    assert.include(
      read("packages", "server", "src", "dashboard", "bundle.ts"),
      "PRESSBED_DASHBOARD_BUNDLE",
    );
  });

  it("names every flag of the server, and each flag is its variable in lower case with dashes", () => {
    const flags = variables.flatMap((item) => (item.flag === null ? [] : [item.flag]));
    assert.deepStrictEqual([...flags].sort(), [...VALUE_FLAG_NAMES, ...BOOLEAN_FLAG_NAMES].sort());
    for (const item of variables) {
      if (item.flag !== null) {
        assert.strictEqual(
          item.flag,
          item.name
            .replace(/^PRESSBED_/u, "")
            .toLowerCase()
            .replaceAll("_", "-"),
        );
      }
    }
  });

  it("matches the container entrypoint: defaults, staged secret files and the token", () => {
    const script = read("docker-entrypoint.sh");
    const defaults = new Map(
      [...script.matchAll(/^apply_default ([A-Z0-9_]+) (\S+)$/gmu)].map((match) => [
        `PRESSBED_${match[1]}`,
        match[2] ?? "",
      ]),
    );
    const resolved = [...script.matchAll(/^resolve ([A-Z0-9_]+)$/gmu)].map(
      (match) => `PRESSBED_${match[1]}`,
    );
    const staged = resolved.filter((name) => !defaults.has(name));
    const reads = /^\s*elif is_blank PRESSBED_TOKEN /mu.test(script) ? ["PRESSBED_TOKEN"] : [];

    const withEntrypoint = (kind: Variable["entrypoint"]) =>
      variables.filter((item) => item.entrypoint === kind);
    assert.deepStrictEqual(
      Object.fromEntries(
        withEntrypoint("default").map((item) => [item.name, item.entrypointDefault]),
      ),
      Object.fromEntries(defaults),
    );
    assert.deepStrictEqual(
      withEntrypoint("staged-secret-file")
        .map((item) => item.name)
        .sort(),
      [...new Set(staged)].sort(),
    );
    assert.deepStrictEqual(
      withEntrypoint("reads").map((item) => item.name),
      reads,
    );
    for (const item of variables) {
      assert.strictEqual(
        item.entrypointDefault !== null,
        item.entrypoint === "default",
        `${item.name}: entrypointDefault is for a default only`,
      );
    }
  });

  it("flags every secret that the entrypoint stages, and no secret holds a default", () => {
    for (const item of variables.filter((entry) => entry.entrypoint === "staged-secret-file")) {
      assert.isTrue(item.secret, item.name);
    }
    for (const item of variables.filter((entry) => entry.secret)) {
      assert.isNull(item.entrypointDefault, item.name);
    }
  });
});
