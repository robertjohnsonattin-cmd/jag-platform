# JAG Holdings - pull latest DB dumps + MinIO bucket mirrors from the Oracle VM
# down to this machine.
#
# The VM's own nightly backup scripts write everything under
# /opt/jag/backups/<today>/:
#   - backup-databases.sh      (02:00 UTC) -- 8 DB dumps, also uploaded to MinIO
#   - backup-minio-buckets.sh  (02:15 UTC) -- mirrors of the 5 file buckets
#   - backup-secrets.sh        (02:30 UTC) -- .env files + Keycloak realm
#                                              export, bundled as secrets.tar.gz
# All of this lives on the same Oracle instance, so a total instance loss
# takes it all out together. This script gives a third copy, off-instance
# entirely, on the local workstation -- then mirrors that local copy out to
# the E: drive (separate physical disk; OneDrive mirror removed 2026-12-09), so a
# single laptop-disk failure doesn't take out the off-instance copy too.
# Run daily via Windows Task Scheduler after all three VM backups have had
# time to complete.
#
# secrets.tar.gz is left as a compressed tar, not auto-extracted -- it holds
# every credential the platform runs on, so it should not sit around as
# loose plaintext .env files in this pull directory. Extract manually only
# when actually needed for a restore.
#
# Manual run:  powershell -File pull-backups.ps1

$ErrorActionPreference = "Stop"

$SshKey     = "$env:USERPROFILE\.ssh\jag_oracle2"
$VmHost     = "ubuntu@150.136.151.64"
$LocalRoot  = "$env:USERPROFILE\JAG-DB-Backups"
$RetainDays = 90
$LogFile    = "$LocalRoot\pull-backups.log"

# ConnectTimeout only bounds the initial handshake -- once a session is
# established, ssh/scp will otherwise wait forever for a reply, even if the
# connection has silently died (e.g. an idle NAT/firewall timeout mid-run).
# ServerAliveInterval+CountMax makes the client actively probe the connection
# and give up after ~45s of silence, so a dead session fails fast and this
# run can log a warning and move on instead of hanging indefinitely (found
# 2026-07-23 and 2026-07-25 -- both times the whole run hung with no timeout
# ever firing, once before any dumps pulled, once mid MinIO-mirror step).
$SshArgs = @(
    "-i", $SshKey,
    "-o", "ConnectTimeout=10",
    "-o", "BatchMode=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3"
)

# Mirror targets -- copied to after the local pull completes. Each is
# checked for availability at run time (E: may be unplugged) so a missing one just logs a
# warning instead of failing the whole run -- the local pull is the copy
# that matters most and must not be blocked by a missing mirror.
$Mirrors = @(
    # OneDrive mirror removed 2026-12-09 -- free 5 GB tier, backups are ~4.7 GB; user did not want backups in cloud storage.
    @{ Name = "E-Drive"; Root = "E:\JAG-DB-Backups";                        RequireParent = "E:\" }
)

function Log($msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
    Write-Output $line
    Add-Content -Path $LogFile -Value $line
}

# Hard time limits on every ssh/scp call. The keepalive options above were not
# enough: on 2026-12-10 a one-line `test -f` check over ssh hung from 11:59 for
# 8+ hours until it was killed by hand, and because the scheduled task skips a
# new run while one is still going (and only stops a run after 72 h), one hang
# can block several days of backups. Quick commands get 60 s; copies and the
# remote tar get longer. On timeout the process and its children (scp starts
# its own ssh) are killed, an ERROR is logged, and the run ends with exit 1.
$QuickTimeoutSec = 60
$TarTimeoutSec   = 600
$CopyTimeoutSec  = 1800
$script:timedOut = $false

# Quote one argument the way the Windows C runtime (ssh.exe, scp.exe) parses it.
function ConvertTo-NativeArg([string]$a) {
    if ($a -ne '' -and $a -notmatch '[\s"]') { return $a }
    $out = '"'; $bs = 0
    foreach ($ch in $a.ToCharArray()) {
        if ($ch -eq '\') { $bs++; continue }
        if ($ch -eq '"') { $out += ('\' * (2 * $bs + 1)) + '"' }
        else             { $out += ('\' * $bs) + $ch }
        $bs = 0
    }
    return $out + ('\' * (2 * $bs)) + '"'
}

# Run ssh/scp with a time limit. Returns @{ ExitCode; Output; TimedOut }.
# ExitCode is -1 on timeout. Output is stdout as one trimmed string ('' if none).
function Invoke-Remote([string]$Exe, [string[]]$ArgList, [int]$TimeoutSec, [string]$What) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe
    $psi.Arguments = ($ArgList | ForEach-Object { ConvertTo-NativeArg $_ }) -join ' '
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($TimeoutSec * 1000)) {
        # /T takes the child ssh that scp starts. Start-Process, not `& taskkill 2>&1`,
        # which throws under $ErrorActionPreference = "Stop" in Windows PowerShell 5.1.
        Start-Process -FilePath "taskkill.exe" -ArgumentList "/T /F /PID $($p.Id)" -WindowStyle Hidden -Wait
        $p.WaitForExit(10000) | Out-Null
        # Log writes to the output stream; send it to the host so it isn't returned.
        Log "ERROR: $What timed out after $TimeoutSec s - killed" | Write-Host
        $script:timedOut = $true
        return @{ ExitCode = -1; Output = ''; TimedOut = $true }
    }
    $p.WaitForExit()   # flush the async readers
    $stdout = "$($outTask.Result)".Trim()
    $stderr = "$($errTask.Result)".Trim()
    if ($p.ExitCode -ne 0 -and $stderr) {
        Log "  ${What}: $(($stderr -split "`r?`n")[0])" | Write-Host
    }
    return @{ ExitCode = $p.ExitCode; Output = $stdout; TimedOut = $false }
}
function Invoke-Ssh([string]$Cmd, [int]$TimeoutSec, [string]$What) {
    Invoke-Remote "ssh.exe" ($SshArgs + @($VmHost, $Cmd)) $TimeoutSec $What
}
function Invoke-Scp([string]$From, [string]$To, [int]$TimeoutSec, [string]$What) {
    Invoke-Remote "scp.exe" ($SshArgs + @("-q", $From, $To)) $TimeoutSec $What
}

if (-not (Test-Path $LocalRoot)) {
    New-Item -ItemType Directory -Path $LocalRoot -Force | Out-Null
}

Log "=== pull-backups start ==="

# Ask the VM directly which date-named backup dirs actually exist (VM runs on UTC,
# this workstation runs on local time -- don't guess date strings, query reality).
$listCmd = "ls -1 /opt/jag/backups/ 2>/dev/null | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' | sort -r | head -3"
$remoteDirs = @((Invoke-Ssh $listCmd $QuickTimeoutSec "listing backup dirs on the VM").Output -split "`r?`n" | Where-Object { $_.Trim() })

if (-not $remoteDirs) {
    Log "WARNING: could not list any date-named backup dirs on the VM - VM backup may not have run"
}

$pulled = 0
foreach ($dateDir in $remoteDirs) {
    $dateDir = $dateDir.Trim()
    if (-not $dateDir) { continue }

    $remotePath = "/opt/jag/backups/$dateDir"
    $localPath = Join-Path $LocalRoot $dateDir

    if (-not (Test-Path $localPath)) {
        New-Item -ItemType Directory -Path $localPath -Force | Out-Null
    }

    Log "Pulling $remotePath to $localPath"
    $remoteSpec = "${VmHost}:${remotePath}/*.dump"
    $r = Invoke-Scp $remoteSpec "$localPath\" $CopyTimeoutSec "scp of $dateDir dumps"
    if ($r.ExitCode -ne 0) {
        Log "WARNING: scp exited $($r.ExitCode) for $dateDir"
    } else {
        $pulled++
    }

    # MinIO bucket mirrors (jag-photos, jag-documents, etc.) live in a
    # minio-buckets/ subdir with many small files -- tar on the remote side
    # first rather than scp -r, which has silently stalled on directories
    # with hundreds of files in this project before (see CLAUDE.md deploy
    # notes on scp -r reliability).
    $remoteTar = "/tmp/minio-buckets-$dateDir.tar.gz"
    $checkCmd = "test -d '$remotePath/minio-buckets' && echo yes || echo no"
    $hasMinio = (Invoke-Ssh $checkCmd $QuickTimeoutSec "minio-buckets check for $dateDir").Output
    if ($hasMinio -eq "yes") {
        $tarCmd = "tar -czf '$remoteTar' -C '$remotePath' minio-buckets"
        $r = Invoke-Ssh $tarCmd $TarTimeoutSec "remote tar of minio-buckets for $dateDir"
        if ($r.ExitCode -eq 0) {
            $localTar = Join-Path $localPath "minio-buckets.tar.gz"
            $r = Invoke-Scp "${VmHost}:${remoteTar}" $localTar $CopyTimeoutSec "scp of minio-buckets tar for $dateDir"
            if ($r.ExitCode -eq 0) {
                # cd into the target dir and use a relative filename only --
                # both git-bash tar and Windows' native tar.exe misparse any
                # "C:\..." argument as a remote host:path tape spec, so side-
                # step colons entirely instead of relying on a flag. (Do NOT
                # add --force-local back here: git-bash tar accepts it but
                # Windows' native tar.exe -- which Task Scheduler's plain
                # `powershell` picks up ahead of git-bash's on PATH -- errors
                # out on it entirely, since the relative filename never
                # needed the flag in the first place.)
                Push-Location $localPath
                & tar -xzf "minio-buckets.tar.gz"
                Pop-Location
                Remove-Item $localTar -Force -ErrorAction SilentlyContinue
                Log "Pulled minio-buckets mirror for $dateDir"
            } else {
                Log "WARNING: scp of minio-buckets tar failed for $dateDir"
            }
            Invoke-Ssh "rm -f '$remoteTar'" $QuickTimeoutSec "removing remote minio tar for $dateDir" | Out-Null
        } else {
            Log "WARNING: remote tar of minio-buckets failed for $dateDir"
        }
    }

    # Secrets bundle (.env files + Keycloak realm export) -- single small
    # file already, plain scp is fine, no tar-then-scp needed.
    $checkSecretsCmd = "test -f '$remotePath/secrets.tar.gz' && echo yes || echo no"
    $hasSecrets = (Invoke-Ssh $checkSecretsCmd $QuickTimeoutSec "secrets.tar.gz check for $dateDir").Output
    if ($hasSecrets -eq "yes") {
        $r = Invoke-Scp "${VmHost}:${remotePath}/secrets.tar.gz" "$localPath\" $CopyTimeoutSec "scp of secrets.tar.gz for $dateDir"
        if ($r.ExitCode -eq 0) {
            Log "Pulled secrets.tar.gz for $dateDir"
        } else {
            Log "WARNING: scp of secrets.tar.gz failed for $dateDir"
        }
    }
}

if ($pulled -eq 0) {
    Log "WARNING: zero backup directories were successfully pulled this run"
}

# Back up the local SSH private keys used to reach the VM (jag_oracle,
# jag_oracle2). These live ONLY on this workstation -- they authenticate
# every deploy, every admin SSH session, everything -- and were never part
# of the VM-side secrets.tar.gz (that bundle only holds server-side .env
# files + the Keycloak realm export). Kept in a non-date-named subfolder so
# the retention prune below (which only matches yyyy-MM-dd dirs) never
# touches it -- keys don't rotate daily, so there's nothing to prune, just
# overwrite in place each run. Rides along on the existing E:
# mirror pass below since it lives under $LocalRoot.
$SshKeyBackupDir = Join-Path $LocalRoot "ssh-keys"
$SshKeyFiles = Get-ChildItem -Path "$env:USERPROFILE\.ssh" -Filter "jag_oracle*" -ErrorAction SilentlyContinue
if ($SshKeyFiles) {
    if (-not (Test-Path $SshKeyBackupDir)) {
        New-Item -ItemType Directory -Path $SshKeyBackupDir -Force | Out-Null
    }
    Copy-Item -Path $SshKeyFiles.FullName -Destination $SshKeyBackupDir -Force
    Log "Backed up $($SshKeyFiles.Count) SSH key file(s) (jag_oracle*) to $SshKeyBackupDir"
} else {
    Log "WARNING: no jag_oracle* SSH key files found in $env:USERPROFILE\.ssh - nothing to back up"
}

# Prune local copies older than RetainDays
$cutoff = (Get-Date).AddDays(-$RetainDays)
Get-ChildItem -Path $LocalRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    try {
        $dirDate = [datetime]::ParseExact($_.Name, "yyyy-MM-dd", $null)
        if ($dirDate -lt $cutoff) {
            Log "Pruning old local backup dir: $($_.Name)"
            Remove-Item -Path $_.FullName -Recurse -Force
        }
    } catch {
        # not a date-named dir, skip
    }
}


# Mirror the pruned local tree out to the E: drive. /MIR keeps each
# mirror an exact copy of $LocalRoot, including deletions from the
# retention prune above, so old backups don't pile up forever on the
# mirrors either. robocopy exit codes 0-7 are all "success" (8+ is a real
# failure) -- see https://learn.microsoft.com/windows-server/administration/windows-commands/robocopy
# exit code table.
$mirrorFailed = $false
foreach ($mirror in $Mirrors) {
    # E: has been found missing/asleep at 7 AM (stale 2026-11-15 -> 2026-12-09
    # unnoticed). Retry for ~5 min before giving up, and on failure log an ERROR
    # and exit non-zero so Task Scheduler's Last Run Result shows it.
    $tries = 0
    while (-not (Test-Path $mirror.RequireParent) -and $tries -lt 10) {
        $tries++
        Log "mirror target '$($mirror.Name)' not available yet (missing $($mirror.RequireParent)) - retry $tries/10 in 30s"
        Start-Sleep -Seconds 30
    }
    if (-not (Test-Path $mirror.RequireParent)) {
        Log "ERROR: mirror target '$($mirror.Name)' still unavailable after retries (missing $($mirror.RequireParent)) - mirror is STALE until it is reconnected"
        $mirrorFailed = $true
        continue
    }

    if (-not (Test-Path $mirror.Root)) {
        New-Item -ItemType Directory -Path $mirror.Root -Force | Out-Null
    }

    Log "Mirroring $LocalRoot to $($mirror.Name) ($($mirror.Root))"
    & robocopy $LocalRoot $mirror.Root /MIR /R:2 /W:5 /NFL /NDL /NP | Out-Null
    if ($LASTEXITCODE -ge 8) {
        Log "ERROR: robocopy to $($mirror.Name) failed with exit code $LASTEXITCODE"
        $mirrorFailed = $true
    } else {
        Log "Mirrored to $($mirror.Name) OK (robocopy exit $LASTEXITCODE)"
    }
}

if ($script:timedOut) {
    Log "ERROR: at least one VM call timed out this run - some of today's backup may be missing locally"
}
Log "=== pull-backups done ==="
if ($mirrorFailed -or $script:timedOut) { exit 1 }
