/**
 * Copies impit into dist/node_modules so it ships inside the VSIX.
 *
 * esbuild cannot bundle impit: it is a native module, and the actual binary
 * lives in a per-platform package (impit-win32-x64-msvc, impit-darwin-arm64,
 * ...) that impit resolves at runtime. So the bundle keeps a bare
 * `require('impit')` (--external:impit), and something has to put impit where
 * that require can find it. `.vscodeignore` excludes node_modules wholesale, and
 * `vsce --no-dependencies` excludes it again regardless — but dist/ is shipped,
 * and Node resolves `require('impit')` from dist/extension.js by walking up
 * through dist/node_modules first. Copying it there needs no packaging flags.
 *
 * Only the platform packages actually installed are copied, which is the host's
 * platform. Releasing for other platforms therefore means running this on each
 * one (or `npm install --os=... --cpu=...` first) and publishing a
 * `vsce package --target <platform>` VSIX per platform.
 */

import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_MODULES = join(ROOT, 'node_modules');
const TARGET_MODULES = join(ROOT, 'dist', 'node_modules');

/** Native packages to ship, plus the prefix their platform binaries use. */
const NATIVE_PACKAGES = [{ name: 'impit', binaryPrefix: 'impit-' }];

/**
 * Copies one package from node_modules into dist/node_modules.
 *
 * @param {string} name - Package directory name.
 * @returns {Promise<boolean>} True when the package existed and was copied.
 */
async function copyPackage(name) {
  const from = join(SOURCE_MODULES, name);
  if (!existsSync(from)) {
    return false;
  }
  const to = join(TARGET_MODULES, name);
  await rm(to, { recursive: true, force: true });
  await cp(from, to, { recursive: true });
  console.log(`copied ${name} -> dist/node_modules/${name}`);
  return true;
}

const installed = await readdir(SOURCE_MODULES);
await mkdir(TARGET_MODULES, { recursive: true });

for (const { name, binaryPrefix } of NATIVE_PACKAGES) {
  if (!(await copyPackage(name))) {
    throw new Error(`${name} is missing from node_modules — run the install step first`);
  }

  // The platform packages are optionalDependencies, so only the ones matching
  // this host are present. Shipping zero of them would leave impit unable to
  // load its binary, which is a broken VSIX rather than a slimmer one.
  const binaries = installed.filter((entry) => entry.startsWith(binaryPrefix));
  if (binaries.length === 0) {
    throw new Error(
      `No ${binaryPrefix}* platform package found in node_modules; ${name} cannot load without one`,
    );
  }
  for (const binary of binaries) {
    await copyPackage(binary);
  }
}
