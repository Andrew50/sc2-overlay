export interface SyncUpload {
  type: "upload";
  path: string;
  /** Remote sha the write must match. Null creates the file with If-None-Match: *. */
  ifMatch: string | null;
}

export interface SyncDownload {
  type: "download";
  path: string;
  sha256: string;
}

export interface SyncDeleteRemote {
  type: "delete-remote";
  path: string;
  ifMatch: string;
}

export interface SyncDeleteLocal {
  type: "delete-local";
  path: string;
}

export interface SyncConflict {
  type: "conflict";
  path: string;
  /** Null when the server no longer has the file. */
  remoteSha256: string | null;
}

export interface SyncAdopt {
  type: "adopt";
  path: string;
  sha256: string;
}

export interface SyncForget {
  type: "forget";
  path: string;
}

export type SyncAction =
  | SyncUpload
  | SyncDownload
  | SyncDeleteRemote
  | SyncDeleteLocal
  | SyncConflict
  | SyncAdopt
  | SyncForget;

const CONFLICT_COPY = /(^|\/)[^/]+\.conflict-[^/]+\.json$/;

export function isConflictCopy(relativePath: string): boolean {
  return CONFLICT_COPY.test(relativePath);
}

export function isSafeBuildPath(relativePath: string): boolean {
  if (!relativePath.endsWith(".json") || relativePath.length > 512) {
    return false;
  }
  if (
    relativePath.includes("\\") ||
    relativePath.includes("\0") ||
    relativePath.startsWith("/") ||
    pathHasDrivePrefix(relativePath)
  ) {
    return false;
  }
  const parts = relativePath.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function pathHasDrivePrefix(relativePath: string): boolean {
  return /^[a-zA-Z]:/.test(relativePath);
}

export function conflictRelativePath(relativePath: string, deviceId: string): string {
  const slash = relativePath.lastIndexOf("/");
  const dir = slash === -1 ? "" : relativePath.slice(0, slash + 1);
  const name = slash === -1 ? relativePath : relativePath.slice(slash + 1);
  const stem = name.endsWith(".json") ? name.slice(0, -".json".length) : name;
  return `${dir}${stem}.conflict-${deviceId}.json`;
}

/**
 * Decide how one device should converge with the server.
 * Hashes are sha256 hex of the file bytes. Absent means the file is missing.
 * Conflict copies are ignored on every side.
 */
export function planSync(input: {
  local: Readonly<Record<string, string>>;
  remote: Readonly<Record<string, string>>;
  baseline: Readonly<Record<string, string>>;
}): SyncAction[] {
  const local = keptBuildFiles(input.local);
  const remote = keptBuildFiles(input.remote);
  const baseline = keptBuildFiles(input.baseline);
  const paths = new Set<string>([
    ...Object.keys(input.local),
    ...Object.keys(input.remote),
    ...Object.keys(input.baseline)
  ]);
  const actions: SyncAction[] = [];

  for (const relativePath of [...paths].sort()) {
    if (isConflictCopy(relativePath) || !isSafeBuildPath(relativePath)) {
      if (input.baseline[relativePath] !== undefined) {
        actions.push({ type: "forget", path: relativePath });
      }
      continue;
    }
    const action = planOne(relativePath, local[relativePath], remote[relativePath], baseline[relativePath]);
    if (action) {
      actions.push(action);
    }
  }

  return actions;
}

function keptBuildFiles(files: Readonly<Record<string, string>>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [relativePath, sha] of Object.entries(files)) {
    if (isSafeBuildPath(relativePath) && !isConflictCopy(relativePath)) {
      kept[relativePath] = sha;
    }
  }
  return kept;
}

function planOne(
  relativePath: string,
  localSha: string | undefined,
  remoteSha: string | undefined,
  baselineSha: string | undefined
): SyncAction | null {
  if (localSha !== undefined && remoteSha !== undefined && localSha === remoteSha) {
    if (baselineSha === localSha) {
      return null;
    }
    return { type: "adopt", path: relativePath, sha256: localSha };
  }

  if (localSha !== undefined && remoteSha === undefined) {
    if (baselineSha === undefined) {
      return { type: "upload", path: relativePath, ifMatch: null };
    }
    if (baselineSha === localSha) {
      return { type: "delete-local", path: relativePath };
    }
    return { type: "conflict", path: relativePath, remoteSha256: null };
  }

  if (localSha === undefined && remoteSha !== undefined) {
    if (baselineSha === undefined || baselineSha !== remoteSha) {
      return { type: "download", path: relativePath, sha256: remoteSha };
    }
    return { type: "delete-remote", path: relativePath, ifMatch: remoteSha };
  }

  if (localSha !== undefined && remoteSha !== undefined) {
    if (baselineSha === localSha) {
      return { type: "download", path: relativePath, sha256: remoteSha };
    }
    if (baselineSha === remoteSha) {
      return { type: "upload", path: relativePath, ifMatch: remoteSha };
    }
    return { type: "conflict", path: relativePath, remoteSha256: remoteSha };
  }

  if (baselineSha !== undefined) {
    return { type: "forget", path: relativePath };
  }

  return null;
}
