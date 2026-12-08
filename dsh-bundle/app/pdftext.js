'use strict';
/**
 * PDF 正文提取：仅在主进程按需加载本地 vendor/pdfjs（离线，不联网）。
 * 只做文本层提取，不渲染页面；字体缺失时 pdfjs 会告警但不影响文字。
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const VENDOR = path.join(__dirname, 'vendor', 'pdfjs');
let pdfjsPromise = null;

// pdfjs 在 Node 里不会自己读本地 cmaps，这里给一个用 fs 的读取器，
// 否则中文/日文等 CID 字体 PDF 可能提取出乱码。
class NodeCMapReaderFactory {
  constructor({ baseUrl = null, isCompressed = true } = {}) {
    this.baseUrl = baseUrl;
    this.isCompressed = isCompressed;
  }
  async fetch({ name }) {
    const file = path.join(this.baseUrl, name + (this.isCompressed ? '.bcmap' : ''));
    const buf = await fs.promises.readFile(file);
    return { cMapData: new Uint8Array(buf), compressionType: this.isCompressed ? 1 : 0 };
  }
}

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(pathToFileURL(path.join(VENDOR, 'pdf.mjs')).href).then((m) => {
      m.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(VENDOR, 'pdf.worker.mjs')).href;
      return m;
    });
  }
  return pdfjsPromise;
}

/**
 * @param {string} file PDF 路径
 * @param {number} maxChars 截断上限
 * @returns {Promise<{text:string,pages:number}>}
 */
async function extractPdfText(file, maxChars = 20000) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(fs.readFileSync(file));
  const task = pdfjs.getDocument({
    data,
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    CMapReaderFactory: NodeCMapReaderFactory,
    cMapUrl: path.join(VENDOR, 'cmaps'),
    cMapPacked: true,
  });
  const doc = await task.promise;
  try {
    const out = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      let s = '';
      let lastY = null;
      for (const it of tc.items) {
        if (typeof it.str !== 'string' || !it.str) continue;
        const y = it.transform ? it.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2.5) s += '\n';
        else if (s && !/\s$/.test(s) && !/^[，。；：、！？）》」』]/.test(it.str)) s += ' ';
        s += it.str;
        lastY = y;
        if (s.length >= maxChars) break;
      }
      out.push(s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim());
      if (out.join('\n\n').length >= maxChars) break;
    }
    let text = out.filter(Boolean).join('\n\n');
    if (text.length > maxChars) text = text.slice(0, maxChars);
    return { text, pages: doc.numPages };
  } finally {
    try { await doc.destroy(); } catch {}
  }
}

module.exports = { extractPdfText };
