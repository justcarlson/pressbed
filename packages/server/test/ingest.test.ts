/**
 * The ingest pipeline over a real `main.ts` child process: jobs on commit, claim, heartbeat,
 * complete, derivatives, the job source, status, reindex, lease expiry, the key scopes, the
 * read-only fence and the asset search.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { api, send, Server, serverLayer } from "./support/blackbox.ts";
import type { ApiRes, Running } from "./support/blackbox.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

const sample = (size: number, seed = 7): Uint8Array =>
  Uint8Array.from({ length: size }, (_, index) => (index * 31 + seed) % 251);

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** A real ZIP with one empty stored entry per name: local headers, central directory, end record. */
const zipOf = (names: ReadonlyArray<string>): Uint8Array => {
  const encoder = new TextEncoder();
  const locals: Array<Uint8Array> = [];
  const centrals: Array<Uint8Array> = [];
  let offset = 0;
  for (const name of names) {
    const raw = encoder.encode(name);
    const local = new Uint8Array(30 + raw.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(26, raw.length, true);
    local.set(raw, 30);
    const central = new Uint8Array(46 + raw.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x800, true);
    centralView.setUint16(28, raw.length, true);
    centralView.setUint32(42, offset, true);
    central.set(raw, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const directorySize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, names.length, true);
  endView.setUint16(10, names.length, true);
  endView.setUint32(12, directorySize, true);
  endView.setUint32(16, offset, true);
  const out = new Uint8Array(offset + directorySize + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const same = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];

const storeBlob = (server: Running, data: Uint8Array, mime: string) =>
  api(server, `/api/blobs/${sha256(data)}`, {
    method: "PUT",
    bytes: data,
    headers: { "Content-Type": mime },
  });

/** Upload `data` and commit it as a draft; the whole commit reply. */
const commitFile = (server: Running, data: Uint8Array, mime: string, filename: string) =>
  Effect.gen(function* () {
    const stored = yield* storeBlob(server, data, mime);
    assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
    const made = yield* api(server, "/api/files", {
      json: {
        sha256: sha256(data),
        filename,
        mimeType: mime,
        title: filename,
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return made;
  });

const putFile = (server: Running, data: Uint8Array, mime: string, filename: string) =>
  Effect.map(commitFile(server, data, mime, filename), (made) =>
    String(made.body["draft"]["draftId"]),
  );

const key = (server: Running, scope: string) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/api-keys", { json: { name: `${scope}-key`, scope } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["token"]);
  });

interface Job {
  readonly jobId: string;
  readonly draftId: string;
  readonly step: string;
  readonly [field: string]: unknown;
}

const claim = (server: Running, token: string, workerId = "w1", limit = 5) =>
  api(server, "/api/ingest/claim", { token, json: { workerId, limit } });

const jobsOf = (res: ApiRes): ReadonlyArray<Job> => res.body["jobs"] as ReadonlyArray<Job>;

const complete = (
  server: Running,
  token: string,
  jobId: string,
  extra: Readonly<Record<string, unknown> & { status?: string }> = {},
) => api(server, "/api/ingest/complete", { token, json: { jobId, status: "done", ...extra } });

/** Claim and complete every open job until the queue is empty. The jobs finished, oldest first. */
const drain = (server: Running, token: string) =>
  Effect.gen(function* () {
    const seen: Array<Job> = [];
    for (let round = 0; round < 40; round += 1) {
      const jobs = jobsOf(yield* claim(server, token, "drain", 10));
      if (jobs.length === 0) {
        return seen;
      }
      for (const job of jobs) {
        const done = yield* complete(server, token, job.jobId, { workerId: "drain" });
        assert.strictEqual(done.status, 200, JSON.stringify(done.body));
        seen.push(job);
      }
    }
    return seen;
  });

/** Claim jobs as `workerId` until the `step` job of draft `id` is held; the rest are finished. */
const holdJob = (server: Running, token: string, id: string, step: string, workerId = "w1") =>
  Effect.gen(function* () {
    for (let round = 0; round < 20; round += 1) {
      const jobs = jobsOf(yield* claim(server, token, workerId, 10));
      if (jobs.length === 0) {
        break;
      }
      let held: string | undefined;
      for (const job of jobs) {
        if (job.draftId === id && job.step === step) {
          held = job.jobId;
        } else {
          const done = yield* complete(server, token, job.jobId, { workerId });
          assert.strictEqual(done.status, 200, JSON.stringify(done.body));
        }
      }
      if (held !== undefined) {
        return held;
      }
    }
    return assert.fail(`no ${step} job of ${id} to hold`);
  });

/** Upload a derivative for a job the way the worker does. */
const putDerivative = (
  server: Running,
  token: string,
  id: string,
  kind: string,
  bytes: Uint8Array,
  jobId: string | undefined,
  headers: Readonly<Record<string, string>> = {},
  workerId = "w1",
) =>
  api(server, `/api/ingest/derivatives/${id}/${kind}`, {
    method: "PUT",
    token,
    bytes,
    headers: {
      "Content-Type": kind === "zip_card" ? "image/svg+xml" : "image/png",
      ...(jobId === undefined ? {} : { "X-Pressbed-Job": jobId, "X-Pressbed-Worker": workerId }),
      ...headers,
    },
  });

const detail = (server: Running, id: string) =>
  Effect.map(
    api(server, `/api/drafts/${id}`),
    (res) => res.body["draft"] as Record<string, unknown>,
  );

const search = (server: Running, query: string) =>
  Effect.map(api(server, `/api/drafts?view=active&q=${encodeURIComponent(query)}`), (res) =>
    (res.body["drafts"] as ReadonlyArray<{ readonly draftId: string }>).map((d) => d.draftId),
  );

/** Run `use` on the server database and close it after. SQLite is in WAL mode, so the server stays up. */
const withDb = <A>(server: Running, use: (db: DatabaseSync) => A, readOnly = false): A =>
  Effect.runSync(
    Effect.acquireUseRelease(
      Effect.sync(() => new DatabaseSync(join(server.dir, "data", "pressbed.db"), { readOnly })),
      (db) => Effect.sync(() => use(db)),
      (db) => Effect.sync(() => db.close()),
    ),
  );

/** Move every running job's lease back in time. */
const ageLeases = (server: Running, seconds: number): void =>
  withDb(server, (db) => {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE ingest_jobs SET claimed_at = claimed_at - ? WHERE status = 'running'").run(
      seconds,
    );
  });

const setAttempts = (server: Running, jobId: string, attempts: number): void =>
  withDb(server, (db) => {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE ingest_jobs SET attempts = ? WHERE id = ?").run(attempts, jobId);
  });

describe("ingest pipeline", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("jobs, claim and complete", (it) => {
    it.effect("queues jobs on commit and shows the asset fields", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const made = yield* commitFile(server, sample(200, 1), "image/png", "queued.png");
        const draft = made.body["draft"];
        assert.strictEqual(draft["pipelineStatus"], "queued");
        assert.strictEqual(draft["pipelineTotal"], 3);
        assert.strictEqual(draft["pipelineDone"], 0);
        assert.deepStrictEqual(draft["derivatives"], {});

        const page = yield* api(server, "/api/uploads", {
          json: { title: "Plain page", html: "<p>just a page</p>" },
        });
        assert.strictEqual(page.status, 201, JSON.stringify(page.body));
        assert.isUndefined(page.body["draft"]?.["pipelineStatus"]);

        const status = yield* api(server, "/api/ingest/status");
        assert.strictEqual(status.status, 200);
        assert.isAtLeast(status.body["counts"]["pending"], 3);
        yield* drain(server, worker);
      }),
    );

    it.effect("claims one step at a time, fences other workers and finishes the draft", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const id = yield* putFile(server, sample(300, 2), "image/png", "steps.png");

        const first = jobsOf(yield* claim(server, worker, "w1"));
        assert.strictEqual(first.length, 1);
        assert.strictEqual(first[0]?.step, "probe");
        assert.strictEqual(first[0]?.draftId, id);
        assert.strictEqual(first[0]?.mimeType, "image/png");
        assert.strictEqual(first[0]?.sourceUrl, `/api/ingest/jobs/${first[0]?.jobId}/source`);
        // The next step of the same draft waits for the first.
        assert.strictEqual(jobsOf(yield* claim(server, worker, "w2")).length, 0);
        const jobId = String(first[0]?.jobId);

        const beat = yield* api(server, "/api/ingest/heartbeat", {
          token: worker,
          json: { jobId, workerId: "w1" },
        });
        assert.strictEqual(beat.status, 200, JSON.stringify(beat.body));
        assert.strictEqual(beat.body["leaseSeconds"], 300);
        const stolen = yield* api(server, "/api/ingest/heartbeat", {
          token: worker,
          json: { jobId, workerId: "w2" },
        });
        assert.strictEqual(stolen.status, 409);
        assert.strictEqual(stolen.body["code"], "claimed_by_other");
        const wrong = yield* complete(server, worker, jobId, { workerId: "w2" });
        assert.strictEqual(wrong.status, 409);
        const unknown = yield* api(server, "/api/ingest/heartbeat", {
          token: worker,
          json: { jobId: "doesnotexist00" },
        });
        assert.strictEqual(unknown.status, 404);

        const bad = yield* api(server, "/api/ingest/complete", {
          token: worker,
          json: { jobId, status: "bogus" },
        });
        assert.strictEqual(bad.status, 422);

        const probed = yield* complete(server, worker, jobId, {
          workerId: "w1",
          mediaMeta: { width: 64, height: 32 },
        });
        assert.strictEqual(probed.status, 200, JSON.stringify(probed.body));
        assert.strictEqual(probed.body["pipelineDone"], 1);
        assert.strictEqual(probed.body["pipelineStatus"], "running");
        const again = yield* complete(server, worker, jobId, { workerId: "w1" });
        assert.strictEqual(again.status, 409);
        assert.strictEqual(again.body["code"], "not_running");

        const afterProbe = yield* detail(server, id);
        assert.deepStrictEqual(afterProbe["mediaMeta"], { width: 64, height: 32 });

        const second = jobsOf(yield* claim(server, worker, "w1"));
        assert.strictEqual(second[0]?.step, "thumb");
        assert.deepStrictEqual(second[0]?.mediaMeta, { width: 64, height: 32 });
        const skipped = yield* complete(server, worker, String(second[0]?.jobId), {
          status: "skipped",
        });
        assert.strictEqual(skipped.body["pipelineDone"], 2);

        const last = jobsOf(yield* claim(server, worker, "w1"));
        assert.strictEqual(last[0]?.step, "index");
        const finished = yield* complete(server, worker, String(last[0]?.jobId), {
          filenames: ["steps.png"],
        });
        assert.strictEqual(finished.body["pipelineStatus"], "done");
        assert.strictEqual(finished.body["pipelineTotal"], 3);
        assert.strictEqual((yield* detail(server, id))["pipelineStatus"], "done");
      }),
    );

    it.effect("retries a failed step until the third try, then marks the draft failed", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const id = yield* putFile(server, sample(120, 3), "application/octet-stream", "blob.bin");
        let jobId = "";
        for (const attempt of [1, 2]) {
          const probe = jobsOf(yield* claim(server, worker))[0];
          assert.strictEqual(probe?.step, "probe", `try ${attempt} is the probe`);
          jobId = String(probe?.jobId);
          const failed = yield* complete(server, worker, jobId, {
            status: "failed",
            error: "ffprobe exploded",
          });
          assert.strictEqual(failed.status, 200, JSON.stringify(failed.body));
          // The step is back in the queue, and the draft is not failed yet.
          assert.strictEqual(failed.body["status"], "pending");
          assert.notStrictEqual((yield* detail(server, id))["pipelineStatus"], "failed");
        }
        const last = jobsOf(yield* claim(server, worker))[0];
        assert.strictEqual(last?.step, "probe");
        assert.strictEqual(last?.jobId, jobId);
        const spent = yield* complete(server, worker, jobId, {
          status: "failed",
          error: "ffprobe exploded",
        });
        assert.strictEqual(spent.body["status"], "failed");
        // Three tries are spent: the probe is not claimed again, and the index step is next.
        const index = jobsOf(yield* claim(server, worker))[0];
        assert.strictEqual(index?.step, "index");
        const done = yield* complete(server, worker, String(index?.jobId));
        assert.strictEqual(done.body["pipelineStatus"], "failed");
        assert.strictEqual((yield* detail(server, id))["pipelineStatus"], "failed");
      }),
    );

    it.effect("hands an expired lease to another worker and fails a spent job", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const id = yield* putFile(server, sample(90, 4), "application/octet-stream", "lease.bin");
        const first = jobsOf(yield* claim(server, worker, "w1"))[0];
        assert.strictEqual(first?.draftId, id);
        // A fresh lease keeps the job.
        assert.strictEqual(jobsOf(yield* claim(server, worker, "w2")).length, 0);
        ageLeases(server, 400);
        const taken = jobsOf(yield* claim(server, worker, "w2"))[0];
        assert.strictEqual(taken?.jobId, first?.jobId);
        // The old holder lost the job.
        const lost = yield* complete(server, worker, String(first?.jobId), { workerId: "w1" });
        assert.strictEqual(lost.status, 409);
        assert.strictEqual(lost.body["code"], "claimed_by_other");

        setAttempts(server, String(first?.jobId), 3);
        ageLeases(server, 400);
        // The spent probe fails; the index step is next, and w3 gets it.
        const next = jobsOf(yield* claim(server, worker, "w3"));
        assert.deepStrictEqual(
          next.map((job) => job.step),
          ["index"],
        );
        const status = yield* api(server, "/api/ingest/status");
        assert.isAtLeast(status.body["counts"]["failed"], 1);
        assert.strictEqual((yield* detail(server, id))["pipelineStatus"], "running");
        yield* complete(server, worker, String(next[0]?.jobId), { workerId: "w3" });
        assert.strictEqual((yield* detail(server, id))["pipelineStatus"], "failed");
      }),
    );

    it.effect("queues a fresh set of jobs on reindex", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const id = yield* putFile(server, text("hello\nworld\n"), "text/plain", "again.txt");
        const first = yield* drain(server, worker);
        assert.deepStrictEqual(
          first.map((job) => job.step),
          ["probe", "summary", "index"],
        );
        assert.strictEqual((yield* detail(server, id))["pipelineStatus"], "done");

        const queued = yield* api(server, `/api/drafts/${id}/reindex`, {
          method: "POST",
          json: {},
        });
        assert.strictEqual(queued.status, 200, JSON.stringify(queued.body));
        assert.strictEqual(queued.body["pipelineTotal"], 3);
        assert.strictEqual((yield* detail(server, id))["pipelineStatus"], "queued");
        const second = yield* drain(server, worker);
        assert.strictEqual(second.length, 3);
        assert.strictEqual((yield* detail(server, id))["pipelineStatus"], "done");

        const missing = yield* api(server, "/api/drafts/nope-nothing/reindex", {
          method: "POST",
          json: {},
        });
        assert.strictEqual(missing.status, 404);
      }),
    );

    it.effect("plans a site_shot job with the site URL", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const page = text("<!doctype html><title>Demo</title><p>hello</p>");
        yield* storeBlob(server, page, "application/octet-stream");
        const made = yield* api(server, "/api/sites", {
          json: { files: [{ path: "index.html", sha256: sha256(page) }], title: "Shot site" },
        });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        assert.strictEqual(made.body["draft"]["pipelineTotal"], 3);
        const job = jobsOf(yield* claim(server, worker))[0];
        assert.strictEqual(job?.step, "site_shot");
        assert.strictEqual(job?.kind, "site");
        assert.match(String(job?.siteUrl), /^http:\/\/127\.0\.0\.1:\d+\/s\//u);
        yield* drain(server, worker);
      }),
    );
  });

  it.layer(serverLayer())("derivatives and the job source", (it) => {
    it.effect("stores a derivative, serves it with an ETag and lists it", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        const id = yield* putFile(server, sample(150, 5), "image/png", "thumbme.png");
        const thumb = sample(64, 9);
        const jobId = yield* holdJob(server, worker, id, "thumb");
        const put = yield* putDerivative(server, worker, id, "thumb", thumb, jobId, {
          "X-Pressbed-Width": "320",
          "X-Pressbed-Height": "180",
        });
        assert.strictEqual(put.status, 200, JSON.stringify(put.body));
        assert.strictEqual(put.body["sha256"], sha256(thumb));

        const served = yield* send(server, `/f/${id}/derivatives/thumb`, { accept: "*/*" });
        assert.strictEqual(served.status, 200);
        assert.isTrue(same(served.bytes, thumb));
        assert.strictEqual(served.headers["content-type"], "image/png");
        assert.strictEqual(served.headers["x-content-type-options"], "nosniff");
        const etag = served.headers["etag"] ?? "";
        assert.include(etag, sha256(thumb));
        const cached = yield* send(server, `/f/${id}/derivatives/thumb`, {
          accept: "*/*",
          headers: { "If-None-Match": etag },
        });
        assert.strictEqual(cached.status, 304);

        const listed = (yield* detail(server, id))["derivatives"] as Record<
          string,
          Record<string, unknown>
        >;
        const thumbInfo = listed["thumb"] ?? {};
        assert.strictEqual(thumbInfo["width"], 320);
        assert.strictEqual(thumbInfo["height"], 180);
        assert.strictEqual(thumbInfo["sizeBytes"], 64);
        assert.match(String(thumbInfo["url"]), /\/derivatives\/thumb$/u);

        const replaced = sample(80, 11);
        const second = yield* putDerivative(server, worker, id, "thumb", replaced, jobId);
        assert.strictEqual(second.status, 200);
        const fresh = yield* send(server, `/f/${id}/derivatives/thumb`, { accept: "*/*" });
        assert.isTrue(same(fresh.bytes, replaced));

        const none = yield* send(server, `/f/${id}/derivatives/poster`, { accept: "*/*" });
        assert.strictEqual(none.status, 404);
        const badKind = yield* putDerivative(server, worker, id, "evil", thumb, jobId);
        assert.strictEqual(badKind.status, 422);
        const noJob = yield* putDerivative(
          server,
          worker,
          "no-such-draft",
          "thumb",
          thumb,
          "doesnotexist00",
        );
        assert.strictEqual(noJob.status, 404);
        yield* complete(server, worker, jobId, { workerId: "w1" });
      }),
    );

    it.effect("sandboxes an SVG card and keeps a private derivative private", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        const id = yield* putFile(server, sample(90, 6), "application/zip", "bundle.zip");
        const svg = text('<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"/>');
        const jobId = yield* holdJob(server, worker, id, "thumb");
        const put = yield* putDerivative(server, worker, id, "zip_card", svg, jobId);
        assert.strictEqual(put.status, 200, JSON.stringify(put.body));
        const served = yield* send(server, `/f/${id}/derivatives/zip_card`, { accept: "*/*" });
        assert.strictEqual(served.status, 200);
        assert.strictEqual(served.headers["content-type"], "image/svg+xml");
        assert.include(served.headers["content-security-policy"] ?? "", "sandbox");
        // A private draft needs a login: the derivative is no way around it.
        const anonymous = yield* send(server, `/f/${id}/derivatives/zip_card`, {
          accept: "*/*",
          token: null,
        });
        assert.notStrictEqual(anonymous.status, 200);
      }),
    );

    it.effect("lists and pages every ZIP entry the probe kept, not only the card names", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        const id = yield* putFile(server, sample(90, 8), "application/zip", "many.zip");
        const names = Array.from(
          { length: 150 },
          (_, at) => `src/file-${String(at).padStart(3, "0")}.ts`,
        );
        const jobId = yield* holdJob(server, worker, id, "probe");
        const done = yield* complete(server, worker, jobId, {
          workerId: "w1",
          mediaMeta: { zip: { entries: 150, total: 150, names } },
        });
        assert.strictEqual(done.status, 200, JSON.stringify(done.body));
        const first = yield* api(server, `/api/drafts/${id}/files?offset=0&limit=64`);
        assert.strictEqual(first.status, 200, JSON.stringify(first.body));
        assert.strictEqual(first.body["total"], 150);
        assert.strictEqual(first.body["files"].length, 64);
        const last = yield* api(server, `/api/drafts/${id}/files?offset=128&limit=64`);
        assert.strictEqual(last.body["files"].length, 22);
        assert.strictEqual(last.body["files"][21]["path"], "src/file-149.ts");
        // A file that is not an archive has no list.
        const image = yield* putFile(server, sample(60, 9), "image/png", "plain.png");
        assert.strictEqual((yield* api(server, `/api/drafts/${image}/files`)).status, 422);
      }),
    );

    it.effect("counts and pages every entry of an archive bigger than the probe's name cap", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        const all = Array.from(
          { length: 5200 },
          (_, at) => `pkg/file-${String(at).padStart(4, "0")}`,
        );
        const id = yield* putFile(server, zipOf(all), "application/zip", "huge.zip");
        const jobId = yield* holdJob(server, worker, id, "probe");
        // The probe keeps 5,000 names and says the list was cut.
        const done = yield* complete(server, worker, jobId, {
          workerId: "w1",
          mediaMeta: {
            zip: { entries: 5200, total: 5200, truncated: true, names: all.slice(0, 5000) },
          },
        });
        assert.strictEqual(done.status, 200, JSON.stringify(done.body));
        const first = yield* api(server, `/api/drafts/${id}/files?offset=0&limit=64`);
        assert.strictEqual(first.body["total"], 5200);
        assert.strictEqual(first.body["files"].length, 64);
        const tail = yield* api(server, `/api/drafts/${id}/files?offset=5184&limit=64`);
        assert.strictEqual(tail.body["files"].length, 16);
        assert.strictEqual(tail.body["files"][15]["path"], "pkg/file-5199");
      }),
    );

    it.effect("reads the entries of an archive probed under the older 200-name cap again", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        const all = Array.from(
          { length: 260 },
          (_, at) => `old/file-${String(at).padStart(3, "0")}`,
        );
        const id = yield* putFile(server, zipOf(all), "application/zip", "old.zip");
        const jobId = yield* holdJob(server, worker, id, "probe");
        // An older worker kept 200 names and the real total, with no `truncated` flag.
        const done = yield* complete(server, worker, jobId, {
          workerId: "w1",
          mediaMeta: { zip: { entries: 260, total: 260, names: all.slice(0, 200) } },
        });
        assert.strictEqual(done.status, 200, JSON.stringify(done.body));
        const last = yield* api(server, `/api/drafts/${id}/files?offset=192&limit=64`);
        assert.strictEqual(last.body["total"], 260);
        assert.strictEqual(last.body["files"].length, 64);
        assert.strictEqual(last.body["files"][63]["path"], "old/file-255");
        const end = yield* api(server, `/api/drafts/${id}/files?offset=256&limit=64`);
        assert.strictEqual(end.body["files"].length, 4);
      }),
    );

    it.effect("takes a derivative only from the worker that holds a live job that makes it", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const id = yield* putFile(server, sample(120, 21), "image/png", "tied.png");
        const other = yield* putFile(server, sample(120, 22), "image/png", "other.png");
        const bytes = sample(40, 4);
        const stored = (kind: string) =>
          Effect.map(
            send(server, `/f/${id}/derivatives/${kind}`, { accept: "*/*" }),
            (res) => res.status,
          );

        // The probe step makes no derivative, and neither does a job that nobody holds.
        const probe = yield* holdJob(server, worker, id, "probe");
        const wrongStep = yield* putDerivative(server, worker, id, "thumb", bytes, probe);
        assert.strictEqual(wrongStep.status, 409, JSON.stringify(wrongStep.body));
        assert.strictEqual(wrongStep.body["code"], "wrong_step");
        yield* complete(server, worker, probe, { workerId: "w1" });
        const done = yield* putDerivative(server, worker, id, "thumb", bytes, probe);
        assert.strictEqual(done.status, 409);
        assert.strictEqual(done.body["code"], "not_running");

        const jobId = yield* holdJob(server, worker, id, "thumb");
        // No job id, or no worker id.
        const noJob = yield* putDerivative(server, worker, id, "thumb", bytes, undefined);
        assert.strictEqual(noJob.status, 422, JSON.stringify(noJob.body));
        const noWorker = yield* putDerivative(server, worker, id, "thumb", bytes, undefined, {
          "X-Pressbed-Job": jobId,
        });
        assert.strictEqual(noWorker.status, 422);
        // Another worker, an unknown job and a job of another draft.
        const stolen = yield* putDerivative(server, worker, id, "thumb", bytes, jobId, {}, "w2");
        assert.strictEqual(stolen.status, 409);
        assert.strictEqual(stolen.body["code"], "claimed_by_other");
        const unknown = yield* putDerivative(server, worker, id, "thumb", bytes, "doesnotexist00");
        assert.strictEqual(unknown.status, 404);
        const foreign = yield* putDerivative(server, worker, other, "thumb", bytes, jobId);
        assert.strictEqual(foreign.status, 409);
        assert.strictEqual(foreign.body["code"], "wrong_draft");
        // The kind must be one that the step makes.
        const wrongKind = yield* putDerivative(server, worker, id, "site_shot", bytes, jobId);
        assert.strictEqual(wrongKind.status, 409);
        assert.strictEqual(wrongKind.body["code"], "wrong_step");
        assert.strictEqual(yield* stored("thumb"), 404);

        // An expired lease loses the right to write.
        ageLeases(server, 400);
        const expired = yield* putDerivative(server, worker, id, "thumb", bytes, jobId);
        assert.strictEqual(expired.status, 409);
        assert.strictEqual(expired.body["code"], "lease_expired");
        assert.strictEqual(yield* stored("thumb"), 404);
        // The holder keeps it with a heartbeat. The version comes from the job, not the header.
        const beat = yield* api(server, "/api/ingest/heartbeat", {
          token: worker,
          json: { jobId, workerId: "w1" },
        });
        assert.strictEqual(beat.status, 200, JSON.stringify(beat.body));
        const ok = yield* putDerivative(server, worker, id, "thumb", bytes, jobId, {
          "X-Pressbed-Version": "9",
        });
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body["version"], 1);
        assert.strictEqual(yield* stored("thumb"), 200);

        // A trashed draft takes nothing more.
        const trashed = yield* api(server, `/api/drafts/${id}/trash`, { method: "POST", json: {} });
        assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
        const late = yield* putDerivative(server, worker, id, "thumb", sample(41, 5), jobId);
        assert.strictEqual(late.status, 409);
        assert.strictEqual(late.body["code"], "draft_gone");
        yield* drain(server, worker);
      }),
    );

    it.effect("drops jobs, derivatives and index rows when a draft is purged", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        const id = yield* putFile(server, sample(110, 16), "image/png", "purge-me.png");
        const jobId = yield* holdJob(server, worker, id, "thumb");
        const put = yield* putDerivative(server, worker, id, "thumb", sample(33, 3), jobId);
        assert.strictEqual(put.status, 200, JSON.stringify(put.body));
        const trashed = yield* api(server, `/api/drafts/${id}/trash`, { method: "POST", json: {} });
        assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
        const purged = yield* api(server, `/api/drafts/${id}/purge`, { method: "DELETE" });
        assert.strictEqual(purged.status, 200, JSON.stringify(purged.body));

        const gone = yield* send(server, `/f/${id}/derivatives/thumb`, { accept: "*/*" });
        assert.strictEqual(gone.status, 404);
        withDb(
          server,
          (db) => {
            for (const table of ["ingest_jobs", "draft_derivatives", "asset_search"]) {
              const row = db
                .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE draft_id = ?`)
                .get(id);
              assert.strictEqual(row?.["n"], 0, table);
            }
          },
          true,
        );
      }),
    );

    it.effect("streams the job source with Range and HEAD, only while it runs", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const data = sample(1000, 8);
        yield* putFile(server, data, "application/octet-stream", "source.bin");
        const job = jobsOf(yield* claim(server, worker))[0];
        const url = String(job?.sourceUrl);

        const whole = yield* send(server, url, { token: worker, accept: "*/*" });
        assert.strictEqual(whole.status, 200);
        assert.isTrue(same(whole.bytes, data));
        assert.strictEqual(whole.headers["cache-control"], "no-store");
        const part = yield* send(server, url, {
          token: worker,
          accept: "*/*",
          headers: { Range: "bytes=10-19" },
        });
        assert.strictEqual(part.status, 206);
        assert.strictEqual(part.headers["content-range"], "bytes 10-19/1000");
        assert.isTrue(same(part.bytes, data.slice(10, 20)));
        const head = yield* send(server, url, { token: worker, method: "HEAD", accept: "*/*" });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers["content-length"], "1000");
        assert.strictEqual(head.bytes.length, 0);
        const beyond = yield* send(server, url, {
          token: worker,
          accept: "*/*",
          headers: { Range: "bytes=5000-6000" },
        });
        assert.strictEqual(beyond.status, 416);

        const finished = yield* complete(server, worker, String(job?.jobId));
        assert.strictEqual(finished.status, 200);
        const closed = yield* send(server, url, { token: worker, accept: "*/*" });
        assert.strictEqual(closed.status, 404);
      }),
    );
  });

  it.layer(serverLayer())("scopes and the read-only fence", (it) => {
    it.effect("lets only a worker key reach the ingest routes, and any key the status", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        const ro = yield* key(server, "ro");
        const rw = yield* key(server, "rw");
        const id = yield* putFile(server, sample(60, 12), "image/png", "scope.png");
        const job = jobsOf(yield* claim(server, worker))[0];
        const jobId = String(job?.jobId);

        const routes: ReadonlyArray<
          readonly [string, string, Record<string, unknown> | undefined]
        > = [
          ["POST", "/api/ingest/claim", { limit: 1 }],
          ["POST", "/api/ingest/heartbeat", { jobId }],
          ["POST", "/api/ingest/complete", { jobId: "doesnotexist00", status: "done" }],
          ["GET", `/api/ingest/jobs/${jobId}/source`, undefined],
          ["PUT", `/api/ingest/derivatives/${id}/thumb`, undefined],
        ];
        for (const [method, path, body] of routes) {
          for (const [label, token] of [
            ["ro", ro],
            ["rw", rw],
          ] as const) {
            const denied = yield* send(server, path, {
              method,
              token,
              accept: "*/*",
              ...(body === undefined ? { bytes: sample(4, 1) } : { json: body }),
            });
            assert.strictEqual(denied.status, 403, `${label} ${method} ${path}`);
          }
          const anonymous = yield* send(server, path, {
            method,
            token: null,
            accept: "*/*",
            ...(body === undefined ? { bytes: sample(4, 1) } : { json: body }),
          });
          assert.strictEqual(anonymous.status, 401, `anonymous ${method} ${path}`);
        }

        for (const token of [worker, ro, rw, undefined]) {
          const status = yield* api(
            server,
            "/api/ingest/status",
            token === undefined ? {} : { token },
          );
          assert.strictEqual(status.status, 200, `status ${token ?? "bootstrap"}`);
          assert.isDefined(status.body["counts"]);
        }
        const noStatus = yield* send(server, "/api/ingest/status", { token: null });
        assert.strictEqual(noStatus.status, 401);

        // A worker key reads no drafts and cannot reindex.
        const draftRead = yield* api(server, `/api/drafts/${id}`, { token: worker });
        assert.strictEqual(draftRead.status, 403);
        for (const [label, token] of [
          ["ro", ro],
          ["worker", worker],
        ] as const) {
          const reindex = yield* api(server, `/api/drafts/${id}/reindex`, {
            method: "POST",
            token,
            json: {},
          });
          assert.strictEqual(reindex.status, 403, `${label} reindex`);
        }
        const allowed = yield* api(server, `/api/drafts/${id}/reindex`, {
          method: "POST",
          token: rw,
          json: {},
        });
        assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.body));
        yield* drain(server, worker);
      }),
    );

    it.effect("answers 503 read_only on every ingest write and keeps the reads open", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        const id = yield* putFile(server, sample(70, 13), "image/png", "frozen.png");
        const job = jobsOf(yield* claim(server, worker))[0];
        const jobId = String(job?.jobId);
        const frozen = yield* api(server, "/api/admin/read-only", { json: { readOnly: true } });
        assert.strictEqual(frozen.status, 200);
        yield* Effect.gen(function* () {
          const writes: ReadonlyArray<readonly [string, string]> = [
            ["POST", "/api/ingest/claim"],
            ["POST", "/api/ingest/heartbeat"],
            ["POST", "/api/ingest/complete"],
            ["PUT", `/api/ingest/derivatives/${id}/thumb`],
            ["POST", `/api/drafts/${id}/reindex`],
          ];
          for (const [method, path] of writes) {
            const blocked = yield* api(server, path, {
              method,
              ...(path.startsWith("/api/ingest/") ? { token: worker } : {}),
              ...(method === "PUT" ? { bytes: sample(8, 2) } : { json: { jobId } }),
            });
            assert.strictEqual(blocked.status, 503, `${method} ${path}`);
            assert.strictEqual(blocked.body["code"], "read_only");
          }
          const status = yield* api(server, "/api/ingest/status");
          assert.strictEqual(status.status, 200);
          const source = yield* send(server, `/api/ingest/jobs/${jobId}/source`, {
            token: worker,
            accept: "*/*",
          });
          assert.strictEqual(source.status, 200);
        }).pipe(
          Effect.ensuring(
            api(server, "/api/admin/read-only", { json: { readOnly: false } }).pipe(Effect.ignore),
          ),
        );
        yield* drain(server, worker);
      }),
    );
  });

  it.layer(serverLayer())("search", (it) => {
    it.effect("finds a file by name before any worker ran, and by what a worker found", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const id = yield* putFile(server, text("plain"), "text/plain", "xylophone-sheet.txt");
        const other = yield* putFile(server, text("other"), "text/plain", "plain.txt");

        // A substring of the name, with 3 or more characters, then 1 or 2.
        assert.deepStrictEqual(yield* search(server, "ylophone"), [id]);
        assert.deepStrictEqual(yield* search(server, "xy"), [id]);
        assert.deepStrictEqual(yield* search(server, "q"), []);
        assert.include(yield* search(server, "plain"), other);

        const jobs = yield* drain(server, worker);
        assert.isAtLeast(jobs.length, 3);
        assert.deepStrictEqual(yield* search(server, "marmoset"), []);

        const summaryJob = jobsOf(
          yield* api(server, `/api/drafts/${id}/reindex`, { method: "POST", json: {} }).pipe(
            Effect.flatMap(() => claim(server, worker, "w1", 10)),
          ),
        )[0];
        assert.strictEqual(summaryJob?.step, "probe");
        yield* complete(server, worker, String(summaryJob?.jobId));
        const summary = jobsOf(yield* claim(server, worker))[0];
        assert.strictEqual(summary?.step, "summary");
        yield* complete(server, worker, String(summary?.jobId), {
          autoSummary: "A marmoset sings quarterly.",
        });
        const index = jobsOf(yield* claim(server, worker))[0];
        assert.strictEqual(index?.step, "index");
        yield* complete(server, worker, String(index?.jobId), {
          filenames: ["inner/zebra-notes.md"],
        });
        assert.deepStrictEqual(yield* search(server, "marmoset"), [id]);
        assert.deepStrictEqual(yield* search(server, "zebra"), [id]);
        const found = yield* detail(server, id);
        assert.strictEqual(found["autoSummary"], "A marmoset sings quarterly.");
      }),
    );

    it.effect("searches a transcript and treats % and _ as plain characters", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const worker = yield* key(server, "worker");
        yield* drain(server, worker);
        const id = yield* putFile(server, sample(80, 14), "audio/mpeg", "100%_done.mp3");
        const other = yield* putFile(server, sample(81, 15), "audio/mpeg", "1000-done.mp3");
        const probe = jobsOf(yield* claim(server, worker))[0];
        assert.strictEqual(probe?.draftId, id);
        yield* complete(server, worker, String(probe?.jobId));
        const transcript = jobsOf(yield* claim(server, worker))[0];
        assert.strictEqual(transcript?.step, "transcript");
        yield* complete(server, worker, String(transcript?.jobId), {
          transcript: "the quokka crossed the river at dawn",
        });
        assert.deepStrictEqual(yield* search(server, "quokka"), [id]);

        // The query parser keeps letters and digits only, so a wildcard never reaches the index.
        for (const wildcard of ["%", "_", "%%", "\\"]) {
          const hits = yield* search(server, wildcard);
          assert.notInclude(hits, id, wildcard);
          assert.notInclude(hits, other, wildcard);
        }
        assert.deepStrictEqual(yield* search(server, "1000"), [other]);
        assert.sameMembers(yield* search(server, "done"), [id, other]);
        yield* drain(server, worker);
      }),
    );
  });
});
