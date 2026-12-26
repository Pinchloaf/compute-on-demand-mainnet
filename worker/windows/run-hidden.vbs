' Runs "node <cli.cjs> run" with no console window (headless mode). Restarts it if it exits,
' unless the owner/agent ran "cod-worker stop" (control.json "stopped": true).
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
cli = WScript.Arguments(0)
control = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\ComputeOnDemand\control.json"
Do
  sh.Run "node """ & cli & """ run", 0, True
  stopped = False
  If fso.FileExists(control) Then
    txt = fso.OpenTextFile(control).ReadAll()
    If InStr(Replace(txt, " ", ""), """stopped"":true") > 0 Then stopped = True
  End If
  If stopped Then Exit Do
  WScript.Sleep 15000
Loop
