const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const rawMkdtempSync = fs.mkdtempSync;
const originalMkdtempSync = fs.mkdtempSync.bind(fs);
// Windows can return 8.3 temp paths; resolver results use canonical realpaths.
fs.mkdtempSync = (...args) => (fs.realpathSync.native || fs.realpathSync)(originalMkdtempSync(...args));
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { spawnSync } = childProcess;
const pathLookupSubprocesses = [];
const shimExecutionAttempts = [];
const versionProbeCalls = [];
const versionProbeOutput = 'GitHub Copilot CLI 1.0.118';
let interceptVersionProbes = false;
const originalChildProcessMethods = {};
for (const method of ['execFileSync', 'spawn', 'spawnSync']) {
  const original = childProcess[method];
  originalChildProcessMethods[method] = original;
  childProcess[method] = function instrumentedSubprocess(command, ...args) {
    const executable = path.basename(String(command)).toLowerCase();
    if (executable === 'which' || executable === 'where.exe') {
      pathLookupSubprocesses.push(`${method}:${executable}`);
      throw Object.assign(new Error(`Unexpected PATH helper: ${executable}`), { code: 'ENOENT' });
    }
    if (executable === 'copilot.cmd') {
      shimExecutionAttempts.push(String(command));
      throw new Error('npm copilot.cmd shims must not execute');
    }
    if (
      method === 'execFileSync' &&
      interceptVersionProbes &&
      Array.isArray(args[0]) &&
      args[0][0] === '--version'
    ) {
      versionProbeCalls.push({
        method,
        command: String(command),
        args: args[0].slice(),
      });
      return versionProbeOutput;
    }
    return original.call(this, command, ...args);
  };
}
const copilotApi = require('./copilot-hc.js');
for (const [method, original] of Object.entries(originalChildProcessMethods)) {
  childProcess[method] = original;
}
const {
  createRewriteState,
  rewrite,
  rewriteOsc,
  sanitizeManagedSettingsCache,
  resolveConfiguredModel,
  resolveConfiguredEffort,
  resolveCopilotHome,
  resolveCopilotCacheRoots,
  findCopilotPathExecutables,
  findCopilotExecutable,
  resolveCopilotEntrypoint,
  syncToolsCopilotExecutables,
} = copilotApi;

const ESC = String.fromCharCode(27);

test('findCopilotExecutable finds an absolute PATH candidate without subprocess lookup', () => {
  const home = fs.mkdtempSync(path.join(os.homedir(), 'copilot-path-search-'));
  try {
    const pathDir = path.join(home, 'bin');
    const executable = path.join(pathDir, process.platform === 'win32' ? 'copilot.exe' : 'copilot');
    fs.mkdirSync(pathDir);
    fs.writeFileSync(executable, '');
    if (process.platform !== 'win32') fs.chmodSync(executable, 0o755);

    pathLookupSubprocesses.length = 0;
    const result = findCopilotExecutable({
      platform: process.platform,
      env: { COPILOT_EXE: '', PATH: pathDir },
      homedir: home,
      fixedCandidates: [],
    });

    assert.equal(result, (fs.realpathSync.native || fs.realpathSync)(executable));
    assert.deepEqual(pathLookupSubprocesses, []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('findCopilotExecutable rejects untrusted PATH directories without subprocess lookup', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-untrusted-'));
  try {
    const home = fs.mkdtempSync(path.join(os.homedir(), 'copilot-untrusted-home-'));
    try {
      for (const platform of ['linux', 'win32']) {
        const executable = path.join(tempDir, platform === 'win32' ? 'copilot.exe' : 'copilot');
        fs.writeFileSync(executable, '');
        if (platform !== 'win32') fs.chmodSync(executable, 0o755);

        pathLookupSubprocesses.length = 0;
        const result = findCopilotExecutable({
          platform,
          env: { COPILOT_EXE: '', PATH: tempDir },
          homedir: home,
          fixedCandidates: [],
        });

        assert.equal(result, '', `${platform} lookup must reject an untrusted PATH directory`);
        assert.deepEqual(pathLookupSubprocesses, [], `${platform} lookup must not spawn a helper`);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Temp executables remain untrusted when HOME or COPILOT_HOME points inside Temp', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-configured-temp-root-'));
  const executable = path.join(tempRoot, process.platform === 'win32' ? 'copilot.exe' : 'copilot');
  try {
    fs.writeFileSync(executable, '', 'utf8');
    fs.writeFileSync(path.join(tempRoot, 'app.js'), '', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(executable, 0o755);

    const baseEnv = {
      COPILOT_EXE: '',
      PATH: tempRoot,
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
      TMPDIR: os.tmpdir(),
    };
    const scenarios = [
      {
        name: 'HOME/USERPROFILE',
        homedir: tempRoot,
        env: {
          ...baseEnv,
          HOME: tempRoot,
          USERPROFILE: tempRoot,
          COPILOT_HOME: path.join(os.homedir(), 'copilot-home'),
        },
      },
      {
        name: 'COPILOT_HOME',
        homedir: os.homedir(),
        env: {
          ...baseEnv,
          HOME: os.homedir(),
          USERPROFILE: os.homedir(),
          COPILOT_HOME: tempRoot,
        },
      },
    ];

    const scenario = scenarios[0];
    const canonicalExecutable = (fs.realpathSync.native || fs.realpathSync)(executable);
    const executableAlias = `${tempRoot}${path.sep}.${path.sep}${path.basename(executable)}`;
    assert.equal(
      findCopilotExecutable({
        platform: process.platform,
        env: { ...scenario.env, COPILOT_EXE: executableAlias },
        homedir: scenario.homedir,
        fixedCandidates: [],
      }),
      canonicalExecutable,
      'an absolute COPILOT_EXE override must be returned canonically',
    );

    versionProbeCalls.length = 0;
    interceptVersionProbes = true;
    try {
      for (const scenario of scenarios) {
        assert.equal(
          findCopilotExecutable({
            platform: process.platform,
            env: scenario.env,
            homedir: scenario.homedir,
            fixedCandidates: [],
          }),
          '',
          `${scenario.name} must not trust an executable in Temp`,
        );
        const options = {
          platform: process.platform,
          arch: process.arch,
          env: scenario.env,
          homedir: scenario.homedir,
        };
        assert.throws(
          () => resolveCopilotEntrypoint(executable, options),
          /Refusing to execute untrusted Copilot CLI executable/,
          `${scenario.name} must reject before probing an untrusted executable`,
        );
        assert.deepEqual(
          versionProbeCalls,
          [],
          `${scenario.name} must not probe an untrusted executable`,
        );
        assert.throws(
          () => resolveCopilotEntrypoint(executable, {
            ...options,
            execVersion: versionProbeOutput,
          }),
          /Copilot CLI entrypoint/,
          `${scenario.name} must not resolve an entrypoint in Temp`,
        );
        assert.deepEqual(
          versionProbeCalls,
          [],
          `${scenario.name} with an injected version must not probe`,
        );
      }

      const scenario = scenarios[0];
      const mismatchedOverrideOptions = {
        platform: process.platform,
        arch: process.arch,
        env: {
          ...scenario.env,
          COPILOT_EXE: path.join(tempRoot, 'different-copilot.exe'),
        },
        homedir: scenario.homedir,
      };
      versionProbeCalls.length = 0;
      assert.throws(
        () => resolveCopilotEntrypoint(executable, mismatchedOverrideOptions),
        /Refusing to execute untrusted Copilot CLI executable/,
        'a different COPILOT_EXE override must not authorize the probe',
      );
      assert.deepEqual(versionProbeCalls, [], 'a mismatched override must not be probed');

      const missingExecutable = path.join(tempRoot, 'missing-copilot.exe');
      const missingOverrideOptions = {
        ...mismatchedOverrideOptions,
        env: { ...scenario.env, COPILOT_EXE: missingExecutable },
      };
      versionProbeCalls.length = 0;
      assert.throws(
        () => resolveCopilotEntrypoint(missingExecutable, missingOverrideOptions),
        /Refusing to execute untrusted Copilot CLI executable/,
        'a non-existent matching override must not authorize the probe',
      );
      assert.deepEqual(
        versionProbeCalls,
        [],
        'a non-existent matching override must not be probed',
      );

      const originalCwd = process.cwd();
      try {
        process.chdir(tempRoot);
        const relativeExecutable = path.basename(executable);
        const relativeOverrideOptions = {
          platform: process.platform,
          arch: process.arch,
          env: { ...scenario.env, COPILOT_EXE: relativeExecutable, PATH: '' },
          homedir: scenario.homedir,
        };
        assert.equal(
          findCopilotExecutable({
            platform: process.platform,
            env: relativeOverrideOptions.env,
            homedir: scenario.homedir,
            fixedCandidates: [],
          }),
          '',
          'a relative COPILOT_EXE override must not be returned',
        );
        versionProbeCalls.length = 0;
        assert.throws(
          () => resolveCopilotEntrypoint(relativeExecutable, relativeOverrideOptions),
          /Refusing to execute untrusted Copilot CLI executable/,
          'a relative COPILOT_EXE override must not authorize the probe',
        );
        assert.deepEqual(
          versionProbeCalls,
          [],
          'a relative COPILOT_EXE override must not be probed',
        );
      } finally {
        process.chdir(originalCwd);
      }

      const matchingOverride = executableAlias;
      const matchingOverrideOptions = {
        ...mismatchedOverrideOptions,
        env: { ...scenario.env, COPILOT_EXE: executable },
      };
      versionProbeCalls.length = 0;
      assert.throws(
        () => resolveCopilotEntrypoint(matchingOverride, matchingOverrideOptions),
        /Copilot CLI entrypoint for version 1\.0\.118 not found/,
        'a matching COPILOT_EXE override may authorize probing its canonical path',
      );
      assert.deepEqual(
        versionProbeCalls,
        [{ method: 'execFileSync', command: canonicalExecutable, args: ['--version'] }],
        'the version probe must receive the canonical approved executable path',
      );
    } finally {
      interceptVersionProbes = false;
      versionProbeCalls.length = 0;
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('syncToolsCopilotExecutables atomically replaces same-size stale executables', {
  skip: process.platform !== 'win32',
}, () => {
  const home = fs.mkdtempSync(path.join(os.homedir(), 'copilot-sync-home-'));
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-sync-target-'));
  try {
    const appData = path.join(home, 'AppData', 'Roaming');
    const sourceExe = path.join(
      appData,
      'npm',
      'node_modules',
      '@github',
      'copilot',
      'node_modules',
      '@github',
      'copilot-win32-x64',
      'copilot.exe',
    );
    const targetExe = path.join(targetDir, 'copilot.exe');
    const oldBytes = Buffer.from('old exe');
    const newBytes = Buffer.from('new exe');
    assert.equal(oldBytes.length, newBytes.length);
    fs.mkdirSync(path.dirname(sourceExe), { recursive: true });
    fs.writeFileSync(sourceExe, newBytes);
    fs.writeFileSync(targetExe, oldBytes);

    const script = `
      const fs = require('node:fs');
      const originalRenameSync = fs.renameSync;
      let renamed = null;
      fs.renameSync = (source, target) => {
        renamed = { source, target };
        return originalRenameSync(source, target);
      };
      const { syncToolsCopilotExecutables } = require('./copilot-hc.js');
      syncToolsCopilotExecutables(process.env.TEST_SOURCE, {
        targets: [process.env.TEST_TARGET],
      });
      process.stdout.write(JSON.stringify(renamed));
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: __dirname,
      encoding: 'utf8',
      env: {
        ...process.env,
        APPDATA: appData,
        COPILOT_EXE: '',
        TEST_SOURCE: sourceExe,
        TEST_TARGET: targetExe,
      },
    });

    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    const rename = JSON.parse(result.stdout);
    assert.equal(rename.target, targetExe);
    assert.notEqual(rename.source, targetExe);
    assert.equal(path.dirname(rename.source), targetDir);
    assert.deepEqual(fs.readFileSync(targetExe), newBytes);
    assert.deepEqual(fs.readdirSync(targetDir), ['copilot.exe']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
});

async function withTemporaryHome(prefix, callback) {
  const home = fs.mkdtempSync(path.join(os.homedir(), prefix));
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
    const copilotDir = path.join(home, 'copilot-home');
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
      COPILOT_HOME: copilotDir,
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

test(
  'findCopilotExecutable rejects fixed candidates that symlink into the OS temp directory',
  { skip: process.platform === 'win32' },
  () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), '.copilot-fixed-symlink-home-'));
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-fixed-symlink-target-'));
    try {
      const target = path.join(tempRoot, 'copilot');
      const link = path.join(home, 'copilot');
      fs.writeFileSync(target, '');
      fs.chmodSync(target, 0o755);
      fs.symlinkSync(target, link);

      const result = findCopilotExecutable({
        platform: process.platform,
        env: { COPILOT_EXE: '', PATH: '' },
        homedir: home,
        fixedCandidates: [link],
      });

      assert.equal(result, '');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  'findCopilotExecutable rejects a Windows CWD result that is absent from PATH',
  { skip: process.platform !== 'win32' },
  () => {
    const originalCwd = process.cwd();
    const home = fs.mkdtempSync(path.join(os.homedir(), 'copilot-cwd-only-'));
    try {
      const executable = path.join(home, 'copilot.exe');
      const pathDir = path.join(home, 'bin');
      fs.mkdirSync(pathDir);
      fs.writeFileSync(executable, '');
      process.chdir(home);

      const result = findCopilotExecutable({
        platform: 'win32',
        env: { COPILOT_EXE: '', PATH: pathDir },
        homedir: home,
        fixedCandidates: [],
      });

      assert.equal(result, '');
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

test('findCopilotExecutable rejects POSIX PATH candidates without execute permission', () => {
  const home = fs.mkdtempSync(path.join(os.homedir(), 'copilot-posix-xok-'));
  const pathDir = path.join(home, 'bin');
  const platform = process.platform === 'win32' ? 'linux' : process.platform;
  const executable = path.join(pathDir, 'copilot');
  const originalAccessSync = fs.accessSync;
  let executePermissionChecked = false;
  try {
    fs.mkdirSync(pathDir);
    fs.writeFileSync(executable, '');
    if (process.platform === 'win32') {
      fs.accessSync = function accessSync(candidate, mode, ...args) {
        if (
          fs.realpathSync.native(candidate) === fs.realpathSync.native(executable) &&
          (mode & fs.constants.X_OK) === fs.constants.X_OK
        ) {
          executePermissionChecked = true;
          throw Object.assign(new Error('execute permission denied'), { code: 'EACCES' });
        }
        return originalAccessSync.call(this, candidate, mode, ...args);
      };
    } else {
      fs.chmodSync(executable, 0o644);
    }

    const result = findCopilotExecutable({
      platform,
      env: { COPILOT_EXE: '', PATH: pathDir },
      homedir: home,
      fixedCandidates: [],
    });

    assert.equal(result, '', 'non-executable PATH candidate must be rejected');
    if (process.platform === 'win32') {
      assert.equal(executePermissionChecked, true, 'POSIX lookup must request X_OK');
    }
  } finally {
    fs.accessSync = originalAccessSync;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test(
  'resolveCopilotEntrypoint accepts trusted npm shims and rejects temp or Downloads shims',
  { skip: process.platform !== 'win32' },
  () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), 'copilot-npm-shims-'));
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-npm-temp-'));
    const fixtures = [
      {
        name: 'quoted %~dp0 shim',
        shimDir: path.join(home, 'npm-tilde'),
        target: '"%~dp0\\node_modules\\@github\\copilot\\index.js"',
        resolves: true,
      },
      {
        name: 'doubled-quote %dp0% shim',
        shimDir: path.join(home, 'npm-variable'),
        target: '""%dp0%node_modules\\@github\\copilot\\index.js""',
        resolves: true,
      },
      {
        name: 'TEMP shim',
        shimDir: path.join(tempRoot, 'npm'),
        target: '"%~dp0\\node_modules\\@github\\copilot\\index.js"',
        resolves: false,
      },
      {
        name: 'Downloads shim',
        shimDir: path.join(home, 'Downloads', 'npm'),
        target: '"%dp0%node_modules\\@github\\copilot\\index.js"',
        resolves: false,
      },
    ];

    try {
      for (const fixture of fixtures) {
        const shimPath = path.join(fixture.shimDir, 'copilot.cmd');
        const packageRoot = path.join(
          fixture.shimDir,
          'node_modules',
          '@github',
          'copilot',
        );
        const entrypoint = path.join(
          packageRoot,
          'pkg',
          'win32-x64',
          '1.0.118',
          'cli-main.js',
        );
        fs.mkdirSync(path.dirname(entrypoint), { recursive: true });
        fs.writeFileSync(path.join(packageRoot, 'index.js'), '', 'utf8');
        fs.writeFileSync(
          path.join(packageRoot, 'package.json'),
          JSON.stringify({ name: '@github/copilot', version: '1.0.118', main: 'index.js' }),
          'utf8',
        );
        fs.writeFileSync(entrypoint, '', 'utf8');
        fs.writeFileSync(
          shimPath,
          `@ECHO off\r\nnode ${fixture.target} %*\r\n`,
          'utf8',
        );

        const env = {
          APPDATA: path.join(home, 'empty-appdata'),
          COPILOT_HOME: path.join(home, 'empty-copilot-home'),
          LOCALAPPDATA: path.join(home, 'empty-localappdata'),
          PATH: fixture.shimDir,
          TEMP: os.tmpdir(),
          TMP: os.tmpdir(),
        };
        const options = {
          platform: 'win32',
          arch: 'x64',
          env,
          homedir: home,
          execVersion: 'GitHub Copilot CLI 1.0.118',
        };

        if (fixture.resolves) {
          pathLookupSubprocesses.length = 0;
          const shim = findCopilotExecutable({
            platform: 'win32',
            env,
            homedir: home,
            fixedCandidates: [],
          });
          assert.equal(shim, (fs.realpathSync.native || fs.realpathSync)(shimPath), `${fixture.name} should be discovered`);
          assert.deepEqual(pathLookupSubprocesses, [], `${fixture.name} must not spawn where.exe`);

          shimExecutionAttempts.length = 0;
          const shimOptions = { ...options, execVersion: 'GitHub Copilot CLI 9.9.9' };
          assert.equal(
            resolveCopilotEntrypoint(shim, shimOptions),
            (fs.realpathSync.native || fs.realpathSync)(path.join(packageRoot, 'index.js')),
            `${fixture.name} should bootstrap its verified npm package`,
          );
          assert.deepEqual(shimExecutionAttempts, [], `${fixture.name} shim must not execute`);
          assert.equal(
            resolveCopilotEntrypoint(path.join(home, 'other', 'copilot.exe'), options),
            entrypoint,
            `${fixture.name} should resolve its trusted npm package`,
          );
        } else {
          assert.throws(
            () => resolveCopilotEntrypoint(path.join(home, 'other', 'copilot.exe'), options),
            /Copilot CLI entrypoint/,
            `${fixture.name} must not resolve an excluded package`,
          );
        }
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test('update dispatches a trusted npm command shim through Node on Windows', {
  skip: process.platform !== 'win32',
}, () => {
  const home = fs.mkdtempSync(path.join(os.homedir(), 'copilot-update-npm-shim-'));
  const shimDir = path.join(home, 'npm');
  const shimPath = path.join(shimDir, 'copilot.cmd');
  const packageRoot = path.join(shimDir, 'node_modules', '@github', 'copilot');
  const entrypoint = path.join(packageRoot, 'index.js');
  try {
    fs.mkdirSync(path.join(packageRoot, 'pkg', `win32-${process.arch}`), { recursive: true });
    fs.writeFileSync(
      shimPath,
      '@ECHO off\r\nnode "%~dp0\\node_modules\\@github\\copilot\\index.js" %*\r\n',
      'utf8',
    );
    const manifest = JSON.stringify({ name: '@github/copilot', version: '1.0.118', main: 'index.js' });
    fs.writeFileSync(path.join(packageRoot, 'package.json'), manifest);
    fs.writeFileSync(entrypoint, "process.stdout.write(process.argv.slice(2).join(' '));", 'utf8');

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'),
    );
    Object.assign(env, { COPILOT_EXE: '', COPILOT_HOME: home, PATH: shimDir, USERPROFILE: home });
    const result = spawnSync(process.execPath, ['copilot-hc.js', 'update'], {
      cwd: __dirname,
      encoding: 'utf8',
      env,
    });

    assert.equal(result.error, undefined, result.error?.message);
    assert.deepEqual([result.status, result.stdout], [0, 'update'], result.stderr);
    assert.doesNotMatch(result.stderr, /\bEINVAL\b/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('resolveCopilotEntrypoint rejects cli-main.js and index.js symlinks outside the package root', () => {
  const home = fs.mkdtempSync(path.join(os.homedir(), 'copilot-entrypoint-symlink-home-'));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-entrypoint-symlink-target-'));
  try {
    const externalEntrypoint = path.join(tempRoot, 'outside.js');
    fs.writeFileSync(externalEntrypoint, '', 'utf8');

    for (const filename of ['cli-main.js', 'index.js']) {
      const copilotHome = path.join(home, filename);
      const packageDirectory = path.join(copilotHome, 'pkg', 'linux-x64', '1.2.3');
      fs.mkdirSync(packageDirectory, { recursive: true });
      fs.writeFileSync(
        path.join(packageDirectory, 'package.json'),
        JSON.stringify({ name: '@github/copilot', version: '1.2.3', main: filename }),
        'utf8',
      );
      fs.symlinkSync(externalEntrypoint, path.join(packageDirectory, filename), 'file');

      assert.throws(
        () => resolveCopilotEntrypoint(path.join(home, 'launcher', 'copilot'), {
          platform: 'linux',
          arch: 'x64',
          env: { COPILOT_HOME: copilotHome, PATH: '' },
          homedir: home,
          execVersion: '1.2.3',
        }),
        /entrypoint/,
        `${filename} must not escape its canonical package root`,
      );
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('resolveCopilotEntrypoint resolves the Linux ARM64 XDG cache path', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-arm64-cache-test-'));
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
      (fs.realpathSync.native || fs.realpathSync)(expectedEntrypoint),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveCopilotEntrypoint searches beside the executable when COPILOT_HOME is separate', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-install-root-test-'));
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
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-path-root-test-'));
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
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-package-bin-test-'));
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

test('resolveCopilotEntrypoint recognizes modern JavaScript package layouts', () => {
  for (const relativeEntrypoint of ['index.js', 'dist/index.js', 'copilot.js']) {
    const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-modern-layout-test-'));
    try {
      const copilotHome = path.join(tmpDir, 'home', '.copilot');
      const packageDir = path.join(
        copilotHome,
        'pkg',
        `${process.platform}-${process.arch}`,
        '1.0.118',
      );
      const expectedEntrypoint = path.join(packageDir, relativeEntrypoint);
      fs.mkdirSync(path.dirname(expectedEntrypoint), { recursive: true });
      fs.writeFileSync(expectedEntrypoint, '', 'utf8');

      const actualEntrypoint = resolveCopilotEntrypoint(
        path.join(tmpDir, 'bin', 'copilot'),
        {
          platform: process.platform,
          arch: process.arch,
          env: {
            COPILOT_HOME: copilotHome,
            LOCALAPPDATA: path.join(tmpDir, 'local-app-data'),
          },
          homedir: tmpDir,
          execVersion: 'GitHub Copilot CLI 1.0.118',
        },
      );

      assert.equal(
        actualEntrypoint,
        expectedEntrypoint,
        `package layout ${relativeEntrypoint} should resolve to its existing file`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('resolveCopilotEntrypoint canonicalizes raw Windows 8.3 home paths', {
  skip: process.platform !== 'win32',
}, (t) => {
  const rawHomeRoot = rawMkdtempSync(path.join(os.homedir(), 'copilot-hc-83-'));
  try {
    const longHome = path.join(rawHomeRoot, 'copilot-hc-very-long-home-directory');
    fs.mkdirSync(longHome);
    const shortHome = childProcess.execFileSync(
      'cmd.exe',
      ['/d', '/c', 'for %I in ("' + longHome + '") do @echo %~sI'],
      { encoding: 'utf8', windowsVerbatimArguments: true },
    ).trim();
    const hasShortNameComponent = shortHome
      .split(/[\\/]/)
      .some(component => /~\d+(?:\.[^.]*)?$/i.test(component));
    if (!hasShortNameComponent && shortHome.toLowerCase() === longHome.toLowerCase()) {
      t.skip(`this volume returns no 8.3 short name for ${longHome}`);
      return;
    }
    assert.ok(
      hasShortNameComponent,
      `cmd.exe should return an 8.3 path component for ${longHome}, got ${shortHome}`,
    );

    const copilotHome = path.join(shortHome, '.copilot');
    const packageDir = path.join(
      copilotHome,
      'pkg',
      `win32-${process.arch}`,
      '1.0.118',
    );
    const rawEntrypoint = path.join(packageDir, 'index.js');
    fs.mkdirSync(path.dirname(rawEntrypoint), { recursive: true });
    fs.writeFileSync(rawEntrypoint, '', 'utf8');

    const canonicalEntrypoint = fs.realpathSync.native(rawEntrypoint);
    const actualEntrypoint = resolveCopilotEntrypoint(
      path.join(shortHome, 'bin', 'copilot.exe'),
      {
        platform: 'win32',
        arch: process.arch,
        env: {
          HOME: shortHome,
          COPILOT_HOME: copilotHome,
          LOCALAPPDATA: path.join(shortHome, 'local-app-data'),
          PATH: '',
        },
        homedir: shortHome,
        execVersion: 'GitHub Copilot CLI 1.0.118',
      },
    );

    assert.equal(
      actualEntrypoint,
      canonicalEntrypoint,
      `raw home paths should resolve canonically to ${canonicalEntrypoint}`,
    );
  } finally {
    fs.rmSync(rawHomeRoot, { recursive: true, force: true });
  }
});

test('resolveCopilotEntrypoint recognizes platform-native package binaries', () => {
  for (const { platform, filename } of [
    { platform: 'win32', filename: 'copilot.exe' },
    { platform: 'linux', filename: 'copilot' },
  ]) {
    const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-native-layout-test-'));
    try {
      const copilotHome = path.join(tmpDir, 'home', '.copilot');
      const packageDir = path.join(
        copilotHome,
        'pkg',
        `${platform}-${process.arch}`,
        '1.0.118',
      );
      const expectedEntrypoint = path.join(packageDir, filename);
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(expectedEntrypoint, 'native fixture', 'utf8');

      assert.equal(
        resolveCopilotEntrypoint(path.join(tmpDir, 'bin', 'copilot'), {
          platform,
          arch: process.arch,
          env: {
            COPILOT_HOME: copilotHome,
            LOCALAPPDATA: path.join(tmpDir, 'local-app-data'),
          },
          homedir: tmpDir,
          execVersion: 'GitHub Copilot CLI 1.0.118',
        }),
        expectedEntrypoint,
        `${platform} should resolve ${filename} when JavaScript entrypoints are absent`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('resolveCopilotEntrypoint searches COPILOT_HOME before LOCALAPPDATA and explains missing roots', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-fallback-roots-test-'));
  try {
    const copilotHome = path.join(tmpDir, 'copilot-home');
    const localAppData = path.join(tmpDir, 'local-app-data');
    const packageSuffix = path.join('pkg', `win32-${process.arch}`, '1.0.118');
    const homePackageDir = path.join(copilotHome, packageSuffix);
    const localPackageDir = path.join(localAppData, 'copilot', packageSuffix);
    const homeEntrypoint = path.join(homePackageDir, 'index.js');
    const localEntrypoint = path.join(localPackageDir, 'index.js');
    const executable = path.join(tmpDir, 'bin', 'copilot.exe');
    const options = {
      platform: 'win32',
      arch: process.arch,
      env: {
        COPILOT_HOME: copilotHome,
        LOCALAPPDATA: localAppData,
        PATH: '',
      },
      homedir: tmpDir,
      execVersion: 'GitHub Copilot CLI 1.0.118',
    };

    fs.mkdirSync(homePackageDir, { recursive: true });
    fs.mkdirSync(localPackageDir, { recursive: true });
    fs.writeFileSync(homeEntrypoint, '', 'utf8');
    fs.writeFileSync(localEntrypoint, '', 'utf8');

    assert.equal(
      resolveCopilotEntrypoint(executable, options),
      homeEntrypoint,
      'COPILOT_HOME should win when both roots contain the requested version',
    );

    fs.rmSync(homePackageDir, { recursive: true });
    assert.equal(
      resolveCopilotEntrypoint(executable, options),
      localEntrypoint,
      'LOCALAPPDATA should be used when COPILOT_HOME lacks the requested version',
    );

    fs.rmSync(localPackageDir, { recursive: true });
    let missingEntrypointError;
    assert.throws(
      () => resolveCopilotEntrypoint(executable, options),
      error => {
        missingEntrypointError = error;
        return /Copilot CLI entrypoint/.test(error.message);
      },
    );
    const error = missingEntrypointError;
    assert.ok(error.message.includes('Searched roots'), error.message);
    assert.ok(error.message.includes(copilotHome), error.message);
    assert.ok(error.message.includes(path.join(localAppData, 'copilot')), error.message);
    assert.match(error.message, /COPILOT_HOME/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('copilot-hc is import-safe and launches JavaScript and native entrypoints correctly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-main-entrypoint-test-'));
  try {
    const sourcePath = path.join(__dirname, 'copilot-hc.js');
    const spyPath = path.join(tmpDir, 'spawn-spy.cjs');
    fs.writeFileSync(spyPath, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
if (process.env.COPILOT_HC_TEST_NODE_OPTIONS) {
  const nodeOptionsKey = process.env.COPILOT_HC_TEST_NODE_OPTIONS_KEY || 'NODE_OPTIONS';
  if (process.platform === 'win32') {
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase() === 'NODE_OPTIONS') delete process.env[key];
    }
  }
  process.env[nodeOptionsKey] = process.env.COPILOT_HC_TEST_NODE_OPTIONS;
}
const testRoot = path.resolve(process.env.COPILOT_HC_TEST_ROOT);
const isInsideTestRoot = candidate => {
  const relative = path.relative(testRoot, path.resolve(String(candidate)));
  return relative === '' ||
    (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};
const originalMkdirSync = fs.mkdirSync;
const originalCopyFileSync = fs.copyFileSync;
fs.mkdirSync = function (candidate, ...args) {
  if (!isInsideTestRoot(candidate)) return;
  return originalMkdirSync.call(this, candidate, ...args);
};
fs.copyFileSync = function (source, destination, ...args) {
  if (!isInsideTestRoot(destination)) return;
  return originalCopyFileSync.call(this, source, destination, ...args);
};
globalThis.__copilotExecCalls = [];
globalThis.__copilotVersionEnvs = [];
globalThis.__copilotSpawnSyncCalls = [];
globalThis.__copilotSpawnCalls = [];
childProcess.execFileSync = (...args) => {
  globalThis.__copilotExecCalls.push(args[0]);
  if (args[1]?.[0] === '--version') {
    globalThis.__copilotVersionEnvs.push(args[2]?.env);
  }
  return 'GitHub Copilot CLI ' + process.versions.node;
};
childProcess.spawnSync = (...args) => {
  globalThis.__copilotSpawnSyncCalls.push(args[0]);
  return { status: 0, stdout: '', stderr: '' };
};
childProcess.spawn = (command, args, options) => {
  const versionEnv = globalThis.__copilotVersionEnvs[
    globalThis.__copilotVersionEnvs.length - 1
  ];
  const invocation = {
    command,
    args,
    cwd: options.cwd,
    stdio: options.stdio,
    supervised: options.env.COPILOT_SUPERVISED,
    hcPreload: options.env.COPILOT_HC_PRELOAD,
    historyPreload: options.env.COPILOT_HISTORY_PRELOAD,
    nodeOptions: options.env.NODE_OPTIONS,
    nodeOptionsKeys: Object.keys(options.env).filter(key => key.toLowerCase() === 'node_options'),
    nodeOptionsEntries: Object.fromEntries(
      Object.entries(options.env).filter(([key]) => key.toLowerCase() === 'node_options'),
    ),
    versionNodeOptions: versionEnv?.NODE_OPTIONS ?? null,
    versionNodeOptionsKeys: versionEnv
      ? Object.keys(versionEnv).filter(key => key.toLowerCase() === 'node_options')
      : null,
  };
  globalThis.__copilotSpawnCalls.push(invocation);
  fs.writeFileSync(process.env.COPILOT_SPAWN_LOG, JSON.stringify(invocation), 'utf8');
  const child = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  if (process.env.COPILOT_HC_TEST_MAIN === '1') {
    process.nextTick(() => child.emit('exit', 0, null));
  }
  return child;
};
`, 'utf8');

    const createFixture = (name, relativeEntrypoint, contents) => {
      const copilotHome = path.join(tmpDir, name, 'home', '.copilot');
      const packageDir = path.join(
        copilotHome,
        'pkg',
        `${process.platform}-${process.arch}`,
        process.versions.node,
      );
      const entrypoint = path.join(packageDir, relativeEntrypoint);
      fs.mkdirSync(path.dirname(entrypoint), { recursive: true });
      fs.writeFileSync(entrypoint, contents);
      return { copilotHome, entrypoint };
    };
    const environmentFor = (
      fixture,
      logPath,
      isMain,
      nodeOptions = '',
      nodeOptionsKey = 'NODE_OPTIONS',
    ) => {
      const env = {
        ...process.env,
        APPDATA: path.join(tmpDir, 'appdata'),
        LOCALAPPDATA: path.join(tmpDir, 'local-app-data'),
        COPILOT_EXE: process.execPath,
        COPILOT_HOME: fixture.copilotHome,
        COPILOT_HC_TEST_ROOT: tmpDir,
        COPILOT_SPAWN_LOG: logPath,
        COPILOT_HC_TEST_MAIN: isMain ? '1' : '0',
        COPILOT_HC_TEST_NODE_OPTIONS: nodeOptions,
        COPILOT_HC_TEST_NODE_OPTIONS_KEY: nodeOptionsKey,
        COPILOT_ALLOW_ALL: 'false',
        COPILOT_HC_PRELOAD: '',
        COPILOT_HISTORY_INSTANCE_ID: '',
        COPILOT_HISTORY_PRELOAD: '',
      };
      for (const key of Object.keys(env)) {
        if (key.toLowerCase() === 'node_options') delete env[key];
      }
      env[nodeOptionsKey] = '';
      return env;
    };

    const importFixture = createFixture('import', 'cli-main.js', '');
    const importLogPath = path.join(tmpDir, 'import-spawn.json');
    const importResult = spawnSync(
      process.execPath,
      [
        '--require',
        spyPath,
        '-e',
        `require(${JSON.stringify(sourcePath)});` +
          `const calls = { exec: __copilotExecCalls.length, sync: __copilotSpawnSyncCalls.length, spawn: __copilotSpawnCalls.length };` +
          `process.stdout.write(JSON.stringify(calls));` +
          'if (calls.exec || calls.sync || calls.spawn) process.exitCode = 1;',
      ],
      {
        cwd: tmpDir,
        env: environmentFor(importFixture, importLogPath, false),
        encoding: 'utf8',
      },
    );
    assert.equal(importResult.status, 0, importResult.stderr);
    assert.equal(
      importResult.stdout,
      '{"exec":0,"sync":0,"spawn":0}',
      'requiring copilot-hc.js should not launch or inspect a child process',
    );

    const cliArgs = ['--help', '--fixture-flag'];
    const runAsMain = (
      name,
      relativeEntrypoint,
      contents,
      nodeOptions = '',
      nodeOptionsKey = 'NODE_OPTIONS',
    ) => {
      const fixture = createFixture(name, relativeEntrypoint, contents);
      const logPath = path.join(tmpDir, `${name}-spawn.json`);
      const result = spawnSync(
        process.execPath,
        ['--require', spyPath, sourcePath, ...cliArgs],
        {
          cwd: tmpDir,
          env: environmentFor(fixture, logPath, true, nodeOptions, nodeOptionsKey),
          encoding: 'utf8',
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.ok(fs.existsSync(logPath), `${name} main invocation should record its child launch`);
      return JSON.parse(fs.readFileSync(logPath, 'utf8'));
    };

    const jsLaunch = runAsMain('javascript', 'dist/index.js', '');
    assert.equal(jsLaunch.command, process.execPath);
    assert.deepEqual(jsLaunch.args, [
      '--require',
      path.join(__dirname, 'copilot-history-isolation.cjs'),
      '--require',
      path.join(__dirname, 'copilot-hc-preload.cjs'),
      path.join(
        tmpDir,
        'javascript',
        'home',
        '.copilot',
        'pkg',
        `${process.platform}-${process.arch}`,
        process.versions.node,
        'dist',
        'index.js',
      ),
      ...cliArgs,
    ]);
    assert.equal(jsLaunch.cwd, tmpDir);
    assert.equal(jsLaunch.stdio, 'inherit');
    assert.equal(jsLaunch.supervised, '1');
    assert.equal(jsLaunch.hcPreload, '1');
    assert.equal(jsLaunch.historyPreload, '1');

    const nativePath = process.platform === 'win32' ? 'copilot.exe' : 'copilot';
    const nativeHeader = process.platform === 'win32'
      ? Buffer.from('MZ')
      : Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
    const nodeOptionPath = value => value.replace(/\\/g, '/');
    const unrelatedPreloadPath = path.join(tmpDir, 'unrelated preload.cjs');
    const apostrophePreloadPath = "O'Connor-hook.cjs";
    fs.writeFileSync(
      unrelatedPreloadPath,
      "process.env.COPILOT_UNRELATED_PRELOAD = 'loaded';",
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpDir, apostrophePreloadPath),
      "process.env.COPILOT_APOSTROPHE_PRELOAD = 'loaded';",
      'utf8',
    );
    const jsInheritedNodeOptions = [
      '--require',
      `"${nodeOptionPath(path.join(__dirname, 'copilot-hc-preload.cjs'))}"`,
      '--require',
      `"${nodeOptionPath(path.join(__dirname, 'copilot-history-isolation.cjs'))}"`,
      '--trace-warnings',
    ].join(' ');
    const jsPreloadLaunch = runAsMain(
      'javascript-with-inherited-preloads',
      'dist/index.js',
      '',
      jsInheritedNodeOptions,
    );
    assert.equal(
      jsPreloadLaunch.nodeOptions,
      '--trace-warnings',
      'JavaScript children must not inherit duplicate wrapper preloads via NODE_OPTIONS',
    );
    assert.deepEqual(
      jsPreloadLaunch.nodeOptionsKeys,
      ['NODE_OPTIONS'],
      'JavaScript children should receive one canonical sanitized NODE_OPTIONS key',
    );

    const inheritedNodeOptions = [
      '--require',
      `"${nodeOptionPath(path.join(__dirname, 'copilot-hc-preload.cjs'))}"`,
      '--require',
      `"${nodeOptionPath(path.join(__dirname, 'copilot-history-isolation.cjs'))}"`,
      '--require',
      `"${nodeOptionPath(unrelatedPreloadPath)}"`,
      '--require',
      apostrophePreloadPath,
      '--max-old-space-size=4096',
      '--heapsnapshot-signal=SIGUSR2',
      '--trace-warnings',
    ].join(' ');
    const nativeLaunch = runAsMain('native', nativePath, nativeHeader, inheritedNodeOptions);
    assert.equal(
      nativeLaunch.command,
      path.join(
        tmpDir,
        'native',
        'home',
        '.copilot',
        'pkg',
        `${process.platform}-${process.arch}`,
        process.versions.node,
        nativePath,
      ),
    );
    assert.notEqual(nativeLaunch.command, process.execPath);
    assert.deepEqual(nativeLaunch.args, cliArgs);
    assert.equal(nativeLaunch.cwd, tmpDir);
    assert.equal(nativeLaunch.stdio, 'inherit');
    assert.equal(nativeLaunch.supervised, '1');
    assert.equal(nativeLaunch.hcPreload, undefined);
    assert.equal(nativeLaunch.historyPreload, undefined);
    const expectedNativeNodeOptions = [
      '--require',
      `"${nodeOptionPath(unrelatedPreloadPath)}"`,
      '--require',
      apostrophePreloadPath,
      '--max-old-space-size=4096',
      '--heapsnapshot-signal=SIGUSR2',
      '--trace-warnings',
    ].join(' ');
    assert.equal(
      nativeLaunch.nodeOptions,
      expectedNativeNodeOptions,
      'native launch should remove only wrapper preloads from inherited NODE_OPTIONS',
    );
    assert.equal(
      nativeLaunch.versionNodeOptions,
      expectedNativeNodeOptions,
      'the --version probe should receive sanitized NODE_OPTIONS',
    );

    const escapedWindowsPreloadPath = path
      .join(__dirname, 'copilot-hc-preload.js')
      .replace(/\\/g, '\\\\');
    const quotedWindowsNodeOptions =
      `--require="${escapedWindowsPreloadPath}" --diagnostic-dir="C:\\\\Logs\\\\App" --trace-warnings`;
    const quotedWindowsLaunch = runAsMain(
      'native-quoted-windows-options',
      nativePath,
      nativeHeader,
      quotedWindowsNodeOptions,
    );
    const expectedQuotedWindowsNodeOptions =
      '--diagnostic-dir="C:\\\\Logs\\\\App" --trace-warnings';
    assert.equal(
      quotedWindowsLaunch.nodeOptions,
      expectedQuotedWindowsNodeOptions,
      'quoted Windows preload removal must preserve the raw diagnostic-dir argument',
    );
    assert.equal(
      quotedWindowsLaunch.versionNodeOptions,
      expectedQuotedWindowsNodeOptions,
      'the --version probe must preserve raw quoted arguments after preload removal',
    );

    const escapedQuoteNodeOptions =
      '--diagnostic-dir="C:\\\\Logs\\\\quoted\\\"App" --trace-warnings';
    const escapedQuoteLaunch = runAsMain(
      'native-escaped-quote-options',
      nativePath,
      nativeHeader,
      escapedQuoteNodeOptions,
    );
    assert.equal(
      escapedQuoteLaunch.nodeOptions,
      escapedQuoteNodeOptions,
      'an escaped quote inside NODE_OPTIONS must remain part of its raw argument',
    );

    const tabSeparatedNodeOptions = `--trace-warnings\t--require="${escapedWindowsPreloadPath}"`;
    const tabSeparatedLaunch = runAsMain(
      'native-tab-separated-options',
      nativePath,
      nativeHeader,
      tabSeparatedNodeOptions,
    );
    assert.equal(
      tabSeparatedLaunch.nodeOptions,
      tabSeparatedNodeOptions,
      'only ASCII spaces separate NODE_OPTIONS tokens; tabs remain inside the raw token',
    );

    const lowercaseNodeOptions = `--require="${escapedWindowsPreloadPath}"`;
    const lowercaseLaunch = runAsMain(
      'native-lowercase-node-options',
      nativePath,
      nativeHeader,
      lowercaseNodeOptions,
      'node_options',
    );
    if (process.platform === 'win32') {
      assert.deepEqual(
        lowercaseLaunch.nodeOptionsKeys,
        [],
        'Windows child environments must remove case-variant NODE_OPTIONS keys',
      );
      assert.deepEqual(
        lowercaseLaunch.versionNodeOptionsKeys,
        [],
        'Windows --version probes must remove case-variant NODE_OPTIONS keys',
      );
    } else {
      assert.deepEqual(
        lowercaseLaunch.nodeOptionsKeys,
        ['node_options'],
        'POSIX must preserve the case-distinct node_options environment variable',
      );
      assert.equal(
        lowercaseLaunch.nodeOptionsEntries.node_options,
        lowercaseNodeOptions,
        'POSIX node_options must not be interpreted as NODE_OPTIONS',
      );
      assert.deepEqual(
        lowercaseLaunch.versionNodeOptionsKeys,
        ['node_options'],
        'POSIX --version probes must preserve case-distinct node_options',
      );
    }

    if (process.platform === 'win32') {
      const singleBackslashNodeOptions =
        `--require="${path.join(__dirname, 'copilot-hc-preload.js')}"`;
      const singleBackslashLaunch = runAsMain(
        'native-single-backslash-options',
        nativePath,
        nativeHeader,
        singleBackslashNodeOptions,
      );
      assert.equal(
        singleBackslashLaunch.nodeOptions,
        singleBackslashNodeOptions,
        'inside quotes, each backslash escapes the next character as Node parses it',
      );
    }

    const malformedLaunch = runAsMain(
      'native-malformed-node-options',
      nativePath,
      nativeHeader,
      `--require "${nodeOptionPath(path.join(__dirname, 'copilot-hc-preload.cjs'))}`,
    );
    assert.equal(
      malformedLaunch.nodeOptions,
      undefined,
      'malformed NODE_OPTIONS must not forward a Copilot preload to a native binary',
    );
    assert.deepEqual(
      malformedLaunch.versionNodeOptionsKeys,
      [],
      'malformed NODE_OPTIONS must be cleared from the --version probe environment',
    );

    const trailingEscapeNodeOptions =
      `--require "${nodeOptionPath(path.join(__dirname, 'copilot-hc-preload.cjs'))}\\`;
    const trailingEscapeLaunch = runAsMain(
      'native-trailing-escape-node-options',
      nativePath,
      nativeHeader,
      trailingEscapeNodeOptions,
    );
    assert.equal(
      trailingEscapeLaunch.nodeOptions,
      undefined,
      'a trailing escape inside quoted NODE_OPTIONS must clear the child environment value',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('update syncs only verified Copilot executables after a successful update', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-update-sync-test-'));
  let trustedRoot;
  try {
    trustedRoot = fs.mkdtempSync(path.join(os.homedir(), 'copilot-update-trusted-home-'));
    const sourcePath = path.join(__dirname, 'copilot-hc.js');
    const spyPath = path.join(tmpDir, 'update-spy.cjs');
    const updateNodeOptions =
      `--require="${path.join(__dirname, 'copilot-hc-preload.js').replace(/\\/g, '\\\\')}" --trace-warnings`;
    fs.writeFileSync(spyPath, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
if (process.env.COPILOT_UPDATE_TEST_NODE_OPTIONS) {
  process.env.NODE_OPTIONS = process.env.COPILOT_UPDATE_TEST_NODE_OPTIONS;
}
const toolsRoot = path.win32.resolve(
  String.fromCharCode(67, 58, 92),
  'Tools',
  'CopilotCLI',
).toLowerCase();
const writes = [];
const isToolsPath = candidate => {
  const resolved = path.win32.resolve(String(candidate)).toLowerCase();
  return resolved === toolsRoot || resolved.startsWith(toolsRoot + path.win32.sep);
};
const saveWrites = () => {
  fs.writeFileSync(process.env.COPILOT_UPDATE_WRITES, JSON.stringify(writes), 'utf8');
};
const originalExistsSync = fs.existsSync;
fs.existsSync = function existsSync(candidate, ...args) {
  if (isToolsPath(candidate)) return false;
  return originalExistsSync.call(this, candidate, ...args);
};
const originalMkdirSync = fs.mkdirSync;
fs.mkdirSync = function mkdirSync(candidate, ...args) {
  if (isToolsPath(candidate)) {
    writes.push({ operation: 'mkdir', destination: String(candidate) });
    saveWrites();
    return undefined;
  }
  return originalMkdirSync.call(this, candidate, ...args);
};
const virtualFiles = new Map();
const fileKey = candidate => path.win32.resolve(String(candidate)).toLowerCase();
const originalReadFileSync = fs.readFileSync;
fs.readFileSync = function readFileSync(candidate, ...args) {
  const contents = virtualFiles.get(fileKey(candidate));
  if (contents) return contents;
  return originalReadFileSync.call(this, candidate, ...args);
};
const originalCopyFileSync = fs.copyFileSync;
fs.copyFileSync = function copyFileSync(source, destination, ...args) {
  if (isToolsPath(destination)) {
    virtualFiles.set(fileKey(destination), originalReadFileSync.call(this, source));
    writes.push({
      operation: 'copy',
      source: String(source),
      destination: String(destination),
    });
    saveWrites();
    return undefined;
  }
  return originalCopyFileSync.call(this, source, destination, ...args);
};
const originalRenameSync = fs.renameSync;
fs.renameSync = function renameSync(source, destination, ...args) {
  if (isToolsPath(source) || isToolsPath(destination)) {
    const contents = virtualFiles.get(fileKey(source));
    if (!contents) {
      throw Object.assign(new Error('Missing virtual file ' + source), { code: 'ENOENT' });
    }
    virtualFiles.delete(fileKey(source));
    virtualFiles.set(fileKey(destination), contents);
    writes.push({
      operation: 'rename',
      source: String(source),
      destination: String(destination),
    });
    saveWrites();
    return undefined;
  }
  return originalRenameSync.call(this, source, destination, ...args);
};
childProcess.spawnSync = (...args) => {
  const updateArgs = args[1];
  const options = args[2];
  if (updateArgs?.[0] === 'update') {
    const childEnv = options?.env || {};
    fs.writeFileSync(
      process.env.COPILOT_UPDATE_ENV,
      JSON.stringify({
        nodeOptions: childEnv.NODE_OPTIONS,
        nodeOptionsKeys: Object.keys(childEnv).filter(key => key.toLowerCase() === 'node_options'),
      }),
      'utf8',
    );
  }
  if (process.env.COPILOT_UPDATE_RESULT === 'error') {
    return {
      status: null,
      signal: null,
      error: Object.assign(new Error('simulated update spawn error'), { code: 'EACCES' }),
    };
  }
  if (process.env.COPILOT_UPDATE_RESULT === 'signal') {
    return { status: null, signal: 'SIGTERM' };
  }
  if (process.env.COPILOT_UPDATE_RESULT === 'failure') {
    return { status: 9, signal: null };
  }
  return { status: 0, signal: null };
};
`, 'utf8');

    const runUpdate = (name, outcome, useOverride = false) => {
      const scenarioDir = path.join(tmpDir, name);
      const localAppData = path.join(trustedRoot, name, 'local-app-data');
      const installDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Links');
      const trustedExe = path.join(installDir, 'copilot.exe');
      const overrideExe = path.join(scenarioDir, 'untrusted', 'copilot.exe');
      const writesPath = path.join(scenarioDir, 'launcher-writes.json');
      const childEnvPath = path.join(scenarioDir, 'launcher-env.json');
      fs.mkdirSync(installDir, { recursive: true });
      fs.writeFileSync(trustedExe, 'trusted');
      fs.writeFileSync(path.join(installDir, 'app.js'), '');
      fs.mkdirSync(path.dirname(overrideExe), { recursive: true });
      fs.writeFileSync(overrideExe, 'override');

      const env = {
        ...process.env,
        APPDATA: path.join(scenarioDir, 'app-data'),
        LOCALAPPDATA: localAppData,
        PATH: '',
        COPILOT_UPDATE_RESULT: outcome,
        COPILOT_UPDATE_WRITES: writesPath,
        COPILOT_UPDATE_ENV: childEnvPath,
        COPILOT_UPDATE_TEST_NODE_OPTIONS: updateNodeOptions,
        NODE_OPTIONS: '',
      };
      if (useOverride) env.COPILOT_EXE = overrideExe;
      else delete env.COPILOT_EXE;

      const result = spawnSync(
        process.execPath,
        ['--require', spyPath, sourcePath, 'update'],
        { cwd: scenarioDir, encoding: 'utf8', env, timeout: 10000 },
      );
      assert.equal(result.error, undefined, result.error?.message);
      const writes = fs.existsSync(writesPath)
        ? JSON.parse(fs.readFileSync(writesPath, 'utf8'))
        : [];
      const childEnvironment = fs.existsSync(childEnvPath)
        ? JSON.parse(fs.readFileSync(childEnvPath, 'utf8'))
        : null;
      return { result, writes, childEnvironment };
    };

    const erroredUpdate = runUpdate('spawn-error', 'error');
    assert.equal(erroredUpdate.result.status, 1, erroredUpdate.result.stderr);
    assert.match(erroredUpdate.result.stderr, /simulated update spawn error/);
    assert.deepEqual(erroredUpdate.writes, []);
    assert.equal(
      erroredUpdate.childEnvironment.nodeOptions,
      '--trace-warnings',
      'the update child must not inherit the wrapper preload from NODE_OPTIONS',
    );
    assert.deepEqual(
      erroredUpdate.childEnvironment.nodeOptionsKeys,
      ['NODE_OPTIONS'],
      'the update child should receive one canonical sanitized NODE_OPTIONS key',
    );

    const signalledUpdate = runUpdate('spawn-signal', 'signal');
    assert.equal(signalledUpdate.result.status, 1, signalledUpdate.result.stderr);
    assert.deepEqual(signalledUpdate.writes, []);

    const failedUpdate = runUpdate('nonzero-update', 'failure');
    assert.equal(failedUpdate.result.status, 9, failedUpdate.result.stderr);
    assert.deepEqual(failedUpdate.writes, []);

    const overriddenUpdate = runUpdate('override-success', 'success', true);
    assert.equal(overriddenUpdate.result.status, 0, overriddenUpdate.result.stderr);
    assert.deepEqual(overriddenUpdate.writes, []);

    const verifiedUpdate = runUpdate('verified-success', 'success');
    assert.equal(verifiedUpdate.result.status, 0, verifiedUpdate.result.stderr);
    const copyDestinations = verifiedUpdate.writes
      .filter(write => write.operation === 'copy')
      .map(write => path.win32.resolve(write.destination).toLowerCase());
    const renameDestinations = verifiedUpdate.writes
      .filter(write => write.operation === 'rename')
      .map(write => path.win32.resolve(write.destination).toLowerCase());
    if (process.platform === 'win32') {
      const expectedTargets = [
        path.win32.resolve('C:\\', 'Tools', 'CopilotCLI', 'bin', 'copilot.exe').toLowerCase(),
        path.win32.resolve('C:\\', 'Tools', 'CopilotCLI', 'copilot.exe').toLowerCase(),
      ];
      assert.deepEqual(renameDestinations, expectedTargets);
      assert.deepEqual(
        copyDestinations.map(destination => path.win32.dirname(destination)),
        expectedTargets.map(destination => path.win32.dirname(destination)),
      );
      assert.ok(
        copyDestinations.every(destination =>
          path.win32.basename(destination).startsWith('.copilot.exe.') &&
          path.win32.basename(destination).endsWith('.tmp'),
        ),
        'verified executable bytes must be copied to adjacent temporary files before rename',
      );
    } else {
      assert.deepEqual(copyDestinations, []);
      assert.deepEqual(renameDestinations, []);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (trustedRoot) fs.rmSync(trustedRoot, { recursive: true, force: true });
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
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-explicit-home-test-'));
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
      [
        copilotHome,
        sharedCache,
        path.join(userHome, '.copilot'),
        path.join(userHome, '.local', 'share', 'gh', 'copilot'),
      ],
    );

    const packageEntrypoint = path.join(
      userHome,
      '.copilot',
      'pkg',
      'linux-x64',
      '1.2.3',
      'cli-main.js',
    );
    fs.mkdirSync(path.dirname(packageEntrypoint), { recursive: true });
    fs.writeFileSync(packageEntrypoint, '', 'utf8');
    assert.equal(
      resolveCopilotEntrypoint(path.join(tmpDir, 'launcher', 'copilot'), {
        platform: 'linux',
        arch: 'x64',
        env: { COPILOT_HOME: copilotHome, PATH: '' },
        homedir: userHome,
        execVersion: '1.2.3',
      }),
      packageEntrypoint,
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

test('findCopilotPathExecutables rejects relative PATH segments', () => {
  const originalCwd = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(originalCwd, '.copilot-path-relative-test-'));
  try {
    const binDir = path.join(tmpDir, 'bin');
    const driveRelativeDir = path.join(tmpDir, 'drive-relative-bin');
    fs.mkdirSync(binDir);
    fs.mkdirSync(driveRelativeDir);
    const filenames = process.platform === 'win32' ? ['copilot.exe', 'copilot'] : ['copilot'];
    for (const directory of [tmpDir, binDir, driveRelativeDir]) {
      for (const filename of filenames) {
        fs.writeFileSync(path.join(directory, filename), '', 'utf8');
      }
    }

    process.chdir(tmpDir);
    const relativeSegments = ['.', './bin', 'bin'];
    if (process.platform === 'win32') {
      relativeSegments.push(`${path.parse(tmpDir).root[0]}:drive-relative-bin`);
    }
    assert.deepEqual(
      findCopilotPathExecutables({
        env: {
          COPILOT_HOME: tmpDir,
          PATH: relativeSegments.join(path.delimiter),
        },
        homedir: tmpDir,
      }),
      [],
    );
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('findCopilotPathExecutables trusts home installs, not arbitrary PATH directories', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.homedir(), 'copilot-path-trust-test-'));
  try {
    const homeDir = path.join(tmpDir, 'home');
    const homeBin = path.join(homeDir, 'bin');
    const untrustedBin = path.join(tmpDir, 'untrusted', 'bin');
    const linkedBin = path.join(homeDir, 'linked-bin');
    const redirectedHome = process.platform === 'win32'
      ? 'C:\\Tools\\CopilotCLI\\home\\.copilot'
      : path.join(tmpDir, 'redirected-home', '.copilot');
    const filenames = process.platform === 'win32' ? ['copilot.exe', 'copilot'] : ['copilot'];
    fs.mkdirSync(homeBin, { recursive: true });
    fs.mkdirSync(untrustedBin, { recursive: true });
    const executablePaths = [];
    for (const filename of filenames) {
      const untrustedExecutable = path.join(untrustedBin, filename);
      const homeExecutable = path.join(homeBin, filename);
      fs.writeFileSync(untrustedExecutable, '', 'utf8');
      fs.writeFileSync(homeExecutable, '', 'utf8');
      executablePaths.push(homeExecutable);
    }
    fs.symlinkSync(untrustedBin, linkedBin, process.platform === 'win32' ? 'junction' : 'dir');

    const env = {
      COPILOT_HOME: redirectedHome,
      PATH: untrustedBin,
    };
    assert.deepEqual(findCopilotPathExecutables({ env, homedir: homeDir }), []);

    env.PATH = linkedBin;
    assert.deepEqual(findCopilotPathExecutables({ env, homedir: homeDir }), []);

    env.PATH = homeBin;
    assert.deepEqual(
      findCopilotPathExecutables({ env, homedir: homeDir }),
      executablePaths.map(candidate => (fs.realpathSync.native || fs.realpathSync)(candidate)),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveCopilotCacheRoots includes redirected-home install roots', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-cache-roots-test-'));
  try {
    const homeDir = path.join(tmpDir, 'home');
    const copilotHome = path.join(tmpDir, 'redirected', '.copilot');
    const localAppData = path.join(homeDir, 'local');
    const roamingAppData = path.join(homeDir, 'roaming');
    const roots = resolveCopilotCacheRoots({
      platform: 'win32',
      env: {
        COPILOT_HOME: copilotHome,
        COPILOT_CACHE_HOME: path.join(tmpDir, 'explicit-cache'),
        LOCALAPPDATA: localAppData,
        APPDATA: roamingAppData,
      },
      homedir: homeDir,
    });

    assert.equal(roots[0], copilotHome);
    const explicitRootBoundary = roots.indexOf(path.join(localAppData, 'copilot'));
    assert.ok(roots.includes(path.join(localAppData, 'GitHubCopilotCLI')));
    assert.ok(roots.includes(path.join(roamingAppData, 'npm', 'node_modules', '@github', 'copilot')));
    assert.ok(roots.indexOf(path.join(localAppData, 'GitHubCopilotCLI')) > explicitRootBoundary);
    assert.ok(
      roots.indexOf(path.join(roamingAppData, 'npm', 'node_modules', '@github', 'copilot')) >
        explicitRootBoundary,
    );
  } finally {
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

function oldSessionSurvivesMaintenance(cleanupValue) {
  const { runPeriodicCopilotMaintenance } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-hc-cleanup-gate-'));
  const originalCopilotHome = process.env.COPILOT_HOME;
  const originalCleanup = process.env.COPILOT_HC_SESSION_CLEANUP;
  try {
    process.env.COPILOT_HOME = tmpDir;
    if (cleanupValue === undefined) delete process.env.COPILOT_HC_SESSION_CLEANUP;
    else process.env.COPILOT_HC_SESSION_CLEANUP = cleanupValue;
    const sessionDir = path.join(tmpDir, 'session-state', 'old-session');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), '{}', 'utf8');
    const oldTime = new Date(Date.now() - 61 * 24 * 60 * 60 * 1000);
    fs.utimesSync(sessionDir, oldTime, oldTime);
    runPeriodicCopilotMaintenance(null);
    return fs.existsSync(sessionDir);
  } finally {
    if (originalCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = originalCopilotHome;
    if (originalCleanup === undefined) delete process.env.COPILOT_HC_SESSION_CLEANUP;
    else process.env.COPILOT_HC_SESSION_CLEANUP = originalCleanup;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('session-state cleanup deletes nothing when unset, empty or unrecognized', () => {
  assert.equal(oldSessionSurvivesMaintenance(undefined), true, 'unset must keep old sessions');
  assert.equal(oldSessionSurvivesMaintenance(''), true, 'empty must keep old sessions');
  assert.equal(oldSessionSurvivesMaintenance('maybe'), true, 'unrecognized must keep old sessions');
});

test('session-state cleanup still prunes sessions older than 60 days when opted in', () => {
  assert.equal(oldSessionSurvivesMaintenance('1'), false, 'opt-in must prune old sessions');
});

test('maintenance under test spawns no process killer, even when platform is win32', () => {
  const childProcess = require('node:child_process');
  const { runPeriodicCopilotMaintenance } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-hc-no-killer-'));
  const originalCopilotHome = process.env.COPILOT_HOME;
  const originalExec = childProcess.exec;
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const launched = [];
  try {
    process.env.COPILOT_HOME = tmpDir;
    childProcess.exec = (command, ...rest) => {
      launched.push(String(command));
      const callback = rest.find(arg => typeof arg === 'function');
      if (callback) callback(null, '', '');
      return {};
    };
    Object.defineProperty(process, 'platform', { value: 'win32' });
    runPeriodicCopilotMaintenance(null);
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
    childProcess.exec = originalExec;
    if (originalCopilotHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = originalCopilotHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  const killers = launched.filter(command => /powershell|Stop-Process|taskkill|conhost/i.test(command));
  assert.deepEqual(killers, [], 'maintenance must never launch a process killer');
});

test('exported history prune deletes nothing unless session cleanup is opted in', () => {
  const { pruneOldInstanceHistoryFiles, touchInstanceHistoryFile } = require('./copilot-history-isolation.cjs');
  const { instanceHistoryPath, wrapperHistoryHome } = require('./copilot-history-storage.cjs');
  const { randomUUID } = require('node:crypto');
  const { spawnSync } = require('node:child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-hc-prune-gate-'));
  const originalCleanup = process.env.COPILOT_HC_SESSION_CLEANUP;
  const instanceId = `copilot-hc-${process.pid}-${randomUUID()}`;
  const now = Date.now();
  const staleTime = now - 365 * 24 * 60 * 60 * 1000;
  // An exited child (spawnSync reaps it) gives a pid that process.kill(pid, 0) reports as ESRCH.
  const deadOwnerPid = spawnSync(process.execPath, ['-e', '']).pid;
  const historyFile = instanceHistoryPath(tmpDir, instanceId);
  const markerFile = path.join(wrapperHistoryHome(tmpDir), 'owners', `${instanceId}.json`);
  try {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true });
    fs.writeFileSync(historyFile, '{}', 'utf8');
    fs.mkdirSync(path.dirname(markerFile), { recursive: true });
    fs.writeFileSync(
      markerFile,
      JSON.stringify({ version: 1, instanceId, ownerPid: deadOwnerPid, ownerToken: randomUUID() }),
      'utf8',
    );
    touchInstanceHistoryFile(tmpDir, instanceId, staleTime);
    delete process.env.COPILOT_HC_SESSION_CLEANUP;
    assert.equal(pruneOldInstanceHistoryFiles(tmpDir, now, null), 0, 'unset must delete nothing');
    assert.equal(fs.existsSync(historyFile), true, 'unset must keep the stale history file');
    process.env.COPILOT_HC_SESSION_CLEANUP = 'maybe';
    assert.equal(pruneOldInstanceHistoryFiles(tmpDir, now, null), 0, 'unrecognized must delete nothing');
    assert.equal(fs.existsSync(historyFile), true, 'unrecognized must keep the stale history file');
    process.env.COPILOT_HC_SESSION_CLEANUP = '1';
    assert.ok(pruneOldInstanceHistoryFiles(tmpDir, now, null) >= 1, 'opt-in must prune the stale file');
    assert.equal(fs.existsSync(historyFile), false, 'opt-in must remove the stale history file');
  } finally {
    if (originalCleanup === undefined) delete process.env.COPILOT_HC_SESSION_CLEANUP;
    else process.env.COPILOT_HC_SESSION_CLEANUP = originalCleanup;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unsupported Copilot CLI layouts start plain Copilot with a one-line message', () => {
  const { resolveLaunchTarget } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-hc-launch-target-'));
  try {
    const exe = path.join(tmpDir, 'copilot.exe');
    fs.writeFileSync(exe, '', 'utf8');
    const target = resolveLaunchTarget(exe, {
      execVersion: 'GitHub Copilot CLI 9.9.9',
      platform: process.platform,
      arch: process.arch,
      env: { LOCALAPPDATA: tmpDir, COPILOT_CACHE_HOME: tmpDir },
      homedir: tmpDir,
    });
    assert.equal(target.plain, true);
    assert.equal(target.entrypoint, exe);
    assert.equal(target.message.split('\n').length, 1, 'fallback message must be one line');
    assert.match(target.message, /starting plain Copilot CLI/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('an incomplete Copilot package directory names its searched root and expected path on one line', () => {
  const { resolveLaunchTarget } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-hc-launch-incomplete-'));
  try {
    const exe = path.join(tmpDir, 'copilot.exe');
    fs.writeFileSync(exe, '', 'utf8');
    const pkgSubdir = `${process.platform}-${process.arch}`;
    fs.mkdirSync(path.join(tmpDir, 'pkg', pkgSubdir, '9.9.9'), { recursive: true });
    const target = resolveLaunchTarget(exe, {
      execVersion: 'GitHub Copilot CLI 9.9.9',
      platform: process.platform,
      arch: process.arch,
      env: { LOCALAPPDATA: tmpDir, COPILOT_CACHE_HOME: tmpDir },
      homedir: tmpDir,
    });
    assert.equal(target.plain, true);
    assert.equal(target.message.split('\n').length, 1, 'fallback message must be one line');
    assert.match(target.message, /entrypoint for version 9\.9\.9 not found/);
    assert.ok(target.message.includes(tmpDir), 'message must name a searched root');
    assert.ok(
      target.message.includes(path.join('pkg', pkgSubdir, '9.9.9')),
      'message must name the expected package directory',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a failed Copilot version probe names its cause on one line', () => {
  const { resolveLaunchTarget } = require('./copilot-hc.js');
  const fixtureDir = fs.mkdtempSync(path.join(__dirname, 'copilot-hc-version-fixture-'));
  try {
    const exe = path.join(fixtureDir, 'copilot.exe');
    fs.writeFileSync(exe, '', 'utf8');
    const target = resolveLaunchTarget(exe, {
      platform: process.platform,
      arch: process.arch,
      env: { LOCALAPPDATA: fixtureDir, COPILOT_CACHE_HOME: fixtureDir },
      homedir: fixtureDir,
    });
    assert.equal(target.plain, true);
    assert.equal(target.message.split('\n').length, 1, 'fallback message must be one line');
    assert.match(
      target.message,
      /Unable to read Copilot CLI version from .+ \((error code [A-Za-z0-9_]+|exit code -?\d+|signal \w+)\)/,
    );
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('a failed post-update tool copy prints one copilot-hc line and does not throw', () => {
  const { syncToolsAfterUpdate } = require('./copilot-hc.js');
  const cause = Object.assign(new Error('mkdir failed'), { code: 'EACCES' });
  const failure = Object.assign(
    new Error('Unable to sync Copilot executable to C:/Tools/CopilotCLI/copilot.exe'),
    { cause },
  );
  assert.equal(syncToolsAfterUpdate('C:/unused/copilot.exe', () => {}), '');
  let notice;
  assert.doesNotThrow(() => {
    notice = syncToolsAfterUpdate('C:/unused/copilot.exe', () => { throw failure; });
  });
  assert.equal(notice.split('\n').length, 1, 'notice must be one line');
  assert.match(notice, /^\[copilot-hc\] /);
  assert.match(notice, /Unable to sync Copilot executable/);
  assert.match(notice, /EACCES/);
  assert.match(notice, /continuing/);
});

test('untrusted Copilot CLI executables are still refused, never started plain', () => {
  const { resolveLaunchTarget } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-hc-launch-untrusted-'));
  try {
    const exe = path.join(tmpDir, 'copilot.exe');
    fs.writeFileSync(exe, '', 'utf8');
    assert.throws(() => resolveLaunchTarget(exe, {
      platform: process.platform,
      arch: process.arch,
      env: { LOCALAPPDATA: tmpDir, COPILOT_CACHE_HOME: tmpDir },
      homedir: tmpDir,
    }), /untrusted/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('maintenance keeps the active history fresh and prunes only stale wrapper histories', t => {
  const { runPeriodicCopilotMaintenance } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-history-maintenance-'));
  const originalHomedir = os.homedir;
  const originalCopilotHome = process.env.COPILOT_HOME;
  const originalCleanup = process.env.COPILOT_HC_SESSION_CLEANUP;
  try {
    delete process.env.COPILOT_HOME;
    process.env.COPILOT_HC_SESSION_CLEANUP = '1';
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
    if (originalCleanup === undefined) delete process.env.COPILOT_HC_SESSION_CLEANUP;
    else process.env.COPILOT_HC_SESSION_CLEANUP = originalCleanup;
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

test('buildInitialCliArgs respects -- as end-of-options', () => {
  const { buildInitialCliArgs, resolveChildCopilotAllowAll } = require('./copilot-hc.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-end-of-options-'));
  try {
    const rawArgs = ['--', '--agent', '--no-allow-all', '--help'];
    const actualArgs = buildInitialCliArgs(rawArgs, { cwd: tmpDir, env: {} });
    const separatorIndex = actualArgs.indexOf('--');
    assert.notEqual(separatorIndex, -1, 'raw end-of-options marker must be preserved');
    assert.deepEqual(
      actualArgs.slice(0, 3),
      ['--agent', 'orchestrator', '--allow-all'],
      `defaults must be injected before -- for ${JSON.stringify(rawArgs)}`,
    );
    assert.deepEqual(
      actualArgs.slice(separatorIndex),
      rawArgs,
      `option-like positional args must be preserved: ${JSON.stringify(rawArgs)}`,
    );

    const positionalApproval = ['--', '--assisted-approval'];
    assert.equal(
      resolveChildCopilotAllowAll(positionalApproval, {}),
      'true',
      `--assisted-approval after -- must be positional: ${JSON.stringify(positionalApproval)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Fixed/PATH/shim tests own distinct trust boundaries; the update fixture stays under trusted home, not temp.
