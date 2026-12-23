#!/usr/bin/env node
/**
 * Builds a single merged static Vercel bundle combining:
 *   - /               -> mobile-friendly launcher index.html
 *   - /Stock-Overseee -> Stock Overseee Expo Web export (--base-url /Stock-Overseee)
 *   - /OverCam        -> OverCam Expo Web export (--base-url /OverCam)
 *   - /vercel.json    -> subpath SPA rewrites + static preset overrides
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) flags[k] = v;
    else if (i + 1 < args.length && !args[i + 1].startsWith('--')) flags[k] = args[++i];
    else flags[k] = true;
  }
  return flags;
}

function runCommand(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: 'inherit',
      env: process.env,
      shell: process.platform === 'win32',
    });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} in ${cwd} exited with code ${code ?? 1}`));
    });
    child.on('error', reject);
  });
}

function launcherHtml() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
    <title>Stock Overseee &amp; OverCam — Operations Portal</title>
    <style>
      :root {
        color-scheme: light;
        --bg: #f1f5f9;
        --card: #ffffff;
        --text: #0f172a;
        --muted: #475569;
        --border: #e2e8f0;
        --blue: #1565c0;
        --cyan: #0284c7;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100dvh;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: linear-gradient(160deg, #eff6ff 0%, var(--bg) 55%, #ecfeff 100%);
        color: var(--text);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
      }
      main {
        width: 100%;
        max-width: 720px;
        display: grid;
        gap: 18px;
      }
      header {
        text-align: center;
        padding: 6px 4px;
      }
      h1 {
        margin: 0 0 8px;
        font-size: clamp(1.45rem, 3.2vw, 2rem);
        letter-spacing: -0.02em;
      }
      header p {
        margin: 0;
        color: var(--muted);
        font-size: 0.96rem;
        line-height: 1.45;
      }
      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
        gap: 14px;
      }
      .card {
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        gap: 14px;
        background: var(--card);
        border: 1px solid var(--border);
        border-radius: 16px;
        padding: 20px;
        text-decoration: none;
        color: inherit;
        box-shadow: 0 6px 20px rgba(15, 23, 42, 0.06);
        transition: transform 0.14s ease, box-shadow 0.14s ease, border-color 0.14s ease;
      }
      .card:hover, .card:focus-visible {
        transform: translateY(-2px);
        box-shadow: 0 10px 26px rgba(15, 23, 42, 0.11);
        outline: none;
      }
      .card.stock:hover, .card.stock:focus-visible { border-color: var(--blue); }
      .card.cam:hover, .card.cam:focus-visible { border-color: var(--cyan); }
      .badge {
        display: inline-block;
        font-size: 0.75rem;
        font-weight: 800;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        padding: 4px 9px;
        border-radius: 999px;
        margin-bottom: 10px;
      }
      .stock .badge { background: #dbeafe; color: #1e40af; }
      .cam .badge { background: #e0f2fe; color: #0369a1; }
      .card h2 {
        margin: 0 0 6px;
        font-size: 1.25rem;
      }
      .card p {
        margin: 0;
        color: var(--muted);
        font-size: 0.92rem;
        line-height: 1.45;
      }
      .cta {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 11px 14px;
        border-radius: 10px;
        font-weight: 700;
        font-size: 0.94rem;
        color: #ffffff;
      }
      .stock .cta { background: var(--blue); }
      .cam .cta { background: var(--cyan); }
      footer {
        text-align: center;
        color: var(--muted);
        font-size: 0.82rem;
        line-height: 1.4;
      }
    </style>
  </head>
  <body>
    <main>
      <header>
        <h1>Warehouse Operations Portal</h1>
        <p>Select an application to continue. Each app keeps its own independent login session.</p>
      </header>

      <section class="grid">
        <a class="card stock" href="/Stock-Overseee/">
          <div>
            <span class="badge">Paper Data Grid &amp; Master Data</span>
            <h2>Stock Overseee</h2>
            <p>Full Web Data Grid (IN/OUT/Transfer/Adjust by paper), live Master Data &amp; Recognition editing, Daily Journal, Customer Directory &amp; CSO Export.</p>
          </div>
          <span class="cta">Open /Stock-Overseee/ &rarr;</span>
        </a>

        <a class="card cam" href="/OverCam/">
          <div>
            <span class="badge">Read-Only Web Monitor</span>
            <h2>OverCam</h2>
            <p>Read-only Web portal to view mobile proof-of-work jobs, Drive photo links, Missing Qty alerts &amp; Customer lists. Camera capture stays mobile-only.</p>
          </div>
          <span class="cta">Open /OverCam/ &rarr;</span>
        </a>
      </section>

      <footer>
        Case-sensitive routes: <strong>/Stock-Overseee/</strong> &middot; <strong>/OverCam/</strong>
      </footer>
    </main>
  </body>
</html>
`;
}

function combinedVercelJson() {
  return {
    $schema: 'https://openapi.vercel.sh/vercel.json',
    framework: null,
    buildCommand: '',
    outputDirectory: '.',
    rewrites: [
      { source: '/Stock-Overseee', destination: '/Stock-Overseee/index.html' },
      { source: '/Stock-Overseee/:path*', destination: '/Stock-Overseee/index.html' },
      { source: '/OverCam', destination: '/OverCam/index.html' },
      { source: '/OverCam/:path*', destination: '/OverCam/index.html' },
    ],
  };
}

function statsRecursive(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = statsRecursive(full);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += fs.statSync(full).size;
    }
  }
  return { files, bytes };
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const cwd = process.cwd();
  const stockDir = path.resolve(cwd, typeof flags['stock-dir'] === 'string' ? flags['stock-dir'] : '.');
  const overcamDir = path.resolve(cwd, typeof flags['overcam-dir'] === 'string' ? flags['overcam-dir'] : '../OverCam');
  const outDir = path.resolve(cwd, typeof flags.out === 'string' ? flags.out : 'combined');
  const skipExport = flags['skip-export'] === true;
  const clearCache = flags.clear === true;

  if (!fs.existsSync(path.join(stockDir, 'package.json'))) {
    throw new Error(`Stock-Overseee not found at ${stockDir}`);
  }
  if (!fs.existsSync(path.join(overcamDir, 'package.json'))) {
    throw new Error(`OverCam not found at ${overcamDir}`);
  }

  const stockOut = path.join(outDir, 'Stock-Overseee');
  const overcamOut = path.join(outDir, 'OverCam');

  if (!skipExport) {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });

    const clearFlag = clearCache ? ['--clear'] : [];
    console.log(`\n[1/3] Exporting Stock-Overseee -> ${stockOut} (--base-url /Stock-Overseee)...`);
    await runCommand(
      'npm',
      ['run', 'web:build', '--', '--out', stockOut, '--base-url', '/Stock-Overseee', ...clearFlag],
      stockDir,
    );

    console.log(`\n[2/3] Exporting OverCam -> ${overcamOut} (--base-url /OverCam)...`);
    await runCommand(
      'npm',
      ['run', 'web:build', '--', '--out', overcamOut, '--base-url', '/OverCam', ...clearFlag],
      overcamDir,
    );
  } else {
    fs.mkdirSync(outDir, { recursive: true });
    if (!fs.existsSync(path.join(stockOut, 'index.html'))) {
      throw new Error(`Missing ${path.join(stockOut, 'index.html')} with --skip-export`);
    }
    if (!fs.existsSync(path.join(overcamOut, 'index.html'))) {
      throw new Error(`Missing ${path.join(overcamOut, 'index.html')} with --skip-export`);
    }
  }

  console.log(`\n[3/3] Writing launcher index.html & vercel.json into ${outDir}...`);
  fs.writeFileSync(path.join(outDir, 'index.html'), launcherHtml(), 'utf8');
  fs.writeFileSync(path.join(outDir, 'vercel.json'), `${JSON.stringify(combinedVercelJson(), null, 2)}\n`, 'utf8');

  const summary = statsRecursive(outDir);
  const mb = (summary.bytes / (1024 * 1024)).toFixed(2);
  console.log(`\nCombined Vercel bundle ready at: ${outDir}`);
  console.log(`Total files: ${summary.files} (Vercel Hobby limit: 15,000)`);
  console.log(`Total size:  ${mb} MB (${summary.bytes} bytes; Vercel Hobby limit: 100 MB)`);
  if (summary.files > 14000) {
    console.warn('WARNING: File count exceeds 14,000 — deploy using `vercel deploy --archive=tgz`.');
  }
  if (summary.bytes > 95 * 1024 * 1024) {
    console.warn('WARNING: Combined bundle approaches Vercel Hobby 100 MB limit.');
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
