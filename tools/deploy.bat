@echo off
chcp 437 >nul 2>nul
setlocal enabledelayedexpansion
title AS_ExtP Deploy

:: ============================================
:: Deploy the extension into the CEP extensions directory.
:: Administrator rights are required (Program Files is write-protected).
:: Console output is ASCII English only (chcp 437).
:: ============================================

net session >nul 2>nul
if %errorlevel% neq 0 (
    echo [INFO] Administrator privileges required - elevating...
    powershell -Command "Start-Process '%~f0' -Verb RunAs"
    exit /b
)

set "SCRIPT_DIR=%~dp0"
for %%i in ("%SCRIPT_DIR%..") do set "REPO_ROOT=%%~fi"

set "DEST=C:\Program Files (x86)\Common Files\Adobe\CEP\extensions\AS_ExtP"

:: Safety gate: DEST must end with AS_ExtP so a bad value cannot wipe a system directory.
set "DEST_END=!DEST:~-8!"
if /I not "!DEST_END!"=="\AS_ExtP" (
    echo [ERROR] DEST must end with \AS_ExtP -- refusing to operate on: !DEST!
    pause
    exit /b 1
)

echo.
echo ========================================
echo   AS_ExtP Deploy
echo ========================================
echo.
echo   Source : !REPO_ROOT!
echo   Dest   : !DEST!
echo.

:: Check that the source tree is complete.
set MISSING=0
for %%d in (host client CSXS vendor) do (
    if not exist "!REPO_ROOT!\%%d\" (
        echo   [ERROR] Missing: !REPO_ROOT!\%%d
        set /a MISSING+=1
    )
)
:: Check that vendor binaries are real files (an LFS pointer is only ~130 bytes).
for %%f in (vendor\node\node.exe vendor\ffmpeg\ffmpeg.exe vendor\ffmpeg\ffprobe.exe) do (
    if exist "!REPO_ROOT!\%%f" (
        set SIZE=0
        for %%s in ("!REPO_ROOT!\%%f") do set SIZE=%%~zs
        if !SIZE! lss 1024 (
            echo   [WARN] %%f is LFS pointer ^(!SIZE! bytes^) - run check-env.bat first to download
        )
    )
)
if !MISSING! gtr 0 (
    echo.
    echo   Some files are missing. check-env.bat can auto-download them.
    echo.
    choice /C YN /N /M "Run check-env.bat now? (Y/N): "
    if not errorlevel 2 (
        call "!REPO_ROOT!\tools\check-env.bat"
    )
    pause
    exit /b 1
)

:: Close AE first: deploying while AE is open can hit file locks.
tasklist /FI "IMAGENAME eq AfterFX.exe" 2>nul | findstr AfterFX >nul
if %errorlevel%==0 (
    echo   [!] After Effects is running.
    echo   [!] Deploying while AE is open may cause file locks.
    echo.
    choice /C YN /N /M "Continue anyway? (Y/N): "
    if errorlevel 2 exit /b
)

:: Confirm before replacing the deployed copy.
echo   This will update the extension files in:
echo   !DEST!
echo.
choice /C YN /N /M "Proceed? (Y/N): "
if errorlevel 2 exit /b
echo.

:: Source checkout: copy the root node_modules into vendor\node_modules.
:: The deployed bridge resolves dependencies from <extension root>\vendor\node_modules
:: (mammoth / @wwek/xlsx / unpdf for docx / xlsx / pdf attachment parsing). The Release
:: package already ships that directory, so this step is skipped there; a source clone
:: that only ran npm ci (root node_modules) is completed here.
set "DEPS_NODE=!REPO_ROOT!\vendor\node\node.exe"
if not exist "!DEPS_NODE!" set "DEPS_NODE=node"
"!DEPS_NODE!" "!REPO_ROOT!\tools\release-check.js" --deps-only >nul 2>nul
if errorlevel 1 (
    if exist "!REPO_ROOT!\node_modules\" (
        echo   Copying node_modules to vendor\node_modules...
        robocopy "!REPO_ROOT!\node_modules" "!REPO_ROOT!\vendor\node_modules" /E /NJH /NJS /NP /NS /NDL /R:2 /W:2 >nul
        if errorlevel 8 (
            echo   [FAIL] Could not copy dependencies. Close AE and retry.
            pause
            exit /b 1
        )
        if exist "!REPO_ROOT!\tools\prune-vendor-modules.js" (
            if exist "!REPO_ROOT!\vendor\node\node.exe" (
                "!REPO_ROOT!\vendor\node\node.exe" "!REPO_ROOT!\tools\prune-vendor-modules.js" >nul 2>nul
            ) else (
                node "!REPO_ROOT!\tools\prune-vendor-modules.js" >nul 2>nul
            )
            if errorlevel 1 echo   [WARN] prune-vendor-modules failed - vendor may still contain dev packages
        )
    )
)
if exist "!REPO_ROOT!\vendor\node_modules\" (
    "!DEPS_NODE!" "!REPO_ROOT!\tools\release-check.js" --deps-only
    if errorlevel 1 (
        echo   [FAIL] Vendor dependencies do not match package-lock.json. Run npm ci and retry.
        pause
        exit /b 1
    )
)
if not exist "!REPO_ROOT!\vendor\node_modules\@wwek\xlsx\xlsx.js" (
    echo   [WARN] vendor\node_modules missing - docx/xlsx/pdf attachment parsing unavailable
    echo          Run npm ci first, then re-run this script ^(or use the Release package^)
)

for %%d in (host client CSXS vendor) do (
    echo   Updating %%d...
    robocopy "!REPO_ROOT!\%%d" "!DEST!\%%d" /E /XJ /NJH /NJS /NP /NS /NDL /NFL /R:2 /W:2
    if errorlevel 8 (
        echo   [FAIL] Could not update %%d. Check file permissions or close the program using the file.
        pause
        exit /b 1
    )
)

if exist "!REPO_ROOT!\LICENSE" copy /Y "!REPO_ROOT!\LICENSE" "!DEST!\LICENSE" >nul || goto :copyFailed
set "NOTICES_SRC=!REPO_ROOT!\docs\THIRD-PARTY-NOTICES.md"
if not exist "!NOTICES_SRC!" set "NOTICES_SRC=!REPO_ROOT!\tools\public-overlay\docs\THIRD-PARTY-NOTICES.md"
if exist "!NOTICES_SRC!" copy /Y "!NOTICES_SRC!" "!DEST!\THIRD-PARTY-NOTICES.md" >nul || goto :copyFailed

:: Verify the deployed tree.
echo.
echo ========================================
echo   Verify
echo ========================================

set VERIFY_OK=1
for %%d in (host client CSXS vendor) do (
    if not exist "!DEST!\%%d\" (
        echo   [FAIL] %%d\ missing
        set VERIFY_OK=0
    ) else (
        echo   [OK]  %%d\
    )
)
if exist "!DEST!\THIRD-PARTY-NOTICES.md" (
    echo   [OK]  THIRD-PARTY-NOTICES.md
) else (
    echo   [WARN] THIRD-PARTY-NOTICES.md missing
)
if exist "!DEST!\LICENSE" (
    echo   [OK]  LICENSE
) else (
    echo   [WARN] LICENSE missing
)

if not exist "!DEST!\vendor\node\node.exe" (
    echo   [WARN] vendor\node\node.exe missing - bridge will use system Node.js
)
if not exist "!DEST!\vendor\ffmpeg\ffmpeg.exe" (
    echo   [WARN] vendor\ffmpeg\ffmpeg.exe missing - MOV transcode unavailable
)

echo.
if !VERIFY_OK!==1 (
    echo   Deploy complete.
    echo.
    echo   Next: Restart AE ^> Window ^> Extensions ^> AS_ExtP
) else (
    echo   [!] Some directories failed to copy. Check file permissions.
    pause
    exit /b 1
)
echo.
pause
exit /b 0

:copyFailed
echo   [FAIL] Could not update LICENSE or THIRD-PARTY-NOTICES.md.
pause
exit /b 1
