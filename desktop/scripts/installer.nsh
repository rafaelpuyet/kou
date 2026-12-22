; Custom NSIS hook: Kou updates itself with its own payload, so the second copy of the
; installer that electron-builder leaves in %LOCALAPPDATA% is not needed.
!macro customInstall
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\kou-desktop-updater"
!macroend
