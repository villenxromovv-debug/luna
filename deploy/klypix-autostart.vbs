' Klypix autostart wrapper. Runs the PowerShell launcher without a console window.
' Place this file in shell:startup (see install_autostart.ps1).

Option Explicit

Dim fso, shell, scriptDir, ps1
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = scriptDir & "\start_klypix.ps1"

If Not fso.FileExists(ps1) Then
    WScript.Quit 1
End If

shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """", 0, False
