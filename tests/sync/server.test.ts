import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSyncListener } from "../../sync-server/src/server";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function withServer(fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "sc2-sync-"));
  const server: Server = createServer(createSyncListener(dataDir));
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function requestStatus(baseUrl: string, requestPath: string): Promise<number> {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: requestPath,
        method: "GET"
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("rejects path traversal, absolute paths, and non-json names", async () => {
  await withServer(async (baseUrl) => {
    const paths = [
      "/v1/files/../secret.json",
      "/v1/files/foo/../../secret.json",
      "/v1/files/%2e%2e/secret.json",
      "/v1/files/%2e%2e%2fsecret.json",
      "/v1/files/foo.txt",
      "/v1/files//nested.json",
      "/v1/files/..%5Csecret.json"
    ];
    for (const requestPath of paths) {
      const status = await requestStatus(baseUrl, requestPath);
      assert.equal(status, 400, requestPath);
    }
  });
});

test("manifest reports the sha256 of stored json files", async () => {
  await withServer(async (baseUrl) => {
    const body = '{"race":"terran"}\n';
    const created = await fetch(`${baseUrl}/v1/files/tvt/core.json`, {
      method: "PUT",
      headers: { "if-none-match": "*" },
      body
    });
    assert.equal(created.status, 201);

    const manifestResponse = await fetch(`${baseUrl}/v1/manifest`);
    assert.equal(manifestResponse.status, 200);
    const manifest = (await manifestResponse.json()) as {
      files: Array<{ path: string; sha256: string; bytes: number }>;
    };
    assert.equal(manifest.files.length, 1);
    assert.equal(manifest.files[0]?.path, "tvt/core.json");
    assert.equal(manifest.files[0]?.sha256, sha256(body));
    assert.equal(manifest.files[0]?.bytes, Buffer.byteLength(body));
  });
});

test("conditional put creates, updates, and returns 412 when the hash does not match", async () => {
  await withServer(async (baseUrl) => {
    const original = '{"step":1}\n';
    const updated = '{"step":2}\n';
    const created = await fetch(`${baseUrl}/v1/files/build.json`, {
      method: "PUT",
      headers: { "if-none-match": "*" },
      body: original
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { sha256: string };
    assert.equal(createdBody.sha256, sha256(original));

    const duplicate = await fetch(`${baseUrl}/v1/files/build.json`, {
      method: "PUT",
      headers: { "if-none-match": "*" },
      body: updated
    });
    assert.equal(duplicate.status, 412);
    const duplicateBody = (await duplicate.json()) as { sha256: string };
    assert.equal(duplicateBody.sha256, sha256(original));

    const stale = await fetch(`${baseUrl}/v1/files/build.json`, {
      method: "PUT",
      headers: { "if-match": "deadbeef" },
      body: updated
    });
    assert.equal(stale.status, 412);
    const staleBody = (await stale.json()) as { sha256: string };
    assert.equal(staleBody.sha256, sha256(original));

    const replaced = await fetch(`${baseUrl}/v1/files/build.json`, {
      method: "PUT",
      headers: { "if-match": sha256(original) },
      body: updated
    });
    assert.equal(replaced.status, 200);
    const replacedBody = (await replaced.json()) as { sha256: string };
    assert.equal(replacedBody.sha256, sha256(updated));

    const fetched = await fetch(`${baseUrl}/v1/files/build.json`);
    assert.equal(await fetched.text(), updated);
  });
});

test("delete requires a matching hash", async () => {
  await withServer(async (baseUrl) => {
    const body = "{}\n";
    await fetch(`${baseUrl}/v1/files/build.json`, {
      method: "PUT",
      headers: { "if-none-match": "*" },
      body
    });

    const wrong = await fetch(`${baseUrl}/v1/files/build.json`, {
      method: "DELETE",
      headers: { "if-match": "nope" }
    });
    assert.equal(wrong.status, 412);

    const removed = await fetch(`${baseUrl}/v1/files/build.json`, {
      method: "DELETE",
      headers: { "if-match": sha256(body) }
    });
    assert.equal(removed.status, 200);

    const missing = await fetch(`${baseUrl}/v1/files/build.json`);
    assert.equal(missing.status, 404);
  });
});

test("health responds ok", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });
});
