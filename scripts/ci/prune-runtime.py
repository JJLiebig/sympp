"""Retain the ten newest complete Linux builds plus main and this publication."""
import json
import os
import re
import subprocess


def api(*args):
    return subprocess.check_output(['gh', 'api', *args], text=True)


def main():
    repo = 'repos/' + os.environ['GITHUB_REPOSITORY']
    release = json.loads(api(f'{repo}/releases/tags/sympp-runtime-stable'))
    pages = json.loads(api('--paginate', '--slurp',
                           f'{repo}/releases/{release["id"]}/assets?per_page=100'))
    builds = {}
    for page in pages:
        for asset in page:
            match = re.fullmatch(r'sympp-runtime-([0-9a-f]{40})-linux-x64\.tar\.gz(\.sha256)?', asset['name'])
            if match and asset['state'] == 'uploaded':
                builds.setdefault(match[1], {})[match[2]] = asset

    complete = [sha for sha, pair in builds.items() if len(pair) == 2]
    publishing = os.environ['GITHUB_SHA']
    if publishing not in complete:
        raise RuntimeError('Published runtime pair missing from release')
    complete.sort(key=lambda sha: max(a['created_at'] for a in builds[sha].values()), reverse=True)
    head = json.loads(api(f'{repo}/git/ref/heads/main'))['object']['sha']
    for sha in complete[10:]:
        if sha in (head, publishing):
            continue
        for suffix in (None, '.sha256'):
            asset = builds[sha][suffix]
            print('Deleting', asset['name'], flush=True)
            api('--method', 'DELETE', f'{repo}/releases/assets/{asset["id"]}')


if __name__ == '__main__':
    main()
