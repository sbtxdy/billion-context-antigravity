Option Explicit

Dim sh, fso, dir, ps1, exe, cmd, rc, logPath, errNum, errDesc, noMsgBox
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = dir & "\launch-antigravity.ps1"
logPath = sh.ExpandEnvironmentStrings("%TEMP%") & "\bili-launcher-silent.log"
noMsgBox = (sh.ExpandEnvironmentStrings("%BILI_SILENT_NO_MSGBOX%") = "1")

Sub WriteSilentLog(path, msg)
  On Error Resume Next
  Dim ts
  Set ts = fso.OpenTextFile(path, 8, True)
  If Err.Number = 0 Then
    ts.WriteLine Now & " " & msg
    ts.Close
  End If
  Err.Clear
End Sub

Sub NotifyFailure(msg)
  WriteSilentLog logPath, msg
  If Not noMsgBox Then
    MsgBox msg & vbCrLf & vbCrLf & "Log: " & logPath, vbCritical, "Antigravity Launcher"
  End If
End Sub

Function FindPwsh()
  Dim candidates(3), i, envPath, parts, part, p, full
  candidates(0) = sh.ExpandEnvironmentStrings("%ProgramFiles%\PowerShell\7\pwsh.exe")
  candidates(1) = sh.ExpandEnvironmentStrings("%ProgramFiles%\PowerShell\7-preview\pwsh.exe")
  candidates(2) = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\PowerShell\7\pwsh.exe")
  candidates(3) = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe")

  For i = 0 To 2
    If fso.FileExists(candidates(i)) Then
      FindPwsh = candidates(i)
      Exit Function
    End If
  Next

  envPath = sh.ExpandEnvironmentStrings("%PATH%")
  parts = Split(envPath, ";")
  For Each part In parts
    p = Trim(Replace(part, """", ""))
    If Len(p) > 0 Then
      If Right(p, 1) <> "\" Then p = p & "\"
      full = p & "pwsh.exe"
      If fso.FileExists(full) Then
        FindPwsh = full
        Exit Function
      End If
    End If
  Next

  If fso.FileExists(candidates(3)) Then
    FindPwsh = candidates(3)
    Exit Function
  End If

  FindPwsh = ""
End Function

If Not fso.FileExists(ps1) Then
  NotifyFailure "Missing launcher script: " & ps1
  WScript.Quit 1
End If

exe = FindPwsh()
If Len(exe) = 0 Then
  exe = "powershell.exe"
End If

cmd = """" & exe & """ -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & ps1 & """ -Gui"

On Error Resume Next
rc = sh.Run(cmd, 0, True)
errNum = Err.Number
errDesc = Err.Description
On Error GoTo 0

If errNum <> 0 Then
  NotifyFailure "Failed to start launcher (" & exe & "): Err=" & errNum & " " & errDesc
  WScript.Quit 1
End If

If rc <> 0 Then
  NotifyFailure "Launcher exited with code " & rc & " (" & exe & ")"
  WScript.Quit rc
End If
