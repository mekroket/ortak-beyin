Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "node --no-warnings """ & scriptDir & "\desktop\launch-app.js"""
shell.Run cmd, 0, False
