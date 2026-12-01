import { build } from 'esbuild';

// One file per side, dependencies bundled in: the resource folder needs no node_modules on the server.
const common = { bundle: true, legalComments: 'none', logLevel: 'info' };

await Promise.all([
  build({
    ...common,
    entryPoints: ['src/server/index.ts'],
    outfile: 'dist/server.js',
    platform: 'node',
    format: 'cjs',
    // Must match tsconfig.base.json: FXServer's default Node 16.
    target: 'node16',
  }),
  build({
    ...common,
    entryPoints: ['src/client/index.ts'],
    outfile: 'dist/client.js',
    // The game client runs scripts in its own V8, without Node APIs.
    platform: 'neutral',
    format: 'iife',
    target: 'es2020',
  }),
]);
