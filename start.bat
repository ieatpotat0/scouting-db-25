@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo Creating virtual environment in .venv...
  py -3 -m venv .venv || python -m venv .venv
  .venv\Scripts\pip.exe install --upgrade pip
  .venv\Scripts\pip.exe install -r requirements.txt
)

.venv\Scripts\python.exe app.py %*
