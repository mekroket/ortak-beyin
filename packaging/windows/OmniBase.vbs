' OmniBase launcher for the installed Windows app.
' Starts the private Node.js runtime with the app; notes live in %USERPROFILE%\OmniBase.
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
installDir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = installDir & "\runtime\node.exe"
launcher = installDir & "\app\desktop\launch-app.js"

If Not fso.FileExists(nodeExe) Then
  MsgBox "OmniBase is not installed correctly (Node.js runtime missing). Please run OmniBase-Setup.exe again." & vbCrLf & vbCrLf & _
         "OmniBase dogru kurulmamis (Node.js bulunamadi). Lutfen OmniBase-Setup.exe dosyasini yeniden calistir.", 16, "OmniBase"
  WScript.Quit 1
End If

Set env = shell.Environment("PROCESS")
env("OMNIBASE_DATA_HOME") = shell.ExpandEnvironmentStrings("%USERPROFILE%") & "\OmniBase"
shell.CurrentDirectory = installDir & "\app"
shell.Run """" & nodeExe & """ --no-warnings """ & launcher & """", 0, False
