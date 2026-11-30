@echo off
REM JAG Paper Inbox — drop scans into C:\JAG Filing\Inbox\<folder>, then double-click this.
REM Business folders go to JAG -> Finance -> Paper Inbox. Personal stays on this PC.
REM Uses .env.paper-inbox, or the statement watcher's .env.stmt-watcher if that is missing.

cd /d "%~dp0"
node dist\index.js %*
echo.
pause
