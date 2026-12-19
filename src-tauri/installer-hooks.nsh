; Installs straight over an older Velocine. Without this, Tauri's installer asks first
; and has "Uninstall before installing" selected.

Var UpdatingInPlace

!define MUI_CUSTOMFUNCTION_GUIINIT SkipQuestionsWhenUpdating

; This hook sits after the installer's own variables and pages, so the function can use them.
!macro NSIS_HOOK_PREFINISHPAGE
  Function SkipQuestionsWhenUpdating
    ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${If} $ExistingVersion != ""
    ${AndIf} $PassiveMode <> 1
      nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
      Pop $VersionCompareResult
      ${If} $VersionCompareResult = 1
        StrCpy $UpdatingInPlace 1
        StrCpy $PassiveMode 1 ; skips the pages
        StrCpy $UpdateMode 1  ; keeps the old version instead of uninstalling it
      ${EndIf}
    ${EndIf}
  FunctionEnd
!macroend

; From here on as usual: ask before closing a running Velocine, and show the last page.
!macro NSIS_HOOK_PREINSTALL
  ${If} $UpdatingInPlace = 1
    StrCpy $PassiveMode 0
    StrCpy $UpdateMode 0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $UpdatingInPlace = 1
    SetAutoClose true
  ${EndIf}
!macroend
