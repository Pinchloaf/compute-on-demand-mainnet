' Compute on Demand seller, hidden (Startup-folder shortcut). Args: node.exe, cli.js, data folder.
' Runs "node cli.js seller" with no window. The seller exits with 0 when it should stay off (stopped by the owner,
' selling turned off in the setup, or another seller already running): then this loop ends too. Any other exit
' (crash, network or RPC down at start) restarts it after 20 seconds.
Set sh = CreateObject("WScript.Shell")
nodeExe = WScript.Arguments(0)
cli = WScript.Arguments(1)
dataDir = WScript.Arguments(2)
sh.Environment("PROCESS")("COD_EASY_HOME") = dataDir
logFile = dataDir & "\seller\seller.log"
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FolderExists(dataDir & "\seller") Then WScript.Quit 0
Do
  ' keep the log small: at 5 MB the old one becomes seller.log.1
  If fso.FileExists(logFile) Then
    If fso.GetFile(logFile).Size > 5242880 Then
      If fso.FileExists(logFile & ".1") Then fso.DeleteFile logFile & ".1", True
      fso.MoveFile logFile, logFile & ".1"
    End If
  End If
  code = sh.Run("cmd.exe /c """"" & nodeExe & """ """ & cli & """ seller >> """ & logFile & """ 2>&1""", 0, True)
  If code = 0 Then Exit Do
  WScript.Sleep 20000
Loop
