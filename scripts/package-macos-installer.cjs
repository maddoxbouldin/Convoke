const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const { version } = require('../package.json');
const arch = process.arch;
const platform = `darwin-${arch}`;

// The ad hoc identity has no Apple Team ID. Each Electron process needs to
// load the bundled framework while retaining the rest of hardened runtime.
const libraryValidationException = 'com.apple.security.cs.disable-library-validation';

function adHocSigningOptions(file) {
  const options = { timestamp: 'none' };
  const name = path.basename(file);
  if (name !== 'Convoke.app' && !/^Convoke Helper(?: \([^)]+\))?\.app$/.test(name)) return options;

  const entitlements = ['com.apple.security.cs.allow-jit', libraryValidationException];
  if (name === 'Convoke.app' || name === 'Convoke Helper.app') {
    entitlements.push('com.apple.security.device.audio-input');
  }
  if (name === 'Convoke Helper (Plugin).app') {
    entitlements.push('com.apple.security.cs.allow-unsigned-executable-memory');
  }
  return { ...options, hardenedRuntime: true, entitlements };
}

function verifyAdHocSigning(app) {
  const frameworks = path.join(app, 'Contents', 'Frameworks');
  const helpers = fs.readdirSync(frameworks).filter(name => name.endsWith('.app'));
  if (!helpers.includes('Convoke Helper.app')) throw new Error('Missing Convoke Helper.app');
  for (const bundle of [app, ...helpers.map(name => path.join(frameworks, name))]) {
    const plist = execFileSync('codesign', ['--display', '--entitlements', ':-', bundle]);
    const entitlements = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist, encoding: 'utf8' }));
    if (entitlements[libraryValidationException] !== true || entitlements['com.apple.security.cs.allow-jit'] !== true) {
      throw new Error(`Missing Electron launch entitlements in ${bundle}`);
    }
  }
}

function makeIcon(directory) {
  const iconset = path.join(directory, 'Convoke.iconset');
  const icon = path.join(directory, 'Convoke.icns');
  const source = path.join(directory, 'icon.png');
  const ico = fs.readFileSync(path.join(root, 'assets', 'convoke.ico'));
  for (let entry = 6; entry < 6 + 16 * ico.readUInt16LE(4); entry += 16) {
    if (ico[entry] === 0 && ico[entry + 1] === 0) {
      const start = ico.readUInt32LE(entry + 12);
      fs.writeFileSync(source, ico.subarray(start, start + ico.readUInt32LE(entry + 8)));
      break;
    }
  }
  fs.mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const name = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
      execFileSync('sips', ['-z', pixels, pixels, source, '--out', path.join(iconset, name)]);
    }
  }
  execFileSync('iconutil', ['-c', 'icns', '-o', icon, iconset]);
  return icon;
}

async function packageMac() {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(arch)) {
    throw new Error('Build the disk image on a Mac with the target architecture.');
  }
  const { packager } = await import('@electron/packager');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-mac-installer-'));
  const output = path.join(root, 'release', 'installers');
  const target = path.join(output, `Convoke-${version}-macOS-${arch}.dmg`);
  const partial = path.join(output, `.Convoke-${version}-macOS-${arch}.partial.dmg`);

  try {
    console.log(`Preparing the Convoke icon for ${arch}.`);
    const icon = makeIcon(temp);
    console.log(`Packaging and signing Convoke.app for ${arch}.`);
    const [bundle] = await packager({
      dir: root,
      name: 'Convoke',
      platform: 'darwin',
      arch,
      out: temp,
      tmpdir: temp,
      icon,
      appBundleId: 'app.convoke.desktop',
      appCategoryType: 'public.app-category.productivity',
      protocols: [{ name: 'Convoke', schemes: ['convoke'] }],
      usageDescription: { Microphone: 'Convoke uses the microphone when you choose to dictate.' },
      // Native provider and terminal helpers need real filesystem paths for spawning.
      asar: false,
      ignore: [
        /^\/(Data|release|Windows|Desktop|scripts|examples|\.git|\.github)(\/|$)/i,
        /\.test\.js$/i,
        /\.lnk$/i,
        /^\/(Convoke\.exe|Launch Convoke\.cmd)$/i,
        new RegExp(`^/node_modules/node-pty/prebuilds/(?!${platform}(?:/|$))[^/]+`),
      ],
      afterCopy: [({ buildPath }) => {
        const modules = path.join(buildPath, 'node_modules');
        for (const helper of [
          path.join(modules, 'node-pty', 'prebuilds', platform, 'spawn-helper'),
          path.join(modules, '@microsoft', `copilot-sdk-${platform}`, 'prebuilds', platform, 'copilot-runtime'),
        ]) fs.chmodSync(helper, 0o755);
      }],
      osxSign: {
        identity: '-',
        identityValidation: false,
        preAutoEntitlements: false,
        continueOnError: false,
        optionsForFile: adHocSigningOptions,
        ignore: [file => file.includes('/Contents/Resources/app/') &&
          !/(?:\.(?:node|dylib)|\/(?:spawn-helper|copilot-runtime))$/.test(file)],
      },
    });

    verifyAdHocSigning(path.join(bundle, 'Convoke.app'));
    const volume = path.join(temp, 'volume');
    fs.mkdirSync(volume);
    fs.renameSync(path.join(bundle, 'Convoke.app'), path.join(volume, 'Convoke.app'));
    fs.symlinkSync('/Applications', path.join(volume, 'Applications'));
    fs.mkdirSync(output, { recursive: true });
    console.log(`Creating the Convoke disk image for ${arch}.`);
    execFileSync('hdiutil', ['create', '-ov', '-fs', 'APFS', '-format', 'UDZO', '-volname', 'Convoke',
      '-srcfolder', volume, partial], { stdio: 'inherit', timeout: 180_000, killSignal: 'SIGKILL' });
    console.log(`Verifying the Convoke disk image for ${arch}.`);
    execFileSync('hdiutil', ['verify', partial], { stdio: 'inherit', timeout: 60_000, killSignal: 'SIGKILL' });
    fs.renameSync(partial, target);
    console.log(target);
  } finally {
    fs.rmSync(partial, { force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

packageMac().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
