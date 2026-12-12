const latestReleaseApi = 'https://api.github.com/repos/maddoxbouldin/Convoke/releases/latest';
const releasePages = 'https://github.com/maddoxbouldin/Convoke/releases/tag/';

function parseVersion(value) {
  if (typeof value !== 'string' || value.length > 128) return null;
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match) return null;
  const [, major, minor, patch, prerelease] = match;
  return { numbers: [major, minor, patch].map(BigInt), version: `${major}.${minor}.${patch}`, prerelease };
}

function releasePage(tag) {
  const version = parseVersion(tag);
  if (!version || version.prerelease) throw new Error('Invalid Convoke release tag.');
  return releasePages + encodeURIComponent(tag);
}

function isNewer(release, installed) {
  for (let i = 0; i < release.numbers.length; i += 1) {
    if (release.numbers[i] > installed.numbers[i]) return true;
    if (release.numbers[i] < installed.numbers[i]) return false;
  }
  return Boolean(installed.prerelease);
}

async function checkForRelease(installedVersion, fetchRelease = fetch) {
  const installed = parseVersion(installedVersion);
  if (!installed) return null;
  const response = await fetchRelease(latestReleaseApi, {
    headers: { Accept: 'application/vnd.github+json' },
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub release check returned HTTP ${response.status}.`);
  const release = await response.json();
  if (release?.draft !== false || release.prerelease !== false) return null;
  const tag = release.tag_name;
  const published = parseVersion(tag);
  if (!published || published.prerelease || !isNewer(published, installed)) return null;
  return { installedVersion, version: published.version, tag };
}

module.exports = { checkForRelease, releasePage };
