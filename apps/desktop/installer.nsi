; The desktop app's Windows installer (docs/releasing.md#the-windows-app): a one-click, per-user
; install of the app that `electron-forge package --platform=win32 --arch=x64` wrote to out/, built
; on Linux by `just desktop-installer`, which gives VERSION from package.json.

!include MUI2.nsh

!define NAME "YourTerms"
!define EXE "${NAME}.exe"
!define UNINSTALLER "Uninstall ${NAME}.exe"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NAME}"

Unicode true
Name "${NAME}"
OutFile "out\${NAME}-Setup-${VERSION}-x64.exe"
; Per user: no administrator prompt, and the app, its shortcuts and its uninstall entry are the
; user's own (the user's Programs folder, Start menu and HKCU).
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
SetCompressor /SOLID lzma
ShowInstDetails nevershow
ShowUninstDetails nevershow
; The install page closes by itself when it ends, so the app opens at once (.onInstSuccess).
AutoCloseWindow true

!define MUI_ICON "icon\icon.ico"
!define MUI_UNICON "icon\icon.ico"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; Windows wants four numbers here; a release version has three (docs/releasing.md#versions).
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "${NAME} installer"
VIAddVersionKey "LegalCopyright" "YourTerms"

; The folder is always this one, never one given with /D or the folder a copied uninstaller runs
; from, because installing and uninstalling delete the whole folder first.
Function .onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${NAME}"
FunctionEnd

Function un.onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${NAME}"
FunctionEnd

Section
  ; Over an earlier version, so no file of it stays behind. The app's data is elsewhere
  ; (%APPDATA%\YourTerms) and stays. A file that cannot go or be written, such as the .exe of the
  ; running app, which is tried first, stops the install before the new version is registered,
  ; even under /S, where NSIS would otherwise skip it.
  ClearErrors
  Delete "$INSTDIR\${EXE}"
  IfErrors locked
  RMDir /r "$INSTDIR"
  SetOutPath "$INSTDIR"
  File /r "out\${NAME}-win32-x64\*"
  WriteUninstaller "$INSTDIR\${UNINSTALLER}"
  IfErrors locked
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\${EXE}"
  CreateShortcut "$DESKTOP\${NAME}.lnk" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "YourTerms"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTALLER}" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  Return
locked:
  MessageBox MB_ICONSTOP "${NAME} could not replace its files. Close ${NAME} and run this installer again." /SD IDOK
  SetErrorLevel 2
  Abort
SectionEnd

; A one-click install opens the app when it ends, as Slack's and Signal's do; a silent one (/S),
; as an update will run it, leaves that to the app.
Function .onInstSuccess
  IfSilent +2
  Exec '"$INSTDIR\${EXE}"'
FunctionEnd

; As installing: the .exe first, and the shortcuts and the entry go only once every file has.
Section "Uninstall"
  ClearErrors
  Delete "$INSTDIR\${EXE}"
  IfErrors locked
  RMDir /r "$INSTDIR"
  IfErrors locked
  Delete "$SMPROGRAMS\${NAME}.lnk"
  Delete "$DESKTOP\${NAME}.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Return
locked:
  MessageBox MB_ICONSTOP "${NAME} could not remove its files. Close ${NAME} and uninstall it again." /SD IDOK
  SetErrorLevel 2
  Abort
SectionEnd
