Option Explicit

Dim sh, fso, dir, ps1, exe, cmd, rc, tempDir, logPath, outPath, errNum, errDesc, noMsgBox, ps1Esc, outEsc, captured, detailForLog, detailForBox
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = dir & "\launch-antigravity.ps1"
tempDir = sh.ExpandEnvironmentStrings("%TEMP%")
logPath = tempDir & "\bili-launcher-silent.log"
outPath = tempDir & "\bili-launcher-silent-" & fso.GetTempName() & ".log"
noMsgBox = (sh.ExpandEnvironmentStrings("%BILI_SILENT_NO_MSGBOX%") = "1")

Sub WriteSilentLog(path, msg)
  On Error Resume Next
  Dim st
  Set st = CreateObject("ADODB.Stream")
  If Err.Number = 0 Then
    Dim existing
    existing = ""
    If fso.FileExists(path) Then
      existing = ReadUtf8Text(path)
    End If
    st.Type = 2
    st.Charset = "utf-8"
    st.Open
    st.WriteText existing & Now & " " & msg & vbCrLf
    st.SaveToFile path, 2
    st.Close
  Else
    Err.Clear
    Dim ts
    Set ts = fso.OpenTextFile(path, 8, True)
    If Err.Number = 0 Then
      ts.WriteLine Now & " " & msg
      ts.Close
    End If
  End If
  Err.Clear
End Sub

Function ReadUtf8Text(path)
  ReadUtf8Text = ""
  If Not fso.FileExists(path) Then Exit Function
  On Error Resume Next
  Dim st
  Set st = CreateObject("ADODB.Stream")
  If Err.Number = 0 Then
    st.Type = 2
    st.Charset = "utf-8"
    st.Open
    st.LoadFromFile path
    ReadUtf8Text = st.ReadText(-1)
    st.Close
    If Err.Number = 0 Then Exit Function
  End If
  Err.Clear
  Dim ts
  Set ts = fso.OpenTextFile(path, 1, False)
  If Err.Number = 0 Then
    If Not ts.AtEndOfStream Then ReadUtf8Text = ts.ReadAll()
    ts.Close
  End If
  Err.Clear
End Function

Sub DeleteFileQuiet(path)
  On Error Resume Next
  If fso.FileExists(path) Then fso.DeleteFile path, True
  Err.Clear
End Sub

Function CleanSnippet(raw, maxLen)
  Dim s
  s = Replace(raw, ChrW(&HFEFF), "")
  s = Trim(s)
  If Len(s) > maxLen Then
    s = Left(s, maxLen) & vbCrLf & "... (truncated)"
  End If
  CleanSnippet = s
End Function

Sub NotifyFailure(logMsg, boxMsg)
  WriteSilentLog logPath, logMsg
  If Not noMsgBox Then
    MsgBox boxMsg & vbCrLf & vbCrLf & "Log: " & logPath, vbCritical, "Antigravity Launcher"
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
  NotifyFailure "Missing launcher script: " & ps1, "Missing launcher script: " & ps1
  WScript.Quit 1
End If

exe = FindPwsh()
If Len(exe) = 0 Then
  exe = "powershell.exe"
End If

ps1Esc = Replace(ps1, "'", "''")
outEsc = Replace(outPath, "'", "''")
cmd = """" & exe & """ -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command ""& { $ErrorActionPreference='Continue'; $global:LASTEXITCODE=0; $__code=0; try { & '" & ps1Esc & "' -Gui *>&1 | Out-File -FilePath '" & outEsc & "' -Encoding utf8; if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { $__code=[int]$LASTEXITCODE } elseif (-not $?) { $__code=1 } } catch { ($_ | Out-String) | Out-File -FilePath '" & outEsc & "' -Encoding utf8 -Append; $__code=1 }; exit $__code }"""

On Error Resume Next
rc = sh.Run(cmd, 0, True)
errNum = Err.Number
errDesc = Err.Description
On Error GoTo 0

If errNum <> 0 Then
  DeleteFileQuiet outPath
  NotifyFailure "Failed to start launcher (" & exe & "): Err=" & errNum & " " & errDesc, "Failed to start launcher (" & exe & "): Err=" & errNum & " " & errDesc
  WScript.Quit 1
End If

If rc <> 0 Then
  captured = ReadUtf8Text(outPath)
  DeleteFileQuiet outPath
  detailForLog = CleanSnippet(captured, 2000)
  detailForBox = CleanSnippet(captured, 600)
  If Len(detailForLog) > 0 Then
    NotifyFailure "Launcher exited with code " & rc & " (" & exe & ")" & vbCrLf & detailForLog, "Launcher exited with code " & rc & " (" & exe & ")" & vbCrLf & vbCrLf & detailForBox
  Else
    NotifyFailure "Launcher exited with code " & rc & " (" & exe & ")", "Launcher exited with code " & rc & " (" & exe & ")"
  End If
  WScript.Quit rc
End If

DeleteFileQuiet outPath
