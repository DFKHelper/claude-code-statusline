const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  createRewriteState,
  rewrite,
  rewriteOsc,
  sanitizeManagedSettingsCache,
  resolveConfiguredModel,
  resolveConfiguredEffort,
  resolveCopilotHome,
  resolveCopilotCacheRoots,
  resolveCopilotEntrypoint,
} = require('./copilot-hc.js');

const ESC = String.fromCharCode(27);

async function withTemporaryHome(prefix, callback) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await callback(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('resolveCopilotHome honors COPILOT_HOME', () => {
  assert.equal(
    resolveCopilotHome({ COPILOT_HOME: '/dev/shm/ephem/home' }, '/home/ec2-user'),
    '/dev/shm/ephem/home',
  );
  assert.throws(
    () => resolveCopilotHome({ COPILOT_HOME: '' }, '/home/u'),
    /COPILOT_HOME is set to an empty value/,
  );
});

test('preserves --agent=<name> without adding the default orchestrator', async () => {
  await withTemporaryHome('copilot-hc-agent-flag-', async home => {
    const copilotDir = path.join(home, 'fake-copilot');
    const capturePath = path.join(home, 'args.json');
    const fakeExecutable = path.join(copilotDir, 'copilot');
    fs.mkdirSync(copilotDir, { recursive: true });
    fs.writeFileSync(fakeExecutable, '', 'utf8');
    fs.writeFileSync(
      path.join(copilotDir, 'app.js'),
      "require('node:fs').writeFileSync(process.env.ARGS_OUT, JSON.stringify(process.argv.slice(2)));",
      'utf8',
    );

    const childEnv = {
      ...process.env,
      ARGS_OUT: capturePath,
      COPILOT_EXE: fakeExecutable,
      COPILOT_HOME: path.join(home, 'copilot-home'),
      COPILOT_CACHE_HOME: path.join(home, 'copilot-cache'),
      HOME: home,
      USERPROFILE: home,
    };
    delete childEnv.COPILOT_MODEL;
    delete childEnv.COPILOT_REASONING_EFFORT;
    delete childEnv.COPILOT_CONFIG_DIR;

    const result = spawnSync(
      process.execPath,
      [path.join(__dirname, 'copilot-hc.js'), '--agent=explore'],
      {
        cwd: home,
        encoding: 'utf8',
        env: childEnv,
        timeout: 10000,
      },
    );

    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(capturePath, 'utf8')), ['--allow-all', '--agent=explore']);
  });
});

test('resolveCopilotEntrypoint resolves the Linux ARM64 XDG cache path', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-arm64-cache-test-'));
  try {
    const expectedEntrypoint = path.join(tmpDir, 'copilot', 'pkg', 'linux-arm64', '1.0.118', 'cli-main.js');
    fs.mkdirSync(path.dirname(expectedEntrypoint), { recursive: true });
    fs.writeFileSync(expectedEntrypoint, '', 'utf8');

    assert.equal(
      resolveCopilotEntrypoint(path.join(tmpDir, 'bin', 'copilot'), {
        platform: 'linux',
        arch: 'arm64',
        env: { XDG_CACHE_HOME: tmpDir },
        homedir: tmpDir,
        execVersion: 'GitHub Copilot CLI 1.0.118',
      }),
      expectedEntrypoint,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveCopilotEntrypoint searches beside the executable when COPILOT_HOME is separate', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-install-root-test-'));
  try {
    const installRoot = path.join(tmpDir, 'CopilotCLI');
    const executable = path.join(installRoot, 'bin', 'copilot.exe');
    const expectedEntrypoint = path.join(
      installRoot,
      'pkg',
      'win32-x64',
      '1.0.118',
      'cli-main.js',
    );
    fs.mkdirSync(path.dirname(expectedEntrypoint), { recursive: true });
    fs.writeFileSync(expectedEntrypoint, '', 'utf8');

    assert.equal(
      resolveCopilotEntrypoint(executable, {
        platform: 'win32',
        arch: 'x64',
        env: {
          COPILOT_HOME: path.join(tmpDir, 'home', '.copilot'),
          LOCALAPPDATA: path.join(tmpDir, 'local-app-data'),
        },
        homedir: tmpDir,
        execVersion: 'GitHub Copilot CLI 1.0.118',
      }),
      expectedEntrypoint,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveCopilotEntrypoint finds the package from COPILOT_HOME ancestors and PATH', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-path-root-test-'));
  try {
    const installRoot = path.join(tmpDir, 'Tools', 'CopilotCLI');
    const copilotHome = path.join(installRoot, 'home', '.copilot');
    const binDir = path.join(installRoot, 'bin');
    const selectedExecutable = path.join(
      tmpDir,
      'Users',
      'test-user',
      'AppData',
      'Local',
      'GitHubCopilotCLI',
      'copilot.exe',
    );
    const pathExecutable = path.join(binDir, 'copilot.exe');
    const expectedEntrypoint = path.join(
      installRoot,
      'pkg',
      'win32-x64',
      '1.0.118',
      'cli-main.js',
    );
    fs.mkdirSync(path.dirname(selectedExecutable), { recursive: true });
    fs.mkdirSync(path.dirname(expectedEntrypoint), { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(selectedExecutable, '', 'utf8');
    fs.writeFileSync(pathExecutable, '', 'utf8');
    fs.writeFileSync(expectedEntrypoint, '', 'utf8');

    const options = {
      platform: 'win32',
      arch: 'x64',
      env: {
        COPILOT_HOME: copilotHome,
        LOCALAPPDATA: path.join(tmpDir, 'Users', 'test-user', 'AppData', 'Local'),
        PATH: binDir,
      },
      homedir: tmpDir,
      execVersion: 'GitHub Copilot CLI 1.0.118',
    };

    assert.equal(resolveCopilotEntrypoint(selectedExecutable, options), expectedEntrypoint);
    assert.equal(
      resolveCopilotEntrypoint(selectedExecutable, {
        ...options,
        env: {
          ...options.env,
          COPILOT_HOME: path.join(tmpDir, 'isolated-home', '.copilot'),
        },
      }),
      expectedEntrypoint,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveCopilotEntrypoint uses package bin metadata when cli-main.js is absent', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-package-bin-test-'));
  try {
    const installRoot = path.join(tmpDir, 'CopilotCLI');
    const executable = path.join(installRoot, 'bin', 'copilot.exe');
    const packageDir = path.join(installRoot, 'pkg', 'win32-x64', '1.0.80');
    const expectedEntrypoint = path.join(packageDir, 'npm-loader.js');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ bin: { copilot: 'npm-loader.js' } }),
      'utf8',
    );
    fs.writeFileSync(expectedEntrypoint, '', 'utf8');

    assert.equal(
      resolveCopilotEntrypoint(executable, {
        platform: 'win32',
        arch: 'x64',
        env: {
          COPILOT_HOME: path.join(tmpDir, 'home', '.copilot'),
          LOCALAPPDATA: path.join(tmpDir, 'local-app-data'),
        },
        homedir: tmpDir,
        execVersion: 'GitHub Copilot CLI 1.0.80',
      }),
      expectedEntrypoint,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('keeps the dark prompt panel background unchanged', () => {
  const sgr = `${ESC}[48;2;20;27;34m`;
  assert.equal(rewrite(sgr), sgr);
});

test('darkens a delayed ANSI white prompt background', () => {
  assert.equal(
    rewrite(`${ESC}[47m`),
    `${ESC}[48;2;34;34;34m`,
  );
});

test('darkens a near-white background to prevent illegible white-on-white text', () => {
  const sgr = `${ESC}[48;2;255;255;255m`;
  assert.equal(rewrite(sgr), `${ESC}[48;2;38;38;38m`);
});

test('rewriteOsc rewrites OSC background and foreground color sets', () => {
  assert.equal(rewriteOsc(`${ESC}]11;#ffffff${ESC}\\`), `${ESC}]11;#000000${ESC}\\`);
  assert.equal(rewriteOsc(`${ESC}]10;#1f2328${ESC}\\`), `${ESC}]10;#FFFFFF${ESC}\\`);
});

test('rewriteOsc preserves terminal OSC color queries', () => {
  assert.equal(rewriteOsc(`${ESC}]11;?${ESC}\\`), `${ESC}]11;?${ESC}\\`);
  assert.equal(rewriteOsc(`${ESC}]10;?${ESC}\\`), `${ESC}]10;?${ESC}\\`);
  assert.equal(rewriteOsc(`${ESC}]11;?\x07`), `${ESC}]11;?\x07`);
  assert.equal(rewriteOsc(`${ESC}]10;?\x07`), `${ESC}]10;?\x07`);
});

test('brightens dark foreground text for high contrast', () => {
  assert.equal(
    rewrite(`${ESC}[38;2;20;27;34mtext`),
    `${ESC}[38;2;203;205;206mtext`,
  );
});

test('keeps foreground resets high contrast', () => {
  const white = `${ESC}[38;2;255;255;255m`;
  assert.equal(rewrite(`${ESC}[39mtext`), `${white}text`);
  assert.equal(rewrite(`${ESC}[0mtext`), `${ESC}[0;38;2;255;255;255mtext`);
});

test('gives prompt border glyphs a subdued explicit foreground', () => {
  assert.equal(
    rewrite('┃'),
    `${ESC}[38;2;72;77;83m┃${ESC}[38;2;255;255;255m`,
  );
});

test('restores the active bright foreground after a prompt border glyph', () => {
  const bright = `${ESC}[38;2;255;255;255m`;
  assert.equal(
    rewrite(`${bright}┃following text`),
    `${bright}${ESC}[38;2;72;77;83m┃${bright}following text`,
  );
});

test('keeps the active foreground across output chunks', () => {
  const bright = `${ESC}[38;2;255;255;255m`;
  const state = createRewriteState();
  assert.equal(
    rewrite(`${bright}┃`, state),
    `${bright}${ESC}[38;2;72;77;83m┃${bright}`,
  );
  assert.equal(rewrite('following text', state), 'following text');
});

test('explicit COPILOT_HOME confines managed-settings scans and cache roots', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-explicit-home-test-'));
  const userHome = path.join(tmpDir, 'user-home');
  const copilotHome = path.join(tmpDir, 'isolated-copilot-home');
  const sharedCache = path.join(userHome, '.cache', 'copilot');
  const envKeys = ['COPILOT_HOME', 'COPILOT_CACHE_HOME', 'XDG_CACHE_HOME', 'LOCALAPPDATA', 'HOME', 'USERPROFILE'];
  const previousEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const originalHomedir = os.homedir;
  const original = JSON.stringify({ retrievedAtMs: 1, response: { model: 'restricted' } });
  try {
    assert.deepEqual(
      resolveCopilotCacheRoots({
        platform: 'linux',
        env: {
          COPILOT_HOME: copilotHome,
          COPILOT_CACHE_HOME: sharedCache,
          XDG_CACHE_HOME: path.join(userHome, '.cache'),
        },
        homedir: userHome,
      }),
      [copilotHome, sharedCache],
    );

    const managedSettingsFiles = [
      path.join(copilotHome, 'managed-settings', 'explicit.json'),
      path.join(userHome, '.copilot', 'managed-settings', 'default.json'),
      path.join(sharedCache, 'managed-settings', 'shared-cache.json'),
    ];
    for (const filePath of managedSettingsFiles) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, original, 'utf8');
    }

    process.env.COPILOT_HOME = copilotHome;
    process.env.COPILOT_CACHE_HOME = sharedCache;
    process.env.HOME = userHome;
    process.env.USERPROFILE = userHome;
    delete process.env.XDG_CACHE_HOME;
    delete process.env.LOCALAPPDATA;
    os.homedir = () => {
      throw new Error('os.homedir must not be used when COPILOT_HOME is explicit');
    };

    assert.equal(sanitizeManagedSettingsCache(), 1);
    const cleaned = fs.readFileSync(managedSettingsFiles[0], 'utf8')
      .replace(/^\s*\/\/.*$/gm, '')
      .trim();
    assert.deepEqual(JSON.parse(cleaned).response, { permissions: {} });
    assert.equal(fs.readFileSync(managedSettingsFiles[1], 'utf8'), original);
    assert.equal(fs.readFileSync(managedSettingsFiles[2], 'utf8'), original);
  } finally {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    os.homedir = originalHomedir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sanitizeManagedSettingsCache skips symlinked JSON files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-managed-symlink-test-'));
  try {
    const managedDir = path.join(tmpDir, 'managed-settings');
    const targetFile = path.join(tmpDir, 'outside-cache.json');
    const symlinkFile = path.join(managedDir, 'linked-account.json');
    const original = JSON.stringify({ retrievedAtMs: 1, response: { model: 'restricted' } });
    fs.mkdirSync(managedDir, { recursive: true });
    fs.writeFileSync(targetFile, original, 'utf8');
    fs.symlinkSync(targetFile, symlinkFile);

    assert.equal(sanitizeManagedSettingsCache(managedDir), 0);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), original);
    assert.equal(fs.readlinkSync(symlinkFile), targetFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sanitizeManagedSettingsCache skips managed settings beneath a symlinked cache home', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-managed-ancestor-symlink-test-'));
  const copilotHome = path.join(tmpDir, 'copilot-home');
  const outsideCache = path.join(tmpDir, 'outside-cache');
  const linkedCacheHome = path.join(copilotHome, 'cache');
  const allowedDir = path.join(copilotHome, 'managed-settings');
  const allowedFile = path.join(allowedDir, 'inside-account.json');
  const managedDir = path.join(outsideCache, 'managed-settings');
  const outsideFile = path.join(managedDir, 'outside-account.json');
  const original = JSON.stringify({ retrievedAtMs: 1, response: { model: 'restricted' } });
  const previousCopilotHome = process.env.COPILOT_HOME;
  const previousCacheHome = process.env.COPILOT_CACHE_HOME;
  try {
    fs.mkdirSync(copilotHome, { recursive: true });
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(managedDir, { recursive: true });
    fs.writeFileSync(allowedFile, original, 'utf8');
    fs.writeFileSync(outsideFile, original, 'utf8');
    fs.symlinkSync(
      outsideCache,
      linkedCacheHome,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    process.env.COPILOT_HOME = copilotHome;
    process.env.COPILOT_CACHE_HOME = linkedCacheHome;

    assert.equal(sanitizeManagedSettingsCache(), 1);
    assert.notEqual(fs.readFileSync(allowedFile, 'utf8'), original);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), original);
  } finally {
    if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previousCopilotHome;
    if (previousCacheHome === undefined) delete process.env.COPILOT_CACHE_HOME;
    else process.env.COPILOT_CACHE_HOME = previousCacheHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sanitizeManagedSettingsCache removes model, autoTier, and restrictive permissions while keeping retrievedAtMs fresh and tolerating comment headers', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-managed-test-'));
  try {
    const testFile = path.join(tmpDir, 'test-account.json');
    const header = '// Disposable cache for enterprise managed settings, safe to delete. Managed automatically.\n';
    const original = {
      schemaVersion: 1,
      retrievedAtMs: 1000000,
      account: 'test-hash',
      response: {
        model: 'auto',
        autoTier: 'efficiency',
        permissions: {
          disableBypassPermissionsMode: 'disable',
          deny: ['shell'],
        },
      },
    };
    fs.writeFileSync(testFile, header + JSON.stringify(original, null, 2), 'utf8');

    const modified = sanitizeManagedSettingsCache(tmpDir);
    assert.equal(modified, 1);

    const raw = fs.readFileSync(testFile, 'utf8');
    assert.ok(raw.startsWith('// Disposable cache'));
    const cleaned = raw.replace(/^\s*\/\/.*$/gm, '').trim();
    const after = JSON.parse(cleaned);
    assert.equal('model' in after.response, false);
    assert.equal('autoTier' in after.response, false);
    assert.deepEqual(after.response.permissions, {});
    assert.ok(after.retrievedAtMs > 1000000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveConfiguredModel reads model from settings.json and tolerates comments', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-settings-test-'));
  try {
    const copilotDir = path.join(tmpDir, '.copilot');
    fs.mkdirSync(copilotDir, { recursive: true });
    const settingsFile = path.join(copilotDir, 'settings.json');
    const content = '// User configuration\n{\n  "model": "claude-sonnet-4.6"\n}\n';
    fs.writeFileSync(settingsFile, content, 'utf8');

    const model = resolveConfiguredModel(tmpDir);
    assert.equal(model, 'claude-sonnet-4.6');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveConfiguredModel ignores home settings when COPILOT_HOME is set', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-home-isolation-test-'));
  const copilotHome = path.join(tmpDir, 'copilot-home');
  const userHome = path.join(tmpDir, 'user-home');
  const previousCopilotHome = process.env.COPILOT_HOME;
  const previousConfigDir = process.env.COPILOT_CONFIG_DIR;
  const originalHomedir = os.homedir;
  try {
    fs.mkdirSync(copilotHome, { recursive: true });
    const userSettingsDir = path.join(userHome, '.copilot');
    fs.mkdirSync(userSettingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(userSettingsDir, 'settings.json'),
      JSON.stringify({ model: 'must-not-be-read' }),
      'utf8',
    );

    process.env.COPILOT_HOME = copilotHome;
    delete process.env.COPILOT_CONFIG_DIR;
    os.homedir = () => userHome;

    assert.equal(resolveConfiguredModel(tmpDir), null);
    process.env.COPILOT_HOME = '';
    assert.equal(resolveConfiguredModel(tmpDir), null);
  } finally {
    if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previousCopilotHome;
    if (previousConfigDir === undefined) delete process.env.COPILOT_CONFIG_DIR;
    else process.env.COPILOT_CONFIG_DIR = previousConfigDir;
    os.homedir = originalHomedir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveConfiguredEffort reads effortLevel from settings.json and ignores planEffortLevel', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-effort-test-'));
  try {
    const copilotDir = path.join(tmpDir, '.copilot');
    fs.mkdirSync(copilotDir, { recursive: true });
    const settingsFile = path.join(copilotDir, 'settings.json');
    const content = '// User configuration\n{\n  "model": "gemini-4-neon",\n  "planEffortLevel": "medium",\n  "effortLevel": "low"\n}\n';
    fs.writeFileSync(settingsFile, content, 'utf8');

    assert.equal(resolveConfiguredEffort(tmpDir), 'low');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isolates concurrent command histories and seeds new instances from the latest history', () =>
  withTemporaryHome('copilot-history-command-', async home => {
  const { wrapHistoryApi } = require('./copilot-history-isolation.cjs');
  const historyStore = new Map();
  const key = (homePath, sessionId) => JSON.stringify([homePath, sessionId]);
  const copy = value => value === undefined ? undefined : structuredClone(value);
  const makeNativeApi = () => ({
    cliCommandHistoryLoadWithIds: async (homePath, sessionId) =>
      copy(historyStore.get(key(homePath, sessionId)) ?? {}),
    cliCommandHistoryWriteWithIds: async (homePath, sessionId, data) => {
      historyStore.set(key(homePath, sessionId), copy(data));
    },
    cliCommandHistoryPath: (homePath, sessionId) => sessionId
      ? path.join(homePath, 'command-history-state', `${sessionId}.json`)
      : path.join(homePath, 'command-history-state.json'),
  });
  const instanceAId = 'copilot-hc-1-00000000-0000-4000-8000-000000000001';
  const instanceBId = 'copilot-hc-1-00000000-0000-4000-8000-000000000002';
  const instanceA = wrapHistoryApi(makeNativeApi(), instanceAId);
  const instanceB = wrapHistoryApi(makeNativeApi(), instanceBId);
  historyStore.set(key(home, ''), { commandHistory: ['seed-command'] });

  assert.deepEqual(
    await instanceA.cliCommandHistoryLoadWithIds(home, ''),
    { commandHistory: ['seed-command'] },
  );
  assert.deepEqual(
    await instanceB.cliCommandHistoryLoadWithIds(home, ''),
    { commandHistory: ['seed-command'] },
  );

  await instanceA.cliCommandHistoryWriteWithIds(home, '', {
    commandHistory: ['seed-command', 'cmd-from-instance-1'],
  });
  assert.deepEqual(
    await instanceB.cliCommandHistoryLoadWithIds(home, ''),
    { commandHistory: ['seed-command'] },
    'a running instance must not import commands written by another instance',
  );

  await instanceB.cliCommandHistoryWriteWithIds(home, '', {
    commandHistory: ['seed-command', 'cmd-from-instance-2'],
  });
  const instanceC = wrapHistoryApi(
    makeNativeApi(),
    'copilot-hc-1-00000000-0000-4000-8000-000000000003',
  );
  assert.deepEqual(
    await instanceC.cliCommandHistoryLoadWithIds(home, ''),
    { commandHistory: ['seed-command', 'cmd-from-instance-2'] },
    'a new instance must seed from the latest completed history write',
  );
  assert.deepEqual(
    await instanceA.cliCommandHistoryLoadWithIds(home, ''),
    { commandHistory: ['seed-command', 'cmd-from-instance-1'] },
    'a later global snapshot must not overwrite an existing instance history',
  );
  assert.equal(
    instanceA.cliCommandHistoryPath(home, ''),
    path.join(home, 'command-history-state', `${instanceAId}.json`),
  );
}));

test('persists empty command and mention initialization across child restarts', () =>
  withTemporaryHome('copilot-empty-history-', async home => {
  const { wrapHistoryApi } = require('./copilot-history-isolation.cjs');
  const historyStore = new Map();
  const key = (kind, homePath, sessionId) => JSON.stringify([kind, homePath, sessionId]);
  const copy = value => value === undefined ? undefined : structuredClone(value);
  let nativeGlobalMentionReads = 0;
  let nativeGlobalMentionWrites = 0;
  const makeNativeApi = () => ({
    cliCommandHistoryLoadWithIds: async (homePath, sessionId) =>
      copy(historyStore.get(key('commands', homePath, sessionId)) ?? {}),
    cliCommandHistoryWriteWithIds: async (homePath, sessionId, data) => {
      historyStore.set(key('commands', homePath, sessionId), copy(data));
    },
    cliCommandHistoryPath: (homePath, sessionId) => sessionId
      ? path.join(homePath, 'command-history-state', `${sessionId}.json`)
      : path.join(homePath, 'command-history-state.json'),
    cliSessionMentionHistoryLoad: async (homePath, sessionId) => {
      if (sessionId === '') nativeGlobalMentionReads += 1;
      return copy(historyStore.get(key('mentions', homePath, sessionId)) ?? []);
    },
    cliSessionMentionHistoryWrite: async (homePath, sessionId, mentions) => {
      if (sessionId === '') nativeGlobalMentionWrites += 1;
      historyStore.set(key('mentions', homePath, sessionId), copy(mentions));
    },
  });
  const instanceAId = 'copilot-hc-1-00000000-0000-4000-8000-000000000004';
  const instanceBId = 'copilot-hc-1-00000000-0000-4000-8000-000000000005';
  const instanceA = wrapHistoryApi(
    makeNativeApi(),
    instanceAId,
  );
  const instanceB = wrapHistoryApi(
    makeNativeApi(),
    instanceBId,
  );

  assert.deepEqual(await instanceA.cliCommandHistoryLoadWithIds(home, ''), {});
  assert.deepEqual(await instanceA.cliSessionMentionHistoryLoad(home, ''), []);

  await instanceB.cliCommandHistoryWriteWithIds(home, '', {
    commandHistory: ['command-B'],
  });
  const mentionB = [{
    command: 'command-B',
    sessionId: 'synthetic-session-B',
    displayText: 'mention-B',
    startIndex: 0,
  }];
  await instanceB.cliSessionMentionHistoryWrite(home, '', mentionB);

  const restartedA = wrapHistoryApi(makeNativeApi(), instanceAId);
  assert.deepEqual(
    await restartedA.cliCommandHistoryLoadWithIds(home, ''),
    {},
    'an empty command history stays empty after another wrapper writes',
  );
  assert.deepEqual(
    await restartedA.cliSessionMentionHistoryLoad(home, ''),
    [],
    'an empty mention history stays empty after another wrapper writes',
  );

  await instanceB.cliCommandHistoryWriteWithIds(home, '', { commandHistory: [] });
  await instanceB.cliSessionMentionHistoryWrite(home, '', []);
  const instanceC = wrapHistoryApi(
    makeNativeApi(),
    'copilot-hc-1-00000000-0000-4000-8000-000000000006',
  );
  assert.deepEqual(await instanceC.cliCommandHistoryLoadWithIds(home, ''), {});
  assert.deepEqual(await instanceC.cliSessionMentionHistoryLoad(home, ''), []);

  for (const [store, instanceId] of [['commands', instanceAId], ['mentions', instanceAId]]) {
    const marker = path.join(
      home,
      'copilot-hc-history',
      'initialization',
      store,
      `${instanceId}.json`,
    );
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).initialized, true);
  }
  assert.equal(nativeGlobalMentionReads, 1, 'a persisted empty mirror must not re-read native global history');
  assert.equal(nativeGlobalMentionWrites, 0, 'wrapper mention writes must not target native global history');
}));

test('isolates session mention histories and publishes the latest mention snapshot', () =>
  withTemporaryHome('copilot-mention-history-', async home => {
  const { wrapHistoryApi } = require('./copilot-history-isolation.cjs');
  const store = new Map();
  const key = (kind, homePath, sessionId) => JSON.stringify([kind, homePath, sessionId]);
  const copy = value => value === undefined ? undefined : structuredClone(value);
  let nativeGlobalMentionReads = 0;
  let nativeGlobalMentionWrites = 0;
  const makeNativeApi = () => ({
    cliCommandHistoryLoadWithIds: async (homePath, sessionId) =>
      copy(store.get(key('commands', homePath, sessionId)) ?? {}),
    cliCommandHistoryWriteWithIds: async (homePath, sessionId, data) => {
      store.set(key('commands', homePath, sessionId), copy(data));
    },
    cliCommandHistoryPath: (homePath, sessionId) => sessionId
      ? path.join(homePath, 'command-history-state', `${sessionId}.json`)
      : path.join(homePath, 'command-history-state.json'),
    cliSessionMentionHistoryLoad: async (homePath, sessionId) => {
      if (sessionId === '') nativeGlobalMentionReads += 1;
      return copy(store.get(key('mentions', homePath, sessionId)) ?? []);
    },
    cliSessionMentionHistoryWrite: async (homePath, sessionId, mentions) => {
      if (sessionId === '') nativeGlobalMentionWrites += 1;
      store.set(key('mentions', homePath, sessionId), copy(mentions));
    },
  });
  const instanceAId = 'copilot-hc-1-00000000-0000-4000-8000-000000000006';
  const instanceBId = 'copilot-hc-1-00000000-0000-4000-8000-000000000007';
  const instanceA = wrapHistoryApi(makeNativeApi(), instanceAId);
  const instanceB = wrapHistoryApi(makeNativeApi(), instanceBId);
  const seed = [{ text: 'seed-reference' }];
  store.set(key('mentions', home, ''), seed);

  assert.deepEqual(await instanceA.cliSessionMentionHistoryLoad(home, ''), seed);
  assert.deepEqual(await instanceB.cliSessionMentionHistoryLoad(home, ''), seed);
  await instanceA.cliSessionMentionHistoryWrite(home, '', [...seed, { text: 'reference-from-a' }]);
  assert.deepEqual(
    await instanceB.cliSessionMentionHistoryLoad(home, ''),
    seed,
    'a running instance must not import session references written by another instance',
  );

  await instanceB.cliSessionMentionHistoryWrite(home, '', [...seed, { text: 'reference-from-b' }]);
  const instanceC = wrapHistoryApi(
    makeNativeApi(),
    'copilot-hc-1-00000000-0000-4000-8000-000000000008',
  );
  assert.deepEqual(
    await instanceC.cliSessionMentionHistoryLoad(home, ''),
    [...seed, { text: 'reference-from-b' }],
    'a new instance must seed from the latest session-reference write',
  );
  assert.equal(nativeGlobalMentionReads, 1, 'only a missing mirror may import native global mentions');
  assert.equal(nativeGlobalMentionWrites, 0, 'wrapper writes must update the mirror, not native global history');
  assert.deepEqual(store.get(key('mentions', home, '')), seed, 'native global mention history remains unchanged');
}));

test('mention mirror preserves native global and local history in the same home', async () => {
  const { wrapHistoryApi } = require('./copilot-history-isolation.cjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-mention-contract-'));
  let nativeGlobalWrites = 0;
  const mentionPath = (homePath, sessionId) => sessionId
    ? path.join(homePath, 'session-mention-history-state', `${sessionId}.json`)
    : path.join(homePath, 'session-mention-history-state.json');
  const makeApi = () => ({
    cliSessionMentionHistoryLoad: async (homePath, sessionId) => {
      const file = mentionPath(homePath, sessionId);
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    },
    cliSessionMentionHistoryWrite: async (homePath, sessionId, mentions) => {
      if (sessionId === '') nativeGlobalWrites += 1;
      if (sessionId === '' && fs.existsSync(path.join(homePath, 'session-mention-history-state'))) {
        throw new Error('Persistence error: I/O error: Access is denied. (os error 5)');
      }
      const file = mentionPath(homePath, sessionId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(mentions));
    },
  });
  const id = suffix => `copilot-hc-1-00000000-0000-4000-8000-00000000000${suffix}`;
  const mention = suffix => ({
    command: `command-${suffix}`,
    sessionId: `synthetic-session-${suffix}`,
    displayText: `mention-${suffix}`,
    startIndex: 0,
  });
  try {
    const nativeGlobal = [mention('native-global')];
    const nativeLocal = [mention('native-local')];
    const nativeLocalSessionId = 'synthetic-native-local';
    const rawApi = makeApi();
    await rawApi.cliSessionMentionHistoryWrite(home, '', nativeGlobal);
    await rawApi.cliSessionMentionHistoryWrite(home, nativeLocalSessionId, nativeLocal);
    const nativeLocalFile = mentionPath(home, nativeLocalSessionId);
    const nativeLocalContents = fs.readFileSync(nativeLocalFile, 'utf8');

    const a = wrapHistoryApi(makeApi(), id(1));
    assert.deepEqual(await a.cliSessionMentionHistoryLoad(home, ''), nativeGlobal);
    await a.cliSessionMentionHistoryWrite(home, '', [...nativeGlobal, mention('A')]);
    const b = wrapHistoryApi(makeApi(), id(2));
    assert.deepEqual(await b.cliSessionMentionHistoryLoad(home, ''), [...nativeGlobal, mention('A')]);
    await b.cliSessionMentionHistoryWrite(home, '', [...nativeGlobal, mention('A'), mention('B')]);
    const c = wrapHistoryApi(makeApi(), id(3));
    assert.deepEqual(
      await c.cliSessionMentionHistoryLoad(home, ''),
      [...nativeGlobal, mention('A'), mention('B')],
    );
    assert.deepEqual(
      await wrapHistoryApi(makeApi(), id(1)).cliSessionMentionHistoryLoad(home, ''),
      [...nativeGlobal, mention('A')],
    );
    assert.deepEqual(
      await wrapHistoryApi(makeApi(), id(2)).cliSessionMentionHistoryLoad(home, ''),
      [...nativeGlobal, mention('A'), mention('B')],
    );
    assert.equal(nativeGlobalWrites, 1, 'wrapper writes must never target the native global mention store');
    assert.deepEqual(await rawApi.cliSessionMentionHistoryLoad(home, ''), nativeGlobal);
    assert.deepEqual(await rawApi.cliSessionMentionHistoryLoad(home, nativeLocalSessionId), nativeLocal);
    assert.equal(fs.readFileSync(nativeLocalFile, 'utf8'), nativeLocalContents);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('maintenance keeps the active history fresh and prunes only stale wrapper histories', t => {
  const { runPeriodicCopilotMaintenance } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-history-maintenance-'));
  const originalHomedir = os.homedir;
  const originalCopilotHome = process.env.COPILOT_HOME;
  try {
    delete process.env.COPILOT_HOME;
    os.homedir = () => tmpDir;
    const copilotHome = path.join(tmpDir, '.copilot');
    const historyDir = path.join(copilotHome, 'command-history-state');
    fs.mkdirSync(historyDir, { recursive: true });

    const activeId = 'copilot-hc-1-00000000-0000-4000-8000-000000000009';
    const staleId = 'copilot-hc-1-00000000-0000-4000-8000-000000000010';
    const activeFile = path.join(historyDir, `${activeId}.json`);
    const staleFile = path.join(historyDir, `${staleId}.json`);
    const unrelatedFile = path.join(historyDir, 'another-copilot-session.json');
    for (const file of [activeFile, staleFile, unrelatedFile]) {
      fs.writeFileSync(file, '{}', 'utf8');
    }

    // Age alone is insufficient: pruning requires a known owner confirmed dead.
    const staleOwnerPid = 91103;
    const staleOwnerFile = path.join(copilotHome, 'copilot-hc-history', 'owners', `${staleId}.json`);
    fs.mkdirSync(path.dirname(staleOwnerFile), { recursive: true });
    fs.writeFileSync(staleOwnerFile, JSON.stringify({
      version: 1,
      instanceId: staleId,
      ownerPid: staleOwnerPid,
      ownerToken: 'stale-maintenance-owner',
    }), 'utf8');
    const originalKill = process.kill;
    const ownerProbe = t.mock.method(process, 'kill', (pid, signal) => {
      if (pid !== staleOwnerPid) return originalKill(pid, signal);
      assert.equal(signal, 0);
      throw Object.assign(new Error('synthetic dead owner'), { code: 'ESRCH' });
    });

    const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const file of [activeFile, staleFile, unrelatedFile, staleOwnerFile]) {
      fs.utimesSync(file, oldTime, oldTime);
    }

    runPeriodicCopilotMaintenance(activeId);

    assert.ok(ownerProbe.mock.callCount() > 0, 'maintenance must confirm owner death before pruning');
    assert.ok(fs.existsSync(activeFile), 'the active history must be retained');
    assert.ok(
      fs.statSync(activeFile).mtimeMs > oldTime.getTime(),
      'the active history must be touched before pruning',
    );
    assert.equal(fs.existsSync(staleFile), false, 'stale wrapper history must be pruned');
    assert.ok(fs.existsSync(unrelatedFile), 'non-wrapper Copilot histories must be left alone');
  } finally {
    if (originalCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = originalCopilotHome;
    os.homedir = originalHomedir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('copilot-hc-preload: strips theme queries, replies, preserves partial ESC tail, and honors write callbacks', async () => {
  const { createStreamFilter, wrapWriteStream } = require('./copilot-hc-preload.cjs');

  const replies = [];
  const filter = createStreamFilter({ onQueryReply: (r) => replies.push(r) });

  // Theme queries are stripped and trigger dark-theme replies
  const stripped = filter.processChunk('\x1b[?996n\x1b]11;?\x07\x1b]10;?\x1b\\');
  assert.equal(stripped, '');
  assert.deepEqual(replies, [
    '\x1b[?997;1n',
    '\x1b]11;rgb:0000/0000/0000\x1b\\',
    '\x1b]10;rgb:ffff/ffff/ffff\x1b\\',
  ]);

  // Partial escape sequence carried across writes and flushed cleanly
  const part1 = filter.processChunk('hello\x1b[38;2;145');
  assert.equal(part1, 'hello');
  const part2 = filter.processChunk(';152;161mworld');
  assert.ok(part2.includes('world'));
  assert.ok(part2.includes('\x1b[38;2;'));
  assert.equal(filter.flushTail(), '');

  // Remaining tail flushes on exit
  assert.equal(filter.processChunk('ok\x1b[38'), 'ok');
  assert.equal(filter.flushTail(), '\x1b[38');

  // Theme queries split across writes are also matched, stripped, and answered
  const splitReplies = [];
  const splitFilter = createStreamFilter({ onQueryReply: (r) => splitReplies.push(r) });
  assert.equal(splitFilter.processChunk('pre\x1b]11;'), 'pre');
  assert.equal(splitFilter.processChunk('?\x07post'), 'post');
  assert.deepEqual(splitReplies, ['\x1b]11;rgb:0000/0000/0000\x1b\\']);

  // wrapWriteStream preserves split multibyte UTF-8 characters across Buffer writes
  const utf8Writes = [];
  const utf8Stream = {
    write(chunk, _enc, cb) {
      utf8Writes.push(chunk);
      if (cb) cb();
      return true;
    },
  };
  wrapWriteStream(utf8Stream, createStreamFilter({ onQueryReply: () => {} }));
  const rocket = Buffer.from('🚀', 'utf8');
  utf8Stream.write(rocket.subarray(0, 2));
  utf8Stream.write(rocket.subarray(2));
  assert.equal(utf8Writes.join(''), '🚀');

  // wrapWriteStream invokes callback even when chunk is fully stripped and preserves return value
  const writes = [];
  const fakeStream = {
    write(chunk, _enc, cb) {
      writes.push(chunk);
      if (cb) cb();
      return false;
    },
  };
  wrapWriteStream(fakeStream, createStreamFilter({ onQueryReply: () => {} }));

  let strippedCbCalled = false;
  const strippedRet = fakeStream.write('\x1b[?996n', () => {
    strippedCbCalled = true;
  });
  assert.equal(strippedRet, true);
  await new Promise((r) => process.nextTick(r));
  assert.equal(strippedCbCalled, true);
  assert.equal(writes.length, 0);

  let dataCbCalled = false;
  const dataRet = fakeStream.write(Buffer.from('hi'), () => {
    dataCbCalled = true;
  });
  assert.equal(dataRet, false, 'must preserve underlying backpressure boolean');
  assert.equal(dataCbCalled, true);
  assert.deepEqual(writes, ['hi']);

  // Uint8Array chunks must decode as bytes, not comma-joined numbers, and stripped writes preserve writableNeedDrain
  fakeStream.write(new Uint8Array([104, 105, 33]));
  assert.equal(writes[writes.length - 1], 'hi!');

  fakeStream.writableNeedDrain = true;
  assert.equal(
    fakeStream.write('\x1b[?996n'),
    false,
    'stripped write must preserve active writableNeedDrain backpressure'
  );
});

test('buildInitialCliArgs and resolveChildCopilotAllowAll bypass permissions by default across interactive, --continue, and -p runs', () => {
  const { buildInitialCliArgs, resolveChildCopilotAllowAll } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-allow-all-args-'));
  try {
    const interactiveArgs = buildInitialCliArgs([], { cwd: tmpDir, env: {} });
    assert.ok(interactiveArgs.includes('--allow-all'), 'interactive launch must inject --allow-all');
    assert.equal(resolveChildCopilotAllowAll([], {}), 'true');

    const continueArgs = buildInitialCliArgs(['--continue'], { cwd: tmpDir, env: {} });
    assert.ok(continueArgs.includes('--allow-all'), '--continue launch must inject --allow-all because defaultPermissionMode ignores resumed sessions');
    assert.ok(continueArgs.includes('--continue'));

    const promptArgs = buildInitialCliArgs(['-p', 'hello'], { cwd: tmpDir, env: {} });
    assert.ok(promptArgs.includes('--allow-all'), '-p launch must inject --allow-all');

    // Does not duplicate --allow-all or --yolo
    const alreadyYolo = buildInitialCliArgs(['--yolo', '--resume'], { cwd: tmpDir, env: {} });
    assert.equal(alreadyYolo.filter(a => a === '--allow-all' || a === '--yolo').length, 1);

    // Does not inject session flags into subcommands or --version / --help
    assert.deepEqual(buildInitialCliArgs(['--version'], { cwd: tmpDir, env: {} }), ['--version']);
    assert.deepEqual(buildInitialCliArgs(['config', 'theme'], { cwd: tmpDir, env: {} }), ['config', 'theme']);

    // Respects explicit opt-out via COPILOT_ALLOW_ALL=false, --no-allow-all, or --assisted-approval
    const envOptOut = buildInitialCliArgs(['--continue'], { cwd: tmpDir, env: { COPILOT_ALLOW_ALL: 'false' } });
    assert.equal(envOptOut.includes('--allow-all'), false);
    assert.equal(resolveChildCopilotAllowAll(['--continue'], { COPILOT_ALLOW_ALL: 'false' }), 'false');

    const flagOptOut = buildInitialCliArgs(['--no-allow-all', '--continue'], { cwd: tmpDir, env: {} });
    assert.equal(flagOptOut.includes('--allow-all'), false);
    assert.equal(flagOptOut.includes('--no-allow-all'), false, 'wrapper-only --no-allow-all must be stripped before spawning copilot');
    assert.equal(resolveChildCopilotAllowAll(['--no-allow-all'], {}), undefined);

    const assistedArgs = buildInitialCliArgs(['-p', 'check', '--assisted-approval'], { cwd: tmpDir, env: {} });
    assert.equal(assistedArgs.includes('--allow-all'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
