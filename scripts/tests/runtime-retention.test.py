import json
import os
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch


def pair(n):
    name = f'sympp-runtime-{n:040x}-linux-x64.tar.gz'
    return [dict(name=name + suffix, state='uploaded', id=2*n+i, created_at=f'2026-12-{n:02}T00:00:00Z')
            for i, suffix in enumerate(('', '.sha256'))]


class RetentionTest(unittest.TestCase):
    @patch.dict(os.environ, GITHUB_REPOSITORY='example/repo', GITHUB_SHA=f'{2:040x}')
    def test_prune_and_rerun(self):
        assets = [asset for n in range(1, 16) for asset in pair(n)]
        assets[-1]['state'] = 'starter'
        assets.extend(pair(16)[:1])
        for asset in pair(17):
            assets.append(dict(asset, name=asset['name'].replace('tar.gz', 'zip')))
        # Build 4 completed last, leaving builds 3 and 5 outside the protected set.
        assets[7]['created_at'] = '2026-12-18T00:00:00Z'
        deleted = []

        def gh(command, text):
            self.assertEqual(command[:2], ['gh', 'api'])
            args = command[2:]
            if args == ['repos/example/repo/releases/tags/sympp-runtime-stable']:
                return '{"id":42}'
            if args == ['--paginate', '--slurp', 'repos/example/repo/releases/42/assets?per_page=100']:
                return json.dumps([assets[:5], assets[5:]])
            if args == ['repos/example/repo/git/ref/heads/main']:
                return json.dumps({'object': {'sha': f'{1:040x}'}})
            self.assertEqual(args[:2], ['--method', 'DELETE'])
            deleted.append(args[2])
            assets.remove(next(a for a in assets if args[2] == f'repos/example/repo/releases/assets/{a["id"]}'))

        with patch('subprocess.check_output', gh):
            for _ in range(2):
                runpy.run_path(str(Path(__file__).parents[1] / 'ci/prune-runtime.py'), run_name='__main__')
                self.assertEqual(deleted, ['repos/example/repo/releases/assets/10',
                                           'repos/example/repo/releases/assets/11',
                                           'repos/example/repo/releases/assets/6',
                                           'repos/example/repo/releases/assets/7'])


if __name__ == '__main__':
    unittest.main()
