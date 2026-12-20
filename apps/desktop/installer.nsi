; The desktop app's Windows installer (docs/releasing.md#the-windows-app): a one-click, per-user
; install of the app that `electron-forge package --platform=win32 --arch=x64` wrote to out/, built
; on Linux by `just desktop-installer`, which gives VERSION from package.json.

!include MUI2.nsh
!include FileFunc.nsh
!include WordFunc.nsh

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

; Set when the app's updater started this installer, as `/S --updated` followed by the arguments
; the app was started with (runInstaller in src/main/updates.ts): the record of update attempts,
; Updates\update.log beside the handover folder this installer runs from, and those arguments, to
; start the app with again.
Var Record
Var AppArgs

; Adds a line, with the time in UTC, to the record of update attempts, when there is one.
Function Record
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  StrCmp $Record "" done
  ${GetTime} "" "LS" $1 $2 $3 $4 $5 $6 $7
  FileOpen $8 $Record a
  StrCmp $8 "" done
  FileSeek $8 0 END
  FileWrite $8 "$3-$2-$1 $5:$6:$7Z installer ${VERSION}: $0$\r$\n"
  FileClose $8
done:
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd
!macro Record text
  Push `${text}`
  Call Record
!macroend
!define Record "!insertmacro Record"

; The folder is always this one, never one given with /D or the folder a copied uninstaller runs
; from, because installing and uninstalling replace the whole folder.
Function .onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${NAME}"
  ${GetParameters} $R0
  ClearErrors
  ; The space after it keeps what follows --updated from being empty when the app had no arguments.
  ${WordFind} "$R0 " "--updated" "E+1}" $AppArgs
  IfErrors done
  StrCpy $Record "$EXEDIR\..\update.log"
  ; The updater waits for this line before the app quits (runInstaller).
  ${Record} "started with $R0"
done:
FunctionEnd

Function un.onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${NAME}"
FunctionEnd

Section
  ; An earlier version is moved aside whole, as $INSTDIR.old, so that it comes back if the new one
  ; cannot be written. Only once none of the app's processes runs: Windows lets no one open the
  ; .exe for writing while a process runs it, and lets no one move the folder while a process holds
  ; a file in it or works in it, but does let a running program's folder move. A person's install
  ; tries once; an update waits for the app that started it to close, up to 30 seconds.
  IfFileExists "$INSTDIR\*.*" 0 write
  RMDir /r "$INSTDIR.old"
  StrCpy $R1 0
wait:
  ClearErrors
  StrCpy $R3 "a process still runs ${EXE}"
  IfFileExists "$INSTDIR\${EXE}" 0 move
  FileOpen $R2 "$INSTDIR\${EXE}" a
  IfErrors retry
  FileClose $R2
move:
  StrCpy $R3 "a process holds a file in $INSTDIR, or works in it"
  Rename "$INSTDIR" "$INSTDIR.old"
  IfErrors retry moved
retry:
  StrCmp $Record "" locked
  IntOp $R1 $R1 + 1
  IntCmp $R1 60 timeout
  Sleep 500
  Goto wait
timeout:
  ${Record} "gave up after 30 s: $R3"
  Goto locked
moved:
  IntOp $R1 $R1 * 500
  ${Record} "${NAME} had closed; moved the version there aside after $R1 ms"

write:
  ClearErrors
  SetOutPath "$INSTDIR"
  File /r "out\${NAME}-win32-x64\*"
  WriteUninstaller "$INSTDIR\${UNINSTALLER}"
  IfErrors failed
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
  RMDir /r "$INSTDIR.old"
  StrCmp $Record "" done
  ${Record} "installed; starting it, exit code 0"
  Exec '"$INSTDIR\${EXE}"$AppArgs'
done:
  Return

failed:
  ${Record} "could not write its files; putting the earlier version back"
  ; Out of the folder, so that it can go.
  SetOutPath "$EXEDIR"
  RMDir /r "$INSTDIR"
  IfFileExists "$INSTDIR.old\*.*" 0 locked
  ClearErrors
  Rename "$INSTDIR.old" "$INSTDIR"
  IfErrors 0 locked
  ${Record} "could not put the earlier version back: it is in $INSTDIR.old"
locked:
  StrCmp $Record "" stop
  ${Record} "not installed; starting the version that was there, exit code 2"
  Exec '"$INSTDIR\${EXE}"$AppArgs'
stop:
  MessageBox MB_ICONSTOP "${NAME} could not replace its files. Close ${NAME} and run this installer again." /SD IDOK
  SetErrorLevel 2
  Abort
SectionEnd

; A person's one-click install opens the app when it ends, as Slack's and Signal's do; a silent one
; (/S) opens nothing, and an update opens the app itself (above).
Function .onInstSuccess
  IfSilent +2
  Exec '"$INSTDIR\${EXE}"'
FunctionEnd

; The .exe first, and the shortcuts and the entry go only once every file has.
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
