; Clean up the WebView2 bootstrapper/offline installer extracted into %TEMP%
; during installation. The WebView2 section runs before the Install section, so
; the files are no longer needed once NSIS_HOOK_POSTINSTALL runs.
!macro NSIS_HOOK_POSTINSTALL
  Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
  Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
!macroend

; Remove every session token the app stored in the Windows Credential Manager.
; Tokens are Generic credentials whose target starts with `owlsend.auth:`
; (`owlsend.auth:<canonical server>` in src/credentials.rs), one per server the
; user signed in to. CredEnumerateW matches the whole prefix, and CredDeleteW
; removes each entry; both are called from the 32-bit NSIS uninstaller, where
; CREDENTIALW.TargetName sits at offset 8 (after Flags and Type).
Function un.DeleteOwlsendCredentials
  StrCpy $1 0
  System::Call 'advapi32::CredEnumerateW(w "owlsend.auth:*", i 0, *i .r0, *p .r1) i .r2'
  StrCmp $2 0 done
  StrCpy $3 0
  loop:
    IntCmp $3 $0 done
    IntOp $4 $3 * 4
    IntOp $4 $4 + $1
    System::Call '*$4(p .r5)'
    IntOp $6 $5 + 8
    System::Call '*$6(p .r7)'
    System::Call 'advapi32::CredDeleteW(p $7, i 1, i 0)'
    IntOp $3 $3 + 1
    Goto loop
  done:
  StrCmp $1 0 +2
    System::Call 'advapi32::CredFree(p $1)'
FunctionEnd

; The app registers the owlsend:// protocol handler in HKCU at startup; remove
; it on uninstall when it still points at this installation. Also remove any
; WebView2 temp leftovers and, when the user asked to delete app data (the
; `Delete the application data` checkbox or `/DELETEAPPDATA`), the stored
; session tokens. Plain uninstalls and `/UPDATE` keep both app data and tokens.
!macro NSIS_HOOK_POSTUNINSTALL
  ReadRegStr $0 HKCU "Software\Classes\owlsend\shell\open\command" ""
  StrCmp $0 "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"" 0 +2
  DeleteRegKey HKCU "Software\Classes\owlsend"

  Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
  Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"

  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    Call un.DeleteOwlsendCredentials
  ${EndIf}
!macroend
