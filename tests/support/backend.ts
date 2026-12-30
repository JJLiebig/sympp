import { accessSync, constants, mkdirSync, statSync, symlinkSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export const blood = process.env.SYMPP_BLOOD_BIN ?? resolve('blood/bin/sympp');

// Remote client journeys import this module without launching a Linux factory.
export function backend() {
  try {
    if (isAbsolute(blood) && statSync(blood).isFile()) {
      accessSync(blood, constants.X_OK);
      return blood;
    }
  } catch (cause) {
    throw new Error(`Cannot run ${blood}. Run make -C blood build or set SYMPP_BLOOD_BIN to an executable.`, { cause });
  }
  throw new Error('SYMPP_BLOOD_BIN must name an absolute executable file');
}

// Keep Linux Blood children independent of the developer's PATH. Only the
// journey's own fixtures may supply gh, hc, provider CLIs or a desktop opener.
export function childPath(root: string, fixtures?: string) {
  let path = process.env.PATH;
  if (process.platform === 'linux') {
    path = join(root, 'system-tools');
    if (mkdirSync(path, { recursive: true })) {
      symlinkSync(process.execPath, join(path, 'node'));
      for (const tool of ['awk', 'bash', 'env', 'git', 'git-receive-pack', 'git-upload-pack', 'python3', 'sh', 'which']) {
        symlinkSync(join('/usr/bin', tool), join(path, tool));
      }
    }
  }
  return fixtures ? `${fixtures}${delimiter}${path}` : path;
}

// Blood uses /usr/bin/curl directly. Route external requests to a closed
// local port, leaving the controlled Git, GitHub and Linear peers reachable.
export function backendEnv(root: string, fixtures?: string) {
  const PATH = childPath(root, fixtures);
  const proxy = 'http://127.0.0.1:1';
  return { PATH, http_proxy: proxy, https_proxy: proxy, ALL_PROXY: proxy, no_proxy: '127.0.0.1,localhost,::1' };
}
