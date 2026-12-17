#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = process.cwd();
const APP_JSON = path.join(ROOT, 'app.json');
const PKG_JSON = path.join(ROOT, 'package.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < args.length && !args[i + 1].startsWith('--')) flags[k] = args[++i];
      else flags[k] = true;
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

function runExpo(args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['expo', ...args], {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, ...envExtra },
      shell: process.platform === 'win32',
    });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`expo ${args.join(' ')} exited with code ${code ?? 1}`));
    });
    child.on('error', reject);
  });
}

function ensureSpaFiles(outDir) {
  const indexFile = path.join(outDir, 'index.html');
  const fallbackFile = path.join(outDir, '404.html');
  const nojekyllFile = path.join(outDir, '.nojekyll');
  if (fs.existsSync(indexFile) && !fs.existsSync(fallbackFile)) {
    fs.copyFileSync(indexFile, fallbackFile);
  }
  if (fs.existsSync(outDir) && !fs.existsSync(nojekyllFile)) {
    fs.writeFileSync(nojekyllFile, '');
  }
}

function checkDoctor() {
  const pkg = readJson(PKG_JSON) ?? {};
  const app = readJson(APP_JSON) ?? {};
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const envFile = fs.existsSync(path.join(ROOT, '.env'));
  const hasUrl = Boolean(process.env.EXPO_PUBLIC_SUPABASE_URL) || (envFile && /EXPO_PUBLIC_SUPABASE_URL=.+/.test(fs.readFileSync(path.join(ROOT, '.env'), 'utf8')));
  const hasKey = Boolean(process.env.EXPO_PUBLIC_SUPABASE_KEY) || (envFile && /EXPO_PUBLIC_SUPABASE_KEY=.+/.test(fs.readFileSync(path.join(ROOT, '.env'), 'utf8')));

  const rows = [
    ['App Name', app?.expo?.name ?? pkg.name ?? 'Expo App'],
    ['Node Version', process.version],
    ['Expo SDK', deps.expo ?? 'missing'],
    ['react-native-web', deps['react-native-web'] ?? 'MISSING'],
    ['@expo/metro-runtime', deps['@expo/metro-runtime'] ?? 'MISSING'],
    ['app.json web.output', app?.expo?.web?.output ?? 'unset (default single)'],
    ['EXPO_PUBLIC_SUPABASE_URL', hasUrl ? 'configured' : 'missing (.env or shell env needed at build/dev)'],
    ['EXPO_PUBLIC_SUPABASE_KEY', hasKey ? 'configured' : 'missing (.env or shell env needed at build/dev)'],
  ];

  console.log('\nWeb CLI Doctor\n--------------');
  for (const [k, v] of rows) console.log(`${k.padEnd(26)} ${v}`);
  console.log('');
  if (!deps['react-native-web'] || !deps['@expo/metro-runtime']) {
    console.error('Missing Web runtime packages. Run: npx expo install react-native-web @expo/metro-runtime');
    process.exitCode = 1;
  }
}

function serveDist(outDir, port, host) {
  const absDir = path.resolve(ROOT, outDir);
  if (!fs.existsSync(path.join(absDir, 'index.html'))) {
    console.error(`No web build found at ${absDir}. Run "npm run web:build" first (or "npm run web:preview").`);
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    let relPath = decodeURIComponent(cleanUrl).replace(/^\/+/, '');
    if (!relPath) relPath = 'index.html';

    let filePath = path.resolve(absDir, relPath);
    if (filePath !== absDir && !filePath.startsWith(absDir + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      const nestedIndex = path.join(filePath, 'index.html');
      if (fs.existsSync(nestedIndex)) filePath = nestedIndex;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const htmlCandidate = `${filePath}.html`;
      if (fs.existsSync(htmlCandidate)) filePath = htmlCandidate;
      else filePath = path.join(absDir, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    fs.createReadStream(filePath).pipe(res);
  });

  server.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`\nServing Expo Web production build from ${outDir}`);
    console.log(`Local URL: http://${displayHost}:${port}`);
    console.log('Press Ctrl+C to stop.\n');
  });
}

function printHelp() {
  const pkg = readJson(PKG_JSON) ?? {};
  const name = pkg.name ?? 'app';
  console.log(`
${name} Web CLI
${'='.repeat(name.length + 8)}

Usage:
  npm run web:cli -- <command> [options]

Commands:
  dev | start       Start interactive Expo Web dev server (HMR)
  build             Export production static Web SPA into dist/
  serve             Serve built dist/ folder with SPA routing fallback
  preview           Build dist/ and immediately serve it on localhost
  doctor            Verify Web dependencies, app.json, and Supabase env
  help              Show this help message

Options:
  --port <num>      Port for dev or serve server (default: 8081)
  --host <addr>     Bind host for serve server (default: 0.0.0.0)
  --out <dir>       Output directory for build/serve (default: dist)
  --base-url <url>  Public subpath prefix for hosted subfolders (e.g. /Stock-Overseee)
  --clear           Clear Metro bundler cache when starting or building
`);
}

async function main() {
  const [cmd = 'help', ...rawArgs] = process.argv.slice(2);
  const { flags } = parseFlags(rawArgs);
  const outDir = typeof flags.out === 'string' ? flags.out : 'dist';
  const port = Number(flags.port || process.env.PORT || 8081);
  const host = typeof flags.host === 'string' ? flags.host : '0.0.0.0';

  if (cmd === 'help' || cmd === '-h' || cmd === '--help') {
    printHelp();
    return;
  }

  if (cmd === 'doctor') {
    checkDoctor();
    return;
  }

  if (cmd === 'dev' || cmd === 'start') {
    const expoArgs = ['start', '--web'];
    if (flags.port) expoArgs.push('--port', String(port));
    if (flags.clear) expoArgs.push('--clear');
    await runExpo(expoArgs);
    return;
  }

  if (cmd === 'build' || cmd === 'preview') {
    const expoArgs = ['export', '--platform', 'web', '--output-dir', outDir];
    if (flags.clear) expoArgs.push('--clear');
    const envExtra =
      typeof flags['base-url'] === 'string'
        ? { EXPO_BASE_URL: flags['base-url'], EXPO_PUBLIC_BASE_URL: flags['base-url'] }
        : {};
    await runExpo(expoArgs, envExtra);
    ensureSpaFiles(path.resolve(ROOT, outDir));
    console.log(`\nWeb bundle ready in ${outDir}/ (includes SPA 404.html & .nojekyll).\n`);
    if (cmd === 'preview') serveDist(outDir, port, host);
    return;
  }

  if (cmd === 'serve') {
    serveDist(outDir, port, host);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
