Unicode true
!include "FileFunc.nsh"
!include "LogicLib.nsh"
Name "浮词"
OutFile "FloatingLyrics.exe"
Icon "payload/engine/resources/app/assets/icon.ico"
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
VIProductVersion "1.0.13.0"
VIAddVersionKey /LANG=2052 "ProductName" "浮词"
VIAddVersionKey /LANG=2052 "FileDescription" "浮词启动器"
VIAddVersionKey /LANG=2052 "FileVersion" "1.0.13"
VIAddVersionKey /LANG=2052 "ProductVersion" "1.0.13"
VIAddVersionKey /LANG=2052 "LegalCopyright" "浮词项目贡献者；MIT"

Section
  SetShellVarContext current
  IfFileExists "$EXEDIR\engine\FloatingLyrics.exe" +2 0
    Goto missing
  IfFileExists "$EXEDIR\engine\resources\app\package.json" +2 0
    Goto missing

  ${GetParameters} $0
  StrCpy $1 ""
  ${If} $0 == "--demo"
    StrCpy $1 " --demo"
  ${ElseIf} $0 == "--demo --verbose"
    StrCpy $1 " --demo --verbose"
  ${ElseIf} $0 == "--verbose"
    StrCpy $1 " --verbose"
  ${ElseIf} $0 != ""
    MessageBox MB_OK|MB_ICONSTOP "浮词不支持此启动参数。" /SD IDOK
    SetErrorLevel 2
    Goto finished
  ${EndIf}

  # Check the same isolated profile as the v1.0.13 portable download.
  StrCmp "$LOCALAPPDATA" "" profileFailed
  StrCpy $2 "$LOCALAPPDATA\FloatingLyrics-Branch-20261219"
  ClearErrors
  CreateDirectory "$2"
  IfErrors profileFailed
  GetTempFileName $3 "$2"
  IfErrors profileFailed
  StrCmp $3 "" profileFailed
  Delete "$3"

  # A packaged Electron process must enter GUI mode even if its parent was
  # itself an Electron-based tool. This changes only this process subtree.
  ReadEnvStr $4 "ELECTRON_RUN_AS_NODE"
  StrCmp $4 "" launch
  System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", p 0)i.r5'
  StrCmp $5 0 launchFailed
  launch:
    # Keep a per-session running-app guard until the child exits. The GUI
    # launcher waits silently; the Electron single-instance lock still owns
    # the behavior when a Start menu shortcut is opened more than once.
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\FiciFloatingLyrics_InstalledSession")p.r6'
    StrCmp $6 0 launchFailed
    SetOutPath "$EXEDIR\engine"
    ClearErrors
    ExecWait '"$EXEDIR\engine\FloatingLyrics.exe" "--profile=$2"$1' $7
    IfErrors failedAfterLock
    System::Call 'kernel32::CloseHandle(p r6)'
    SetErrorLevel $7
    Goto finished
  failedAfterLock:
    System::Call 'kernel32::CloseHandle(p r6)'
    Goto launchFailed
  missing:
    MessageBox MB_OK|MB_ICONSTOP "找不到浮词的程序文件。请重新完整运行安装程序。" /SD IDOK
    SetErrorLevel 2
    Goto finished
  profileFailed:
    MessageBox MB_OK|MB_ICONSTOP "无法写入浮词的个人配置目录。没有改用旧版的配置，请检查当前用户的本地应用数据目录是否可写。" /SD IDOK
    SetErrorLevel 3
    Goto finished
  launchFailed:
    MessageBox MB_OK|MB_ICONSTOP "浮词未能启动。请确认安装完整，并查看 Windows 提示或重装。" /SD IDOK
    SetErrorLevel 4
  finished:
SectionEnd
