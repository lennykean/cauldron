Target amd64-unicode
!include "x64.nsh"

Name "Cauldron Bridge"
Caption "Cauldron Bridge"
OutFile "${OUTPUT}"
RequestExecutionLevel user
CRCCheck force
; The release check compares the embedded executable with the Rust build byte for byte.
SetCompress off
ShowInstDetails nevershow
CompletedText "Installed"
Page instfiles

Var destination
Var staged
Var flags

; Reject junctions, symlinks and unexpected file types before creating anything.
!macro CheckPath path type
  System::Call 'kernel32::GetFileAttributesW(w "${path}") i.r0'
  ${If} $0 != -1
    IntOp $0 $0 & 0x410 ; FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY
    StrCmp $0 ${type} 0 unavailable
  ${EndIf}
!macroend

Function .onInit
  ${If} ${Silent}
    SetErrorLevel 1602
    Abort
  ${EndIf}
  ${Unless} ${IsNativeAMD64}
    MessageBox MB_ICONSTOP "Windows x64 required."
    Abort
  ${EndUnless}

  ; A /D switch must not change the path used by the launch command.
  SetShellVarContext current
  StrCmp "$LOCALAPPDATA" "" unavailable
  StrCpy $INSTDIR "$LOCALAPPDATA\Cauldron\bin"
  StrCpy $destination "$INSTDIR\cauldron-bridge.exe"
  !insertmacro CheckPath "$LOCALAPPDATA\Cauldron" 16
  !insertmacro CheckPath "$INSTDIR" 16
  !insertmacro CheckPath "$destination" 0
  ${If} ${FileExists} "$destination"
    StrCpy $flags 9 ; MOVEFILE_WRITE_THROUGH | MOVEFILE_REPLACE_EXISTING
    StrCpy $0 "Replace Cauldron Bridge"
  ${Else}
    StrCpy $flags 8 ; A file created after this prompt must not be replaced.
    StrCpy $0 "Install Cauldron Bridge"
  ${EndIf}
  MessageBox MB_OKCANCEL|MB_DEFBUTTON2 "$0$\r$\n$\r$\n$destination" IDOK confirmed
  SetErrorLevel 1602
  Abort

unavailable:
  MessageBox MB_ICONSTOP "Installation path unavailable."
  Abort
confirmed:
FunctionEnd

Section
  ClearErrors
  CreateDirectory "$INSTDIR"
  IfErrors failed
  GetTempFileName $staged "$INSTDIR"
  IfErrors failed
  ; Never truncate the installed file. A locked bridge leaves its predecessor intact.
  SetOverwrite try
  File "/oname=$staged" "${BRIDGE}"
  IfErrors cleanup
  System::Call 'kernel32::MoveFileExW(w "$staged", w "$destination", i $flags) i.r0'
  StrCmp $0 1 done
cleanup:
  Delete "$staged"
failed:
  MessageBox MB_ICONSTOP "Installation failed.$\r$\n$\r$\n$destination"
  ; Abort leaves the progress window titled Completed even when the move failed.
  SetErrorLevel 2
  Quit
done:
SectionEnd
