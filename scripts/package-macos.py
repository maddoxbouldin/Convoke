"""Package the untouched upstream macOS runtime with Convoke and locked dependencies."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import stat
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
LOCK = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8-sig"))["packages"]
VERSION = LOCK["node_modules/electron"]["version"]
CACHE = Path(tempfile.gettempdir()) / ("convoke-mac-runtime-" + VERSION)
CACHE.mkdir(exist_ok=True)
BASE = f"https://github.com/electron/electron/releases/download/v{VERSION}/"


def download(url, target, algorithm, expected):
    def digest(file):
        with file.open("rb") as source:
            return hashlib.file_digest(source, algorithm).digest()
    if target.is_file() and digest(target) == expected:
        return target
    with tempfile.NamedTemporaryFile(dir=CACHE, delete=False) as temp:
        part = Path(temp.name)
        try:
            with urllib.request.urlopen(url, timeout=90) as source:
                shutil.copyfileobj(source, temp)
        except BaseException:
            temp.close()
            part.unlink(missing_ok=True)
            raise
    try:
        if digest(part) != expected:
            raise ValueError("Checksum mismatch for " + url)
        part.replace(target)
        return target
    finally:
        part.unlink(missing_ok=True)


def fetch_package(item):
    location, package = item
    algorithm, digest = package["integrity"].split("-", 1)
    expected = base64.b64decode(digest)
    return location, download(package["resolved"], CACHE / (expected.hex() + ".tgz"), algorithm, expected)


def archive_info(name, mode=0o644):
    info = zipfile.ZipInfo("Convoke/" + name)
    info.create_system = 3
    info.external_attr = (stat.S_IFREG | mode) << 16
    info.compress_type = zipfile.ZIP_DEFLATED
    return info


def package(arch, checksums):
    filename = f"electron-v{VERSION}-darwin-{arch}.zip"
    runtime = download(BASE + filename, CACHE / (arch + ".zip"), "sha256", bytes.fromhex(checksums[filename]))
    platform = f"darwin-{arch}"
    helpers = {
        f"App/node_modules/node-pty/prebuilds/{platform}/spawn-helper",
        f"App/node_modules/@microsoft/copilot-sdk-{platform}/prebuilds/{platform}/copilot-runtime",
    }
    deps = [(location, pkg) for location, pkg in LOCK.items() if location and not pkg.get("dev")
            and "darwin" in pkg.get("os", ["darwin"]) and arch in pkg.get("cpu", [arch])]
    with ThreadPoolExecutor(max_workers=6) as pool:
        packages = list(pool.map(fetch_package, deps))
    output = ROOT / "release" / "macOS" / f"Convoke-macOS-{arch}.zip"
    output.parent.mkdir(parents=True, exist_ok=True)
    temp = output.with_suffix(".partial")
    try:
        with zipfile.ZipFile(temp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=2) as archive:
            with zipfile.ZipFile(runtime) as source:
                for member in source.infolist():
                    name = member.filename
                    with source.open(member) as data:
                        member.filename = "Convoke/Runtime/" + name
                        with archive.open(member, "w") as dest:
                            shutil.copyfileobj(data, dest)
            for location, tarball in packages:
                with tarfile.open(tarball, "r:gz") as source:
                    for entry in source:
                        if entry.isdir():
                            continue
                        parts = PurePosixPath(entry.name).parts
                        if len(parts) < 2 or '..' in parts or not entry.isfile():
                            raise ValueError(f"Unexpected dependency entry {entry.name} in {location}")
                        name = f"App/{location}/" + "/".join(parts[1:])
                        mode = 0o755 if name in helpers else entry.mode & 0o777
                        with source.extractfile(entry) as data, archive.open(archive_info(name, mode), "w") as dest:
                            shutil.copyfileobj(data, dest)
            files = [ROOT / "package.json", *sorted((ROOT / "src").rglob("*")), *sorted((ROOT / "assets").rglob("*"))]
            for file in files:
                if file.is_file() and not file.name.endswith(".test.js"):
                    archive.writestr(archive_info("App/" + file.relative_to(ROOT).as_posix()), file.read_bytes())
            launcher = '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec "./Runtime/Electron.app/Contents/MacOS/Electron" "$PWD/App"\n'
            archive.writestr(archive_info("Launch Convoke.command", 0o755), launcher)
        with zipfile.ZipFile(temp) as result:
            assert result.testzip() is None
            names = result.namelist()
            assert len(set(names)) == len(names)
            for name in helpers:
                assert (result.getinfo("Convoke/" + name).external_attr >> 16) & 0o111
            assert f"Convoke/App/node_modules/@microsoft/copilot-sdk-darwin-{arch}/package.json" in names
            assert f"Convoke/App/node_modules/@koromix/koffi-darwin-{arch}/package.json" in names
            assert stat.S_ISLNK(result.getinfo("Convoke/Runtime/Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/Current").external_attr >> 16)
        temp.replace(output)
    finally:
        temp.unlink(missing_ok=True)
    print(output, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("arch", nargs="*", metavar="arm64|x64")
    args = parser.parse_args()
    if any(arch not in ("arm64", "x64") for arch in args.arch):
        parser.error("Choose arm64 or x64.")
    with urllib.request.urlopen(BASE + "SHASUMS256.txt", timeout=60) as source:
        checksums = {name.lstrip("*"): digest for digest, name in (
            line.split() for line in source.read().decode().splitlines() if line.strip())}
    for target in args.arch or ["arm64", "x64"]:
        package(target, checksums)
