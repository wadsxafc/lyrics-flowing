Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"

!define PRODUCT "浮词"
!define VERSION "1.0.14"
!ifndef APP_COMMIT
  !error "Pass the exact app source commit as APP_COMMIT"
!endif
!define REV "${APP_COMMIT}"
!define APPROOT "$LOCALAPPDATA\Programs\FloatingLyrics"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics"
!define STARTGROUP "$SMPROGRAMS\浮词（安装版）"
Name "${PRODUCT} ${VERSION}"
OutFile "FloatingLyrics-1.0.14-win64-Setup.exe"
InstallDir "${APPROOT}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32
VIProductVersion "1.0.14.0"
VIAddVersionKey /LANG=2052 "ProductName" "浮词"
VIAddVersionKey /LANG=2052 "FileDescription" "浮词 Windows 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "1.0.14"
VIAddVersionKey /LANG=2052 "ProductVersion" "1.0.14"
VIAddVersionKey /LANG=2052 "LegalCopyright" "浮词项目贡献者；MIT"
!define MUI_ICON "payload/engine/resources/app/assets/icon.ico"
!define MUI_UNICON "payload/engine/resources/app/assets/icon.ico"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION StartFloatingLyrics
!define MUI_FINISHPAGE_RUN_TEXT "打开浮词"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro RequirePlainDirectory path failure
  System::Call 'kernel32::GetFileAttributesW(w "${path}") i.r0'
  ${If} $0 != -1
    IntOp $1 $0 & 0x400
    ${If} $1 != 0
      Goto ${failure}
    ${EndIf}
    IntOp $1 $0 & 0x10
    ${If} $1 == 0
      Goto ${failure}
    ${EndIf}
  ${EndIf}
!macroend

Function .onInit
  SetShellVarContext current
  StrCpy $INSTDIR "${APPROOT}"
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "本安装程序需要 Windows x64。" /SD IDOK
    SetErrorLevel 1633
    Abort
  ${EndIf}
  StrCmp "$LOCALAPPDATA" "" unsafe
  !insertmacro RequirePlainDirectory "$LOCALAPPDATA\Programs" unsafe
  !insertmacro RequirePlainDirectory "${STARTGROUP}" unsafe
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  ${If} $0 != -1
    MessageBox MB_OK|MB_ICONEXCLAMATION "安装目录已经存在，未覆盖任何文件。若之前安装过浮词，请先退出并从系统的已安装应用卸载；个人数据会保留。" /SD IDOK
    SetErrorLevel 1638
    Abort
  ${EndIf}
  IfFileExists "${STARTGROUP}\浮词.lnk" unsafe
  IfFileExists "${STARTGROUP}\浮词演示.lnk" unsafe
  ReadRegStr $2 HKCU "${ARP}" "InstallLocation"
  StrCmp $2 "" +2
    Goto unsafe
  Return
  unsafe:
    MessageBox MB_OK|MB_ICONSTOP "安装目录无法安全使用。没有修改任何现有文件。" /SD IDOK
    SetErrorLevel 3
    Abort
FunctionEnd

Function StartFloatingLyrics
  SetOutPath "$INSTDIR"
  Exec '"$INSTDIR\FloatingLyrics.exe"'
FunctionEnd

Section "浮词" MainSection
  SetShellVarContext current
  # Never overwrite anything in a user-supplied directory or an old setup.
  SetOverwrite off
  ClearErrors
  SetOutPath "$INSTDIR"
  File "FloatingLyrics.exe"
  File "build-info.json"
  !include "payload-install.nsh"
  IfErrors failed
  # Write a local marker only after the full engine was copied.
  ClearErrors
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteINIStr "$INSTDIR\.fici-install.ini" "Package" "Commit" "${REV}"
  IfErrors failed
  CreateDirectory "${STARTGROUP}"
  CreateShortcut "${STARTGROUP}\浮词.lnk" "$INSTDIR\FloatingLyrics.exe" "" "$INSTDIR\engine\resources\app\assets\icon.ico"
  CreateShortcut "${STARTGROUP}\浮词演示.lnk" "$INSTDIR\FloatingLyrics.exe" "--demo" "$INSTDIR\engine\resources\app\assets\icon.ico"
  WriteRegStr HKCU "${ARP}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${ARP}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ARP}" "Publisher" "浮词项目"
  WriteRegStr HKCU "${ARP}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ARP}" "DisplayIcon" "$INSTDIR\FloatingLyrics.exe"
  WriteRegStr HKCU "${ARP}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${ARP}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegStr HKCU "${ARP}" "URLInfoAbout" "https://github.com/wadsxafc/lyrics-flowing"
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
  IfErrors failed
  SetErrorLevel 0
  Goto done
  failed:
    MessageBox MB_OK|MB_ICONSTOP "浮词未完整安装。请检查磁盘空间和文件权限；安装器没有覆盖已存在的安装。" /SD IDOK
    SetErrorLevel 1603
    Abort
  done:
SectionEnd

Function un.onInit
  SetShellVarContext current
  StrCmp "$LOCALAPPDATA" "" unsafe
  StrCmp "$INSTDIR" "${APPROOT}" +2
    Goto unsafe
  ReadINIStr $2 "$INSTDIR\.fici-install.ini" "Package" "Commit"
  StrCmp $2 "${REV}" +2
    Goto unsafe
  !insertmacro RequirePlainDirectory "$LOCALAPPDATA\Programs" unsafe
  !insertmacro RequirePlainDirectory "$INSTDIR" unsafe
  !insertmacro RequirePlainDirectory "${STARTGROUP}" unsafe
  !include "payload-check-dirs.nsh"
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\FiciFloatingLyrics_InstalledSession")p.r3'
  ${If} $3 != 0
    System::Call 'kernel32::CloseHandle(p r3)'
    Goto busy
  ${EndIf}
  # Also check the exact executable for direct engine starts without a wrapper.
  # Try opening it for write (no writes are performed).
  # A running image locks it; we never terminate another process on the PC.
  IfFileExists "$INSTDIR\engine\FloatingLyrics.exe" 0 leave
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\engine\FloatingLyrics.exe", i 0x40000000, i 0, p 0, i 3, i 128, p 0)p.r3'
  StrCmp $3 -1 busy
  System::Call 'kernel32::CloseHandle(p r3)'
  Goto leave
  busy:
    MessageBox MB_OK|MB_ICONEXCLAMATION "先从浮词托盘菜单退出浮词，再卸载。没有修改应用或数据。" /SD IDOK
    SetErrorLevel 32
    Abort
  unsafe:
    MessageBox MB_OK|MB_ICONSTOP "未找到由这份安装程序管理的目录。没有删除文件。" /SD IDOK
    SetErrorLevel 3
    Abort
  leave:
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  # Delete only file names this release installed. Unexpected entries and
  # the separate per-user profile are retained; all RMDir calls are nonrecursive.
  !include "payload-remove.nsh"
  Delete "$INSTDIR\FloatingLyrics.exe"
  Delete "$INSTDIR\build-info.json"
  Delete "$INSTDIR\.fici-install.ini"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Delete "${STARTGROUP}\浮词.lnk"
  Delete "${STARTGROUP}\浮词演示.lnk"
  RMDir "${STARTGROUP}"
  DeleteRegKey HKCU "${ARP}"
  SetErrorLevel 0
SectionEnd
