from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import platform
from pathlib import Path
import shutil
import sys
import time
from urllib.request import urlopen
from zipfile import ZipFile


VERSION = '1.21.4'
MANIFEST_SHA1 = 'c88775961e316f2be09859c54e13017660ee7770'
MANIFEST = f'https://piston-meta.mojang.com/v1/packages/{MANIFEST_SHA1}/{VERSION}.json'
FABRIC_LOADER_VERSION = '0.20.1'
FABRIC_PROFILE_URL = f'https://meta.fabricmc.net/v2/versions/loader/{VERSION}/{FABRIC_LOADER_VERSION}/profile/json'
SODIUM_VERSION = '0.6.13+mc1.21.4'
SODIUM_URL = 'https://cdn.modrinth.com/data/AANobbMI/versions/c3YkZvne/sodium-fabric-0.6.13%2Bmc1.21.4.jar'


def download(url, target, sha1=None, size=None):
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix(target.suffix + '.part')
    for attempt in range(3):
        digest = hashlib.sha1()
        received = 0
        try:
            with urlopen(url, timeout=45) as response, temporary.open('wb') as handle:
                while data := response.read(1024 * 1024):
                    digest.update(data)
                    received += len(data)
                    handle.write(data)
            if (sha1 is not None and digest.hexdigest() != sha1) or (size is not None and received != size):
                raise ValueError(f'Checksum or size mismatch for {url}')
            temporary.replace(target)
            return target
        except (OSError, ValueError):
            temporary.unlink(missing_ok=True)
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


def artifact(info, target):
    return download(info['url'], target, info['sha1'], info['size'])


def use_library(library):
    rules = library.get('rules')
    allowed = rules is None
    for rule in rules or []:
        os_rule = rule.get('os', {})
        if not rule.get('features') and os_rule.get('name', 'linux') == 'linux':
            allowed = rule['action'] == 'allow'
    return allowed and not library['name'].endswith((':linux-aarch_64', ':natives-linux-arm64'))


def install(root):
    if platform.system() != 'Linux' or platform.machine() != 'x86_64':
        raise ValueError('The pinned Minecraft camera distribution requires Linux amd64')
    manifest = json.loads(download(MANIFEST, root / 'version.json', MANIFEST_SHA1).read_text())
    client = artifact(manifest['downloads']['client'], root / 'client.jar')
    natives = root / 'natives'
    natives.mkdir(exist_ok=True)
    asset_index = manifest['assetIndex']
    asset_index_file = root / 'assets' / 'indexes' / f'{asset_index["id"]}.json'
    assets = json.loads(artifact(asset_index, asset_index_file).read_text())['objects']
    objects = {entry['hash']: entry['size'] for name, entry in assets.items()
               if '/lang/' not in name or name.endswith('/en_us.json')}

    def install_library(library):
        info = library['downloads']['artifact']
        return artifact(info, root / 'libraries' / info['path'])

    def install_asset(item):
        digest, size = item
        path = f'{digest[:2]}/{digest}'
        return download(f'https://resources.download.minecraft.net/{path}', root / 'assets' / 'objects' / path, digest, size)

    with ThreadPoolExecutor(max_workers=20) as pool:
        libraries = list(pool.map(install_library, filter(use_library, manifest['libraries'])))
        for _ in pool.map(install_asset, sorted(objects.items())):
            pass

    for library in libraries:
        if library.name.endswith('-natives-linux.jar'):
            with ZipFile(library) as archive:
                for entry in archive.namelist():
                    if entry.endswith('.so'):
                        with archive.open(entry) as source, (natives / Path(entry).name).open('wb') as target:
                            shutil.copyfileobj(source, target)

    fabric_profile = json.loads(download(FABRIC_PROFILE_URL, root / 'fabric-profile.json').read_text())
    fabric_libraries = []
    for lib in fabric_profile['libraries']:
        group, name, ver = lib['name'].split(':')
        rel_path = f"{group.replace('.', '/')}/{name}/{ver}/{name}-{ver}.jar"
        lib_url = lib['url'].rstrip('/') + '/' + rel_path
        target = root / 'fabric-libraries' / rel_path
        download(lib_url, target)
        fabric_libraries.append(target)

    sodium_jar = download(SODIUM_URL, root / 'mods' / f'sodium-fabric-{SODIUM_VERSION}.jar')

    vanilla_cp = [path for path in [*libraries, client] if '/org/ow2/asm/' not in str(path)]
    (root / 'client.json').write_text(json.dumps({
        'version': VERSION,
        'assetIndex': asset_index['id'],
        'mainClass': fabric_profile['mainClass'],
        'classpath': [str(path.relative_to(root)) for path in [*fabric_libraries, *vanilla_cp]],
        'mods': [str(sodium_jar.relative_to(root))],
    }) + '\n')


if __name__ == '__main__':
    install(Path(sys.argv[1]))
