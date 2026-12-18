'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const statuslinePath = path.join(__dirname, '..', 'statusline.js');
const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

function cleanStatuslineEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.COPILOT_ORIG_FOLDER;
  delete env.CLAUDE_ORIG_FOLDER;
  return { ...env, ...overrides };
}

function runStatuslineRaw(input, env = cleanStatuslineEnv(), { platform, pathMapping } = {}) {
  const payload = typeof input === 'string' ? { cwd: input } : input;
  const setup = [];
  if (platform) {
    setup.push(`Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });`);
  }
  if (pathMapping) {
    setup.push(
      `const fs = require('node:fs');` +
        `const path = require('node:path');` +
        `const physicalRoot = ${JSON.stringify(pathMapping.physicalRoot)};` +
        `const virtualRoot = ${JSON.stringify(pathMapping.virtualRoot)};` +
        `const originalLstatSync = fs.lstatSync;` +
        `const originalReadFileSync = fs.readFileSync;` +
        `const mapPath = file => typeof file === 'string' && ` +
        `(file === virtualRoot || file.startsWith(virtualRoot + '/'))` +
        ` ? physicalRoot + file.slice(virtualRoot.length).split('/').join(path.sep) : file;` +
        `fs.lstatSync = function(file, ...args) { return originalLstatSync.call(this, mapPath(file), ...args); };` +
        `fs.readFileSync = function(file, ...args) { return originalReadFileSync.call(this, mapPath(file), ...args); };`,
    );
  }
  const args = setup.length
    ? ['-e', `${setup.join('')};require(${JSON.stringify(statuslinePath)});`]
    : [statuslinePath];
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env,
    input: JSON.stringify(payload),
  });
  assert.equal(result.error, undefined, 'statusline process should start');
  assert.equal(result.status, 0, 'statusline process should exit successfully');
  return result.stdout;
}

function runStatusline(input, env = cleanStatuslineEnv(), options) {
  return runStatuslineRaw(input, env, options).replace(ANSI_ESCAPE, '');
}

function withEphemeralWorkspace(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-ec2-statusline-'));
  const workspace = path.join(root, 'workspace');
  const virtualRoot = path.posix.join('/tmp', path.basename(root));
  const virtualWorkspace = path.posix.join(virtualRoot, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(root, '.session.meta'), 'WORKSPACE=observer\n', 'utf8');
  try {
    callback(root, workspace, virtualRoot, virtualWorkspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runLinuxWorkspace(root, virtualRoot, cwd, env = cleanStatuslineEnv()) {
  return runStatusline(cwd, env, {
    platform: 'linux',
    pathMapping: {
      physicalRoot: root,
      virtualRoot,
    },
  });
}

test('shows the local cwd folder name', () => {
  const output = runStatusline('/Users/x/Projects/observer');
  assert.match(output, /(?:^|\s)observer(?:\s|$)/);
});

test('shows COPILOT_ORIG_FOLDER for an EC2 workspace root', () => {
  withEphemeralWorkspace((root, _workspace, virtualRoot, virtualWorkspace) => {
    const output = runLinuxWorkspace(
      root,
      virtualRoot,
      virtualWorkspace,
      cleanStatuslineEnv({ COPILOT_ORIG_FOLDER: 'observer' }),
    );
    assert.match(output, /(?:^|\s)observer(?:\s|$)/);
  });
});

test('reads WORKSPACE from session metadata for an EC2 workspace root', () => {
  withEphemeralWorkspace((root, _workspace, virtualRoot, virtualWorkspace) => {
    const output = runLinuxWorkspace(root, virtualRoot, virtualWorkspace);
    assert.match(output, /(?:^|\s)observer(?:\s|$)/);
  });
});

test('reads .orig_folder for an EC2 workspace root', () => {
  withEphemeralWorkspace((root, _workspace, virtualRoot, virtualWorkspace) => {
    fs.writeFileSync(path.join(root, '.orig_folder'), 'observer\n', 'utf8');
    const output = runLinuxWorkspace(root, virtualRoot, virtualWorkspace);
    assert.match(output, /(?:^|\s)observer(?:\s|$)/);
  });
});

test('shows a nested EC2 workspace folder instead of the original folder name', () => {
  withEphemeralWorkspace((root, workspace, virtualRoot, virtualWorkspace) => {
    fs.mkdirSync(path.join(workspace, 'hunter_core'));
    const nested = path.posix.join(virtualWorkspace, 'hunter_core');
    const output = runLinuxWorkspace(
      root,
      virtualRoot,
      nested,
      cleanStatuslineEnv({ COPILOT_ORIG_FOLDER: 'observer' }),
    );
    assert.match(output, /(?:^|\s)hunter_core(?:\s|$)/);
  });
});

test('shows the original folder when cwd is empty', () => {
  const output = runStatusline({ cwd: '' }, cleanStatuslineEnv({ COPILOT_ORIG_FOLDER: 'observer' }));
  assert.match(output, /(?:^|\s)observer(?:\s|$)/);
});

test('falls back to Claude Code workspace project directory fields', () => {
  for (const field of ['project_dir', 'projectDir']) {
    const output = runStatusline({ workspace: { [field]: '/Users/x/Projects/observer' } });
    assert.match(output, /(?:^|\s)observer(?:\s|$)/);
  }
});

test('right-aligns the neon-pink EC2 badge within the Linux footer width', () => {
  const raw = runStatuslineRaw(
    { cwd: '/repo' },
    cleanStatuslineEnv({ COLUMNS: '80' }),
    { platform: 'linux' },
  );
  const badge = '\x1b[1;38;2;255;16;240mEC2\x1b[0m';
  assert.ok(raw.endsWith(badge), `expected pink EC2 badge at footer end; got ${JSON.stringify(raw)}`);
  assert.equal(raw.replace(ANSI_ESCAPE, '').length, 80, 'footer should fit the supplied 80 columns');
});

test('omits the EC2 badge on Windows or when the known footer width is too narrow', () => {
  const badge = '\x1b[1;38;2;255;16;240mEC2\x1b[0m';
  for (const scenario of [
    { platform: 'win32', columns: '80' },
    { platform: 'linux', columns: '8' },
  ]) {
    const env = cleanStatuslineEnv();
    env.COLUMNS = scenario.columns;
    const raw = runStatuslineRaw(
      { cwd: '' },
      env,
      { platform: scenario.platform },
    );
    assert.equal(
      raw.includes(badge),
      false,
      `badge should be absent for ${scenario.platform} at ${scenario.columns ?? 'unknown'} columns`,
    );
    assert.equal(raw.includes('\n'), false, 'statusline output must remain a single line');
  }
});

test('appends the EC2 badge when Linux terminal width is unknown', () => {
  const env = cleanStatuslineEnv();
  delete env.COLUMNS;
  const raw = runStatuslineRaw(
    { cwd: '' },
    env,
    { platform: 'linux' },
  );
  assert.ok(
    raw.replace(ANSI_ESCAPE, '').endsWith(' | EC2'),
    `expected a visible | EC2 suffix; got ${JSON.stringify(raw)}`,
  );
  assert.equal(raw.includes('\n'), false, 'statusline output must remain a single line');
});
