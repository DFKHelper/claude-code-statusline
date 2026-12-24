'use strict';

const Module = require('node:module');
const storage = require('./copilot-history-storage.cjs');

const wrappedApis = new WeakSet();

function wrapStoreApi(api, instanceId, loadName, writeName, store) {
  const load = api[loadName];
  const write = api[writeName];
  if (typeof load !== 'function' || typeof write !== 'function') return;

  const initializedHomes = new Map();

  function initializeHome(receiver, home, args) {
    const pending = initializedHomes.get(home);
    if (pending) return pending;

    storage.writeOwnerMarker(home, instanceId);
    if (storage.hasInitializedStore(home, instanceId, store.name)) return Promise.resolve(true);

    const initialization = (async () => {
      const local = await load.call(receiver, store.localHome(home), instanceId, ...args);
      try {
        if (store.hasData(local)) {
          if (store.seedSharedFromLocal) {
            await store.seedSharedFromLocal(home, local);
          }
        } else {
          const shared = store.loadShared
            ? await store.loadShared({ receiver, home, args, load })
            : await load.call(receiver, home, '', ...args);
          if (store.hasData(shared)) {
            await write.call(receiver, store.localHome(home), instanceId, shared, ...args);
          }
        }
        storage.writeInitializationMarker(home, instanceId, store.name);
        return true;
      } catch (error) {
        if (!store.retryInitializationOnError) throw error;
        storage.warnHistoryFailure('could not initialize', store.name, instanceId, home, error);
        return false;
      }
    })();
    initializedHomes.set(home, initialization);

    return initialization.then(initialized => {
      if (!initialized && initializedHomes.get(home) === initialization) {
        initializedHomes.delete(home);
      }
      return initialized;
    }, error => {
      if (initializedHomes.get(home) === initialization) initializedHomes.delete(home);
      throw error;
    });
  }

  api[loadName] = async function (home, sessionId, ...args) {
    if (sessionId !== '') return load.call(this, home, sessionId, ...args);
    await initializeHome(this, home, args);
    return load.call(this, store.localHome(home), instanceId, ...args);
  };

  api[writeName] = async function (home, sessionId, data, ...args) {
    if (sessionId !== '') return write.call(this, home, sessionId, data, ...args);

    await initializeHome(this, home, []);
    const localResult = await write.call(this, store.localHome(home), instanceId, data, ...args);
    storage.writeOwnerMarker(home, instanceId);
    storage.writeInitializationMarker(home, instanceId, store.name);

    if (store.publishShared) {
      try {
        await store.publishShared(home, data);
      } catch (error) {
        if (!store.warnOnPublishError) throw error;
        console.warn(
          `[copilot-hc history] Local ${store.name} history was saved for instance ${instanceId} in ${home}, but its shared snapshot could not be updated; later wrappers may seed stale data.`,
          error,
        );
      }
      return localResult;
    }

    await write.call(this, home, '', data, ...args);
    return localResult;
  };
}

function wrapHistoryApi(api, instanceId) {
  if (
    !api
    || typeof api !== 'object'
    || !storage.isValidInstanceId(instanceId)
    || wrappedApis.has(api)
  ) {
    return api;
  }

  const historyPath = api.cliCommandHistoryPath;
  const hasCommandMethods = typeof api.cliCommandHistoryLoadWithIds === 'function'
    && typeof api.cliCommandHistoryWriteWithIds === 'function';
  const hasMentionMethods = typeof api.cliSessionMentionHistoryLoad === 'function'
    && typeof api.cliSessionMentionHistoryWrite === 'function';
  if (!hasCommandMethods && !hasMentionMethods && typeof historyPath !== 'function') return api;

  if (typeof historyPath === 'function') {
    api.cliCommandHistoryPath = function (home, sessionId, ...args) {
      return historyPath.call(this, home, sessionId === '' ? instanceId : sessionId, ...args);
    };
  }

  if (hasCommandMethods) {
    wrapStoreApi(api, instanceId, 'cliCommandHistoryLoadWithIds', 'cliCommandHistoryWriteWithIds', {
      name: 'commands',
      localHome: home => home,
      hasData: record => Array.isArray(record?.commandHistory) && record.commandHistory.length > 0,
    });
  }

  if (hasMentionMethods) {
    wrapStoreApi(api, instanceId, 'cliSessionMentionHistoryLoad', 'cliSessionMentionHistoryWrite', {
      name: 'mentions',
      localHome: storage.wrapperHistoryHome,
      hasData: mentions => Array.isArray(mentions) && mentions.length > 0,
      loadShared: async ({ receiver, home, args, load }) => {
        const snapshot = storage.readMentionSnapshot(home);
        if (snapshot.exists) return snapshot.mentions;

        const native = await load.call(receiver, home, '', ...args);
        return storage.writeMentionSnapshotIfMissing(home, native);
      },
      seedSharedFromLocal: (home, mentions) => storage.writeMentionSnapshotIfMissing(home, mentions),
      publishShared: (home, mentions) => storage.writeMentionSnapshot(home, mentions),
      retryInitializationOnError: true,
      warnOnPublishError: true,
    });
  }

  wrappedApis.add(api);
  return api;
}

function installPreload() {
  const instanceId = process.env.COPILOT_HISTORY_INSTANCE_ID;
  if (process.env.COPILOT_HISTORY_PRELOAD !== '1' || !storage.isValidInstanceId(instanceId)) return;

  const originalLoad = Module._load;
  Module._load = function (...args) {
    const loaded = Reflect.apply(originalLoad, this, args);
    return wrapHistoryApi(loaded, instanceId);
  };
}

// Deleting wrapper histories is opt-in, mirroring COPILOT_HC_SESSION_CLEANUP in copilot-hc.js.
function pruneOldInstanceHistoryFiles(home, now = Date.now(), activeInstanceId = null) {
  const value = String(process.env.COPILOT_HC_SESSION_CLEANUP ?? '').trim().toLowerCase();
  if (!['true', '1', 'yes', 'on', 'y'].includes(value)) return 0;
  return storage.pruneOldInstanceHistoryFiles(home, now, activeInstanceId);
}

module.exports = {
  pruneOldInstanceHistoryFiles,
  touchInstanceHistoryFile: storage.touchInstanceHistoryFile,
  wrapHistoryApi,
};

installPreload();
