Option Explicit

Dim shell, processEnvironment, nodePath, exitCode
Set shell = CreateObject("WScript.Shell")
Set processEnvironment = shell.Environment("Process")
nodePath = WScript.Arguments.Item(0)
processEnvironment("TVBOX_OPEN") = "0"

' Hide the console and return Node's exit code to Task Scheduler.
exitCode = shell.Run(Chr(34) & nodePath & Chr(34) & " server.mjs", 0, True)
WScript.Quit exitCode
