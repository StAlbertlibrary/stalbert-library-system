Set oShell = CreateObject("WScript.Shell")
Set oFSO   = CreateObject("Scripting.FileSystemObject")

scriptDir  = oFSO.GetParentFolderName(WScript.ScriptFullName)
serverFile = scriptDir & "\server.js"
nodeExe    = "C:\Program Files\nodejs\node.exe"
logFile    = scriptDir & "\library-server.log"

' Kill any previous instance on port 3000
oShell.Run "cmd /c for /f ""tokens=5"" 3000') do taskkill /F /PID p >nul 2>&1", 0, True

' Start the server silently (window hidden)
cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & serverFile & Chr(34)
oShell.CurrentDirectory = scriptDir
oShell.Run cmd, 0, False
