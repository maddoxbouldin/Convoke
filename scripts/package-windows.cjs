const fs = require('node:fs');
const path = require('node:path');

async function packageWindows() {
  const { packager } = await import('@electron/packager');
  const root = path.resolve(__dirname, '..');
  const arch = process.env.CONVOKE_WINDOWS_ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64');
  if (!['x64', 'arm64'].includes(arch)) throw Error('Expected x64 or arm64');
  for (const pkg of ['@koromix/koffi-win32-', '@microsoft/copilot-sdk-win32-']) {
    if (!fs.existsSync(path.join(root, 'node_modules', pkg + arch))) throw Error('Missing Windows dependency: ' + pkg + arch);
  }
  const windows = path.join(root, 'Windows');
  const installer = process.argv.includes('--installer');
  const staged = installer || process.argv.includes('--stage');
  if (staged) fs.mkdirSync(windows, { recursive: true });
  const result = await packager({
    dir: root,
    name: 'Convoke',
    platform: 'win32',
    arch,
    out: staged ? fs.mkdtempSync(path.join(windows, installer ? '.installer-' : '.preview-')) : windows,
    tmpdir: staged ? false : undefined,
    overwrite: !staged,
    asar: { unpackDir: 'node_modules/{@microsoft/copilot-sdk-win32-{x64,arm64},@koromix/koffi-win32-{x64,arm64},node-pty}' },
    icon: path.join(root, 'assets', 'convoke.ico'),
    ignore: [
      /^[/\\]Data($|[/\\])/i,
      /^[/\\](release|Windows|Desktop)($|[/\\])/i,
      /^[/\\]scripts($|[/\\])/i,
      /^[/\\]\.github($|[/\\])/i,
      /^[/\\]\.git($|[/\\])/i,
      /\.test\.js$/i,
      /\.lnk$/i,
      /^[/\\](Convoke\.exe|Launch Convoke\.cmd)$/i,
    ],
    win32metadata: {
      CompanyName: 'Convoke',
      FileDescription: 'Convoke',
      ProductName: 'Convoke',
      InternalName: 'Convoke',
    },
  });
  for (const folder of result) {
    if (!installer) {
      fs.writeFileSync(path.join(folder, '.convoke-portable'), process.argv.includes('--portable') ? '.' : path.relative(folder, root).split(path.sep).join('/'), 'utf8');
    }
    console.log(path.join(folder, 'Convoke.exe'));
  }
}

packageWindows().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
