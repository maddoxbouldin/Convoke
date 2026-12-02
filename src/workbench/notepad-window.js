'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const execute = promisify(execFile);
const states = ['minimize', 'maximize', 'restore'];

const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class NotepadWindow {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr command, IntPtr payload, uint flags, uint timeout, out UIntPtr result);
}
'@
$paths = @((Join-Path $env:SystemRoot 'System32\notepad.exe'), (Join-Path $env:SystemRoot 'notepad.exe'))
$package = Get-AppxPackage -Name Microsoft.WindowsNotepad | Select-Object -First 1
if ($package -and $package.PublisherId -eq '8wekyb3d8bbwe') { $paths += Join-Path $package.InstallLocation 'Notepad\Notepad.exe' }
$ae = [System.Windows.Automation.AutomationElement]
$items = @(foreach ($app in Get-Process -Name notepad -ErrorAction SilentlyContinue) {
  if (!$app.Path -or $app.Path -notin $paths) { continue }
  $match = [System.Windows.Automation.PropertyCondition]::new($ae::ProcessIdProperty, [int]$app.Id)
  foreach ($win in $ae::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $match)) {
    $handle = [IntPtr]::new($win.Current.NativeWindowHandle)
    if (!$win.Current.NativeWindowHandle -or ![NotepadWindow]::IsWindowVisible($handle) -or $win.Current.ClassName -ne 'Notepad') { continue }
    $title = $win.Current.Name
    if (!$title -or $title.Length -gt 200 -or $title -match '[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]') { continue }
    [pscustomobject]@{ Window = $win; Target = [ordered]@{ hwnd = [string]$handle; pid = $app.Id; started = [string]$app.StartTime.ToUniversalTime().Ticks; title = $title; path = $app.Path } }
  }
})
if ($items.Count -ne 1) { throw 'A single supported Notepad window is required.' }
$item = $items[0]
if (!$env:CONVOKE_NOTEPAD_TARGET) { $item.Target | ConvertTo-Json -Compress; exit }
$expected = ConvertFrom-Json $env:CONVOKE_NOTEPAD_TARGET
foreach ($field in 'hwnd','pid','started','title','path') {
  if ([string]$expected.$field -cne [string]$item.Target.$field) { throw 'The approved window changed.' }
}
$hwnd = [IntPtr]::new($item.Window.Current.NativeWindowHandle)
$commands = @{ minimize = 0xf020; maximize = 0xf030; restore = 0xf120 }
$cmd = $commands[$env:CONVOKE_NOTEPAD_STATE]
[uint32]$owner = 0
[void][NotepadWindow]::GetWindowThreadProcessId($hwnd, [ref]$owner)
if (!$cmd -or $owner -ne $expected.pid -or $item.Window.Current.Name -cne $expected.title) { throw 'The target changed.' }
[UIntPtr]$result = [UIntPtr]::Zero
if ([NotepadWindow]::SendMessageTimeout($hwnd, 0x0112, [UIntPtr]::new([uint32]$cmd), [IntPtr]::Zero, 2, 1500, [ref]$result) -eq [IntPtr]::Zero) { throw 'Window unavailable.' }
$min = [NotepadWindow]::IsIconic($hwnd)
$max = [NotepadWindow]::IsZoomed($hwnd)
if (($env:CONVOKE_NOTEPAD_STATE -eq 'minimize' -and !$min) -or ($env:CONVOKE_NOTEPAD_STATE -eq 'maximize' -and (!$max -or $min)) -or ($env:CONVOKE_NOTEPAD_STATE -eq 'restore' -and ($min -or $max))) { throw 'The requested state could not be verified.' }
@{ state = $env:CONVOKE_NOTEPAD_STATE } | ConvertTo-Json -Compress
`;
const encoded = Buffer.from(script, 'utf16le').toString('base64');

async function notepadWindow(state, target, signal) {
  if (process.platform !== 'win32' || !states.includes(state)) throw new Error('Choose a supported Windows Notepad window action.');
  const executable = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const env = { ...process.env, CONVOKE_NOTEPAD_TARGET: target ? JSON.stringify(target) : '', CONVOKE_NOTEPAD_STATE: state };
  try {
    const { stdout } = await execute(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { env, windowsHide: true, timeout: 12000, maxBuffer: 32768, signal });
    return JSON.parse(stdout);
  } catch {
    signal?.throwIfAborted();
    throw new Error('The requested action requires one identifiable Microsoft Notepad window with the same title and process.');
  }
}

module.exports = { notepadWindow };
