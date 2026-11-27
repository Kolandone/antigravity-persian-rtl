import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  patchAsar,
  readAsarFile,
  readAsarHeader,
  verifyAsarIntegrity,
} from '../lib/asar.js';
import { patchDesktopAsar } from '../patcher.mjs';

const require = createRequire(import.meta.url);
const rtl = require('../engine/rtl-core.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { LRI, PDI, detectBlockDir, isolateMixedBidi, stripBidiIsolates, buildCss } = rtl;

const iso = (s) => `${LRI}${s}${PDI}`;

test('detectBlockDir: full vs smart modes and mixed starters', () => {
  assert.equal(detectBlockDir('سلام دنیا', { mode: 'smart' }), 'rtl');
  assert.equal(detectBlockDir('Antigravity یک ابزار عالی است', { mode: 'smart' }), 'rtl');
  assert.equal(detectBlockDir('1. npm install رو اجرا کن', { mode: 'smart' }), 'rtl');
  assert.equal(detectBlockDir(' رو باز کن', { mode: 'smart' }), 'rtl');
  assert.equal(detectBlockDir('Pure English paragraph.', { mode: 'smart', inChatContainer: true }), 'ltr');
  assert.equal(detectBlockDir('Pure English paragraph.', { mode: 'full', inChatContainer: true }), 'rtl');
  assert.equal(detectBlockDir('Thinking in English...', { mode: 'full', inChatContainer: true, isThinking: true }), 'ltr');
  assert.equal(detectBlockDir('در حال فکر کردن...', { mode: 'full', inChatContainer: true, isThinking: true }), 'rtl');
  assert.equal(detectBlockDir('1234', { mode: 'smart', inPersianContext: true }), 'rtl');
  assert.equal(detectBlockDir('', { mode: 'full', inChatContainer: true }), 'rtl');
});

test('isolateMixedBidi: technical names, flags, handles, generics', () => {
  const cases = [
    ['پشتیبانی از C++ و C# عالیه', `پشتیبانی از ${iso('C++')} و ${iso('C#')} عالیه`],
    ['نسخه .NET 8 منتشر شد', `نسخه ${iso('.NET 8')} منتشر شد`],
    ['تابع foo(a, b) را صدا بزن', `تابع ${iso('foo(a, b)')} را صدا بزن`],
    ['نوع Array<string> و Map<string, number>', `نوع ${iso('Array<string>')} و ${iso('Map<string, number>')}`],
    ['دستور npm install --save-dev --mode=prod -rf', `دستور ${iso('npm install --save-dev --mode=prod -rf')}`],
    ['اکانت @kolandjs1 و پکیج @scope/pkg و باگ #42', `اکانت ${iso('@kolandjs1')} و پکیج ${iso('@scope/pkg')} و باگ ${iso('#42')}`],
    ['نسخه v2.4.1-beta.2 با حجم 5.2MB و 100px', `نسخه ${iso('v2.4.1-beta.2')} با حجم ${iso('5.2MB')} و ${iso('100px')}`],
  ];

  for (const [input, expected] of cases) {
    assert.equal(isolateMixedBidi(input), expected, `Failed on: ${input}`);
  }
});

test('isolateMixedBidi: signed numbers, currencies, dates, times, ranges', () => {
  const cases = [
    ['دمای -5 تا +10 و کاهش -۱۵ درجه', `دمای ${iso('-5')} تا ${iso('+10')} و کاهش ${iso('-۱۵')} درجه`],
    ['کاهش -12.5% در قیمت $100 و 100$ و €50', `کاهش ${iso('-12.5%')} در قیمت ${iso('$100')} و ${iso('100$')} و ${iso('€50')}`],
    ['تخفیف 100% یا %50 روی 100€', `تخفیف ${iso('100%')} یا ${iso('%50')} روی ${iso('100€')}`],
    ['تاریخ 2026-11-27 معادل 1404/09/06 و ۱۴۰۴/۰۹/۰۶ است', `تاریخ ${iso('2026-11-27')} معادل ${iso('1404/09/06')} و ${iso('۱۴۰۴/۰۹/۰۶')} است`],
    ['ساعت 12:30:45 با نسبت 16:9 و 1920x1080', `ساعت ${iso('12:30:45')} با نسبت ${iso('16:9')} و ${iso('1920x1080')}`],
    ['آدرس 127.0.0.1:8080 در بازه 10 - 20 و ۱۰ - ۲۰ و 1..100', `آدرس ${iso('127.0.0.1:8080')} در بازه ${iso('10 - 20')} و ${iso('۱۰ - ۲۰')} و ${iso('1..100')}`],
    ['ارتقا v1.0 -> v2.0 انجام شد', `ارتقا ${iso('v1.0 -> v2.0')} انجام شد`],
  ];

  for (const [input, expected] of cases) {
    assert.equal(isolateMixedBidi(input), expected, `Failed on: ${input}`);
  }
});

test('isolateMixedBidi: paths, URLs, emails, balanced parentheses, and punctuation', () => {
  const cases = [
    ['مسیر C:\\Users\\user\\app.asar و /usr/local/bin/node', `مسیر ${iso('C:\\Users\\user\\app.asar')} و ${iso('/usr/local/bin/node')}`],
    ['پوشه C:\\Windows\\ و /usr/local/ را چک کن', `پوشه ${iso('C:\\Windows\\')} و ${iso('/usr/local/')} را چک کن`],
    ['لینک https://github.com/Kolandone/antigravity-persian-rtl و ایمیل test@example.com', `لینک ${iso('https://github.com/Kolandone/antigravity-persian-rtl')} و ایمیل ${iso('test@example.com')}`],
    ['فریم‌ورک (مثل React 19) خوب است', `فریم‌ورک (مثل ${iso('React 19')}) خوب است`],
    ['فراخوانی (مثل تابع foo(x)) انجام شد', `فراخوانی (مثل تابع ${iso('foo(x)')}) انجام شد`],
    ['آدرس (https://example.com.) را ببین', `آدرس (${iso('https://example.com')}.) را ببین`],
    ['ابزار Next.js 15 (App Router) آماده است', `ابزار ${iso('Next.js 15 (App Router)')} آماده است`],
    ["خطای TypeError: Cannot read properties of undefined (reading 'x') رخ داد", `خطای ${iso("TypeError: Cannot read properties of undefined (reading 'x')")} رخ داد`],
    ['فایل app.js:', `فایل ${iso('app.js')}:`],
    ['بزن روی Next.', `بزن روی ${iso('Next')}.`],
    ['1. فایل main.js رو باز کن', `1. فایل ${iso('main.js')} رو باز کن`],
    ['1. main.js رو باز کن', `1. ${iso('main.js')} رو باز کن`],
  ];

  for (const [input, expected] of cases) {
    assert.equal(isolateMixedBidi(input), expected, `Failed on: ${input}`);
  }
});

test('isolateMixedBidi: pure Persian, bare integers, idempotency, and clipboard strip', () => {
  const untouched = [
    'سلام! چطوری؟ (خوبم) - عالیه',
    'پورت 8080 در 5 دقیقه',
    'مورد 10 - توضیحات کامل',
    'می‌شود که این‌طور باشد.',
  ];
  for (const s of untouched) {
    assert.equal(isolateMixedBidi(s), s);
  }

  const complex =
    'در C++ و (مثل تابع foo(x)) تاریخ ۱۴۰۴/۰۹/۰۶ و -۱۵% با TypeError: Cannot read properties of undefined (reading \'x\')';
  const once = isolateMixedBidi(complex);
  const twice = isolateMixedBidi(once);
  assert.equal(twice, once, 'isolateMixedBidi must be idempotent');
  assert.equal(stripBidiIsolates(once), complex, 'stripBidiIsolates must restore exact original text');
});

test('buildCss: enforces safe ZWNJ font range, inline code isolate, Lexical stability, and no global * override', () => {
  const css = buildCss({ enabled: true, faFont: 'Vazir', lineHeight: '1.8', fontSize: '15' }, '');
  assert.match(css, /U\+200C-200F/);
  assert.doesNotMatch(css, /^\s*\*\s*\{/m);
  assert.doesNotMatch(css, /unicode-bidi:\s*plaintext/);
  assert.match(css, /:not\(pre\)\s*>\s*code[\s\S]*?unicode-bidi:\s*isolate\s*!important/);
  assert.match(css, /\[data-lexical-text="true"\]\s*\{\s*unicode-bidi:\s*normal\s*!important/);
  assert.equal(buildCss({ enabled: false }, ''), '');
});

test('lib/asar.js: synthetic round-trip with nested dirs, unpacked, symlinks, unicode, and integrity', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-asar-syn-'));
  try {
    const srcAsar = path.join(tmpDir, 'src.asar');
    const dstAsar = path.join(tmpDir, 'dst.asar');

    const fileA = Buffer.from('console.log("hello");\n', 'utf8');
    const fileB = Buffer.from('متن فارسی یک\n', 'utf8');
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

    const headerObj = {
      files: {
        'package.json': {
          size: 15,
          offset: '0',
          integrity: { algorithm: 'SHA256', hash: sha(Buffer.from('{"name":"test"}')), blockSize: 4194304, blocks: [sha(Buffer.from('{"name":"test"}'))] },
        },
        nested: {
          files: {
            'a.js': {
              size: fileA.length,
              offset: '15',
              integrity: { algorithm: 'SHA256', hash: sha(fileA), blockSize: 4194304, blocks: [sha(fileA)] },
            },
            'native.node': {
              size: 123,
              unpacked: true,
              integrity: { algorithm: 'SHA256', hash: sha(Buffer.from('abc')), blockSize: 4194304, blocks: [sha(Buffer.from('abc'))] },
            },
            'sym.lnk': { link: 'a.js' },
          },
        },
        'فایل': {
          files: {
            'متن.txt': {
              size: fileB.length,
              offset: String(15 + fileA.length),
              integrity: { algorithm: 'SHA256', hash: sha(fileB), blockSize: 4194304, blocks: [sha(fileB)] },
            },
          },
        },
      },
    };

    const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
    // Force odd jsonLen padding check
    const alignedLen = Math.ceil(jsonBuf.length / 4) * 4;
    const hdr = Buffer.alloc(16);
    hdr.writeUInt32LE(4, 0);
    hdr.writeUInt32LE(alignedLen + 8, 4);
    hdr.writeUInt32LE(alignedLen + 4, 8);
    hdr.writeUInt32LE(jsonBuf.length, 12);

    fs.writeFileSync(
      srcAsar,
      Buffer.concat([
        hdr,
        jsonBuf,
        Buffer.alloc(alignedLen - jsonBuf.length),
        Buffer.from('{"name":"test"}', 'utf8'),
        fileA,
        fileB,
      ])
    );

    const verification = patchAsar(srcAsar, dstAsar, {
      replace: { 'nested/a.js': 'console.log("patched");\n' },
      add: { 'extra/rtl.js': 'export const ok = true;\n' },
    });

    assert.equal(verification.ok, true);
    assert.equal(verification.unpackedCount, 1);
    assert.equal(verification.symlinkCount, 1);
    assert.equal(verification.packedCount, 4);
    assert.equal(readAsarFile(dstAsar, 'nested/a.js').toString('utf8'), 'console.log("patched");\n');
    assert.equal(readAsarFile(dstAsar, 'extra/rtl.js').toString('utf8'), 'export const ok = true;\n');
    assert.equal(readAsarFile(dstAsar, 'فایل/متن.txt').toString('utf8'), 'متن فارسی یک\n');

    const { header } = readAsarHeader(dstAsar);
    assert.equal(header.files.nested.files['native.node'].unpacked, true);
    assert.equal(header.files.nested.files['native.node'].offset, undefined);
    assert.equal(header.files.nested.files['sym.lnk'].link, 'a.js');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dry-run patchDesktopAsar against clean app.asar.agybak copy in temp dir', () => {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const agybakPath = path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app.asar.agybak');
  if (!fs.existsSync(agybakPath)) {
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-real-dryrun-'));
  try {
    const tmpSrc = path.join(tmpDir, 'app.asar.orig');
    const tmpDst = path.join(tmpDir, 'app.asar');
    fs.copyFileSync(agybakPath, tmpSrc);

    const origVerify = verifyAsarIntegrity(tmpSrc);
    assert.equal(origVerify.ok, true);
    assert.equal(origVerify.unpackedCount, 377);

    const clientBuf = fs.readFileSync(path.join(__dirname, '..', 'engine', 'rtl-core.js'));
    const patchResult = patchDesktopAsar(tmpSrc, tmpDst, { clientJsBuffer: clientBuf });

    assert.equal(patchResult.ok, true);
    assert.equal(patchResult.unpackedCount, 377);

    const patchedVerify = verifyAsarIntegrity(tmpDst);
    assert.equal(patchedVerify.ok, true);

    const patchedSize = fs.statSync(tmpDst).size;
    assert.ok(patchedSize < 7.5 * 1024 * 1024, `Patched ASAR should stay ~6.5MB, got ${patchedSize}`);

    const patchedUtils = readAsarFile(tmpDst, 'dist/utils.js').toString('utf8');
    const patchedClient = readAsarFile(tmpDst, 'dist/ag-persian-rtl-client.js').toString('utf8');
    assert.ok(patchedUtils.includes('AG_PERSIAN_RTL_START'));

    // Validate JS syntax of both patched files
    new vm.Script(patchedUtils, { filename: 'dist/utils.js' });
    new vm.Script(patchedClient, { filename: 'dist/ag-persian-rtl-client.js' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
