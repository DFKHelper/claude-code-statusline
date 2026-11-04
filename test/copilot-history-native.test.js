'use strict';

// Opt-in integration test: set COPILOT_NATIVE_TEST_ADDON to the installed cli-native.node,
// then run node --test --test-concurrency=4 test/copilot-history-native.test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

async function runNativeChild() {
  assert.ok(os.getPriority() >= os.constants.priority.PRIORITY_BELOW_NORMAL);
  const api = require(process.env.COPILOT_NATIVE_TEST_ADDON);
  const home = process.env.COPILOT_HOME;
  assert.equal(path.resolve(api.cliPersistenceHome(home)), path.resolve(home));
  assert.equal(
    api.cliCommandHistoryPath(home, ''),
    path.join(home, 'command-history-state', `${process.env.COPILOT_HISTORY_INSTANCE_ID}.json`),
    'the real addon must be intercepted by the preload',
  );
  const expected = JSON.parse(process.env.HISTORY_NATIVE_EXPECTED);
  const read = async () => ({
    commands: (await api.cliCommandHistoryLoadWithIds(home, ''))?.commandHistory ?? [],
    mentions: await api.cliSessionMentionHistoryLoad(home, ''),
  });
  assert.deepEqual(await read(), expected);
  if (process.env.HISTORY_NATIVE_WRITE) {
    const next = JSON.parse(process.env.HISTORY_NATIVE_WRITE);
    await api.cliCommandHistoryWriteWithIds(home, '', { commandHistory: next.commands });
    await api.cliSessionMentionHistoryWrite(home, '', next.mentions);
    assert.deepEqual(await read(), next);
  }
  console.log(`native ${process.argv[3]} PASS (priority ${os.getPriority()})`);
}

if (process.argv[2] === '--history-native-child') {
  runNativeChild().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  const test = require('node:test');
  test('actual native preload isolates A/B/C commands and mentions across restarts', async () => {
    assert.ok(process.env.COPILOT_NATIVE_TEST_ADDON, 'Set COPILOT_NATIVE_TEST_ADDON to cli-native.node');
    assert.ok(fs.existsSync(process.env.COPILOT_NATIVE_TEST_ADDON), 'The specified addon must exist');
    assert.ok(os.getPriority() >= os.constants.priority.PRIORITY_BELOW_NORMAL);
    const home = fs.mkdtempSync(path.join(__dirname, '..', '.history-native-'));
    console.log(`synthetic home: ${home}`);
    const api = require(process.env.COPILOT_NATIVE_TEST_ADDON);
    const env = { ...process.env };
    for (const key of [
      'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME',
      'XDG_DATA_HOME', 'XDG_STATE_HOME', 'COPILOT_HOME', 'TEMP', 'TMP',
    ]) env[key] = home;
    env.COPILOT_LOADER_PID = String(process.pid);
    const mention = suffix => ({
      command: `command-${suffix}`,
      sessionId: `synthetic-session-${suffix}`,
      displayText: `mention-${suffix}`,
      startIndex: 0,
    });
    const empty = { commands: [], mentions: [] };
    const nativeGlobalMentions = [mention('native-global')];
    const nativeLocalSessionId = 'synthetic-native-local';
    const nativeLocalMentions = [mention('native-local')];
    const a = {
      commands: ['command-A'],
      mentions: [...nativeGlobalMentions, mention('A')],
    };
    const b = {
      commands: ['command-A', 'command-B'],
      mentions: [...nativeGlobalMentions, mention('A'), mention('B')],
    };
    const run = (label, suffix, expected, next) => {
      const result = spawnSync(process.execPath, [
        '--require', path.join(__dirname, '..', 'copilot-history-isolation.cjs'),
        __filename, '--history-native-child', label,
      ], {
        cwd: home,
        env: {
          ...env,
          COPILOT_HISTORY_PRELOAD: '1',
          COPILOT_HISTORY_INSTANCE_ID: `copilot-hc-1-00000000-0000-4000-8000-00000000000${suffix}`,
          HISTORY_NATIVE_EXPECTED: JSON.stringify(expected),
          HISTORY_NATIVE_WRITE: next ? JSON.stringify(next) : '',
        },
        encoding: 'utf8',
        timeout: 20000,
      });
      assert.equal(result.error, undefined, result.error?.message);
      assert.equal(result.status, 0, `${label}\n${result.stdout}\n${result.stderr}`);
      console.log(result.stdout.trim());
    };
    try {
      assert.equal(path.resolve(api.cliPersistenceHome(home)), path.resolve(home));
      await api.cliSessionMentionHistoryWrite(home, '', nativeGlobalMentions);
      await api.cliSessionMentionHistoryWrite(home, nativeLocalSessionId, nativeLocalMentions);
      const nativeLocalFile = path.join(
        home,
        'session-mention-history-state',
        `${nativeLocalSessionId}.json`,
      );
      const nativeLocalContents = fs.readFileSync(nativeLocalFile, 'utf8');
      const nativeGlobalBefore = await api.cliSessionMentionHistoryLoad(home, '');
      assert.deepEqual(nativeGlobalBefore, nativeGlobalMentions);
      assert.deepEqual(await api.cliSessionMentionHistoryLoad(home, nativeLocalSessionId), nativeLocalMentions);
      assert.ok(fs.readdirSync(path.dirname(nativeLocalFile)).length > 0);

      run('A starts from native seed and writes A', 1, {
        commands: [],
        mentions: nativeGlobalMentions,
      }, a);
      run('B seeds A and writes B', 2, a, b);
      run('C seeds latest B', 3, b);
      run('A restart retains A', 1, a);
      run('B restart retains B', 2, b);

      const mirrorFile = path.join(
        home,
        'copilot-hc-history',
        'shared-session-mention-history.json',
      );
      const nativeGlobalFile = path.join(home, 'session-mention-history-state.json');
      const wrapperLocalFile = suffix => path.join(
        home,
        'copilot-hc-history',
        'session-mention-history-state',
        `copilot-hc-1-00000000-0000-4000-8000-00000000000${suffix}.json`,
      );
      const paths = [
        api.cliPersistenceHome(home),
        api.cliCommandHistoryPath(home, ''),
        nativeGlobalFile,
        mirrorFile,
        wrapperLocalFile(1),
        wrapperLocalFile(2),
        nativeLocalFile,
      ];
      for (const file of paths) {
        const relative = path.relative(home, file);
        assert.ok(
          relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
          `history path escaped synthetic home: ${file}`,
        );
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(mirrorFile, 'utf8')), b.mentions);
      assert.deepEqual(await api.cliSessionMentionHistoryLoad(home, ''), nativeGlobalBefore);
      assert.deepEqual(await api.cliSessionMentionHistoryLoad(home, nativeLocalSessionId), nativeLocalMentions);
      assert.equal(fs.readFileSync(nativeLocalFile, 'utf8'), nativeLocalContents);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      assert.equal(fs.existsSync(home), false);
      console.log(`synthetic home removed: ${home}`);
    }
  });
}
