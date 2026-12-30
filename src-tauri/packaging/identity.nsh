!define CLIPPER_IDENTITY_PACKAGE "${__FILEDIR__}\..\target\identity\identity.msix"

!macro NSIS_HOOK_POSTINSTALL
  SetOutPath "$INSTDIR"
  File /oname=identity.msix "${CLIPPER_IDENTITY_PACKAGE}"
  System::Call 'kernel32::SetEnvironmentVariableW(w "CLIPPER_INSTALL_DIR", w "$INSTDIR")'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = $\'Stop$\'; if ([Environment]::OSVersion.Version.Build -ge 19041) { $$path = $$env:CLIPPER_INSTALL_DIR; Add-AppxPackage -Path (Join-Path $$path $\'identity.msix$\') -ExternalLocation $$path }"'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "Windows could not register the app identity. You can still run ClipDive." /SD IDOK
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode != 1
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = $\'Stop$\'; Get-AppxPackage -Name MrRust.ClipDive | Remove-AppxPackage"'
    Pop $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Windows could not remove the app identity. Close ClipDive and retry." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  Delete "$INSTDIR\identity.msix"
!macroend
