'use strict';

const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const GiB = 1024 ** 3;

async function detectGraphics() {
  try {
    const { stdout } = await exec('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { timeout: 3000, windowsHide: true });
    const cards = stdout.trim().split(/\r?\n/).flatMap(line => {
      const match = line.match(/^(.+),\s*(\d+)\s*,\s*(\d+)\s*$/);
      return match ? [{ name: match[1], bytes: Number(match[2]) * 1024 ** 2, free: Number(match[3]) * 1024 ** 2 }] : [];
    });
    if (cards.length) return cards;
  } catch { /* AMD, Intel and machines without NVIDIA's CLI use Windows display information. */ }
  if (process.platform !== 'win32') return [];
  try {
    // Win32_VideoController.AdapterRAM is only 32 bits. The display driver stores the full capacity in a QWORD.
    const script = [
      "$cards = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue",
      "$found = @($cards | Where-Object { $_.DriverDesc -and $_.MatchingDeviceId -and $_.MatchingDeviceId -like 'PCI*' } | ForEach-Object { [PSCustomObject]@{name=$_.DriverDesc;bytes=[long]$_.'HardwareInformation.qwMemorySize'} })",
      'if (!$found.Count) { $found = @(Get-CimInstance Win32_VideoController | ForEach-Object { [PSCustomObject]@{name=$_.Name;bytes=0} }) }',
      'ConvertTo-Json -InputObject $found -Compress'
    ].join('\n');
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 5000, windowsHide: true });
    return JSON.parse(stdout || '[]').filter(gpu => gpu?.name);
  } catch { return []; }
}

function createHardware() {
  let cached;
  let until = 0;
  return async function hardware() {
    if (!cached || Date.now() > until) {
      cached = detectGraphics();
      until = Date.now() + 60000;
    }
    return { cpu: os.cpus()[0]?.model?.trim(), ram: os.totalmem(), freeRam: os.freemem(), gpus: await cached };
  };
}

function estimateFit(model, hw) {
  const estimate = Math.ceil(model.bytes * 1.20 + GiB);
  const availableGpu = Math.max(0, ...hw.gpus.map(g => Math.min(g.bytes * .88, g.free ?? Infinity)));
  const availableRam = Math.max(0, Math.min(hw.ram * .78, hw.freeRam - GiB));
  if (estimate <= availableGpu) return { label: 'Fits GPU', rank: 0, estimate };
  if (estimate <= availableRam) return { label: 'Fits RAM', rank: 1, estimate };
  if (estimate <= hw.ram * .78) return { label: 'Free more RAM', rank: 2, estimate };
  return { label: 'Exceeds memory budget', rank: 3, estimate };
}

module.exports = { createHardware, estimateFit };
