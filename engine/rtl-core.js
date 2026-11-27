/**
 * Antigravity Persian RTL & Bidirectional Text Engine
 *
 * Works in three modes:
 * 1. Injected Electron client payload (with __FONT_BASE64__ and __RTL_CONFIG__ replaced)
 * 2. Browser <script> (e.g. test/preview.html)
 * 3. Node.js CommonJS module (for unit testing pure functions)
 */
(function (root) {
  'use strict';

  const LRI = '\u2066';
  const PDI = '\u2069';
  const STRIP_BIDI_RE = /[\u2066-\u2069]/g;
  const ZERO_WIDTH_RE = /[\u200B-\u200F\uFEFF]/g;

  // Persian/Arabic letters (intentionally excludes Persian/Arabic digits U+06F0-06F9, U+0660-0669)
  const PERSIAN_LETTER_RE =
    /[\u0600-\u06EF\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
  const LATIN_RE = /[A-Za-z]/;
  const DIGIT_RE = /[0-9\u06F0-\u06F9\u0660-\u0669]/;
  const ISOLATE_TRIGGER_RE =
    /[A-Za-z0-9\u06F0-\u06F9\u0660-\u0669$€£¥%+\-./\\@#]/;
  const SAFE_FONT_RE = /^[\p{L}\p{N} ._-]{1,64}$/u;

  const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    mode: 'full', // 'full' | 'smart'
    smartBidi: true,
    faFont: '',
    fontSize: '',
    lineHeight: '1.7',
  });

  function sanitizeConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = { ...DEFAULT_CONFIG };
    if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
    if (src.mode === 'smart' || src.mode === 'full') out.mode = src.mode;
    if (typeof src.smartBidi === 'boolean') out.smartBidi = src.smartBidi;
    if (typeof src.faFont === 'string' && SAFE_FONT_RE.test(src.faFont.trim())) {
      out.faFont = src.faFont.trim();
    }
    if (typeof src.fontSize === 'string' && src.fontSize.trim() !== '') {
      const n = Number(src.fontSize);
      if (Number.isFinite(n) && n >= 12 && n <= 24) {
        out.fontSize = String(Math.round(n));
      }
    }
    if (typeof src.lineHeight === 'string' && src.lineHeight.trim() !== '') {
      const n = Number(src.lineHeight);
      if (Number.isFinite(n) && n >= 1.2 && n <= 2.4) {
        out.lineHeight = n.toFixed(1).replace(/\.0$/, '');
        if (!out.lineHeight.includes('.')) out.lineHeight += '.0';
      }
    }
    return out;
  }

  function stripBidiIsolates(text) {
    if (typeof text !== 'string' || text.length === 0) return text;
    return text.replace(STRIP_BIDI_RE, '');
  }

  function hasPersian(text) {
    if (typeof text !== 'string' || text.length === 0) return false;
    return PERSIAN_LETTER_RE.test(text);
  }

  function isPersianChar(ch) {
    return ch !== undefined && PERSIAN_LETTER_RE.test(ch);
  }

  function isLatinChar(ch) {
    if (!ch) return false;
    const code = ch.charCodeAt(0);
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  }

  function isDigitChar(ch) {
    if (!ch) return false;
    const code = ch.charCodeAt(0);
    return (
      (code >= 48 && code <= 57) ||
      (code >= 0x06f0 && code <= 0x06f9) ||
      (code >= 0x0660 && code <= 0x0669)
    );
  }

  function isSpaceChar(ch) {
    return ch === ' ' || ch === '\t';
  }

  function isBoundaryBefore(ch) {
    if (!ch) return true;
    if (isSpaceChar(ch) || ch === '\n' || ch === '\r') return true;
    return '([{\'"`«=:،؛!؟'.includes(ch);
  }

  /**
   * Determines block direction ('rtl' | 'ltr' | null) for prose content.
   */
  function detectBlockDir(text, opts) {
    const o = opts || {};
    const mode = o.mode === 'smart' ? 'smart' : 'full';
    const inChatContainer = Boolean(o.inChatContainer);
    const inPersianContext = Boolean(o.inPersianContext);
    const isThinking = Boolean(o.isThinking);

    const cleaned = stripBidiIsolates(String(text || ''))
      .replace(ZERO_WIDTH_RE, '')
      .trim();

    if (isThinking) {
      return hasPersian(cleaned) ? 'rtl' : 'ltr';
    }

    const persian = hasPersian(cleaned);

    if (mode === 'full') {
      if (inChatContainer) return 'rtl';
      if (persian) return 'rtl';
      return inPersianContext ? 'rtl' : null;
    }

    // 'smart' mode: any block containing Persian text becomes RTL,
    // even if it begins with English words, numbers, or inline code.
    if (persian) return 'rtl';
    if (cleaned.length === 0) {
      return inPersianContext ? 'rtl' : null;
    }
    if (inPersianContext && !LATIN_RE.test(cleaned)) {
      return 'rtl';
    }
    if (LATIN_RE.test(cleaned)) {
      return 'ltr';
    }
    return inChatContainer ? 'ltr' : null;
  }

  // Matches balanced (...), [...], {...} starting at `openIdx` only when
  // the interior contains zero Persian letters and at least one Latin/digit char.
  function matchBalancedAsciiGroup(text, openIdx) {
    const openCh = text[openIdx];
    const closeCh = openCh === '(' ? ')' : openCh === '[' ? ']' : '}';
    let depth = 0;
    let hasTech = false;

    for (let j = openIdx; j < text.length; j++) {
      const ch = text[j];
      if (ch === '\n' || ch === '\r') return -1;
      if (isPersianChar(ch)) return -1;
      if (ch === openCh) {
        depth++;
      } else if (ch === closeCh) {
        depth--;
        if (depth === 0) {
          return hasTech ? j + 1 : -1;
        }
      } else if (isLatinChar(ch) || isDigitChar(ch)) {
        hasTech = true;
      }
    }
    return -1;
  }

  // Matches <T> or <string, number> immediately after an identifier
  function matchGenericGroup(text, openIdx) {
    if (text[openIdx] !== '<') return -1;
    let hasTech = false;
    let depth = 0;
    for (let j = openIdx; j < text.length; j++) {
      const ch = text[j];
      if (ch === '\n' || ch === '\r' || isPersianChar(ch)) return -1;
      if (ch === '<') {
        depth++;
      } else if (ch === '>') {
        depth--;
        if (depth === 0) return hasTech ? j + 1 : -1;
      } else if (isLatinChar(ch) || isDigitChar(ch)) {
        hasTech = true;
      } else if (!'._, ?&|[]'.includes(ch)) {
        return -1;
      }
    }
    return -1;
  }

  function isTechInlineChar(ch) {
    if (isLatinChar(ch) || isDigitChar(ch)) return true;
    return '._/\\:@#$€£¥%&*+=~^|-'.includes(ch);
  }

  const URL_RE =
    /^(?:https?|ftp|wss?|file):\/\/[^\s\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+/i;
  const WIN_PATH_RE =
    /^(?:[A-Za-z]:\\|\\\\)[^\s\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]*/;
  const UNIX_PATH_RE =
    /^(?:~\/|\.\.?\/|\/(?=[A-Za-z0-9._-]))[^\s\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]*/;
  const CLI_FLAG_RE =
    /^(?:--[A-Za-z0-9][A-Za-z0-9_-]*(?:=[^\s\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]*)?|-[A-Za-z]{1,8}(?=$|[\s.,;:!?()[\]{}'"`،؛]))/;
  const DOT_TECH_RE = /^\.[A-Za-z][A-Za-z0-9._-]*/;
  const HANDLE_RE = /^@[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*/;
  const ISSUE_REF_RE =
    /^#(?:[0-9]+|[A-Fa-f0-9]{3,8})(?=$|[\s.,;:!?()[\]{}'"`،؛])/;
  const SIGNED_NUM_RE =
    /^[+-][0-9\u06F0-\u06F9\u0660-\u0669]+(?:[.,][0-9\u06F0-\u06F9\u0660-\u0669]+)*(?:[A-Za-z%$€£¥]+)?/;
  const CURRENCY_LEAD_RE =
    /^[$€£¥%][0-9\u06F0-\u06F9\u0660-\u0669]+(?:[.,][0-9\u06F0-\u06F9\u0660-\u0669]+)*(?:[A-Za-z%]+)?/;
  const DIGIT_RUN_RE =
    /^[0-9\u06F0-\u06F9\u0660-\u0669]+(?:[.,][0-9\u06F0-\u06F9\u0660-\u0669]+)*(?:\.\.(?=[0-9\u06F0-\u06F9\u0660-\u0669]))?/;
  const BRIDGE_OP_RE =
    /^(?:&{1,2}|\|{1,2}|->|=>|<=|>=|!=|===?|[-+/=×*])[ \t]+/;

  function canBridgeTarget(text, pos) {
    if (pos >= text.length) return false;
    const slice = text.slice(pos);
    const ch = text[pos];
    if (isLatinChar(ch)) return true;
    if (DOT_TECH_RE.test(slice)) return true;
    if (CLI_FLAG_RE.test(slice)) return true;
    if (HANDLE_RE.test(slice)) return true;
    if (SIGNED_NUM_RE.test(slice) || CURRENCY_LEAD_RE.test(slice)) return true;
    if (isDigitChar(ch)) {
      // Avoid merging a numbered list item ("1. main.js") when followed by non-decimal dot + space
      const m = slice.match(/^[0-9\u06F0-\u06F9\u0660-\u0669]+\.(?=[ \t]|$)/);
      if (m) return false;
      return true;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      return matchBalancedAsciiGroup(text, pos) !== -1;
    }
    return false;
  }

  function extendTokenEnd(text, start, initialEnd, allowLeadingQuote) {
    let pos = initialEnd;

    while (pos < text.length) {
      const ch = text[pos];
      if (ch === '\n' || ch === '\r' || isPersianChar(ch)) break;

      if (ch === '(' || ch === '[' || ch === '{') {
        const groupEnd = matchBalancedAsciiGroup(text, pos);
        if (groupEnd === -1) break;
        pos = groupEnd;
        continue;
      }

      if (ch === '<' && pos > start && isLatinChar(text[pos - 1])) {
        const genEnd = matchGenericGroup(text, pos);
        if (genEnd !== -1) {
          pos = genEnd;
          continue;
        }
      }

      if (ch === ')' || ch === ']' || ch === '}') break;

      if (isTechInlineChar(ch)) {
        pos++;
        continue;
      }

      // Single-quoted or backticked argument inside an English message (e.g. reading 'x')
      if (ch === '\'' || ch === '"') {
        if (
          pos + 1 < text.length &&
          (isLatinChar(text[pos + 1]) || isDigitChar(text[pos + 1]))
        ) {
          pos++;
          continue;
        }
        if (allowLeadingQuote && pos > start) {
          // Closing quote for an already-opened quote inside current span
          const seg = text.slice(start, pos);
          const count = seg.split(ch).length - 1;
          if (count % 2 === 1) {
            pos++;
            continue;
          }
        }
        break;
      }

      if (isSpaceChar(ch)) {
        // Don't bridge if current span is a bare numbered list marker like "1."
        const cur = text.slice(start, pos);
        if (/^[0-9\u06F0-\u06F9\u0660-\u0669]+\.$/.test(cur)) break;

        let wsEnd = pos;
        while (wsEnd < text.length && isSpaceChar(text[wsEnd])) wsEnd++;
        if (wsEnd >= text.length) break;

        if (canBridgeTarget(text, wsEnd)) {
          pos = wsEnd;
          continue;
        }

        const opMatch = text.slice(wsEnd).match(BRIDGE_OP_RE);
        if (opMatch && canBridgeTarget(text, wsEnd + opMatch[0].length)) {
          pos = wsEnd + opMatch[0].length;
          continue;
        }
        break;
      }

      break;
    }

    return pos;
  }

  /**
   * Trims unmatched closing brackets and trailing prose punctuation while
   * preserving C++, C#, percentages, currencies, matched brackets, and path slashes.
   */
  function trimSpan(raw) {
    let s = raw;

    // 1. Truncate before any unmatched closing bracket ), ], }
    let p = 0;
    let b = 0;
    let c = 0;
    for (let j = 0; j < s.length; j++) {
      const ch = s[j];
      if (ch === '(') p++;
      else if (ch === ')') {
        if (p === 0) {
          s = s.slice(0, j);
          break;
        }
        p--;
      } else if (ch === '[') b++;
      else if (ch === ']') {
        if (b === 0) {
          s = s.slice(0, j);
          break;
        }
        b--;
      } else if (ch === '{') c++;
      else if (ch === '}') {
        if (c === 0) {
          s = s.slice(0, j);
          break;
        }
        c--;
      }
    }

    // 2. If an opener inside the span was never closed (e.g. malformed URL), strip from earliest unclosed opener
    if (p > 0 || b > 0 || c > 0) {
      const stack = [];
      for (let j = 0; j < s.length; j++) {
        const ch = s[j];
        if (ch === '(' || ch === '[' || ch === '{') stack.push([ch, j]);
        else if (ch === ')' || ch === ']' || ch === '}') stack.pop();
      }
      if (stack.length > 0) {
        s = s.slice(0, stack[0][1]);
      }
    }

    // 3. Iteratively trim trailing prose punctuation
    while (s.length > 0) {
      const last = s[s.length - 1];
      if (isSpaceChar(last)) {
        s = s.slice(0, -1);
        continue;
      }
      if (',;:!?،؛؟.'.includes(last)) {
        s = s.slice(0, -1);
        continue;
      }
      if (last === '\'' || last === '"') {
        const count = s.split(last).length - 1;
        if (count % 2 === 1) {
          s = s.slice(0, -1);
          continue;
        }
        break;
      }
      if (last === '/' || last === '\\') {
        // Keep trailing slash only if an earlier slash exists (e.g. /usr/local/ or C:\Windows\)
        const earlier = s.slice(0, -1);
        if (earlier.includes(last)) break;
        s = earlier;
        continue;
      }
      if (last === '-' || last === '=') {
        s = s.slice(0, -1);
        continue;
      }
      if (last === '>' && !s.includes('<')) {
        s = s.slice(0, -1);
        continue;
      }
      if (last === '+' && (s.length < 2 || s[s.length - 2] !== '+')) {
        // Keep single + only if preceded by single Latin grade like A+; drop dangling "foo +"
        if (s.length >= 2 && isSpaceChar(s[s.length - 2])) {
          s = s.slice(0, -1);
          continue;
        }
      }
      break;
    }

    return s;
  }

  function shouldIsolateSpan(s) {
    if (!s || s.length === 0) return false;
    if (LATIN_RE.test(s)) return true;
    if (/[+\-$€£¥%/:]/.test(s)) return true;
    if (/#(?:[0-9]|[A-Fa-f0-9]{3})/.test(s)) return true;
    if ((s.match(/\./g) || []).length >= 2) return true;
    return false;
  }

  /**
   * Wraps LTR / technical / numeric-bidi runs inside an RTL text string in
   * Unicode LRI (U+2066) ... PDI (U+2069) markers idempotently.
   */
  function isolateMixedBidi(input) {
    if (typeof input !== 'string' || input.length === 0) return input;
    const clean = stripBidiIsolates(input);
    if (!ISOLATE_TRIGGER_RE.test(clean)) return clean;

    let out = '';
    let i = 0;

    while (i < clean.length) {
      const ch = clean[i];
      const prev = i > 0 ? clean[i - 1] : '';
      const slice = clean.slice(i);
      let rawEnd = -1;
      let isAtomicUrl = false;

      if (isLatinChar(ch)) {
        const urlM = slice.match(URL_RE);
        if (urlM) {
          rawEnd = i + urlM[0].length;
          isAtomicUrl = true;
        } else {
          const winM = slice.match(WIN_PATH_RE);
          if (winM) {
            rawEnd = extendTokenEnd(clean, i, i + winM[0].length, true);
          } else {
            rawEnd = extendTokenEnd(clean, i, i + 1, true);
          }
        }
      } else if (ch === '\\' && slice.startsWith('\\\\') && isBoundaryBefore(prev)) {
        const uncM = slice.match(WIN_PATH_RE);
        if (uncM) rawEnd = extendTokenEnd(clean, i, i + uncM[0].length, true);
      } else if (isBoundaryBefore(prev)) {
        let m = null;
        if (ch === '/' || ch === '~' || ch === '.') {
          if ((m = slice.match(UNIX_PATH_RE))) {
            rawEnd = extendTokenEnd(clean, i, i + m[0].length, true);
          } else if (ch === '.' && (m = slice.match(DOT_TECH_RE))) {
            rawEnd = extendTokenEnd(clean, i, i + m[0].length, true);
          }
        } else if (ch === '-') {
          if ((m = slice.match(SIGNED_NUM_RE)) || (m = slice.match(CLI_FLAG_RE))) {
            rawEnd = extendTokenEnd(clean, i, i + m[0].length, true);
          }
        } else if (ch === '+') {
          if ((m = slice.match(SIGNED_NUM_RE))) {
            rawEnd = extendTokenEnd(clean, i, i + m[0].length, true);
          }
        } else if (ch === '@') {
          if ((m = slice.match(HANDLE_RE))) {
            rawEnd = extendTokenEnd(clean, i, i + m[0].length, true);
          }
        } else if (ch === '#') {
          if ((m = slice.match(ISSUE_REF_RE))) {
            rawEnd = i + m[0].length;
          }
        } else if ('$€£¥%'.includes(ch)) {
          if ((m = slice.match(CURRENCY_LEAD_RE))) {
            rawEnd = extendTokenEnd(clean, i, i + m[0].length, true);
          }
        } else if (isDigitChar(ch)) {
          if ((m = slice.match(DIGIT_RUN_RE))) {
            rawEnd = extendTokenEnd(clean, i, i + m[0].length, true);
          }
        }
      }

      if (rawEnd > i) {
        const candidate = clean.slice(i, rawEnd);
        const trimmed = trimSpan(candidate);
        if (trimmed.length > 0 && shouldIsolateSpan(trimmed)) {
          out += LRI + trimmed + PDI;
          // Preserve whatever trailing characters were trimmed
          i += trimmed.length;
          continue;
        }
        // Advance past the trimmed/unisolated token safely without splitting inside digits/latin
        if (isAtomicUrl) {
          out += candidate;
          i = rawEnd;
          continue;
        }
        if (trimmed.length > 0) {
          out += trimmed;
          i += trimmed.length;
          continue;
        }
      }

      out += ch;
      i++;
    }

    return out;
  }

  const PERSIAN_UNICODE_RANGE =
    'U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF, U+200C-200F, U+00AB, U+00BB';

  function buildCss(rawConfig, fontBase64) {
    const cfg = sanitizeConfig(rawConfig);
    if (!cfg.enabled) return '';

    const woffFallback = fontBase64
      ? `,\n                 url('data:font/woff2;base64,${fontBase64}') format('woff2')`
      : '';

    let userFontFace = '';
    let faStack = `'AgPersianFont'`;
    if (cfg.faFont) {
      const safe = cfg.faFont.replace(/['\\]/g, '');
      const base = safe.replace(/[-\s]?Regular$/i, '');
      faStack = `'UserAgPersianFont', 'AgPersianFont'`;
      userFontFace = `
        @font-face {
          font-family: 'UserAgPersianFont';
          src: local('${safe}'), local('${base}');
          font-weight: 400;
          font-display: swap;
          unicode-range: ${PERSIAN_UNICODE_RANGE};
        }
        @font-face {
          font-family: 'UserAgPersianFont';
          src: local('${base} Bold'), local('${base}-Bold'), local('${base}Bold');
          font-weight: 700;
          font-display: swap;
          unicode-range: ${PERSIAN_UNICODE_RANGE};
        }
      `;
    }

    const fontStack = `${faStack}, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"`;
    const fontSizeRule = cfg.fontSize
      ? `.prose, .markdown-body, .rendered-markdown, .leading-relaxed, [data-testid="chat-message"], [data-testid="conversation-view"] p, [data-testid="conversation-view"] li, [contenteditable="true"], [contenteditable="true"] p { font-size: ${cfg.fontSize}px !important; }`
      : '';

    return `
      ${userFontFace}
      @font-face {
        font-family: 'AgPersianFont';
        src: local('Vazirmatn'), local('Vazirmatn UI'), local('Vazirmatn Variable'), local('Vazir')${woffFallback};
        font-weight: 100 900;
        font-display: swap;
        unicode-range: ${PERSIAN_UNICODE_RANGE};
      }

      :root {
        --vscode-chat-font-family: ${fontStack};
      }

      [data-ag-dir="rtl"],
      [data-ag-dir="rtl"] *:not(.codicon):not([class*="codicon-"]):not(.google-symbols):not(.material-symbols-outlined):not(.material-symbols-rounded):not(.material-icons):not(pre):not(code):not(kbd):not(samp):not(var):not(.monaco-editor):not(.monaco-editor *):not(.xterm):not(.xterm *):not(.katex):not(.katex *):not(.mermaid):not(.mermaid *),
      .prose, .markdown-body, .rendered-markdown, .leading-relaxed,
      [data-testid="conversation-view"], [data-testid="chat-message"],
      [data-testid="user-input-step"], [contenteditable="true"],
      textarea[data-testid="ask-question-writein"], label[for^="ask-opt-"] {
        font-family: ${fontStack} !important;
      }

      ${fontSizeRule}

      /* Explicit block direction with isolate (never plaintext when dir is explicit) */
      [data-ag-dir="rtl"] {
        direction: rtl !important;
        text-align: right !important;
        unicode-bidi: isolate !important;
      }

      [data-ag-dir="ltr"] {
        direction: ltr !important;
        text-align: left !important;
        unicode-bidi: isolate !important;
      }

      /* Readable line-height for Persian prose without distorting headings/buttons */
      [data-ag-dir="rtl"] p,
      [data-ag-dir="rtl"] li,
      [data-ag-dir="rtl"] blockquote,
      [data-ag-dir="rtl"] td,
      [data-ag-dir="rtl"] th,
      [data-ag-dir="rtl"] dd,
      [data-ag-dir="rtl"] dt,
      p[data-ag-dir="rtl"],
      li[data-ag-dir="rtl"],
      blockquote[data-ag-dir="rtl"],
      label[for^="ask-opt-"][data-ag-dir="rtl"],
      [contenteditable="true"][data-ag-dir="rtl"] p,
      textarea[data-testid="ask-question-writein"][data-ag-dir="rtl"] {
        line-height: ${cfg.lineHeight} !important;
      }

      /* Inline technical isolation (MUST stay unicode-bidi: isolate, never normal) */
      :not(pre) > code,
      kbd,
      samp,
      var,
      [data-ag-bidi="iso-ltr"] {
        direction: ltr !important;
        unicode-bidi: isolate !important;
      }

      /* Strict LTR protection for code blocks, Monaco, terminals, math, and diagrams */
      pre,
      pre code,
      .monaco-editor,
      .monaco-diff-editor,
      .part.terminal,
      .terminal,
      .terminal-wrapper,
      .xterm,
      .katex,
      .katex-display,
      .mermaid {
        direction: ltr !important;
        text-align: left !important;
        unicode-bidi: isolate !important;
      }

      pre *,
      .monaco-editor *,
      .monaco-diff-editor *,
      .xterm *,
      .katex *,
      .mermaid * {
        direction: ltr !important;
        unicode-bidi: normal !important;
      }

      pre, code, kbd, samp, var {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace !important;
      }

      /* RTL lists, nested lists, blockquotes, and tables */
      [data-ag-dir="rtl"] ul,
      [data-ag-dir="rtl"] ol,
      ul[data-ag-dir="rtl"],
      ol[data-ag-dir="rtl"] {
        direction: rtl !important;
        text-align: right !important;
        padding-left: 0 !important;
        padding-right: 1.5em !important;
      }

      [data-ag-dir="rtl"] blockquote,
      blockquote[data-ag-dir="rtl"] {
        direction: rtl !important;
        text-align: right !important;
        border-left: none !important;
        border-right: 3px solid currentColor !important;
        padding-left: 0 !important;
        padding-right: 1em !important;
      }

      [data-ag-dir="rtl"] table,
      table[data-ag-dir="rtl"] {
        direction: rtl !important;
      }

      [data-ag-dir="rtl"] th,
      [data-ag-dir="rtl"] td,
      th[data-ag-dir="rtl"],
      td[data-ag-dir="rtl"] {
        text-align: right !important;
        font-variant-numeric: tabular-nums;
      }

      /* Lexical editor stability: never isolate individual text spans; isolate @mention pills */
      [contenteditable="true"] [data-lexical-text="true"] {
        unicode-bidi: normal !important;
      }

      [contenteditable="true"] [contenteditable="false"] {
        direction: ltr !important;
        unicode-bidi: isolate !important;
      }

      /* Protect icon fonts */
      .codicon, [class*="codicon-"] {
        font-family: codicon !important;
      }
      .google-symbols {
        font-family: "Google Symbols" !important;
      }
      .material-symbols-outlined {
        font-family: "Material Symbols Outlined" !important;
      }
      .material-symbols-rounded {
        font-family: "Material Symbols Rounded" !important;
      }
      .material-icons {
        font-family: "Material Icons" !important;
      }
    `;
  }

  // =========================================================================
  // Browser / Electron Runtime Controller
  // =========================================================================
  function mountBrowserRuntime() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__agPersianRtlMounted) return;
    window.__agPersianRtlMounted = true;

    const INJECTED_FONT_BASE64 = '__FONT_BASE64__';
    const fontBase64 =
      typeof INJECTED_FONT_BASE64 === 'string' &&
      !INJECTED_FONT_BASE64.startsWith('__')
        ? INJECTED_FONT_BASE64
        : '';

    const INJECTED_CONFIG = /* __RTL_CONFIG_START__ */ null /* __RTL_CONFIG_END__ */;

    function loadInitialConfig() {
      if (INJECTED_CONFIG && typeof INJECTED_CONFIG === 'object') {
        return sanitizeConfig(INJECTED_CONFIG);
      }
      try {
        const stored = window.localStorage?.getItem('ag-persian-rtl-config');
        if (stored) return sanitizeConfig(JSON.parse(stored));
      } catch (_) {}
      return { ...DEFAULT_CONFIG };
    }

    const state = loadInitialConfig();
    const STYLE_ID = 'ag-persian-rtl-style';
    const PANEL_ID = 'ag-persian-rtl-panel';
    const TRIGGER_ID = 'ag-persian-rtl-trigger';
    const STORAGE_KEY = 'ag-persian-rtl-config';

    const SKIP_ANCESTOR_SELECTOR = [
      'pre',
      'code',
      'kbd',
      'samp',
      'var',
      '.monaco-editor',
      '.monaco-diff-editor',
      '.part.terminal',
      '.terminal',
      '.terminal-wrapper',
      '.xterm',
      '.katex',
      '.katex-display',
      '.mermaid',
      'svg',
      'canvas',
      '.part.titlebar',
      '.part.activitybar',
      '.part.statusbar',
      '.menubar',
      '.tabs-container',
      '.breadcrumbs-control',
      '.explorer-viewlet',
      `#${PANEL_ID}`,
      `#${TRIGGER_ID}`,
    ].join(', ');

    const CHAT_CONTAINER_SELECTOR = [
      '.prose',
      '.markdown-body',
      '.rendered-markdown',
      '.leading-relaxed',
      '[data-testid="conversation-view"]',
      '[data-testid="chat-message"]',
      '[data-testid="user-input-step"]',
      '[role="radiogroup"]',
      'label[for^="ask-opt-"]',
      '[contenteditable="true"]',
      'textarea[data-testid="ask-question-writein"]',
    ].join(', ');

    const PROSE_BLOCKS_SELECTOR = [
      '.prose',
      '.prose p',
      '.prose li',
      '.prose h1',
      '.prose h2',
      '.prose h3',
      '.prose h4',
      '.prose h5',
      '.prose h6',
      '.prose blockquote',
      '.prose ul',
      '.prose ol',
      '.prose table',
      '.prose th',
      '.prose td',
      '.markdown-body p',
      '.markdown-body li',
      '.markdown-body h1',
      '.markdown-body h2',
      '.markdown-body h3',
      '.markdown-body h4',
      '.markdown-body blockquote',
      '.markdown-body ul',
      '.markdown-body ol',
      '.markdown-body table',
      '.rendered-markdown p',
      '.rendered-markdown li',
      '.rendered-markdown h1',
      '.rendered-markdown h2',
      '.rendered-markdown h3',
      '.rendered-markdown blockquote',
      '.leading-relaxed',
      '.leading-relaxed > *',
      '[data-testid="chat-message"] > *',
      '[data-testid="user-input-step"]',
      '[data-testid="user-input-step"] > *',
      '[data-testid="conversation-view"] p',
      '[data-testid="conversation-view"] li',
      '[data-testid="conversation-view"] h1',
      '[data-testid="conversation-view"] h2',
      '[data-testid="conversation-view"] h3',
      '[data-testid="conversation-view"] h4',
      '[data-testid="conversation-view"] blockquote',
      'div:has(> [role="radiogroup"])',
      'label[for^="ask-opt-"]',
      '[contenteditable="true"]',
      '[contenteditable="true"] p',
      'textarea[data-testid="ask-question-writein"]',
      'p',
      'li',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'blockquote',
      'td',
      'th',
      'dd',
      'dt',
      'summary',
      'figcaption',
      'label',
      'textarea',
    ].join(', ');

    const writtenTextNodes = new WeakMap(); // Text -> last value written by us
    const originalTextNodes = new WeakMap(); // Text -> clean original before isolate
    const trackedDocuments = new WeakSet();

    function getAccessibleDocuments() {
      const docs = [document];
      const collectFrames = (doc) => {
        const frames = doc.querySelectorAll('iframe');
        for (const frame of frames) {
          try {
            const subDoc = frame.contentDocument;
            if (subDoc && subDoc.body && !docs.includes(subDoc)) {
              docs.push(subDoc);
              collectFrames(subDoc);
            }
          } catch (_) {}
        }
      };
      try {
        collectFrames(document);
      } catch (_) {}
      return docs;
    }

    function extractProseText(el) {
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        return el.value || '';
      }
      let buf = '';
      const walker = el.ownerDocument.createTreeWalker(
        el,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode(node) {
            const p = node.parentElement;
            if (!p) return NodeFilter.FILTER_REJECT;
            if (p.closest('code, pre, kbd, samp, var, .katex, .mermaid, svg')) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
          },
        }
      );
      let n;
      while ((n = walker.nextNode())) {
        buf += n.nodeValue || '';
      }
      return buf;
    }

    function applyStyleToDoc(doc) {
      if (!doc || !doc.head) return;
      let styleEl = doc.getElementById(STYLE_ID);
      if (!state.enabled) {
        if (styleEl) styleEl.textContent = '';
        return;
      }
      if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.id = STYLE_ID;
        doc.head.appendChild(styleEl);
      }
      const nextCss = buildCss(state, fontBase64);
      if (styleEl.textContent !== nextCss) {
        styleEl.textContent = nextCss;
      }
    }

    function setAttr(el, name, value) {
      if (value === null || value === undefined) {
        if (el.hasAttribute(name)) el.removeAttribute(name);
      } else if (el.getAttribute(name) !== value) {
        el.setAttribute(name, value);
      }
    }

    function restoreAllInDoc(doc) {
      doc.querySelectorAll('[data-ag-dir]').forEach((el) => {
        el.removeAttribute('data-ag-dir');
      });
      doc.querySelectorAll('[data-ag-bidi]').forEach((el) => {
        el.removeAttribute('data-ag-bidi');
      });
      if (!doc.body) return;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (writtenTextNodes.has(node)) {
          const orig = originalTextNodes.get(node);
          const clean =
            typeof orig === 'string'
              ? orig
              : stripBidiIsolates(node.nodeValue || '');
          if (node.nodeValue !== clean) node.nodeValue = clean;
          writtenTextNodes.delete(node);
          originalTextNodes.delete(node);
        }
      }
    }

    function updateDirectionsInDoc(doc) {
      if (!doc || !doc.body) return;
      if (!state.enabled) {
        restoreAllInDoc(doc);
        return;
      }

      const candidates = doc.querySelectorAll(PROSE_BLOCKS_SELECTOR);
      for (const el of candidates) {
        if (el.closest(SKIP_ANCESTOR_SELECTOR)) {
          setAttr(el, 'data-ag-dir', null);
          continue;
        }
        const inChat = Boolean(el.closest(CHAT_CONTAINER_SELECTOR));
        const isThinking = Boolean(
          el.closest('.cursor-edit.text-secondary-foreground')
        );
        const parentRtl = el.parentElement
          ? el.parentElement.closest('[data-ag-dir="rtl"]')
          : null;
        const inPersianContext = Boolean(parentRtl);

        const proseText = extractProseText(el);
        const dir = detectBlockDir(proseText, {
          mode: state.mode,
          inChatContainer: inChat,
          inPersianContext,
          isThinking,
        });
        setAttr(el, 'data-ag-dir', dir);
      }

      // Isolate pure-LTR links (URLs, filenames) inside RTL containers
      doc.querySelectorAll('[data-ag-dir="rtl"] a').forEach((link) => {
        if (link.closest(SKIP_ANCESTOR_SELECTOR)) return;
        const txt = link.textContent || '';
        if (txt && !hasPersian(txt)) {
          setAttr(link, 'data-ag-bidi', 'iso-ltr');
        } else {
          setAttr(link, 'data-ag-bidi', null);
        }
      });
    }

    function isolateBidiInDoc(doc) {
      if (!doc || !doc.body || !state.enabled) return;
      if (!state.smartBidi) {
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (writtenTextNodes.has(node)) {
            const clean = stripBidiIsolates(node.nodeValue || '');
            if (node.nodeValue !== clean) node.nodeValue = clean;
            writtenTextNodes.delete(node);
            originalTextNodes.delete(node);
          }
        }
        return;
      }

      const rtlRoots = doc.querySelectorAll('[data-ag-dir="rtl"]');
      const seen = new Set();

      for (const rootEl of rtlRoots) {
        if (rootEl.closest('[contenteditable="true"]')) continue;
        const walker = doc.createTreeWalker(
          rootEl,
          NodeFilter.SHOW_TEXT,
          {
            acceptNode(node) {
              const p = node.parentElement;
              if (!p) return NodeFilter.FILTER_REJECT;
              if (
                p.closest(
                  `${SKIP_ANCESTOR_SELECTOR}, [contenteditable="true"], [data-ag-dir="ltr"], [data-ag-bidi="iso-ltr"], textarea, input, select, option`
                )
              ) {
                return NodeFilter.FILTER_REJECT;
              }
              return NodeFilter.FILTER_ACCEPT;
            },
          }
        );

        let tNode;
        while ((tNode = walker.nextNode())) {
          if (seen.has(tNode)) continue;
          seen.add(tNode);

          const cur = tNode.nodeValue || '';
          if (!cur || !ISOLATE_TRIGGER_RE.test(cur)) continue;
          if (writtenTextNodes.get(tNode) === cur) continue;

          const clean = stripBidiIsolates(cur);
          const next = isolateMixedBidi(clean);
          if (next !== cur) {
            originalTextNodes.set(tNode, clean);
            writtenTextNodes.set(tNode, next);
            tNode.nodeValue = next;
          }
        }
      }
    }

    let dirRaf = 0;
    let bidiTimer = null;

    function scheduleDirections() {
      if (dirRaf) return;
      dirRaf = window.requestAnimationFrame(() => {
        dirRaf = 0;
        for (const doc of getAccessibleDocuments()) {
          applyStyleToDoc(doc);
          updateDirectionsInDoc(doc);
        }
      });
    }

    function scheduleBidi() {
      if (bidiTimer) clearTimeout(bidiTimer);
      bidiTimer = setTimeout(() => {
        bidiTimer = null;
        for (const doc of getAccessibleDocuments()) {
          isolateBidiInDoc(doc);
        }
      }, 160);
    }

    function runFullSync() {
      for (const doc of getAccessibleDocuments()) {
        attachDocObservers(doc);
        applyStyleToDoc(doc);
        updateDirectionsInDoc(doc);
        isolateBidiInDoc(doc);
      }
      refreshTriggerUI();
      refreshPanelUI();
    }

    function saveConfig() {
      try {
        window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state));
      } catch (_) {}
      try {
        console.log('AG_PERSIAN_RTL_SAVE|' + JSON.stringify(state));
      } catch (_) {}
    }

    function isOurMutation(mutation) {
      if (mutation.type === 'attributes') {
        const attr = mutation.attributeName;
        return attr === 'data-ag-dir' || attr === 'data-ag-bidi';
      }
      if (mutation.type === 'characterData') {
        return writtenTextNodes.get(mutation.target) === mutation.target.nodeValue;
      }
      if (mutation.type === 'childList') {
        const nodes = [...mutation.addedNodes, ...mutation.removedNodes];
        if (
          nodes.length > 0 &&
          nodes.every(
            (n) =>
              n.nodeType === 1 &&
              typeof n.id === 'string' &&
              n.id.startsWith('ag-persian-rtl')
          )
        ) {
          return true;
        }
      }
      return false;
    }

    function attachDocObservers(doc) {
      if (!doc || !doc.body || trackedDocuments.has(doc)) return;
      trackedDocuments.add(doc);

      doc.body.addEventListener('input', scheduleDirections, { capture: true });
      doc.body.addEventListener('focusin', scheduleDirections, { capture: true });

      // Clean copy-paste: strip invisible LRI/PDI isolates from clipboard plain text
      doc.addEventListener(
        'copy',
        (e) => {
          const target = e.target;
          if (
            target &&
            typeof target.closest === 'function' &&
            target.closest(
              '.monaco-editor, .xterm, .part.terminal, [contenteditable="true"], input, textarea'
            )
          ) {
            return;
          }
          const sel = doc.getSelection ? doc.getSelection() : null;
          const txt = sel ? sel.toString() : '';
          if (txt && STRIP_BIDI_RE.test(txt) && e.clipboardData) {
            e.clipboardData.setData('text/plain', stripBidiIsolates(txt));
            e.preventDefault();
          }
        },
        { capture: true }
      );

      doc.addEventListener('keydown', (e) => {
        if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyR') {
          e.preventDefault();
          state.enabled = !state.enabled;
          saveConfig();
          runFullSync();
        } else if (e.key === 'Escape') {
          const panel = document.getElementById(PANEL_ID);
          if (panel && panel.style.display === 'block') {
            panel.style.display = 'none';
          }
        }
      });

      const observer = new MutationObserver((mutations) => {
        if (mutations.every(isOurMutation)) return;
        scheduleDirections();
        scheduleBidi();
      });

      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    // =======================================================================
    // Trusted-Types-Safe Pure DOM Persian Settings UI
    // =======================================================================
    function h(tag, css, children, props) {
      const node = document.createElement(tag);
      if (css) node.style.cssText = css;
      if (props) Object.assign(node, props);
      if (children !== undefined && children !== null) {
        const list = Array.isArray(children) ? children : [children];
        for (const item of list) {
          if (item === null || item === undefined) continue;
          node.appendChild(
            typeof item === 'string' ? document.createTextNode(item) : item
          );
        }
      }
      return node;
    }

    let uiRefs = null;

    function buildPanel() {
      let existing = document.getElementById(PANEL_ID);
      if (existing) return existing;

      const panel = h(
        'div',
        [
          'display:none',
          'position:fixed',
          'z-index:2147483000',
          'bottom:34px',
          'left:14px',
          'width:310px',
          'background:var(--vscode-editorWidget-background, #181c24)',
          'color:var(--vscode-editorWidget-foreground, #f1f5f9)',
          'border:1px solid var(--vscode-widget-border, rgba(148,163,184,0.28))',
          'border-radius:12px',
          'box-shadow:0 18px 44px rgba(0,0,0,0.55)',
          'padding:14px',
          'direction:rtl',
          'text-align:right',
          'font-family:"AgPersianFont", "Vazirmatn", "Segoe UI", Tahoma, sans-serif',
          'font-size:12px',
          'line-height:1.6',
          'box-sizing:border-box',
          'user-select:none',
        ].join(';'),
        null,
        { id: PANEL_ID }
      );

      const closeBtn = h(
        'button',
        'background:none;border:none;color:inherit;cursor:pointer;font-size:15px;opacity:0.7;padding:2px 6px;',
        '✕',
        { type: 'button', title: 'بستن (Esc)' }
      );
      closeBtn.addEventListener('click', () => {
        panel.style.display = 'none';
      });

      const header = h(
        'div',
        'display:flex;align-items:center;justify-content:space-between;padding-bottom:8px;margin-bottom:10px;border-bottom:1px solid rgba(148,163,184,0.2);',
        [
          h('div', null, [
            h('div', 'font-weight:700;font-size:13px;', 'راست‌چین فارسی Antigravity'),
            h(
              'div',
              'font-size:10px;opacity:0.7;',
              'کلید میانبر: Alt+R'
            ),
          ]),
          closeBtn,
        ]
      );

      // Master toggle
      const statusText = h('span', 'font-weight:600;', '');
      const masterBtn = h(
        'button',
        'cursor:pointer;padding:4px 12px;border-radius:999px;border:none;color:#fff;font-size:11px;font-family:inherit;',
        '',
        { type: 'button' }
      );
      masterBtn.addEventListener('click', () => {
        state.enabled = !state.enabled;
        saveConfig();
        runFullSync();
      });

      const masterRow = h(
        'div',
        'display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;',
        [statusText, masterBtn]
      );

      // Body container
      const bodyWrap = h('div', 'display:flex;flex-direction:column;gap:10px;');

      // Mode segmented toggle
      const btnFull = h(
        'button',
        'flex:1;padding:5px 6px;border-radius:6px;border:1px solid rgba(148,163,184,0.3);cursor:pointer;font-size:11px;font-family:inherit;',
        'راست‌چین کامل',
        { type: 'button', title: 'کل گفت‌وگو راست‌چین، کد و ترمینال چپ‌چین' }
      );
      const btnSmart = h(
        'button',
        'flex:1;padding:5px 6px;border-radius:6px;border:1px solid rgba(148,163,184,0.3);cursor:pointer;font-size:11px;font-family:inherit;',
        'هوشمند دوزبانه',
        { type: 'button', title: 'پاراگراف‌های فارسی راست‌چین، انگلیسی محض چپ‌چین' }
      );
      btnFull.addEventListener('click', () => {
        state.mode = 'full';
        saveConfig();
        runFullSync();
      });
      btnSmart.addEventListener('click', () => {
        state.mode = 'smart';
        saveConfig();
        runFullSync();
      });

      const modeSection = h('div', null, [
        h('div', 'font-size:11px;opacity:0.85;margin-bottom:4px;', 'حالت جهت‌دهی:'),
        h('div', 'display:flex;gap:6px;', [btnFull, btnSmart]),
      ]);

      // Smart Bidi checkbox
      const bidiCheck = h('input', 'cursor:pointer;accent-color:#38bdf8;', null, {
        type: 'checkbox',
        checked: state.smartBidi,
      });
      bidiCheck.addEventListener('change', () => {
        state.smartBidi = bidiCheck.checked;
        saveConfig();
        runFullSync();
      });
      const bidiRow = h(
        'label',
        'display:flex;align-items:center;justify-content:space-between;cursor:pointer;gap:8px;',
        [
          h('span', 'font-size:11px;', 'ایزوله‌سازی کلمات انگلیسی و اعداد (Bidi)'),
          bidiCheck,
        ]
      );

      // Font input
      const inputCss =
        'width:135px;padding:4px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:var(--vscode-input-background,#0f172a);color:inherit;font-size:11px;direction:ltr;text-align:left;outline:none;';
      const faInput = h('input', inputCss, null, {
        type: 'text',
        placeholder: 'Vazirmatn',
        value: state.faFont,
      });
      faInput.addEventListener('input', () => {
        const val = faInput.value.trim();
        state.faFont = SAFE_FONT_RE.test(val) ? val : '';
        saveConfig();
        for (const doc of getAccessibleDocuments()) applyStyleToDoc(doc);
      });
      const fontRow = h(
        'div',
        'display:flex;align-items:center;justify-content:space-between;gap:8px;',
        [h('span', 'font-size:11px;', 'فونت فارسی:'), faInput]
      );

      // Line height slider
      const lhVal = h('span', 'font-size:11px;min-width:26px;text-align:center;direction:ltr;', state.lineHeight);
      const lhRange = h('input', 'width:95px;cursor:pointer;', null, {
        type: 'range',
        min: '1.4',
        max: '2.2',
        step: '0.1',
        value: state.lineHeight,
      });
      const lhReset = h(
        'button',
        'background:none;border:none;color:inherit;opacity:0.7;cursor:pointer;font-size:11px;padding:0 2px;',
        '↺',
        { type: 'button', title: 'بازنشانی به 1.7' }
      );
      lhRange.addEventListener('input', () => {
        state.lineHeight = lhRange.value;
        lhVal.textContent = state.lineHeight;
        saveConfig();
        for (const doc of getAccessibleDocuments()) applyStyleToDoc(doc);
      });
      lhReset.addEventListener('click', () => {
        state.lineHeight = '1.7';
        lhRange.value = '1.7';
        lhVal.textContent = '1.7';
        saveConfig();
        for (const doc of getAccessibleDocuments()) applyStyleToDoc(doc);
      });
      const lhRow = h(
        'div',
        'display:flex;align-items:center;justify-content:space-between;',
        [
          h('span', 'font-size:11px;', 'فاصله خطوط:'),
          h('div', 'display:flex;align-items:center;gap:4px;', [lhReset, lhRange, lhVal]),
        ]
      );

      // Font size slider
      const fsVal = h(
        'span',
        'font-size:11px;min-width:34px;text-align:center;',
        state.fontSize ? `${state.fontSize}px` : 'خودکار'
      );
      const fsRange = h('input', 'width:85px;cursor:pointer;', null, {
        type: 'range',
        min: '12',
        max: '20',
        step: '1',
        value: state.fontSize || '15',
      });
      const fsAuto = h(
        'button',
        'background:rgba(148,163,184,0.18);border:none;color:inherit;cursor:pointer;font-size:10px;padding:2px 6px;border-radius:4px;font-family:inherit;',
        'خودکار',
        { type: 'button' }
      );
      fsRange.addEventListener('input', () => {
        state.fontSize = fsRange.value;
        fsVal.textContent = `${state.fontSize}px`;
        saveConfig();
        for (const doc of getAccessibleDocuments()) applyStyleToDoc(doc);
      });
      fsAuto.addEventListener('click', () => {
        state.fontSize = '';
        fsVal.textContent = 'خودکار';
        saveConfig();
        for (const doc of getAccessibleDocuments()) applyStyleToDoc(doc);
      });
      const fsRow = h(
        'div',
        'display:flex;align-items:center;justify-content:space-between;',
        [
          h('span', 'font-size:11px;', 'اندازه متن:'),
          h('div', 'display:flex;align-items:center;gap:4px;', [fsAuto, fsRange, fsVal]),
        ]
      );

      const footer = h(
        'div',
        'margin-top:10px;padding-top:8px;border-top:1px solid rgba(148,163,184,0.2);display:flex;align-items:center;justify-content:space-between;font-size:10px;opacity:0.85;',
        [
          h(
            'a',
            'color:#38bdf8;text-decoration:none;direction:ltr;',
            'Telegram: @kolandjs1',
            {
              href: 'https://t.me/kolandjs1',
              target: '_blank',
              rel: 'noopener noreferrer',
            }
          ),
          h(
            'a',
            'color:inherit;text-decoration:none;opacity:0.8;',
            'GitHub',
            {
              href: 'https://github.com/Kolandone/antigravity-persian-rtl',
              target: '_blank',
              rel: 'noopener noreferrer',
            }
          ),
        ]
      );

      bodyWrap.append(modeSection, bidiRow, fontRow, lhRow, fsRow);
      panel.append(header, masterRow, bodyWrap, footer);
      document.body.appendChild(panel);

      uiRefs = { statusText, masterBtn, bodyWrap, btnFull, btnSmart, bidiCheck };
      refreshPanelUI();
      return panel;
    }

    function refreshPanelUI() {
      if (!uiRefs) return;
      uiRefs.statusText.textContent = state.enabled ? 'وضعیت: فعال' : 'وضعیت: غیرفعال';
      uiRefs.masterBtn.textContent = state.enabled ? 'خاموش کردن' : 'روشن کردن';
      uiRefs.masterBtn.style.background = state.enabled ? '#0284c7' : '#475569';
      uiRefs.bodyWrap.style.opacity = state.enabled ? '1' : '0.45';
      uiRefs.bodyWrap.style.pointerEvents = state.enabled ? 'auto' : 'none';

      const activeBtn = 'background:#0284c7;color:#fff;border-color:#0284c7;';
      const idleBtn = 'background:transparent;color:inherit;border-color:rgba(148,163,184,0.3);';
      uiRefs.btnFull.style.cssText =
        'flex:1;padding:5px 6px;border-radius:6px;border:1px solid;cursor:pointer;font-size:11px;font-family:inherit;' +
        (state.mode === 'full' ? activeBtn : idleBtn);
      uiRefs.btnSmart.style.cssText =
        'flex:1;padding:5px 6px;border-radius:6px;border:1px solid;cursor:pointer;font-size:11px;font-family:inherit;' +
        (state.mode === 'smart' ? activeBtn : idleBtn);
      uiRefs.bidiCheck.checked = state.smartBidi;
    }

    function togglePanel() {
      const panel = buildPanel();
      if (panel.style.display === 'block') {
        panel.style.display = 'none';
      } else {
        refreshPanelUI();
        panel.style.display = 'block';
      }
    }

    function refreshTriggerUI() {
      const statusBar =
        document.querySelector('.part.statusbar .right-items') ||
        document.querySelector('.part.statusbar .items-container.right-items') ||
        document.querySelector('[id="workbench.parts.statusbar"] .right-items') ||
        document.querySelector('.part.statusbar');

      let btn = document.getElementById(TRIGGER_ID);
      if (statusBar) {
        if (!btn || btn.parentElement !== statusBar) {
          if (btn) btn.remove();
          btn = h(
            'a',
            'cursor:pointer;padding:0 8px;display:inline-flex;align-items:center;font-size:11px;height:100%;user-select:none;text-decoration:none;white-space:nowrap;',
            '',
            { id: TRIGGER_ID, href: '#', className: 'statusbar-item right' }
          );
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            togglePanel();
          });
          statusBar.prepend(btn);
        }
        btn.textContent = state.enabled ? '⇄ فارسی: روشن' : '⇄ فارسی: خاموش';
        btn.style.color = state.enabled ? '#38bdf8' : 'inherit';
        btn.title = 'تنظیمات راست‌چین فارسی (کلیک برای تنظیمات، Alt+R برای تغییر وضعیت)';
        return;
      }

      // Desktop standalone / generic window: discreet floating pill
      if (!btn && document.body) {
        btn = h(
          'button',
          [
            'position:fixed',
            'z-index:2147482999',
            'bottom:8px',
            'left:10px',
            'padding:3px 9px',
            'border-radius:999px',
            'border:1px solid rgba(148,163,184,0.3)',
            'background:rgba(15,23,42,0.72)',
            'color:#e2e8f0',
            'font-size:11px',
            'font-family:"AgPersianFont","Vazirmatn","Segoe UI",sans-serif',
            'cursor:pointer',
            'opacity:0.55',
            'transition:opacity 0.15s',
            'backdrop-filter:blur(6px)',
          ].join(';'),
          '',
          { id: TRIGGER_ID, type: 'button' }
        );
        btn.addEventListener('mouseenter', () => {
          btn.style.opacity = '1';
        });
        btn.addEventListener('mouseleave', () => {
          btn.style.opacity = '0.55';
        });
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          togglePanel();
        });
        document.body.appendChild(btn);
      }

      if (btn) {
        btn.textContent = state.enabled ? '⇄ فارسی' : '⇄ LTR';
        btn.style.color = state.enabled ? '#38bdf8' : '#cbd5e1';
        btn.title = 'تنظیمات راست‌چین فارسی (Alt+R)';
      }
    }

    document.addEventListener('click', (e) => {
      const panel = document.getElementById(PANEL_ID);
      const trigger = document.getElementById(TRIGGER_ID);
      if (panel && panel.style.display === 'block') {
        if (panel.contains(e.target)) return;
        if (trigger && (trigger === e.target || trigger.contains(e.target))) return;
        panel.style.display = 'none';
      }
    });

    if (document.body) {
      runFullSync();
    } else {
      document.addEventListener('DOMContentLoaded', runFullSync, { once: true });
    }
    // Re-check periodically during initial SPA hydration for statusbar / iframe mounts
    setTimeout(runFullSync, 700);
    setTimeout(runFullSync, 2200);
  }

  const exportsObj = {
    LRI,
    PDI,
    DEFAULT_CONFIG,
    sanitizeConfig,
    hasPersian,
    stripBidiIsolates,
    detectBlockDir,
    isolateMixedBidi,
    buildCss,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    window.__agPersianRtl = exportsObj;
    mountBrowserRuntime();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
