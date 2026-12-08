'use strict';
/**
 * 划词提问（select-explain）
 * 全局热键 → 抓取当前前台应用的选中文字 → 小窗提问 → 流式答案
 * → 推送到 dsh-pet 的桌宠气泡（可选）。
 */
const { app, BrowserWindow, globalShortcut, clipboard, screen, Tray, Menu, nativeImage, ipcMain, shell, desktopCapturer, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { extractPdfText } = require('./pdftext');
const https = require('node:https');
const { execFile } = require('node:child_process');

const ROOT = __dirname;
const DEFAULTS = {
  hotkey: 'Alt+Shift+D',
  quickHotkey: 'Alt+Shift+E',
  shotHotkey: 'Ctrl+Alt+S',
  petBaseUrl: 'http://127.0.0.1:56955',
  petSegment: '/dsh-pet-7340',
  petId: 'main',
  petSurface: 'desktop',
  model: 'deepseek-flash',
  /** 托盘里可切换的模型列表 */
  models: ['deepseek-flash', 'deepseek-reasoner'],
  apiBase: 'https://api.deepseek.com',
  apiKey: '',
  maxTokens: 900,
  temperature: 0.3,
  bubbleMaxChars: 240,
  bubbleSpeak: false,
  /** 气泡默认不再作为主输出（字太小），答案看弹窗；气泡从回答窗「桌宠」按钮手动发 */
  autoPushPet: false,
  /** 答案生成完自动让桌宠用语音读出来 */
  speakAnswer: true,
  speakStreaming: true,
  speakMaxChars: 480,
  speakRate: '+0%',
  voiceName: 'edge/zh-CN-XiaoxiaoNeural',
  hearProvider: 'dsh',
  documentContext: true,
  documentContextMaxChars: 20000,
  systemPrompt:
    '你是一位严谨、克制的中文讲解者。用户从正在阅读的资料里选中了一段文字，希望你解释它。\n' +
    '要求：\n' +
    '1. 结论先行：第一句就点明这段在说什么，不要铺垫、不要复述原文。\n' +
    '2. 再拆解关键概念、逻辑关系或隐含前提；抽象的地方给一个具体例子。\n' +
    '3. 如果你看不到的上下文会影响结论，明确指出不确定在哪里，绝不编造。\n' +
    '4. 中文回答，语言平实；禁用"首先/其次/总而言之/值得注意的是"这类套话，不用客套话。\n' +
    '5. 默认 200~400 字，用户要求展开时才写长。可用短列表，可用 Markdown。\n' +
    '6. 如果给了【文档全文（背景资料）】，先用它找准语境：这段在全文的哪个部分、承担什么作用，文中术语在这篇里的特定义是什么，再解释。背景与选中句冲突时以选中句为准，并说明冲突。\n' +
    '7. 面对论文/文献时，注意作者的方法与限定条件，不要把作者的限定说成普遍结论。\n' +
    '8. 做题或求解时，直接给解题过程与最终结果；原题没有附带答案就正常作答，不要写“题目未提供答案/无法核对答案”之类的话，也不要向用户索要答案。',
};

function readConfig() {
  const file = path.join(ROOT, 'config.json');
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* 配置缺失或损坏时用默认值 */
  }
  const cfg = { ...DEFAULTS, ...user };
  if (!cfg.apiKey) cfg.apiKey = resolveApiKeyFromDsh();
  return cfg;
}

/** 从 DSH profile 的 cordis.patch.yml 里取 deepseek-api 的明文 key（与 DSH 共用一份，轮换后自动跟随）。 */
function resolveApiKeyFromDsh() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  const candidates = [
    path.join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    path.join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'headless', 'cordis.patch.yml'),
  ];
  for (const file of candidates) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!/api\.deepseek\.com/.test(lines[i])) continue;
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        const m = lines[j].match(/Bearer\s+(sk-[A-Za-z0-9]+)/);
        if (m) return m[1];
      }
    }
  }
  return '';
}

const cfg = readConfig();

let tray = null;
let askWin = null;
let answerWin = null;
let lastCursor = { x: 0, y: 0 };
let lastSelection = '';
let quotes = []; // 本次提问引用的段落（最多 3 段）
let lastTitle = '';
/** 当前多轮对话的消息列表 */
let messages = [];
let longContext = false;

/** 默认只把最近 3 轮问答发给模型；长对话模式（回答窗“长对话”按钮）才带全部。 */
function requestMessages() {
  if (longContext) return messages;
  const sys = messages[0] && messages[0].role === 'system' ? messages[0] : null;
  let rest = sys ? messages.slice(1) : messages.slice();
  let current = null;
  if (rest.length && rest[rest.length - 1].role === 'user' && rest.length % 2 === 1) {
    current = rest[rest.length - 1];
    rest = rest.slice(0, -1);
  }
  const out = (sys ? [sys] : []).concat(rest.slice(-6));
  if (current) out.push(current);
  if (out.length < messages.length) console.log('[ctx] trim', messages.length, '->', out.length, 'messages (last 3 rounds)');
  return out;
}
/** 一次提问/追问的取消句柄 */
let activeReq = null;
let streaming = false;
/** 渐进朗读：按句切片、串行合成，长答案不必等整段合成完才出声。 */
let speechBuf = '';
let speechSeq = 0;
let speechQueued = 0;
let speechEnqueued = 0;
let speechChain = Promise.resolve();

let speechEpoch = 0;
let speechAbort = null;

/** 新朗读指令覆盖旧的：中断在途合成、丢弃排队片段、让渲染端清空播放队列。 */
function bumpSpeech(reason) {
  speechEpoch += 1;
  if (speechAbort) {
    try { speechAbort.abort(); } catch {}
    speechAbort = null;
  }
  speechBuf = '';
  speechSeq = 0;
  speechQueued = 0;
  speechEnqueued = 0;
  speechChain = Promise.resolve();
  if (reason) console.log('[speak] bump', speechEpoch, reason);
}

function queueSpeech(text, win, epoch) {
  const seg = String(text || '').trim();
  if (!seg) return;
  const my = epoch == null ? speechEpoch : epoch;
  if (my !== speechEpoch) return;
  if (!speechAbort) speechAbort = new AbortController();
  const signal = speechAbort.signal;
  speechEnqueued += 1;
  speechChain = speechChain.then(async () => {
    if (my !== speechEpoch) return;
    speechQueued += 1;
    try {
      const sp = await speakAnswer(speechText(seg), signal);
      if (my !== speechEpoch) return;
      if (sp.ok) sendTo(win, 'answer:audio', { ...sp, seq: ++speechSeq, seg: true, epoch: my });
      else if (!sp.aborted) console.log('[speak] seg failed:', sp.error);
    } catch (e) {
      console.log('[speak] seg error', String(e.message || e));
    }
  });
}

function speechFlush(win, final) {
  if (!cfg.speakAnswer || cfg.speakStreaming === false) {
    speechBuf = '';
    return;
  }
  const ep = speechEpoch;
  for (;;) {
    const m = speechBuf.match(/[\s\S]*?[。！？!?；;\n]/);
    if (!m) break;
    const seg = m[0];
    const rest = speechBuf.slice(seg.length);
    // 太短的开头先攒着，等后面内容拼成一句再说（但最后一段照发）
    if (!final && (seg.trim().length < 10 || rest.length < 8)) break;
    speechBuf = rest;
    console.log('[speak] flush seg', seg.trim().length);
    queueSpeech(seg, win, ep);
  }
  if (final) {
    const tail = speechBuf.trim();
    speechBuf = '';
    if (tail) queueSpeech(tail, win, ep);
  }
}

/** 长文按句切成 ≤ limit 的小段：一次朗读能把整篇读完，也能逐段出声。 */
function speechChunks(text, limit = 260) {
  const full = speechText(text, 8000);
  if (!full) return [];
  const parts = full.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [full];
  const out = [];
  let cur = '';
  for (const p of parts) {
    if (p.length > limit) {
      if (cur) { out.push(cur); cur = ''; }
      for (let i = 0; i < p.length; i += limit) out.push(p.slice(i, i + limit));
      continue;
    }
    if (cur && cur.length + p.length > limit) { out.push(cur); cur = ''; }
    cur += p;
  }
  if (cur) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

let streamDoneHook = null;
/** 当前这次划词的后台文档抓取任务（Promise<{text,source,len,ms}|null>） */
let docTask = null;
let curMeta = null;
const HISTORY_FILE = path.join(ROOT, 'history.jsonl');

/** 读最近 limit 条历史记录（取文件末尾），失败返回 [] */
function readHistory(limit = 14) {
  try {
    const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
    const lines = raw.split('\n').filter(Boolean).slice(-200);
    const out = [];
    for (const line of lines) {
      try {
        const r = JSON.parse(line);
        if (r && r.answer) out.push(r);
      } catch {}
    }
    return out.slice(-limit).reverse();
  } catch {
    return [];
  }
}

/** 追加一条问答记录（失败不影响主流程） */
function appendHistory(rec) {
  try {
    fs.appendFileSync(HISTORY_FILE, JSON.stringify(rec) + '\n');
  } catch (e) {
    console.log('[history] write failed', String(e.message || e));
  }
}

/** 点历史条目：直接回看已存的答案 */
function showHistory(rec) {
  if (!answerWin || answerWin.isDestroyed()) answerWin = createAnswerWindow();
  const draw = () => {
    sendTo(answerWin, 'answer:begin', {
      selection: rec.selection || '',
      title: rec.title || '',
      question: rec.question || '解释这段文字',
    });
    sendTo(answerWin, 'answer:done', rec.answer || '');
    placeNearCursor(answerWin, lastCursor);
    answerWin.show();
    answerWin.focus();
  };
  if (answerWin.webContents.isLoading()) answerWin.webContents.once('did-finish-load', draw);
  else draw();
}


/* ------------------------------- 窗口 ------------------------------- */

function createAskWindow() {
  const win = new BrowserWindow({
    width: 440,
    height: 232,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    movable: true,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(ROOT, 'renderer', 'ask.html'));
  // 不跟随失焦自动隐藏：热键唤出后系统可能把焦点抢回去（子进程退出、输入法等），
  // 自动隐藏会让窗口闪一下就没；这里改成 Esc / 提交 / 点关闭才收。
  win.once('ready-to-show', () => win.setAlwaysOnTop(true, 'screen-saver'));
  return win;
}

function createAnswerWindow() {
  const win = new BrowserWindow({
    width: 560,
    height: 420,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(ROOT, 'renderer', 'answer.html'));
  win.once('ready-to-show', () => win.setAlwaysOnTop(true, 'screen-saver'));
  return win;
}
/* ------------------------------ 截图提问 ------------------------------ */
let shotWin = null;
/** 刚截到、等待用户提问的图（提交后清空） */
let pendingShot = null;

function createShotWindow() {
  if (shotWin && !shotWin.isDestroyed()) return shotWin;
  shotWin = new BrowserWindow({
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    hasShadow: false,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  shotWin.loadFile(path.join(ROOT, 'renderer', 'shot.html'));
  shotWin.once('ready-to-show', () => shotWin.setAlwaysOnTop(true, 'screen-saver'));
  shotWin.on('closed', () => {
    shotWin = null;
  });
  return shotWin;
}

function showShotOverlay() {
  const d = screen.getPrimaryDisplay();
  const w = createShotWindow();
  w.setBounds(d.bounds);
  w.setAlwaysOnTop(true, 'screen-saver');
  w.show();
  w.focus();
}

/** 按 CSS 像素矩形截屏；返回 {dataUrl,w,h} 或 null */
async function captureRect(rect) {
  try {
    const r = {
      x: Math.max(0, Math.round(Number(rect?.x) || 0)),
      y: Math.max(0, Math.round(Number(rect?.y) || 0)),
      w: Math.max(2, Math.round(Number(rect?.w) || 0)),
      h: Math.max(2, Math.round(Number(rect?.h) || 0)),
    };
    const d = screen.getPrimaryDisplay();
    const size = { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
    const src = sources.find((s) => String(s.display_id) === String(d.id)) || sources[0];
    if (!src || src.thumbnail.isEmpty()) throw new Error('拿不到屏幕画面');
    const k = size.width / d.bounds.width;
    const img = src.thumbnail.crop({
      x: Math.round(r.x * k),
      y: Math.round(r.y * k),
      width: Math.max(2, Math.round(r.w * k)),
      height: Math.max(2, Math.round(r.h * k)),
    });
    return { dataUrl: 'data:image/png;base64,' + img.toPNG().toString('base64'), w: r.w, h: r.h };
  } catch (e) {
    console.log('[shot] capture failed', String(e.message || e));
    return null;
  }
}

function openAskWithShot(shot) {
  if (!askWin || askWin.isDestroyed()) askWin = createAskWindow();
  quotes = [];
  docTask = null;
  const title = `截图 ${shot.w}×${shot.h}`;
  lastTitle = title;
  const sendContext = () => sendTo(askWin, 'ask:context', { selection: '', title, quotes: [], shot: true });
  if (askWin.webContents.isLoading()) askWin.webContents.once('did-finish-load', sendContext);
  else sendContext();
  placeNearCursor(askWin, lastCursor);
  askWin.show();
  askWin.focus();
}

ipcMain.on('shot:rect', async (_e, rect) => {
  if (shotWin && !shotWin.isDestroyed()) shotWin.hide();
  const shot = await captureRect(rect);
  if (!shot) {
    pendingShot = null;
    return;
  }
  pendingShot = shot;
  console.log('[shot] captured', shot.w + 'x' + shot.h, 'chars', shot.dataUrl.length);
  openAskWithShot(shot);
});

ipcMain.on('shot:cancel', () => {
  if (shotWin && !shotWin.isDestroyed()) shotWin.hide();
});


/** 把窗口放到光标右下方；越界时翻到左侧/上方，并夹在当前显示器的可用区域内。 */
function placeNearCursor(win, cursor) {
  const display = screen.getDisplayNearestPoint(cursor);
  const wa = display.workArea;
  const [w, h] = win.getSize();
  let x = cursor.x + 16;
  let y = cursor.y + 18;
  if (x + w > wa.x + wa.width - 8) x = Math.max(wa.x + 8, cursor.x - w - 16);
  if (y + h > wa.y + wa.height - 8) y = Math.max(wa.y + 8, wa.y + wa.height - h - 8);
  win.setPosition(Math.round(x), Math.round(y));
}

const ASK_BASE_H = 196;
/** 引用多段时把提问窗加高，避免 chip 被裁掉 */
function resizeAskForQuotes(n) {
  if (!askWin || askWin.isDestroyed()) return;
  const h = ASK_BASE_H + Math.max(0, Math.min(3, Number(n) || 1) - 1) * 26;
  const b = askWin.getBounds();
  if (b.height !== h) askWin.setBounds({ x: b.x, y: b.y, width: b.width, height: h });
}

/* ------------------------------ 抓选中 ------------------------------ */

/** 调 powershell 抓前台窗口标题 + 发 Ctrl+C 后的剪贴板文本。 */
function captureSelection() {
  return new Promise((resolve) => {
    const script = path.join(ROOT, 'capture.ps1');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err && !stdout) return resolve({ text: '', title: '', hwnd: 0, source: 'fail' });
        try {
          const raw = String(stdout).replace(/^\uFEFF/, '').trim();
          const parsed = JSON.parse(raw);
          resolve({
            text: String(parsed.text ?? ''),
            title: String(parsed.title ?? ''),
            hwnd: Number(parsed.hwnd) || 0,
            source: String(parsed.source ?? 'clip'),
            proc: String(parsed.proc ?? ''),
          });
        } catch {
          resolve({ text: '', title: '', hwnd: 0, source: 'fail' });
        }
      },
    );
  });
}

/**
 * 抓前台文档全文（背景资料）：UIA TextPattern 优先，Word COM 兜底。
 * 全程不动选区、不动剪贴板，失败就返回 null（退化成只有窗口标题）。
 */
/** PDF 窗口识别：标题带 .pdf，或前台进程是常见 PDF 阅读器。 */
function isPdfWindow(title, proc) {
  if (/\.pdf\b/i.test(String(title || ''))) return true;
  return /^(msedge|chrome|acrobat|acrord32|foxitreader|sumatrapdf|pdfxedit)\.exe$/i.test(String(proc || ''));
}

/** 从窗口反查 PDF 的真实路径/URL（地址栏 → 命令行 → 标题搜索）。 */
function resolvePdfSource(hwnd, title) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'pdfpath.ps1'), '-Hwnd', String(hwnd || 0), '-Title', String(title || '')],
      { windowsHide: true, timeout: 6000 },
      (err, stdout) => {
        if (err && !stdout) { console.log('[pdf] resolve failed', String(err.message || err).slice(0, 100)); return resolve(null); }
        try {
          const j = JSON.parse(String(stdout).replace(/^\uFEFF/, '').trim());
          if (j.path) return resolve({ file: String(j.path), source: String(j.source || '') });
          if (j.url) return resolve({ url: String(j.url), source: String(j.source || '') });
          resolve(null);
        } catch { resolve(null); }
      },
    );
  });
}

/** 下载远程 PDF 到临时文件（浏览器里直接打开的在线 PDF）。 */
async function downloadPdf(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'Mozilla/5.0 select-explain' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > 60 * 1024 * 1024) throw new Error('文件太大 ' + Math.round(len / 1048576) + 'MB');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 200 || buf.length > 60 * 1024 * 1024) throw new Error('大小异常');
  const file = path.join(os.tmpdir(), 'select-explain-' + Date.now() + '.pdf');
  fs.writeFileSync(file, buf);
  return file;
}

/** PDF 全文语境：按文件解析正文，不碰选区/剪贴板；失败返回 null。 */
async function capturePdfDocument(hwnd, title) {
  const started = Date.now();
  try {
    const src = await resolvePdfSource(hwnd, title);
    if (!src) { console.log('[pdf] no source'); return null; }
    let file = src.file;
    let tmp = false;
    if (!file && src.url) { file = await downloadPdf(src.url); tmp = true; }
    if (!file) return null;
    try {
      const cap = Number(cfg.documentContextMaxChars) || 20000;
      const out = await extractPdfText(file, Math.max(cap, 4000) * 2);
      const text = String(out.text || '').trim();
      if (text.length < 60) { console.log('[pdf] too short', text.length); return null; }
      console.log('[pdf]', out.pages, 'pages ->', text.length, 'chars via', src.source);
      return { text: text.slice(0, cap * 2), source: 'pdf', len: text.length, pages: out.pages, file: src.file || '', ms: Date.now() - started };
    } finally {
      if (tmp) { try { fs.unlinkSync(file); } catch {} }
    }
  } catch (e) {
    console.log('[pdf] failed', String(e && e.message ? e.message : e).slice(0, 120));
    return null;
  }
}

function captureDocument(hwnd, title) {
  if (cfg.documentContext === false) return Promise.resolve(null);
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'fulltext.ps1'), '-Hwnd', String(hwnd || 0)],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err && !stdout) {
          console.log('[doc] failed', String(err.message || err).slice(0, 120));
          return resolve(null);
        }
        try {
          const raw = String(stdout).replace(/^\uFEFF/, '').trim();
          const parsed = JSON.parse(raw);
          const text = String(parsed.text ?? '').trim();
          const cap = Number(cfg.documentContextMaxChars) || 20000;
          const normal = () => (text.length < 60 ? null : { text: text.slice(0, cap * 2), source: String(parsed.source ?? ''), len: text.length, ms: Date.now() - started });
          // PDF 阅读器不向 UIA 暴露正文（Edge 实测空），改按文件解析全文。
          if (isPdfWindow(title, parsed.proc)) {
            capturePdfDocument(hwnd, title).then((doc) => resolve(doc || normal())).catch(() => resolve(normal()));
            return;
          }
          resolve(normal());
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/** 全文超长时按「开头 + 选区附近 + 结尾」取样，尽量让模型看到相关语境又不烧 token。 */
function docSlice(doc, selection) {
  const text = String(doc?.text ?? '');
  const cap = Number(cfg.documentContextMaxChars) || 20000;
  if (text.length <= cap) return text;
  const head = text.slice(0, 2500);
  const tail = text.slice(-1500);
  let mid = '';
  const key = String(selection ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (key) {
    const flat = text.replace(/\s+/g, ' ');
    const at = flat.indexOf(key);
    if (at >= 0) {
      const center = Math.round((at / Math.max(1, flat.length)) * text.length);
      const half = Math.max(1200, Math.floor((cap - 4000) / 2));
      mid = text.slice(Math.max(2500, center - half), Math.min(text.length - 1500, center + half));
    }
  }
  return [head, mid, tail].filter((s) => s && s.trim()).join('\n…\n');
}

/** 剪贴板快照：文本/HTML/RTF/图片各存一份，恢复时不丢用户原来的富内容。 */
function snapshotClipboard() {
  const snap = { text: clipboard.readText() || '' };
  try { snap.html = clipboard.readHTML() || ''; } catch { snap.html = ''; }
  try { snap.rtf = clipboard.readRTF() || ''; } catch { snap.rtf = ''; }
  try {
    const img = clipboard.readImage();
    snap.image = img && !img.isEmpty() ? img : null;
  } catch { snap.image = null; }
  return snap;
}

/** 按快照还原；原来剪贴板是空的就清空，避免残留抓取时的临时内容。 */
function restoreClipboard(snap) {
  const data = {};
  if (snap.text) data.text = snap.text;
  if (snap.html) data.html = snap.html;
  if (snap.rtf) data.rtf = snap.rtf;
  if (snap.image) data.image = snap.image;
  try {
    if (Object.keys(data).length) clipboard.write(data);
    else clipboard.clear();
  } catch (e) {
    console.log('[grab] restore clipboard failed:', e.message);
  }
}

/** 抓取选中文字：UIA 命中就直接用（不碰剪贴板）；退回剪贴板路径时先记原值、抓完恢复。 */
async function grabSelection() {
  const snap = snapshotClipboard();
  const before = snap.text;
  const first = await captureSelection();
  let text = first.text;
  if (first.source !== 'uia') {
    if (before && text === before) {
      // 可能应用还没把新内容写进剪贴板，再给它 160ms（此时已无 powershell 开销）
      await sleep(160);
      const again = clipboard.readText();
      if (again !== before) text = again;
      else if (!isLikelyFresh(text, before)) text = ''; // 复制失败：内容就是旧剪贴板
    }
    // 恢复用户原来的剪贴板（含图片/HTML/RTF），避免污染
    restoreClipboard(snap);
  }
  console.log('[grab]', first.source, 'chars=' + text.trim().length, 'proc=' + (first.proc || '?'));
  return { text: text.trim(), title: first.title.trim(), hwnd: first.hwnd || 0, source: first.source };
}

function isLikelyFresh(text, before) {
  return text !== before;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 安全发送：用户中途关掉答窗时流还在跑，裸 send 会抛 "Render frame was disposed before WebFrameMain could be accessed"。 */
let audioSent = 0;
function sendTo(win, channel, payload) {
  try {
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return false;
    if (channel === 'answer:audio') audioSent += 1;
    win.webContents.send(channel, payload);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------- 热键 ------------------------------- */

async function onHotkey() {
  if (streaming) return;
  console.log('[hotkey] fired');
  lastCursor = screen.getCursorScreenPoint();
  pendingShot = null;
  const { text, title, hwnd } = await grabSelection();
  console.log('[hotkey] captured', text.length, 'chars |', title.slice(0, 60));
  lastSelection = text;
  lastTitle = title;
  if (!askWin || askWin.isDestroyed()) askWin = createAskWindow();
  // 提问窗已经开着 = 用户又想追加一段引用（最多 3 段）
  const append = askWin.isVisible() && text.trim() && quotes.length > 0;
  if (append) {
    if (quotes.length >= 3) {
      console.log('[hotkey] quotes full (3), ignore new selection');
      return;
    }
    quotes.push({ text, title });
    console.log('[hotkey] quote appended, total=', quotes.length);
    sendTo(askWin, 'ask:quote', { quotes, title });
    resizeAskForQuotes(quotes.length);
    placeNearCursor(askWin, lastCursor);
  } else {
    quotes = text.trim() ? [{ text, title }] : [];
    resizeAskForQuotes(quotes.length);
    if (!askWin.webContents.isLoading()) {
      askWin.webContents.send('ask:context', { selection: text, title, quotes });
    } else {
      askWin.webContents.once('did-finish-load', () => askWin.webContents.send('ask:context', { selection: text, title, quotes }));
    }
  }
  // 异步读整篇文档当背景：不拖慢提问窗出现；读到了再给提问窗发个「背景 N 字」标记
  docTask = captureDocument(hwnd, title).then((doc) => {
    console.log('[doc]', doc ? `${doc.len} chars via ${doc.source} (${doc.ms}ms)` : 'none');
    if (askWin && !askWin.isDestroyed()) askWin.webContents.send('ask:doc', doc ? { len: doc.len, source: doc.source } : null);
    return doc;
  });
  placeNearCursor(askWin, lastCursor);
  askWin.show();
  askWin.focus();
  console.log('[hotkey] visible=', askWin.isVisible(), 'bounds=', JSON.stringify(askWin.getBounds()), 'cursor=', JSON.stringify(lastCursor));
}

/** 快速解释：不弹提问窗，抓到选中文字后直接开答（少一次按键/输入）。 */
async function onQuickExplain() {
  if (streaming) return;
  lastCursor = screen.getCursorScreenPoint();
  const { text, title, hwnd } = await grabSelection();
  console.log('[quick] captured', text.length, 'chars |', title.slice(0, 60));
  lastSelection = text;
  lastTitle = title;
  docTask = captureDocument(hwnd, title).then((doc) => {
    console.log('[doc]', doc ? `${doc.len} chars via ${doc.source} (${doc.ms}ms)` : 'none');
    return doc;
  });
  // 没抓到选区就别白跑一次 API：退回提问窗，让用户手输问题或重试一次
  if (!text.trim()) {
    console.log('[quick] no selection -> ask window');
    if (!askWin || askWin.isDestroyed()) askWin = createAskWindow();
    const sendContext = () => askWin.webContents.send('ask:context', { selection: '', title });
    if (askWin.webContents.isLoading()) askWin.webContents.once('did-finish-load', sendContext);
    else sendContext();
    placeNearCursor(askWin, lastCursor);
    askWin.show();
    askWin.focus();
    return;
  }
  openAnswer({ selection: text, title, question: '解释这段文字' });
}

/* ------------------------------ 模型调用 ------------------------------ */
function composeFirstMessage(selection, title, question, doc, quotes) {
  const ctx = title ? `【来源窗口】${title}\n` : '';
  const bg = doc?.text ? `【文档全文（背景资料）】\n${docSlice(doc, quotes?.[0]?.text || selection)}\n\n` : '';
  const list = (Array.isArray(quotes) && quotes.length ? quotes.map((q) => q.text) : [selection]).filter((s) => s && s.trim());
  let sel;
  if (list.length > 1) {
    sel =
      list.map((t, i) => `【选中的原文 · 第 ${i + 1} 段（共 ${list.length} 段）】\n${t.slice(0, 4000)}`).join('\n\n') +
      `\n（请对照这几段一起解释：先分别点明各段在说什么，再说明它们之间的关系。）\n`;
  } else {
    sel = list.length ? `【选中的原文】\n${list[0].slice(0, 6000)}\n` : '（这次没有抓到选中文字）\n';
  }
  return `${ctx}${bg}${sel}\n【用户的问题】${question || '解释这段文字'}`;
}

/** 内容审核拦截时，去掉【文档全文（背景资料）】再试。
 *  文档背景常是整篇网页（新闻/案件/医疗等），比选区更容易误触审核。 */
function stripDocContext(msgs) {
  let changed = false;
  const strip = (s) => {
    const start = s.indexOf('【文档全文（背景资料）】');
    if (start < 0) return s;
    let end = s.indexOf('【选中的原文', start);
    if (end < 0) end = s.indexOf('【用户的问题】', start);
    if (end < 0) return s;
    changed = true;
    return s.slice(0, start) + s.slice(end);
  };
  for (const m of msgs) {
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') {
      m.content = strip(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && part.type === 'text' && typeof part.text === 'string') part.text = strip(part.text);
      }
    }
  }
  return changed;
}

/** 请求里是否还带文档背景（纯文本或多模态分段都算）。 */
function hasDocContext(msgs) {
  return msgs.some((m) => {
    if (!m || m.role !== 'user') return false;
    if (typeof m.content === 'string') return m.content.includes('【文档全文（背景资料）】');
    if (Array.isArray(m.content)) {
      return m.content.some(
        (p) => p && p.type === 'text' && typeof p.text === 'string' && p.text.includes('【文档全文（背景资料）】')
      );
    }
    return false;
  });
}

function startStream(win, attempt = 0) {
  stopStream();
  bumpSpeech('new stream');
  const t0 = Date.now();
  const msgs = requestMessages();
  const hasImage = msgs.some((m) => Array.isArray(m.content));
  const cap = attempt > 0 ? 8000 : hasImage ? Math.max(4000, Number(cfg.maxTokens) || 900) : Number(cfg.maxTokens) || 900;
  const body = JSON.stringify({
    model: cfg.model,
    messages: msgs,
    stream: true,
    temperature: cfg.temperature,
    max_tokens: cap,
    stream_options: { include_usage: true },
  });
  if (!cfg.apiKey) {
    sendTo(win, 'answer:error', '没找到 DeepSeek API key：请在 config.json 填 apiKey，或确保 DSH profile 里配置了 deepseek-api。');
    return;
  }
  const req = https.request(
    {
      hostname: new URL(cfg.apiBase).hostname,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Length': Buffer.byteLength(body),
      },
    },
    (res) => {
      let buf = '';
      let content = '';
      let usage = null;
      if (res.statusCode !== 200) {
        res.setEncoding('utf8');
        res.on('data', (d) => (buf += d));
        res.on('end', () => {
          let msg = `HTTP ${res.statusCode}`;
          let rid = '';
          try {
            const j = JSON.parse(buf);
            msg = j?.error?.message || msg;
            rid = j?.error?.request_id || j?.request_id || '';
          } catch {
            /* 保留状态码 */
          }
          const risk = /content\s+(exists\s+)?risk|content\s+risk|内容.{0,6}风险/i.test(msg);
          const reqMsgs = requestMessages();
          const hadDoc = hasDocContext(reqMsgs);
          if (risk && stripDocContext(reqMsgs)) {
            console.log('[stream] content risk, retry without document context');
            sendTo(win, 'answer:thinking', '背景资料触发接口内容审核，已去掉背景资料重试…');
            startStream(win, attempt);
            return;
          }
          streaming = false;
          if (risk) {
            const id = rid ? `（request_id: ${rid}）` : '';
            const hint = hadDoc ? '已自动去掉背景资料重试，仍未通过；' : '';
            const hasImage = reqMsgs.some(
              (m) => Array.isArray(m.content) && m.content.some((p) => p && p.type === 'image_url')
            );
            msg = hasImage
              ? `接口的内容审核没通过${id}。这不是应用故障，通常是截图里有接口判定为敏感的画面（人脸、新闻图片、大面积文字）。可以缩小截图范围、避开敏感画面，或点「换模型重试」。`
              : `接口的内容审核没通过${id}。这不是应用故障，通常是选区、背景资料或问题里含有接口判定为敏感的内容。` +
                `${hint}可以缩小选区、换个问法，或点「换模型重试」。`;
          }
          sendTo(win, 'answer:error', msg);
        });
        return;
      }
      streaming = true;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const part of parts) {
          for (const line of part.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') continue;
            let json;
            try {
              json = JSON.parse(payload);
            } catch {
              continue;
            }
            if (json.usage) usage = json.usage;
            const delta = json.choices?.[0]?.delta;
            if (!delta) continue;
            if (delta.reasoning_content) sendTo(win, 'answer:thinking');
            if (delta.content) {
              content += delta.content;
              speechBuf += delta.content;
              sendTo(win, 'answer:delta', delta.content);
              speechFlush(win, false);
            }
          }
        }
      });
      res.on('end', async () => {
        if (activeReq !== req) return; // 用户已停止，丢弃这次响应
        if (!content.trim() && attempt === 0) {
          console.log("[stream] empty answer (reasoning used up tokens), retry with 8000");
          sendTo(win, "answer:thinking");
          startStream(win, 1);
          return;
        }
        if (!content.trim()) {
          streaming = false;
          console.log("[stream] still empty after retry");
          sendTo(win, "answer:error", "模型这次只输出了思考过程，没给出正文（可能问题太大或图片太复杂）。可以点「重试」，或「换模型重试」；截图题也可以缩小范围再问。");
          if (streamDoneHook) streamDoneHook("error");
          return;
        }
        streaming = false;
        console.log('[stream] done', content.length, 'chars');
        messages.push({ role: 'assistant', content });
        appendHistory({ t: Date.now(), ...curMeta, answer: content });
        if (tray) tray.setContextMenu(trayMenu());
        sendTo(win, 'answer:done', content);
        if (streamDoneHook) streamDoneHook('done');
        const ms = Date.now() - t0;
        console.log('[usage]', cfg.model, ms + 'ms', usage ? JSON.stringify(usage) : 'no usage');
        sendTo(win, 'answer:usage', { model: cfg.model, ms, usage });
        if (cfg.speakAnswer) {
          if (cfg.speakStreaming === false) {
            try {
              const sp = await speakAnswer(speechText(content));
              console.log('[speak]', sp.ok ? `${sp.chars} chars -> ${sp.mime}` : 'failed: ' + sp.error);
              sendTo(win, 'answer:audio', sp);
            } catch (e) {
              console.log('[speak] error', String(e.message || e));
              sendTo(win, 'answer:audio', { ok: false, error: String(e.message || e) });
            }
          } else {
            speechFlush(win, true);
            console.log('[speak] stream ended,', speechEnqueued, 'segments enqueued');
            speechChain.then(() => {
              if (speechSeq === 0) {
                console.log('[speak] no audio from pet, fallback to local speechSynthesis');
                sendTo(win, 'answer:speak-fallback', { text: speechText(content, 8000), epoch: speechEpoch });
              }
            });
          }
        }
        if (cfg.autoPushPet) {
          try {
            await pushPet(toBubbleText(content));
            sendTo(win, 'answer:pet', { ok: true });
          } catch (e) {
            sendTo(win, 'answer:pet', { ok: false, error: String(e.message || e) });
          }
        }
      });
    },
  );
  req.on('error', (e) => {
    if (activeReq !== req) return; // 已停止或被新请求接管：不当作错误弹给用户
    streaming = false;
    sendTo(win, 'answer:error', e.message);
    if (streamDoneHook) streamDoneHook('error');
  });
  req.write(body);
  req.end();
  activeReq = req;
}

function stopStream() {
  if (activeReq) {
    try {
      activeReq.destroy();
    } catch {
      /* 已结束 */
    }
    activeReq = null;
  }
  streaming = false;
}

/* ------------------------------ 桌宠气泡 ------------------------------ */

async function petAlive(base) {
  try {
    const r = await fetch(`${base}${cfg.petSegment}/config`, { signal: AbortSignal.timeout(600) });
    return r.ok;
  } catch {
    return false;
  }
}

/** 把非机密配置写回 config.json（apiKey 单独存放，不落盘到项目里）。 */
function saveConfig() {
  const { apiKey, ...rest } = cfg;
  try {
    fs.writeFileSync(path.join(ROOT, 'config.json'), JSON.stringify(rest, null, 2) + '\n');
  } catch {
    /* 写不进去不影响本次运行 */
  }
}

/** 端口可能每次启动都变：优先用插件注入的当前 DSH 端口，再退回配置和 56940~57020 扫描。 */
async function resolvePetBase() {
  const envBase = String(process.env.SELECT_EXPLAIN_PET_BASE || '').trim();
  if (envBase && (await petAlive(envBase))) {
    if (cfg.petBaseUrl !== envBase) {
      cfg.petBaseUrl = envBase;
      saveConfig();
    }
    return envBase;
  }
  if (await petAlive(cfg.petBaseUrl)) return cfg.petBaseUrl;
  for (let port = 56940; port <= 57020; port++) {
    const base = `http://127.0.0.1:${port}`;
    if (await petAlive(base)) {
      cfg.petBaseUrl = base;
      saveConfig();
      return base;
    }
  }
  throw new Error('没找到运行中的 DSH 桌宠（端口扫了一圈都不通）');
}

/**
 * LaTeX → 能念出来的中文近似读法。
 * 简单公式念成「x 的平方」「a 除以 b」「C 等于 100 加 50」；
 * 矩阵/方程组/超长公式统一念「公式」，绝不念反斜杠命令。
 */
/* 朗读用的符号归一：Unicode 数学符号 + 希腊字母 → 中文读法 */
function speechSymbols(text) {
  const greek = {
    'α': '阿尔法', 'β': '贝塔', 'γ': '伽马', 'δ': '德尔塔', 'ε': '伊普西龙', 'ϵ': '伊普西龙',
    'ζ': '泽塔', 'η': '伊塔', 'θ': '西塔', 'ϑ': '西塔', 'ι': '约塔', 'κ': '卡帕', 'λ': '拉姆达',
    'μ': '缪', 'ν': '纽', 'ξ': '克西', 'ο': '奥密克戎', 'π': '派', 'ρ': '柔', 'σ': '西格玛',
    'ς': '西格玛', 'τ': '陶', 'υ': '宇普西龙', 'φ': '斐', 'ϕ': '斐', 'χ': '卡伊', 'ψ': '普西',
    'ω': '欧米伽', 'Γ': '伽马', 'Δ': '德尔塔', 'Θ': '西塔', 'Λ': '拉姆达', 'Ξ': '克西',
    'Π': '派', 'Σ': '西格玛', 'Υ': '宇普西龙', 'Φ': '斐', 'Ψ': '普西', 'Ω': '欧米伽',
  };
  const ops = {
    '≥': ' 大于等于 ', '≤': ' 小于等于 ', '≠': ' 不等于 ', '≈': ' 约等于 ', '≡': ' 恒等于 ',
    '∝': ' 正比于 ', '∈': ' 属于 ', '∉': ' 不属于 ', '⊂': ' 包含于 ', '⊆': ' 包含于 ',
    '⊃': ' 包含 ', '⊇': ' 包含 ', '∪': ' 并 ', '∩': ' 交 ', '∀': ' 对任意 ', '∃': ' 存在 ',
    '∑': ' 求和 ', '∏': ' 连乘 ', '∫': ' 积分 ', '√': ' 根号 ', '∞': ' 无穷大 ', '±': ' 正负 ',
    '×': ' 乘 ', '÷': ' 除以 ', '·': ' 点 ', '⋅': ' 点 ', '→': ' 趋近于 ', '←': ' 由 ',
    '⇒': ' 推出 ', '⇔': ' 等价于 ', '∂': ' 偏导 ', '∇': ' 梯度 ', '∠': ' 角 ', '⊥': ' 垂直 ',
    '∥': ' 平行 ', '∼': ' 约等于 ', '°': ' 度 ', 'µ': ' 缪 ', '—': '，',
  };
  return String(text || '').replace(
    /[αβγδεϵζηθϑικλμνξοπρσςτυφϕχψωΓΔΘΛΞΠΣΥΦΨΩ≥≤≠≈≡∝∈∉⊂⊆⊃⊇∪∩∀∃∑∏∫√∞±×÷·⋅→←⇒⇔∂∇∠⊥∥∼°µ—]/g,
    (c) => greek[c] || ops[c] || c
  );
}

/** 数学语境里的乘号点（·/⋅）读作“乘”；行首列表圆点不受影响。 */
function dotTimes(t) {
  return String(t || '').replace(
    /([A-Za-z0-9)\]}\u0370-\u03ff])\s*[·⋅]\s*([A-Za-z0-9(\[\u0370-\u03ff√])/g,
    '$1 乘 $2'
  );
}

/**
 * LaTeX → 能念出来的中文近似读法。
 * 支持矩阵、分段函数、多行公式、积分/求和上下限、导数、转置、范数、概率/统计记号；
 * 不认识的命令读成单词，绝不念出反斜杠和花括号。
 */
function mathToSpeech(tex) {
  /* ---------- 行内辅助：拆行 / 矩阵 / 分段 ---------- */
  function splitRows(body) {
    return String(body)
      .replace(/\\\\(?:\[[^\]]*\])?/g, '\n')
      .split('\n');
  }
  function cleanRow(r) {
    return r.replace(/\\(?:hline|cline|toprule|midrule|bottomrule|noalign)\b[^\n]*/g, '').trim();
  }
  function readCases(body) {
    const rows = splitRows(body).map(cleanRow).filter(Boolean);
    const parts = rows
      .map((r) => {
        const cells = r.split('&').map((x) => mathToSpeech(x).trim()).filter(Boolean);
        if (cells.length >= 2) return '当 ' + cells[1] + ' 时，' + cells[0];
        return cells[0] || '';
      })
      .filter(Boolean);
    return parts.length ? '分情况：' + parts.join('；') : '分段函数';
  }
  function readMatrix(body, label) {
    const rows = splitRows(body).map(cleanRow).filter(Boolean);
    const cells = rows.map((r) => r.split('&').map((x) => mathToSpeech(x).trim()));
    const n = cells.length;
    const m = cells.reduce((k, r) => Math.max(k, r.length), 0);
    if (n * m <= 6) {
      const lines = cells.map((r, i) => '第 ' + (i + 1) + ' 行 ' + r.join('，'));
      return n + ' 行 ' + m + ' 列' + label + '：' + lines.join('；');
    }
    return n + ' 行 ' + m + ' 列' + label;
  }
  function readRows(body) {
    const rows = splitRows(body)
      .map((r) => cleanRow(r).replace(/&/g, '，'))
      .filter(Boolean);
    return rows.map((r) => mathToSpeech(r)).filter(Boolean).join('；');
  }

  let s = String(tex || '');

  /* ---------- 环境：分段函数 / 矩阵 / 行列式 / 多行公式 ---------- */
  s = s.replace(/\\begin\s*\{cases\}([\s\S]*?)\\end\s*\{cases\}/g, (_, b) => readCases(b));
  s = s.replace(
    /\\begin\s*\{(pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|matrix|smallmatrix)\}([\s\S]*?)\\end\s*\{\1\}/g,
    (_, env, b) => readMatrix(b, /[vV]matrix/.test(env) ? '行列式' : '矩阵')
  );
  s = s.replace(
    /\\begin\s*\{(aligned|align|gather|split|multline|eqnarray)\*?\}([\s\S]*?)\\end\s*\{[a-z]*\*?\}/g,
    (_, env, b) => readRows(b)
  );
  s = s.replace(/\\begin\s*\{array\}\s*\{[^{}]*\}([\s\S]*?)\\end\s*\{array\}/g, (_, b) =>
    b.indexOf('&') >= 0 ? readMatrix(b, '矩阵') : readRows(b)
  );
  s = s.replace(/\\begin\s*\{[^{}]*\}|\\end\s*\{[^{}]*\}/g, ' ');
  s = s.replace(/\\(?:hline|cline|toprule|midrule|bottomrule|noalign)\b\s*(?:\{[^{}]*\})?/g, ' ');
  s = s.replace(/\\\\/g, '；');
  s = s.replace(/&/g, '，');
  if (!s.trim()) return '公式';
  if (s.length > 180) return '公式';

  /* ---------- 常见统计/概率函数名（字体命令展开前先认） ---------- */
  s = s.replace(/\\(?:mathbb|operatorname|mathrm|text)\s*\{\s*E\s*\}/g, ' 期望 ');
  s = s.replace(/\\(?:mathbb|operatorname|mathrm|text)\s*\{\s*P\s*\}/g, ' 概率 ');
  s = s.replace(/\\(?:operatorname|mathrm|text)\s*\{\s*(?:Var|var)\s*\}/g, ' 方差 ');
  s = s.replace(/\\(?:operatorname|mathrm|text)\s*\{\s*(?:Cov|cov)\s*\}/g, ' 协方差 ');
  s = s.replace(/\\overset\s*\{\s*(?:\\text\s*\{\s*)?iid(?:\s*\})?\s*\}\s*\{\s*\\sim\s*\}/g, ' 独立同分布地服从 ');
  s = s.replace(/\\overset\s*\{\s*d\s*\}\s*\{\s*=\s*\}/g, ' 同分布等于 ');

  /* ---------- 字体/文本包裹：\mathbf{w} → w，最多剥三层 ---------- */
  for (let i = 0; i < 3; i++) {
    s = s.replace(
      /\\(?:mathbf|mathrm|mathit|mathcal|mathbb|mathsf|mathtt|mathfrak|boldsymbol|pmb|text|textrm|textbf|textit|mbox|operatorname\*?|mathop|mathrel|mathord|underbrace|overbrace)\s*\{([^{}]*)\}/g,
      ' $1 '
    );
  }

  /* ---------- 括号类命令 ---------- */
  s = s.replace(/\\(?:left|right|middle)(?![a-zA-Z])/g, ' ');
  s = s.replace(/\\(?:big|Big|bigg|Bigg)[lrm]?(?![a-zA-Z])/g, ' ');
  s = s.replace(/\\(?:limits|nolimits)\b/g, ' ');
  s = s.replace(/\\\{/g, ' ').replace(/\\\}/g, ' ');

  /* ---------- 重音符：帽子/横线/波浪/向量/点 ---------- */
  s = s.replace(/\\(?:hat|widehat)\s*\{([^{}]*)\}/g, ' $1 帽 ');
  s = s.replace(/\\(?:bar|overline)\s*\{([^{}]*)\}/g, ' $1 拔 ');
  s = s.replace(/\\(?:tilde|widetilde)\s*\{([^{}]*)\}/g, ' $1 波浪 ');
  s = s.replace(/\\vec\s*\{([^{}]*)\}/g, ' 向量 $1 ');
  s = s.replace(/\\overrightarrow\s*\{([^{}]*)\}/g, ' 向量 $1 ');
  s = s.replace(/\\ddot\s*\{([^{}]*)\}/g, ' $1 两点 ');
  s = s.replace(/\\dot\s*\{([^{}]*)\}/g, ' $1 点 ');
  s = s.replace(/\\underline\s*\{([^{}]*)\}/g, ' $1 ');

  /* ---------- 组合数 ---------- */
  s = s.replace(/\\[dt]?binom\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, ' $1 选 $2 ');

  /* ---------- 导数与偏导 ---------- */
  s = s.replace(/\\frac\s*\{\\partial\s*([^{}]*)\}\s*\{\\partial\s*([^{}]*)\}/g, ' $1 对 $2 的偏导 ');
  s = s.replace(/\\frac\s*\{d\}\s*\{d\s*([^{}]*)\}/g, ' 对 $1 求导 ');

  /* ---------- 对数底数 ---------- */
  s = s.replace(/\\log\s*_\s*\{([^{}]*)\}/g, ' log 以 $1 为底 ');
  s = s.replace(/\\log\s*_\s*([A-Za-z0-9])/g, ' log 以 $1 为底 ');

  /* ---------- 积分/求和/连乘 的上下限 ---------- */
  const bigName = {
    int: '积分', iint: '二重积分', iiint: '三重积分', oint: '环路积分',
    sum: '求和', prod: '连乘', bigcup: '并集', bigcap: '交集',
  };
  s = s.replace(
    /\\(int|iint|iiint|oint|sum|prod|bigcup|bigcap)\s*(?:_\s*\{([^{}]*)\}|_\s*([A-Za-z0-9]))\s*(?:\^\s*\{([^{}]*)\}|\^\s*([A-Za-z0-9]))/g,
    (m, op, a1, a2, b1, b2) =>
      ' 从 ' + mathToSpeech(a1 || a2 || '').trim() + ' 到 ' + mathToSpeech(b1 || b2 || '').trim() + ' ' + bigName[op] + ' '
  );

  /* ---------- 度数 / 复合 / 转置 / 范数 ---------- */
  s = s.replace(/\^\s*\{?\s*\\circ\s*\}?/g, ' 度 ');
  s = s.replace(/\\circ/g, ' 复合 ');
  s = s.replace(/\^\s*\{?\s*\\top\s*\}?/g, ' 的转置 ');
  s = s.replace(/\^\s*\{?\s*T\s*\}?/g, ' 的转置 ');
  s = s.replace(/\\top\b/g, ' 转置 ');
  s = s.replace(/\\\|([^|]*?)\\\|/g, ' $1 的范数 ');
  s = s.replace(/\\(?:lvert|rvert|Vert|vert)\b/g, '|');
  s = s.replace(/\\sim(?=\s*[A-Z])/g, ' 服从 ');
  s = s.replace(/->/g, ' 趋近于 ').replace(/=>/g, ' 推出 ');

  /* ---------- 命令表：长命令必须排在短命令前面 ---------- */
  const map = [
    ['\\longleftrightarrow', ' 等价于 '], ['\\Longleftrightarrow', ' 等价于 '],
    ['\\leftrightarrow', ' 等价于 '], ['\\Leftrightarrow', ' 等价于 '],
    ['\\longrightarrow', ' 得到 '], ['\\longleftarrow', ' 由 '],
    ['\\Rightarrow', ' 推出 '], ['\\Leftarrow', ' 由 '],
    ['\\rightarrow', ' 趋近于 '], ['\\leftarrow', ' 由 '],
    ['\\uparrow', ' 上升 '], ['\\downarrow', ' 下降 '],
    ['\\mapsto', ' 映射到 '], ['\\implies', ' 推出 '], ['\\iff', ' 等价于 '],
    ['\\to', ' 趋近于 '], ['\\top', ' 转置 '],
    ['\\leqslant', ' 小于等于 '], ['\\geqslant', ' 大于等于 '],
    ['\\leq', ' 小于等于 '], ['\\le', ' 小于等于 '], ['\\geq', ' 大于等于 '], ['\\ge', ' 大于等于 '],
    ['\\neq', ' 不等于 '], ['\\approx', ' 约等于 '], ['\\simeq', ' 约等于 '], ['\\sim', ' 约等于 '],
    ['\\equiv', ' 恒等于 '], ['\\propto', ' 正比于 '], ['\\ll', ' 远小于 '], ['\\gg', ' 远大于 '],
    ['\\times', ' 乘 '], ['\\cdots', '，'], ['\\ldots', '，'], ['\\dots', '，'], ['\\vdots', '，'], ['\\ddots', '，'],
    ['\\cdot', ' 乘 '], ['\\pm', ' 正负 '], ['\\mp', ' 负正 '], ['\\div', ' 除以 '],
    ['\\infty', ' 无穷大 '], ['\\partial', ' 偏导 '], ['\\nabla', ' 梯度 '], ['\\aleph', ' 阿列夫 '],
    ['\\iiint', ' 三重积分 '], ['\\iint', ' 二重积分 '], ['\\oint', ' 环路积分 '], ['\\int', ' 积分 '],
    ['\\sum', ' 求和 '], ['\\prod', ' 连乘 '],
    ['\\lim', ' 极限 '], ['\\sup', ' 上确界 '], ['\\inf', ' 下确界 '],
    ['\\det', ' 行列式 '], ['\\dim', ' 维数 '], ['\\ker', ' 核 '], ['\\rank', ' 秩 '], ['\\tr', ' 迹 '],
    ['\\gcd', ' 最大公约数 '], ['\\log', ' log '], ['\\lg', ' lg '], ['\\ln', ' ln '],
    ['\\sin', ' sin '], ['\\cos', ' cos '], ['\\tan', ' tan '], ['\\cot', ' cot '],
    ['\\exp', ' exp '], ['\\max', ' 最大值 '], ['\\min', ' 最小值 '], ['\\arg', ' 参数 '],
    ['\\forall', ' 对任意 '], ['\\exists', ' 存在 '], ['\\nexists', ' 不存在 '],
    ['\\neg', ' 非 '], ['\\lnot', ' 非 '], ['\\wedge', ' 且 '], ['\\land', ' 且 '], ['\\vee', ' 或 '], ['\\lor', ' 或 '],
    ['\\oplus', ' 异或 '], ['\\vdash', ' 推出 '], ['\\models', ' 蕴含 '], ['\\mod', ' 取模 '],
    ['\\in', ' 属于 '], ['\\notin', ' 不属于 '], ['\\ni', ' 包含 '],
    ['\\subsetneq', ' 真包含于 '], ['\\subseteq', ' 包含于 '], ['\\subset', ' 包含于 '],
    ['\\supsetneq', ' 真包含 '], ['\\supseteq', ' 包含 '], ['\\supset', ' 包含 '],
    ['\\cup', ' 并 '], ['\\cap', ' 交 '], ['\\setminus', ' 差集 '],
    ['\\emptyset', ' 空集 '], ['\\varnothing', ' 空集 '],
    ['\\angle', ' 角 '], ['\\triangle', ' 三角形 '], ['\\perp', ' 垂直 '], ['\\parallel', ' 平行 '], ['\\cong', ' 全等 '],
    ['\\therefore', ' 所以 '], ['\\because', ' 因为 '],
    ['\\mid', ' 给定 '], ['\\colon', '：'],
    ['\\quad', ' '], ['\\qquad', ' '], ['\\,', ' '], ['\\;', ' '], ['\\!', ''], ['\\ ', ' '],
    ['\\%', '%'], ['\\&', '和'], ['\\#', '#'], ['\\_', '_'],
    ['\\prime', ' 导数 '], ['\\Re', ' 实部 '], ['\\Im', ' 虚部 '], ['\\ell', ' l '], ['\\hbar', ' h '],
    ['\\langle', ' '], ['\\rangle', ' '],
    ['\\lceil', ' 上取整 '], ['\\rceil', ' '], ['\\lfloor', ' 下取整 '], ['\\rfloor', ' '],
    ['\\blacksquare', ' 证毕 '], ['\\square', ' 证毕 '],
    ['\\alpha', ' 阿尔法 '], ['\\beta', ' 贝塔 '], ['\\gamma', ' 伽马 '], ['\\delta', ' 德尔塔 '],
    ['\\varepsilon', ' 伊普西龙 '], ['\\epsilon', ' 伊普西龙 '], ['\\zeta', ' 泽塔 '], ['\\eta', ' 伊塔 '],
    ['\\theta', ' 西塔 '], ['\\vartheta', ' 西塔 '], ['\\iota', ' 约塔 '], ['\\kappa', ' 卡帕 '],
    ['\\lambda', ' 拉姆达 '], ['\\mu', ' 缪 '], ['\\nu', ' 纽 '], ['\\xi', ' 克西 '], ['\\pi', ' 派 '],
    ['\\rho', ' 柔 '], ['\\sigma', ' 西格玛 '], ['\\tau', ' 陶 '], ['\\upsilon', ' 宇普西龙 '],
    ['\\phi', ' 斐 '], ['\\varphi', ' 斐 '], ['\\chi', ' 卡伊 '], ['\\psi', ' 普西 '], ['\\omega', ' 欧米伽 '],
    ['\\Gamma', ' 伽马 '], ['\\Delta', ' 德尔塔 '], ['\\Theta', ' 西塔 '], ['\\Lambda', ' 拉姆达 '],
    ['\\Xi', ' 克西 '], ['\\Pi', ' 派 '], ['\\Sigma', ' 西格玛 '], ['\\Upsilon', ' 宇普西龙 '],
    ['\\Phi', ' 斐 '], ['\\Psi', ' 普西 '], ['\\Omega', ' 欧米伽 '],
  ];
  for (const [a, b] of map) s = s.split(a).join(b);

  s = s.replace(/~/g, ' 约等于 ');

  /* ---------- 分式（含省略花括号的写法） ---------- */
  s = s.replace(
    /\\[dt]?frac\s*\{((?:[^{}]|\{[^{}]*\})*)\}\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g,
    (m, a, b) => ' ' + mathToSpeech(a).trim() + ' 除以 ' + mathToSpeech(b).trim() + ' '
  );
  s = s.replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*([A-Za-z0-9])/g, ' $1 除以 $2 ');
  s = s.replace(/\\[dt]?frac\s*([A-Za-z0-9])\s*\{([^{}]*)\}/g, ' $1 除以 $2 ');
  s = s.replace(/\\[dt]?frac\s*([A-Za-z0-9])\s*([A-Za-z0-9])/g, ' $1 除以 $2 ');

  /* ---------- 根号 ---------- */
  s = s.replace(/\\sqrt\s*\[3\]\s*\{([^{}]*)\}/g, ' 立方根 $1 ');
  s = s.replace(/\\sqrt\s*\[?[^\]]*\]?\s*\{([^{}]*)\}/g, ' 根号 $1 ');
  s = s.replace(/\\sqrt\s*([A-Za-z0-9])/g, ' 根号 $1 ');

  /* ---------- 单侧极限：0^+ / 0^- ---------- */
  s = s.replace(/\^\s*\{\s*\+\s*\}/g, ' 正 ');
  s = s.replace(/\^\s*\{\s*-\s*\}/g, ' 负 ');
  s = s.replace(/\^\s*\+/g, ' 正 ');
  s = s.replace(/\^\s*-/g, ' 负 ');
  s = s.replace(/(\d)\s*\+\s*(?![0-9])/g, '$1 正 ');
  s = s.replace(/(\d)\s*-\s*(?![0-9])/g, '$1 负 ');

  /* ---------- 幂与下标 ---------- */
  s = s.replace(/\^\{?2\}?/g, ' 的平方 ');
  s = s.replace(/\^\{?3\}?/g, ' 的立方 ');
  s = s.replace(/\^\{-([^{}]*)\}/g, ' 的负 $1 次方 ');
  s = s.replace(/\^\{([^{}]*)\}/g, ' 的 $1 次方 ');
  s = s.replace(/\^\(([^)]*)\)/g, ' 的 $1 次方 ');
  s = s.replace(/\^\{?([A-Za-z0-9]+)\}?/g, ' 的 $1 次方 ');
  s = s.replace(/\^/g, ' 的 ');
  s = s.replace(/_\{([^{}]*)\}/g, ' $1 ');
  s = s.replace(/_([A-Za-z0-9])/g, ' $1 ');
  s = s.replace(/_/g, ' ');

  /* ---------- 绝对值 / 条件竖线 ---------- */
  s = s.replace(/\\\|/g, '|');
  s = s.replace(/\|([^|]{1,60})\|/g, ' $1 的绝对值 ');
  s = s.replace(/\|/g, ' 给定 ');

  /* ---------- 收尾：符号、括号、运算符 ---------- */
  s = dotTimes(s);
  s = speechSymbols(s);
  s = s.replace(/[{}]/g, ' ');
  s = s.replace(/\\([a-zA-Z]+)/g, (m, w) => ' ' + w + ' ');
  s = s.replace(/[\\$]/g, ' ');
  s = s.replace(/'/g, ' 的导数 ');
  s = s.replace(/[()[\]]/g, ' ');
  s = s.replace(/,/g, '，');
  s = s
    .replace(/===/g, ' 等于 ')
    .replace(/!=/g, ' 不等于 ')
    .replace(/<=/g, ' 小于等于 ')
    .replace(/>=/g, ' 大于等于 ')
    .replace(/=/g, ' 等于 ')
    .replace(/\+/g, ' 加 ')
    .replace(/</g, ' 小于 ')
    .replace(/>/g, ' 大于 ')
    .replace(/\*/g, ' 乘 ')
    .replace(/\//g, ' 除以 ')
    .replace(/±/g, ' 正负 ')
    .replace(/-/g, ' 减 ');
  s = s.replace(/!/g, ' 阶乘 ');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s || s.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '').length < 1) return '公式';
  return s;
}

/** 把 Markdown 里的行内/独立公式替换成可朗读的读法。 */
function stripMathForSpeech(t) {
  let s = String(t);
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_, x) => ' ' + mathToSpeech(x) + ' ');
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, (_, x) => ' ' + mathToSpeech(x) + ' ');
  s = s.replace(/\\\(([\s\S]+?)\\\)/g, (_, x) => ' ' + mathToSpeech(x) + ' ');
  s = s.replace(/\$([^$\n]+?)\$/g, (_, x) => ' ' + mathToSpeech(x) + ' ');
  // 没被 $ 包起来的裸 LaTeX（\ln x、\frac{a}{b}）
  if (s.indexOf('\\') >= 0) {
    s = s.replace(/-\s*\\infty/g, ' 负无穷大 ');
    s = s.replace(/\+\s*\\infty/g, ' 正无穷大 ');
    // 下标里再套一层正负号：_{x\to 0^{+}} → 先拆成 0+，再由下面的符号规则读成 0 正
    s = s.replace(/_\{([^{}]*)\{([+-])\}([^{}]*)\}/g, ' $1$2$3 ');
    s = s.replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, ' $1 除以 $2 ');
    s = s.replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*([A-Za-z0-9])/g, ' $1 除以 $2 ');
    s = s.replace(/\\[dt]?frac\s*([A-Za-z0-9])\s*\{([^{}]*)\}/g, ' $1 除以 $2 ');
    s = s.replace(/\\[dt]?frac\s*([A-Za-z0-9])\s*([A-Za-z0-9])/g, ' $1 除以 $2 ');
    s = s.replace(/\\sqrt\s*\[3\]\s*\{([^{}]*)\}/g, ' 立方根 $1 ');
    s = s.replace(/\\sqrt\s*\{([^{}]*)\}/g, ' 根号 $1 ');
    s = s.replace(/\\sqrt\s*([A-Za-z0-9])/g, ' 根号 $1 ');
    s = s.replace(/\\[a-zA-Z]+(?:\s*\[[^\]]*\])?(?:\s*\{[^{}]*\}){0,2}/g, (m) => ' ' + mathToSpeech(m) + ' ');
    // 裸写法里的下标与关系符（\lim_{x\to 0}、sin y ~ y）
    s = s.replace(/_\{([^{}]*)\}/g, ' $1 ');
    s = s.replace(/_([A-Za-z0-9])/g, ' $1 ');
    s = s.replace(/~/g, ' 约等于 ');
    s = s.replace(/\^\s*\{\s*\+\s*\}/g, ' 正 ');
    s = s.replace(/\^\s*\{\s*-\s*\}/g, ' 负 ');
    s = s.replace(/\^\s*\+/g, ' 正 ');
    s = s.replace(/\^\s*-/g, ' 负 ');
    s = s.replace(/(\d)\s*\+\s*(?![0-9])/g, '$1 正 ');
    s = s.replace(/(\d)\s*-\s*(?![0-9])/g, '$1 负 ');
    s = s.replace(/\s*=\s*/g, ' 等于 ');
  }
  s = s.replace(/\$/g, ' ');
  return s.replace(/[ \t]{2,}/g, ' ');
}

/** 把 Markdown 里的行内/独立公式替换成可朗读的读法。 */

/** Markdown → 适合气泡的纯文本：去代码块/标记，过长时按句号截断。 */
function toBubbleText(md) {
  let t = String(md || '')
    .replace(/```[\s\S]*?```/g, ' [代码块] ');
  t = t
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/^\s*\|?[\s:|\-]+\|[\s:|\-]*$/gm, ' ')
    .replace(/^\s*\|(.+?)\|\s*$/gm, (m, row) => ' ' + row.split('|').map((x) => x.trim()).filter(Boolean).join('，') + ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, ' $1 ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, ' ')
    .replace(/<[^>]{1,200}>/g, ' ')
    .replace(/\[\^[^\]]*\]/g, '')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/\n{2,}/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
  t = stripMathForSpeech(t);
  t = dotTimes(t);
  t = t.replace(/([A-Za-z0-9)\]])\s*\^\{?([A-Za-z0-9]+)\}?/g, '$1 的 $2 次方 ');
  t = t.replace(/\^\s*\{?([A-Za-z0-9]+)\}?/g, ' 的 $1 次方 ');
  t = speechSymbols(t);
  const max = cfg.bubbleMaxChars;
  if (t.length > max) {
    const head = t.slice(0, max);
    const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'));
    t = (cut > max * 0.5 ? head.slice(0, cut + 1) : head.trimEnd()) + '…';
  }
  return t;
}

async function broadcastOnce(base, surface, text, duration) {
  const url = `${base}${cfg.petSegment}/broadcast?pet=${encodeURIComponent(cfg.petId)}&surface=${encodeURIComponent(surface)}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, duration, anim: true, speak: cfg.bubbleSpeak }),
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json().catch(() => null);
  return { ok: r.ok && !!j && j.ok === true, status: r.status, json: j };
}

async function pushPet(text) {
  const base = await resolvePetBase();
  const duration = Math.min(60000, Math.max(8000, 5000 + text.length * 90));
  // surface 依次尝试：配置值 → any。desktop 桌宠被最小化/未显示时，any 会把气泡排队，
  // 桌宠恢复显示后仍能看到；这样不会因为 surface 不匹配直接报 pet-not-displayed。
  const chain = [...new Set([cfg.petSurface || 'desktop', 'any'])];
  let last = null;
  for (const surface of chain) {
    const res = await broadcastOnce(base, surface, text, duration);
    last = { surface, ...res };
    console.log('[pet]', surface, '->', JSON.stringify(res.json));
    if (res.ok) return { ...res.json, surface };
  }
  throw new Error(last?.json?.message || `桌宠返回 HTTP ${last?.status ?? '?'}`);
}

/* ------------------------------ 朗读 ------------------------------ */

/** 把 Markdown 答案压成适合朗读的纯文本：去代码块/标记，超长截到句末。 */
function speechText(md, capChars) {
  let t = String(md || '');
  t = t.replace(/```[\s\S]*?```/g, '。（中间有代码，跳过。）');
  t = t.replace(/`([^`]*)`/g, ' $1 ');
  t = stripMathForSpeech(t);
  t = t.replace(/^\s*[·⋅]\s+/gm, '');
  t = dotTimes(t);
  t = t.replace(/\[\^[^\]]*\]/g, '');
  t = speechSymbols(t);
  // 单侧极限的自然写法：x→0+、趋近于 0-（只认极限语境，避免 3-x 被读成 3 负 x）
  t = t.replace(/(趋近于|趋于|→|->)\s*(\d+)\s*\+\s*(?![0-9])/g, '$1 $2 正 ');
  t = t.replace(/(趋近于|趋于|→|->)\s*(\d+)\s*-\s*(?![0-9])/g, '$1 $2 负 ');
  t = t.replace(/([A-Za-z0-9)\]])\s*\^\{?([A-Za-z0-9]+)\}?/g, '$1 的 $2 次方 ');
  t = t.replace(/\^\s*\{?([A-Za-z0-9]+)\}?/g, ' 的 $1 次方 ');
  t = t.replace(/^#{1,6}\s*/gm, '');
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1');
  t = t.replace(/\*\*/g, ' ');
  t = t.replace(/(\d)\s*\*\s*(\d)/g, '$1 乘 $2');
  t = t.replace(/\*/g, ' ');
  t = t.replace(/^\s*\|?[\s:|\-]+\|[\s:|\-]*$/gm, ' ');
  t = t.replace(/^\s*\|(.+?)\|\s*$/gm, (m, row) => ' ' + row.split('|').map((x) => x.trim()).filter(Boolean).join('，') + ' ');
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ');
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, ' $1 ');
  t = t.replace(/https?:\/\/\S+/g, ' ');
  t = t.replace(/^\s*>\s?/gm, '');
  t = t.replace(/^\s*([-*_])\1{2,}\s*$/gm, ' ');
  t = t.replace(/<[^>]{1,200}>/g, ' ');
  t = t.replace(/\[\^[^\]]*\]/g, '');
  t = t.replace(/^\s*([-*•]|\d+[.)])\s+/gm, '');
  t = t.replace(/\$/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  const cap = Math.max(80, Number(capChars) || Number(cfg.speakMaxChars) || 480);
  if (t.length <= cap) return t;
  const head = t.slice(0, cap);
  const at = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'));
  return (at > cap * 0.5 ? head.slice(0, at + 1) : head).trim();
}

/** 单次合成；失败把原因带回给调用方，便于重试与提示。 */
async function speakOnce(text, signal) {
  const base = await resolvePetBase();
  const payload = { text, rate: cfg.speakRate || '+0%' };
  if (cfg.voiceName) payload.voice = cfg.voiceName;
  const r = await fetch(`${base}${cfg.petSegment}/voice/speak`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: signal ? AbortSignal.any([AbortSignal.timeout(40000), signal]) : AbortSignal.timeout(40000),
  });
  const ctype = String(r.headers.get('content-type') || '');
  if (!r.ok || ctype.includes('application/json')) {
    const j = await r.json().catch(() => null);
    return { ok: false, error: (j && (j.message || j.reason)) || `语音服务返回 HTTP ${r.status}` };
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) return { ok: false, error: '语音服务返回了空音频' };
  return { ok: true, mime: ctype.split(';')[0] || 'audio/mpeg', data: buf.toString('base64'), chars: text.length };
}

/**
 * 让桌宠用它的语音把文字读出来（/voice/speak 返回音频，交给渲染端播放）。
 * Edge 的首次合成偶发失败，重试一次；仍失败才把原因交给界面。
 */
async function speakAnswer(text, signal) {
  if (!text) return { ok: false, error: '没有可朗读的文字' };
  let last = null;
  for (let i = 0; i < 2; i++) {
    if (signal && signal.aborted) return { ok: false, aborted: true, error: '已取消' };
    try {
      const r = await speakOnce(text, signal);
      if (r.ok) return r;
      last = r;
      console.log('[speak] attempt', i + 1, 'failed:', r.error);
    } catch (e) {
      last = { ok: false, error: String(e.message || e) };
      console.log('[speak] attempt', i + 1, 'error:', last.error);
    }
    if (i === 0) await sleep(400);
  }
  return last;
}

/**
 * 把录音（base64 WAV）交给桌宠的语音识别。
 * 桌宠的 dsh provider 只认 WAV；渲染端负责录成 16k 单声道 PCM 并打包成 WAV。
 */
async function hearAudio(audioB64, provider) {
  if (!audioB64) return { ok: false, error: '没有录到声音' };
  const base = cfg.petBaseUrl || 'http://127.0.0.1:56955';
  const url = `${base}${cfg.petSegment}/voice/hear`;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio: audioB64, provider: provider || cfg.hearProvider || 'dsh' }),
      signal: AbortSignal.timeout(60000),
    });
    const j = await r.json().catch(() => null);
    if (!j) return { ok: false, error: '语音识别服务返回了非 JSON' };
    if (j.ok === false) return { ok: false, error: j.message || j.reason || '识别失败' };
    return { ok: true, text: String(j.text || '') };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

ipcMain.handle('voice:hear', (_e, p) => hearAudio(String(p?.audio || ''), p?.provider));

/* ------------------------------- IPC ------------------------------- */

ipcMain.on('ask:submit', (_e, payload) => {
  const question = String(payload?.question ?? '').trim();
  const selection = String(payload?.selection ?? '');
  const title = String(payload?.title ?? '');
  const qs = Array.isArray(payload?.quotes) ? payload.quotes.filter((q) => q && String(q.text || '').trim()) : [];
  const shot = pendingShot;
  pendingShot = null;
  if (askWin && !askWin.isDestroyed()) askWin.hide();
  const fallbackQ = shot ? '解释这张截图' : '解释这段文字';
  openAnswer({ selection, title, question: question || fallbackQ, quotes: qs, shot });
});

ipcMain.on('answer:long-context', (_e, on) => {
  longContext = !!on;
  console.log('[ctx] long mode', longContext ? 'on (full history)' : 'off (last 3 rounds)');
});

ipcMain.on('answer:followup', (_e, payload) => {
  const obj = payload && typeof payload === 'object' ? payload : { text: payload };
  const text = String(obj.text ?? '').trim();
  const quote = String(obj.quote ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (!text || streaming) return;
  const content = quote
    ? '【我引用了你上面答案里的这一段】\n' + quote + '\n\n【追问】' + text
    : text;
  messages.push({ role: 'user', content });
  if (answerWin && !answerWin.isDestroyed()) sendTo(answerWin, 'answer:start-followup', { text, quote });
  startStream(answerWin);
});

ipcMain.on('answer:push-pet', async (_e, text) => {
  if (!answerWin || answerWin.isDestroyed()) return;
  try {
    await pushPet(toBubbleText(String(text ?? '')));
    sendTo(answerWin, 'answer:pet', { ok: true });
  } catch (e) {
    sendTo(answerWin, 'answer:pet', { ok: false, error: String(e.message || e) });
  }
});

ipcMain.on('answer:copy', (_e, text) => clipboard.writeText(String(text ?? '')));
ipcMain.on('term:add', (_e, p) => {
  const rec = addTerm(p || {});
  console.log('[terms] add', rec ? rec.term : 'FAILED');
  if (termsWin && !termsWin.isDestroyed()) pushTerms(termsWin);
});
ipcMain.on('terms:export', () => {
  const r = exportTerms();
  console.log('[terms] export', JSON.stringify(r));
  if (termsWin && !termsWin.isDestroyed()) sendTo(termsWin, 'terms:exported', r);
});
ipcMain.on('terms:remove', (_e, i) => {
  const list = readTerms().reverse();
  const idx = Number(i);
  if (!(idx >= 0 && idx < list.length)) return;
  list.splice(idx, 1);
  try {
    fs.writeFileSync(TERMS_FILE, list.map((x) => JSON.stringify(x)).join('\n') + '\n');
  } catch (e) {
    console.log('[terms] remove failed', String(e.message || e));
  }
  if (termsWin && !termsWin.isDestroyed()) pushTerms(termsWin);
});
ipcMain.on('terms:close', () => {
  if (termsWin && !termsWin.isDestroyed()) termsWin.hide();
});

// 设置窗：读当前热键 / 修改 / 恢复默认
ipcMain.handle('settings:get', () => ({
  hotkeys: Object.fromEntries(HOTKEYS.map((h) => [h.key, cfg[h.key] || h.def])),
  defaults: Object.fromEntries(HOTKEYS.map((h) => [h.key, h.def])),
}));
ipcMain.handle('settings:set-hotkey', (_e, p) =>
  setHotkey(String((p && p.key) || ''), String((p && p.accel) || ''))
);
ipcMain.handle('settings:reset-hotkeys', () => resetHotkeys());
ipcMain.on('settings:close', () => {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.hide();
});

ipcMain.on('history:close', () => {
  if (historyWin && !historyWin.isDestroyed()) historyWin.hide();
});
ipcMain.on('history:open', (_e, i) => {
  const rec = historyCache[Number(i)];
  if (!rec) return;
  if (historyWin && !historyWin.isDestroyed()) historyWin.hide();
  console.log('[history] open', Number(i));
  showHistory(rec);
});

ipcMain.on('term:explain', async (_e, p) => {
  const term = String((p && p.term) || '').trim().slice(0, 40);
  const ctx = String((p && p.ctx) || '');
  const title = String((p && p.title) || '');
  const win = answerWin && !answerWin.isDestroyed() ? answerWin : null;
  if (!term) {
    if (win) sendTo(win, 'terms:added', { ok: false, error: '没有可存的术语' });
    return;
  }
  try {
    const rec = await explainTerm(term, ctx, title);
    console.log('[terms] explain', rec ? rec.term : 'FAILED');
    if (rec && termsWin && !termsWin.isDestroyed()) pushTerms(termsWin);
    if (win) sendTo(win, 'terms:added', rec ? { ok: true, term: rec.term } : { ok: false, error: '保存失败' });
  } catch (e) {
    console.log('[terms] explain error', String(e.message || e));
    if (win) sendTo(win, 'terms:added', { ok: false, error: String(e.message || e) });
  }
});
async function replaySpeech(text, win) {
  const target = win || answerWin;
  if (!target || target.isDestroyed()) return 0;
  const body = String(text ?? '');
  const chunks = speechChunks(body, 260);
  if (!chunks.length) return 0;
  // 新指令覆盖旧指令：中断在途合成、清空渲染端队列，再从第一段重新读
  bumpSpeech('replay');
  sendTo(target, 'answer:speak-clear', { epoch: speechEpoch });
  console.log('[speak] replay', body.length, 'chars ->', chunks.length, 'chunks');
  const ep = speechEpoch;
  for (const c of chunks) queueSpeech(c, target, ep);
  return chunks.length;
}
ipcMain.on('answer:speak', async (_e, text) => { await replaySpeech(text); });
ipcMain.on('answer:stop-speak', () => {
  bumpSpeech('user stop');
  if (answerWin && !answerWin.isDestroyed()) sendTo(answerWin, 'answer:speak-clear', { epoch: speechEpoch });
});
ipcMain.handle('selection:paste', () => {
  try {
    return String(clipboard.readText() || '').trim().slice(0, 6000);
  } catch {
    return '';
  }
});

ipcMain.on('answer:stop', () => {
  if (!activeReq) return;
  console.log('[stream] stop requested by user');
  bumpSpeech('user stop stream');
  stopStream();
  sendTo(answerWin, 'answer:speak-clear', { epoch: speechEpoch });
  sendTo(answerWin, 'answer:stopped', {});
});

ipcMain.on('answer:close', () => {
  bumpSpeech('close');
  stopStream();
  if (answerWin && !answerWin.isDestroyed()) answerWin.hide();
});

/** 失败重试：沿用 messages 里最后一次提问，重新请求。 */
function retryAnswer() {
  if (activeReq) return false;
  if (!Array.isArray(messages) || !messages.length) return false;
  if (!answerWin || answerWin.isDestroyed()) return false;
  console.log('[retry] model=' + cfg.model);
  sendTo(answerWin, 'answer:retry-start', { model: cfg.model });
  startStream(answerWin);
  return true;
}

ipcMain.on('answer:retry', () => retryAnswer());
ipcMain.on('answer:switch-model', () => {
  const list = Array.isArray(cfg.models) && cfg.models.length ? cfg.models : ['deepseek-flash', 'deepseek-reasoner'];
  const next = list[(Math.max(0, list.indexOf(cfg.model)) + 1) % list.length];
  setModel(next);
  retryAnswer();
});

/** 已固定的答案窗口（可开多个，后续提问不会顶掉它们）。 */
let pins = [];

/** 把一份答案钉到独立只读窗口：复制/关闭可用，不再追问、不再朗读。 */
function createPinWindow(data) {
  const d = data || {};
  const answer = String(d.answer || '');
  if (!answer.trim()) return null;
  const win = new BrowserWindow({
    width: 560,
    height: 660,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: false,
    show: false,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  pins.push(win);
  win.on('closed', () => {
    pins = pins.filter((x) => x !== win);
  });
  win.loadFile(path.join(ROOT, 'renderer', 'answer.html'), { query: { pin: '1' } });
  win.webContents.once('did-finish-load', () => {
    sendTo(win, 'answer:begin', { selection: String(d.selection || ''), title: String(d.title || '') });
    sendTo(win, 'answer:done', answer);
  });
  win.once('ready-to-show', () => {
    win.show();
    win.setAlwaysOnTop(true, 'screen-saver');
  });
  const c = lastCursor && lastCursor.x ? lastCursor : screen.getCursorScreenPoint();
  placeNearCursor(win, c);
  if (pins.length > 1) {
    const [x, y] = win.getPosition();
    win.setPosition(x + 24 * (pins.length - 1), y + 24 * (pins.length - 1));
  }
  return win;
}

ipcMain.on('answer:pin', (_e, d) => {
  const w = createPinWindow(d);
  if (w) console.log('[pin] created');
});
ipcMain.on('pin:close', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w && pins.includes(w)) w.close();
});
ipcMain.on('ask:close', () => askWin && !askWin.isDestroyed() && askWin.hide());
ipcMain.on('answer:height', (_e, height) => {
  if (!answerWin || answerWin.isDestroyed()) return;
  const display = screen.getDisplayNearestPoint(answerWin.getBounds().x ? { x: answerWin.getBounds().x, y: answerWin.getBounds().y } : lastCursor);
  const maxH = Math.floor(display.workArea.height * 0.72);
  const h = Math.max(260, Math.min(maxH, Math.round(Number(height) || 420)));
  const [w] = answerWin.getSize();
  const [x, y] = answerWin.getPosition();
  answerWin.setBounds({ x, y: Math.min(y, display.workArea.y + display.workArea.height - h - 8), width: w, height: h });
});

/* ------------------------------- 启动 ------------------------------- */

/** 打开回答窗：若在等文档背景，最多等 2.5s 再组消息，避免拖太久也尽量带上语境。 */
async function openAnswer({ selection, title, question, quotes: qs, shot }) {
  if (!answerWin || answerWin.isDestroyed()) answerWin = createAnswerWindow();
  longContext = false;
  const q = question || '解释这段文字';
  const qlist = Array.isArray(qs) && qs.length ? qs : selection ? [{ text: selection, title }] : [];
  curMeta = { selection: selection || '', title: title || '', question: q, quotes: qlist.map((x) => ({ text: String(x.text || '').slice(0, 300), title: x.title || '' })), model: cfg.model };
  // 截图题只看图，绝不带上一轮残留的整篇文档背景（既跑题，也容易触发接口审核）
  const doc = shot ? null : docTask ? await Promise.race([docTask, sleep(2500).then(() => null)]) : null;
  docTask = null;
  if (doc) console.log('[doc] using', doc.len, 'chars via', doc.source);
  let first = composeFirstMessage(selection, title, q, doc, qlist);
  if (shot) first += '\n【附图】上面这张截图是用户从屏幕上截取的区域，请结合图中内容回答。';
  messages = [
    { role: 'system', content: cfg.systemPrompt },
    {
      role: 'user',
      content: shot
        ? [
            { type: 'text', text: first },
            { type: 'image_url', image_url: { url: shot.dataUrl } },
          ]
        : first,
    },
  ];

  const show = () => {
    placeNearCursor(answerWin, lastCursor);
    answerWin.show();
    sendTo(answerWin, 'answer:begin', { selection, title, question: q, shot });
    startStream(answerWin);
  };
  if (answerWin.webContents.isLoading()) answerWin.webContents.once('did-finish-load', show);
  else show();
}

/* ------------------------------- 术语本 ------------------------------- */
const TERMS_FILE = path.join(ROOT, 'terms.jsonl');
let termsWin = null;
let historyWin = null;
let settingsWin = null;

/** 读全部术语（新→旧）。坏行直接跳过，不让术语本把主流程拖死。 */
function readTermsRaw() {
  try {
    return fs
      .readFileSync(TERMS_FILE, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter((x) => x && x.term);
  } catch {
    return [];
  }
}

/** 术语归一化键：去空白、忽略大小写，用来判重。 */
function termKey(t) {
  return String(t || '').replace(/\s+/g, '').toLowerCase();
}

/** 启动时压缩术语文件：同名只保留最新一条（后写的定义覆盖先写的）。返回删除条数。 */
function compactTerms() {
  const rows = readTermsRaw();
  if (rows.length < 2) return 0;
  const seen = new Set();
  const kept = [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i];
    const k = termKey(r.term);
    if (seen.has(k)) continue;
    seen.add(k);
    kept.push(r);
  }
  const dropped = rows.length - kept.length;
  if (!dropped) return 0;
  kept.reverse();
  try {
    fs.writeFileSync(TERMS_FILE, kept.map((x) => JSON.stringify(x)).join('\n') + '\n');
    console.log('[terms] compacted', dropped, 'duplicates, kept', kept.length);
  } catch (e) {
    console.log('[terms] compact failed', String(e.message || e));
    return 0;
  }
  return dropped;
}

function readTerms() {
  return readTermsRaw().reverse();
}

/** 存一条术语：同名（忽略空白/大小写）视为同一条，新定义覆盖旧定义；返回落盘记录。 */
function addTerm({ term, def, ctx, title } = {}) {
  const t = String(term || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!t) return null;
  const rec = {
    term: t,
    def: String(def || '').replace(/\s+/g, ' ').trim().slice(0, 400),
    ctx: String(ctx || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    title: String(title || '').slice(0, 80),
    t: Date.now(),
  };
  const rows = readTermsRaw();
  const k = termKey(t);
  const at = rows.findIndex((x) => termKey(x.term) === k);
  try {
    if (at >= 0) {
      const old = rows[at];
      rows[at] = {
        ...old,
        term: t,
        def: rec.def || old.def || '',
        ctx: rec.ctx || old.ctx || '',
        title: rec.title || old.title || '',
        t: rec.t,
      };
      fs.writeFileSync(TERMS_FILE, rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
      console.log('[terms] updated existing', t);
      return rows[at];
    }
    fs.appendFileSync(TERMS_FILE, JSON.stringify(rec) + '\n');
  } catch (e) {
    console.log('[terms] write failed', String(e.message || e));
    return null;
  }
  return rec;
}

/** 导出 Markdown 到应用目录，返回 {ok, path, count}。 */
function exportTerms() {
  const list = readTerms();
  if (!list.length) return { ok: false, error: '术语本还是空的' };
  const lines = ['# 术语本', '', `导出时间：${new Date().toLocaleString('zh-CN')}　共 ${list.length} 条`, ''];
  for (const r of list) {
    lines.push(`## ${r.term}`, '', r.def || '（无定义）', '');
    if (r.ctx) lines.push(`> 出处：${r.ctx}${r.title ? '　· ' + r.title : ''}`, '');
  }
  const out = path.join(ROOT, '术语本.md');
  try {
    fs.writeFileSync(out, lines.join('\n'));
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
  return { ok: true, path: out, count: list.length };
}

function createTermsWindow() {
  const w = new BrowserWindow({
    width: 620,
    height: 560,
    minWidth: 420,
    minHeight: 320,
    frame: false,
    backgroundColor: '#15171c',
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  w.loadFile(path.join(ROOT, 'renderer', 'terms.html'));
  w.on('closed', () => {
    termsWin = null;
  });
  return w;
}

function pushTerms(win) {
  sendTo(win, 'terms:data', readTerms());
}

function openTermsWindow() {
  if (!termsWin || termsWin.isDestroyed()) termsWin = createTermsWindow();
  const show = () => {
    pushTerms(termsWin);
    placeNearCursor(termsWin, lastCursor);
    termsWin.show();
    termsWin.focus();
  };
  if (termsWin.webContents.isLoading()) termsWin.webContents.once('did-finish-load', show);
  else show();
}

let historyCache = [];

function createHistoryWindow() {
  const w = new BrowserWindow({
    width: 620,
    height: 560,
    minWidth: 420,
    minHeight: 320,
    frame: false,
    backgroundColor: '#15171c',
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  w.loadFile(path.join(ROOT, 'renderer', 'history.html'));
  w.on('closed', () => {
    historyWin = null;
    historyCache = [];
  });
  return w;
}

function pushHistory(win) {
  historyCache = readHistory(200);
  sendTo(
    win,
    'history:data',
    historyCache.map((r, i) => ({
      i,
      t: r.t || 0,
      question: String(r.question || ''),
      selection: String(r.selection || ''),
      title: String(r.title || ''),
      answerLen: String(r.answer || '').length,
    }))
  );
}

function openHistoryWindow() {
  if (!historyWin || historyWin.isDestroyed()) historyWin = createHistoryWindow();
  const win = historyWin;
  const show = () => {
    pushHistory(win);
    placeNearCursor(win, lastCursor);
    win.show();
    win.focus();
  };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', show);
  else show();
}

/** 让模型给术语写一句话定义，再入库；返回记录或 null。 */
async function explainTerm(term, ctx, title) {
  const sys =
    '你是术语解释助手。用一到两句话（不超过 80 字）解释给定术语在当前段落里的具体含义，只讲这一处语境，不要展开、不要客套、不要重复术语本身。';
  const user = `【术语】${term}\n【所在段落】${String(ctx || '').slice(0, 600)}\n【文档】${title || ''}`;
  const def = await chatOnce([
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ]);
  return addTerm({ term, def, ctx, title });
}

/** 托盘菜单：含「最近记录」子菜单（最多 14 条） */
/** 把当前模型记到配置，并重建托盘菜单（radio 勾选随之更新）。 */
function setModel(name) {
  const m = String(name || '').trim();
  if (!m || m === cfg.model) return;
  cfg.model = m;
  saveConfig();
  console.log('[model] switched to', m);
  if (tray) tray.setContextMenu(trayMenu());
}

function modelItems() {
  const list = Array.isArray(cfg.models) && cfg.models.length ? cfg.models : ['deepseek-flash', 'deepseek-reasoner'];
  return list.map((m) => ({ label: m, type: 'radio', checked: cfg.model === m, click: () => setModel(m) }));
}

// ---- 热键：可配置，改动后立即重注册 ----
const HOTKEYS = [
  { key: 'hotkey', def: 'Alt+Shift+D', fn: () => onHotkey() },
  { key: 'quickHotkey', def: 'Alt+Shift+E', fn: () => onQuickExplain() },
  { key: 'shotHotkey', def: 'Ctrl+Alt+S', fn: () => showShotOverlay() },
];

/** 全部热键重新注册一遍；返回失败列表（不抛出）。 */
function registerHotkeys() {
  const failed = [];
  for (const h of HOTKEYS) {
    const accel = cfg[h.key] || h.def;
    try {
      if (!globalShortcut.register(accel, h.fn)) failed.push({ key: h.key, accel, error: '可能被其他程序占用' });
    } catch (e) {
      failed.push({ key: h.key, accel, error: String((e && e.message) || e) });
    }
  }
  return failed;
}

function refreshTray() {
  try {
    if (tray) tray.setContextMenu(trayMenu());
  } catch (e) {
    console.log('[settings] refresh tray failed:', e.message);
  }
}

/**
 * 试注册一个新热键：先全部注销，注册失败则回滚旧值并恢复。
 * 返回 { ok, hotkey } 或 { ok:false, error }。
 */
function setHotkey(key, accel) {
  const item = HOTKEYS.find((h) => h.key === key);
  if (!item) return { ok: false, error: '未知的热键项' };
  const next = String(accel || '').trim();
  if (!next) return { ok: false, error: '热键不能为空' };
  const clash = HOTKEYS.find((h) => h.key !== key && (cfg[h.key] || h.def) === next);
  if (clash) return { ok: false, error: '和另一个热键重复了' };
  const prev = cfg[key] || item.def;
  globalShortcut.unregisterAll();
  cfg[key] = next;
  const bad = registerHotkeys().find((f) => f.key === key);
  if (bad) {
    cfg[key] = prev;
    globalShortcut.unregisterAll();
    registerHotkeys();
    return { ok: false, error: '注册失败：' + bad.error };
  }
  saveConfig();
  refreshTray();
  console.log('[settings] hotkey', key, '->', next);
  return { ok: true, hotkey: next };
}

function resetHotkeys() {
  for (const h of HOTKEYS) cfg[h.key] = h.def;
  globalShortcut.unregisterAll();
  const failed = registerHotkeys();
  saveConfig();
  refreshTray();
  console.log('[settings] hotkeys reset', JSON.stringify(failed));
  return { ok: failed.length === 0, failed };
}

function createSettingsWindow() {
  const win = new BrowserWindow({
    width: 470,
    height: 332,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    show: false,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(ROOT, 'renderer', 'settings.html'));
  win.once('ready-to-show', () => win.setAlwaysOnTop(true, 'screen-saver'));
  win.on('closed', () => {
    settingsWin = null;
  });
  return win;
}

function openSettingsWindow() {
  if (!settingsWin || settingsWin.isDestroyed()) settingsWin = createSettingsWindow();
  const win = settingsWin;
  const show = () => {
    placeNearCursor(win, lastCursor || screen.getCursorScreenPoint());
    win.show();
    win.focus();
  };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', show);
  else show();
}

function trayMenu() {
  const hist = readHistory(14);
  const histItems = hist.length
    ? hist.map((r) => ({
        label:
          new Date(r.t || Date.now()).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) +
          '  ' +
          String(r.question || r.selection || '').replace(/\s+/g, ' ').slice(0, 22),
        click: () => showHistory(r),
      }))
    : [{ label: '（还没有记录）', enabled: false }];
  return Menu.buildFromTemplate([
    { label: `划词提问  ${cfg.hotkey}`, click: () => onHotkey() },
    { label: `快速解释  ${cfg.quickHotkey}`, click: () => onQuickExplain() },
    { label: `截图提问  ${cfg.shotHotkey}`, click: () => showShotOverlay() },
    { label: '热键设置…', click: openSettingsWindow },
    { type: 'separator' },
    { label: '最近记录', submenu: histItems },
    { label: '术语本', click: openTermsWindow },
    { label: '搜索记录…', click: openHistoryWindow },
    { label: '模型', submenu: modelItems() },
    { type: 'separator' },
    {
      label: '测试桌宠气泡',
      click: async () => {
        try {
          await pushPet('气泡通道正常：这句是我从托盘菜单发出来的。');
        } catch (e) {
          console.error(e);
        }
      },
    },
    { label: '打开配置目录', click: () => shell.openPath(ROOT) },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]);
}

function createTray() {
  let icon = nativeImage.createFromPath(path.join(ROOT, 'assets', 'icon.png'));
  if (icon.isEmpty()) icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('划词提问 · ' + cfg.hotkey);
  tray.setContextMenu(trayMenu());
  tray.on('double-click', () => onHotkey());
}

/* ------------------------------ 自检 ------------------------------ */

/** 非流式一次性调用，仅用于 --selftest。 */
function chatOnce(msgs) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model: cfg.model,
      messages: msgs,
      temperature: cfg.temperature,
      max_tokens: cfg.maxTokens,
      stream: false,
    });
    const req = https.request(
      {
        hostname: new URL(cfg.apiBase).hostname,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (b += d));
        res.on('end', () => {
          try {
            const j = JSON.parse(b);
            const c = j.choices?.[0]?.message?.content;
            if (c) resolve(c);
            else reject(new Error(String(b).slice(0, 400)));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/** 不开窗口的整链路自检：模型 → 气泡文本裁剪 → 推送桌宠。 */
async function runSelftest() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--selftest');
  const sample = args[idx + 1] || '机会成本是指为了得到某种东西而所要放弃另一些东西的最大价值。';
  console.log('[selftest] key:', cfg.apiKey ? 'found(' + cfg.apiKey.length + ')' : 'MISSING');
  messages = [
    { role: 'system', content: cfg.systemPrompt },
    { role: 'user', content: composeFirstMessage(sample, 'selftest 窗口', '解释这段文字') },
  ];
  const answer = await chatOnce(messages);
  console.log('[selftest] answer chars:', answer.length, '| head:', answer.slice(0, 100).replace(/\n/g, ' '));
  const bubble = toBubbleText(answer);
  const r = await pushPet(bubble);
  const sp = await speakAnswer(speechText(answer)).catch((e) => ({ ok: false, error: String(e.message || e) }));
  console.log('[selftest] speak ->', sp.ok ? `${sp.mime} ~${Math.round((sp.data.length * 3) / 4 / 1024)}KB` : 'FAIL ' + sp.error);
}

/* ------------------------------ UI 自检 ------------------------------ */

/** 截图自检：把两个窗口渲染并落盘，用来检查布局和渲染脚本有没有报错。 */
/** 自检：从 history.jsonl 取最近一条，走 showHistory 回看并截图 */
async function runHistTest() {
  const rec = readHistory(1)[0];
  if (!rec) {
    console.log('[histtest] no records');
    process.exitCode = 1;
    return;
  }
  showHistory(rec);
  await sleep(1800);
  const shot = await answerWin.webContents.capturePage();
  fs.writeFileSync(path.join(ROOT, 'shot-history.png'), shot.toPNG());
  const size = fs.statSync(path.join(ROOT, 'shot-history.png')).size;
  console.log('[histtest] ok bytes=' + size + ' answer=' + String(rec.answer || '').length, 'q=' + rec.question);
}

async function runTermsTest() {
  const rec = await explainTerm(
    '机会成本',
    '机会成本不是会计意义上的支出，而是你为了选择 A 而放弃的 B 中价值最高的那个。',
    '经济学讲义.docx'
  );
  console.log('[termstest] add', JSON.stringify(rec));
  if (!rec) throw new Error('explainTerm returned null');
  const ex = exportTerms();
  console.log('[termstest] export', JSON.stringify(ex));
  if (!ex.ok) throw new Error('export failed');
  if (!termsWin || termsWin.isDestroyed()) termsWin = createTermsWindow();
  await new Promise((r) => (termsWin.webContents.isLoading() ? termsWin.webContents.once('did-finish-load', r) : r()));
  pushTerms(termsWin);
  placeNearCursor(termsWin, lastCursor);
  termsWin.show();
  await sleep(700);
  const img = await termsWin.capturePage();
  fs.writeFileSync(path.join(ROOT, 'shot-terms.png'), img.toPNG());
  console.log('[termstest] shot written', JSON.stringify(img.getSize()));
}

async function runSpeechTest() {
  return new Promise(async (resolve) => {
    answerWin = createAnswerWindow();
    answerWin.webContents.on('console-message', (_e, level, msg) => console.log('[r:' + level + ']', msg));
    await new Promise((r) => answerWin.webContents.once('did-finish-load', r));
    const sample = ('朗读覆盖测试：第一段讲的是机会成本，第二段讲的是边际效用，第三段讲的是需求曲线向下倾斜的根本原因。').repeat(3).slice(0, 120);
    sendTo(answerWin, 'answer:begin', { selection: '自检', title: 'speechtest' });
    sendTo(answerWin, 'answer:done', sample);
    // 长文分块覆盖：不能丢字
    const long = sample.repeat(8);
    const chunks = speechChunks(long, 260);
    const covered = chunks.join('').replace(/\s/g, '');
    const want = speechText(long, 8000).replace(/\s/g, '');
    console.log('[speechtest] chunks', chunks.length, 'max', Math.max(...chunks.map((c) => c.length)), 'coverage', covered.length + '/' + want.length, 'ok=' + (covered.length >= want.length - 2));

    const first = await replaySpeech(sample);
    const ep1 = speechEpoch;
    console.log('[speechtest] first replay chunks', first, 'epoch', ep1);
    await sleep(250);
    await replaySpeech(sample.slice(0, 40));
    console.log('[speechtest] second replay epoch', ep1, '->', speechEpoch, 'superseded=' + (speechEpoch > ep1));
    await sleep(6000);
    bumpSpeech('test stop');
    const stopEpoch = speechEpoch;
    console.log('[speechtest] stop at epoch', stopEpoch, 'audioSent', audioSent);
    await sleep(2000);
    console.log('[speechtest] final audioSent', audioSent, 'epoch', speechEpoch, 'stable=' + (speechEpoch === stopEpoch));
    resolve();
  });
}

async function runShotTest() {
  askWin = createAskWindow();
  answerWin = createAnswerWindow();
  await sleep(900);
  const shot = await captureRect({ x: 200, y: 200, w: 500, h: 300 });
  console.log('[shottest] capture', shot ? `${shot.w}x${shot.h} ${Math.round(shot.dataUrl.length / 1024)}KB` : 'FAIL');
  if (!shot) {
    app.quit();
    return;
  }
  pendingShot = shot;
  openAskWithShot(shot);
  await sleep(1400);
  fs.writeFileSync(path.join(ROOT, 'shot-shotask.png'), (await askWin.webContents.capturePage()).toPNG());
  openAnswer({ selection: '', title: `截图 ${shot.w}×${shot.h}`, question: '解释这张截图', quotes: [], shot });
  await sleep(9000);
  fs.writeFileSync(path.join(ROOT, 'shot-shotans.png'), (await answerWin.webContents.capturePage()).toPNG());
  console.log('[shottest] shots written');
  app.quit();
}

/** --retrytest：出错界面的「重试 / 换模型重试」按钮链路。 */
async function runRetryTest() {
  const origModel = cfg.model;
  const realStream = startStream;
  let calls = 0;
  startStream = () => {
    calls += 1;
    console.log('[retrytest] startStream called', calls, 'model=' + cfg.model);
  };
  messages = [{ role: 'user', content: 'retrytest' }];
  if (!answerWin || answerWin.isDestroyed()) answerWin = createAnswerWindow();
  if (answerWin.webContents.isLoading()) {
    await new Promise((res) => answerWin.webContents.once('did-finish-load', res));
  }
  sendTo(answerWin, 'answer:begin', { selection: '测试选区', title: 'retrytest' });
  sendTo(answerWin, 'answer:error', '模拟网络错误');
  await sleep(700);
  const ui = await answerWin.webContents.executeJavaScript(
    '(() => ({ retry: !!document.getElementById("retry"), sw: !!document.getElementById("switchModel"), status: document.getElementById("status").textContent }))()'
  );
  console.log('[retrytest] ui', JSON.stringify(ui));
  await answerWin.webContents.executeJavaScript('document.getElementById("retry").click()');
  await sleep(400);
  const st1 = await answerWin.webContents.executeJavaScript('document.getElementById("status").textContent');
  sendTo(answerWin, 'answer:error', '模拟网络错误 2');
  await sleep(500);
  await answerWin.webContents.executeJavaScript('document.getElementById("switchModel").click()');
  await sleep(500);
  const st2 = await answerWin.webContents.executeJavaScript('document.getElementById("status").textContent');
  const switched = cfg.model !== origModel;
  console.log('[retrytest] calls=' + calls, 'st1=' + JSON.stringify(st1), 'st2=' + JSON.stringify(st2), 'switched=' + switched, 'model=' + cfg.model);
  setModel(origModel);
  startStream = realStream;
  const ok = ui.retry && ui.sw && calls === 2 && switched && /重试中/.test(st1) && /重试中/.test(st2);
  console.log('[retrytest]', ok ? 'OK' : 'FAIL');
  if (!ok) process.exitCode = 1;
  if (answerWin && !answerWin.isDestroyed()) answerWin.hide();
  app.quit();
}

/** --pintest：把答案钉到独立窗口后，主答案窗/固定窗的状态。 */
async function runPinTest() {
  if (!answerWin || answerWin.isDestroyed()) answerWin = createAnswerWindow();
  if (answerWin.webContents.isLoading()) {
    await new Promise((res) => answerWin.webContents.once('did-finish-load', res));
  }
  const sample = '钉住测试：把这份答案固定后，即使再问新问题也不会被顶掉。';
  sendTo(answerWin, 'answer:begin', { selection: '钉住测试选区', title: '钉住测试' });
  sendTo(answerWin, 'answer:done', sample);
  await sleep(500);
  const hasBtn = await answerWin.webContents.executeJavaScript('!!document.getElementById("pin")');
  await answerWin.webContents.executeJavaScript('document.getElementById("pin").click()');
  await sleep(1200);
  const pin = pins[0];
  let txt = '';
  let foot = '';
  let label = '';
  let status = '';
  if (pin) {
    txt = await pin.webContents.executeJavaScript('document.getElementById("md").textContent');
    foot = await pin.webContents.executeJavaScript('getComputedStyle(document.querySelector(".foot")).display');
    label = await pin.webContents.executeJavaScript('document.querySelector(".label").textContent');
    status = await pin.webContents.executeJavaScript('document.getElementById("status").textContent');
  }
  const open = pins.length;
  if (pin) await pin.webContents.executeJavaScript('window.api.pinClose()');
  await sleep(500);
  const afterClose = pins.length;
  const ok =
    hasBtn && open === 1 && afterClose === 0 && txt.indexOf('也不会被顶掉') >= 0 && foot === 'none' && label === '已固定' && status === '已固定';
  console.log('[pintest] btn=' + hasBtn, 'open=' + open, 'afterClose=' + afterClose, 'label=' + JSON.stringify(label), 'status=' + JSON.stringify(status), 'foot=' + foot, 'len=' + txt.length);
  console.log('[pintest]', ok ? 'OK' : 'FAIL');
  if (!ok) process.exitCode = 1;
  app.quit();
}

/** --followtest：选中答案里的句子后追问，应带引用进入消息。 */
async function runFollowTest() {
  const realStream = startStream;
  let calls = 0;
  startStream = () => {
    calls += 1;
  };
  if (!answerWin || answerWin.isDestroyed()) answerWin = createAnswerWindow();
  if (answerWin.webContents.isLoading()) {
    await new Promise((res) => answerWin.webContents.once('did-finish-load', res));
  }
  messages = [];
  const sample = '机会成本是放弃的最高价值。边际成本是每多一单位增加的成本。';
  sendTo(answerWin, 'answer:begin', { selection: '经济学', title: 'followtest' });
  sendTo(answerWin, 'answer:done', sample);
  await sleep(400);
  const picked = await answerWin.webContents.executeJavaScript(`(() => {
    const md = document.getElementById('md');
    const walker = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
    const t = walker.nextNode();
    if (!t) return 'no-text';
    const r = document.createRange();
    r.setStart(t, 0);
    r.setEnd(t, Math.min(6, t.textContent.length));
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    document.dispatchEvent(new Event('selectionchange'));
    return t.textContent.slice(0, 6);
  })()`);
  await sleep(300);
  const chip = await answerWin.webContents.executeJavaScript(
    '(() => ({ on: document.getElementById("qref").classList.contains("on"), text: document.getElementById("qt").textContent }))()'
  );
  await answerWin.webContents.executeJavaScript(
    '(() => { document.getElementById("f").value = "这句在本文里是什么意思"; document.getElementById("send").click(); })()'
  );
  await sleep(500);
  const last = messages.length ? String(messages[messages.length - 1].content) : '';
  const chipAfter = await answerWin.webContents.executeJavaScript('document.getElementById("qref").classList.contains("on")');
  const ok =
    chip.on === true &&
    chip.text.indexOf('机会成本') >= 0 &&
    calls === 1 &&
    last.indexOf('【我引用了你上面答案里的这一段】') >= 0 &&
    last.indexOf('机会成本') >= 0 &&
    last.indexOf('【追问】这句在本文里是什么意思') >= 0 &&
    chipAfter === false;
  console.log('[followtest] picked=' + JSON.stringify(picked), 'chip=' + JSON.stringify(chip), 'calls=' + calls, 'chipAfter=' + chipAfter);
  console.log('[followtest] last=' + JSON.stringify(last.slice(0, 100)));
  console.log('[followtest]', ok ? 'OK' : 'FAIL');
  if (!ok) process.exitCode = 1;
  startStream = realStream;
  app.quit();
}

/** --audiotest：不依赖桌宠，用一段静音 WAV 验证“预取元素 + 顺序播放”。 */
async function runAudioTest() {
  if (!answerWin || answerWin.isDestroyed()) answerWin = createAnswerWindow();
  if (answerWin.webContents.isLoading()) {
    await new Promise((res) => answerWin.webContents.once('did-finish-load', res));
  }
  const logs = [];
  answerWin.webContents.on('console-message', (_e, _level, msg) => logs.push(String(msg)));
  sendTo(answerWin, 'answer:begin', { selection: 'audiotest', title: 'audiotest' });
  const n = 16000; // 1 秒 16k 单声道静音
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  const data = buf.toString('base64');
  sendTo(answerWin, 'answer:audio', { ok: true, mime: 'audio/wav', data, epoch: 0 });
  await sleep(400);
  const first = await answerWin.webContents.executeJavaScript('document.getElementById("spk").textContent');
  sendTo(answerWin, 'answer:audio', { ok: true, mime: 'audio/wav', data, epoch: 0 });
  await sleep(1500);
  const prefetched = logs.some((l) => l.indexOf('[audio] prefetch') >= 0);
  const plays = logs.filter((l) => l.indexOf('[audio] playing') >= 0);
  const queued = logs.some((l) => l.indexOf('[audio] prefetch') >= 0 && l.indexOf('q=1') >= 0);
  const ok = first === '⏹' && prefetched && plays.length >= 2 && queued;
  console.log('[audiotest] first=' + JSON.stringify(first), 'plays=' + plays.length, 'queued=' + queued);
  console.log('[audiotest] logs=' + JSON.stringify(plays.slice(0, 3)));
  console.log('[audiotest]', ok ? 'OK' : 'FAIL');
  if (!ok) process.exitCode = 1;
  app.quit();
}

async function runPdfTest(hwndArg) {
  const hwnd = Number(hwndArg) || 0;
  const title = 'pdf-test.pdf - probe';
  const t0 = Date.now();
  const doc = await captureDocument(hwnd, title);
  console.log('[pdftest]', JSON.stringify(doc ? { source: doc.source, len: doc.len, pages: doc.pages, file: doc.file, head: doc.text.slice(0, 80) } : null), (Date.now() - t0) + 'ms');
  const ok = !!(doc && /Opportunity cost/.test(doc.text));
  console.log('[pdftest]', ok ? 'OK' : 'FAIL');
  if (!ok) process.exitCode = 1;
  app.quit();
}

async function runSettingsTest() {
  const orig = { hotkey: cfg.hotkey, quickHotkey: cfg.quickHotkey, shotHotkey: cfg.shotHotkey };
  openSettingsWindow();
  await sleep(1600);
  let shot = null;
  try {
    shot = await settingsWin.webContents.capturePage();
    fs.writeFileSync(path.join(ROOT, 'shot-settings.png'), shot.toPNG());
  } catch (e) {
    console.log('[settingstest] screenshot failed:', e.message);
  }
  let a = null;
  for (const cand of ['Ctrl+Alt+9', 'Ctrl+Alt+8', 'Ctrl+Alt+7']) {
    if (globalShortcut.isRegistered(cand)) continue;
    a = setHotkey('hotkey', cand);
    if (a.ok) break;
  }
  const reg = !!(a && a.ok && globalShortcut.isRegistered(a.hotkey));
  const dup = a && a.ok ? setHotkey('quickHotkey', a.hotkey) : { ok: true, error: 'no candidate' };
  const b = resetHotkeys();
  const reg2 =
    globalShortcut.isRegistered(cfg.hotkey) &&
    globalShortcut.isRegistered(cfg.quickHotkey) &&
    globalShortcut.isRegistered(cfg.shotHotkey);
  // 还原用户原有配置（默认值通常与 orig 相同，但不假设）
  for (const k of Object.keys(orig)) cfg[k] = orig[k];
  globalShortcut.unregisterAll();
  registerHotkeys();
  saveConfig();
  let ui = '{}';
  try {
    ui = await settingsWin.webContents.executeJavaScript(
      "JSON.stringify({ rows: [...document.querySelectorAll('.key')].map((b) => b.textContent), msg: document.getElementById('msg').textContent })"
    );
  } catch (e) {
    console.log('[settingstest] ui probe failed:', e.message);
  }
  console.log('[settingstest]', JSON.stringify({ a, reg, dup, b, reg2, ui }));
  const uiOk = /Alt \+ Shift \+ D/.test(ui) && /Ctrl \+ Alt \+ S/.test(ui);
  const ok = !!(a && a.ok && reg && dup && !dup.ok && b && reg2 && uiOk);
  console.log('[settingstest]', ok ? 'OK' : 'FAIL');
  if (!ok) process.exitCode = 1;
  app.quit();
}

async function runSearchTest() {
  const tBack = fs.existsSync(TERMS_FILE) ? fs.readFileSync(TERMS_FILE) : null;
  const hBack = fs.existsSync(HISTORY_FILE) ? fs.readFileSync(HISTORY_FILE) : null;
  let ok = false;
  try {
    addTerm({ term: '测试术语Alpha', def: '定义一' });
    addTerm({ term: '测试术语Alpha', def: '定义二' });
    const mine = readTerms().filter((r) => r.term === '测试术语Alpha');
    const upsert = mine.length === 1 && /定义二/.test(mine[0].def || '');
    fs.appendFileSync(
      TERMS_FILE,
      JSON.stringify({ term: '测试术语Alpha', def: '旧定义', t: Date.now() - 1000 }) + '\n'
    );
    const dropped = compactTerms();
    const afterCompact = readTerms().filter((r) => r.term === '测试术语Alpha');
    const compactOk = dropped >= 1 && afterCompact.length === 1;
    appendHistory({
      t: Date.now(),
      question: '唯一搜索词 Alpha',
      selection: '测试原文 Beta',
      title: 'searchtest',
      answer: '答案内容 Gamma',
    });
    openHistoryWindow();
    await sleep(900);
    const hUi = await historyWin.webContents.executeJavaScript(`(() => {
      const q = document.getElementById('q');
      const pick = (v) => { q.value = v; q.dispatchEvent(new Event('input')); return document.querySelectorAll('.row').length; };
      const n1 = pick('Alpha');
      const n0 = pick('不存在的词');
      return JSON.stringify({ n1, n0, total: document.getElementById('n').textContent });
    })()`);
    openTermsWindow();
    await sleep(900);
    const tUi = await termsWin.webContents.executeJavaScript(`(() => {
      const q = document.getElementById('q');
      q.value = '旧定义'; q.dispatchEvent(new Event('input'));
      return JSON.stringify({ rows: document.querySelectorAll('.row').length, n: document.getElementById('n').textContent });
    })()`);
    console.log('[searchtest]', JSON.stringify({ upsert, compactOk, dropped, hUi, tUi }));
    const h = JSON.parse(hUi);
    const t = JSON.parse(tUi);
    ok = upsert && compactOk && h.n1 >= 1 && h.n0 === 0 && t.rows === 1;
  } catch (e) {
    console.log('[searchtest] error', String((e && e.message) || e));
  } finally {
    try {
      if (tBack) fs.writeFileSync(TERMS_FILE, tBack);
      else if (fs.existsSync(TERMS_FILE)) fs.unlinkSync(TERMS_FILE);
    } catch {}
    try {
      if (hBack) fs.writeFileSync(HISTORY_FILE, hBack);
      else if (fs.existsSync(HISTORY_FILE)) fs.unlinkSync(HISTORY_FILE);
    } catch {}
  }
  console.log('[searchtest]', ok ? 'OK' : 'FAIL');
  if (!ok) process.exitCode = 1;
  app.quit();
}

async function runUITest() {
  const { once } = require('node:events');
  const sample = '机会成本是指为了得到某种东西而所要放弃另一些东西的最大价值：它只计算被放弃项中价值最大的那一个，而不是把所有放弃项相加。';
  askWin = createAskWindow();
  answerWin = createAnswerWindow();
  for (const w of [askWin, answerWin]) {
    w.webContents.on('console-message', (_e, level, msg) => console.log(`[renderer:${level}] ${msg}`));
  }
  await Promise.all([once(askWin.webContents, 'did-finish-load'), once(answerWin.webContents, 'did-finish-load')]);
  askWin.show();
  askWin.webContents.send('ask:context', { selection: sample, title: '机会成本.docx — Word' });
  askWin.webContents.send('ask:quote', {
    quotes: [
      { text: sample, title: '机会成本.docx — Word' },
      { text: '第二段引用：沉没成本不是成本，已经发生的支出不应影响当前决策。', title: '机会成本.docx — Word' },
    ],
  });
  await sleep(900);
  await askWin.webContents.executeJavaScript("document.body.style.background='#232830'");
  await sleep(150);
  fs.writeFileSync(path.join(ROOT, 'shot-ask.png'), (await askWin.webContents.capturePage()).toPNG());

  const done = new Promise((resolve) => {
    streamDoneHook = resolve;
    setTimeout(() => resolve('timeout'), 90000);
  });
  ipcMain.emit('ask:submit', {}, { question: '解释这段文字', selection: sample, title: '机会成本.docx — Word' });
  await sleep(800);
  answerWin.show();
  const result = await done;
  await sleep(900);
  await answerWin.webContents.executeJavaScript("document.body.style.background='#232830'");
  await sleep(150);
  fs.writeFileSync(path.join(ROOT, 'shot-answer.png'), (await answerWin.webContents.capturePage()).toPNG());
  console.log('[uitest] result:', result, '| shots written');
}

/**
 * 实机自检：真正 show 两个窗口在固定位置，跑一次真实流式回答，然后停留 30 秒，
 * 方便外部用 Win32 命中测试确认窗口确实显示在屏幕上（截图抓不到透明 Electron 窗口）。
 */
// LaTeX 渲染自检用的样例答案（不联网、不调模型）
const MATH_SAMPLE = [
  '## 方差与标准差',
  '',
  '方差衡量一组数据偏离均值的程度，公式是',
  '',
  '$$\\sigma^2 = \\frac{1}{n}\\sum_{i=1}^{n}(x_i - \\mu)^2$$',
  '',
  '其中 $\\mu$ 是均值，$n$ 是样本数。标准差 $\\sigma = \\sqrt{\\sigma^2}$。',
  '',
  '行内示例：$E = mc^2$，$\\Delta x \\times \\Delta p \\geq \\hbar/2$。',
  '',
  '- 列表里的公式 $a^2 + b^2 = c^2$',
  '- 复杂环境降级：$\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}$',
  '',
  '```js',
  '// 代码块里的 $ 不该被当公式',
  'const price = 100;',
  '```',
].join('\n');

/** --mathtest：往答题窗灌一段含 LaTeX 的样例答案，截图并打印朗读/气泡文本。 */
async function runMathTest() {
  const { once } = require('node:events');
  answerWin = createAnswerWindow();
  answerWin.webContents.on('console-message', (_e, level, msg) => console.log(`[renderer:${level}] ${msg}`));
  await once(answerWin.webContents, 'did-finish-load');
  answerWin.show();
  answerWin.webContents.send('answer:begin', { selection: '方差 v.s. 标准差', title: 'LaTeX 渲染自检' });
  await sleep(300);
  answerWin.webContents.send('answer:delta', MATH_SAMPLE);
  await sleep(900);
  await answerWin.webContents.executeJavaScript("document.body.style.background='#232830'");
  await sleep(200);
  fs.writeFileSync(path.join(ROOT, 'shot-math.png'), (await answerWin.webContents.capturePage()).toPNG());
  console.log('[mathtest] speech ->', speechText(MATH_SAMPLE));
  console.log('[mathtest] bubble ->', toBubbleText(MATH_SAMPLE));
  console.log('[mathtest] shot written');
}

/** --pastex：没抓到选区时，点预览条从剪贴板补原文的兜底链路。 */
async function runPasteTest() {
  const { once } = require('node:events');
  const orig = clipboard.readText();
  clipboard.writeText('手动粘贴测试 ABC');
  askWin = createAskWindow();
  await once(askWin.webContents, 'did-finish-load');
  askWin.show();
  sendTo(askWin, 'ask:context', { selection: '', title: '粘贴兜底测试' });
  await sleep(500);
  const before = await askWin.webContents.executeJavaScript("document.getElementById('preview').textContent");
  const flag = await askWin.webContents.executeJavaScript("document.getElementById('preview').dataset.paste");
  await askWin.webContents.executeJavaScript("document.getElementById('preview').click()");
  await sleep(800);
  const after = await askWin.webContents.executeJavaScript("document.getElementById('preview').textContent");
  const ok = /点这里粘贴/.test(String(before)) && flag === '1' && /手动粘贴测试/.test(String(after));
  console.log('[pastex] before=' + JSON.stringify(before) + ' flag=' + flag + ' after=' + JSON.stringify(after) + ' ok=' + ok);
  clipboard.writeText(orig);
  if (!ok) process.exitCode = 1;
}

async function runLiveTest() {
  const { once } = require('node:events');
  const sample = '机会成本是指为了得到某种东西而所要放弃另一些东西的最大价值：它只计算被放弃项中价值最大的那一个，而不是把所有放弃项相加。';
  askWin = createAskWindow();
  answerWin = createAnswerWindow();
  for (const w of [askWin, answerWin]) {
    w.webContents.on('console-message', (_e, level, msg) => console.log(`[renderer:${level}] ${msg}`));
  }
  askWin.setPosition(80, 120);
  askWin.show();
  askWin.webContents.send('ask:context', { selection: sample, title: '机会成本.docx — Word' });
  console.log('[livetest] ask shown at', JSON.stringify(askWin.getBounds()), 'visible=', askWin.isVisible());
  await sleep(2500);
  const done = new Promise((resolve) => {
    streamDoneHook = resolve;
    setTimeout(() => resolve('timeout'), 90000);
  });
  ipcMain.emit('ask:submit', {}, { question: '解释这段文字', selection: sample, title: '机会成本.docx — Word' });
  await sleep(600);
  console.log('[livetest] answer shown at', JSON.stringify(answerWin.getBounds()), 'visible=', answerWin.isVisible());
  const result = await done;
  console.log('[livetest] stream', result);
  await sleep(30000);
  console.log('[livetest] done, leaving');
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => onHotkey());
  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
    app.setAppUserModelId('dsh.select-explain');
    if (process.argv.includes('--selftest')) {
      try {
        await runSelftest();
      } catch (e) {
        console.error('[selftest] FAILED:', e.message);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--histtest')) {
      try {
        await runHistTest();
      } catch (e) {
        console.error('[histtest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--livetest')) {
      try {
        await runLiveTest();
      } catch (e) {
        console.error('[livetest] FAILED:', e.stack || e.message);
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--mathtest')) {
      try {
        await runMathTest();
      } catch (e) {
        console.error('[mathtest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--termstest')) {
      try {
        await runTermsTest();
      } catch (e) {
        console.error('[termstest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--speechtest')) {
      try {
        await runSpeechTest();
      } catch (e) {
        console.error('[speechtest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--pdftest')) {
      try {
        await runPdfTest(process.argv[process.argv.indexOf('--pdftest') + 1]);
      } catch (e) {
        console.error('[pdftest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--shottest')) {
      try {
        await runShotTest();
      } catch (e) {
        console.error('[shottest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
        app.quit();
      }
      return;
    }
    if (process.argv.includes('--pastex')) {
      try {
        await runPasteTest();
      } catch (e) {
        console.error('[pastex] FAILED:', e.stack || e.message);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--retrytest')) {
      try {
        await runRetryTest();
      } catch (e) {
        console.error('[retrytest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
        app.quit();
      }
      return;
    }
    if (process.argv.includes('--pintest')) {
      try {
        await runPinTest();
      } catch (e) {
        console.error('[pintest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
        app.quit();
      }
      return;
    }
    if (process.argv.includes('--followtest')) {
      try {
        await runFollowTest();
      } catch (e) {
        console.error('[followtest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
        app.quit();
      }
      return;
    }
    if (process.argv.includes('--audiotest')) {
      try {
        await runAudioTest();
      } catch (e) {
        console.error('[audiotest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
        app.quit();
      }
      return;
    }
    if (process.argv.includes('--searchtest')) {
      runSearchTest();
      return;
    }
    if (process.argv.includes('--settingstest')) {
      try {
        await runSettingsTest();
      } catch (e) {
        console.error('[settingstest] failed', e);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    if (process.argv.includes('--uitest')) {
      try {
        await runUITest();
      } catch (e) {
        console.error('[uitest] FAILED:', e.stack || e.message);
        process.exitCode = 1;
      }
      app.quit();
      return;
    }
    askWin = createAskWindow();
    answerWin = createAnswerWindow();
    compactTerms();
    createTray();
    const failedHotkeys = registerHotkeys();
    for (const f of failedHotkeys) console.error(`[select-explain] 热键注册失败：${f.key}=${f.accel}（${f.error}）`);
    console.log(`[select-explain] ready, hotkey=${cfg.hotkey}, quick=${cfg.quickHotkey}, pet=${cfg.petBaseUrl}${cfg.petSegment} petId=${cfg.petId}`);
  });
  app.on('window-all-closed', (e) => e.preventDefault());
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('before-quit', () => stopStream());
}
