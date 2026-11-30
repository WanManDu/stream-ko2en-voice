// stream-ko2en-voice
// 한국어 입력(키보드·마이크) → Claude 번역(구어체 영어) → ElevenLabs TTS → OBS 자막/음성
// 외부 패키지 없이 Node.js(18 이상) 기본 기능만 사용한다.

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const ENV_FILE = path.join(ROOT, '.env');
const SETTINGS_FILE = path.join(ROOT, 'settings.json');
const PUBLIC_DIR = path.join(ROOT, 'public');

// ───────────────── .env 읽기 (키는 이 파일에서만 읽는다) ─────────────────
function loadEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const env = loadEnvFile(ENV_FILE);
const ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY || '';
const ELEVENLABS_API_KEY = env.ELEVENLABS_API_KEY || '';
const PORT = Number(env.PORT) || 3000;

const DEFAULTS = {
  claudeModel: env.CLAUDE_MODEL || 'claude-haiku-5-5',
  voiceId: env.ELEVENLABS_VOICE_ID || 'JBFqnCBsd6RMkjVDRZzb',
  ttsModel: env.ELEVENLABS_MODEL || 'eleven_flash_v2_5',
  sttModel: env.ELEVENLABS_STT_MODEL || 'scribe_v2',
  holdMs: Number(env.SUBTITLE_HOLD_MS) || 2500,
};

// 로그·응답에 키가 섞여 나가지 않도록 마지막 방어선
const SECRETS = [ANTHROPIC_API_KEY, ELEVENLABS_API_KEY].filter((s) => s && s.length >= 8);
function redact(value) {
  let s = String(value == null ? '' : value);
  for (const secret of SECRETS) s = s.split(secret).join('[숨김]');
  return s;
}
function log(...args) {
  const time = new Date().toTimeString().slice(0, 8);
  console.log(`[${time}]`, ...args.map(redact));
}

// ───────────────── 설정 (조작 페이지에서 변경, settings.json에 저장) ─────────────────
let settings = { ...DEFAULTS };
try {
  if (fs.existsSync(SETTINGS_FILE)) {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    for (const k of Object.keys(DEFAULTS)) if (saved[k] !== undefined && saved[k] !== '') settings[k] = saved[k];
  }
} catch {
  log('settings.json을 읽지 못해 기본값을 씁니다.');
}
function saveSettings() {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
  } catch (e) {
    log('설정 저장 실패:', e.message);
  }
}

// ───────────────── 번역 (Claude API) ─────────────────
const SYSTEM_PROMPT = `You translate a Korean live streamer's lines into English that the streamer will say out loud on a gaming stream.
Rules:
- Output ONLY the English line. No quotes, notes, romanization, or explanations.
- Natural, casual spoken English, like a friendly streamer talking to chat. Short and punchy.
- Keep the meaning and the emotion (excitement, frustration, jokes). Light slang is fine; no profanity unless the Korean has it.
- Keep game terms, names, and usernames as they are.
- If the input is already English, just tidy it up.`;

const history = []; // { id, ko, en, createdAt, audio }
const MAX_HISTORY = 10;

async function translate(ko) {
  // 직전 몇 줄을 맥락으로 넣어 말투와 대명사를 맞춘다
  const context = history.slice(0, 3).reverse();
  const messages = [];
  for (const h of context) {
    messages.push({ role: 'user', content: h.ko });
    messages.push({ role: 'assistant', content: h.en });
  }
  messages.push({ role: 'user', content: ko });

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: settings.claudeModel,
      max_tokens: 200,
      temperature: 0.4,
      system: SYSTEM_PROMPT,
      messages,
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`번역 API 오류 ${res.status}: ${redact(detail).slice(0, 200)}`);
  }
  const data = await res.json();
  const text = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join(' ')
    .trim()
    .replace(/^["“]|["”]$/g, '');
  if (!text) throw new Error('번역 결과가 비어 있습니다.');
  return text;
}

// ───────────────── 음성 (ElevenLabs 스트리밍 TTS) ─────────────────
// 번역이 끝나자마자 서버가 TTS를 먼저 받기 시작하고(선요청),
// 자막 페이지가 /audio/:id 를 열면 받은 조각부터 바로 흘려 보낸다.
function startTts(text) {
  const audio = { chunks: [], done: false, error: null, listeners: new Set(), startedAt: Date.now(), firstByteMs: null };
  const url =
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(settings.voiceId)}/stream` +
    `?output_format=mp3_44100_128`;

  const finish = (err) => {
    audio.done = true;
    audio.error = err || null;
    for (const l of audio.listeners) l.end();
    audio.listeners.clear();
  };

  (async () => {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'audio/mpeg',
          'xi-api-key': ELEVENLABS_API_KEY,
        },
        body: JSON.stringify({
          text,
          model_id: settings.ttsModel,
          voice_settings: { stability: 0.45, similarity_boost: 0.8 },
        }),
      });
      if (!res.ok || !res.body) {
        const detail = await res.text().catch(() => '');
        throw new Error(`음성 API 오류 ${res.status}: ${redact(detail).slice(0, 200)}`);
      }
      for await (const chunk of res.body) {
        const buf = Buffer.from(chunk);
        if (audio.firstByteMs === null) audio.firstByteMs = Date.now() - audio.startedAt;
        audio.chunks.push(buf);
        for (const l of audio.listeners) l.write(buf);
      }
      finish();
    } catch (e) {
      log(e.message);
      broadcast('control', 'error', { message: redact(e.message) });
      finish(e);
    }
  })();

  return audio;
}

// ───────────────── 받아쓰기 (ElevenLabs Speech-to-Text, Scribe) ─────────────────
async function transcribe(wavBuffer) {
  const form = new FormData();
  form.append('model_id', settings.sttModel);
  form.append('language_code', 'ko');
  form.append('tag_audio_events', 'false');
  form.append('timestamps_granularity', 'none');
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav');

  const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
    method: 'POST',
    headers: { 'xi-api-key': ELEVENLABS_API_KEY },
    body: form,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`받아쓰기 API 오류 ${res.status}: ${redact(detail).slice(0, 200)}`);
  }
  const data = await res.json();
  return String(data.text || '').trim();
}

// 생활소음·추임새로 엉뚱한 문장이 나가지 않게 거른다
const FILLERS = new Set([
  '음', '으음', '음음', '어', '어어', '아', '아아', '에', '으', '흠', '흐음', '엄', '험', '허',
  '응', '네', '예', '아니', '그', '저', '뭐', '오', '와', '헐', '휴', '하', '쯧', '아이', '에이', '어우', '아우',
]);
function cleanTranscript(raw) {
  // (웃음) [음악] 같은 소리 태그와 앞뒤 공백 제거
  return String(raw).replace(/[\(\[\{（【][^\)\]\}）】]*[\)\]\}）】]/g, ' ').replace(/\s+/g, ' ').trim();
}
function rejectReason(text) {
  const core = text.replace(/[\s.,!?~…·'"“”‘’\-]/g, '');
  if (!core) return '인식된 말 없음';
  const hangul = (core.match(/[가-힣]/g) || []).length;
  const letters = (core.match(/[가-힣A-Za-z0-9]/g) || []).length;
  if (letters < 3) return '너무 짧음';
  if (hangul === 0) return '한국어가 아님';
  // "음 음 어" 처럼 추임새로만 이뤄진 경우
  const words = text.replace(/[.,!?~…·]/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length && words.every((w) => FILLERS.has(w))) return '추임새만 있음';
  // 같은 글자 반복 ("아아아아")
  if (/^(.)\1+$/.test(core)) return '의미 없는 반복';
  return null;
}

// ───────────────── 실시간 알림 (Server-Sent Events) ─────────────────
const clients = { overlay: new Set(), control: new Set() };
function broadcast(role, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients[role]) res.write(payload);
}
setInterval(() => {
  for (const role of Object.keys(clients)) for (const res of clients[role]) res.write(': ping\n\n');
}, 20000);

function publicHistory() {
  return history.map(({ id, ko, en, source, createdAt }) => ({ id, ko, en, source, createdAt }));
}

// 한국어 한 문장 → 번역 → 음성 선요청 → 자막 페이지로 전달 (키보드·마이크 공통)
async function runPipeline(ko, source) {
  const t0 = Date.now();
  const en = await translate(ko);
  const translateMs = Date.now() - t0;
  const item = { id: crypto.randomUUID(), ko, en, source, createdAt: Date.now(), audio: startTts(en) };
  history.unshift(item);
  history.length = Math.min(history.length, MAX_HISTORY);
  speak(item, { t0 });
  broadcast('control', 'history', publicHistory());
  log(`[${source === 'mic' ? '마이크' : '키보드'}] 번역 ${translateMs}ms | ${ko} → ${en}`);
  return { item, translateMs };
}

function speak(item, timing) {
  broadcast('overlay', 'say', { id: item.id, en: item.en, holdMs: settings.holdMs, t0: timing.t0 });
}

// ───────────────── HTTP 서버 ─────────────────
function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('요청이 너무 큽니다.'));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on('end', () => {
      try {
        resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {});
      } catch {
        reject(new Error('JSON 형식이 아닙니다.'));
      }
    });
    req.on('error', reject);
  });
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('음성 조각이 너무 깁니다.'));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

const STATIC = {
  '/': ['control.html', 'text/html; charset=utf-8'],
  '/overlay': ['overlay.html', 'text/html; charset=utf-8'],
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    // 화면
    if (req.method === 'GET' && STATIC[p]) {
      const [file, type] = STATIC[p];
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      return fs.createReadStream(path.join(PUBLIC_DIR, file)).pipe(res);
    }

    // 실시간 이벤트
    if (req.method === 'GET' && p === '/events') {
      const role = url.searchParams.get('role') === 'overlay' ? 'overlay' : 'control';
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write('retry: 1000\n\n');
      clients[role].add(res);
      if (role === 'control') {
        res.write(`event: history\ndata: ${JSON.stringify(publicHistory())}\n\n`);
        res.write(`event: status\ndata: ${JSON.stringify(statusInfo())}\n\n`);
      }
      broadcast('control', 'status', statusInfo());
      req.on('close', () => {
        clients[role].delete(res);
        broadcast('control', 'status', statusInfo());
      });
      return;
    }

    // 음성 스트림 (자막 페이지의 <audio>가 연다)
    if (req.method === 'GET' && p.startsWith('/audio/')) {
      const id = p.slice('/audio/'.length);
      const item = history.find((h) => h.id === id);
      if (!item || !item.audio) return sendJson(res, 404, { error: '음성을 찾을 수 없습니다.' });
      const audio = item.audio;
      if (audio.done && audio.error) return sendJson(res, 502, { error: '음성 생성에 실패했습니다.' });
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' });
      for (const c of audio.chunks) res.write(c);
      if (audio.done) return res.end();
      audio.listeners.add(res);
      req.on('close', () => audio.listeners.delete(res));
      return;
    }

    // 번역 + 읽기
    if (req.method === 'POST' && p === '/api/say') {
      const body = await readBody(req);
      const ko = String(body.text || '').trim().slice(0, 500);
      if (!ko) return sendJson(res, 400, { error: '입력이 비어 있습니다.' });
      const missing = missingKeys();
      if (missing.length) return sendJson(res, 500, { error: `.env에 ${missing.join(', ')} 값이 없습니다.` });

      const { item, translateMs } = await runPipeline(ko, 'keyboard');
      return sendJson(res, 200, { id: item.id, en: item.en, translateMs, overlays: clients.overlay.size });
    }

    // 마이크 한 문장 (조작 페이지가 침묵을 감지해 WAV로 보낸다)
    if (req.method === 'POST' && p === '/api/stt') {
      const missing = missingKeys();
      if (missing.length) return sendJson(res, 500, { error: `.env에 ${missing.join(', ')} 값이 없습니다.` });
      const wav = await readRaw(req, 5 * 1024 * 1024);
      if (wav.length < 3200) return sendJson(res, 200, { skipped: true, reason: '소리가 너무 짧음' });

      const s0 = Date.now();
      const raw = await transcribe(wav);
      const sttMs = Date.now() - s0;
      const ko = cleanTranscript(raw).slice(0, 500);
      const reason = rejectReason(ko);
      if (reason) {
        log(`[마이크] 버림 (${reason}) ${sttMs}ms | ${ko || '-'}`);
        return sendJson(res, 200, { skipped: true, reason, ko, sttMs });
      }
      const { item, translateMs } = await runPipeline(ko, 'mic');
      return sendJson(res, 200, { id: item.id, ko, en: item.en, sttMs, translateMs, overlays: clients.overlay.size });
    }

    // 다시 읽기 (이미 받은 음성을 재사용해 크레딧을 아낀다)
    if (req.method === 'POST' && p === '/api/replay') {
      const body = await readBody(req);
      const item = history.find((h) => h.id === body.id);
      if (!item) return sendJson(res, 404, { error: '기록을 찾을 수 없습니다.' });
      if (!item.audio || (item.audio.done && item.audio.error)) item.audio = startTts(item.en);
      speak(item, { t0: Date.now() });
      return sendJson(res, 200, { ok: true, overlays: clients.overlay.size });
    }

    // 자막 페이지가 "소리 시작"을 알려 주면 조작 페이지에 지연 시간을 표시
    if (req.method === 'POST' && p === '/api/played') {
      const body = await readBody(req);
      const totalMs = Number(body.totalMs) || null;
      broadcast('control', 'played', { id: body.id, totalMs, at: Date.now() });
      if (totalMs) log(`입력 → 음성 시작 ${totalMs}ms`);
      return sendJson(res, 200, { ok: true });
    }

    // 음성 재생이 끝났음을 조작 페이지에 알림 (마이크가 TTS 소리를 다시 듣지 않게)
    if (req.method === 'POST' && p === '/api/ended') {
      const body = await readBody(req);
      broadcast('control', 'ended', { id: body.id });
      return sendJson(res, 200, { ok: true });
    }

    // 자막만 지우기
    if (req.method === 'POST' && p === '/api/clear') {
      broadcast('overlay', 'clear', {});
      return sendJson(res, 200, { ok: true });
    }

    // 설정
    if (p === '/api/settings') {
      if (req.method === 'GET') return sendJson(res, 200, settings);
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (typeof body.voiceId === 'string' && /^[A-Za-z0-9]{10,40}$/.test(body.voiceId.trim())) settings.voiceId = body.voiceId.trim();
        if (typeof body.ttsModel === 'string' && /^[a-z0-9_]{3,60}$/.test(body.ttsModel.trim())) settings.ttsModel = body.ttsModel.trim();
        if (typeof body.sttModel === 'string' && /^[a-z0-9_]{3,60}$/.test(body.sttModel.trim())) settings.sttModel = body.sttModel.trim();
        if (typeof body.claudeModel === 'string' && /^[a-z0-9.\-]{3,80}$/.test(body.claudeModel.trim())) settings.claudeModel = body.claudeModel.trim();
        const hold = Number(body.holdMs);
        if (Number.isFinite(hold) && hold >= 0 && hold <= 30000) settings.holdMs = Math.round(hold);
        saveSettings();
        log('설정 변경:', JSON.stringify(settings));
        return sendJson(res, 200, settings);
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    log('오류:', e.message);
    if (!res.headersSent) sendJson(res, 500, { error: redact(e.message) });
    else res.end();
  }
});

function missingKeys() {
  const m = [];
  if (!ANTHROPIC_API_KEY) m.push('ANTHROPIC_API_KEY');
  if (!ELEVENLABS_API_KEY) m.push('ELEVENLABS_API_KEY');
  return m;
}

function statusInfo() {
  return { overlays: clients.overlay.size, missingKeys: missingKeys() };
}

server.listen(PORT, '127.0.0.1', () => {
  log('──────────────────────────────────────────');
  log(`조작 페이지  : http://localhost:${PORT}/`);
  log(`OBS 자막 주소: http://localhost:${PORT}/overlay`);
  const missing = missingKeys();
  if (missing.length) log(`주의: .env에 ${missing.join(', ')} 값이 없습니다. README를 확인하세요.`);
  else log('API 키: .env에서 읽음 (값은 표시하지 않음)');
  log('끄려면 이 창에서 Ctrl + C');
  log('──────────────────────────────────────────');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') log(`포트 ${PORT}을(를) 이미 다른 프로그램이 쓰고 있습니다. .env의 PORT를 바꿔 주세요.`);
  else log('서버 오류:', e.message);
  process.exit(1);
});
