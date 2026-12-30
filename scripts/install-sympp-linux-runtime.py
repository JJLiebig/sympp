#!/usr/bin/env python3
"""Stage the GitHub release for the requested Linux checkout."""
import hashlib
import io
import os
from pathlib import Path
import platform
import re
import sys
import tarfile
import urllib.parse
import urllib.request


def download(url):
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != 'https' and not (parsed.scheme == 'http' and parsed.hostname in ('127.0.0.1', 'localhost', '::1')):
        raise ValueError('Runtime downloads require HTTPS or loopback HTTP')
    with urllib.request.urlopen(url, timeout=45) as response:
        return response.read()


def install(revision, destination):
    if platform.machine() != 'x86_64':
        raise ValueError('The Linux factory requires x86-64-v3')
    flags = next(line for line in Path('/proc/cpuinfo').read_text().splitlines() if line.startswith('flags'))
    required = 'cx16 lahf_lm popcnt pni ssse3 sse4_1 sse4_2 avx avx2 bmi1 bmi2 f16c fma abm movbe xsave'
    if not set(required.split()).issubset(flags.split()):
        raise ValueError('The Linux factory requires x86-64-v3')
    if not re.fullmatch('[0-9a-f]{40}', revision):
        raise ValueError('Expected a full Git revision')
    base = os.environ.get('SYMPP_RUNTIME_RELEASE_URL', 'https://github.com/JJLiebig/sympp/releases/download/sympp-runtime-stable').rstrip('/')
    name = 'sympp-runtime-' + revision + '-linux-x64.tar.gz'
    url = base + '/' + name
    checksum = download(url + '.sha256').decode('ascii')
    archive = download(url)
    digest = hashlib.sha256(archive).hexdigest()
    if checksum.rstrip('\n') not in (digest + '  ' + name, digest + ' *' + name):
        raise ValueError('Runtime archive digest mismatch')
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as package:
        for member in package:
            if (not (member.isfile() or member.isdir()) or member.name.startswith('/')
                    or '..' in Path(member.name).parts):
                raise ValueError('Unsafe runtime archive entry')
            package.extract(member, destination, filter='data')
    executable = destination / 'blood/bin/sympp'
    if not executable.is_file() or not os.access(executable, os.X_OK):
        raise ValueError('Runtime executable missing')


if __name__ == '__main__':
    try:
        install(sys.argv[1], Path(sys.argv[2]))
    except Exception as error:
        print(type(error).__name__ + ': ' + str(error), file=sys.stderr)
        sys.exit(1)
