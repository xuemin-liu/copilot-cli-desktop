import * as esbuild from 'esbuild'

/** The preload scripts: src/preload/<name>.ts, built to dist/src/preload/<name>.cjs. */
export const PRELOADS = ['preload', 'settings-preload']

/**
 * A sandboxed preload script can load electron and nothing else, so each one is bundled into a single CommonJS file:
 * src/preload/<name>.ts with the parts of the bridge it puts together, src/bridge/*.ts.
 *
 * The browser platform makes the build fail when something from Node gets in, which the sandbox could not load.
 * Never minified: the file is small, and a readable preload script is easier to check.
 * A check script passes its own folder as outfile, so that it never writes into dist.
 */
export async function bundlePreload(name, outfile) {
  await esbuild.build({
    entryPoints: [`src/preload/${name}.ts`],
    outfile,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: ['electron'],
    logLevel: 'warning',
  })
}
