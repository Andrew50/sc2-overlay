import assert from "node:assert/strict";
import { test } from "node:test";
import { conflictRelativePath, isConflictCopy, planSync, type SyncAction } from "../../src/core/sync/plan";

const LOCAL = "local-hash";
const REMOTE = "remote-hash";
const SAME = "same-hash";
const BASE = "base-hash";

function byPath(actions: SyncAction[]): Record<string, SyncAction> {
  return Object.fromEntries(actions.map((action) => [action.path, action]));
}

test("uploads a file that exists only locally", () => {
  const actions = planSync({
    local: { "tvt/core.json": LOCAL },
    remote: {},
    baseline: {}
  });
  assert.deepEqual(actions, [{ type: "upload", path: "tvt/core.json", ifMatch: null }]);
});

test("uploads a local edit when the server still matches the baseline", () => {
  const actions = planSync({
    local: { "tvt/core.json": LOCAL },
    remote: { "tvt/core.json": BASE },
    baseline: { "tvt/core.json": BASE }
  });
  assert.deepEqual(actions, [{ type: "upload", path: "tvt/core.json", ifMatch: BASE }]);
});

test("downloads a file that exists only on the server", () => {
  const actions = planSync({
    local: {},
    remote: { "zvp/open.json": REMOTE },
    baseline: {}
  });
  assert.deepEqual(actions, [{ type: "download", path: "zvp/open.json", sha256: REMOTE }]);
});

test("downloads a remote edit when the local file still matches the baseline", () => {
  const actions = planSync({
    local: { "zvp/open.json": BASE },
    remote: { "zvp/open.json": REMOTE },
    baseline: { "zvp/open.json": BASE }
  });
  assert.deepEqual(actions, [{ type: "download", path: "zvp/open.json", sha256: REMOTE }]);
});

test("deletes the local file when the server deleted an unchanged copy", () => {
  const actions = planSync({
    local: { "old.json": BASE },
    remote: {},
    baseline: { "old.json": BASE }
  });
  assert.deepEqual(actions, [{ type: "delete-local", path: "old.json" }]);
});

test("deletes the remote file when this device deleted an unchanged copy", () => {
  const actions = planSync({
    local: {},
    remote: { "old.json": BASE },
    baseline: { "old.json": BASE }
  });
  assert.deepEqual(actions, [{ type: "delete-remote", path: "old.json", ifMatch: BASE }]);
});

test("matching hashes with an empty baseline are adopted without a transfer", () => {
  const actions = planSync({
    local: { "a.json": SAME },
    remote: { "a.json": SAME },
    baseline: {}
  });
  assert.deepEqual(actions, [{ type: "adopt", path: "a.json", sha256: SAME }]);
});

test("matching hashes that already match the baseline produce no action", () => {
  const actions = planSync({
    local: { "a.json": SAME },
    remote: { "a.json": SAME },
    baseline: { "a.json": SAME }
  });
  assert.deepEqual(actions, []);
});

test("both sides editing the same file keeps the server copy and marks a conflict", () => {
  const actions = planSync({
    local: { "a.json": LOCAL },
    remote: { "a.json": REMOTE },
    baseline: { "a.json": BASE }
  });
  assert.deepEqual(actions, [{ type: "conflict", path: "a.json", remoteSha256: REMOTE }]);
});

test("first sync with an empty baseline uploads, downloads, adopts, and conflicts per file", () => {
  const actions = byPath(
    planSync({
      local: {
        "only-local.json": LOCAL,
        "same.json": SAME,
        "diverged.json": LOCAL
      },
      remote: {
        "only-remote.json": REMOTE,
        "same.json": SAME,
        "diverged.json": REMOTE
      },
      baseline: {}
    })
  );

  assert.deepEqual(actions["only-local.json"], { type: "upload", path: "only-local.json", ifMatch: null });
  assert.deepEqual(actions["only-remote.json"], {
    type: "download",
    path: "only-remote.json",
    sha256: REMOTE
  });
  assert.deepEqual(actions["same.json"], { type: "adopt", path: "same.json", sha256: SAME });
  assert.deepEqual(actions["diverged.json"], {
    type: "conflict",
    path: "diverged.json",
    remoteSha256: REMOTE
  });
});

test("a local edit against a remote delete is a conflict with no server file", () => {
  const actions = planSync({
    local: { "a.json": LOCAL },
    remote: {},
    baseline: { "a.json": BASE }
  });
  assert.deepEqual(actions, [{ type: "conflict", path: "a.json", remoteSha256: null }]);
});

test("a remote edit against a local delete downloads the server file", () => {
  const actions = planSync({
    local: {},
    remote: { "a.json": REMOTE },
    baseline: { "a.json": BASE }
  });
  assert.deepEqual(actions, [{ type: "download", path: "a.json", sha256: REMOTE }]);
});

test("conflict copies are ignored on every side", () => {
  const conflict = conflictRelativePath("tvt/core.json", "ab12cd34");
  assert.equal(conflict, "tvt/core.conflict-ab12cd34.json");
  assert.equal(isConflictCopy(conflict), true);
  assert.equal(isConflictCopy("tvt/core.json"), false);

  const actions = planSync({
    local: { [conflict]: LOCAL, "tvt/core.json": SAME },
    remote: { [conflict]: REMOTE, "tvt/core.json": SAME },
    baseline: { [conflict]: BASE, "tvt/core.json": SAME }
  });
  assert.deepEqual(actions, [{ type: "forget", path: conflict }]);
});

test("unsafe remote paths are forgotten from the baseline and otherwise ignored", () => {
  const actions = planSync({
    local: { "../secret.json": LOCAL, "ok.json": SAME },
    remote: { "../secret.json": REMOTE, "ok.json": SAME },
    baseline: { "../secret.json": BASE }
  });
  assert.deepEqual(actions, [
    { type: "forget", path: "../secret.json" },
    { type: "adopt", path: "ok.json", sha256: SAME }
  ]);
});

test("a baseline entry for a file gone on both sides is forgotten", () => {
  const actions = planSync({
    local: {},
    remote: {},
    baseline: { "gone.json": BASE }
  });
  assert.deepEqual(actions, [{ type: "forget", path: "gone.json" }]);
});
