Unicode true
!include "MUI2.nsh"
!include "x64.nsh"

Name "Spacedive"
OutFile "Spacedive-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\Spacedive"
RequestExecutionLevel user
SetCompressor /SOLID zlib
ShowInstDetails show
ShowUninstDetails show

!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Spacedive"
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Spacedive.exe"
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Spacedive needs 64-bit Windows."
    Abort
  ${EndIf}
FunctionEnd

Section "Spacedive"
  SetShellVarContext current
  SetRegView 64
  SetOutPath "$INSTDIR"
  File /r "payload\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\Spacedive"
  CreateShortCut "$SMPROGRAMS\Spacedive\Spacedive.lnk" "$INSTDIR\Spacedive.exe" "" "$INSTDIR\icon.ico"
  CreateShortCut "$SMPROGRAMS\Spacedive\Install offline speech.lnk" "$INSTDIR\install-voice.cmd" "" "$INSTDIR\icon.ico"
  CreateShortCut "$SMPROGRAMS\Spacedive\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "Spacedive"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\icon.ico"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
  Delete "$SMPROGRAMS\Spacedive\Spacedive.lnk"
  Delete "$SMPROGRAMS\Spacedive\Install offline speech.lnk"
  Delete "$SMPROGRAMS\Spacedive\Uninstall.lnk"
  RMDir "$SMPROGRAMS\Spacedive"
  DeleteRegKey HKCU "${UNKEY}"
  !include "uninstall-files.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
