Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptDir)
cmd = "node --no-warnings """ & rootDir & "\server\index.js"""
shell.Run cmd, 0, False
