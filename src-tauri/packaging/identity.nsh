VIAddVersionKey "CompanyName" "$%CLIPDIVE_PUBLISHER%"
!if "$%CLIPDIVE_BUILD_MODE%" == "local"
  !define CLIPDIVE_REGISTER "Add-AppxPackage -Register -Path (Join-Path $$path 'ClipDiveIdentity\AppxManifest.xml') -ExternalLocation $$path"
  !define CLIPDIVE_REQUIREMENT "The local installer requires Windows Developer Mode. For other computers use a signed installer."
!else if "$%CLIPDIVE_BUILD_MODE%" == "signed"
  !define CLIPDIVE_REGISTER "Add-AppxPackage -Path (Join-Path $$path 'identity.msix') -ExternalLocation $$path"
  !define CLIPDIVE_REQUIREMENT "Check that Windows trusts the package signature and close any running copies of ClipDive."
!else
  !error "Build ClipDive with npm run setup:local or npm run setup:signed -- -Thumbprint <certificate>."
!endif

!macro ClipDivePowerShell
  ; Use 64-bit Windows PowerShell from the 32-bit NSIS process.
  StrCpy $1 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists "$1" +2
  StrCpy $1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  SetOutPath "$INSTDIR"
  SetDetailsView show
  System::Call 'kernel32::SetEnvironmentVariableW(w "CLIPPER_INSTALL_DIR", w "$INSTDIR")'
  registerIdentity:
  DetailPrint "Registering ClipDive with Windows..."
  !insertmacro ClipDivePowerShell
  nsExec::ExecToLog `"$1" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = 'Stop'; $$path = $$env:CLIPPER_INSTALL_DIR; ${CLIPDIVE_REGISTER}; if (!(Get-AppxPackage -Name $%CLIPDIVE_PACKAGE_NAME%)) { exit 1 }"`
  Pop $0
  ${If} $0 != 0
    MessageBox MB_RETRYCANCEL|MB_ICONSTOP "Windows could not register ClipDive. ${CLIPDIVE_REQUIREMENT}" /SD IDCANCEL IDRETRY registerIdentity
    Abort "ClipDive registration failed."
  ${EndIf}
  installRuntime:
  DetailPrint "Preparing media tools and AI models. New installations download several GB and require internet access."
  nsExec::ExecToLog '"$INSTDIR\ClipDive.exe" --prepare-runtime'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_RETRYCANCEL|MB_ICONSTOP "ClipDive could not prepare all components. Check the details, available space and connection, then retry." /SD IDCANCEL IDRETRY installRuntime
    Abort "ClipDive component installation incomplete."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode != 1
    !insertmacro ClipDivePowerShell
    nsExec::ExecToLog '"$1" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = $\'Stop$\'; Get-AppxPackage -Name $%CLIPDIVE_PACKAGE_NAME% | Remove-AppxPackage"'
    Pop $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Windows could not remove the app identity. Close ClipDive and retry." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend
