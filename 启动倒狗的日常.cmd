@echo off
cd /d "%~dp0"

set "ELECTRON=%~dp0desktop\node_modules\electron\dist\electron.exe"
if exist "%ELECTRON%" goto use_desktop

where python >nul 2>nul
if not errorlevel 1 goto use_python

where py >nul 2>nul
if not errorlevel 1 goto use_py

set "CODEX_PYTHON=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe"
if exist "%CODEX_PYTHON%" goto use_codex_python

echo Python 3.11 or newer was not found.
pause
exit /b 1

:use_python
python run.py
exit /b %errorlevel%

:use_py
py -3 run.py
exit /b %errorlevel%

:use_codex_python
"%CODEX_PYTHON%" run.py
exit /b %errorlevel%

:use_desktop
start "" "%ELECTRON%" "%~dp0desktop"
exit /b 0
