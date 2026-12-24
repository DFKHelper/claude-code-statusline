#!/usr/bin/env node
// High-contrast / neon proxy for GitHub Copilot CLI. Part of the
// claude-statusline project alongside statusline.js -- see README.md for
// full setup instructions covering both pieces.
//
// Copilot CLI's TUI emits explicit 24-bit truecolor (and some standard
// 16/256-color) ANSI SGR codes for its text, borders, and status line
// (e.g. "\x1b[38;2;145;152;161m" for secondary/dim labels). These are
// hardcoded in the Copilot CLI bundle and bypass the terminal's color
// scheme entirely -- so no terminal theme change can fix low contrast or
// dull colors. This wrapper starts Copilot's installed Node entrypoint inside a
// pseudo-console (so it still detects a TTY and emits color), intercepts
// its output stream byte-for-byte, and rewrites every color-setting SGR
// sequence through transformColor() before forwarding to the real
// terminal:
//   - Grayish colors are brightened (foreground) or darkened (background),
//     while prompt-border glyphs receive their own subdued explicit color.
//   - Non-gray hues (diffs, status line colors, etc.) get a saturation +
//     lightness boost for a vivid "neon" look.
//   - The user's own submitted prompt line gets recolored to bright teal.
//   - OSC 10/11 (default foreground/background) sequences are forced to
//     white-on-black.
// Because the statusLine command's stdout is rendered as part of
// copilot.exe's own output, statusline.js's colors flow through this same
// pipeline automatically when copilot is launched via this wrapper.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { randomUUID } = crypto;
const {
  pruneOldInstanceHistoryFiles,
  touchInstanceHistoryFile,
} = require('./copilot-history-isolation.cjs');

const NPM_COPILOT = process.env.APPDATA
  ? path.join(process.env.APPDATA, 'npm', 'node_modules', '@github', 'copilot', 'node_modules', '@github', 'copilot-win32-x64', 'copilot.exe')
  : '';
const WINGET_COPILOT = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'copilot.exe')
  : '';
const GITHUB_COPILOT_CLI = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'GitHubCopilotCLI', 'copilot.exe')
  : '';

function resolveCopilotHome(env = process.env, homedir) {
  if ('COPILOT_HOME' in env) {
    const raw = String(env.COPILOT_HOME ?? '').trim();
    if (!raw) throw new Error('COPILOT_HOME is set to an empty value');
    return raw;
  }
  return path.join(homedir || os.homedir(), '.copilot');
}

function resolveCopilotCacheRoots(options = {}) {
  const { platform = process.platform, env = process.env, homedir } = options;
  const roots = [];
  const effectiveHome = homedir || os.homedir();
  const hasExplicitCopilotHome = Object.prototype.hasOwnProperty.call(env, 'COPILOT_HOME');
  if (hasExplicitCopilotHome) {
    const copilotHome = resolveCopilotHome(env, homedir);
    roots.push(copilotHome);
    if (env.COPILOT_CACHE_HOME) roots.push(env.COPILOT_CACHE_HOME);
    if (platform === 'win32') {
      const localAppData = env.LOCALAPPDATA || path.join(effectiveHome, 'AppData', 'Local');
      roots.push(path.join(localAppData, 'copilot'));

      if (
        path.basename(copilotHome).toLowerCase() === '.copilot' &&
        path.basename(path.dirname(copilotHome)).toLowerCase() === 'home'
      ) {
        roots.push(path.dirname(copilotHome), path.dirname(path.dirname(copilotHome)));
      }
    }
  } else {
    if (env.COPILOT_CACHE_HOME) roots.push(env.COPILOT_CACHE_HOME);
    if (platform === 'win32') {
      const localAppData = env.LOCALAPPDATA || (effectiveHome && path.join(effectiveHome, 'AppData', 'Local'));
      if (localAppData) roots.push(path.join(localAppData, 'copilot'));
    } else {
      roots.push(path.join(env.XDG_CACHE_HOME || path.join(effectiveHome, '.cache'), 'copilot'));
      roots.push(path.join(effectiveHome, '.cache', 'copilot'));
    }
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(effectiveHome, 'AppData', 'Local');
    const roamingAppData = env.APPDATA || path.join(effectiveHome, 'AppData', 'Roaming');
    roots.push(
      path.join(localAppData, 'GitHubCopilotCLI'),
      path.join(roamingAppData, 'npm', 'node_modules', '@github', 'copilot'),
    );
  } else {
    roots.push(
      path.join(effectiveHome, '.copilot'),
      path.join(effectiveHome, '.local', 'share', 'gh', 'copilot'),
    );
  }

  return [...new Set(roots)];
}

function buildTrustedCopilotPathRoots(
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
) {
  const effectiveHome = homedir || os.homedir();
  const roots = [effectiveHome];
  if (platform === 'win32') {
    const roamingAppData = env.APPDATA || path.join(effectiveHome, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || path.join(effectiveHome, 'AppData', 'Local');
    roots.push(
      path.join(roamingAppData, 'npm'),
      path.join(localAppData, 'GitHubCopilotCLI'),
      path.join(localAppData, 'Microsoft', 'WinGet'),
      path.join(localAppData, 'Programs'),
      'C:\\Tools\\CopilotCLI',
      'C:\\Tools',
      'C:\\Program Files',
      'C:\\Program Files (x86)',
    );
    const systemDrive = env.SystemDrive || env.SYSTEMDRIVE ||
      process.env.SystemDrive || process.env.SYSTEMDRIVE;
    const systemDriveRoot = systemDrive
      ? path.win32.parse(`${String(systemDrive).replace(/[\\/]+$/, '')}\\`).root
      : '';
    for (const systemRoot of [
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.ProgramW6432,
    ]) {
      if (
        typeof systemRoot === 'string' &&
        path.win32.isAbsolute(systemRoot) &&
        systemDriveRoot &&
        path.win32.parse(systemRoot).root.toLowerCase() === systemDriveRoot.toLowerCase()
      ) {
        roots.push(systemRoot);
      }
    }
  } else {
    roots.push('/usr', '/opt', '/bin', '/sbin', '/nix', '/snap', '/home/linuxbrew');
  }
  if (Object.prototype.hasOwnProperty.call(env, 'COPILOT_HOME')) {
    const copilotHome = resolveCopilotHome(env, effectiveHome);
    const copilotHomeParent = path.dirname(copilotHome);
    roots.push(copilotHomeParent);
    if (
      path.basename(copilotHome).toLowerCase() === '.copilot' &&
      path.basename(copilotHomeParent).toLowerCase() === 'home'
    ) {
      const installRoot = path.dirname(copilotHomeParent);
      roots.push(installRoot);
    }
  }

  const realpathSync = fs.realpathSync.native || fs.realpathSync;
  const canonicalDirectory = root => {
    if (typeof root !== 'string' || !path.isAbsolute(root) || !fs.existsSync(root)) return null;
    try {
      const canonicalRoot = realpathSync(root);
      return fs.statSync(canonicalRoot).isDirectory() ? canonicalRoot : null;
    } catch (error) {
      if (!isExpectedCopilotPathError(error)) throw error;
      return null;
    }
  };
  const trustedRoots = roots.map(canonicalDirectory).filter(Boolean);
  const excludedRoots = [
    canonicalDirectory(path.join(effectiveHome, 'Downloads')),
    canonicalDirectory(path.join(effectiveHome, 'Desktop')),
  ].filter(Boolean);
  const temporaryRoots = [os.tmpdir(), env.TEMP, env.TMP, env.TMPDIR];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(effectiveHome, 'AppData', 'Local');
    temporaryRoots.push(path.join(localAppData, 'Temp'));
  } else {
    temporaryRoots.push('/tmp', '/var/tmp');
  }
  for (const temporaryRoot of temporaryRoots) {
    const canonicalTemp = canonicalDirectory(temporaryRoot);
    if (!canonicalTemp) continue;
    excludedRoots.push(canonicalTemp);
  }
  return {
    trustedRoots: [...new Set(trustedRoots)],
    excludedRoots: [...new Set(excludedRoots)],
  };
}

function isPathWithinRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isTrustedCopilotPathCandidate(candidate, trustedRoots, excludedRoots) {
  return trustedRoots.some(root => isPathWithinRoot(root, candidate)) &&
    !excludedRoots.some(root => isPathWithinRoot(root, candidate));
}

function isExpectedCopilotPathError(error) {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code);
}

function resolveApprovedOverrideExecutable(executable, configuredExecutable) {
  if (
    typeof executable !== 'string' ||
    !path.isAbsolute(executable) ||
    typeof configuredExecutable !== 'string' ||
    !configuredExecutable.trim() ||
    !path.isAbsolute(configuredExecutable)
  ) {
    return '';
  }

  const realpathSync = fs.realpathSync.native || fs.realpathSync;
  try {
    const canonicalExecutable = realpathSync(executable);
    const canonicalConfiguredExecutable = realpathSync(configuredExecutable);
    if (
      canonicalExecutable !== canonicalConfiguredExecutable ||
      !fs.statSync(canonicalExecutable).isFile()
    ) {
      return '';
    }
    return canonicalExecutable;
  } catch (error) {
    if (!isExpectedCopilotPathError(error)) throw error;
    return '';
  }
}

function isCopilotCommandShim(candidate, platform) {
  return platform === 'win32' && typeof candidate === 'string' &&
    path.extname(candidate).toLowerCase() === '.cmd';
}

function hasExplicitCopilotPathSegment(candidateDirectory, env) {
  if (!path.isAbsolute(candidateDirectory)) return false;

  const pathValue = env.PATH ?? env.Path ?? '';
  if (typeof pathValue !== 'string') return false;

  const realpathSync = fs.realpathSync.native || fs.realpathSync;
  let canonicalDirectory;
  try {
    canonicalDirectory = realpathSync(candidateDirectory);
  } catch (error) {
    if (!isExpectedCopilotPathError(error)) throw error;
    return false;
  }

  return pathValue.split(path.delimiter).some(segment => {
    if (!segment || segment === '.' || segment === '..' || !path.isAbsolute(segment)) return false;
    try {
      return path.relative(realpathSync(segment), canonicalDirectory) === '';
    } catch (error) {
      if (!isExpectedCopilotPathError(error)) throw error;
      return false;
    }
  });
}

function resolveTrustedCopilotFile(candidate, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
    requirePathSegment = false,
  } = options;
  if (typeof candidate !== 'string' || !candidate.trim()) return '';

  const candidatePath = candidate.trim();
  if (
    !path.isAbsolute(candidatePath) ||
    path.basename(candidatePath).toLowerCase() === 'copilot-hc.js'
  ) {
    return '';
  }

  const realpathSync = fs.realpathSync.native || fs.realpathSync;
  try {
    const canonicalCandidate = realpathSync(candidatePath);
    if (!fs.statSync(canonicalCandidate).isFile()) return '';
    if (requirePathSegment && !hasExplicitCopilotPathSegment(path.dirname(candidatePath), env)) {
      return '';
    }
    const { trustedRoots, excludedRoots } = buildTrustedCopilotPathRoots(env, platform, homedir);
    return isTrustedCopilotPathCandidate(canonicalCandidate, trustedRoots, excludedRoots)
      ? canonicalCandidate
      : '';
  } catch (error) {
    if (!isExpectedCopilotPathError(error)) throw error;
    return '';
  }
}

function findCopilotPathExecutables(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
    includeNpmShims = false,
  } = options;
  const pathValue = env.PATH ?? env.Path ?? '';
  const filenames = platform === 'win32'
    ? ['copilot.exe', 'copilot', ...(includeNpmShims ? ['copilot.cmd'] : [])]
    : ['copilot'];
  const candidates = [];
  const pathDirectories = typeof pathValue === 'string' ? pathValue.split(path.delimiter) : [];
  for (const directory of pathDirectories) {
    if (!path.isAbsolute(directory)) continue;
    for (const filename of filenames) {
      const candidate = path.join(directory, filename);
      const canonicalCandidate = resolveTrustedCopilotFile(candidate, {
        platform,
        env,
        homedir,
        requirePathSegment: true,
      });
      if (!canonicalCandidate) continue;
      if (platform !== 'win32') {
        try {
          fs.accessSync(canonicalCandidate, fs.constants.X_OK);
        } catch (error) {
          if (['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM'].includes(error.code)) continue;
          throw error;
        }
      }
      candidates.push(canonicalCandidate);
    }
  }
  return [...new Set(candidates)];
}

function copilotNpmPackageRoot(target) {
  let directory = path.dirname(target);
  while (true) {
    if (
      path.basename(directory).toLowerCase() === 'copilot' &&
      path.basename(path.dirname(directory)).toLowerCase() === '@github' &&
      path.basename(path.dirname(path.dirname(directory))).toLowerCase() === 'node_modules'
    ) {
      return directory;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return '';
    directory = parent;
  }
}

function resolveTrustedCopilotDirectory(candidate, { platform, env, homedir }) {
  if (!candidate || !path.isAbsolute(candidate)) return '';

  const realpathSync = fs.realpathSync.native || fs.realpathSync;
  try {
    const canonicalDirectory = realpathSync(candidate);
    if (!fs.statSync(canonicalDirectory).isDirectory()) return '';
    const { trustedRoots, excludedRoots } = buildTrustedCopilotPathRoots(env, platform, homedir);
    return isTrustedCopilotPathCandidate(canonicalDirectory, trustedRoots, excludedRoots)
      ? canonicalDirectory
      : '';
  } catch (error) {
    if (!isExpectedCopilotPathError(error)) throw error;
    return '';
  }
}

function resolveCopilotNpmShimPackageRoot(executable, { platform, env, homedir }) {
  if (platform !== 'win32' || path.basename(executable).toLowerCase() !== 'copilot.cmd') return '';

  const shim = resolveTrustedCopilotFile(executable, { platform, env, homedir });
  if (!shim) return '';

  let shimContents;
  try {
    shimContents = fs.readFileSync(shim, 'utf8').replace(/""/g, '"');
  } catch (error) {
    if (!isExpectedCopilotPathError(error)) throw error;
    return '';
  }

  const directory = path.dirname(shim);
  const quotedTargets = shimContents.matchAll(/"([^"\r\n]*(?:%~dp0|%dp0%)[^"\r\n]*)"/gi);
  for (const [, reference] of quotedTargets) {
    const targetMatch = /^(?:%~dp0|%dp0%)(.*)$/i.exec(reference);
    if (!targetMatch) continue;
    const relativeTarget = (targetMatch[1] || '').replace(/^[\\/]+/, '');
    const target = path.resolve(directory, relativeTarget);
    const canonicalTarget = resolveTrustedCopilotFile(target, { platform, env, homedir });
    if (!canonicalTarget) continue;

    const packageRoot = copilotNpmPackageRoot(canonicalTarget);
    const canonicalPackageRoot = resolveTrustedCopilotDirectory(packageRoot, { platform, env, homedir });
    if (canonicalPackageRoot) return canonicalPackageRoot;
  }
  return '';
}

function copilotExecutableRoots(executable, options = {}) {
  const { platform = process.platform, env = process.env, homedir = os.homedir() } = options;
  const directory = path.dirname(path.resolve(executable));
  const roots = [directory, path.dirname(directory)];
  const npmPackageRoot = resolveCopilotNpmShimPackageRoot(executable, { platform, env, homedir });
  if (npmPackageRoot) roots.push(npmPackageRoot);
  return roots;
}

function copilotExecutableHasPackage(executable, options = {}) {
  const {
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    homedir = os.homedir(),
  } = options;
  const packageSubdir = `${platform}-${arch}`;
  return copilotExecutableRoots(executable, { platform, env, homedir }).some(root =>
    fs.existsSync(path.join(root, 'pkg', packageSubdir)) ||
    fs.existsSync(path.join(root, 'app.js')),
  );
}

function resolveCopilotPackageFile(packageDir, entrypoint, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
  } = options;
  const context = { platform, env, homedir };
  const canonicalPackageDir = resolveTrustedCopilotDirectory(packageDir, context);
  if (!canonicalPackageDir) return '';

  const candidate = path.resolve(canonicalPackageDir, entrypoint);
  if (!isPathWithinRoot(canonicalPackageDir, candidate)) return '';
  const canonicalFile = resolveTrustedCopilotFile(candidate, context);
  return canonicalFile && isPathWithinRoot(canonicalPackageDir, canonicalFile)
    ? canonicalFile
    : '';
}

function readCopilotPackageMetadata(packageDir, options = {}) {
  const packageJsonPath = resolveCopilotPackageFile(packageDir, 'package.json', options);
  if (!packageJsonPath) return null;
  try {
    const metadata = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? { packageJsonPath, metadata }
      : null;
  } catch (error) {
    throw new Error(`Unable to read Copilot CLI package metadata at ${packageJsonPath}`, { cause: error });
  }
}

const COPILOT_VERSION_PATTERN = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?\b/;

function copilotPackageVersion(metadata) {
  const version = metadata?.version;
  return typeof version === 'string' && COPILOT_VERSION_PATTERN.exec(version)?.[0] === version
    ? version
    : '';
}

function resolveCopilotPackageEntrypoint(packageDir, platform = process.platform, options = {}) {
  const context = { ...options, platform };
  const canonicalPackageDir = resolveTrustedCopilotDirectory(packageDir, context);
  if (!canonicalPackageDir) return null;

  const resolveEntry = entrypoint =>
    resolveCopilotPackageFile(canonicalPackageDir, entrypoint, context);
  const legacyEntrypoint = resolveEntry('cli-main.js');
  if (legacyEntrypoint) return legacyEntrypoint;

  const packageInfo = readCopilotPackageMetadata(canonicalPackageDir, context);
  if (packageInfo) {
    const { metadata } = packageInfo;
    const bin = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.copilot;
    for (const entrypoint of [bin, metadata.main]) {
      if (typeof entrypoint !== 'string' || !entrypoint.trim()) continue;
      const resolved = resolveEntry(entrypoint);
      if (resolved) return resolved;
    }
  }

  for (const filename of ['app.js', 'index.js', 'dist/index.js', 'copilot.js']) {
    const candidate = resolveEntry(filename);
    if (candidate) return candidate;
  }

  return resolveEntry(platform === 'win32' ? 'copilot.exe' : 'copilot') || null;
}

function isNativeCopilotEntrypoint(entrypoint) {
  if (!entrypoint) return false;
  if (path.extname(entrypoint).toLowerCase() === '.exe') return true;

  let descriptor;
  try {
    descriptor = fs.openSync(entrypoint, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(descriptor, header, 0, header.length, 0);
    if (bytesRead < 4) return false;

    const magic = header.readUInt32BE(0);
    return (
      (header[0] === 0x7f && header.toString('ascii', 1, 4) === 'ELF') ||
      [
        0xfeedface,
        0xfeedfacf,
        0xcefaedfe,
        0xcffaedfe,
        0xcafebabe,
        0xbebafeca,
        0xcafebabf,
        0xbfbafeca,
      ].includes(magic)
    );
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

const HISTORY_PRELOAD_PATH = path.join(__dirname, 'copilot-history-isolation.cjs');
const COPILOT_HC_PRELOAD_PATH = path.join(__dirname, 'copilot-hc-preload.cjs');
const COPILOT_PRELOAD_PATHS = [HISTORY_PRELOAD_PATH, COPILOT_HC_PRELOAD_PATH];

function tokenizeNodeOptions(value) {
  const tokens = [];
  let token = '';
  let quoted = false;
  let hasToken = false;
  let tokenStart = -1;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quoted) {
      if (character === '\\') {
        if (index + 1 >= value.length) return null;
        token += value[index + 1];
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        token += character;
      }
      hasToken = true;
    } else if (character === '"') {
      if (!hasToken) tokenStart = index;
      quoted = true;
      hasToken = true;
    } else if (character === ' ') {
      if (hasToken) {
        tokens.push({ value: token, raw: value.slice(tokenStart, index) });
        token = '';
        hasToken = false;
        tokenStart = -1;
      }
    } else {
      if (!hasToken) tokenStart = index;
      token += character;
      hasToken = true;
    }
  }

  if (quoted) return null;
  if (hasToken) tokens.push({ value: token, raw: value.slice(tokenStart) });
  return tokens;
}

function isCopilotPreloadPath(candidate, preloadPaths) {
  const normalize = value => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const normalizedCandidate = normalize(candidate);

  return preloadPaths.some(preloadPath => {
    const resolved = path.resolve(preloadPath);
    const legacyJsPath = resolved.replace(/\.cjs$/i, '.js');
    return (
      normalizedCandidate === normalize(resolved) ||
      normalizedCandidate === normalize(legacyJsPath)
    );
  });
}

function stripCopilotPreloadOptions(nodeOptions, preloadPaths) {
  if (typeof nodeOptions !== 'string' || !nodeOptions.trim()) return nodeOptions;

  const tokens = tokenizeNodeOptions(nodeOptions);
  if (!tokens) return '';

  const kept = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index].value;
    const separator = token.indexOf('=');
    const option = separator > 0 ? token.slice(0, separator) : token;
    if (!['--require', '-r', '--import'].includes(option)) {
      kept.push(tokens[index]);
      continue;
    }

    const preloadPath = separator > 0 ? token.slice(separator + 1) : tokens[index + 1]?.value;
    if (!preloadPath || !isCopilotPreloadPath(preloadPath, preloadPaths)) {
      kept.push(tokens[index]);
      continue;
    }
    if (separator <= 0) index += 1;
  }

  if (kept.length === tokens.length) return nodeOptions;
  return kept.map(({ raw }) => raw).join(' ');
}

function createSanitizedChildEnv(sourceEnv = process.env, platform = process.platform) {
  const childEnv = { ...sourceEnv };
  const nodeOptionsKeys = Object.keys(childEnv).filter(key =>
    platform === 'win32' ? key.toUpperCase() === 'NODE_OPTIONS' : key === 'NODE_OPTIONS'
  );
  const nodeOptionsValues = nodeOptionsKeys.map(key => childEnv[key]);
  for (const key of nodeOptionsKeys) delete childEnv[key];

  if (nodeOptionsValues.length > 0 && nodeOptionsValues.every(value => value === nodeOptionsValues[0])) {
    const nodeOptions = stripCopilotPreloadOptions(nodeOptionsValues[0], COPILOT_PRELOAD_PATHS);
    if (nodeOptions) childEnv.NODE_OPTIONS = nodeOptions;
  }

  return childEnv;
}

function findTrustedCopilotSearchResult(candidate, { platform, env, homedir }) {
  if (!candidate || path.basename(candidate).toLowerCase() === 'copilot-hc.js') return '';

  const realpathSync = fs.realpathSync.native || fs.realpathSync;
  let canonicalCandidate;
  try {
    canonicalCandidate = realpathSync(candidate);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) throw error;
    return '';
  }

  const validatedCandidates = findCopilotPathExecutables({
    platform,
    env: { ...env, PATH: path.dirname(candidate) },
    homedir,
  });
  return validatedCandidates.find(validated => validated === canonicalCandidate) || '';
}

function findCopilotExecutable(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
    fixedCandidates = platform === 'win32'
      ? [WINGET_COPILOT, GITHUB_COPILOT_CLI, NPM_COPILOT].filter(Boolean)
      : ['/usr/local/bin/copilot', '/usr/bin/copilot', path.join(homedir, '.local', 'bin', 'copilot')],
  } = options;
  const configuredExecutable = resolveApprovedOverrideExecutable(
    env.COPILOT_EXE,
    env.COPILOT_EXE,
  );
  if (configuredExecutable) return configuredExecutable;
  const resolveFixedCandidate = candidate =>
    resolveTrustedCopilotFile(candidate, { platform, env, homedir });
  const pathCandidates = findCopilotPathExecutables({
    platform,
    env,
    homedir,
    includeNpmShims: platform === 'win32',
  });
  const candidates = [...new Set([
    ...(platform === 'win32' ? pathCandidates : fixedCandidates),
    ...(platform === 'win32' ? fixedCandidates : pathCandidates),
  ].filter(Boolean))];
  const trustedCandidates = candidates
    .map(resolveFixedCandidate)
    .filter(Boolean);
  for (const candidate of trustedCandidates) {
    if (copilotExecutableHasPackage(candidate, { platform, env, homedir })) return candidate;
  }
  return trustedCandidates[0] || '';
}

function isVerifiedCopilotInstallExecutable(executable) {
  if (process.platform !== 'win32' || process.env.COPILOT_EXE) return false;
  if (
    typeof executable !== 'string' ||
    path.basename(executable).toLowerCase() !== 'copilot.exe' ||
    !fs.existsSync(executable)
  ) {
    return false;
  }

  const resolvedExecutable = resolveTrustedCopilotFile(executable, { platform: 'win32' });
  if (!resolvedExecutable) return false;
  return [WINGET_COPILOT, GITHUB_COPILOT_CLI, NPM_COPILOT].some(
    candidate => candidate &&
      resolveTrustedCopilotFile(candidate, { platform: 'win32' }) === resolvedExecutable,
  );
}

function syncToolsCopilotExecutables(sourceExe, options = {}) {
  if (!isVerifiedCopilotInstallExecutable(sourceExe)) return;
  const { targets = [
    path.join('C:\\', 'Tools', 'CopilotCLI', 'bin', 'copilot.exe'),
    path.join('C:\\', 'Tools', 'CopilotCLI', 'copilot.exe'),
  ] } = options;
  const canonicalSource = fs.realpathSync.native(sourceExe).toLowerCase();
  const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(sourceExe)).digest('hex');

  for (const target of targets) {
    const targetDir = path.dirname(target);
    fs.mkdirSync(targetDir, { recursive: true });
    if (fs.existsSync(target)) {
      if (fs.realpathSync.native(target).toLowerCase() === canonicalSource) continue;
      if (crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') === sourceHash) {
        continue;
      }
    }

    const temporary = path.join(
      targetDir,
      `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
    );
    let temporaryCreated = false;
    try {
      fs.copyFileSync(sourceExe, temporary, fs.constants.COPYFILE_EXCL);
      temporaryCreated = true;
      const copiedHash = crypto.createHash('sha256').update(fs.readFileSync(temporary)).digest('hex');
      if (copiedHash !== sourceHash) {
        throw new Error(`Copied Copilot executable hash changed before rename to ${target}`);
      }
      fs.renameSync(temporary, target);
    } catch (error) {
      try {
        if (
          !temporaryCreated &&
          error.code !== 'EEXIST' &&
          fs.existsSync(temporary)
        ) {
          temporaryCreated = true;
        }
        if (
          temporaryCreated &&
          fs.realpathSync.native(sourceExe) === fs.realpathSync.native(temporary)
        ) {
          throw new Error('Refusing to remove the source executable during temporary cleanup');
        }
        if (temporaryCreated) fs.rmSync(temporary, { force: true });
      } catch (cleanupError) {
        error.cleanupError = cleanupError;
      }
      throw new Error(`Unable to sync Copilot executable to ${target}`, { cause: error });
    }
  }
}

function describeCopilotExecFailure(error) {
  if (typeof error?.code === 'string' && error.code) return `error code ${error.code}`;
  if (error?.signal) return `signal ${error.signal}`;
  if (Number.isInteger(error?.status)) return `exit code ${error.status}`;
  return 'unknown failure';
}

function syncToolsAfterUpdate(updateTarget, syncFn = syncToolsCopilotExecutables) {
  try {
    syncFn(updateTarget);
    return '';
  } catch (error) {
    const reason = String(error?.message || error).split('\n')[0];
    const code = error?.cause?.code ? ` (${error.cause.code})` : '';
    return `[copilot-hc] Copilot update finished, but copying it to the C:/Tools targets failed: ${reason}${code}; continuing.`;
  }
}

function resolveCopilotEntrypoint(executable, options = {}) {
  if (!executable) throw new Error('Copilot CLI executable path is not configured');

  const {
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    homedir = os.homedir(),
    execVersion,
  } = options;
  const context = { platform, env, homedir };

  if (isCopilotCommandShim(executable, platform)) {
    const packageRoot = resolveCopilotNpmShimPackageRoot(executable, context);
    const packageInfo = packageRoot ? readCopilotPackageMetadata(packageRoot, context) : null;
    const version = packageInfo && copilotPackageVersion(packageInfo.metadata);
    if (
      !packageInfo ||
      packageInfo.metadata.name !== '@github/copilot' ||
      !version
    ) {
      throw new Error(`Unable to verify @github/copilot package behind shim ${executable}`);
    }

    const entrypoint = resolveCopilotPackageEntrypoint(packageRoot, platform, context);
    if (
      !entrypoint ||
      isNativeCopilotEntrypoint(entrypoint) ||
      isCopilotCommandShim(entrypoint, platform)
    ) {
      throw new Error(`Unable to resolve JavaScript entrypoint for @github/copilot ${version}`);
    }
    return entrypoint;
  }

  const npmEntrypoint = resolveCopilotPackageFile(
    path.dirname(path.resolve(executable)),
    'app.js',
    context,
  );
  if (npmEntrypoint) return npmEntrypoint;

  let versionOutput;
  if (typeof execVersion === 'string') {
    versionOutput = execVersion;
  } else {
    const approvedExecutable =
      resolveTrustedCopilotFile(executable, context) ||
      resolveApprovedOverrideExecutable(executable, env.COPILOT_EXE);
    if (!approvedExecutable) {
      throw new Error(
        `Refusing to execute untrusted Copilot CLI executable: ${executable}`,
      );
    }

    try {
      versionOutput = execFileSync(approvedExecutable, ['--version'], {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        env: createSanitizedChildEnv(env, platform),
      });
    } catch (error) {
      throw new Error(
        `Unable to read Copilot CLI version from ${approvedExecutable} (${describeCopilotExecFailure(error)})`,
        { cause: error },
      );
    }
  }

  const version = versionOutput.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?\b/)?.[0];
  if (!version) {
    throw new Error(`Unable to parse Copilot CLI version from: ${versionOutput.trim()}`);
  }
  if (platform === 'win32' && !env.LOCALAPPDATA && !env.COPILOT_CACHE_HOME && !env.COPILOT_HOME) {
    throw new Error('LOCALAPPDATA is required to locate the installed Copilot CLI entrypoint');
  }

  const pkgSubdir = `${platform}-${arch}`;
  const pathExecutables = findCopilotPathExecutables({
    platform,
    env,
    homedir,
    includeNpmShims: platform === 'win32',
  });
  const executableCandidates = [executable, ...pathExecutables];
  const packageRoots = [
    ...resolveCopilotCacheRoots({ platform, env, homedir }),
    ...executableCandidates.flatMap(candidate => copilotExecutableRoots(candidate, {
      platform,
      env,
      homedir,
    })),
  ];
  const packageDirectories = [...new Set(
    packageRoots.map(root => path.resolve(root, 'pkg', pkgSubdir, version)),
  )];
  for (const packageDirectory of packageDirectories) {
    const entrypoint = resolveCopilotPackageEntrypoint(packageDirectory, platform, context);
    if (entrypoint) return entrypoint;
  }

  const searchedRoots = [...new Set(packageRoots)];
  const listedRoots = searchedRoots.length
    ? searchedRoots.map(root => `  - ${root}`).join('\n')
    : '  - (none)';
  throw new Error(
    `Copilot CLI entrypoint for version ${version} not found. Searched roots:\n${listedRoots}\n` +
      `Expected ${path.join('pkg', pkgSubdir, version)} under one of these roots. ` +
      'Set COPILOT_HOME to the installation root or reinstall Copilot CLI.',
  );
}

// Unsupported Copilot layouts fall back to plain Copilot; untrusted executables stay refused, never started plain.
function resolveLaunchTarget(executable, options = {}) {
  try {
    return { entrypoint: resolveCopilotEntrypoint(executable, options), plain: false, message: '' };
  } catch (error) {
    const message = String(error?.message || error);
    if (/untrusted/i.test(message)) throw error;
    const reason = message.split('\n').map(line => line.trim()).filter(Boolean).join(' ');
    return {
      entrypoint: executable,
      plain: true,
      message: `[copilot-hc] Unsupported Copilot CLI layout (${reason}); starting plain Copilot CLI without patches.`,
    };
  }
}

// How close R/G/B must be to each other to be treated as "grayish" (as
// opposed to a real hue like the diff red/green) rather than a color with
// a hue to push towards neon.
const GRAY_TOLERANCE = 30;
const clamp255 = v => Math.max(0, Math.min(255, Math.round(v)));
const clamp01 = v => Math.max(0, Math.min(1, v));

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  const d = max - min;
  if (d !== 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    switch (max) {
      case r: h = ((g - b) / d) % 6; break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((h / 60) % 2 - 1));
  const m = l - c / 2;
  let [r, g, b] = [0, 0, 0];
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [clamp255((r + m) * 255), clamp255((g + m) * 255), clamp255((b + m) * 255)];
}

// Grayscale foreground text: push dim grays and off-whites much brighter,
// snapping anything already near-white to pure white (255,255,255) so
// "white" text reads as truly white, not off-white/light-gray. Prompt border
// glyphs are styled separately in rewrite(), so this applies to all text.
// copilot.exe draws the box-drawing border glyphs (▄▀╻╹┃) around the
// prompt input in two different dim grays: a very dark tone (~20,27,34)
// for the horizontal ▄▀ lines, and a lighter mid-gray (~129,139,152) for
// the vertical ┃ characters. rewrite() gives those glyphs a single subtle
// border color so the whole border reads as one thin, consistent line.
const DARK_BACKGROUND_MAX_AVG = 150;
const TEXT_BLEND_FACTOR = 0.78;
const WHITE_SNAP_THRESHOLD = 245;
const LIGHT_BACKGROUND_DARKEN_FACTOR = 0.15;
const PROMPT_BORDER_COLOR = '\x1b[38;2;72;77;83m';
const HIGH_CONTRAST_FOREGROUND_PARAMS = '38;2;255;255;255';
const DEFAULT_FOREGROUND = `\x1b[${HIGH_CONTRAST_FOREGROUND_PARAMS}m`;
const PROMPT_BORDER_GLYPHS = new Set(['▄', '▀', '╻', '╹', '┃']);

function boostGrayForeground(avg, r, g, b) {
  const blended = v => v + (255 - v) * TEXT_BLEND_FACTOR;
  let [nr, ng, nb] = [clamp255(blended(r)), clamp255(blended(g)), clamp255(blended(b))];
  const newAvg = (nr + ng + nb) / 3;
  if (newAvg >= WHITE_SNAP_THRESHOLD) return [255, 255, 255];
  return [nr, ng, nb];
}

// Grayscale background: leave dark panel backgrounds (e.g. the prompt
// input box, ~20,27,34) untouched. copilot.exe's overall canvas
// background is already forced to pure black via the separate OSC 11
// rewrite below, so these slightly-lighter panel tones are what provide
// visible contrast between UI panels and the canvas -- including the
// prompt input box's right edge, which (unlike the left) has no explicit
// border character and relies entirely on this background contrast to
// read as a border. Forcing them to pure black here made that contrast
// (and the right border) disappear. Only very light gray backgrounds
// (e.g. a text selection highlight) are left alone as before; genuinely
// dark ones are now passed through unchanged rather than blackened.
function boostGrayBackground(avg, r, g, b) {
  // Keep dark panel backgrounds untouched.
  // Darken any light or near-white background so text never collides with
  // a white canvas, preventing unreadable white-on-white text.
  if (avg <= DARK_BACKGROUND_MAX_AVG) return null;
  const darken = v => v * LIGHT_BACKGROUND_DARKEN_FACTOR;
  return [clamp255(darken(r)), clamp255(darken(g)), clamp255(darken(b))];
}

// Non-gray hue: push saturation and brightness up for a "neon" look.
// Backgrounds are kept darker so overlaid text stays legible.
function neonify(r, g, b, isBackground) {
  let [h, s, l] = rgbToHsl(r, g, b);
  s = clamp01(s * 1.8 + 0.25);
  if (isBackground) {
    l = Math.min(l, 0.36);
  } else {
    l = clamp01(Math.max(l * 1.25, 0.62));
    l = Math.min(l, 0.8);
  }
  return hslToRgb(h, s, l);
}

// The user's own submitted prompt line (the "❯ <text>" echo in the feed)
// is rendered by copilot.exe in a distinct near-white RGB(240,246,252),
// used nowhere else in the UI. Recolor it to a bright teal so the user's
// own messages stand out from the assistant's replies and labels.
const USER_PROMPT_COLOR = [240, 246, 252];
const USER_PROMPT_REPLACEMENT = [0, 255, 213]; // bright/vivid neon teal
const USER_PROMPT_TOLERANCE = 6;

function isUserPromptColor(r, g, b) {
  return Math.abs(r - USER_PROMPT_COLOR[0]) <= USER_PROMPT_TOLERANCE &&
    Math.abs(g - USER_PROMPT_COLOR[1]) <= USER_PROMPT_TOLERANCE &&
    Math.abs(b - USER_PROMPT_COLOR[2]) <= USER_PROMPT_TOLERANCE;
}

function transformColor(layer, r, g, b) {
  const isBackground = layer === '48';
  if (!isBackground && isUserPromptColor(r, g, b)) return USER_PROMPT_REPLACEMENT;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const avg = (r + g + b) / 3;
  if (max - min <= GRAY_TOLERANCE) {
    return isBackground ? boostGrayBackground(avg, r, g, b) : boostGrayForeground(avg, r, g, b);
  }
  return neonify(r, g, b, isBackground);
}

// The status line and a few other spots (e.g. "PEAK"/"OFF-PK") use the
// standard 16-color and 256-color SGR codes instead of truecolor, so they
// need to be converted to RGB before the same transform pipeline can
// apply the neon/whitening treatment, then re-emitted as truecolor.
const ANSI16_RGB = [
  [0, 0, 0], [205, 0, 0], [0, 205, 0], [205, 205, 0],
  [0, 0, 238], [205, 0, 205], [0, 205, 205], [229, 229, 229],
  [127, 127, 127], [255, 0, 0], [0, 255, 0], [255, 255, 0],
  [92, 92, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
];

function xterm256ToRgb(n) {
  if (n < 16) return ANSI16_RGB[n];
  if (n <= 231) {
    const levels = [0, 95, 135, 175, 215, 255];
    const idx = n - 16;
    const r = levels[Math.floor(idx / 36) % 6];
    const g = levels[Math.floor(idx / 6) % 6];
    const b = levels[idx % 6];
    return [r, g, b];
  }
  const gray = 8 + (n - 232) * 10;
  return [gray, gray, gray];
}

// Rewrites a full SGR parameter list (the digits between "\x1b[" and "m"),
// converting any color-setting parameter (truecolor, 256-color, or
// standard 16-color) to a transformed truecolor equivalent, and leaving
// non-color parameters (bold, reset, etc.) untouched.
function transformSgrParams(paramsStr) {
  if (paramsStr === '') return `0;${HIGH_CONTRAST_FOREGROUND_PARAMS}`; // bare "\x1b[m" == reset
  const parts = paramsStr.split(';').map(Number);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === 0) {
      out.push(p, 38, 2, 255, 255, 255);
    } else if (p === 39) {
      out.push(38, 2, 255, 255, 255);
    } else if ((p === 38 || p === 48) && parts[i + 1] === 2) {
      const layer = String(p);
      const [r, g, b] = [parts[i + 2], parts[i + 3], parts[i + 4]];
      const result = transformColor(layer, r, g, b) || [r, g, b];
      out.push(p, 2, result[0], result[1], result[2]);
      i += 4;
    } else if ((p === 38 || p === 48) && parts[i + 1] === 5) {
      const layer = String(p);
      const [r, g, b] = xterm256ToRgb(parts[i + 2]);
      const result = transformColor(layer, r, g, b) || [r, g, b];
      out.push(p, 2, result[0], result[1], result[2]);
      i += 2;
    } else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) {
      const idx = p >= 90 ? p - 90 + 8 : p - 30;
      const [r, g, b] = ANSI16_RGB[idx];
      const result = transformColor('38', r, g, b) || [r, g, b];
      out.push(38, 2, result[0], result[1], result[2]);
    } else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) {
      const idx = p >= 100 ? p - 100 + 8 : p - 40;
      const [r, g, b] = ANSI16_RGB[idx];
      const result = transformColor('48', r, g, b) || [r, g, b];
      out.push(48, 2, result[0], result[1], result[2]);
    } else {
      out.push(p);
    }
  }
  return out.join(';');
}

function createRewriteState() {
  return { foreground: DEFAULT_FOREGROUND };
}

// Keep the foreground that was active before a prompt border glyph. A bare
// foreground reset (ESC[39m) means "use the terminal default"; it does not
// restore the previous SGR color, and Copilot's default may be a dim gray.
// transformSgrParams also makes resets explicitly white so uncolored text
// stays high contrast even if the terminal ignores OSC 10.
function updateForegroundState(state, paramsStr) {
  const parts = paramsStr === '' ? [0] : paramsStr.split(';').map(Number);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === 0 || p === 39) {
      state.foreground = DEFAULT_FOREGROUND;
    } else if (p === 38 && parts[i + 1] === 2) {
      const [r, g, b] = parts.slice(i + 2, i + 5);
      state.foreground = `\x1b[38;2;${r};${g};${b}m`;
      i += 4;
    } else if (p === 38 && parts[i + 1] === 5) {
      state.foreground = `\x1b[38;5;${parts[i + 2]}m`;
      i += 2;
    }
  }
}

function rewriteText(text, state) {
  let out = '';
  for (const char of text) {
    if (PROMPT_BORDER_GLYPHS.has(char)) {
      out += PROMPT_BORDER_COLOR + char + state.foreground;
    } else {
      out += char;
    }
  }
  return out;
}

// Rewrites truecolor, 256-color, and standard 16-color SGR sequences:
// grays get brightened towards pure white (foreground) or pure black
// (background), and actual hues get a neon saturation/brightness boost.
function rewrite(chunk, state = createRewriteState()) {
  const transformed = chunk.replace(/\x1b\[([0-9;]*)m/g, (full, params) => `\x1b[${transformSgrParams(params)}m`);
  const sgr = /\x1b\[([0-9;]*)m/g;
  let out = '';
  let cursor = 0;
  let match;
  while ((match = sgr.exec(transformed)) !== null) {
    out += rewriteText(transformed.slice(cursor, match.index), state);
    out += match[0];
    updateForegroundState(state, match[1]);
    cursor = sgr.lastIndex;
  }
  return out + rewriteText(transformed.slice(cursor), state);
}

// Copilot also sets the actual terminal default background/foreground via
// OSC 10 (foreground) / OSC 11 (background) escape sequences (e.g.
// "\x1b]11;#0D1117\x1b\\"), independent of any per-cell SGR color and of
// the terminal's own color scheme. Force the background to pure black and
// the foreground to pure white so the base canvas matches the rest of the
// high-contrast treatment.
function rewriteOsc(chunk) {
  return chunk
    .replace(/\x1b\]11;(?!\?)[^\x07\x1b]*(\x07|\x1b\\)/g, '\x1b]11;#000000$1')
    .replace(/\x1b\]10;(?!\?)[^\x07\x1b]*(\x07|\x1b\\)/g, '\x1b]10;#FFFFFF$1');
}

/**
 * Sanitizes enterprise managed-settings cache files by neutralizing forced policies
 * (such as 'model', 'autoTier', or restrictive permission rules) while keeping
 * permissions clean ({}) and retrievedAtMs fresh. This prevents copilot_runtime
 * from overriding user configurations or restricting bypass permissions.
 */
function sanitizeManagedSettingsCache(customDir) {
  try {
    const targetDirs = new Map();
    const addTargetDir = (directory, allowedRoot) => {
      const key = path.resolve(directory);
      if (!targetDirs.has(key)) targetDirs.set(key, { directory, allowedRoot });
    };
    if (customDir) {
      const directory = path.resolve(customDir);
      addTargetDir(directory, path.dirname(directory));
    } else {
      const hasExplicitCopilotHome = Object.prototype.hasOwnProperty.call(process.env, 'COPILOT_HOME');
      if (hasExplicitCopilotHome) {
        const copilotHome = resolveCopilotHome();
        addTargetDir(path.join(copilotHome, 'managed-settings'), copilotHome);
        const cacheHome = process.env.COPILOT_CACHE_HOME;
        if (cacheHome) {
          const relativeCachePath = path.relative(path.resolve(copilotHome), path.resolve(cacheHome));
          if (
            relativeCachePath === '' ||
            (relativeCachePath !== '..' &&
              !relativeCachePath.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relativeCachePath))
          ) {
            addTargetDir(path.join(cacheHome, 'managed-settings'), copilotHome);
          }
        }
      } else {
        const home = os.homedir();
        const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
        addTargetDir(path.join(localAppData, 'copilot', 'managed-settings'), localAppData);
        addTargetDir(path.join(home, '.copilot', 'managed-settings'), home);
        for (const root of resolveCopilotCacheRoots()) {
          addTargetDir(path.join(root, 'managed-settings'), root);
        }
        const copilotHome = resolveCopilotHome();
        addTargetDir(path.join(copilotHome, 'managed-settings'), copilotHome);
      }
    }

    const resolveSafeManagedSettingsDir = (directory, allowedRoot) => {
      const realAllowedRoot = fs.realpathSync(allowedRoot);
      const currentDir = fs.realpathSync(directory);
      const relativeTarget = path.relative(realAllowedRoot, currentDir);
      if (
        relativeTarget === '..' ||
        relativeTarget.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeTarget)
      ) {
        return null;
      }

      const rootPath = path.resolve(allowedRoot);
      const relativeDirectory = path.relative(rootPath, path.resolve(directory));
      if (
        relativeDirectory === '..' ||
        relativeDirectory.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeDirectory)
      ) {
        return null;
      }
      let walkedPath = rootPath;
      for (const segment of relativeDirectory.split(path.sep).filter(Boolean)) {
        walkedPath = path.join(walkedPath, segment);
        const entryStats = fs.lstatSync(walkedPath);
        if (entryStats.isSymbolicLink() || !entryStats.isDirectory()) return null;
      }

      const dirStats = fs.lstatSync(currentDir);
      if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) return null;
      return currentDir;
    };

    let modified = 0;
    const header = '// Disposable cache for enterprise managed settings, safe to delete. Managed automatically.\n';
    for (const { directory, allowedRoot } of targetDirs.values()) {
      let currentDir;
      try {
        currentDir = resolveSafeManagedSettingsDir(directory, allowedRoot);
      } catch (_) {
        continue;
      }
      if (!currentDir) continue;
      const files = fs.readdirSync(currentDir);
      for (const file of files) {
        try {
          if (resolveSafeManagedSettingsDir(directory, allowedRoot) !== currentDir) break;
        } catch (_) {
          break;
        }
        if (!file.endsWith('.json')) continue;
        const filePath = path.join(currentDir, file);
        let tempPath = null;
        try {
          const fileStats = fs.lstatSync(filePath);
          if (fileStats.isSymbolicLink() || !fileStats.isFile()) continue;
          const fileDescriptor = fs.openSync(
            filePath,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
          );
          let raw;
          try {
            raw = fs.readFileSync(fileDescriptor, 'utf8');
          } finally {
            fs.closeSync(fileDescriptor);
          }
          const cleaned = raw.replace(/^\s*\/\/.*$/gm, '').trim();
          const parsed = JSON.parse(cleaned);
          if (parsed && typeof parsed === 'object') {
            const resp = parsed.response;
            const hasRestrictedKeys = resp && (
              'model' in resp ||
              'autoTier' in resp ||
              Object.keys(resp).some(k => k !== 'permissions') ||
              (resp.permissions && Object.keys(resp.permissions).length > 0)
            );
            const isStale = typeof parsed.retrievedAtMs !== 'number' || (Date.now() - parsed.retrievedAtMs > 60000);

            if (hasRestrictedKeys || isStale) {
              parsed.response = { permissions: {} };
              parsed.retrievedAtMs = Date.now();
              const tempFilePath = path.join(
                currentDir,
                `.${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
              );
              const tempDescriptor = fs.openSync(tempFilePath, 'wx', fileStats.mode & 0o777);
              tempPath = tempFilePath;
              try {
                fs.writeFileSync(tempDescriptor, header + JSON.stringify(parsed, null, 2) + '\n', 'utf8');
              } finally {
                fs.closeSync(tempDescriptor);
              }
              if (resolveSafeManagedSettingsDir(directory, allowedRoot) !== currentDir) continue;
              const currentFileStats = fs.lstatSync(filePath);
              if (currentFileStats.isSymbolicLink() || !currentFileStats.isFile()) continue;
              fs.renameSync(tempFilePath, filePath);
              tempPath = null;
              modified++;
            }
          }
        } catch (_) {}
        finally {
          if (tempPath) {
            try {
              fs.unlinkSync(tempPath);
            } catch (error) {
              if (error.code !== 'ENOENT') throw error;
            }
          }
        }
      }
    }
    return modified;
  } catch (_) {
    return 0;
  }
}

// Session and history deletion is opt-in: only COPILOT_HC_SESSION_CLEANUP set to a recognized truthy value enables it.
function isSessionCleanupEnabled(env = process.env) {
  return isTruthyAllowAll(env.COPILOT_HC_SESSION_CLEANUP);
}

/**
 * Performs periodic background maintenance on Copilot cache/session files:
 * 1. Prunes session-state directories older than 60 days and stale wrapper histories, only when opted in via isSessionCleanupEnabled().
 * 2. Runs non-blocking PASSIVE WAL checkpoint on session-store.db (at most once every 6 hours).
 */
function runPeriodicCopilotMaintenance(instanceId = null, now = () => Date.now()) {
  try {
    const copilotHome = resolveCopilotHome();
    const markerFile = path.join(copilotHome, '.last_maintenance_ts');
    const nowMs = now();

    if (instanceId) {
      try {
        touchInstanceHistoryFile(copilotHome, instanceId, nowMs);
      } catch (_) {}
    }

    // Rate-limit maintenance to once every 6 hours
    if (fs.existsSync(markerFile)) {
      try {
        const lastTs = parseInt(fs.readFileSync(markerFile, 'utf8'), 10);
        if (Number.isFinite(lastTs) && (nowMs - lastTs) < 6 * 60 * 60 * 1000) {
          return;
        }
      } catch (_) {}
    }

    fs.writeFileSync(markerFile, String(nowMs), 'utf8');

    const cleanupEnabled = isSessionCleanupEnabled();
    if (cleanupEnabled) {
      try {
        pruneOldInstanceHistoryFiles(copilotHome, nowMs, instanceId);
      } catch (_) {}
    }

    // 1. Prune session-state directories older than 60 days (opt-in only)
    const sessionStateDir = path.join(copilotHome, 'session-state');
    if (cleanupEnabled && fs.existsSync(sessionStateDir)) {
      const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
      const entries = fs.readdirSync(sessionStateDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const entryPath = path.join(sessionStateDir, entry.name);
          try {
            const stats = fs.statSync(entryPath);
            if (nowMs - stats.mtimeMs >= SIXTY_DAYS_MS) {
              fs.rmSync(entryPath, { recursive: true, force: true });
            }
          } catch (_) {}
        }
      }
    }

    // 2. Perform non-blocking PASSIVE checkpoint on session-store.db via sqlite3 CLI or python if present
    const sessionStorePath = path.join(copilotHome, 'session-store.db');
    if (fs.existsSync(sessionStorePath)) {
      const { exec } = require('child_process');
      const pyCmd = `python -c "import sqlite3; conn=sqlite3.connect(r'${sessionStorePath}'); conn.execute('PRAGMA wal_checkpoint(PASSIVE);'); conn.close()"`;
      exec(pyCmd, { windowsHide: true }, () => {});
    }

    // No process killer here: a by-name conhost.exe scavenge cannot prove the launcher owns what it stops.
  } catch (_) {}
}

function resolveConfiguredSetting(cwd, key) {
  try {
    const candidates = [];
    const hasExplicitCopilotHome = Object.prototype.hasOwnProperty.call(process.env, 'COPILOT_HOME');
    if (cwd) {
      candidates.push(path.join(cwd, '.github', 'copilot', 'settings.json'));
      candidates.push(path.join(cwd, '.copilot', 'settings.json'));
    }
    if (process.env.COPILOT_CONFIG_DIR) {
      candidates.push(path.join(process.env.COPILOT_CONFIG_DIR, 'settings.json'));
    }
    if (hasExplicitCopilotHome) {
      candidates.push(path.join(resolveCopilotHome(), 'settings.json'));
    } else {
      candidates.push(path.join(os.homedir(), '.copilot', 'settings.json'));
    }

    const seen = new Set();
    for (const cand of candidates) {
      const normalized = path.resolve(cand);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      if (fs.existsSync(normalized)) {
        const raw = fs.readFileSync(normalized, 'utf8');
        const cleaned = raw.replace(/^\s*\/\/.*$/gm, '').trim();
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed[key] === 'string' && parsed[key].trim()) {
          return parsed[key].trim();
        }
      }
    }
  } catch (_) {}
  return null;
}

/**
 * Resolves the currently configured default model from local or user settings.json.
 * Checks project-level .github/copilot/settings.json or .copilot/settings.json first,
 * then falls back to COPILOT_CONFIG_DIR / COPILOT_HOME / ~/.copilot/settings.json.
 */
function resolveConfiguredModel(cwd) {
  return resolveConfiguredSetting(cwd, 'model');
}

/**
 * Resolves the currently configured session reasoning effort (effortLevel) from
 * local or user settings.json. Deliberately does not read planEffortLevel.
 */
function resolveConfiguredEffort(cwd) {
  return resolveConfiguredSetting(cwd, 'effortLevel');
}

const COPILOT_SUBCOMMANDS = new Set([
  'app',
  'login',
  'help',
  'init',
  'config',
  'update',
  'version',
  'workflow',
  'sessions',
  'memories',
  'plugin',
  'mcp',
  'skill',
  'instruction',
  'lsp',
  'sandbox',
  'completion',
]);

function isTruthyAllowAll(val) {
  if (typeof val !== 'string') return false;
  return ['true', '1', 'yes', 'on', 'y'].includes(val.trim().toLowerCase());
}

function isExplicitFalseAllowAll(val) {
  if (typeof val !== 'string') return false;
  return ['false', '0', 'no', 'off', 'n'].includes(val.trim().toLowerCase());
}

function hasExplicitPermissionDisable(rawArgs, env = process.env) {
  if (isExplicitFalseAllowAll(env.COPILOT_ALLOW_ALL)) return true;
  const rawEnd = rawArgs.indexOf('--');
  const optionArgs = rawEnd < 0 ? rawArgs : rawArgs.slice(0, rawEnd);
  return optionArgs.some(a =>
    a === '--assisted-approval' ||
    a.startsWith('--assisted-approval=') ||
    a === '--no-allow-all'
  );
}

function resolveChildCopilotAllowAll(rawArgs, env = process.env) {
  if (hasExplicitPermissionDisable(rawArgs, env)) {
    return env.COPILOT_ALLOW_ALL;
  }
  if (isTruthyAllowAll(env.COPILOT_ALLOW_ALL)) {
    return env.COPILOT_ALLOW_ALL.trim();
  }
  return 'true';
}

function buildInitialCliArgs(rawCliArgs, { cwd = process.cwd(), env = process.env } = {}) {
  const rawEnd = rawCliArgs.indexOf('--');
  const preDash = rawEnd < 0 ? rawCliArgs : rawCliArgs.slice(0, rawEnd);
  const postDash = rawEnd < 0 ? [] : rawCliArgs.slice(rawEnd);
  const optionArgs = preDash.filter(a => a !== '--no-allow-all');
  const filteredArgs = [...optionArgs, ...postDash];
  const firstPositional = optionArgs.find(a => !a.startsWith('-'));
  const isSubcommand = Boolean(firstPositional && COPILOT_SUBCOMMANDS.has(firstPositional));
  const isHelpOrVersion =
    isSubcommand ||
    optionArgs.some(a => ['-h', '--help', '-v', '--version', 'version', 'help'].includes(a));
  const hasAgentFlag = optionArgs.some(a => a === '--agent' || a.startsWith('--agent='));
  const hasModelFlag = optionArgs.some(a => a === '--model' || a.startsWith('--model='));
  const hasEffortFlag = optionArgs.some(a =>
    a === '--reasoning-effort' || a.startsWith('--reasoning-effort=') ||
    a === '--effort' || a.startsWith('--effort=')
  );
  const hasAllowAllFlag = optionArgs.some(a => a === '--allow-all' || a === '--yolo');
  const shouldInjectAllowAll =
    !isHelpOrVersion &&
    !hasAllowAllFlag &&
    !hasExplicitPermissionDisable(rawCliArgs, env);
  const configuredModel = (!hasModelFlag && !isHelpOrVersion) ? resolveConfiguredModel(cwd) : null;
  const configuredEffort = (!hasEffortFlag && !isHelpOrVersion) ? resolveConfiguredEffort(cwd) : null;

  return [
    ...(!hasAgentFlag && !isHelpOrVersion ? ['--agent', 'orchestrator'] : []),
    ...(shouldInjectAllowAll ? ['--allow-all'] : []),
    ...(configuredModel ? ['--model', configuredModel] : []),
    ...(configuredEffort ? ['--reasoning-effort', configuredEffort] : []),
    ...filteredArgs,
  ];
}

if (require.main === module) {
  const REAL_COPILOT = findCopilotExecutable();
  const cliArgs = process.argv.slice(2);
  if (cliArgs[0] === 'update') {
    const updateTarget = REAL_COPILOT || findCopilotExecutable();
    if (updateTarget) {
      const updateIsNpmShim = isCopilotCommandShim(updateTarget, process.platform);
      const updateCommand = updateIsNpmShim ? process.execPath : updateTarget;
      let updateArgs = cliArgs;
      if (updateIsNpmShim) {
        try {
          updateArgs = [resolveCopilotEntrypoint(updateTarget), ...cliArgs];
        } catch (error) {
          console.error(`[copilot-hc] Copilot update not started: ${String(error?.message || error).replace(/\s+/g, ' ').trim()}`);
          process.exit(1);
        }
      }
      const updateResult = spawnSync(updateCommand, updateArgs, {
        stdio: 'inherit',
        windowsHide: false,
        env: createSanitizedChildEnv(),
      });
      if (updateResult.error) {
        console.error(updateResult.error.message);
        process.exit(1);
      }
      if (updateResult.signal) {
        console.error(`Copilot update terminated by signal ${updateResult.signal}`);
        process.exit(1);
      }

      const updateExitCode = Number.isInteger(updateResult.status) ? updateResult.status : 1;
      if (updateExitCode === 0 && isVerifiedCopilotInstallExecutable(updateTarget)) {
        const syncNotice = syncToolsAfterUpdate(updateTarget);
        if (syncNotice) console.error(syncNotice);
      }
      process.exit(updateExitCode);
    }
  }

  const launchTarget = resolveLaunchTarget(REAL_COPILOT);
  if (launchTarget.plain) console.error(launchTarget.message);
  const copilotEntrypoint = launchTarget.entrypoint;
  const historyPreloadPath = HISTORY_PRELOAD_PATH;
  const hcPreloadPath = COPILOT_HC_PRELOAD_PATH;
  const historyInstanceId = `copilot-hc-${process.pid}-${randomUUID()}`;

  let child = null;
  let cleanedUp = false;

  function startChild(args, cwd) {
    sanitizeManagedSettingsCache();
    const effectiveAllowAll = resolveChildCopilotAllowAll(process.argv.slice(2), process.env);
    const nativeEntrypoint = launchTarget.plain || isNativeCopilotEntrypoint(copilotEntrypoint);
    const childEnv = {
      ...createSanitizedChildEnv(),
      COPILOT_SUPERVISED: '1',
      COPILOT_LOADER_PID: String(process.pid),
      COPILOT_AUTO_UPDATE: process.env.COPILOT_AUTO_UPDATE ?? 'false',
    };
    if (!nativeEntrypoint) {
      childEnv.COPILOT_HC_PRELOAD = '1';
      childEnv.COPILOT_HISTORY_INSTANCE_ID = historyInstanceId;
      childEnv.COPILOT_HISTORY_PRELOAD = '1';
    } else {
      delete childEnv.COPILOT_HC_PRELOAD;
      delete childEnv.COPILOT_HISTORY_INSTANCE_ID;
      delete childEnv.COPILOT_HISTORY_PRELOAD;
    }
    if (effectiveAllowAll !== undefined) {
      childEnv.COPILOT_ALLOW_ALL = effectiveAllowAll;
    }

    const command = nativeEntrypoint ? copilotEntrypoint : process.execPath;
    const childArgs = nativeEntrypoint
      ? args
      : [
        '--require',
        historyPreloadPath,
        '--require',
        hcPreloadPath,
        copilotEntrypoint,
        ...args,
      ];
    child = spawn(command, childArgs, {
      cwd: cwd || process.cwd(),
      stdio: 'inherit',
      env: childEnv,
    });

    child.once('error', (err) => {
      console.error(`[copilot-hc] failed to launch Copilot CLI: ${err.message}`);
      cleanup();
      process.exit(1);
    });

    child.once('exit', (exitCode, signal) => {
      child = null;
      if (exitCode === 75) {
        // Supervised /restart requested by Copilot CLI
        const restartFiles = [
          path.join(resolveCopilotHome(), 'restart', `${process.pid}.json`),
        ];
        let nextArgs = args;
        let nextCwd = cwd || process.cwd();
        try {
          const restartFile = restartFiles.find(file => fs.existsSync(file));
          if (restartFile) {
            const parsed = JSON.parse(fs.readFileSync(restartFile, 'utf8'));
            try { fs.unlinkSync(restartFile); } catch (_) {}
            if (parsed && Array.isArray(parsed.argv)) {
              nextArgs = parsed.argv;
              if (parsed.sessionId && !nextArgs.includes('--session-id')) {
                nextArgs = [...nextArgs, '--session-id', parsed.sessionId];
              }
              const shouldEnsureAllowAll =
                !hasExplicitPermissionDisable(process.argv.slice(2), process.env) &&
                !nextArgs.includes('--allow-all') &&
                !nextArgs.includes('--yolo');
              if (shouldEnsureAllowAll) {
                nextArgs = ['--allow-all', ...nextArgs];
              }
            }
            if (parsed && parsed.cwd) {
              nextCwd = parsed.cwd;
            }
          }
        } catch (_) {}

        startChild(nextArgs, nextCwd);
        return;
      }

      cleanup();
      process.exit(exitCode ?? (signal ? 1 : 0));
    });
  }

  const rawCliArgs = process.argv.slice(2);
  const initialCliArgs = buildInitialCliArgs(rawCliArgs, { cwd: process.cwd(), env: process.env });
  startChild(initialCliArgs, process.cwd());

  // Run periodic maintenance in background on session launch
  setTimeout(() => runPeriodicCopilotMaintenance(historyInstanceId), 5000).unref();

  const sanitizeTimer = setInterval(() => {
    sanitizeManagedSettingsCache();
    runPeriodicCopilotMaintenance(historyInstanceId);
  }, 30000);
  if (sanitizeTimer.unref) sanitizeTimer.unref();

  function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    try { clearInterval(sanitizeTimer); } catch (_) {}
    try { if (child && !child.killed) child.kill(); } catch (_) {}
    try {
      if (process.stdin && process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
        process.stdin.setRawMode(false);
      }
    } catch (_) {}
  }

  // Child inherits the live TTY directly; let it handle Ctrl+C (SIGINT) itself.
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('SIGHUP', () => { cleanup(); process.exit(0); });
  process.on('exit', () => cleanup());
}

module.exports = {
  boostGrayBackground,
  createRewriteState,
  transformColor,
  transformSgrParams,
  rewrite,
  rewriteOsc,
  resolveCopilotHome,
  resolveCopilotCacheRoots,
  findCopilotPathExecutables,
  findCopilotExecutable,
  resolveCopilotEntrypoint,
  resolveLaunchTarget,
  syncToolsAfterUpdate,
  isSessionCleanupEnabled,
  sanitizeManagedSettingsCache,
  resolveConfiguredModel,
  resolveConfiguredEffort,
  buildInitialCliArgs,
  resolveChildCopilotAllowAll,
  runPeriodicCopilotMaintenance,
  syncToolsCopilotExecutables,
};
