'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');

const execute = promisify(execFile);
const buttons = Object.freeze({
  ...Object.fromEntries(Array.from({ length: 10 }, (_, n) => [String(n), 'num' + n + 'Button'])),
  plus: 'plusButton', minus: 'minusButton', multiply: 'multiplyButton', divide: 'divideButton', equals: 'equalButton', clear: 'clearButton',
});

// A Microsoft Store installation and an accessibility element identify the target.
// No keys are injected into the foreground window. Arguments remain environment data.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$package = Get-AppxPackage -Name Microsoft.WindowsCalculator | Select-Object -First 1
if (!$package -or $package.PublisherId -ne '8wekyb3d8bbwe') { throw 'Microsoft Calculator is unavailable.' }
$binary = Join-Path $package.InstallLocation 'CalculatorApp.exe'
$ae = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$condition = [System.Windows.Automation.PropertyCondition]::new($ae::AutomationIdProperty, $env:CONVOKE_CALCULATOR_KEY)
$windows = $ae::RootElement.FindAll($scope::Children, [System.Windows.Automation.Condition]::TrueCondition)
$candidates = @(
  foreach ($window in $windows) {
    if ($window.Current.IsOffscreen -or !$window.Current.NativeWindowHandle) { continue }
    $owner = Get-Process -Id $window.Current.ProcessId -ErrorAction SilentlyContinue
    if ($owner.ProcessName -notin 'ApplicationFrameHost','CalculatorApp') { continue }
    foreach ($button in $window.FindAll($scope::Descendants, $condition)) {
      $app = Get-Process -Id $button.Current.ProcessId -ErrorAction SilentlyContinue
      if ($app.Path -ne $binary -or $button.Current.IsOffscreen -or !$button.Current.IsEnabled -or
          $button.Current.ControlType -ne [System.Windows.Automation.ControlType]::Button) { continue }
      $target = [ordered]@{ window = [string]$window.Current.NativeWindowHandle; pid = $app.Id;
        started = [string]$app.StartTime.ToUniversalTime().Ticks; button = $button.Current.AutomationId }
      [pscustomobject]@{ Target = $target; Element = $button; Label = $button.Current.Name }
    }
  }
)
if ($candidates.Count -ne 1) { throw 'Open one Calculator window in Standard mode with the requested button visible.' }
$item = $candidates[0]
if ($env:CONVOKE_CALCULATOR_TARGET) {
  $expected = ConvertFrom-Json $env:CONVOKE_CALCULATOR_TARGET
  foreach ($field in 'window','pid','started','button') {
    if ([string]$expected.$field -cne [string]$item.Target.$field) { throw 'The approved Calculator window or button changed.' }
  }
  $invoke = $item.Element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  $invoke.Invoke()
}
@{ target = $item.Target; label = $item.Label } | ConvertTo-Json -Compress
`;
const encoded = Buffer.from(script, 'utf16le').toString('base64');

async function calculatorKey(key, target, signal) {
  if (process.platform !== 'win32' || !Object.hasOwn(buttons, key)) throw new Error('Choose a supported Windows Calculator button.');
  const executable = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const env = { ...process.env, CONVOKE_CALCULATOR_KEY: buttons[key], CONVOKE_CALCULATOR_TARGET: target ? JSON.stringify(target) : '' };
  try {
    const { stdout } = await execute(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { env, windowsHide: true, signal, timeout: 12000, maxBuffer: 32768 });
    return JSON.parse(stdout);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error('Windows Calculator could not use the selected button. Check that the same Calculator window is visible in Standard mode.');
  }
}

module.exports = { calculatorKey, buttons };
