@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Install Node.js 22 or later, then open this file again.
  pause
  exit /b 1
)
where pnpm >nul 2>&1
if errorlevel 1 (
  echo Install or enable pnpm ^(corepack enable pnpm^), then open this file again.
  pause
  exit /b 1
)
if not exist "node_modules\vite\bin\vite.js" (
  call pnpm install --frozen-lockfile
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
if not exist "dist\client\index.html" (
  call pnpm run build
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
set "TVBOX_OPEN=1"
node server.mjs
pause
