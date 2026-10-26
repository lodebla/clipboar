; Per-user uninstall cleanup (plan Task 17). The app registers its native
; messaging host and login item under HKCU at runtime; remove them with the
; binaries. The user profile (%APPDATA%\ClipBoard Manager) is kept: clearing it
; is an explicit Settings action.
!macro customUnInstall
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\com.lorenzo.clipboard_manager"
  DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\com.lorenzo.clipboard_manager"
  DeleteRegKey HKCU "Software\Mozilla\NativeMessagingHosts\com.lorenzo.clipboard_manager"
  ; The app writes this value name (setLoginItemSettings name); the second is Electron's default.
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipBoard Manager"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.ClipBoard Manager"
  Delete "$LOCALAPPDATA\ClipBoardManager\native-host\com.lorenzo.clipboard_manager.chromium.json"
  Delete "$LOCALAPPDATA\ClipBoardManager\native-host\com.lorenzo.clipboard_manager.firefox.json"
!macroend
