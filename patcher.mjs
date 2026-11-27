#!/usr/bin/env node
/**
 * Antigravity Persian RTL Installer / Uninstaller / Status CLI
 * Supports both Antigravity Desktop (app.asar) and Antigravity IDE (resources/app/out).
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { patchAsar, readAsarFile, readAsarHeader, verifyAsarIntegrity } from './lib/asar.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DESKTOP_START_MARKER = '/* === AG_PERSIAN_RTL_START === */';
const DESKTOP_END_MARKER = '/* === AG_PERSIAN_RTL_END === */';
const IDE_IMPORT_LINE = "import './ag-persian-rtl-main.js';";
const OLD_IDE_IMPORT_RE = /^[ \t]*import\s+['"]\.\/antigravity-rtl-main\.js['"];?[ \t]*\r?\n?/gm;
const OUR_IDE_IMPORT_RE = /^[ \t]*import\s+['"]\.\/ag-persian-rtl-main\.js['"];?[ \t]*\r?\n?/gm;

function getDefaultPaths() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const desktopDir =
    process.env.ANTIGRAVITY_DESKTOP_RESOURCES ||
    path.join(localAppData, 'Programs', 'antigravity', 'resources');
  const ideAppDir =
    process.env.ANTIGRAVITY_IDE_APP ||
    path.join(localAppData, 'Programs', 'Antigravity IDE', 'resources', 'app');

  return {
    desktopResources: desktopDir,
    desktopAsar: path.join(desktopDir, 'app.asar'),
    ideAppDir,
    ideOutDir: path.join(ideAppDir, 'out'),
  };
}

function isProcessRunning(exeName) {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync(
      'tasklist',
      ['/NH', '/FO', 'CSV', '/FI', `IMAGENAME eq ${exeName}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return out.toLowerCase().includes(`"${exeName.toLowerCase()}"`);
  } catch (_) {
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function closeRunningProcess(exeName) {
  if (process.platform !== 'win32') return true;
  try {
    execFileSync('taskkill', ['/F', '/IM', exeName, '/T'], { stdio: 'ignore' });
  } catch (_) {}

  for (let i = 0; i < 20; i++) {
    if (!isProcessRunning(exeName)) {
      await sleep(500);
      return true;
    }
    await sleep(250);
  }
  return !isProcessRunning(exeName);
}

function relaunchDesktop(paths) {
  const exePath = path.resolve(paths.desktopResources, '..', 'Antigravity.exe');
  if (!fs.existsSync(exePath)) return false;
  const child = spawn(exePath, [], { detached: true, stdio: 'ignore' });
  child.unref();
  return true;
}

function readAsarVersion(asarPath) {
  try {
    const pkg = JSON.parse(readAsarFile(asarPath, 'package.json').toString('utf8'));
    return pkg.version || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

function inspectDesktopAsar(asarPath) {
  if (!fs.existsSync(asarPath)) return { exists: false };
  const version = readAsarVersion(asarPath);
  const size = fs.statSync(asarPath).size;
  let mainTxt = '';
  let preloadTxt = '';
  let utilsTxt = '';
  let hasVazirFont = false;
  try {
    const { header } = readAsarHeader(asarPath);
    hasVazirFont = Boolean(header?.files?.dist?.files?.['Vazirmatn-Variable.woff2']);
    mainTxt = readAsarFile(asarPath, 'dist/main.js').toString('utf8');
    preloadTxt = readAsarFile(asarPath, 'dist/preload.js').toString('utf8');
    utilsTxt = readAsarFile(asarPath, 'dist/utils.js').toString('utf8');
  } catch (err) {
    return { exists: true, version, size, error: err.message };
  }

  const hasOurs = utilsTxt.includes(DESKTOP_START_MARKER);
  const hasPersianGravity =
    mainTxt.includes('antigravityRtlCss') || preloadTxt.includes('persian-rtl');
  const hasOldMmnaderi =
    utilsTxt.includes('ANTIGRAVITY RTL PATCH') || utilsTxt.includes('__antigravityRtlCore');

  return {
    exists: true,
    version,
    size,
    hasVazirFont,
    hasOurs,
    hasPersianGravity,
    hasOldMmnaderi,
    isClean: !hasOurs && !hasPersianGravity && !hasOldMmnaderi,
  };
}

function inspectIdeOut(ideOutDir, ideAppDir) {
  const mainJs = path.join(ideOutDir, 'main.js');
  if (!fs.existsSync(mainJs)) return { exists: false };

  let version = 'unknown';
  try {
    const pkgPath = path.join(ideAppDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || 'unknown';
    }
  } catch (_) {}

  const mainTxt = fs.readFileSync(mainJs, 'utf8');
  const hasOurs =
    mainTxt.includes('ag-persian-rtl-main.js') &&
    fs.existsSync(path.join(ideOutDir, 'ag-persian-rtl-main.js')) &&
    fs.existsSync(path.join(ideOutDir, 'ag-persian-rtl-client.js'));
  const hasOldMmnaderi =
    mainTxt.includes('antigravity-rtl-main.js') ||
    fs.existsSync(path.join(ideOutDir, 'antigravity-rtl-main.js')) ||
    fs.existsSync(path.join(ideOutDir, 'antigravity-rtl-client.js'));

  return {
    exists: true,
    version,
    hasOurs,
    hasOldMmnaderi,
    hasOrigBackup: fs.existsSync(path.join(ideOutDir, 'main.js.persian-rtl.orig')),
  };
}

function findFontBuffer(paths) {
  const localAssetsFont = path.join(__dirname, 'assets', 'Vazirmatn-Variable.woff2');
  if (fs.existsSync(localAssetsFont)) return fs.readFileSync(localAssetsFont);

  const ideFont = path.join(paths.ideOutDir, 'Vazirmatn-Variable.woff2');
  if (fs.existsSync(ideFont)) return fs.readFileSync(ideFont);

  if (fs.existsSync(paths.desktopAsar)) {
    try {
      return readAsarFile(paths.desktopAsar, 'dist/Vazirmatn-Variable.woff2');
    } catch (_) {}
  }
  return null;
}

function buildDesktopUtilsHook() {
  return `${DESKTOP_START_MARKER}
    try {
      const __agFs = require('fs');
      const __agPath = require('path');
      const __agOs = require('os');
      const __agCfgFile = __agPath.join(__agOs.homedir(), '.ag-persian-rtl.json');
      const __agSafeFontRe = /^[\\p{L}\\p{N} ._-]{1,64}$/u;
      const __agReadCfg = () => {
        const cfg = { enabled: true, mode: 'full', smartBidi: true, faFont: '', fontSize: '', lineHeight: '1.7' };
        try {
          if (__agFs.existsSync(__agCfgFile)) {
            const raw = JSON.parse(__agFs.readFileSync(__agCfgFile, 'utf8'));
            if (raw && typeof raw === 'object') {
              if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;
              if (raw.mode === 'smart' || raw.mode === 'full') cfg.mode = raw.mode;
              if (typeof raw.smartBidi === 'boolean') cfg.smartBidi = raw.smartBidi;
              if (typeof raw.faFont === 'string' && __agSafeFontRe.test(raw.faFont.trim())) cfg.faFont = raw.faFont.trim();
              if (typeof raw.fontSize === 'string' && raw.fontSize.trim() !== '') {
                const n = Number(raw.fontSize);
                if (Number.isFinite(n) && n >= 12 && n <= 24) cfg.fontSize = String(Math.round(n));
              }
              if (typeof raw.lineHeight === 'string' && raw.lineHeight.trim() !== '') {
                const n = Number(raw.lineHeight);
                if (Number.isFinite(n) && n >= 1.2 && n <= 2.4) cfg.lineHeight = n.toFixed(1);
              }
            }
          }
        } catch (_) {}
        return cfg;
      };
      win.webContents.on('console-message', (_ev, ...args) => {
        const msg = args.length === 1 && args[0] && typeof args[0] === 'object' ? args[0].message : args[1];
        if (typeof msg === 'string' && msg.startsWith('AG_PERSIAN_RTL_SAVE|')) {
          try {
            const next = JSON.parse(msg.slice('AG_PERSIAN_RTL_SAVE|'.length));
            if (next && typeof next === 'object') {
              let existing = {};
              try {
                if (__agFs.existsSync(__agCfgFile)) existing = JSON.parse(__agFs.readFileSync(__agCfgFile, 'utf8'));
              } catch (_) {}
              __agFs.writeFileSync(__agCfgFile, JSON.stringify({ ...existing, ...next }, null, 2), 'utf8');
            }
          } catch (_) {}
        }
      });
      const __agInject = () => {
        try {
          const currentUrl = win.webContents.getURL() || '';
          if (!/^https?:\\/\\/(127\\.0\\.0\\.1|localhost):\\d+/i.test(currentUrl)) return;
          const clientPath = __agPath.join(__dirname, 'ag-persian-rtl-client.js');
          if (!__agFs.existsSync(clientPath)) return;
          const fontPath = __agPath.join(__dirname, 'Vazirmatn-Variable.woff2');
          const fontBase64 = __agFs.existsSync(fontPath) ? __agFs.readFileSync(fontPath).toString('base64') : '';
          const cfgJson = JSON.stringify(__agReadCfg());
          let code = __agFs.readFileSync(clientPath, 'utf8');
          code = code
            .replace("'__FONT_BASE64__'", () => JSON.stringify(fontBase64))
            .replace('/* __RTL_CONFIG_START__ */ null /* __RTL_CONFIG_END__ */', () => cfgJson);
          void win.webContents.executeJavaScript(code).catch(() => {});
        } catch (_) {}
      };
      win.webContents.on('dom-ready', __agInject);
      win.webContents.on('did-finish-load', __agInject);
    } catch (_) {}
    ${DESKTOP_END_MARKER}`;
}

function buildIdeMainHook() {
  return `/**
 * Antigravity Persian RTL Main-Process Hook (IDE)
 */
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_FILE = path.join(os.homedir(), '.ag-persian-rtl.json');
const SAFE_FONT_RE = /^[\\p{L}\\p{N} ._-]{1,64}$/u;

let cachedFontBase64 = null;
function getFontBase64() {
  if (cachedFontBase64 === null) {
    const fontPath = path.join(__dirname, 'Vazirmatn-Variable.woff2');
    cachedFontBase64 = fs.existsSync(fontPath)
      ? fs.readFileSync(fontPath).toString('base64')
      : '';
  }
  return cachedFontBase64;
}

function readConfig() {
  const cfg = {
    enabled: true,
    mode: 'full',
    smartBidi: true,
    faFont: '',
    fontSize: '',
    lineHeight: '1.7',
  };
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;
        if (raw.mode === 'smart' || raw.mode === 'full') cfg.mode = raw.mode;
        if (typeof raw.smartBidi === 'boolean') cfg.smartBidi = raw.smartBidi;
        if (typeof raw.faFont === 'string' && SAFE_FONT_RE.test(raw.faFont.trim())) {
          cfg.faFont = raw.faFont.trim();
        }
        if (typeof raw.fontSize === 'string' && raw.fontSize.trim() !== '') {
          const n = Number(raw.fontSize);
          if (Number.isFinite(n) && n >= 12 && n <= 24) cfg.fontSize = String(Math.round(n));
        }
        if (typeof raw.lineHeight === 'string' && raw.lineHeight.trim() !== '') {
          const n = Number(raw.lineHeight);
          if (Number.isFinite(n) && n >= 1.2 && n <= 2.4) cfg.lineHeight = n.toFixed(1);
        }
      }
    }
  } catch (_) {}
  return cfg;
}

app.on('browser-window-created', (_event, win) => {
  win.webContents.on('console-message', (_e, ...args) => {
    const msg =
      args.length === 1 && args[0] && typeof args[0] === 'object' ? args[0].message : args[1];
    if (typeof msg === 'string' && msg.startsWith('AG_PERSIAN_RTL_SAVE|')) {
      try {
        const next = JSON.parse(msg.slice('AG_PERSIAN_RTL_SAVE|'.length));
        if (next && typeof next === 'object') {
          let existing = {};
          try {
            if (fs.existsSync(CONFIG_FILE)) {
              existing = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            }
          } catch (_) {}
          fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...existing, ...next }, null, 2), 'utf8');
        }
      } catch (_) {}
    }
  });

  const inject = () => {
    try {
      const url = win.webContents.getURL() || '';
      if (
        !url.includes('workbench') &&
        !url.includes('jetski') &&
        !url.endsWith('.html') &&
        !/^https?:\\/\\/(127\\.0\\.0\\.1|localhost):\\d+/i.test(url)
      ) {
        return;
      }
      const clientPath = path.join(__dirname, 'ag-persian-rtl-client.js');
      if (!fs.existsSync(clientPath)) return;

      let code = fs.readFileSync(clientPath, 'utf8');
      const cfgJson = JSON.stringify(readConfig());
      const fontBase64 = getFontBase64();
      code = code
        .replace("'__FONT_BASE64__'", () => JSON.stringify(fontBase64))
        .replace('/* __RTL_CONFIG_START__ */ null /* __RTL_CONFIG_END__ */', () => cfgJson);

      void win.webContents.executeJavaScript(code).catch(() => {});
    } catch (_) {}
  };

  win.webContents.on('dom-ready', inject);
  win.webContents.on('did-finish-load', inject);
});
`;
}

/**
 * Patches a clean source ASAR into destAsar with dist/utils.js hook,
 * dist/ag-persian-rtl-client.js, and optional Vazirmatn-Variable.woff2.
 */
export function patchDesktopAsar(srcAsar, destAsar, { clientJsBuffer, fontBuffer } = {}) {
  const utilsRaw = readAsarFile(srcAsar, 'dist/utils.js').toString('utf8');
  if (utilsRaw.includes(DESKTOP_START_MARKER)) {
    throw new Error('Source ASAR already contains AG_PERSIAN_RTL hook.');
  }

  const anchor = 'void win.loadURL(url);';
  const anchorIdx = utilsRaw.indexOf(anchor);
  if (anchorIdx === -1) {
    throw new Error(`Could not locate "${anchor}" inside dist/utils.js`);
  }

  const patchedUtils =
    utilsRaw.slice(0, anchorIdx) +
    buildDesktopUtilsHook() +
    '\n    ' +
    utilsRaw.slice(anchorIdx);

  const clientBuf =
    clientJsBuffer || fs.readFileSync(path.join(__dirname, 'engine', 'rtl-core.js'));

  const addEntries = {
    'dist/ag-persian-rtl-client.js': clientBuf,
  };
  if (fontBuffer) {
    addEntries['dist/Vazirmatn-Variable.woff2'] = fontBuffer;
  }

  return patchAsar(srcAsar, destAsar, {
    replace: { 'dist/utils.js': patchedUtils },
    add: addEntries,
  });
}

function resolveCleanDesktopBase(paths) {
  const current = inspectDesktopAsar(paths.desktopAsar);
  if (!current.exists) {
    throw new Error(`app.asar was not found: ${paths.desktopAsar}`);
  }
  const origBackup = `${paths.desktopAsar}.persian-rtl.orig`;

  if (current.isClean) {
    // Current app.asar is clean (fresh install or newly updated) — update backup
    fs.copyFileSync(paths.desktopAsar, origBackup);
    return origBackup;
  }

  if (fs.existsSync(origBackup)) {
    const info = inspectDesktopAsar(origBackup);
    if (info.isClean && info.version === current.version) {
      return origBackup;
    }
  }

  const candidateBackups = [
    `${paths.desktopAsar}.agybak`,
    `${paths.desktopAsar}.old`,
    `${paths.desktopAsar}.bak`,
  ];
  for (const cand of candidateBackups) {
    if (!fs.existsSync(cand)) continue;
    const info = inspectDesktopAsar(cand);
    if (info.isClean && info.version === current.version) {
      fs.copyFileSync(cand, origBackup);
      return origBackup;
    }
  }

  throw new Error(
    `Could not find a clean matching backup (v${current.version}) for app.asar. Please repair or reinstall Antigravity.`
  );
}

function ensureHtmlFontSrcData(htmlPath) {
  if (!fs.existsSync(htmlPath)) return false;
  const content = fs.readFileSync(htmlPath, 'utf8');
  const match = content.match(/font-src\b([\s\S]*?);/);
  if (!match) return false;
  if (/\bdata:/.test(match[1])) return false;

  const backupPath = `${htmlPath}.persian-rtl.orig`;
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(htmlPath, backupPath);
  }
  const updatedSection = match[0].replace(/('self')/, "$1\n\t\t\t\t\tdata:");
  const updated = content.replace(match[0], updatedSection);
  fs.writeFileSync(htmlPath, updated, 'utf8');
  return true;
}

function installDesktop(paths, fontBuffer) {
  if (!fs.existsSync(paths.desktopAsar)) {
    console.log('[SKIP] Antigravity Desktop was not found on this machine.');
    return;
  }
  if (isProcessRunning('Antigravity.exe')) {
    throw new Error(
      'Antigravity Desktop is currently running. Close it completely first and try again.'
    );
  }

  const cleanBase = resolveCleanDesktopBase(paths);
  const clientBuf = fs.readFileSync(path.join(__dirname, 'engine', 'rtl-core.js'));
  const result = patchDesktopAsar(cleanBase, paths.desktopAsar, {
    clientJsBuffer: clientBuf,
    fontBuffer,
  });

  const finalSizeMb = (fs.statSync(paths.desktopAsar).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[OK] Antigravity Desktop patched (size: ${finalSizeMb} MB | unpacked entries preserved: ${result.unpackedCount}).`
  );
}

function installIde(paths, fontBuffer) {
  const mainJsPath = path.join(paths.ideOutDir, 'main.js');
  if (!fs.existsSync(mainJsPath)) {
    console.log('[SKIP] Antigravity IDE was not found on this machine.');
    return;
  }
  if (isProcessRunning('Antigravity IDE.exe')) {
    throw new Error(
      'Antigravity IDE is currently running. Close it completely first and try again.'
    );
  }

  // Clean up old mmnaderi files if present
  for (const oldFile of ['antigravity-rtl-main.js', 'antigravity-rtl-client.js']) {
    const p = path.join(paths.ideOutDir, oldFile);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const rawMain = fs.readFileSync(mainJsPath, 'utf8');
  const cleanMain = rawMain.replace(OLD_IDE_IMPORT_RE, '').replace(OUR_IDE_IMPORT_RE, '');

  const mainBackupPath = path.join(paths.ideOutDir, 'main.js.persian-rtl.orig');
  if (!fs.existsSync(mainBackupPath) || fs.readFileSync(mainBackupPath, 'utf8') !== cleanMain) {
    fs.writeFileSync(mainBackupPath, cleanMain, 'utf8');
  }

  fs.writeFileSync(mainJsPath, `${IDE_IMPORT_LINE}\n${cleanMain}`, 'utf8');
  fs.writeFileSync(path.join(paths.ideOutDir, 'ag-persian-rtl-main.js'), buildIdeMainHook(), 'utf8');
  fs.copyFileSync(
    path.join(__dirname, 'engine', 'rtl-core.js'),
    path.join(paths.ideOutDir, 'ag-persian-rtl-client.js')
  );

  const ideFontPath = path.join(paths.ideOutDir, 'Vazirmatn-Variable.woff2');
  if (fontBuffer && !fs.existsSync(ideFontPath)) {
    fs.writeFileSync(ideFontPath, fontBuffer);
  }

  const workbenchDir = path.join(paths.ideOutDir, 'vs', 'code', 'electron-browser', 'workbench');
  for (const htmlName of ['workbench.html', 'workbench-jetski-agent.html']) {
    ensureHtmlFontSrcData(path.join(workbenchDir, htmlName));
  }

  console.log('[OK] Antigravity IDE patched (legacy patch cleaned up).');
}

function uninstallDesktop(paths) {
  if (!fs.existsSync(paths.desktopAsar)) return;
  if (isProcessRunning('Antigravity.exe')) {
    throw new Error(
      'Antigravity Desktop is currently running. Close it completely first and try again.'
    );
  }

  const origBackup = `${paths.desktopAsar}.persian-rtl.orig`;
  if (fs.existsSync(origBackup)) {
    verifyAsarIntegrity(origBackup);
    fs.copyFileSync(origBackup, paths.desktopAsar);
    console.log('[OK] Antigravity Desktop restored to original backup.');
  } else {
    console.log('[!] Original backup app.asar.persian-rtl.orig was not found for Desktop.');
  }
}

function uninstallIde(paths) {
  const mainJsPath = path.join(paths.ideOutDir, 'main.js');
  if (!fs.existsSync(mainJsPath)) return;
  if (isProcessRunning('Antigravity IDE.exe')) {
    throw new Error(
      'Antigravity IDE is currently running. Close it completely first and try again.'
    );
  }

  const mainBackupPath = path.join(paths.ideOutDir, 'main.js.persian-rtl.orig');
  if (fs.existsSync(mainBackupPath)) {
    fs.copyFileSync(mainBackupPath, mainJsPath);
  } else {
    const cleanMain = fs.readFileSync(mainJsPath, 'utf8').replace(OUR_IDE_IMPORT_RE, '');
    fs.writeFileSync(mainJsPath, cleanMain, 'utf8');
  }

  for (const file of ['ag-persian-rtl-main.js', 'ag-persian-rtl-client.js']) {
    const p = path.join(paths.ideOutDir, file);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const workbenchDir = path.join(paths.ideOutDir, 'vs', 'code', 'electron-browser', 'workbench');
  for (const htmlName of ['workbench.html', 'workbench-jetski-agent.html']) {
    const origHtml = path.join(workbenchDir, `${htmlName}.persian-rtl.orig`);
    const targetHtml = path.join(workbenchDir, htmlName);
    if (fs.existsSync(origHtml)) {
      fs.copyFileSync(origHtml, targetHtml);
      fs.unlinkSync(origHtml);
    }
  }

  console.log('[OK] Antigravity IDE restored to original state.');
}

function printStatus(paths) {
  const desktop = inspectDesktopAsar(paths.desktopAsar);
  const ide = inspectIdeOut(paths.ideOutDir, paths.ideAppDir);

  console.log('=== Antigravity Persian RTL (@kolandjs1) ===');
  if (!desktop.exists) {
    console.log('1) Antigravity Desktop: Not found');
  } else {
    const tags = [];
    if (desktop.hasOurs) tags.push('Installed (Antigravity Persian RTL)');
    if (desktop.hasPersianGravity) tags.push('Legacy patch: Persian Gravity');
    if (desktop.hasOldMmnaderi) tags.push('Legacy patch: mmnaderi/antigravity-rtl');
    if (desktop.isClean) tags.push('Clean (unpatched)');
    const sizeMb = (desktop.size / (1024 * 1024)).toFixed(2);
    console.log(`1) Antigravity Desktop v${desktop.version} (${sizeMb} MB): ${tags.join(' + ')}`);
    console.log(`   Path: ${paths.desktopAsar}`);
  }

  if (!ide.exists) {
    console.log('2) Antigravity IDE: Not found');
  } else {
    const tags = [];
    if (ide.hasOurs) tags.push('Installed (Antigravity Persian RTL)');
    if (ide.hasOldMmnaderi) tags.push('Legacy patch: mmnaderi/antigravity-rtl');
    if (!ide.hasOurs && !ide.hasOldMmnaderi) tags.push('Clean (unpatched)');
    console.log(`2) Antigravity IDE v${ide.version}: ${tags.join(' + ')}`);
    console.log(`   Path: ${paths.ideOutDir}`);
  }
}

async function runInteractiveMenu(paths) {
  printStatus(paths);
  const desktopRunning = isProcessRunning('Antigravity.exe');
  const ideRunning = isProcessRunning('Antigravity IDE.exe');
  if (desktopRunning || ideRunning) {
    const active = [
      desktopRunning ? 'Antigravity Desktop' : '',
      ideRunning ? 'Antigravity IDE' : '',
    ].filter(Boolean);
    console.log(`Running: ${active.join(' / ')}`);
  } else {
    console.log('Running: None (all apps closed)');
  }

  console.log('');
  console.log('[1] Install / Update Persian RTL');
  console.log('[2] Uninstall & Restore Original');
  console.log('[3] Exit');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const choice = (await rl.question('\nSelect an option (1/2/3): ')).trim();
    if (choice !== '1' && choice !== '2') return;

    const deskNow = isProcessRunning('Antigravity.exe');
    const ideNow = isProcessRunning('Antigravity IDE.exe');
    let closedDesktop = false;

    if (deskNow || ideNow) {
      const ans = (
        await rl.question(
          'App is currently running (possibly in System Tray). Close it automatically and continue? (y/n): '
        )
      )
        .trim()
        .toLowerCase();
      if (ans !== 'y' && ans !== 'yes') {
        console.log('Cancelled. Please close Antigravity completely and try again.');
        return;
      }
      if (deskNow) {
        const ok = await closeRunningProcess('Antigravity.exe');
        if (!ok) throw new Error('Failed to close Antigravity.exe automatically.');
        closedDesktop = true;
      }
      if (ideNow) {
        const ok = await closeRunningProcess('Antigravity IDE.exe');
        if (!ok) throw new Error('Failed to close Antigravity IDE.exe automatically.');
      }
    }

    if (choice === '1') {
      const fontBuffer = findFontBuffer(paths);
      installDesktop(paths, fontBuffer);
      installIde(paths, fontBuffer);
    } else {
      uninstallDesktop(paths);
      uninstallIde(paths);
    }

    if (closedDesktop) {
      const launchAns = (
        await rl.question('Relaunch Antigravity Desktop now? (y/n): ')
      )
        .trim()
        .toLowerCase();
      if (launchAns === 'y' || launchAns === 'yes') {
        if (relaunchDesktop(paths)) {
          console.log('[OK] Antigravity Desktop relaunched.');
        }
      }
    }
  } finally {
    rl.close();
  }
}

function parseArgs(argv) {
  let command = 'status';
  let target = 'all';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === 'install' || arg === 'uninstall' || arg === 'status' || arg === 'menu') {
      command = arg;
    } else if (arg === '--target' && argv[i + 1]) {
      target = argv[++i];
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
    }
  }
  return { command, target };
}

async function main() {
  const { command, target } = parseArgs(process.argv.slice(2));
  const paths = getDefaultPaths();

  try {
    if (command === 'menu') {
      await runInteractiveMenu(paths);
      return;
    }

    if (command === 'status') {
      printStatus(paths);
      return;
    }

    if (command === 'install') {
      const fontBuffer = findFontBuffer(paths);
      if (target === 'all' || target === 'desktop') installDesktop(paths, fontBuffer);
      if (target === 'all' || target === 'ide') installIde(paths, fontBuffer);
      return;
    }

    if (command === 'uninstall') {
      if (target === 'all' || target === 'desktop') uninstallDesktop(paths);
      if (target === 'all' || target === 'ide') uninstallIde(paths);
      return;
    }
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  void main();
}
