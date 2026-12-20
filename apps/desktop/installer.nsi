; The desktop app's Windows installer (docs/releasing.md#the-windows-app): a one-click, per-user
; install of the app that `electron-forge package --platform=win32 --arch=x64` wrote to out/, built
; on Linux by `just desktop-installer`, which gives VERSION from package.json.

!include MUI2.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!include LogicLib.nsh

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

; Set when the app's updater started this installer, as `/S --attempt=<id> --updated` followed by
; the arguments the app was started with (runInstaller in src/main/updates.ts): the record of update
; attempts, Updates\update.log beside the handover folder this installer runs from; the attempt,
; whose file there tells the app this installer took over; and those arguments, to start the app
; with again. The record names files, never paths or the arguments' values.
Var Record
Var Attempt
Var AppArgs
; Set once the section has handled its own failure, so .onInstFailed does not handle it again.
Var Handled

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
; from, because installing and uninstalling replace the whole folder. Beside it, $INSTDIR.old holds
; the version an install replaced, until the new version has started (the app's start removes it).
; A copy is complete when it holds the uninstaller, which every install, this one's and earlier
; releases', writes after all the other files.
Function .onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${NAME}"
  ${GetParameters} $R0
  ClearErrors
  ; The space after it keeps what follows --updated from being empty when the app had no arguments.
  ${WordFind} "$R0 " "--updated" "E+1}" $AppArgs
  ${IfNot} ${Errors}
    StrCpy $Record "$EXEDIR\..\update.log"
    ${WordFind} "$R0 " "--attempt=" "E+1}" $Attempt
    ${WordFind} "$Attempt" " " "+1" $Attempt
  ${EndIf}
  ; One installer at a time for this account, as every profile and a person's own run use the same
  ; two folders: a second one stops before it changes anything.
  ReadEnvStr $R1 USERNAME
  System::Call 'kernel32::CreateMutex(p 0, i 1, t "Global\YourTerms-Setup-$R1") p .r2 ?e'
  Pop $R2
  ${If} $R2 = 183
    ${Record} "another ${NAME} installer is running; stopping, exit code 2"
    MessageBox MB_ICONSTOP "Another ${NAME} installer is running. Let it finish, then run this one again if you still need it." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ${If} $Attempt != ""
    ${Record} "started for attempt $Attempt"
    ; The app closes only once this file is there (runInstaller).
    FileOpen $R2 "$EXEDIR\$Attempt.taken" w
    FileClose $R2
  ${EndIf}
FunctionEnd

Function un.onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${NAME}"
FunctionEnd

; Puts the version in $INSTDIR.old back in $INSTDIR, removing what is there, trying for up to 30
; seconds, as a scanner or a process just ending may still hold a file. Sets the error flag when it
; could not. Only for a complete $INSTDIR.old, so nothing removes the only complete copy.
Function PutBack
  StrCpy $R6 0
  ${Do}
    RMDir /r "$INSTDIR"
    ${IfNot} ${FileExists} "$INSTDIR\*.*"
      ClearErrors
      Rename "$INSTDIR.old" "$INSTDIR"
      ${IfNot} ${Errors}
        Return
      ${EndIf}
    ${EndIf}
    IntOp $R6 $R6 + 1
    ${If} $R6 >= 60
      SetErrors
      Return
    ${EndIf}
    Sleep 500
  ${Loop}
FunctionEnd

; After a failed install: puts the earlier version back when there is a complete one, and starts
; it for an update. Never the unfinished copy: when it cannot be put back, the earlier version
; starts from where it is, and the next run puts it back first.
Function Restore
  ; Out of the folder, so that it can go.
  SetOutPath "$EXEDIR"
  StrCpy $R5 "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR.old\${UNINSTALLER}"
    Call PutBack
    ${If} ${Errors}
      ${Record} "could not put the earlier version back; starting it from ${NAME}.old"
      StrCpy $R5 "$INSTDIR.old"
    ${EndIf}
  ${Else}
    RMDir /r "$INSTDIR"
    StrCpy $R5 ""
  ${EndIf}
  Call StartEarlier
FunctionEnd

; For an update, starts the version in $R5, if any, with the app's arguments.
Function StartEarlier
  ${If} $Record != ""
  ${AndIf} $R5 != ""
    ClearErrors
    Exec '"$R5\${EXE}"$AppArgs'
    ${If} ${Errors}
      ${Record} "Windows did not start the version that was there either"
    ${EndIf}
    ${Record} "not installed; started the version that was there, exit code 2"
  ${EndIf}
FunctionEnd

; NSIS itself ends the install when writing a file fails part-way, as on a full disk, and calls
; this; the section's own failures were handled before.
Function .onInstFailed
  ${If} $Handled != 1
    ${Record} "the install stopped while writing its files; putting the earlier version back"
    Call Restore
  ${EndIf}
FunctionEnd

Section
  ; First, what a run cut off (a shutdown, a killed installer) can have left: a complete version in
  ; $INSTDIR.old beside an install it did not finish goes back; one beside a complete install, or
  ; one that is not complete itself, is no longer needed.
  ${If} ${FileExists} "$INSTDIR.old\*.*"
    ${If} ${FileExists} "$INSTDIR.old\${UNINSTALLER}"
    ${AndIfNot} ${FileExists} "$INSTDIR\${UNINSTALLER}"
      ${Record} "found ${NAME}.old beside an unfinished install; putting it back"
      Call PutBack
      ${If} ${Errors}
        ${Record} "could not put it back; starting it from ${NAME}.old"
        StrCpy $R5 "$INSTDIR.old"
        Call StartEarlier
        Goto stop
      ${EndIf}
    ${Else}
      RMDir /r "$INSTDIR.old"
    ${EndIf}
  ${EndIf}

  ; A complete version moves aside whole, to come back if the new one cannot be written or started,
  ; once none of the app's processes runs: Windows lets no one open the .exe for writing while a
  ; process runs it, and lets no one move the folder while a process holds a file in it or works in
  ; it, but does let a running program's folder move. A person's install tries once; an update waits
  ; for the app that started it to close, up to 30 seconds. An unfinished one has nothing to keep.
  ${If} ${FileExists} "$INSTDIR\${UNINSTALLER}"
    StrCpy $R1 0
    ${Do}
      ClearErrors
      StrCpy $R3 "a process still runs ${EXE}"
      FileOpen $R2 "$INSTDIR\${EXE}" a
      ${IfNot} ${Errors}
        FileClose $R2
        StrCpy $R3 "a process holds a file in ${NAME}, or works in it"
        Rename "$INSTDIR" "$INSTDIR.old"
        ${IfNot} ${Errors}
          ${ExitDo}
        ${EndIf}
      ${EndIf}
      ${If} $Record == ""
        Goto giveup
      ${EndIf}
      IntOp $R1 $R1 + 1
      ${If} $R1 >= 60
        ${Record} "gave up after 30 s: $R3"
        Goto giveup
      ${EndIf}
      Sleep 500
    ${Loop}
    IntOp $R1 $R1 * 500
    ${Record} "${NAME} had closed; moved the version there aside after $R1 ms"
  ${ElseIf} ${FileExists} "$INSTDIR\*.*"
    RMDir /r "$INSTDIR"
  ${EndIf}

  ClearErrors
  SetOutPath "$INSTDIR"
  File /r "out\${NAME}-win32-x64\*"
  IfErrors failed
  ; Last, as the mark of a complete copy.
  WriteUninstaller "$INSTDIR\${UNINSTALLER}"
  IfErrors failed
  ; An update starts the new version; when Windows will not start it, the earlier one comes back.
  ; Whether it then keeps running, Windows does not say: the earlier version stays beside it until
  ; its start removes it.
  ${If} $Record != ""
    ClearErrors
    Exec '"$INSTDIR\${EXE}"$AppArgs'
    ${If} ${Errors}
      ${Record} "Windows did not start the new version; putting the earlier one back"
      Goto restore
    ${EndIf}
  ${EndIf}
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
  ${Record} "installed and started it, exit code 0"
  Return

failed:
  ${Record} "could not write its files; putting the earlier version back"
restore:
  Call Restore
  Goto stop
giveup:
  StrCpy $R5 "$INSTDIR"
  Call StartEarlier
stop:
  StrCpy $Handled 1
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
  RMDir /r "$INSTDIR.old"
  Delete "$SMPROGRAMS\${NAME}.lnk"
  Delete "$DESKTOP\${NAME}.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Return
locked:
  MessageBox MB_ICONSTOP "${NAME} could not remove its files. Close ${NAME} and uninstall it again." /SD IDOK
  SetErrorLevel 2
  Abort
SectionEnd
