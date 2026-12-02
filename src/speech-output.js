'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

// This fixed script is the only command text. Conversation content travels as
// UTF-8 stdin and Speak(string) treats it as plain text, including XML markup.
const script = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$synth = $null
try {
    $text = [Console]::In.ReadToEnd()
    Add-Type -AssemblyName System.Speech
    $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $default = $synth.Voice
    $voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } |
        ForEach-Object { $_.VoiceInfo } |
        Where-Object { $_.Name -notmatch '(?i)online|cloud|azure|remote' })
    if ($voices.Count -eq 0) { throw 'Install an offline Windows speech voice in Settings.' }
    $choices = $voices | Sort-Object -Property @(
        @{Expression = { $_.Culture.Name -eq $default.Culture.Name }; Descending = $true}
        @{Expression = { $_.Culture.TwoLetterISOLanguageName -eq $default.Culture.TwoLetterISOLanguageName }; Descending = $true}
        @{Expression = { ($_.Name + ' ' + $_.Description) -match '(?i)natural|neural' }; Descending = $true}
        @{Expression = { $_.Name -eq $default.Name }; Descending = $true}
    )
    $selected = $false
    foreach ($choice in $choices) {
        try { $synth.SelectVoice($choice.Name); $selected = $true; break } catch { continue }
    }
    if (-not $selected) { throw 'Windows could not load an installed offline speech voice.' }
    $synth.SetOutputToDefaultAudioDevice()
    $synth.Speak([string]$text)
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($null -ne $synth) { $synth.Dispose() }
}
`;
const command = Buffer.from(script, 'utf16le').toString('base64');

function play(task, text) {
  return new Promise((resolve, reject) => {
    const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const mac = process.platform === 'darwin';
    const child = spawn(mac ? '/usr/bin/say' : powershell, mac ? ['-f', '-'] :
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
      windowsHide: true, stdio: ['pipe', 'ignore', 'pipe']
    });
    task.child = child;
    let error;
    let details = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { details = (details + chunk).slice(-800); });
    child.on('error', err => { error = err; });
    child.stdin.on('error', err => {
      if (err.code !== 'EPIPE') { error = err; child.kill(); }
    });
    child.on('close', code => {
      task.child = null;
      if (task.cancelled) return resolve({ spoken: false });
      if (error || code !== 0) {
        const reason = error?.message || details.trim() || 'The system speech engine exited unexpectedly.';
        return reject(new Error('Read aloud failed. ' + reason));
      }
      resolve({ spoken: true });
    });
    child.stdin.end(text, 'utf8');
  });
}

function createSpeechOutput() {
  let active;
  function stop() {
    if (!active) return;
    active.cancelled = true;
    active.child?.kill();
  }
  async function speak(text) {
    if (typeof text !== 'string') throw new Error('Read aloud requires text.');
    const content = text.trim();
    if (!content) return { spoken: false };
    if (!['win32', 'darwin'].includes(process.platform)) throw new Error('Read aloud requires Windows or macOS.');
    const previous = active?.done;
    stop();
    const task = { cancelled: false, child: null };
    active = task;
    task.done = Promise.resolve(previous).catch(() => {}).then(() =>
      task.cancelled ? { spoken: false } : play(task, content)
    ).finally(() => { if (active === task) active = undefined; });
    return task.done;
  }
  return { speak, stop };
}

module.exports = { createSpeechOutput };
