@echo off
setlocal
set "ROOT=%~dp0"
start "" /B "%ROOT%target\release\agy-theme-daemon.exe"
start "" /B node "%USERPROFILE%\.gemini\config\plugins\tailscale-bridge\bin\server.mjs" --daemon
start "" "%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" --remote-debugging-port=0
