import { transform } from 'esbuild';
import { rollup } from 'rollup';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dest = path.join(root, process.argv.includes('--browser-test') ? '.tooling/browser-dist' : 'dist');
const url = (process.env.MANITTO_SUPABASE_URL ?? '').trim().replace(/\/$/, '');
const key = (process.env.MANITTO_SUPABASE_KEY ?? '').trim();
const captcha = (process.env.MANITTO_TURNSTILE_SITE_KEY ?? '').trim();
const hosted = process.env.MANITTO_REQUIRE_CONFIG === 'true';
const setupPreview = process.env.MANITTO_SETUP_PREVIEW === 'true';

function publicKey(value) {
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(value)) return true;
  try {
    const pieces = value.split('.');
    return pieces.length === 3 && JSON.parse(Buffer.from(pieces[1], 'base64url')).role === 'anon';
  } catch { return false; }
}

if ((hosted || url || key) && (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !publicKey(key))) {
  throw new Error('Set the hosted Supabase project URL and a publishable or legacy anon key.');
}
if ((hosted && !setupPreview && !captcha) || (captcha && !/^[A-Za-z0-9_-]{12,100}$/.test(captcha))) {
  throw new Error('Set the public Turnstile site key for the hosted build.');
}

await mkdir(dest, { recursive: true });
const settings = 'export const config = ' + JSON.stringify({ url, key, captcha, setupPreview }) + ';';
const bundle = await rollup({
  input: path.join(root, 'web', 'app.js'),
  plugins: [{
    name: 'public-configuration',
    resolveId(id) { return id === './config.js' ? '\0manitto-config' : null; },
    load(id) { return id === '\0manitto-config' ? settings : null; },
  }, nodeResolve({ browser: true, preferBuiltins: false }), commonjs(), json()],
});
try {
  const { output } = await bundle.generate({ format: 'esm', inlineDynamicImports: true });
  const result = await transform(output[0].code, {
    format: 'esm', target: ['es2022', 'safari16'], minify: true, legalComments: 'eof',
  });
  await writeFile(path.join(dest, 'app.js'), result.code);
} finally {
  await bundle.close();
}
await Promise.all(['index.html', 'app.css'].map(name => copyFile(path.join(root, 'web', name), path.join(dest, name))));
await writeFile(path.join(dest, '.nojekyll'), '');
console.log('GitHub Pages build ready in ' + path.relative(root, dest) + '.');
