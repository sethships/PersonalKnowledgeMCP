# Automatic Index Updates

`pk-mcp auto-update` keeps indexes current without manual steps. It checks every registered
repository on a fixed period and runs the normal incremental update for those with new commits. It
does not matter who or what merged the change.

## Quick Start

Build the CLI first (`bun run build`). `pk-mcp` is available after `bun link`; without it, use
`bun run cli` instead.

1. Set the period in `.env`:

   ```bash
   AUTO_UPDATE_INTERVAL_MINUTES=15
   ```

2. Start the checker from the project directory, and leave it running:

   ```bash
   pk-mcp auto-update
   ```

3. See the result of the last check at any time:

   ```bash
   pk-mcp status
   ```

To keep it running across logins and reboots, see [Keeping It Running](#keeping-it-running).

## The Period Setting

| Value of `AUTO_UPDATE_INTERVAL_MINUTES` | Effect |
|-----------------------------------------|--------|
| unset, empty or `0` | Disabled. The command says so and exits with code 0. |
| `1` to `35791` | Checks at start and then once per period, in whole minutes. |
| anything else | Rejected with an error message and exit code 1. |

The value is read at start. Restart the command after changing it, or after changing a token.

## What a Check Does

For each repository, one after another:

1. Read the current commit of the [followed branch](#which-branch-is-followed). For a repository
   registered by URL, this is the tip of that branch on the remote, read with one `git ls-remote`. For a
   [local checkout](#local-checkouts-local-git), it is the checkout's `HEAD`. Nothing is downloaded.
2. If that commit is already indexed, stop. No update starts and nothing is embedded.
3. Otherwise run the same incremental update as `pk-mcp update <repository>`.

The checker never uses `--force`, repair or reset. If an update is refused (for example after a force
push, or because too many files changed), the reason is recorded, and it is tried again at the next
check. Follow the reason shown by `pk-mcp status` to resolve it. Two failures are not tried again: files
that failed in an otherwise successful update, and updates that set the status to `error`. See
[Outcomes](#outcomes) for both.

### Which Branch Is Followed

| Repository | Followed branch |
|------------|-----------------|
| Registered by URL | The branch it was registered with (`pk-mcp index <url> --branch`, otherwise the remote's default branch). |
| Local checkout | The default branch: the one `origin/HEAD` points at, or `main` or `master` if that is not set. |

To follow another branch, set it for the repository. The choice is stored with the repository, survives
restarts and re-indexing, and applies from the next check:

```bash
pk-mcp auto-update-branch my-app develop   # follow develop
pk-mcp auto-update-branch my-app --clear   # follow the default branch again
```

`pk-mcp status` shows the followed branch of each repository. The choice applies to automatic updates only.
`pk-mcp update` and the MCP update tool work as before: a repository registered by URL is updated to the
branch it was registered with, and the next check then moves the index back to the chosen branch.

Only one checker runs per data directory. A second one stops with an error. The operating system
releases the lock when the process ends, including after a crash. Run the checker on the host that
owns the data directory: the lock typically does not work across network shares, or between a
container and its host.

### Outcomes

| Outcome | Meaning |
|---------|---------|
| `updated` | New commits were indexed. If errors are shown, some files are missing or outdated and are not retried: see below. |
| `current` | Nothing new. |
| `skipped` | Not checked. The reason is shown. |
| `failed` | The check or the update failed. The reason is shown, and the other repositories still run. |

If an `updated` repository shows errors, fix the cause first. The message stays visible as the last error
until a newer one replaces it.

- **File errors:** run `pk-mcp repair <repository>` to add missing files. If a file is still outdated,
  run `pk-mcp update <repository> --force`.
- **Graph errors:** run `pk-mcp graph populate <repository> --force`. Search is not affected.

Repositories are skipped when:

- **An update is in progress.** The checker does not take over a running or interrupted update. If no
  update is running, recover with `pk-mcp reset-update <repository> --recover`. It resumes the update, or
  runs a full re-index if it cannot resume. Without `--recover` the command only clears the flag and sets
  the status to `error`, and the repository stays skipped until `pk-mcp update <repository> --force`.
- **The status is not `ready`.** An update in which most or all files fail sets the status to `error`.
  Fix the cause, then run `pk-mcp update <repository> --force`.
- **A local checkout is not on the followed branch,** or has a detached `HEAD`. The index stays at the last
  indexed commit until the checkout is back on that branch.
- **The source is `local-folder`.** Folders have no commits to compare. Use the file watcher or
  `pk-mcp update` for them.

`pk-mcp status` also shows the most recent error and warns when no check has finished for two
periods. `pk-mcp status --json` has the same data under `autoUpdate`. The record is stored as
`auto-update-status.json` in the data directory.

## Local Checkouts (`local-git`)

A repository registered by path (`pk-mcp index <path>`) is your own working checkout. While it
is on the [followed branch](#which-branch-is-followed) and `HEAD` differs from the indexed commit, the next
check updates the index. This is a local, read-only comparison. The checker does not contact the remote, fetch, pull, switch
branches or change files.

- Commits that exist only on the remote are **not** indexed or reported. They are picked up after you
  pull.
- While you work on another branch, the repository is skipped and the index does not change. A manual
  `pk-mcp update` still indexes whatever is checked out.
- Uncommitted edits do not start an update. But an update reads the files as they are on disk, so
  uncommitted edits to files changed by the new commits are indexed too. They typically stay in the index
  until a later commit changes those files.

If the index should follow the remote branch instead, you can register the repository by URL. The tool
then keeps its own clone under `CLONE_PATH` and your checkout is not involved. This is a manual step and
runs a full index:

```bash
# 1. Index the remote under a new name
pk-mcp index https://github.com/user/my-app.git --name my-app-remote

# 2. Check that searches return what you expect
pk-mcp search "some known function" --repo my-app-remote

# 3. Remove the old registration. Do not add --delete-files.
pk-mcp remove my-app
```

Private repositories need `GITHUB_PAT` (or `GIT_PAT` for other hosts) in `.env`. Checking a repository
with a token needs git 2.31 or later. With an older git the check fails and says so.

## Keeping It Running

The command exits with an error when it cannot reach ChromaDB, or the graph database if one is
configured, at start. Each setup below then starts it again. Replace
`/path/to/PersonalKnowledgeMCP` with your installation. It must be the working directory, because `.env`
and the default data paths are relative to it. Run `bun run build` first.

Also adjust the path to `bun` if yours differs (`which bun`, or `(Get-Command bun).Source` in PowerShell).
On Linux and macOS, services typically get a shorter `PATH` than your shell. `git` must be on it, and
`dotnet` too if you use the code graph with C#. If one is missing, set `PATH` with `Environment=PATH=...`
(systemd) or the `EnvironmentVariables` key (launchd). Keep tokens in `.env`, not in these files.

Stop the checker with Ctrl+C or, on Linux and macOS, SIGTERM. A running update then finishes before the
process exits. Send the signal once: a second one kills the process. A hard kill, or a reboot during a
long update, can leave a repository marked as in progress. It is then skipped until you run
`pk-mcp reset-update <repository> --recover`.

### Windows (Task Scheduler)

Run in PowerShell:

```powershell
$action = New-ScheduledTaskAction -Execute "$env:USERPROFILE\.bun\bin\bun.exe" `
  -Argument "dist/cli.js auto-update" -WorkingDirectory "C:\path\to\PersonalKnowledgeMCP"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) `
  -RepetitionInterval (New-TimeSpan -Minutes 10)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "pk-mcp auto-update" `
  -Action $action -Trigger $trigger -Settings $settings
```

The 10 minute repetition only starts the command when it is not running. It is not the check period.
The task runs while you are logged in and shows a console window.

To stop it, disable the task first, or it starts again within 10 minutes. Then press Ctrl+C in its window:

```powershell
Disable-ScheduledTask -TaskName "pk-mcp auto-update"
```

To start it again, for example after a setting or token change, run `Enable-ScheduledTask` with the same
name.

Treat closing the window, logging off, and ending the task from Task Scheduler as hard kills. You can hide
the window with "Run whether user is logged on or not" in the task's properties, but Ctrl+C is then not
available. In that case disable the task, wait until `pk-mcp status` shows a check that has just finished,
and then end the task. The next check typically starts one period after the previous one started.

### Linux (systemd user unit)

Create `~/.config/systemd/user/pk-mcp-auto-update.service`:

```ini
[Unit]
Description=Personal Knowledge MCP automatic index updates

[Service]
WorkingDirectory=/path/to/PersonalKnowledgeMCP
ExecStart=%h/.bun/bin/bun dist/cli.js auto-update
Restart=on-failure
RestartSec=60
# Signal only the main process and give a running update time to finish
KillMode=mixed
TimeoutStopSec=15min

[Install]
WantedBy=default.target
```

Then enable it. `enable-linger` keeps it running while you are logged out.

```bash
systemctl --user daemon-reload
systemctl --user enable --now pk-mcp-auto-update
loginctl enable-linger "$USER"
journalctl --user -u pk-mcp-auto-update              # output
systemctl --user restart pk-mcp-auto-update          # after a setting or token change
systemctl --user disable --now pk-mcp-auto-update    # stop and keep it stopped
```

The 15 minutes in the unit apply to these commands. At shutdown the system typically waits for a shorter
time, so a reboot can still interrupt a long update.

### macOS (launchd)

Create `~/Library/LaunchAgents/pk-mcp.auto-update.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>pk-mcp.auto-update</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/you/.bun/bin/bun</string>
    <string>dist/cli.js</string>
    <string>auto-update</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/path/to/PersonalKnowledgeMCP</string>
  <key>RunAtLoad</key>
  <true/>
  <!-- Restart after errors, not after a normal exit (disabled or stopped) -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <!-- Seconds a running update gets to finish on stop -->
  <key>ExitTimeOut</key>
  <integer>900</integer>
  <!-- launchd does not expand ~ -->
  <key>StandardOutPath</key>
  <string>/Users/you/Library/Logs/pk-mcp-auto-update.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/Library/Logs/pk-mcp-auto-update.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/pk-mcp.auto-update.plist
launchctl bootout gui/$(id -u)/pk-mcp.auto-update    # stop; run bootstrap again to start
```

After a setting or token change, run `bootout` and then `bootstrap`. A macOS shutdown can cut the wait for
a running update short.

## Related Documentation

- [CLI Commands Reference](cli-commands-reference.md)
- [Configuration Reference](configuration-reference.md)
- [Troubleshooting Guide](troubleshooting.md)
