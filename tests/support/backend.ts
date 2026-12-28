import { accessSync, constants, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export const blood = process.env.SYMPP_BLOOD_BIN;
if (blood !== undefined) {
  if (!isAbsolute(blood) || !statSync(blood).isFile()) {
    throw new Error('SYMPP_BLOOD_BIN must name an absolute executable file');
  }
  accessSync(blood, constants.X_OK);
}
export const backend = blood ?? 'mix';

// Keep Linux Blood children independent of the developer's PATH. Only the
// journey's own fixtures may supply gh, hc, provider CLIs or a desktop opener.
export function childPath(root: string, fixtures?: string) {
  let path = process.env.PATH;
  if (blood) {
    path = join(root, 'system-tools');
    if (mkdirSync(path, { recursive: true })) {
      symlinkSync(process.execPath, join(path, 'node'));
      // The HTTP adapter can reach the loopback peers, even when the host has
      // network access. Send accidental external requests to a closed port.
      writeFileSync(join(path, 'curl'), '#!/bin/sh\nexec /usr/bin/curl --proxy http://127.0.0.1:1 --noproxy 127.0.0.1 "$@"\n',
        { mode: 0o700 });
      for (const tool of ['bash', 'env', 'git', 'git-receive-pack', 'git-upload-pack', 'python3', 'sh', 'which']) {
        symlinkSync(join('/usr/bin', tool), join(path, tool));
      }
    }
  }
  return fixtures ? `${fixtures}${delimiter}${path}` : path;
}
