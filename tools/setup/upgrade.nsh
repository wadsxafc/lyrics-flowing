; Per-user transactional install. This include is only used by the new Setup.
; A complete new payload is extracted first. The original directory is never deleted
; by upgrade, and a prior uninstaller (which may have been replaced) is never executed.
!include "WordFunc.nsh"
!include "FileFunc.nsh"
!define FAMILY "wadsxafc/lyrics-flowing/windows-x64"
Var Mode
Var OldVersion
Var OldCommit
Var Backup
Var Stage
Var OwnStage
Var SetupMutex
Var WaitCount
Var OriginalFamily
Var OriginalSource

!macro RegularFile p fail
  System::Call 'kernel32::GetFileAttributesW(w "${p}") i.r0'
  IntOp $1 $0 & 0x410
  ${If} $0 == -1
    Goto ${fail}
  ${EndIf}
  ${If} $1 != 0
    Goto ${fail}
  ${EndIf}
!macroend

; Validate actual files/known folders and match the receipt, registered app,
; stamped launcher version, and fixed publisher/location. Marker alone isn't an install.
Function IdentifyPrevious
  Exch $R6
  StrCpy $R7 "no"
  !insertmacro RequirePlainDirectory "$R6" done
  !insertmacro RequirePlainDirectory "$R6\engine" done
  !insertmacro RegularFile "$R6\FloatingLyrics.exe" done
  !insertmacro RegularFile "$R6\engine\FloatingLyrics.exe" done
  !insertmacro RegularFile "$R6\build-info.json" done
  !insertmacro RegularFile "$R6\.fici-install.ini" done
  !insertmacro RegularFile "$R6\Uninstall.exe" done
  ReadRegStr $2 HKCU "${ARP}" "InstallLocation"
  StrCmp "$2" "${APPROOT}" 0 done
  ReadRegStr $2 HKCU "${ARP}" "UninstallString"
  StrCmp '$2' '"${APPROOT}\Uninstall.exe"' 0 done
  ReadRegStr $2 HKCU "${ARP}" "URLInfoAbout"
  StrCmp "$2" "https://github.com/wadsxafc/lyrics-flowing" 0 done
  ReadRegStr $OldVersion HKCU "${ARP}" "DisplayVersion"
  ReadRegStr $OriginalFamily HKCU "${ARP}" "ManagedFamily"
  ReadRegStr $OriginalSource HKCU "${ARP}" "SourceCommit"
  ReadINIStr $OldCommit "$R6\.fici-install.ini" "Package" "Commit"
  ${GetFileVersion} "$R6\FloatingLyrics.exe" $2
  StrCmp "$2" "$OldVersion.0" 0 done
  ${VersionCompare} "${VERSION}" "$OldVersion" $2
  StrCmp "$2" "1" 0 done
  StrCmp "$OldVersion" "1.0.13" legacy13
  StrCmp "$OldVersion" "1.0.14" legacy14
  ; New-format installs have BOTH normal Windows registration and per-install receipt.
  StrCmp "$OriginalFamily" "${FAMILY}" 0 done
  StrCmp "$OldCommit" "$OriginalSource" 0 done
  StrLen $3 "$OldCommit"
  StrCmp $3 40 0 done
  ReadINIStr $3 "$R6\.fici-install.ini" "Package" "Family"
  StrCmp "$3" "${FAMILY}" 0 done
  ReadINIStr $3 "$R6\.fici-install.ini" "Package" "Version"
  StrCmp "$3" "$OldVersion" known done
  legacy13:
  StrCmp "$OldCommit" "c1d692c9b12fc34a4541f715b7d2c1b9d6cc5ecc" known done
  legacy14:
  StrCmp "$OldCommit" "e0f064b61adfe3f64a79f99a3fa0a838806d6200" known done
  known:
  StrCpy $R7 "yes"
  done:
  Pop $R6
FunctionEnd

Function .onInit
  SetShellVarContext current
  StrCpy $INSTDIR "${APPROOT}"
  StrCpy $Mode "fresh"
  StrCpy $Backup "${APPROOT}.previous-for-${VERSION}"
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "这份安装程序需要 Windows x64。" /SD IDOK
    SetErrorLevel 1633
    Abort
  ${EndIf}
  StrCmp "$LOCALAPPDATA" "" unsafe
  !insertmacro RequirePlainDirectory "$LOCALAPPDATA" unsafe
  !insertmacro RequirePlainDirectory "$LOCALAPPDATA\Programs" unsafe
  !insertmacro RequirePlainDirectory "$INSTDIR" unsafe
  !insertmacro RequirePlainDirectory "${STARTGROUP}" unsafe
  System::Call 'kernel32::CreateMutexW(p 0,i 0,w "Local\FiciFloatingLyrics_SetupTransaction")p.r3 ?e'
  Pop $4
  StrCpy $SetupMutex $3
  StrCmp $3 0 unsafe
  StrCmp $4 183 duplicate
  ; Reject a foreign/partial uninstall registration, even one with no InstallLocation value.
  System::Call 'advapi32::RegOpenKeyExW(p 0x80000001,w "${ARP}",i 0,i 0x20219,*p .r8)i.r9'
  ${If} $9 == 0
    System::Call 'advapi32::RegCloseKey(p r8)'
    ReadRegStr $2 HKCU "${ARP}" "InstallLocation"
    StrCmp "$2" "${APPROOT}" 0 unsafe
  ${ElseIf} $9 != 2
  ${AndIf} $9 != 3
    Goto unsafe
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  ${If} $0 == -1
    ReadRegStr $2 HKCU "${ARP}" "InstallLocation"
    ${If} $2 != ""
      ; Recover an interrupted switch *only* from this exact previous install.
      Push "$Backup"
      Call IdentifyPrevious
      StrCmp $R7 "yes" 0 unsafe
      ClearErrors
      Rename "$Backup" "$INSTDIR"
      IfErrors unsafe
      StrCpy $Mode "upgrade"
    ${Else}
      IfFileExists "${STARTGROUP}\浮词.lnk" unsafe
      IfFileExists "${STARTGROUP}\浮词演示.lnk" unsafe
    ${EndIf}
    Return
  ${EndIf}
  ReadRegStr $2 HKCU "${ARP}" "InstallLocation"
  ${If} $2 != ""
    ReadRegStr $3 HKCU "${ARP}" "DisplayVersion"
    ReadINIStr $4 "$INSTDIR\.fici-install.ini" "Package" "Commit"
    ${If} "$3" == "${VERSION}"
    ${AndIf} "$4" == "${REV}"
      Goto duplicate
    ${EndIf}
    ; If the process was interrupted after switching folders but before Windows
    ; registration advanced, recover the previous complete installation first.
    ${If} "$4" == "${REV}"
      !insertmacro RegularFile "$INSTDIR\.fici-install.ini" unsafe
      Push "$Backup"
      Call IdentifyPrevious
      StrCmp $R7 "yes" 0 unsafe
      System::Call 'kernel32::GetFileAttributesW(w "${APPROOT}.interrupted-${VERSION}") i.r0'
      StrCmp $0 -1 0 unsafe
      ClearErrors
      Rename "$INSTDIR" "${APPROOT}.interrupted-${VERSION}"
      IfErrors unsafe
      Rename "$Backup" "$INSTDIR"
      IfErrors unsafe
    ${EndIf}
    Push "$INSTDIR"
    Call IdentifyPrevious
    StrCmp $R7 "yes" 0 unsafe
    StrCpy $Mode "upgrade"
    System::Call 'kernel32::GetFileAttributesW(w "$Backup") i.r0'
    StrCmp $0 -1 0 unsafe
  ${Else}
    IfFileExists "${STARTGROUP}\浮词.lnk" unsafe
    IfFileExists "${STARTGROUP}\浮词演示.lnk" unsafe
    ; No signed ownership receipt. NEVER adopt silently or erase leftovers.
    ; An interactive user may choose a separate, nonconflicting sibling backup.
    System::Call 'kernel32::GetCurrentProcessId()i.r3'
    System::Call 'kernel32::GetTickCount()i.r4'
    StrCpy $Backup "${APPROOT}.saved-$3-$4"
    System::Call 'kernel32::GetFileAttributesW(w "$Backup") i.r0'
    StrCmp $0 -1 0 unsafe
    MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION "原位置有未登记的文件。浮词不会删除或覆盖它们。是否先将整个目录原样保存在：$\r$\n$Backup$\r$\n再安装新版？" /SD IDNO IDYES orphan
    SetErrorLevel 1638
    Abort
    orphan:
    StrCpy $Mode "orphan"
  ${EndIf}
  Return
  duplicate:
  MessageBox MB_OK|MB_ICONINFORMATION "已安装此版本或已有安装程序正在运行。可以从开始菜单打开浮词。" /SD IDOK
  SetErrorLevel 1638
  Abort
  unsafe:
  MessageBox MB_OK|MB_ICONSTOP "不能确认安装目录属于浮词，或存在另一份恢复副本。没有删除任何文件。请保留原目录和备份，核对版本后再试。" /SD IDOK
  SetErrorLevel 3
  Abort
FunctionEnd

Function WaitForOld
  StrCpy $WaitCount 0
  again:
  System::Call 'kernel32::OpenMutexW(i 0x100000,i 0,w "Local\FiciFloatingLyrics_InstalledSession")p.r3'
  ${If} $3 != 0
    System::Call 'kernel32::CloseHandle(p r3)'
    IntOp $WaitCount $WaitCount + 1
    IntCmp $WaitCount 35 ask againSoon ask
    againSoon:
    Sleep 200
    Goto again
    ask:
    MessageBox MB_RETRYCANCEL|MB_DEFBUTTON2|MB_ICONEXCLAMATION "浮词还在运行。请在浮词窗口内右键选择“退出浮词”，再点“重试”。安装器不会强行结束程序。" /SD IDCANCEL IDRETRY retry
    Goto busy
    retry:
    StrCpy $WaitCount 0
    Goto again
  ${EndIf}
  ; Handles direct engine starts that don't hold the wrapper mutex.
  IfFileExists "${APPROOT}\engine\FloatingLyrics.exe" 0 done
  System::Call 'kernel32::CreateFileW(w "${APPROOT}\engine\FloatingLyrics.exe",i 0x40000000,i 0,p 0,i 3,i 128,p 0)p.r3'
  StrCmp $3 -1 busy
  System::Call 'kernel32::CloseHandle(p r3)'
  done: ClearErrors
  Return
  busy: SetErrors
FunctionEnd

; Remove only enumerated files from a staging directory created by this process.
; Never recursive; an unexpected or redirected directory prevents cleanup.
Function CleanupOwnStage
  StrCmp $OwnStage "yes" 0 return
  StrCpy $INSTDIR "$Stage"
  SetOutPath "$TEMP"
  !insertmacro RequirePlainDirectory "$INSTDIR" unsafe
  !include "payload-check-dirs.nsh"
  !include "payload-remove.nsh"
  Delete "$INSTDIR\FloatingLyrics.exe"
  Delete "$INSTDIR\build-info.json"
  Delete "$INSTDIR\.fici-program-files.json"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$INSTDIR\.fici-install.ini"
  RMDir "$INSTDIR"
  unsafe: StrCpy $INSTDIR "${APPROOT}"
  return:
FunctionEnd

Function StartFloatingLyrics
  SetOutPath "${APPROOT}"
  Exec '"${APPROOT}\FloatingLyrics.exe"'
FunctionEnd

Section "浮词" MainSection
  SetShellVarContext current
  StrCpy $INSTDIR "${APPROOT}"
  ClearErrors
  CreateDirectory "$LOCALAPPDATA\Programs"
  IfErrors failed
  !insertmacro RequirePlainDirectory "$LOCALAPPDATA\Programs" failed
  System::Call 'kernel32::GetCurrentProcessId()i.r3'
  System::Call 'kernel32::GetTickCount()i.r4'
  StrCpy $Stage "${APPROOT}.incoming-$3-$4"
  System::Call 'kernel32::CreateDirectoryW(w "$Stage",p 0)i.r0'
  StrCmp $0 0 failed
  StrCpy $OwnStage "yes"
  StrCpy $INSTDIR "$Stage"
  SetOverwrite off
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors failed
  File "FloatingLyrics.exe"
  IfErrors failed
  File "build-info.json"
  IfErrors failed
  File ".fici-program-files.json"
  IfErrors failed
  !include "payload-install.nsh"
  IfErrors failed
  ClearErrors
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteINIStr "$INSTDIR\.fici-install.ini" "Package" "Commit" "${REV}"
  WriteINIStr "$INSTDIR\.fici-install.ini" "Package" "Family" "${FAMILY}"
  WriteINIStr "$INSTDIR\.fici-install.ini" "Package" "Version" "${VERSION}"
  WriteINIStr "$INSTDIR\.fici-install.ini" "Package" "PayloadSHA" "${OWNERSHIP_SHA}"
  IfErrors failed
  SetOutPath "$TEMP"
  StrCpy $INSTDIR "${APPROOT}"
  ${If} $Mode != "fresh"
    !insertmacro RequirePlainDirectory "$INSTDIR" failed
    ${If} $Mode == "upgrade"
      Push "$INSTDIR"
      Call IdentifyPrevious
      StrCmp $R7 "yes" 0 failed
      Call WaitForOld
      IfErrors busy
    ${EndIf}
    ClearErrors
    Rename "$INSTDIR" "$Backup"
    IfErrors busy
  ${EndIf}
  ClearErrors
  Rename "$Stage" "$INSTDIR"
  IfErrors restoreOld
  StrCpy $OwnStage ""
  ClearErrors
  ${If} $Mode == "upgrade"
    ; Existing shortcut/uninstaller paths are stable. Preserve them and existing user entries.
    WriteRegStr HKCU "${ARP}" "ManagedFamily" "${FAMILY}"
    WriteRegStr HKCU "${ARP}" "SourceCommit" "${REV}"
    WriteRegStr HKCU "${ARP}" "DisplayVersion" "${VERSION}"
  ${Else}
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
    WriteRegStr HKCU "${ARP}" "ManagedFamily" "${FAMILY}"
    WriteRegStr HKCU "${ARP}" "SourceCommit" "${REV}"
    WriteRegDWORD HKCU "${ARP}" "NoModify" 1
    WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
  ${EndIf}
  IfErrors registrationFailed
  ${If} $Mode != "fresh"
    DetailPrint "原目录已完整保留：$Backup"
  ${EndIf}
  SetErrorLevel 0
  Goto done
  registrationFailed:
    ClearErrors
    Rename "$INSTDIR" "$Stage"
    IfErrors needsRecovery
    StrCpy $OwnStage "yes"
    ${If} $Mode == "upgrade"
      WriteRegStr HKCU "${ARP}" "DisplayVersion" "$OldVersion"
      ${If} $OriginalFamily == ""
        DeleteRegValue HKCU "${ARP}" "ManagedFamily"
        DeleteRegValue HKCU "${ARP}" "SourceCommit"
      ${Else}
        WriteRegStr HKCU "${ARP}" "ManagedFamily" "$OriginalFamily"
        WriteRegStr HKCU "${ARP}" "SourceCommit" "$OriginalSource"
      ${EndIf}
    ${Else}
      Delete "${STARTGROUP}\浮词.lnk"
      Delete "${STARTGROUP}\浮词演示.lnk"
      RMDir "${STARTGROUP}"
      DeleteRegKey HKCU "${ARP}"
    ${EndIf}
  restoreOld:
    ${If} $Mode != "fresh"
      ClearErrors
      Rename "$Backup" "$INSTDIR"
      IfErrors needsRecovery
    ${EndIf}
    Goto failed
  needsRecovery:
    MessageBox MB_OK|MB_ICONSTOP "Windows 未能完成恢复。请保留原安装备份：$\r$\n$Backup$\r$\n以及任何新目录。未删除旧程序或个人资料。" /SD IDOK
    SetErrorLevel 1603
    Abort
  busy:
    Call CleanupOwnStage
    MessageBox MB_OK|MB_ICONINFORMATION "浮词或其目录正在使用，未切换版本。请退出浮词后再运行安装器。" /SD IDOK
    SetErrorLevel 32
    Abort
  failed:
    Call CleanupOwnStage
    MessageBox MB_OK|MB_ICONSTOP "未能完成安装。请检查可用空间和权限；个人设置与歌词目录未改动。" /SD IDOK
    SetErrorLevel 1603
    Abort
  done:
SectionEnd
