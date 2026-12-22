; The profile lives at %APPDATA%\ClipBoard Manager\profile and is deliberately preserved.
; The Run value shares its name with the legacy Electron install. Keep a foreign command
; in memory because Tauri's generated uninstaller removes that registry value itself.
; Tauri 0.13.0 installed the app as "$INSTDIR\ClipBoard Manager.exe"; the executable is now
; ${MAINBINARYNAME}.exe. A Run value naming the old executable in $INSTDIR is still this
; install's own (the app rewrites the value at its next start).
!define CLIP_MGR_PRE_RENAME_EXE "ClipBoard Manager.exe"
Var ClipBoardPreviousRun
Var ClipBoardRunWasOwned

!macro NSIS_HOOK_PREINSTALL
  ; The template's running-app check registers only $INSTDIR\${MAINBINARYNAME}.exe with Restart
  ; Manager, so an upgrade from 0.13.0 would leave the old executable running and in use. Stop
  ; the old file the same way: Restart Manager matches this path, not the image name, so an
  ; Electron "ClipBoard Manager.exe" in another folder is not affected.
  ${If} ${FileExists} "$INSTDIR\${CLIP_MGR_PRE_RENAME_EXE}"
    !insertmacro RestartManager_ShutdownFile "$INSTDIR\${CLIP_MGR_PRE_RENAME_EXE}" $0
    ${If} $0 <> 0
      nsis_tauri_utils::StrReplace "$(failedToKillApp)" "{{product_name}}" "${PRODUCTNAME}"
      Pop $0
      Abort $0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $ClipBoardPreviousRun ""
  StrCpy $ClipBoardRunWasOwned "0"
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipBoard Manager"
  StrCmp $0 "" clip_mgr_preuninstall_run_done
  StrCmp $0 "$\"$INSTDIR\${MAINBINARYNAME}.exe$\"" clip_mgr_preuninstall_run_owned
  StrCmp $0 "$\"$INSTDIR\${CLIP_MGR_PRE_RENAME_EXE}$\"" clip_mgr_preuninstall_run_owned
  StrCpy $ClipBoardPreviousRun "$0"
  Goto clip_mgr_preuninstall_run_done
clip_mgr_preuninstall_run_owned:
  StrCpy $ClipBoardRunWasOwned "1"
clip_mgr_preuninstall_run_done:

  ; The helper validates each manifest's JSON `path` against this install's host executable.
  ClearErrors
  ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --cleanup-owned-registration' $1
  IfErrors clip_mgr_cleanup_failed
  StrCmp $1 "0" clip_mgr_cleanup_done
clip_mgr_cleanup_failed:
  MessageBox MB_ICONSTOP|MB_OK "ClipBoard Manager could not safely remove its browser registrations. Uninstall was stopped to avoid changing another installation."
  Quit
clip_mgr_cleanup_done:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Remove the startup approval only when the Run value still belongs to this install
  ; (or the generated uninstaller has already removed it).
  StrCmp $ClipBoardRunWasOwned "1" 0 clip_mgr_restore_foreign_run
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipBoard Manager"
  StrCmp $0 "" clip_mgr_remove_owned_approval
  StrCmp $0 "$\"$INSTDIR\${MAINBINARYNAME}.exe$\"" clip_mgr_remove_owned_run
  StrCmp $0 "$\"$INSTDIR\${CLIP_MGR_PRE_RENAME_EXE}$\"" clip_mgr_remove_owned_run
  Goto clip_mgr_restore_foreign_run
clip_mgr_remove_owned_run:
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipBoard Manager"
clip_mgr_remove_owned_approval:
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "ClipBoard Manager"

clip_mgr_restore_foreign_run:
  StrCmp $ClipBoardPreviousRun "" clip_mgr_uninstall_done
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipBoard Manager"
  StrCmp $0 "" clip_mgr_restore_run
  Goto clip_mgr_uninstall_done
clip_mgr_restore_run:
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipBoard Manager" "$ClipBoardPreviousRun"
clip_mgr_uninstall_done:
!macroend
