@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
rem SeedLang Mini Browser: one-click Seed -> C -> EXE, then launch.
rem Double-click this file. Requires Node.js and either MinGW gcc or the bundled tcc.

set "ROOT=%~dp0..\.."
set "SEED_FILE=%ROOT%\examples\browser\mini_browser.seed"
set "C_FILE=%ROOT%\build\mini_browser.c"
set "EXE_FILE=%ROOT%\build\mini_browser.exe"
set "RT_C=%ROOT%\tools\clc\sl_win32_rt.c"
set "TOOLS_CLC=%ROOT%\tools\clc"
set "CLI=%ROOT%\dist\cli.js"
set "TCC=%ROOT%\tools\tcc\tcc\tcc.exe"

echo === SeedLang Mini Browser ===
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo Error: node.exe not found in PATH.
    pause
    exit /b 1
)

if not exist "%ROOT%\build" mkdir "%ROOT%\build"

echo [1/3] Compiling Seed -^> C ...
if not exist "%CLI%" (
    echo Error: dist\cli.js not found. Run "npm run build" first.
    pause
    exit /b 1
)
node "%CLI%" "%SEED_FILE%" --compile-c --subsystem windows -o "%C_FILE%"
if errorlevel 1 (
    echo ERROR: Seed compilation failed!
    pause
    exit /b 1
)
echo [1/3] Done: %C_FILE%
echo.

echo [2/3] Compiling C -^> EXE ...
where gcc >nul 2>&1
if not errorlevel 1 (
    echo Using gcc from PATH ^(MinGW^).
    gcc -O2 -I"%TOOLS_CLC%" -o "%EXE_FILE%" "%C_FILE%" "%RT_C%" -luser32 -lgdi32 -lwinmm -mwindows -municode -lm
) else if exist "%TCC%" (
    echo Using bundled TinyCC ^(no gcc on PATH^).
    "%TCC%" -I"%TOOLS_CLC%" -o "%EXE_FILE%" "%C_FILE%" "%RT_C%" -luser32 -lgdi32 -lwinmm
) else (
    echo Error: neither gcc nor bundled tcc found.
    pause
    exit /b 1
)
if errorlevel 1 (
    echo ERROR: C compilation failed!
    pause
    exit /b 1
)
echo [2/3] Done: %EXE_FILE%
echo.

echo [3/3] Launching mini_browser.exe ...
echo.
echo   Keys: 1/2/3 pages, B back, wheel/arrows scroll, click links, ESC quit
echo.

start "SeedLang Mini Browser" /D "%ROOT%" "%EXE_FILE%"
