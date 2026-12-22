; The daemon keeps its own files open, so stop it (and its Python worker) before replacing or
; removing them. The app itself is closed by Tauri's installer.
!macro NSIS_HOOK_PREINSTALL
  nsExec::Exec 'taskkill /F /T /IM local-search-daemon.exe'
  Pop $0
  Sleep 500
  ; A file dropped from a newer version must not linger from the old one.
  RMDir /r "$INSTDIR\runtime"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::Exec 'taskkill /F /T /IM local-search-daemon.exe'
  Pop $0
  Sleep 500
!macroend

; "Delete the application data" in the uninstaller also removes the index, settings and models.
!macro NSIS_HOOK_POSTUNINSTALL
  RMDir /r "$INSTDIR\runtime"
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    RMDir /r "$PROFILE\.local-search"
  ${EndIf}
!macroend
