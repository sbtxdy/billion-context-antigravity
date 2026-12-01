Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = dir & "\launch-antigravity.ps1"
If sh.Run("cmd /c where pwsh >nul 2>&1", 0, True) = 0 Then
  exe = "pwsh.exe"
Else
  exe = "powershell.exe"
End If
sh.Run exe & " -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & ps1 & """ -Gui", 0, False
