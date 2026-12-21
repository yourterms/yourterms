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
;
; One rule keeps a working copy whatever is cut off or held: a copy is complete only while its mark,
; the uninstaller, is there; every install, this one's and earlier releases', writes it after all
; the other files, and removing a copy deletes it first and stops if it cannot; and nothing removes
; or overwrites a complete copy unless the other folder holds a complete copy at that moment.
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
  ; One installer at a time for these two folders, whatever started it: every profile's update and
  ; a person's own run use them. A mutex named for the folder; any failure to get it counts as
  ; another installer running, and this one stops before it changes anything.
  ${WordReplace} "$INSTDIR" "\" "/" "+" $R1
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "Global\YourTerms-Setup:$R1") p .r2 ?e'
  Pop $R2
  ${If} $2 = 0
  ${OrIf} $R2 <> 0
    ${Record} "another ${NAME} installer is running (error $R2); stopping, exit code 2"
    MessageBox MB_ICONSTOP "Another ${NAME} installer is running. Let it finish, then run this one again if you still need it." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ${If} $Attempt != ""
    ${Record} "started for attempt $Attempt"
    ; The app closes only once it has claimed this file, renaming it to $Attempt.accepted
    ; (runInstaller); this installer withdraws it before it gives up (Withdraw).
    FileOpen $R2 "$EXEDIR\$Attempt.taken" w
    FileClose $R2
  ${EndIf}
FunctionEnd

Function un.onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${NAME}"
FunctionEnd

; Withdraws this attempt's word that it took over, unless the app has claimed it: $Accepted is 1
; when the app had, and is closing for this installer.
Var Accepted
Function Withdraw
  StrCpy $Accepted 0
  ${If} $Attempt != ""
    Delete "$EXEDIR\$Attempt.taken"
    ${If} ${FileExists} "$EXEDIR\$Attempt.accepted"
      StrCpy $Accepted 1
    ${EndIf}
  ${EndIf}
FunctionEnd

; Sets the error flag while a process runs the .exe in folder $R9: Windows lets no one open a
; running program's .exe for writing.
Function Running
  ClearErrors
  ${If} ${FileExists} "$R9\${EXE}"
    FileOpen $R2 "$R9\${EXE}" a
    ${IfNot} ${Errors}
      FileClose $R2
    ${EndIf}
  ${EndIf}
FunctionEnd

; Removes the copy in folder $R7, whose other folder is $R8: not while a process runs it, and a
; complete one only while $R8 holds a complete copy; its mark first. Sets the error flag, with what
; stopped it in $R3, when it could not, having removed nothing but files of a copy no longer marked.
Function RemoveCopy
  StrCpy $R9 $R7
  Call Running
  ${If} ${Errors}
    StrCpy $R3 "a process runs ${EXE} there"
    SetErrors
    Return
  ${EndIf}
  ${If} ${FileExists} "$R7\${UNINSTALLER}"
    ${IfNot} ${FileExists} "$R8\${UNINSTALLER}"
      StrCpy $R3 "it is the only complete copy"
      SetErrors
      Return
    ${EndIf}
    Delete "$R7\${UNINSTALLER}"
    ${If} ${FileExists} "$R7\${UNINSTALLER}"
      StrCpy $R3 "its mark is held"
      SetErrors
      Return
    ${EndIf}
  ${EndIf}
  ClearErrors
  RMDir /r "$R7"
  ${If} ${FileExists} "$R7\*.*"
    StrCpy $R3 "a file in it is held"
    SetErrors
  ${EndIf}
FunctionEnd

; Puts the complete version in $INSTDIR.old back in $INSTDIR, removing what is there, trying for
; up to 30 seconds while a scanner or a process just ending still holds a file, and recording once
; that it waits. Sets the error flag when it could not.
Function PutBack
  StrCpy $R6 0
  ${Do}
    ClearErrors
    ${If} ${FileExists} "$INSTDIR\*.*"
      StrCpy $R7 "$INSTDIR"
      StrCpy $R8 "$INSTDIR.old"
      Call RemoveCopy
    ${EndIf}
    ${IfNot} ${Errors}
      StrCpy $R3 "${NAME}.old could not move back"
      Rename "$INSTDIR.old" "$INSTDIR"
      ${IfNot} ${Errors}
        Return
      ${EndIf}
    ${EndIf}
    ${If} $R6 = 0
      ${Record} "could not remove ${NAME} yet ($R3); trying again for 30 s"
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
  ${If} ${FileExists} "$INSTDIR.old\${UNINSTALLER}"
    Call PutBack
    ${If} ${Errors}
      ${Record} "could not put the earlier version back ($R3); trying to start it from ${NAME}.old"
      StrCpy $R5 "$INSTDIR.old"
    ${Else}
      StrCpy $R5 "$INSTDIR"
    ${EndIf}
  ${Else}
    StrCpy $R7 "$INSTDIR"
    StrCpy $R8 "$INSTDIR.old"
    Call RemoveCopy
    StrCpy $R5 ""
  ${EndIf}
  Call StartEarlier
FunctionEnd

; For an update, starts the version in $R5, if any, with the app's arguments, once this installer
; has withdrawn its word, and records what happened.
Function StartEarlier
  Call Withdraw
  ${If} $Record != ""
    ${If} $R5 == ""
      ${Record} "not installed; no complete version to start, exit code 2"
    ${Else}
      ClearErrors
      Exec '"$R5\${EXE}"$AppArgs'
      ${If} ${Errors}
        ${Record} "not installed; Windows did not start the version that was there either, exit code 2"
      ${Else}
        ${Record} "not installed; started the version that was there, exit code 2"
      ${EndIf}
    ${EndIf}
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
  ; First, no process may run the app from either folder. A person's install tries once; an update
  ; waits for the app that started it to close, up to 30 seconds, and once the app has claimed its
  ; word, as long again.
  StrCpy $R1 0
  StrCpy $R4 60
  ${Do}
    StrCpy $R3 "a process still runs ${EXE}"
    StrCpy $R9 "$INSTDIR"
    Call Running
    ${IfNot} ${Errors}
      StrCpy $R9 "$INSTDIR.old"
      Call Running
      ${IfNot} ${Errors}
        ${ExitDo}
      ${EndIf}
    ${EndIf}
    ${If} $Record == ""
      Goto stop
    ${EndIf}
    IntOp $R1 $R1 + 1
    ${If} $R1 >= $R4
      Call Withdraw
      ${If} $Accepted = 1
      ${AndIf} $R4 = 60
        StrCpy $R4 120
      ${Else}
        ${Record} "not installed: gave up after $R1 tries half a second apart, as $R3; exit code 2"
        Goto stop
      ${EndIf}
    ${EndIf}
    Sleep 500
  ${Loop}
  IntOp $R1 $R1 * 500
  ${Record} "${NAME} had closed after $R1 ms"

  ; What a run cut off (a shutdown, a killed installer) can have left: a complete version in
  ; $INSTDIR.old beside an install it did not finish goes back; one beside a complete install, or
  ; one that is not complete itself, is no longer needed.
  ${If} ${FileExists} "$INSTDIR.old\*.*"
    ${If} ${FileExists} "$INSTDIR.old\${UNINSTALLER}"
    ${AndIfNot} ${FileExists} "$INSTDIR\${UNINSTALLER}"
      ${Record} "found ${NAME}.old beside an unfinished install; putting it back"
      Call PutBack
      ${If} ${Errors}
        ${Record} "could not put it back ($R3); trying to start it from ${NAME}.old"
        StrCpy $R5 "$INSTDIR.old"
        Call StartEarlier
        Goto stop
      ${EndIf}
    ${Else}
      StrCpy $R7 "$INSTDIR.old"
      StrCpy $R8 "$INSTDIR"
      Call RemoveCopy
      ${If} ${Errors}
        ${Record} "could not remove ${NAME}.old ($R3)"
        Goto giveup
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; A complete version moves aside whole, to come back if the new one cannot be written or started:
  ; Windows lets no one move the folder while a process holds a file in it or works in it, so an
  ; update tries for up to 30 seconds. An unfinished one has nothing to keep.
  ${If} ${FileExists} "$INSTDIR\${UNINSTALLER}"
    StrCpy $R1 0
    ${Do}
      ClearErrors
      Rename "$INSTDIR" "$INSTDIR.old"
      ${IfNot} ${Errors}
        ${ExitDo}
      ${EndIf}
      IntOp $R1 $R1 + 1
      ${If} $Record == ""
      ${OrIf} $R1 >= 60
        ${Record} "gave up: a process holds a file in ${NAME}, or works in it"
        Goto giveup
      ${EndIf}
      Sleep 500
    ${Loop}
    ${Record} "moved the version there aside"
  ${ElseIf} ${FileExists} "$INSTDIR\*.*"
    StrCpy $R7 "$INSTDIR"
    StrCpy $R8 "$INSTDIR.old"
    Call RemoveCopy
    ${If} ${Errors}
      ${Record} "could not remove the unfinished copy ($R3)"
      Goto giveup
    ${EndIf}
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
  ; Nothing changed in $INSTDIR, where the app still is or was.
  StrCpy $R5 "$INSTDIR"
  ${IfNot} ${FileExists} "$INSTDIR\${UNINSTALLER}"
    StrCpy $R5 ""
  ${EndIf}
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

; Not while the app runs, and the mark first, as every removal of a copy.
Section "Uninstall"
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\${EXE}"
    FileOpen $R2 "$INSTDIR\${EXE}" a
    IfErrors locked
    FileClose $R2
  ${EndIf}
  Delete "$INSTDIR\${UNINSTALLER}"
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
