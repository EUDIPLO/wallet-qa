import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The installed @eudiplo/sdk-core version. Read from the package, not written down here: the
// images are built with the SDK of an EUDIPLO version (Dockerfile, EUDIPLO_SDK_VERSION), so
// it differs between builds of the same commit. The package does not export its
// package.json; it sits two levels above the entry file (dist/index.mjs).
export const SDK_VERSION: string = (
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL('../package.json', import.meta.resolve('@eudiplo/sdk-core')),
      ),
      'utf8',
    ),
  ) as { version: string }
).version;
