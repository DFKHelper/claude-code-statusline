'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  pruneOldInstanceHistoryFiles,
  wrapHistoryApi,
} = require('../copilot-history-isolation.cjs');

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const instanceId = suffix =>
  `copilot-hc-1-00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const storeKey = (name, home, sessionId) => JSON.stringify([name, home, sessionId]);
const copy = value => value === undefined ? undefined : structuredClone(value);

async function withTemporaryHome(prefix, callback) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await callback(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function makeHistoryApi(store, counters = {}) {
  return {
    cliCommandHistoryLoadWithIds: async (home, sessionId) => {
      if (sessionId === '') counters.nativeCommandReads = (counters.nativeCommandReads ?? 0) + 1;
      return copy(store.get(storeKey('commands', home, sessionId)) ?? {});
    },
    cliCommandHistoryWriteWithIds: async (home, sessionId, data) => {
      if (sessionId === '') counters.nativeCommandWrites = (counters.nativeCommandWrites ?? 0) + 1;
      store.set(storeKey('commands', home, sessionId), copy(data));
    },
    cliCommandHistoryPath: (home, sessionId) => sessionId
      ? path.join(home, 'command-history-state', `${sessionId}.json`)
      : path.join(home, 'command-history-state.json'),
    cliSessionMentionHistoryLoad: async (home, sessionId) => {
      if (sessionId === '') {
        counters.nativeMentionReads = (counters.nativeMentionReads ?? 0) + 1;
        if (counters.beforeNativeMentionLoad) await counters.beforeNativeMentionLoad(home);
      }
      return copy(store.get(storeKey('mentions', home, sessionId)) ?? []);
    },
    cliSessionMentionHistoryWrite: async (home, sessionId, mentions) => {
      if (sessionId === '') counters.nativeMentionWrites = (counters.nativeMentionWrites ?? 0) + 1;
      store.set(storeKey('mentions', home, sessionId), copy(mentions));
    },
  };
}

function initializationMarker(home, storeName, id) {
  return path.join(home, 'copilot-hc-history', 'initialization', storeName, `${id}.json`);
}

function ownerMarker(home, id) {
  return path.join(home, 'copilot-hc-history', 'owners', `${id}.json`);
}

function mentionSnapshot(home) {
  return path.join(home, 'copilot-hc-history', 'shared-session-mention-history.json');
}

function localMentionPath(home, id) {
  return path.join(home, 'copilot-hc-history', 'session-mention-history-state', `${id}.json`);
}

async function captureWarnings(callback) {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    return { value: await callback(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

test('retries native mention import after an initialization read failure', () =>
  withTemporaryHome('copilot-history-import-retry-', async home => {
    const id = instanceId(1);
    const store = new Map();
    const counters = {
      beforeNativeMentionLoad: async () => {
        if (counters.failNativeMentionLoad) {
          const error = new Error('injected native import failure');
          error.code = 'EIO';
          throw error;
        }
      },
      failNativeMentionLoad: true,
    };
    const nativeSnapshot = [{ text: 'native-seed' }];
    store.set(storeKey('mentions', home, ''), nativeSnapshot);
    const api = wrapHistoryApi(makeHistoryApi(store, counters), id);

    const first = await captureWarnings(() => api.cliSessionMentionHistoryLoad(home, ''));
    assert.deepEqual(first.value, []);
    assert.equal(first.warnings.length, 1);
    assert.equal(fs.existsSync(initializationMarker(home, 'mentions', id)), false);
    assert.equal(fs.existsSync(mentionSnapshot(home)), false);

    counters.failNativeMentionLoad = false;
    assert.deepEqual(await api.cliSessionMentionHistoryLoad(home, ''), nativeSnapshot);
    assert.equal(fs.existsSync(initializationMarker(home, 'mentions', id)), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(mentionSnapshot(home), 'utf8')), nativeSnapshot);
    assert.deepEqual(await api.cliSessionMentionHistoryLoad(home, ''), nativeSnapshot);
    assert.equal(counters.nativeMentionReads, 2, 'successful initialization is not imported a second time');
  }));

test('does not treat a malformed mention mirror as absent', () =>
  withTemporaryHome('copilot-history-corrupt-mirror-', async home => {
    const id = instanceId(2);
    const localHome = path.join(home, 'copilot-hc-history');
    const localMentions = [{ text: 'local-preserved' }];
    const store = new Map([
      [storeKey('mentions', localHome, id), localMentions],
      [storeKey('mentions', home, ''), [{ text: 'must-not-import' }]],
    ]);
    const counters = {};
    const mirror = mentionSnapshot(home);
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    fs.writeFileSync(mirror, '{malformed', 'utf8');

    const api = wrapHistoryApi(makeHistoryApi(store, counters), id);
    const result = await captureWarnings(() => api.cliSessionMentionHistoryLoad(home, ''));
    assert.deepEqual(result.value, localMentions);
    assert.equal(result.warnings.length, 1);
    assert.equal(counters.nativeMentionReads ?? 0, 0, 'a corrupt mirror must not trigger native fallback');
    assert.equal(fs.existsSync(initializationMarker(home, 'mentions', id)), false);
    assert.deepEqual(store.get(storeKey('mentions', localHome, id)), localMentions);
  }));

test('preserves local mentions and retries when reading the mirror fails', () =>
  withTemporaryHome('copilot-history-mirror-read-', async home => {
    const id = instanceId(3);
    const localHome = path.join(home, 'copilot-hc-history');
    const localMentions = [{ text: 'local-preserved' }];
    const store = new Map([
      [storeKey('mentions', localHome, id), localMentions],
      [storeKey('mentions', home, ''), [{ text: 'must-not-import' }]],
    ]);
    const counters = {};
    const mirror = mentionSnapshot(home);
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    fs.writeFileSync(mirror, JSON.stringify([{ text: 'mirror' }]), 'utf8');

    const originalReadFileSync = fs.readFileSync;
    fs.readFileSync = function (file, ...args) {
      if (path.resolve(String(file)) === path.resolve(mirror)) {
        const error = new Error('injected mirror read failure');
        error.code = 'EACCES';
        throw error;
      }
      return Reflect.apply(originalReadFileSync, this, [file, ...args]);
    };
    try {
      const api = wrapHistoryApi(makeHistoryApi(store, counters), id);
      const result = await captureWarnings(() => api.cliSessionMentionHistoryLoad(home, ''));
      assert.deepEqual(result.value, localMentions);
      assert.equal(result.warnings.length, 1);
      assert.equal(counters.nativeMentionReads ?? 0, 0);
      assert.equal(fs.existsSync(initializationMarker(home, 'mentions', id)), false);
    } finally {
      fs.readFileSync = originalReadFileSync;
    }
  }));

test('keeps a local mention write when atomic mirror publication fails', () =>
  withTemporaryHome('copilot-history-mirror-write-', async home => {
    const id = instanceId(4);
    const store = new Map();
    const counters = {};
    const rawApi = makeHistoryApi(store, counters);
    const api = wrapHistoryApi(rawApi, id);
    await api.cliSessionMentionHistoryLoad(home, '');

    const next = [{ text: 'local-write-survives' }];
    const mirror = mentionSnapshot(home);
    const originalRenameSync = fs.renameSync;
    fs.renameSync = function (source, destination) {
      if (path.resolve(String(destination)) === path.resolve(mirror)) {
        const error = new Error('injected mirror rename failure');
        error.code = 'EACCES';
        throw error;
      }
      return Reflect.apply(originalRenameSync, this, [source, destination]);
    };
    try {
      const result = await captureWarnings(() => api.cliSessionMentionHistoryWrite(home, '', next));
      assert.equal(result.warnings.length, 1);
    } finally {
      fs.renameSync = originalRenameSync;
    }

    assert.deepEqual(
      await rawApi.cliSessionMentionHistoryLoad(path.join(home, 'copilot-hc-history'), id),
      next,
    );
    assert.equal(counters.nativeMentionWrites ?? 0, 0, 'mirror failure must not fall back to native global write');
  }));

test('orders concurrent mirror commits by complete atomic rename', () =>
  withTemporaryHome('copilot-history-mirror-concurrent-', async home => {
    const id = instanceId(5);
    const store = new Map();
    const api = makeHistoryApi(store);
    const originalWrite = api.cliSessionMentionHistoryWrite;
    let releaseFirstWrite;
    let signalFirstWrite;
    const firstWriteGate = new Promise(resolve => {
      releaseFirstWrite = resolve;
    });
    const firstWriteStarted = new Promise(resolve => {
      signalFirstWrite = resolve;
    });
    api.cliSessionMentionHistoryWrite = async function (homePath, sessionId, mentions) {
      if (sessionId === id && mentions[0]?.text === 'first') {
        signalFirstWrite();
        await firstWriteGate;
      }
      return originalWrite.call(this, homePath, sessionId, mentions);
    };

    const wrapped = wrapHistoryApi(api, id);
    await wrapped.cliSessionMentionHistoryLoad(home, '');
    const first = [{ text: 'first' }];
    const second = [{ text: 'second' }];
    const firstWrite = wrapped.cliSessionMentionHistoryWrite(home, '', first);
    await firstWriteStarted;
    await wrapped.cliSessionMentionHistoryWrite(home, '', second);
    releaseFirstWrite();
    await firstWrite;

    const published = JSON.parse(fs.readFileSync(mentionSnapshot(home), 'utf8'));
    assert.deepEqual(published, first, 'the last completed rename is the committed mirror snapshot');
  }));

test('prunes only expired instance artifacts after positive owner-death confirmation', () =>
  withTemporaryHome('copilot-history-prune-', async home => {
    const now = Date.now();
    const oldTime = new Date(now - RETENTION_MS - 1000);
    const currentId = instanceId(10);
    const liveId = instanceId(11);
    const deadId = instanceId(12);
    const unknownId = instanceId(13);
    const reusedPidId = instanceId(14);
    const freshId = instanceId(15);
    const noOwnerId = instanceId(16);
    const pids = {
      current: 91101,
      live: 91102,
      dead: 91103,
      unknown: 91104,
      reused: 91105,
      fresh: 91106,
    };

    const artifactsFor = id => [
      path.join(home, 'command-history-state', `${id}.json`),
      localMentionPath(home, id),
      initializationMarker(home, 'commands', id),
      initializationMarker(home, 'mentions', id),
      ownerMarker(home, id),
    ];
    const createInstance = (id, ownerPid, age = true) => {
      const files = artifactsFor(id);
      for (const file of files) fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(files[0], JSON.stringify({ commandHistory: [id] }), 'utf8');
      fs.writeFileSync(files[1], JSON.stringify([{ text: id }]), 'utf8');
      fs.writeFileSync(files[2], JSON.stringify({ initialized: true }), 'utf8');
      fs.writeFileSync(files[3], JSON.stringify({ initialized: true }), 'utf8');
      fs.writeFileSync(files[4], JSON.stringify({
        version: 1,
        instanceId: id,
        ownerPid,
        ownerToken: `owner-${id}`,
      }), 'utf8');
      if (age) {
        for (const file of files) fs.utimesSync(file, oldTime, oldTime);
      }
      return files;
    };

    const currentFiles = createInstance(currentId, pids.current);
    const liveFiles = createInstance(liveId, pids.live);
    const deadFiles = createInstance(deadId, pids.dead);
    const unknownFiles = createInstance(unknownId, pids.unknown);
    const reusedFiles = createInstance(reusedPidId, pids.reused);
    const freshFiles = createInstance(freshId, pids.fresh, false);
    const noOwnerFile = path.join(home, 'command-history-state', `${noOwnerId}.json`);
    fs.mkdirSync(path.dirname(noOwnerFile), { recursive: true });
    fs.writeFileSync(noOwnerFile, '{}', 'utf8');
    fs.utimesSync(noOwnerFile, oldTime, oldTime);

    const nativeGlobalFile = path.join(home, 'session-mention-history-state.json');
    const nativeLocalFile = path.join(home, 'session-mention-history-state', 'native-local.json');
    const sharedMirrorFile = mentionSnapshot(home);
    for (const file of [nativeGlobalFile, nativeLocalFile, sharedMirrorFile]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify([{ text: file }]), 'utf8');
    }
    const protectedContents = new Map(
      [nativeGlobalFile, nativeLocalFile, sharedMirrorFile]
        .map(file => [file, fs.readFileSync(file, 'utf8')]),
    );

    const originalKill = process.kill;
    const calls = [];
    process.kill = (pid, signal) => {
      assert.equal(signal, 0);
      calls.push(pid);
      if (pid === pids.live || pid === pids.reused) return true;
      const error = new Error(`synthetic liveness result for ${pid}`);
      error.code = pid === pids.dead || pid === pids.current || pid === pids.fresh
        ? 'ESRCH'
        : 'EPERM';
      throw error;
    };
    const originalCleanup = process.env.COPILOT_HC_SESSION_CLEANUP;
    process.env.COPILOT_HC_SESSION_CLEANUP = '1';
    try {
      pruneOldInstanceHistoryFiles(home, now, currentId);
    } finally {
      process.kill = originalKill;
      if (originalCleanup === undefined) delete process.env.COPILOT_HC_SESSION_CLEANUP;
      else process.env.COPILOT_HC_SESSION_CLEANUP = originalCleanup;
    }

    for (const file of currentFiles) assert.equal(fs.existsSync(file), true);
    for (const file of liveFiles) assert.equal(fs.existsSync(file), true);
    for (const file of unknownFiles) assert.equal(fs.existsSync(file), true);
    for (const file of reusedFiles) assert.equal(fs.existsSync(file), true);
    for (const file of freshFiles) assert.equal(fs.existsSync(file), true);
    for (const file of deadFiles) assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(noOwnerFile), true);
    assert.ok(!calls.includes(pids.current), 'the active wrapper ID is always retained');
    assert.ok(!calls.includes(pids.fresh), 'retention age is checked before liveness');
    for (const pid of [pids.live, pids.dead, pids.unknown, pids.reused]) {
      assert.ok(calls.includes(pid), `owner PID ${pid} was not checked`);
    }
    for (const [file, contents] of protectedContents) {
      assert.equal(fs.readFileSync(file, 'utf8'), contents, 'shared and native history is never pruned');
    }
  }));
