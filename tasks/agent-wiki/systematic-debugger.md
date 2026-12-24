# Systematic debugger notes

## 2026-09-14 — Copilot border SGR state leak

Copilot's prompt border glyph rewrite must restore the foreground that was
active before the glyph. `ESC[39m` restores the terminal default, which may be
dim gray and is not equivalent to restoring the previous explicit SGR color.
The PTY stream is chunked, so foreground state must persist between calls to
the rewrite function. Evidence: the regression test in `copilot-hc.test.js`
reproduces the loss of contrast when the border and following text are split
across calls.

The weak border blend was also being applied to every dark-gray foreground,
not just border glyphs: RGB(20,27,34) became only RGB(72,77,83). Keep the
subdued border color in the glyph-specific rewrite and apply the normal bright
foreground transform to ordinary text. Foreground resets (`39`, `0`, and
bare resets) should be emitted as explicit white because terminal-default
color handling is not reliable for this wrapper.

## 2026-11-04 — Native mention persistence needs filesystem integration coverage

On the installed Windows cli-native addon 1.0.106-9, an empty-ID mention
write succeeds in a fresh synthetic home but fails with Access denied
(os error 5) when `session-mention-history-state/` exists there. Creating
only that empty directory reproduced the failure; removing it made the
same write succeed. A nonempty-ID mention write creates that directory.
The equivalent command-history experiment succeeded with its directory
present. This establishes the directory-dependent native conflict, not
the addon's internal failing syscall. Map-only API stubs missed it.
Evidence: the native regression in `test/copilot-history-native.test.js`
failed on A's mention write before the namespace fix and passed A/B/C
plus A/B restarts afterward; synthetic homes were removed in both runs.
Unchanged native limitation: unrelated explicit-session mention writes
can still create the conflicting directory at the original global home.
Follow-up owner: repository maintainers, keep the opt-in actual-addon
regression in the Windows release verification gate.

## 2026-12-23: fixture and run constraints in copilot-hc tests

`touchInstanceHistoryFile` only re-times files that already exist (ENOENT
returns false). Fixtures must create the instance history file and owner
marker first, with an owner pid that has exited.

Run the suite with HOME, USERPROFILE and COPILOT_HOME pointing at a
throwaway folder outside the OS temp directory: the launcher refuses Temp
paths as untrusted, so a home inside Temp fails 17 unrelated tests.

## 2026-12-23: Copilot "Unsupported Copilot CLI layout" on 1.0.129 — reproduced only via a partial package directory

On this PC, the current WinGet install of Copilot 1.0.129 resolves cleanly: the
wrapper's discovery picks the WinGet target, `--version` parses 1.0.129, and the
entrypoint is `LOCALAPPDATA/copilot/pkg/win32-x64/1.0.129/cli-main.js`. Same
result under Git Bash and PowerShell environments. The earlier failure did not
reproduce. Cause not established.

The one reproduced path to that message: a `pkg/win32-x64/<version>` directory
with no entrypoint (throwaway LOCALAPPDATA, package.json only) produces "entrypoint
for version X not found" and plain fallback. Whether the earlier run hit a
half-extracted directory is an unverified hypothesis.

Observed side effect: running the real `copilot.exe --version` with a
LOCALAPPDATA pointing at an empty folder extracted the full package there. Probes
that execute the executable can write into a real cache when pointed at it.

Fixed: `resolveLaunchTarget` kept only the first line of the resolver error, which
dropped the searched roots and the expected path. The one-line message now carries
the whole reason. Regression test: "an incomplete Copilot package directory names
its searched root and expected path on one line".
