'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/** 主进程 ↔ 渲染进程的唯一通道；只暴露需要的动作，不开通用 send。 */
contextBridge.exposeInMainWorld('api', {
  // 提问窗
  onAskContext: (cb) => ipcRenderer.on('ask:context', (_e, v) => cb(v)),
  onAskDoc: (cb) => ipcRenderer.on('ask:doc', (_e, v) => cb(v)),
  onAskQuote: (cb) => ipcRenderer.on('ask:quote', (_e, v) => cb(v)),
  submit: (payload) => ipcRenderer.send('ask:submit', payload),
  closeAsk: () => ipcRenderer.send('ask:close'),
  // 术语本
  addTerm: (p) => ipcRenderer.send('term:add', p),
  onTerms: (cb) => ipcRenderer.on('terms:data', (_e, v) => cb(v)),
  onExport: (cb) => ipcRenderer.on('terms:exported', (_e, v) => cb(v)),
  removeTerm: (i) => ipcRenderer.send('terms:remove', i),
  exportTerms: () => ipcRenderer.send('terms:export'),
  closeTerms: () => ipcRenderer.send('terms:close'),
  // 历史记录窗
  onHistory: (cb) => ipcRenderer.on('history:data', (_e, v) => cb(v)),
  openHistory: (i) => ipcRenderer.send('history:open', i),
  closeHistory: () => ipcRenderer.send('history:close'),
  // 设置窗（热键）
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setHotkey: (key, accel) => ipcRenderer.invoke('settings:set-hotkey', { key, accel }),
  resetHotkeys: () => ipcRenderer.invoke('settings:reset-hotkeys'),
  closeSettings: () => ipcRenderer.send('settings:close'),
  explainTerm: (p) => ipcRenderer.send('term:explain', p),
  onTermAdded: (cb) => ipcRenderer.on('terms:added', (_e, v) => cb(v)),

  // 答案窗
  onBegin: (cb) => ipcRenderer.on('answer:begin', (_e, v) => cb(v)),
  onDelta: (cb) => ipcRenderer.on('answer:delta', (_e, v) => cb(v)),
  onDone: (cb) => ipcRenderer.on('answer:done', (_e, v) => cb(v)),
  onError: (cb) => ipcRenderer.on('answer:error', (_e, v) => cb(v)),
  onThinking: (cb) => ipcRenderer.on('answer:thinking', (_e, v) => cb(v)),
  onPet: (cb) => ipcRenderer.on('answer:pet', (_e, v) => cb(v)),
  onUsage: (cb) => ipcRenderer.on('answer:usage', (_e, v) => cb(v)),
  onSpeakFallback: (cb) => ipcRenderer.on('answer:speak-fallback', (_e, v) => cb(v)),
  onAudio: (cb) => ipcRenderer.on('answer:audio', (_e, v) => cb(v)),
  speak: (text) => ipcRenderer.send('answer:speak', text),
  stopSpeak: () => ipcRenderer.send('answer:stop-speak'),
  longContext: (on) => ipcRenderer.send('answer:long-context', !!on),
  onSpeakClear: (cb) => ipcRenderer.on('answer:speak-clear', (_e, v) => cb(v)),
  onStopped: (cb) => ipcRenderer.on('answer:stopped', (_e, v) => cb(v)),
  stopAnswer: () => ipcRenderer.send('answer:stop'),
  pin: (d) => ipcRenderer.send('answer:pin', d),
  pinClose: () => ipcRenderer.send('pin:close'),
  retry: () => ipcRenderer.send('answer:retry'),
  switchModel: () => ipcRenderer.send('answer:switch-model'),
  onRetryStart: (cb) => ipcRenderer.on('answer:retry-start', (_e, v) => cb(v)),
  pasteSelection: () => ipcRenderer.invoke('selection:paste'),
  shotRect: (r) => ipcRenderer.send('shot:rect', r),
  shotCancel: () => ipcRenderer.send('shot:cancel'),
  hearAudio: (p) => ipcRenderer.invoke('voice:hear', p),
  onFollowup: (cb) => ipcRenderer.on('answer:start-followup', (_e, v) => cb(v)),
  followup: (text) => ipcRenderer.send('answer:followup', text),
  pushPet: (text) => ipcRenderer.send('answer:push-pet', text),
  copy: (text) => ipcRenderer.send('answer:copy', text),
  closeAnswer: () => ipcRenderer.send('answer:close'),
  setHeight: (h) => ipcRenderer.send('answer:height', h),
});
