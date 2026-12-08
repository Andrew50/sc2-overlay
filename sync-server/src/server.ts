import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

export const MAX_BODY_BYTES = 1024 * 1024;

export interface ManifestFile {
  path: string;
  sha256: string;
  bytes: number;
  mtime: string;
}

interface ResolvedBuildPath {
  relative: string;
  absolute: string;
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function createSyncListener(dataDir: string): (req: IncomingMessage, res: ServerResponse) => void {
  const root = path.resolve(dataDir);
  mkdirSync(root, { recursive: true });

  return (req, res) => {
    void handleRequest(root, req, res).catch((error: unknown) => {
      console.error("[sync-server] request failed", error);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal error" });
      }
    });
  };
}

async function handleRequest(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  // Use the raw request target. WHATWG URL collapses ".." before we can reject it.
  const pathname = rawPathname(req.url ?? "/");

  if (method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === "GET" && pathname === "/v1/manifest") {
    sendJson(res, 200, { files: listManifest(root) });
    return;
  }

  if (pathname === "/v1/files" || pathname === "/v1/files/") {
    sendJson(res, 400, { error: "invalid path" });
    return;
  }

  if (pathname.startsWith("/v1/files/")) {
    const resolved = resolveBuildPath(root, pathname.slice("/v1/files/".length));
    if (!resolved.ok) {
      sendJson(res, resolved.status, { error: resolved.error });
      return;
    }

    if (method === "GET") {
      if (!existsSync(resolved.absolute)) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      const bytes = readFileSync(resolved.absolute);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        etag: `"${sha256(bytes)}"`,
        "content-length": bytes.length
      });
      res.end(bytes);
      return;
    }

    if (method === "PUT") {
      await handlePut(req, res, resolved);
      return;
    }

    if (method === "DELETE") {
      handleDelete(req, res, resolved);
      return;
    }

    sendJson(res, 405, { error: "method not allowed" });
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handlePut(
  req: IncomingMessage,
  res: ServerResponse,
  resolved: ResolvedBuildPath
): Promise<void> {
  const ifMatch = headerValue(req, "if-match");
  const ifNone = headerValue(req, "if-none-match");
  if (ifMatch && ifNone) {
    sendJson(res, 400, { error: "send only one precondition" });
    return;
  }
  if (!ifMatch && !ifNone) {
    sendJson(res, 428, { error: "precondition required" });
    return;
  }

  const body = await readBody(req, MAX_BODY_BYTES);
  if (body === "too-large") {
    sendJson(res, 413, { error: "body too large" });
    return;
  }

  const exists = existsSync(resolved.absolute);
  const current = exists ? sha256(readFileSync(resolved.absolute)) : null;

  if (ifNone?.trim() === "*") {
    if (exists) {
      sendJson(res, 412, { error: "precondition failed", sha256: current });
      return;
    }
  } else if (ifMatch) {
    if (!exists || unquote(ifMatch) !== current) {
      sendJson(res, 412, { error: "precondition failed", sha256: current });
      return;
    }
  } else {
    sendJson(res, 428, { error: "precondition required" });
    return;
  }

  mkdirSync(path.dirname(resolved.absolute), { recursive: true });
  writeFileSync(resolved.absolute, body);
  const digest = sha256(body);
  sendJson(res, exists ? 200 : 201, {
    path: resolved.relative,
    sha256: digest,
    bytes: body.length
  });
}

function handleDelete(req: IncomingMessage, res: ServerResponse, resolved: ResolvedBuildPath): void {
  const ifMatch = headerValue(req, "if-match");
  if (!ifMatch) {
    sendJson(res, 428, { error: "precondition required" });
    return;
  }

  const exists = existsSync(resolved.absolute);
  const current = exists ? sha256(readFileSync(resolved.absolute)) : null;
  if (!exists || unquote(ifMatch) !== current) {
    sendJson(res, 412, { error: "precondition failed", sha256: current });
    return;
  }

  rmSync(resolved.absolute);
  sendJson(res, 200, { ok: true });
}

function listManifest(root: string): ManifestFile[] {
  const files: ManifestFile[] = [];
  walk(root, "");

  function walk(dir: string, prefix: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute, relative);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }
      const bytes = readFileSync(absolute);
      const stat = statSync(absolute);
      files.push({
        path: relative,
        sha256: sha256(bytes),
        bytes: stat.size,
        mtime: new Date(stat.mtimeMs).toISOString()
      });
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

function resolveBuildPath(
  root: string,
  rawRelative: string
): ({ ok: true } & ResolvedBuildPath) | { ok: false; status: number; error: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRelative);
  } catch {
    return { ok: false, status: 400, error: "invalid path" };
  }

  if (
    !decoded ||
    decoded.length > 512 ||
    decoded.includes("\\") ||
    decoded.includes("\0") ||
    decoded.startsWith("/") ||
    path.posix.isAbsolute(decoded) ||
    path.win32.isAbsolute(decoded) ||
    /^[a-zA-Z]:/.test(decoded)
  ) {
    return { ok: false, status: 400, error: "invalid path" };
  }

  const parts = decoded.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return { ok: false, status: 400, error: "invalid path" };
  }
  if (!decoded.endsWith(".json")) {
    return { ok: false, status: 400, error: "invalid path" };
  }

  const absolute = path.resolve(root, ...parts);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (absolute !== root && !absolute.startsWith(rootPrefix)) {
    return { ok: false, status: 400, error: "invalid path" };
  }

  return { ok: true, relative: parts.join("/"), absolute };
}

function rawPathname(url: string): string {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | "too-large"> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      req.destroy();
      return "too-large";
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length
  });
  res.end(payload);
}
