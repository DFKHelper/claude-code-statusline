'use strict';

// Wrapper-owned history files, initialization markers and atomic mention snapshots.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const instanceIdPattern = /^copilot-hc-[0-9]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// limit: wrapper histories older than seven days are pruned; revisit-when: users request a longer recall window.
const INSTANCE_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const WRAPPER_HISTORY_DIR = 'copilot-hc-history';
const OWNER_DIR = 'owners';
const INITIALIZATION_DIR = 'initialization';
const MENTION_HISTORY_DIR = 'session-mention-history-state';
const MENTION_SNAPSHOT_FILE = 'shared-session-mention-history.json';
const MISSING_FILE = Symbol('missing-file');
const ownerToken = randomUUID();

function isValidInstanceId(instanceId) {
  return typeof instanceId === 'string' && instanceIdPattern.test(instanceId);
}

function instanceHistoryPath(home, instanceId) {
  return path.join(home, 'command-history-state', `${instanceId}.json`);
}

function wrapperHistoryHome(home) {
  return path.join(home, WRAPPER_HISTORY_DIR);
}

function ownerMarkerPath(home, instanceId) {
  return path.join(wrapperHistoryHome(home), OWNER_DIR, `${instanceId}.json`);
}

function initializationMarkerPath(home, instanceId, storeName) {
  return path.join(wrapperHistoryHome(home), INITIALIZATION_DIR, storeName, `${instanceId}.json`);
}

function localMentionHistoryPath(home, instanceId) {
  return path.join(wrapperHistoryHome(home), MENTION_HISTORY_DIR, `${instanceId}.json`);
}

function mentionSnapshotPath(home) {
  return path.join(wrapperHistoryHome(home), MENTION_SNAPSHOT_FILE);
}

function currentOwnerPid() {
  const loaderPid = Number(process.env.COPILOT_LOADER_PID);
  return Number.isSafeInteger(loaderPid) && loaderPid > 1 ? loaderPid : process.pid;
}

function writeAtomicJson(file, value, { onlyIfMissing = false } = {}) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });

  const temporaryPath = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let temporaryCreated = false;
  try {
    const descriptor = fs.openSync(temporaryPath, 'wx');
    temporaryCreated = true;
    try {
      fs.writeFileSync(descriptor, JSON.stringify(value), 'utf8');
    } finally {
      fs.closeSync(descriptor);
    }

    if (onlyIfMissing) {
      try {
        fs.linkSync(temporaryPath, file);
        return true;
      } catch (error) {
        if (error?.code === 'EEXIST') return false;
        throw error;
      }
    }

    // The rename is the commit point; concurrent successful updates are ordered by it.
    fs.renameSync(temporaryPath, file);
    return true;
  } finally {
    if (temporaryCreated) {
      try {
        fs.rmSync(temporaryPath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
}

function readJsonFile(file, description) {
  let stats;
  try {
    stats = fs.lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return MISSING_FILE;
    throw error;
  }

  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`${description} is not a regular file: ${file}`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function hasInitializedStore(home, instanceId, storeName) {
  const marker = readJsonFile(
    initializationMarkerPath(home, instanceId, storeName),
    `${storeName} initialization marker`,
  );
  if (marker === MISSING_FILE) return false;
  if (
    !marker
    || marker.version !== 1
    || marker.instanceId !== instanceId
    || marker.store !== storeName
    || marker.initialized !== true
  ) {
    throw new Error(`Invalid ${storeName} initialization marker for ${instanceId}`);
  }
  return true;
}

function writeOwnerMarker(home, instanceId) {
  const file = ownerMarkerPath(home, instanceId);
  if (fs.existsSync(file)) {
    try {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (existing?.ownerToken === ownerToken && existing?.ownerPid === currentOwnerPid()) {
        return;
      }
    } catch (_) {}
  }
  writeAtomicJson(file, {
    version: 1,
    instanceId,
    ownerPid: currentOwnerPid(),
    ownerToken,
  });
}

function writeInitializationMarker(home, instanceId, storeName) {
  writeAtomicJson(initializationMarkerPath(home, instanceId, storeName), {
    version: 1,
    instanceId,
    store: storeName,
    initialized: true,
  });
}

function readMentionSnapshot(home) {
  const snapshot = readJsonFile(mentionSnapshotPath(home), 'shared mention snapshot');
  if (snapshot === MISSING_FILE) return { exists: false, mentions: undefined };
  if (!Array.isArray(snapshot)) {
    throw new Error(`Invalid shared mention snapshot: ${mentionSnapshotPath(home)}`);
  }
  return { exists: true, mentions: snapshot };
}

function writeMentionSnapshotIfMissing(home, mentions) {
  if (!Array.isArray(mentions)) {
    throw new Error('Shared mention snapshot must be an array');
  }
  const file = mentionSnapshotPath(home);
  if (writeAtomicJson(file, mentions, { onlyIfMissing: true })) return mentions;

  const current = readMentionSnapshot(home);
  if (!current.exists) throw new Error(`Shared mention snapshot disappeared: ${file}`);
  return current.mentions;
}

function writeMentionSnapshot(home, mentions) {
  if (!Array.isArray(mentions)) {
    throw new Error('Shared mention snapshot must be an array');
  }
  writeAtomicJson(mentionSnapshotPath(home), mentions);
}

function warnHistoryFailure(action, storeName, instanceId, home, error) {
  console.warn(
    `[copilot-hc history] ${action} ${storeName} history for instance ${instanceId} in ${home}; local data was preserved and a later call will retry.`,
    error,
  );
}

function sameFileState(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs;
}

function readOwnerMarkerSnapshot(file, instanceId) {
  const stats = fs.lstatSync(file);
  if (!stats.isFile() || stats.isSymbolicLink()) return null;

  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    !record
    || record.version !== 1
    || record.instanceId !== instanceId
    || !Number.isSafeInteger(record.ownerPid)
    || record.ownerPid <= 1
    || typeof record.ownerToken !== 'string'
    || record.ownerToken.length === 0
  ) {
    return null;
  }
  return { stats, record };
}

function ownerIsGone(ownerPid) {
  try {
    process.kill(ownerPid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

function instanceArtifacts(home, instanceId) {
  return [
    { file: instanceHistoryPath(home, instanceId), history: true },
    { file: localMentionHistoryPath(home, instanceId), history: true },
    { file: initializationMarkerPath(home, instanceId, 'commands'), history: false },
    { file: initializationMarkerPath(home, instanceId, 'mentions'), history: false },
  ];
}

function readArtifactState(file, cutoff) {
  try {
    const stats = fs.lstatSync(file);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.mtimeMs > cutoff) return false;
    return stats;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function snapshotArtifacts(artifacts, cutoff) {
  const snapshots = [];
  for (const artifact of artifacts) {
    const stats = readArtifactState(artifact.file, cutoff);
    if (stats === false) return null;
    snapshots.push({ ...artifact, stats });
  }
  return snapshots;
}

function artifactsStillMatch(snapshots, cutoff) {
  for (const snapshot of snapshots) {
    const current = readArtifactState(snapshot.file, cutoff);
    if (current === false) return false;
    if (snapshot.stats === null ? current !== null : !current || !sameFileState(snapshot.stats, current)) {
      return false;
    }
  }
  return true;
}

function touchInstanceHistoryFile(home, instanceId, now = Date.now()) {
  if (!isValidInstanceId(instanceId)) return false;

  const time = new Date(now);
  const touch = file => {
    try {
      const stats = fs.lstatSync(file);
      if (!stats.isFile() || stats.isSymbolicLink()) return false;
      fs.utimesSync(file, time, time);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  };

  const touchedCommandHistory = touch(instanceHistoryPath(home, instanceId));
  for (const artifact of [
    ownerMarkerPath(home, instanceId),
    localMentionHistoryPath(home, instanceId),
    initializationMarkerPath(home, instanceId, 'commands'),
    initializationMarkerPath(home, instanceId, 'mentions'),
  ]) {
    touch(artifact);
  }
  return touchedCommandHistory;
}

function pruneOldInstanceHistoryFiles(home, now = Date.now(), activeInstanceId = null) {
  const ownerDir = path.join(wrapperHistoryHome(home), OWNER_DIR);
  const cutoff = now - INSTANCE_HISTORY_RETENTION_MS;
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(ownerDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const instanceId = entry.name.slice(0, -'.json'.length);
    if (!isValidInstanceId(instanceId) || instanceId === activeInstanceId) continue;

    const markerFile = path.join(ownerDir, entry.name);
    let owner;
    try {
      owner = readOwnerMarkerSnapshot(markerFile, instanceId);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      console.warn(`[copilot-hc history] Retaining ${instanceId}; ownership marker could not be read.`, error);
      continue;
    }
    if (!owner || owner.stats.mtimeMs > cutoff || !ownerIsGone(owner.record.ownerPid)) continue;

    const artifacts = instanceArtifacts(home, instanceId);
    let snapshots;
    try {
      snapshots = snapshotArtifacts(artifacts, cutoff);
    } catch (error) {
      console.warn(`[copilot-hc history] Retaining ${instanceId}; instance history could not be inspected.`, error);
      continue;
    }
    if (!snapshots) continue;

    let currentOwner;
    try {
      currentOwner = readOwnerMarkerSnapshot(markerFile, instanceId);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.warn(`[copilot-hc history] Retaining ${instanceId}; ownership marker changed unreadably.`, error);
      }
      continue;
    }
    if (
      !currentOwner
      || !sameFileState(owner.stats, currentOwner.stats)
      || currentOwner.record.ownerPid !== owner.record.ownerPid
      || currentOwner.record.ownerToken !== owner.record.ownerToken
      || currentOwner.stats.mtimeMs > cutoff
      || !ownerIsGone(owner.record.ownerPid)
      || !artifactsStillMatch(snapshots, cutoff)
      || !ownerIsGone(owner.record.ownerPid)
    ) {
      continue;
    }

    let artifactsRemovedSafely = true;
    for (const snapshot of snapshots) {
      if (!snapshot.stats) continue;
      if (!ownerIsGone(owner.record.ownerPid)) {
        artifactsRemovedSafely = false;
        break;
      }
      const current = readArtifactState(snapshot.file, cutoff);
      if (!current || current === false || !sameFileState(snapshot.stats, current)) {
        artifactsRemovedSafely = false;
        break;
      }
      try {
        fs.rmSync(snapshot.file);
        if (snapshot.history) removed += 1;
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
    }
    if (!artifactsRemovedSafely) continue;

    try {
      const finalOwner = readOwnerMarkerSnapshot(markerFile, instanceId);
      if (
        finalOwner
        && sameFileState(owner.stats, finalOwner.stats)
        && finalOwner.record.ownerPid === owner.record.ownerPid
        && finalOwner.record.ownerToken === owner.record.ownerToken
        && ownerIsGone(owner.record.ownerPid)
      ) {
        fs.rmSync(markerFile);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

module.exports = {
  hasInitializedStore,
  instanceHistoryPath,
  isValidInstanceId,
  pruneOldInstanceHistoryFiles,
  readMentionSnapshot,
  touchInstanceHistoryFile,
  warnHistoryFailure,
  writeInitializationMarker,
  writeMentionSnapshot,
  writeMentionSnapshotIfMissing,
  writeOwnerMarker,
  wrapperHistoryHome,
};
