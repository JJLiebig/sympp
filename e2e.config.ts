import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

const browser = process.env.SYMPP_BROWSER_ACCEPTANCE === '1';

export default {
  tests: browser
    ? ['tests/acceptance/operator-board.e2e.ts', 'tests/acceptance/herdr-inspector.e2e.ts']
    : ['tests/acceptance/**/*.e2e.ts', '!tests/acceptance/operator-board.e2e.ts', '!tests/acceptance/herdr-inspector.e2e.ts'],
  targets: browser
    ? [{ name: 'browser', engine: web({ viewport: { width: 1440, height: 1000 } }), app: { url: 'http://127.0.0.1:20373' } }]
    : [{ name: 'api', platform: 'api' }],
  workers: browser ? 1 : 2,
  retries: 0,
  cache: { mode: 'read-only', strict: true },
  timeout: 120_000,
  cleanupTimeout: 30_000,
  trace: 'on',
} satisfies E2EConfig;
