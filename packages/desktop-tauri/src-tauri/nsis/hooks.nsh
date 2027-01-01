; Clean up the WebView2 bootstrapper/offline installer extracted into %TEMP%
; during installation. The WebView2 section runs before the Install section, so
; the files are no longer needed once NSIS_HOOK_POSTINSTALL runs.
!macro NSIS_HOOK_POSTINSTALL
  Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
  Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
!macroend

; The app registers the owlsend:// protocol handler in HKCU at startup; remove
; it on uninstall when it still points at this installation.
!macro NSIS_HOOK_POSTUNINSTALL
  ReadRegStr $0 HKCU "Software\Classes\owlsend\shell\open\command" ""
  StrCmp $0 "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"" 0 +2
  DeleteRegKey HKCU "Software\Classes\owlsend"
!macroend
