import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  conflictRelativePath,
  isConflictCopy,
  isSafeBuildPath,
  planSync,
  type SyncAction
} from "../src/core/sync/plan";

const POLL_INTERVAL_MS = 15_000;
const DEBOUNCE_MS = 1_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PRECONDITION_RETRIES = 3;

interface SyncSettings {
  baseUrl: string;
  accessClientId: string;
  accessClientSecret: string;
}

interface SyncState {
  deviceId: string;
  files: Record<string, string>;
}

interface ManifestFile {
  path: string;
  sha256: string;
}

export interface BuildSyncHandle {
  stop: () => void;
  notifyFocus: () => void;
}

export function startBuildSync(options: {
  dataRoot: string;
  buildsDir: string;
  reload: () => void;
}): BuildSyncHandle {
  const settings = loadSettings(options.dataRoot);
  if (!settings) {
    return {
      stop: () => undefined,
      notifyFocus: () => undefined
    };
  }

  const statePath = path.join(options.dataRoot, "sync-state.json");
  const state = loadState(statePath);
  let stopped = false;
  let running = false;
  let pending = false;
  let debounce: NodeJS.Timeout | null = null;
  let watcher: FSWatcher | null = null;

  const schedule = (): void => {
    if (stopped) {
      return;
    }
    if (debounce) {
      clearTimeout(debounce);
    }
    debounce = setTimeout(() => {
      debounce = null;
      void syncNow();
    }, DEBOUNCE_MS);
  };

  const syncNow = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      do {
        pending = false;
        await reconcile();
      } while (pending && !stopped);
    } catch (error) {
      console.warn(`[sync] ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  };

  const reconcile = async (): Promise<void> => {
    for (let attempt = 0; attempt < MAX_PRECONDITION_RETRIES; attempt += 1) {
      const remote = await fetchManifest(settings);
      const local = await listLocalFiles(options.buildsDir);
      const actions = planSync({ local, remote, baseline: state.files });
      const result = await applyActions(settings, options.buildsDir, state, actions);
      saveState(statePath, state);
      if (result.reload && !stopped) {
        try {
          options.reload();
        } catch (error) {
          console.warn(
            `[sync] reload failed: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      if (result.retry) {
        continue;
      }
      return;
    }
    console.warn("[sync] precondition failed after retries");
  };

  mkdirSync(options.buildsDir, { recursive: true });
  try {
    watcher = watch(options.buildsDir, { recursive: true }, () => schedule());
    watcher.on("error", (error) => {
      console.warn(`[sync] watch failed: ${error.message}`);
    });
  } catch (error) {
    console.warn(`[sync] watch unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }

  const poll = setInterval(() => {
    void syncNow();
  }, POLL_INTERVAL_MS);
  void syncNow();

  console.log(`[sync] enabled for ${new URL(settings.baseUrl).host}`);

  return {
    notifyFocus: () => schedule(),
    stop: () => {
      stopped = true;
      if (debounce) {
        clearTimeout(debounce);
      }
      clearInterval(poll);
      watcher?.close();
    }
  };
}

async function applyActions(
  settings: SyncSettings,
  buildsDir: string,
  state: SyncState,
  actions: SyncAction[]
): Promise<{ reload: boolean; retry: boolean }> {
  let reload = false;
  for (const action of actions) {
    if (action.type === "adopt") {
      state.files[action.path] = action.sha256;
      continue;
    }
    if (action.type === "forget") {
      delete state.files[action.path];
      continue;
    }
    if (action.type === "upload") {
      const uploaded = await uploadFile(settings, buildsDir, action.path, action.ifMatch);
      if (uploaded === "retry") {
        return { reload, retry: true };
      }
      if (uploaded) {
        state.files[action.path] = uploaded;
      }
      continue;
    }
    if (action.type === "download") {
      const downloaded = await downloadFile(settings, buildsDir, action.path, action.sha256);
      if (downloaded === "retry") {
        return { reload, retry: true };
      }
      if (downloaded) {
        state.files[action.path] = downloaded;
        reload = true;
      }
      continue;
    }
    if (action.type === "delete-remote") {
      const removed = await deleteRemote(settings, action.path, action.ifMatch);
      if (removed === "retry") {
        return { reload, retry: true };
      }
      if (removed) {
        delete state.files[action.path];
      }
      continue;
    }
    if (action.type === "delete-local") {
      deleteLocal(buildsDir, action.path);
      delete state.files[action.path];
      reload = true;
      continue;
    }

    const conflicted = await applyConflict(settings, buildsDir, state.deviceId, action.path, action.remoteSha256);
    if (conflicted === "retry") {
      return { reload, retry: true };
    }
    if (conflicted === null) {
      delete state.files[action.path];
    } else {
      state.files[action.path] = conflicted;
    }
    reload = true;
  }
  return { reload, retry: false };
}

async function applyConflict(
  settings: SyncSettings,
  buildsDir: string,
  deviceId: string,
  relativePath: string,
  remoteSha256: string | null
): Promise<string | null | "retry"> {
  const absolute = localPath(buildsDir, relativePath);
  if (existsSync(absolute)) {
    const bytes = readFileSync(absolute);
    const conflictPath = localPath(buildsDir, conflictRelativePath(relativePath, deviceId));
    mkdirSync(path.dirname(conflictPath), { recursive: true });
    writeFileSync(conflictPath, bytes);
    console.warn(`[sync] conflict on ${relativePath}; kept local bytes at ${path.basename(conflictPath)}`);
  }
  if (!remoteSha256) {
    deleteLocal(buildsDir, relativePath);
    return null;
  }
  return downloadFile(settings, buildsDir, relativePath, remoteSha256);
}

async function uploadFile(
  settings: SyncSettings,
  buildsDir: string,
  relativePath: string,
  ifMatch: string | null
): Promise<string | null | "retry"> {
  const absolute = localPath(buildsDir, relativePath);
  if (!existsSync(absolute)) {
    return "retry";
  }
  const bytes = await readFile(absolute);
  const headers: Record<string, string> = ifMatch
    ? { "if-match": ifMatch }
    : { "if-none-match": "*" };
  const response = await syncFetch(settings, `/v1/files/${encodePath(relativePath)}`, {
    method: "PUT",
    headers,
    body: new Uint8Array(bytes)
  });
  if (response.status === 412) {
    console.warn(`[sync] precondition failed uploading ${relativePath}`);
    return "retry";
  }
  if (!response.ok) {
    throw new Error(`upload ${relativePath} failed: ${response.status}`);
  }
  const digest = sha256(bytes);
  console.log(`[sync] uploaded ${relativePath}`);
  return digest;
}

async function downloadFile(
  settings: SyncSettings,
  buildsDir: string,
  relativePath: string,
  expectedSha: string
): Promise<string | null | "retry"> {
  const response = await syncFetch(settings, `/v1/files/${encodePath(relativePath)}`);
  if (response.status === 404) {
    return "retry";
  }
  if (!response.ok) {
    throw new Error(`download ${relativePath} failed: ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = sha256(bytes);
  if (digest !== expectedSha) {
    console.warn(`[sync] downloaded hash mismatch for ${relativePath}`);
    return "retry";
  }
  const absolute = localPath(buildsDir, relativePath);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
  console.log(`[sync] downloaded ${relativePath}`);
  return digest;
}

async function deleteRemote(
  settings: SyncSettings,
  relativePath: string,
  ifMatch: string
): Promise<boolean | "retry"> {
  const response = await syncFetch(settings, `/v1/files/${encodePath(relativePath)}`, {
    method: "DELETE",
    headers: { "if-match": ifMatch }
  });
  if (response.status === 412 || response.status === 404) {
    console.warn(`[sync] precondition failed deleting ${relativePath}`);
    return "retry";
  }
  if (!response.ok) {
    throw new Error(`delete ${relativePath} failed: ${response.status}`);
  }
  console.log(`[sync] deleted remote ${relativePath}`);
  return true;
}

function deleteLocal(buildsDir: string, relativePath: string): void {
  const absolute = localPath(buildsDir, relativePath);
  if (existsSync(absolute)) {
    rmSync(absolute);
  }
  console.log(`[sync] deleted local ${relativePath}`);
}

async function fetchManifest(settings: SyncSettings): Promise<Record<string, string>> {
  const response = await syncFetch(settings, "/v1/manifest");
  if (!response.ok) {
    throw new Error(`manifest failed: ${response.status}`);
  }
  const body = (await response.json()) as { files?: ManifestFile[] };
  const remote: Record<string, string> = {};
  for (const file of body.files ?? []) {
    if (
      file &&
      typeof file.path === "string" &&
      typeof file.sha256 === "string" &&
      isSafeBuildPath(file.path) &&
      !isConflictCopy(file.path)
    ) {
      remote[file.path] = file.sha256;
    }
  }
  return remote;
}

async function listLocalFiles(buildsDir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};

  async function walk(dir: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), relative);
        continue;
      }
      if (!entry.isFile() || !isSafeBuildPath(relative) || isConflictCopy(relative)) {
        continue;
      }
      const bytes = await readFile(path.join(dir, entry.name));
      files[relative] = sha256(bytes);
    }
  }

  await walk(buildsDir, "");
  return files;
}

async function syncFetch(settings: SyncSettings, relativeUrl: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("CF-Access-Client-Id", settings.accessClientId);
  headers.set("CF-Access-Client-Secret", settings.accessClientSecret);
  return fetch(`${settings.baseUrl}${relativeUrl}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
}

function loadSettings(dataRoot: string): SyncSettings | null {
  const filePath = path.join(dataRoot, "sync.json");
  if (!existsSync(filePath)) {
    console.log("[sync] sync.json not found; sync disabled");
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch (error) {
    console.warn(`[sync] sync.json is not valid JSON; sync disabled (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }

  if (!parsed || typeof parsed !== "object") {
    console.warn("[sync] sync.json is missing credentials; sync disabled");
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl.replace(/\/+$/, "") : "";
  const accessClientId = typeof record.accessClientId === "string" ? record.accessClientId : "";
  const accessClientSecret = typeof record.accessClientSecret === "string" ? record.accessClientSecret : "";
  if (!baseUrl || !accessClientId || !accessClientSecret) {
    console.warn("[sync] sync.json is missing baseUrl or Access credentials; sync disabled");
    return null;
  }

  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
  } catch {
    console.warn("[sync] sync.json baseUrl is invalid; sync disabled");
    return null;
  }

  return { baseUrl, accessClientId, accessClientSecret };
}

function loadState(statePath: string): SyncState {
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<SyncState>;
      const files: Record<string, string> = {};
      if (parsed.files && typeof parsed.files === "object") {
        for (const [relativePath, sha] of Object.entries(parsed.files)) {
          if (typeof sha === "string" && isSafeBuildPath(relativePath) && !isConflictCopy(relativePath)) {
            files[relativePath] = sha;
          }
        }
      }
      const deviceId =
        typeof parsed.deviceId === "string" && /^[0-9a-f]{8}$/.test(parsed.deviceId)
          ? parsed.deviceId
          : randomBytes(4).toString("hex");
      return { deviceId, files };
    } catch (error) {
      console.warn(`[sync] ignoring unreadable sync-state.json (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return { deviceId: randomBytes(4).toString("hex"), files: {} };
}

function saveState(statePath: string, state: SyncState): void {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function localPath(buildsDir: string, relativePath: string): string {
  if (!isSafeBuildPath(relativePath)) {
    throw new Error(`unsafe build path: ${relativePath}`);
  }
  const absolute = path.resolve(buildsDir, ...relativePath.split("/"));
  const root = path.resolve(buildsDir);
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (absolute !== root && !absolute.startsWith(prefix)) {
    throw new Error(`unsafe build path: ${relativePath}`);
  }
  return absolute;
}

function encodePath(relativePath: string): string {
  return relativePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
