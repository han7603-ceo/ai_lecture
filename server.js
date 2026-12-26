'use strict';
/**
 * 실시간 과제 제출 보드 서버
 * - Express: REST API + 정적 파일
 * - Socket.IO: 접속 상태/업로드 현황 실시간 반영
 * - 파일은 서버 디스크(data/uploads)에 임시 저장 (외부 DB 불필요)
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');

const express = require('express');
const multer = require('multer');
const { startImapInbox } = require('./inbox-imap');
const { loadGoogleOtp } = require('./totp');
const archiver = require('archiver');
const QRCode = require('qrcode');
const { buildLinksWorkbook, buildPptx } = require('./export-office');
const analyzer = require('./analyzer');
const { Server } = require('socket.io');

// ---------------------------------------------------------------------------
// 설정
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const MATERIAL_DIR = path.join(DATA_DIR, 'materials'); // 교사가 학생에게 보낸 자료
const ANALYSIS_DIR = path.join(DATA_DIR, 'analysis'); // 과제 URL 분석 화면 캡처
const MSG_DIR = path.join(DATA_DIR, 'messages'); // 메시지 첨부 파일
const TRASH_DIR = path.join(DATA_DIR, 'trash'); // 지운 제출물 (7일 보관 후 자동 삭제)
const BACKUP_DIR = path.join(DATA_DIR, 'backups'); // 날마다 남기는 기록(state.json) 사본
const LOG_FILE = path.join(DATA_DIR, 'activity.jsonl'); // 활동 기록 (제출·삭제·입장·로그인)
const TRASH_DAYS = 7;
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB) || 300;
// 제출현황.csv 의 시각 표기 (서버가 UTC 로 돌아도 한국 시간으로)
const TIME_ZONE = process.env.TZ_DISPLAY || 'Asia/Seoul';
const MAX_FILES_PER_UPLOAD = 20;
const MAX_STUDENTS = 50;
const DEFAULT_PASSWORD = 'admin1234';
const ENV_PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
// 학생 접속 주소 (QR). 실행 중 터널 주소가 생기면 setPublicUrl 로 바뀜
let publicUrl = ENV_PUBLIC_URL;
let publicUrlSource = ENV_PUBLIC_URL ? 'env' : null;

const ALLOWED_EXT = new Set([
  // 이미지
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'heic',
  // 영상
  'mp4', 'mov', 'webm', 'm4v',
  // 음향
  'wav', 'wave', 'mp3', 'm4a', 'ogg', 'aac',
  // 문서
  'pdf', 'hwp', 'hwpx', 'doc', 'docx', 'ppt', 'pptx', 'pps', 'ppsx', 'xls', 'xlsx', 'csv', 'txt',
  // 웹 (격리된 창에서만 실행)
  'html', 'htm',
  // 기타
  'zip',
]);
// 파일을 보여 줄 때의 형식은 업로드한 브라우저가 알려 준 값이 아니라 확장자로 정함 (위장 파일 방지)
const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/x-m4v',
  wav: 'audio/wav', wave: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', aac: 'audio/aac',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', zip: 'application/zip',
};
const mimeOf = (ext) => MIME_BY_EXT[ext] || 'application/octet-stream';
const isHtml = (ext) => ext === 'html' || ext === 'htm';
// LibreOffice 로 PDF 변환을 시도할 확장자
const CONVERTIBLE_EXT = new Set(['doc', 'docx', 'ppt', 'pptx', 'pps', 'ppsx', 'xls', 'xlsx', 'hwp']);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// 상태 저장 (JSON 파일)
// ---------------------------------------------------------------------------
function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(String(pw), salt, 64);
  const real = Buffer.from(hash, 'hex');
  return real.length === test.length && crypto.timingSafeEqual(real, test);
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    s.courses ||= {};
    s.students ||= {};
    s.materials ||= {};
    s.guests ||= {};
    s.mailboxes ||= {};
    s.assignments ||= {};
    s.analyses ||= {};
    s.messages ||= {};
    s.teams ||= {};
    s.posts ||= {};
    s.tasks ||= {};
    s.trash ||= {};
    s.joinRequests ||= {};
    return s;
  } catch {
    return {
      siteTitle: '실시간 과제 제출 보드',
      passwordHash: null,
      courses: {},
      students: {},
      materials: {},
      guests: {},
      mailboxes: {},
      assignments: {},
      analyses: {},
      messages: {},
      teams: {},
      posts: {},
      tasks: {},
      trash: {},
      joinRequests: {},
    };
  }
}
const state = loadState();
// 개인 입장 링크가 없던 기존 학생에게 발급
for (const st of Object.values(state.students)) st.key ||= crypto.randomBytes(24).toString('hex');
// 환경변수 MASTER_PASSWORD 가 있으면 항상 우선
if (process.env.MASTER_PASSWORD) {
  state.passwordHash = hashPassword(process.env.MASTER_PASSWORD);
  delete state.usingDefaultPassword;
} else if (!state.passwordHash) {
  state.passwordHash = hashPassword(DEFAULT_PASSWORD);
  state.usingDefaultPassword = true;
}

let saveTimer = null;
function writeState() {
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; writeState(); }, 200);
}
// 종료 직전에 아직 저장되지 않은 변경을 즉시 기록
function flushState() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  writeState();
}

// ---------------------------------------------------------------------------
// 활동 기록: 한 줄에 하나씩 JSON 으로 덧붙임 (state.json 과 따로 두어 기록이 지워져도 남음)
//   누가·언제·어느 과목/과제에·무엇을 했는지 (제출·삭제·입장·교사 로그인 등)
// ---------------------------------------------------------------------------
const LOG_MAX_BYTES = 30 * 1024 * 1024; // 넘으면 오래된 절반을 정리
let logQueue = Promise.resolve();
let logWrites = 0;
function logEvent(type, fields = {}) {
  const e = { at: Date.now(), type, ...fields };
  logQueue = logQueue
    .then(() => fsp.appendFile(LOG_FILE, JSON.stringify(e) + '\n'))
    .then(async () => {
      if (++logWrites % 200) return;
      const st = await fsp.stat(LOG_FILE);
      if (st.size <= LOG_MAX_BYTES) return;
      const lines = (await fsp.readFile(LOG_FILE, 'utf8')).split('\n').filter(Boolean);
      await fsp.writeFile(LOG_FILE, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n');
    })
    .catch((err) => console.error('활동 기록 저장 실패:', err.message));
  return e;
}
async function readLogs() {
  await logQueue;
  let text = '';
  try { text = await fsp.readFile(LOG_FILE, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* 깨진 줄은 건너뜀 */ }
  }
  return out;
}
const courseCtx = (c) => (c ? { courseId: c.id, courseName: c.name } : {});
const studentCtx = (s) => (s ? { ...courseCtx(state.courses[s.courseId]), courseId: s.courseId, studentId: s.id, studentName: s.name, seat: s.seat } : {});
const assignCtx = (id) => (id && state.assignments[id] ? { assignmentId: id, assignmentTitle: state.assignments[id].title } : {});

// 날마다 state.json 사본을 남김 (14일치)
async function snapshotState() {
  try {
    await fsp.mkdir(BACKUP_DIR, { recursive: true });
    const day = new Date().toLocaleDateString('sv-SE', { timeZone: TIME_ZONE }); // YYYY-MM-DD
    const file = path.join(BACKUP_DIR, `state-${day}.json`);
    if (fs.existsSync(file)) return;
    await fsp.writeFile(file, JSON.stringify(state));
    const list = (await fsp.readdir(BACKUP_DIR)).filter((f) => /^state-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    for (const old of list.slice(0, Math.max(0, list.length - 14))) await fsp.rm(path.join(BACKUP_DIR, old), { force: true });
  } catch (err) {
    console.error('기록 사본 저장 실패:', err.message);
  }
}

// ---------------------------------------------------------------------------
// 유틸
// ---------------------------------------------------------------------------
const newId = () => crypto.randomBytes(8).toString('hex');
const newToken = () => crypto.randomBytes(24).toString('hex');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 헷갈리는 0/O/1/I 제외

function newJoinCode() {
  const used = new Set(Object.values(state.courses).map((c) => c.code));
  for (;;) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!used.has(code)) return code;
  }
}
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const extOf = (name) => (path.extname(String(name)).slice(1) || '').toLowerCase();
const safeFsName = (s) => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || '_';

function lanUrls() {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) urls.push(`http://${i.address}:${PORT}`);
    }
  }
  return urls;
}

// LibreOffice 위치 (있으면 hwp/doc/ppt/xls 등을 PDF 로 변환해 미리보기)
function findSoffice() {
  const candidates = [
    process.env.SOFFICE_PATH,
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
    'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const name of ['soffice', 'libreoffice', 'soffice.exe']) {
      const p = path.join(dir, name);
      if (dir && fs.existsSync(p)) return p;
    }
  }
  return null;
}
const sofficePath = findSoffice();

// ---------------------------------------------------------------------------
// 직렬화 (클라이언트에 보낼 형태)
// ---------------------------------------------------------------------------
const online = new Map(); // studentId -> 접속 소켓 수
// 학생 화면 공유: 학생이 직접 공유를 시작했을 때만. 영상은 WebRTC 로 교사에게 바로 가고, 서버는 연결 정보만 중계
const sharers = new Map(); // studentId -> 화면을 공유 중인 학생 소켓 id
const watchers = new Map(); // studentId -> 보고 있는 교사 소켓 id 집합
function parseIceServers() {
  try {
    const v = JSON.parse(process.env.ICE_SERVERS || 'null');
    if (Array.isArray(v) && v.length) return v;
  } catch { /* 기본값 사용 */ }
  return [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
}
const ICE_SERVERS = parseIceServers();
const MAX_FRAME_BYTES = 900 * 1024;
const masterTokens = new Set();

function publicFile(f) {
  return {
    id: f.id, kind: f.kind || 'file', url: f.url || null, name: f.name, ext: f.ext, size: f.size, mime: f.mime,
    uploadedAt: f.uploadedAt, assignmentId: f.assignmentId || null, late: !!f.late,
    fromAssignment: f.assignmentId ? undefined : f.fromAssignment || undefined,
  };
}
function publicStudent(s) {
  return {
    id: s.id, courseId: s.courseId, name: s.name, seat: s.seat,
    joinedAt: s.joinedAt, lastSeen: s.lastSeen, reviewedAt: s.reviewedAt || 0,
    online: (online.get(s.id) || 0) > 0,
    hasPin: !!s.pinHash,
    pinLocked: (s.pinLockUntil || 0) > Date.now(),
    sharing: sharers.has(s.id),
    key: s.key, // 개인 입장 링크 (교사·본인에게만 — 참관자에게는 지움)
    files: s.files.map(publicFile),
  };
}
function publicCourse(c) {
  return {
    id: c.id, name: c.name, code: c.code, maxStudents: c.maxStudents,
    open: c.open !== false, createdAt: c.createdAt, sharedPc: !!c.sharedPc,
    sessionStartedAt: c.sessionStartedAt || null, sessionEndedAt: c.sessionEndedAt || null,
    joinMode: c.joinMode || 'open',
  };
}
// 교사용: 학생 명단(roster) 포함 — 학생·참관자에게는 보내지 않음
const masterCourse = (c) => ({ ...publicCourse(c), roster: c.roster || [] });
const studentsOf = (courseId) =>
  Object.values(state.students).filter((s) => s.courseId === courseId).sort((a, b) => a.seat - b.seat);

// 과제: 과목마다 여러 개. 마감(dueAt)이 지나면 제출을 막고, allowLate 면 받되 '지각'으로 표시
const assignmentsOf = (courseId) =>
  Object.values(state.assignments).filter((a) => a.courseId === courseId).sort((a, b) => a.createdAt - b.createdAt);
function assignmentState(a, now = Date.now()) {
  if (a.closed) return 'closed';
  if (a.dueAt && now > a.dueAt) return a.allowLate ? 'late' : 'closed';
  return 'open';
}
const publicAssignment = (a) => ({
  id: a.id, courseId: a.courseId, title: a.title, desc: a.desc || '', dueAt: a.dueAt || null,
  allowLate: !!a.allowLate, closed: !!a.closed, createdAt: a.createdAt, criteria: a.criteria || '', team: !!a.team,
});

// ---------------------------------------------------------------------------
// 서버 / 소켓
// ---------------------------------------------------------------------------
const app = express();
// 클라우드(Railway 등) 앞단 프록시 1단계만 신뢰 → X-Forwarded-For 위조로 IP 를 속이기 어렵게
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });

// 참관(게스트) 링크: 교사가 허락한 사람이 대시보드를 읽기 전용으로 봄. 링크 토큰 자체가 인증 수단이며
// 만료되거나 교사가 취소하면 바로 막힌다. 인증 메일·연결 키·학생 가입 메일 등은 보내지 않는다.
const guestByToken = (t) => {
  if (!t) return null;
  const g = Object.values(state.guests).find((x) => x.token === t);
  return g && g.expiresAt > Date.now() ? g : null;
};
const guestSees = (g, courseId) => !g.courseId || g.courseId === courseId;
const guestStudent = ({ key, ...rest }) => rest;
const GUEST_EVENTS = new Set(['student:update', 'student:remove', 'course:update', 'course:remove', 'material:update', 'material:remove', 'assignment:update', 'assignment:remove', 'site:update', 'config:update']);
const guestRooms = () => [...io.sockets.adapter.rooms.keys()].filter((r) => r.startsWith('guest:'));
const toMasters = (event, payload) => {
  io.to('master').emit(event, payload);
  if (!GUEST_EVENTS.has(event)) return;
  const cid = payload.courseId ?? (event.startsWith('course:') ? payload.id : undefined);
  const rooms = cid ? ['guest:all', `guest:${cid}`] : guestRooms();
  const out = event === 'student:update' ? guestStudent(payload) : event === 'course:update' ? (({ roster, ...rest }) => rest)(payload) : payload;
  if (rooms.length) io.to(rooms).emit(event, out);
};
const toCourse = (courseId, event, payload) => io.to(`course:${courseId}`).emit(event, payload);
const toStudent = (studentId, event, payload) => io.to(`student:${studentId}`).emit(event, payload);
const pushStudent = (s) => toMasters('student:update', publicStudent(s));

io.use((socket, next) => {
  if (BOT_UA.test(socket.handshake.headers['user-agent'] || '')) return next(new Error('unauthorized'));
  const { role, token } = socket.handshake.auth || {};
  if (role === 'master' && masterTokens.has(token)) {
    socket.data.role = 'master';
    return next();
  }
  if (role === 'code' && isCodeAllToken(token)) {
    socket.data.role = 'code';
    socket.data.mailboxId = 'all';
    return next();
  }
  const box = role === 'code' && mailboxByToken(token);
  if (box) {
    socket.data.role = 'code';
    socket.data.mailboxId = box.id;
    return next();
  }
  const g = role === 'guest' && guestByToken(token);
  if (g && (!g.pin || String(socket.handshake.auth?.pin || '') === g.pin)) {
    socket.data.role = 'guest';
    socket.data.guestId = g.id;
    return next();
  }
  if (role === 'student') {
    const s = Object.values(state.students).find((x) => x.token === token);
    if (s) {
      socket.data.role = 'student';
      socket.data.studentId = s.id;
      return next();
    }
  }
  next(new Error('unauthorized'));
});

io.on('connection', (socket) => {
  if (socket.data.role === 'master') {
    socket.join('master');
    bindMasterScreen(socket);
    return;
  }
  if (socket.data.role === 'code') {
    socket.join(`mbox:${socket.data.mailboxId}`);
    return;
  }
  if (socket.data.role === 'guest') {
    const g = state.guests[socket.data.guestId];
    socket.join(`guest:${g?.courseId || 'all'}`);
    socket.join(`guestid:${socket.data.guestId}`);
    return;
  }
  const sid = socket.data.studentId;
  const s = state.students[sid];
  if (!s) return socket.disconnect(true);
  socket.join(`course:${s.courseId}`);
  socket.join(`student:${sid}`);
  online.set(sid, (online.get(sid) || 0) + 1);
  s.lastSeen = Date.now();
  pushStudent(s);

  bindStudentScreen(socket, sid);
  socket.on('disconnect', () => {
    const n = (online.get(sid) || 1) - 1;
    if (n <= 0) online.delete(sid); else online.set(sid, n);
    const st = state.students[sid];
    if (st) {
      st.lastSeen = Date.now();
      saveState();
      pushStudent(st);
    }
  });
});

// ---------------------------------------------------------------------------
// 학생 화면 공유 중계 (교사만 볼 수 있음, 학생이 공유를 시작해야만 보임)
// ---------------------------------------------------------------------------
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function stopWatching(sid, viewerId, notify = true) {
  const set = watchers.get(sid);
  if (!set?.delete(viewerId)) return;
  if (!set.size) watchers.delete(sid);
  const sharer = sharers.get(sid);
  if (notify && sharer) io.to(sharer).emit('screen:unwatch', { viewer: viewerId });
}
function bindMasterScreen(socket) {
  const student = (id) => (typeof id === 'string' ? state.students[id] : null);
  // 학생에게 화면 공유 요청 (학생이 수락해야 시작)
  socket.on('screen:request', ({ studentId } = {}) => {
    if (student(studentId)) toStudent(studentId, 'screen:request', {});
  });
  socket.on('screen:watch', ({ studentId } = {}) => {
    const sharer = student(studentId) && sharers.get(studentId);
    if (!sharer) return socket.emit('screen:stopped', { studentId });
    if (!watchers.has(studentId)) watchers.set(studentId, new Set());
    watchers.get(studentId).add(socket.id);
    io.to(sharer).emit('screen:watch', { viewer: socket.id });
  });
  // 직접 연결이 안 될 때: 학생이 1초마다 화면 사진을 보냄
  socket.on('screen:fallback', ({ studentId } = {}) => {
    const sharer = sharers.get(studentId);
    if (sharer && watchers.get(studentId)?.has(socket.id)) io.to(sharer).emit('screen:fallback', { viewer: socket.id });
  });
  socket.on('screen:signal', ({ studentId, data } = {}) => {
    const sharer = sharers.get(studentId);
    if (sharer && isObj(data) && watchers.get(studentId)?.has(socket.id)) io.to(sharer).emit('screen:signal', { viewer: socket.id, data });
  });
  socket.on('screen:unwatch', ({ studentId } = {}) => stopWatching(studentId, socket.id));
  socket.on('disconnect', () => { for (const sid of [...watchers.keys()]) stopWatching(sid, socket.id); });
}
function bindStudentScreen(socket, sid) {
  const allowed = (viewer) => sharers.get(sid) === socket.id && watchers.get(sid)?.has(viewer);
  const stopSharing = () => {
    if (sharers.get(sid) !== socket.id) return;
    sharers.delete(sid);
    for (const v of watchers.get(sid) || []) io.to(v).emit('screen:stopped', { studentId: sid });
    watchers.delete(sid);
    const st = state.students[sid];
    if (st) pushStudent(st);
  };
  socket.on('screen:state', ({ sharing } = {}) => {
    if (sharing) {
      const prev = sharers.get(sid);
      if (prev && prev !== socket.id) io.to(prev).emit('screen:replaced', {}); // 다른 기기에서 새로 공유하면 예전 공유는 끝냄
      sharers.set(sid, socket.id);
      for (const v of watchers.get(sid) || []) io.to(v).emit('screen:stopped', { studentId: sid });
      watchers.delete(sid);
      const st = state.students[sid];
      if (st) pushStudent(st);
    } else stopSharing();
  });
  socket.on('screen:decline', () => {
    const st = state.students[sid];
    if (st) toMastersOnly('screen:declined', { studentId: sid });
  });
  socket.on('screen:signal', ({ viewer, data } = {}) => {
    if (allowed(viewer) && isObj(data)) io.to(viewer).emit('screen:signal', { studentId: sid, data });
  });
  socket.on('screen:frame', ({ viewer, buf } = {}) => {
    if (!allowed(viewer) || !Buffer.isBuffer(buf) || buf.length > MAX_FRAME_BYTES) return;
    io.to(viewer).volatile.emit('screen:frame', { studentId: sid, buf });
  });
  socket.on('disconnect', stopSharing);
}
const toMastersOnly = (event, payload) => io.to('master').emit(event, payload);

// ---------------------------------------------------------------------------
// 미들웨어
// ---------------------------------------------------------------------------
// 주소(입장 토큰 등)가 다른 사이트나 학생 HTML 로 새어 나가지 않게
app.use((req, res, next) => { res.setHeader('Referrer-Policy', 'no-referrer'); next(); });

// 검색엔진·AI 수집기·링크 미리보기 차단
//   1) 모든 응답에 '검색 결과·AI 학습에 쓰지 말 것' 표시 (X-Robots-Tag)
//   2) robots.txt 로 전체 수집 금지
//   3) 수집기로 밝히고 들어오는 요청은 화면·데이터 모두 거절
// 수집기라고 밝히지 않는 프로그램까지 막을 수는 없으므로, 실제 보호는 로그인·PIN·입장 승인이 맡음
const BOT_UA = /bot\b|bot\/|crawl|spider|slurp|facebookexternalhit|meta-externalagent|meta-externalfetcher|kakaotalk-scrap|scrap|embedly|preview|gptbot|chatgpt-user|oai-searchbot|claudebot|claude-user|claude-searchbot|claude-web|anthropic-ai|perplexitybot|perplexity-user|bytespider|ccbot|google-extended|googleother|google-inspectiontool|google-read-aloud|googlebot|bingbot|applebot|amazonbot|duckassist|cohere|diffbot|youbot|petalbot|yeti|daumoa|mediapartners|semrush|ahrefs|mj12/i;
const isBot = (req) => BOT_UA.test(req.get('user-agent') || '');
app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex, noai, noimageai');
  if (req.path === '/robots.txt') return res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  if (isBot(req)) return res.status(403).type('text/plain; charset=utf-8').send('Not available');
  next();
});
app.use(express.json({ limit: '100kb' }));

function getToken(req, header) {
  return req.get(header) || req.query.t || '';
}
function requireMaster(req, res, next) {
  if (masterTokens.has(getToken(req, 'x-master-token'))) return next();
  res.status(401).json({ error: '교사 로그인이 필요합니다.' });
}
function requireStudent(req, res, next) {
  const token = getToken(req, 'x-student-token');
  const s = token && Object.values(state.students).find((x) => x.token === token);
  if (!s) return res.status(401).json({ error: '입장 정보가 없습니다. 다시 입장해 주세요.' });
  const c = state.courses[s.courseId];
  if (!c) return res.status(410).json({ error: '과목이 삭제되었습니다.' });
  req.student = s;
  req.course = c;
  next();
}

// 정적 파일 + 브라우저 라이브러리
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
const vendor = (route, file) => app.get(route, (req, res) => res.sendFile(path.join(__dirname, 'node_modules', file)));
vendor('/vendor/jszip.min.js', 'jszip/dist/jszip.min.js');
vendor('/vendor/docx-preview.min.js', 'docx-preview/dist/docx-preview.min.js');
vendor('/vendor/pdf.min.mjs', 'pdfjs-dist/legacy/build/pdf.min.mjs');
vendor('/vendor/pdf.worker.min.mjs', 'pdfjs-dist/legacy/build/pdf.worker.min.mjs');

// QR 코드 입장 링크: /j/ABC123
app.get('/j/:code', (req, res) => res.redirect(`/student?code=${encodeURIComponent(normCode(req.params.code))}`));

// ---------------------------------------------------------------------------
// 공용 API
// ---------------------------------------------------------------------------
app.get('/api/public/config', (req, res) => {
  res.json({ siteTitle: state.siteTitle });
});

app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').slice(0, 500);
  if (!text) return res.status(400).end();
  const png = await QRCode.toBuffer(text, { width: 600, margin: 2, errorCorrectionLevel: 'M' });
  res.type('png').set('Cache-Control', 'public, max-age=3600').send(png);
});

function findCourseByCode(code) {
  code = normCode(code);
  return code && Object.values(state.courses).find((c) => c.code === code);
}

// 입장 코드 맞히기 방지: 틀린 코드를 IP 당 10분에 30번 넘게 넣으면 잠시 막음
const codeFails = new Map();
function tooManyCodeTries(ip) {
  const t = codeFails.get(ip);
  if (t && Date.now() - t.since > 10 * 60000) codeFails.delete(ip);
  return (codeFails.get(ip)?.n || 0) >= 30;
}
function codeFail(ip) {
  const t = codeFails.get(ip) || { n: 0, since: Date.now() };
  t.n++;
  codeFails.set(ip, t);
  if (codeFails.size > 10000) codeFails.clear();
}
// 명단 비교: 띄어쓰기는 무시
const nameKey = (n) => String(n || '').replace(/\s+/g, '');
const rosterHas = (c, name) => (c.roster || []).some((r) => nameKey(r) === nameKey(name));
const JOIN_MODES = new Set(['open', 'approve', 'roster']);
const publicRequest = (r) => ({ id: r.id, courseId: r.courseId, name: r.name, at: r.at, ip: r.ip });
function createStudent(c, name, pinHash) {
  const usedSeats = new Set(studentsOf(c.id).map((x) => x.seat));
  let seat = 1;
  while (usedSeats.has(seat)) seat++;
  const s = {
    id: newId(), courseId: c.id, name, seat, token: newToken(), key: newToken(), pinHash,
    joinedAt: Date.now(), lastSeen: Date.now(), files: [],
  };
  state.students[s.id] = s;
  return s;
}

app.post('/api/join/check', (req, res) => {
  if (tooManyCodeTries(req.ip || 'unknown')) return res.status(429).json({ error: '시도가 너무 많습니다. 10분 후 다시 시도하세요.' });
  const c = findCourseByCode(req.body.code);
  if (!c) { codeFail(req.ip || 'unknown'); return res.status(404).json({ error: '입장 코드가 올바르지 않습니다.' }); }
  const count = studentsOf(c.id).length;
  res.json({
    siteTitle: state.siteTitle, courseName: c.name, open: c.open !== false,
    full: count >= c.maxStudents, sharedPc: !!c.sharedPc, joinMode: c.joinMode || 'open',
  });
});

// PIN: 4자리 숫자. 학생별 5회 틀리면 15분 잠금 + IP 당 15분에 30회 실패 시 차단 (추측 방지)
const PIN_RE = /^\d{4}$/;
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
const pinIpFails = new Map(); // ip -> { count, since }
function pinIpBlocked(ip) {
  const f = pinIpFails.get(ip);
  if (f && Date.now() - f.since > PIN_LOCK_MS) pinIpFails.delete(ip);
  return (pinIpFails.get(ip)?.count || 0) >= 30;
}
function pinIpFail(ip) {
  const f = pinIpFails.get(ip) || { count: 0, since: Date.now() };
  f.count++;
  pinIpFails.set(ip, f);
  if (pinIpFails.size > 10000) pinIpFails.clear();
}
const ensureKey = (s) => { if (!s.key) { s.key = newToken(); saveState(); } return s.key; };
// 다른 기기에서 다시 들어오면 새 세션 토큰 발급 (이전 기기는 로그아웃)
function rotateSession(s) {
  s.token = newToken();
  io.in(`student:${s.id}`).disconnectSockets(true);
}

app.post('/api/join', (req, res) => {
  if (tooManyCodeTries(req.ip || 'unknown')) return res.status(429).json({ error: '시도가 너무 많습니다. 10분 후 다시 시도하세요.' });
  const c = findCourseByCode(req.body.code);
  if (!c) { codeFail(req.ip || 'unknown'); return res.status(404).json({ error: '입장 코드가 올바르지 않습니다.' }); }
  const name = cleanText(req.body.name, 30);
  if (!name) return res.status(400).json({ error: '이름을 입력해 주세요.' });
  const pin = String(req.body.pin ?? '');
  if (!PIN_RE.test(pin)) return res.status(400).json({ error: 'PIN은 숫자 4자리로 입력해 주세요.' });
  const ip = req.ip || 'unknown';

  const list = studentsOf(c.id);
  const same = list.find((s) => s.name === name);
  if (same) {
    // 같은 이름 = 본인 재입장 시도 → PIN 확인 (수업이 끝났어도 본인은 들어와서 확인 가능)
    if (pinIpBlocked(ip)) return res.status(429).json({ error: '시도가 너무 많습니다. 15분 후 다시 시도하세요.' });
    if ((same.pinLockUntil || 0) > Date.now()) {
      return res.status(423).json({ error: 'PIN을 여러 번 틀려 잠겼습니다. 15분 후 다시 시도하거나 선생님께 초기화를 요청하세요.' });
    }
    if (same.pinHash && !verifyPassword(pin, same.pinHash)) {
      pinIpFail(ip);
      logEvent('pin_fail', { ...studentCtx(same), ip });
      same.pinFails = (same.pinFails || 0) + 1;
      if (same.pinFails >= PIN_MAX_FAILS) { same.pinLockUntil = Date.now() + PIN_LOCK_MS; same.pinFails = 0; }
      saveState();
      pushStudent(same);
      const left = same.pinLockUntil > Date.now() ? 0 : PIN_MAX_FAILS - same.pinFails;
      return res.status(401).json({
        error: left ? `이미 같은 이름의 학생이 있습니다. 본인이면 PIN을 확인하세요 (남은 횟수 ${left}번). 본인이 아니면 이름 뒤에 숫자 등을 붙여 입장하세요.`
          : 'PIN을 여러 번 틀려 15분 동안 잠겼습니다. 선생님께 초기화를 요청할 수 있습니다.',
      });
    }
    // PIN 이 없던 학생(이전 버전 또는 교사가 초기화)은 이번에 입력한 PIN 으로 설정
    if (!same.pinHash) same.pinHash = hashPassword(pin);
    same.pinFails = 0;
    same.pinLockUntil = 0;
    rotateSession(same);
    ensureKey(same);
    saveState();
    pushStudent(same);
    logEvent('rejoin', { ...studentCtx(same), ip });
    return res.json({ token: same.token, studentId: same.id, key: same.key, reclaimed: true, sharedPc: !!c.sharedPc });
  }
  if (c.open === false) return res.status(403).json({ error: '현재 입장이 마감된 과목입니다.' });
  if (list.length >= c.maxStudents) return res.status(403).json({ error: `정원(${c.maxStudents}명)이 가득 찼습니다.` });

  const mode = c.joinMode || 'open';
  if (mode === 'roster' && !rosterHas(c, name)) {
    logEvent('join_denied', { ...courseCtx(c), studentName: name, detail: '명단에 없는 이름', ip });
    return res.status(403).json({ error: '선생님이 등록한 명단에 없는 이름입니다. 이름을 정확히 입력했는지 확인하고, 계속 안 되면 선생님께 말씀해 주세요.' });
  }
  if (mode === 'approve') {
    // 선생님이 승인할 때까지 대기. 같은 이름으로 다시 요청하면 새 요청으로 바꿈
    for (const r of Object.values(state.joinRequests)) if (r.courseId === c.id && nameKey(r.name) === nameKey(name) && r.status === 'pending') delete state.joinRequests[r.id];
    const pending = Object.values(state.joinRequests).filter((r) => r.courseId === c.id && r.status === 'pending');
    if (pending.length >= 100) return res.status(429).json({ error: '승인을 기다리는 학생이 너무 많습니다. 잠시 후 다시 시도하세요.' });
    const r = { id: newId(), courseId: c.id, name, pinHash: hashPassword(pin), token: newToken(), at: Date.now(), ip, status: 'pending' };
    state.joinRequests[r.id] = r;
    saveState();
    toMastersOnly('join:request', publicRequest(r));
    logEvent('join_request', { ...courseCtx(c), studentName: name, ip });
    return res.status(202).json({ pending: true, requestToken: r.token, sharedPc: !!c.sharedPc });
  }
  const s = createStudent(c, name, hashPassword(pin));
  saveState();
  pushStudent(s);
  logEvent('join', { ...studentCtx(s), ip });
  res.json({ token: s.token, studentId: s.id, key: s.key, sharedPc: !!c.sharedPc });
});

// 승인 대기 중인 학생 화면이 몇 초마다 물어봄
app.post('/api/join/status', (req, res) => {
  const t = String(req.body?.requestToken || '');
  const r = t && Object.values(state.joinRequests).find((x) => x.token === t);
  if (!r) return res.status(404).json({ error: '입장 요청이 없어졌습니다. 다시 입장해 주세요.' });
  if (r.status === 'pending') return res.json({ status: 'pending' });
  delete state.joinRequests[r.id];
  saveState();
  if (r.status === 'rejected') return res.json({ status: 'rejected' });
  const s = state.students[r.studentId];
  if (!s) return res.status(404).json({ error: '입장 요청이 없어졌습니다. 다시 입장해 주세요.' });
  res.json({ status: 'approved', token: s.token, studentId: s.id, key: s.key, sharedPc: !!state.courses[s.courseId]?.sharedPc });
});

function approveRequest(r) {
  const c = state.courses[r.courseId];
  if (!c) return '과목이 없습니다.';
  const list = studentsOf(c.id);
  if (list.some((x) => nameKey(x.name) === nameKey(r.name))) return `이미 '${r.name}' 학생이 있습니다. 거절하고 이름을 바꿔 다시 들어오게 해 주세요.`;
  if (list.length >= c.maxStudents) return `정원(${c.maxStudents}명)이 가득 찼습니다. 설정에서 정원을 늘려 주세요.`;
  const s = createStudent(c, r.name, r.pinHash);
  r.status = 'approved';
  r.studentId = s.id;
  r.resolvedAt = Date.now();
  pushStudent(s);
  toMastersOnly('join:resolve', { id: r.id });
  logEvent('join_approve', { ...studentCtx(s), ip: r.ip });
  return null;
}
app.post('/api/master/join-requests/:id/approve', requireMaster, (req, res) => {
  const r = state.joinRequests[req.params.id];
  if (!r || r.status !== 'pending') return res.status(404).json({ error: '이미 처리했거나 없어진 요청입니다.' });
  const err = approveRequest(r);
  if (err) return res.status(409).json({ error: err });
  saveState();
  res.json({ ok: true });
});
app.post('/api/master/join-requests/:id/reject', requireMaster, (req, res) => {
  const r = state.joinRequests[req.params.id];
  if (!r || r.status !== 'pending') return res.status(404).json({ error: '이미 처리했거나 없어진 요청입니다.' });
  r.status = 'rejected';
  r.resolvedAt = Date.now();
  saveState();
  toMastersOnly('join:resolve', { id: r.id });
  logEvent('join_reject', { ...courseCtx(state.courses[r.courseId]), studentName: r.name, ip: r.ip });
  res.json({ ok: true });
});
app.post('/api/master/courses/:id/join-requests/approve-all', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  let approved = 0;
  const errors = [];
  for (const r of Object.values(state.joinRequests).filter((x) => x.courseId === c.id && x.status === 'pending').sort((a, b) => a.at - b.at)) {
    const err = approveRequest(r);
    if (err) errors.push(`${r.name}: ${err}`); else approved++;
  }
  saveState();
  res.json({ approved, errors });
});
// 오래된 요청 정리: 대기 2시간, 처리된 것 10분
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const r of Object.values(state.joinRequests)) {
    if ((r.status === 'pending' && now - r.at > 2 * 3600000) || (r.status !== 'pending' && now - (r.resolvedAt || r.at) > 10 * 60000)) {
      if (r.status === 'pending') toMastersOnly('join:resolve', { id: r.id });
      delete state.joinRequests[r.id];
      changed = true;
    }
  }
  if (changed) saveState();
}, 60000).unref();

// 개인 입장 링크(/s/<key>): 입장 코드·이름·PIN 없이 본인 자리로 (기기 여러 대에서 같이 사용 가능)
app.get('/s/:key', (req, res) => res.redirect(`/student?k=${encodeURIComponent(req.params.key)}`));
app.post('/api/join/key', (req, res) => {
  const k = String(req.body?.key || '');
  const s = k && Object.values(state.students).find((x) => x.key === k);
  if (!s || !state.courses[s.courseId]) return res.status(404).json({ error: '개인 링크가 올바르지 않거나 다시 만들어졌습니다. 선생님께 새 링크를 받거나, 입장 코드와 이름·PIN으로 들어오세요.' });
  const c = state.courses[s.courseId];
  logEvent('key_login', { ...studentCtx(s), ip: req.ip });
  res.json({ token: s.token, studentId: s.id, key: s.key, code: c.code, sharedPc: !!c.sharedPc });
});

// 교사: PIN 초기화(다음 입장 때 새로 정함) / 개인 링크 다시 만들기(예전 링크 무효)
app.post('/api/master/students/:id/reset-pin', requireMaster, (req, res) => {
  const s = state.students[req.params.id];
  if (!s) return res.status(404).json({ error: '학생을 찾을 수 없습니다.' });
  delete s.pinHash;
  s.pinFails = 0;
  s.pinLockUntil = 0;
  saveState();
  pushStudent(s);
  res.json({ ok: true });
});
app.post('/api/master/students/:id/regen-key', requireMaster, (req, res) => {
  const s = state.students[req.params.id];
  if (!s) return res.status(404).json({ error: '학생을 찾을 수 없습니다.' });
  s.key = newToken();
  rotateSession(s); // 예전 링크로 열어 둔 기기도 로그아웃
  saveState();
  pushStudent(s);
  res.json({ key: s.key });
});

// ---------------------------------------------------------------------------
// 학생 API
// ---------------------------------------------------------------------------
app.get('/api/student/me', requireStudent, (req, res) => {
  res.json({
    siteTitle: state.siteTitle,
    course: publicCourse(req.course),
    student: publicStudent(req.student),
    maxFileMB: MAX_FILE_MB,
    allowedExt: [...ALLOWED_EXT],
    canConvert,
    materials: materialsFor(req.student).map((m) => studentMaterial(m, req.student.id)),
    assignments: assignmentsOf(req.course.id).map(publicAssignment),
    iceServers: ICE_SERVERS,
    messages: messagesForStudent(req.student),
    team: teamOf(req.student.id) ? teamBundle(teamOf(req.student.id), { type: 'student', id: req.student.id }) : null,
  });
});

app.patch('/api/student/name', requireStudent, (req, res) => {
  const name = cleanText(req.body.name, 30);
  if (!name) return res.status(400).json({ error: '이름을 입력해 주세요.' });
  if (studentsOf(req.course.id).some((s) => s.id !== req.student.id && s.name === name)) {
    return res.status(409).json({ error: '같은 이름의 학생이 이미 있습니다.' });
  }
  if ((req.course.joinMode || 'open') === 'roster' && !rosterHas(req.course, name)) {
    return res.status(403).json({ error: '명단으로 입장하는 과목이라 선생님 명단에 있는 이름으로만 바꿀 수 있습니다.' });
  }
  const before = req.student.name;
  req.student.name = name;
  saveState();
  pushStudent(req.student);
  logEvent('rename', { ...studentCtx(req.student), detail: `${before} → ${name}` });
  res.json({ student: publicStudent(req.student) });
});

const upload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(UPLOAD_DIR, req.course.id, req.student.id);
      fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
    },
    filename(req, file, cb) {
      // busboy 는 파일명을 latin1 로 해석하므로 UTF-8 로 복원 (한글 파일명)
      const original = Buffer.from(file.originalname, 'latin1').toString('utf8');
      file.originalname = original.normalize('NFC');
      file.fileId = newId();
      const ext = extOf(original);
      cb(null, `${file.fileId}${ext ? '.' + ext : ''}`);
    },
  }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: MAX_FILES_PER_UPLOAD },
  fileFilter(req, file, cb) {
    const ext = extOf(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    if (!ALLOWED_EXT.has(ext)) return cb(Object.assign(new Error(`지원하지 않는 파일 형식입니다: .${ext || '?'}`), { status: 415 }));
    cb(null, true);
  },
});

// 제출할 과제 확인 (없으면 '기타' 제출). 마감된 과제면 응답을 보내고 null
function pickAssignment(req, res, id) {
  if (!id) return { a: null, late: false };
  const a = state.assignments[id];
  if (!a || a.courseId !== req.course.id) {
    res.status(404).json({ error: '과제를 찾을 수 없습니다. 새로고침해 주세요.' });
    return null;
  }
  const st = assignmentState(a);
  if (st === 'closed') {
    res.status(403).json({ error: `'${a.title}' 과제는 마감되었습니다.` });
    return null;
  }
  return { a, late: st === 'late' };
}

app.post('/api/student/upload', requireStudent, (req, res) => {
  if (req.course.open === false) return res.status(403).json({ error: '제출이 마감되었습니다.' });
  // 업로드를 시작한 시각 기준으로 마감을 판단 (큰 파일이 마감 직후에 끝나도 정시 제출)
  const pick = pickAssignment(req, res, req.query.a);
  if (!pick) return;
  upload.array('files', MAX_FILES_PER_UPLOAD)(req, res, (err) => {
    if (err) {
      for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {});
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `파일 용량은 ${MAX_FILE_MB}MB 이하만 가능합니다.`
        : err.code === 'LIMIT_FILE_COUNT' ? `한 번에 ${MAX_FILES_PER_UPLOAD}개까지 업로드할 수 있습니다.`
          : err.message;
      return res.status(err.status || 400).json({ error: msg });
    }
    const s = req.student;
    for (const f of req.files || []) {
      s.files.push({
        id: f.fileId, name: f.originalname, ext: extOf(f.originalname), size: f.size,
        mime: f.mimetype, stored: path.relative(UPLOAD_DIR, f.path), uploadedAt: Date.now(),
        assignmentId: pick.a?.id || null, late: pick.late,
      });
    }
    saveState();
    pushStudent(s);
    touchTeamOf(s);
    if (req.files?.length) logEvent('upload', { ...studentCtx(s), ...assignCtx(pick.a?.id), late: pick.late || undefined, files: req.files.map((f) => ({ name: f.originalname, size: f.size })), ip: req.ip });
    res.json({ student: publicStudent(s) });
    // 교사가 열어볼 때 바로 보이도록 문서는 미리 PDF 로 변환 (백그라운드, 순차 처리)
    if (canConvert) {
      for (const f of req.files || []) {
        if (CONVERTIBLE_EXT.has(extOf(f.originalname))) convertToPdf(f.path).catch(() => {});
      }
    }
  });
});

// 링크 제출: 파일 대신 주소만 저장 (ext 'link' 로 두면 화면에서 🔗 아이콘으로 표시됨)
app.post('/api/student/links', requireStudent, (req, res) => {
  if (req.course.open === false) return res.status(403).json({ error: '제출이 마감되었습니다.' });
  // 여러 개를 한 번에: { links: [{ url, title }] } (예전 방식 { url, title } 도 받음)
  const raw = Array.isArray(req.body?.links) ? req.body.links : [{ url: req.body?.url, title: req.body?.title }];
  if (!raw.length) return res.status(400).json({ error: '제출할 링크를 넣어 주세요.' });
  if (raw.length > MAX_FILES_PER_UPLOAD) return res.status(400).json({ error: `한 번에 ${MAX_FILES_PER_UPLOAD}개까지 제출할 수 있습니다.` });
  const items = [];
  for (const [i, l] of raw.entries()) {
    const url = normalizeUrl(l?.url);
    if (!url) {
      const which = raw.length > 1 ? `${i + 1}번째 링크가 ` : '';
      return res.status(400).json({ error: `${which}올바른 인터넷 주소가 아닙니다. (예: https://docs.google.com/…)` });
    }
    if (!items.some((x) => x.url === url)) items.push({ url, title: l?.title });
  }
  const pick = pickAssignment(req, res, req.body?.assignmentId);
  if (!pick) return;
  const s = req.student;
  // 같은 과제(또는 '기타')에 이미 낸 주소는 다시 받지 않음 (끝의 / 차이는 같은 주소로 봄)
  const aid = pick.a?.id || null;
  const sameUrl = (u) => u.replace(/\/+$/, '');
  const already = new Set(s.files.filter((f) => f.kind === 'link' && (f.assignmentId || null) === aid).map((f) => sameUrl(f.url)));
  const fresh = items.filter((x) => !already.has(sameUrl(x.url)));
  const skipped = items.length - fresh.length;
  if (!fresh.length) {
    return res.status(409).json({ error: items.length > 1 ? '모두 이미 제출한 링크입니다.' : '이미 제출한 링크입니다.', skipped });
  }
  const now = Date.now();
  for (const { url, title } of fresh) {
    s.files.push({
      id: newId(), kind: 'link', url, name: linkTitle(url, title), ext: 'link', size: 0,
      mime: '', stored: null, uploadedAt: now, assignmentId: pick.a?.id || null, late: pick.late,
    });
  }
  saveState();
  pushStudent(s);
  touchTeamOf(s);
  logEvent('link', { ...studentCtx(s), ...assignCtx(pick.a?.id), late: pick.late || undefined, links: s.files.slice(-fresh.length).map((f) => ({ name: f.name, url: f.url })), ip: req.ip });
  res.json({ student: publicStudent(s), added: fresh.length, skipped });
});

// ---------------------------------------------------------------------------
// 휴지통: 지운 제출물은 바로 없애지 않고 TRASH_DAYS 일 동안 보관 (되살리기·내려받기 가능)
// ---------------------------------------------------------------------------
async function trashFile(s, f, reason, by) {
  const id = newId();
  let stored = null;
  if (f.stored) {
    const abs = path.join(UPLOAD_DIR, f.stored);
    const dest = path.join(TRASH_DIR, `${id}${f.ext ? '.' + f.ext : ''}`);
    try {
      await fsp.mkdir(TRASH_DIR, { recursive: true });
      await fsp.rename(abs, dest);
      stored = path.relative(DATA_DIR, dest);
    } catch { /* 원본이 이미 없으면 기록만 남김 */ }
    await fsp.rm(abs + '.pdf', { force: true });
  }
  const c = state.courses[s.courseId];
  state.trash[id] = {
    id, file: { ...f }, stored, deletedAt: Date.now(), reason, by,
    courseId: s.courseId, courseName: c?.name || '', studentId: s.id, studentName: s.name, seat: s.seat,
    assignmentTitle: state.assignments[f.assignmentId]?.title || '',
  };
  return state.trash[id];
}
const publicTrash = (t) => ({
  id: t.id, name: t.file.name, kind: t.file.kind || 'file', url: t.file.url || null, ext: t.file.ext, size: t.file.size,
  uploadedAt: t.file.uploadedAt, late: !!t.file.late, deletedAt: t.deletedAt, expiresAt: t.deletedAt + TRASH_DAYS * 86400000,
  reason: t.reason, by: t.by, courseId: t.courseId, courseName: state.courses[t.courseId]?.name || t.courseName,
  studentId: t.studentId, studentName: t.studentName, seat: t.seat, assignmentTitle: t.assignmentTitle,
  hasFile: !!t.stored, canRestore: !!state.students[t.studentId],
});
async function purgeTrash(t) {
  if (t.stored) await fsp.rm(path.join(DATA_DIR, t.stored), { force: true });
  delete state.trash[t.id];
}
const fileLog = (f) => ({ name: f.name, size: f.size, kind: f.kind || 'file', ...(f.url ? { url: f.url } : {}), ...assignCtx(f.assignmentId) });

// by: 'student' | 'teacher', reason: 사람이 읽는 설명 (활동 기록·휴지통에 표시)
async function removeFileRecord(s, fileId, reason = '삭제', by = 'teacher') {
  const idx = s.files.findIndex((f) => f.id === fileId);
  if (idx < 0) return false;
  const f = s.files[idx];
  await trashFile(s, f, reason, by);
  s.files.splice(s.files.indexOf(f), 1);
  dropAnalysis(f.id);
  logEvent('file_delete', { ...studentCtx(s), ...fileLog(f), by, reason });
  return true;
}

app.delete('/api/student/files/:fileId', requireStudent, async (req, res) => {
  const f = req.student.files.find((x) => x.id === req.params.fileId);
  const a = f?.assignmentId && state.assignments[f.assignmentId];
  if (a && assignmentState(a) === 'closed') return res.status(403).json({ error: '마감된 과제의 제출물은 지울 수 없습니다.' });
  if (!(await removeFileRecord(req.student, req.params.fileId, '학생이 직접 삭제', 'student'))) return res.status(404).json({ error: '파일이 없습니다.' });
  saveState();
  pushStudent(req.student);
  touchTeamOf(req.student);
  res.json({ student: publicStudent(req.student) });
});

// ---------------------------------------------------------------------------
// 파일 제공 (학생 본인 또는 교사)
// ---------------------------------------------------------------------------
function resolveFileAccess(req) {
  const fileId = req.params.fileId;
  const owner = Object.values(state.students).find((s) => s.files.some((f) => f.id === fileId));
  if (!owner) return null;
  const t = req.query.t || '';
  const g = guestByToken(t);
  const isMaster = masterTokens.has(t) || (g && guestSees(g, owner.courseId));
  const file = owner.files.find((f) => f.id === fileId);
  if (!isMaster && owner.token !== t) {
    // 팀 과제는 같은 팀 학생도 볼 수 있음
    const me = t && Object.values(state.students).find((x) => x.token === t);
    const team = me && teamOf(me.id);
    if (!(team && team.memberIds.includes(owner.id) && state.assignments[file.assignmentId]?.team)) return null;
  }
  return { owner, file };
}

// HTML 은 토큰 없는 짧은 서명 주소(10분)로만 열고, 격리(sandbox)해서 이 사이트의 로그인 정보에 접근 못 하게 함
const VIEW_KEY = crypto.randomBytes(32);
const viewSig = (kind, id, exp) => crypto.createHmac('sha256', VIEW_KEY).update(`${kind}:${id}:${exp}`).digest('base64url');
function viewUrl(kind, id) {
  const exp = Date.now() + 10 * 60000;
  return `/view/${kind}/${id}?e=${exp}&s=${viewSig(kind, id, exp)}`;
}
function sendSafe(res, abs, ext) {
  const headers = { 'Content-Type': mimeOf(ext), 'X-Content-Type-Options': 'nosniff' };
  if (isHtml(ext)) {
    headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock';
    headers['Cache-Control'] = 'no-store';
  }
  res.sendFile(abs, { headers });
}
app.get('/view/:kind/:id', (req, res) => {
  const { kind, id } = req.params;
  const exp = Number(req.query.e);
  const sig = String(req.query.s || '');
  const good = viewSig(kind, id, exp);
  if (!(exp > Date.now()) || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) {
    return res.status(403).type('text/plain; charset=utf-8').send('보기 주소가 만료되었습니다. 원래 화면에서 다시 열어 주세요.');
  }
  let rec = null;
  let base = UPLOAD_DIR;
  if (kind === 'f') rec = findFile(id)?.f;
  else if (kind === 'm') { rec = state.materials[id]; base = DATA_DIR; }
  else if (kind === 't') { const [pid, aid] = id.split('.'); rec = state.posts[pid]?.attachments?.find((x) => x.id === aid); base = DATA_DIR; }
  else if (kind === 'a') { const [mid, aid] = id.split('.'); rec = state.messages[mid]?.attachments?.find((x) => x.id === aid); base = DATA_DIR; }
  if (!rec?.stored || !isHtml(rec.ext)) return res.status(404).send('파일을 찾을 수 없습니다.');
  sendSafe(res, path.join(base, rec.stored), rec.ext);
});

app.get('/files/:fileId', (req, res) => {
  const a = resolveFileAccess(req);
  if (!a) return res.status(404).send('파일을 찾을 수 없습니다.');
  if (a.file.kind === 'link') return res.redirect(302, a.file.url);
  const abs = path.join(UPLOAD_DIR, a.file.stored);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.query.download) return res.download(abs, a.file.name);
  if (isHtml(a.file.ext)) return res.redirect(302, viewUrl('f', a.file.id));
  sendSafe(res, abs, a.file.ext);
});

// LibreOffice 로 문서를 PDF 로 변환 (순차 처리 + 결과 캐시)
let convertQueue = Promise.resolve();
const PROFILE_DIR = path.join(os.tmpdir(), 'lecture-board-lo-profile');
function convertToPdf(abs) {
  const out = abs + '.pdf';
  const job = convertQueue.then(async () => {
    if (fs.existsSync(out)) return out;
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'conv-'));
    try {
      await new Promise((resolve, reject) => {
        execFile(sofficePath, [
          `-env:UserInstallation=${pathToFileURL(PROFILE_DIR).href}`,
          '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', tmpDir, abs,
        ], { timeout: 120000 }, (err) => (err ? reject(err) : resolve()));
      });
      const produced = path.join(tmpDir, path.basename(abs).replace(/\.[^.]+$/, '') + '.pdf');
      if (!fs.existsSync(produced)) throw new Error('변환 결과가 없습니다.');
      // 변환 중에 원본이 삭제됐으면 결과도 버림
      if (!fs.existsSync(abs)) throw new Error('원본이 삭제되었습니다.');
      await fsp.copyFile(produced, out);
      return out;
    } finally {
      fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
  convertQueue = job.catch(() => {});
  return job;
}

// 설치만 되어 있고 문서 모듈이 빠진 LibreOffice 도 있으므로 시작 시 실제 변환을 한 번 시험
let canConvert = false;
async function selfTestConvert() {
  if (!sofficePath) return;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lo-test-'));
  const file = path.join(dir, 'test.txt');
  await fsp.writeFile(file, 'test');
  try {
    await convertToPdf(file);
    canConvert = true;
  } catch { /* 변환 불가 */ }
  await fsp.rm(dir, { recursive: true, force: true });
  console.log(`    PDF 변환(LibreOffice): ${canConvert ? '사용 가능' : '사용 불가 — 문서는 브라우저 간이 미리보기로 표시'}`);
}

app.get('/files/:fileId/pdf', async (req, res) => {
  const a = resolveFileAccess(req);
  if (!a) return res.status(404).send('파일을 찾을 수 없습니다.');
  if (!canConvert || !CONVERTIBLE_EXT.has(a.file.ext)) return res.status(415).send('PDF 변환을 지원하지 않습니다.');
  try {
    const out = await convertToPdf(path.join(UPLOAD_DIR, a.file.stored));
    res.type('pdf').sendFile(out);
  } catch (e) {
    res.status(500).send('PDF 변환에 실패했습니다.');
  }
});

// ---------------------------------------------------------------------------
// 교사(마스터) API
// ---------------------------------------------------------------------------
// 로그인 무차별 대입 방지: 15분 동안 IP 당 10회, 전체 100회 실패 시 잠시 차단
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginFails = new Map(); // ip -> { count, since }
let globalFails = { count: 0, since: Date.now() };
function tooManyLoginFails(ip) {
  const now = Date.now();
  if (now - globalFails.since > LOGIN_WINDOW_MS) globalFails = { count: 0, since: now };
  const f = loginFails.get(ip);
  if (f && now - f.since > LOGIN_WINDOW_MS) loginFails.delete(ip);
  return (loginFails.get(ip)?.count || 0) >= 10 || globalFails.count >= 100;
}
function recordLoginFail(ip) {
  const f = loginFails.get(ip) || { count: 0, since: Date.now() };
  f.count++;
  loginFails.set(ip, f);
  globalFails.count++;
  if (loginFails.size > 10000) loginFails.clear();
}

app.post('/api/master/login', (req, res) => {
  const ip = req.ip || 'unknown';
  if (tooManyLoginFails(ip)) {
    return res.status(429).json({ error: '로그인 시도가 너무 많습니다. 15분 후 다시 시도하세요.' });
  }
  const ua = String(req.get('user-agent') || '').slice(0, 160);
  if (!verifyPassword(req.body.password || '', state.passwordHash)) {
    recordLoginFail(ip);
    logEvent('teacher_login_fail', { ip, ua });
    return res.status(401).json({ error: '비밀번호가 올바르지 않습니다.' });
  }
  loginFails.delete(ip);
  const token = newToken();
  masterTokens.add(token);
  logEvent('teacher_login', { ip, ua });
  res.json({ token });
});

// 모든 기기에서 교사 로그아웃 (지금 이 기기도 다시 로그인해야 함)
app.post('/api/master/logout-all', requireMaster, (req, res) => {
  masterTokens.clear();
  io.in('master').disconnectSockets(true);
  logEvent('teacher_logout_all', { ip: req.ip });
  res.json({ ok: true });
});

app.post('/api/master/logout', requireMaster, (req, res) => {
  masterTokens.delete(getToken(req, 'x-master-token'));
  res.json({ ok: true });
});

app.post('/api/master/password', requireMaster, (req, res) => {
  const pw = String(req.body.password || '');
  if (pw.length < 4) return res.status(400).json({ error: '비밀번호는 4자 이상이어야 합니다.' });
  state.passwordHash = hashPassword(pw);
  delete state.usingDefaultPassword;
  saveState();
  // 비밀번호를 바꾸면 다른 기기의 로그인은 모두 끊음 (지금 기기만 유지)
  const mine = getToken(req, 'x-master-token');
  masterTokens.clear();
  masterTokens.add(mine);
  for (const sock of io.sockets.sockets.values()) {
    if (sock.data.role === 'master' && sock.handshake.auth?.token !== mine) sock.disconnect(true);
  }
  logEvent('password_change', { ip: req.ip });
  res.json({ ok: true });
});

app.get('/api/master/state', requireMaster, (req, res) => {
  res.json({
    siteTitle: state.siteTitle,
    courses: Object.values(state.courses).sort((a, b) => a.createdAt - b.createdAt).map(masterCourse),
    students: Object.values(state.students).map(publicStudent),
    joinRequests: Object.values(state.joinRequests).filter((r) => r.status === 'pending').map(publicRequest),
    materials: Object.values(state.materials).map(publicMaterial),
    assignments: Object.values(state.assignments).map(publicAssignment),
    iceServers: ICE_SERVERS,
    analyses: Object.values(state.analyses).filter((a) => findFile(a.fileId)).map(publicAnalysis),
    messages: Object.values(state.messages).map(teacherMessage),
    teams: Object.values(state.teams).map(publicTeam),
    analysisInfo: analysisInfo(),
    publicUrl,
    publicUrlSource,
    lanUrls: lanUrls(),
    canConvert,
    usingDefaultPassword: !!state.usingDefaultPassword,
    maxFileMB: MAX_FILE_MB,
    allowedExt: [...ALLOWED_EXT],
    inbox: inbox.map(publicInbox),
    guests: Object.values(state.guests).map(publicGuest),
    mailboxes: Object.values(state.mailboxes).map(publicMailbox),
    codeAllToken: ensureCodeAllToken(),
    inboxKey: ensureInboxKey(),
    inboxTtlMin: INBOX_TTL_MIN,
    inboxImap: imapStatus,
    googleOtp: googleOtpStatus(),
  });
});

app.patch('/api/master/site', requireMaster, (req, res) => {
  const title = cleanText(req.body.siteTitle, 60);
  if (!title) return res.status(400).json({ error: '홈페이지 이름을 입력해 주세요.' });
  state.siteTitle = title;
  saveState();
  toMasters('site:update', { siteTitle: title });
  io.emit('site:update', { siteTitle: title });
  res.json({ siteTitle: title });
});

const clampMax = (n) => Math.min(MAX_STUDENTS, Math.max(1, Math.round(Number(n) || 30)));

app.post('/api/master/courses', requireMaster, (req, res) => {
  const name = cleanText(req.body.name, 60) || '새 과목';
  const c = {
    id: newId(), name, code: newJoinCode(), maxStudents: clampMax(req.body.maxStudents),
    open: true, createdAt: Date.now(),
    joinMode: JOIN_MODES.has(req.body.joinMode) && req.body.joinMode !== 'roster' ? req.body.joinMode : 'approve', // 새 과목은 기본으로 교사 승인 후 입장
  };
  state.courses[c.id] = c;
  saveState();
  toMasters('course:update', masterCourse(c));
  res.json({ course: masterCourse(c) });
});

function getCourse(req, res) {
  const c = state.courses[req.params.id];
  if (!c) res.status(404).json({ error: '과목을 찾을 수 없습니다.' });
  return c;
}

app.patch('/api/master/courses/:id', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  if (req.body.name !== undefined) {
    const name = cleanText(req.body.name, 60);
    if (!name) return res.status(400).json({ error: '과목명을 입력해 주세요.' });
    c.name = name;
  }
  if (req.body.maxStudents !== undefined) {
    const n = clampMax(req.body.maxStudents);
    const registered = studentsOf(c.id);
    const maxSeat = registered.reduce((m, s) => Math.max(m, s.seat), 0);
    if (n < maxSeat) {
      return res.status(400).json({ error: `현재 ${maxSeat}번 자리까지 학생이 있어 ${maxSeat}명 미만으로 줄일 수 없습니다.` });
    }
    c.maxStudents = n;
  }
  if (req.body.open !== undefined) c.open = !!req.body.open;
  if (req.body.sharedPc !== undefined) c.sharedPc = !!req.body.sharedPc; // 공용 PC 모드: 학생 기기에 입장 정보를 남기지 않음
  // 입장 방식: open(코드만 알면) / approve(교사 승인 후) / roster(명단에 있는 이름만)
  const mode = req.body.joinMode !== undefined ? req.body.joinMode : (c.joinMode || 'open');
  if (!JOIN_MODES.has(mode)) return res.status(400).json({ error: '입장 방식이 올바르지 않습니다.' });
  let roster = c.roster || [];
  if (req.body.roster !== undefined) {
    const raw = Array.isArray(req.body.roster) ? req.body.roster : String(req.body.roster).split(/[\n,]/);
    const seen = new Set();
    roster = raw.map((n) => cleanText(n, 30)).filter((n) => n && !seen.has(nameKey(n)) && seen.add(nameKey(n))).slice(0, 300);
  }
  if (mode === 'roster' && !roster.length) return res.status(400).json({ error: '명단 입장을 쓰려면 학생 이름을 한 명 이상 넣어 주세요.' });
  c.joinMode = mode;
  c.roster = roster;
  saveState();
  toMasters('course:update', masterCourse(c));
  toCourse(c.id, 'course:update', publicCourse(c));
  res.json({ course: masterCourse(c) });
});

app.post('/api/master/courses/:id/regen-code', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  c.code = newJoinCode();
  saveState();
  toMasters('course:update', masterCourse(c));
  res.json({ course: masterCourse(c) });
});

// 수업 시작: 새 입장 코드 발급 + 입장·제출 열기 (이미 입장한 학생은 그대로 유지)
app.post('/api/master/courses/:id/start', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  c.code = newJoinCode();
  c.open = true;
  c.sessionStartedAt = Date.now();
  c.sessionEndedAt = null;
  for (const m of materialsOfCourse(c.id)) {
    if (m.archived) continue;
    notifyMaterialTargets(m, 'material:remove', () => ({ id: m.id })); // 보관 전에 대상 학생에게 알림
    m.archived = true;
    toMasters('material:update', publicMaterial(m));
  }
  saveState();
  toMasters('course:update', masterCourse(c));
  toCourse(c.id, 'course:update', publicCourse(c));
  res.json({ course: masterCourse(c) });
});

// 수업 종료: 입장·제출 마감 (코드를 알아도 새로 들어오거나 제출할 수 없음)
app.post('/api/master/courses/:id/end', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  c.open = false;
  c.sessionEndedAt = Date.now();
  saveState();
  toMasters('course:update', masterCourse(c));
  toCourse(c.id, 'course:update', publicCourse(c));
  res.json({ course: masterCourse(c) });
});

async function removeStudent(s, reason = '학생 삭제') {
  for (const f of [...s.files]) { await trashFile(s, f, reason, 'teacher'); dropAnalysis(f.id); }
  logEvent('student_delete', { ...studentCtx(s), count: s.files.length, reason });
  dropMessages((m) => m.studentId === s.id);
  const team = teamOf(s.id);
  if (team) { team.memberIds = team.memberIds.filter((id) => id !== s.id); emitTeam(team); }
  delete state.students[s.id];
  await fsp.rm(path.join(UPLOAD_DIR, s.courseId, s.id), { recursive: true, force: true });
  toStudent(s.id, 'kicked', {});
  io.in(`student:${s.id}`).disconnectSockets(true);
  online.delete(s.id);
  toMasters('student:remove', { id: s.id, courseId: s.courseId });
}

// 제출물만 비우기: 학생 등록(이름·PIN·전용 링크)은 그대로 두고 파일·링크만 삭제 (match 로 범위 지정)
async function clearSubmissions(courseId, match = () => true, reason = '제출물 비우기') {
  let removed = 0;
  for (const s of studentsOf(courseId)) {
    const ids = s.files.filter(match).map((f) => f.id);
    for (const id of ids) if (await removeFileRecord(s, id, reason, 'teacher')) removed++;
    if (ids.length) { pushStudent(s); toStudent(s.id, 'student:update', publicStudent(s)); }
    if (ids.length) touchTeamOf(s);
  }
  saveState();
  return removed;
}
app.post('/api/master/courses/:id/clear-submissions', requireMaster, async (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  const removed = await clearSubmissions(c.id);
  logEvent('clear_submissions', { ...courseCtx(c), count: removed });
  res.json({ removed });
});
app.post('/api/master/assignments/:id/clear-submissions', requireMaster, async (req, res) => {
  const a = state.assignments[req.params.id];
  if (!a) return res.status(404).json({ error: '과제를 찾을 수 없습니다.' });
  const removed = await clearSubmissions(a.courseId, (f) => f.assignmentId === a.id, `제출물 비우기 (${a.title})`);
  logEvent('clear_submissions', { ...courseCtx(state.courses[a.courseId]), ...assignCtx(a.id), count: removed });
  res.json({ removed });
});

// 과목 초기화: 학생/파일 전부 삭제 (과목 설정은 유지)
app.post('/api/master/courses/:id/clear', requireMaster, async (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  logEvent('course_clear', courseCtx(c));
  for (const s of studentsOf(c.id)) await removeStudent(s, '과목 초기화');
  await fsp.rm(path.join(UPLOAD_DIR, c.id), { recursive: true, force: true });
  // 보낸 자료는 과목 콘텐츠이므로 유지하고, 학생별 확인 기록과 개별 대상만 초기화
  for (const m of materialsOfCourse(c.id)) {
    m.seen = {};
    if (Array.isArray(m.target)) m.target = [];
    toMasters('material:update', publicMaterial(m));
  }
  saveState();
  res.json({ ok: true });
});

app.delete('/api/master/courses/:id', requireMaster, async (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  logEvent('course_delete', courseCtx(c));
  for (const s of studentsOf(c.id)) await removeStudent(s, '과목 삭제');
  await fsp.rm(path.join(UPLOAD_DIR, c.id), { recursive: true, force: true });
  for (const r of Object.values(state.joinRequests)) if (r.courseId === c.id) delete state.joinRequests[r.id];
  for (const m of materialsOfCourse(c.id)) delete state.materials[m.id];
  for (const a of assignmentsOf(c.id)) delete state.assignments[a.id];
  dropMessages((m) => m.courseId === c.id);
  await fsp.rm(path.join(MSG_DIR, c.id), { recursive: true, force: true });
  for (const t of teamsOf(c.id)) await removeTeam(t);
  await fsp.rm(path.join(TEAM_DIR, c.id), { recursive: true, force: true });
  await fsp.rm(path.join(MATERIAL_DIR, c.id), { recursive: true, force: true });
  delete state.courses[c.id];
  for (const g of Object.values(state.guests)) if (g.courseId === c.id) dropGuest(g.id);
  saveState();
  toMasters('course:remove', { id: c.id });
  pushGuests();
  res.json({ ok: true });
});

app.delete('/api/master/students/:id', requireMaster, async (req, res) => {
  const s = state.students[req.params.id];
  if (!s) return res.status(404).json({ error: '학생을 찾을 수 없습니다.' });
  await removeStudent(s, '교사가 학생 삭제');
  saveState();
  res.json({ ok: true });
});

// 교사가 학생의 제출물을 확인함 → 이후 올라오는 파일만 NEW 로 표시
app.post('/api/master/students/:id/reviewed', requireMaster, (req, res) => {
  const s = state.students[req.params.id];
  if (!s) return res.status(404).json({ error: '학생을 찾을 수 없습니다.' });
  s.reviewedAt = Date.now();
  saveState();
  pushStudent(s);
  res.json({ ok: true });
});

app.delete('/api/master/students/:id/files/:fileId', requireMaster, async (req, res) => {
  const s = state.students[req.params.id];
  if (!s || !(await removeFileRecord(s, req.params.fileId, '교사가 삭제', 'teacher'))) return res.status(404).json({ error: '파일이 없습니다.' });
  saveState();
  pushStudent(s);
  toStudent(s.id, 'student:update', publicStudent(s));
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 교사 → 학생 자료 보내기
//   kind:   'file'(파일) 또는 'link'(URL — 파일 없이 주소만 저장)
//   target: 'all'(과목 전체, 나중에 입장한 학생 포함) 또는 학생 id 배열
//   seen:   { studentId: 처음 연 시각 } — 교사 화면의 '확인' 표시
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 메시지: 공지(과목 전체) · 학생 개인 메시지 · 학생 문의 (교사 ↔ 학생 1:1, 참관자에게는 안 보임)
// ---------------------------------------------------------------------------
// { id, courseId, studentId(null=공지), from: 'teacher'|'student', kind: 'notice'|'dm'|'feedback'|'question',
//   text, at, readAt(받는 쪽이 읽은 시각), reads(공지: 학생별 읽은 시각), analysisId?,
//   attachments?: [{ id, name, ext, size, stored(DATA_DIR 기준) }] — 여러 학생에게 보내면 같은 파일을 함께 가리킴 }
const MSG_MAX = 2000;
const publicAttachments = (m) => (m.attachments || []).map(({ id, name, ext, size }) => ({ id, name, ext, size }));
const teacherMessage = (m) => ({
  id: m.id, courseId: m.courseId, studentId: m.studentId, from: m.from, kind: m.kind, text: m.text, at: m.at,
  readAt: m.readAt || null, reads: m.studentId ? undefined : Object.keys(m.reads || {}).length,
  attachments: publicAttachments(m),
});
const studentMessage = (m, sid) => ({
  id: m.id, from: m.from, kind: m.kind, text: m.text, at: m.at,
  read: m.studentId ? !!m.readAt : !!m.reads?.[sid], // 교사 메시지를 내가 읽었는지 / 내 문의를 교사가 읽었는지
  attachments: publicAttachments(m),
});
const messagesForStudent = (st) => Object.values(state.messages)
  .filter((m) => m.courseId === st.courseId && (m.studentId === st.id || (!m.studentId && m.at >= (st.joinedAt || 0) - 7 * 86400000)))
  .sort((a, b) => a.at - b.at).map((m) => studentMessage(m, st.id));
function deliverMessage(m) {
  io.to('master').emit('message:update', teacherMessage(m));
  if (m.studentId) toStudent(m.studentId, 'message:new', studentMessage(m, m.studentId));
  else for (const st of studentsOf(m.courseId)) toStudent(st.id, 'message:new', studentMessage(m, st.id));
}
function newMessage(fields) {
  const m = { id: newId(), at: Date.now(), readAt: null, ...fields };
  if (!m.studentId) m.reads = {};
  state.messages[m.id] = m;
  saveState();
  deliverMessage(m);
  return m;
}
// 메시지 삭제 + 더 이상 어떤 메시지도 가리키지 않는 첨부 파일 삭제
function dropMessages(match) {
  const gone = [];
  for (const m of Object.values(state.messages)) if (match(m)) { delete state.messages[m.id]; gone.push(m); }
  const used = new Set(Object.values(state.messages).flatMap((m) => (m.attachments || []).map((x) => x.stored)));
  for (const m of gone) for (const x of m.attachments || []) if (!used.has(x.stored)) fs.rm(path.join(DATA_DIR, x.stored), { force: true }, () => {});
  return gone;
}
const msgText = (t) => cleanMultiline(t, MSG_MAX);

const msgUpload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(MSG_DIR, req.course.id);
      fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
    },
    filename(req, file, cb) {
      const original = Buffer.from(file.originalname, 'latin1').toString('utf8');
      file.originalname = original.normalize('NFC');
      file.fileId = newId();
      const ext = extOf(original);
      cb(null, `${file.fileId}${ext ? '.' + ext : ''}`);
    },
  }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 10 },
  fileFilter(req, file, cb) {
    const ext = extOf(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    if (!ALLOWED_EXT.has(ext)) return cb(Object.assign(new Error(`지원하지 않는 파일 형식입니다: .${ext || '?'}`), { status: 415 }));
    cb(null, true);
  },
});
// JSON 또는 파일 첨부(multipart) 모두 받음 (교사 10개, 학생 문의 5개)
const parseMessageBody = (max = 10) => (req, res, next) => {
  if (!req.is('multipart/form-data')) return next();
  msgUpload.array('files', max)(req, res, (err) => {
    if (!err) return next();
    for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {});
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `파일 용량은 ${MAX_FILE_MB}MB 이하만 가능합니다.`
      : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? `파일은 한 번에 ${max}개까지 보낼 수 있습니다.`
        : err.message;
    res.status(err.status || 400).json({ error: msg });
  });
};
const toAttachments = (files) => files.map((f) => ({ id: f.fileId, name: f.originalname, ext: extOf(f.originalname), size: f.size, stored: path.relative(DATA_DIR, f.path) }));

// 교사 → 공지(전체) 또는 선택한 학생들에게 개인 메시지 (파일 첨부 가능)
app.post('/api/master/courses/:id/messages', requireMaster, (req, res, next) => {
  const c = getCourse(req, res);
  if (!c) return;
  req.course = c;
  next();
}, parseMessageBody(10), (req, res) => {
  const c = req.course;
  const files = req.files || [];
  const fail = (status, error) => { for (const f of files) fs.rm(f.path, { force: true }, () => {}); res.status(status).json({ error }); };
  const text = msgText(req.body?.text);
  if (!text && !files.length) return fail(400, '보낼 내용이나 파일을 넣어 주세요.');
  let ids = req.body?.studentIds;
  if (typeof ids === 'string') { try { ids = JSON.parse(ids); } catch { ids = null; } }
  ids = Array.isArray(ids) && ids.length ? ids : null;
  const attachments = toAttachments(files);
  const extra = attachments.length ? { attachments } : {};
  if (!ids) return res.json({ messages: [teacherMessage(newMessage({ courseId: c.id, studentId: null, from: 'teacher', kind: 'notice', text, ...extra }))] });
  const targets = ids.map((id) => state.students[id]).filter((st) => st && st.courseId === c.id);
  if (!targets.length) return fail(400, '받을 학생을 골라 주세요.');
  const analysis = req.body?.analysisId && Object.values(state.analyses).find((x) => x.id === req.body.analysisId);
  const out = targets.map((st) => newMessage({
    courseId: c.id, studentId: st.id, from: 'teacher', kind: analysis ? 'feedback' : 'dm', text, analysisId: analysis?.id || undefined, ...extra,
  }));
  if (analysis) { analysis.sentAt = Date.now(); saveState(); pushAnalysis(analysis); }
  res.json({ messages: out.map(teacherMessage) });
});
// 첨부 파일 열기: 교사, 또는 받은 학생(공지는 그 과목 학생). HTML 은 격리 보기 주소로
app.get('/msgfiles/:msgId/:attId', (req, res) => {
  const m = state.messages[req.params.msgId];
  const att = m?.attachments?.find((x) => x.id === req.params.attId);
  const t = String(req.query.t || '');
  let ok = false;
  if (att && masterTokens.has(t)) ok = true;
  else if (att) {
    const s = t && Object.values(state.students).find((x) => x.token === t);
    ok = !!s && s.courseId === m.courseId && (m.studentId ? m.studentId === s.id : true);
  }
  if (!ok) return res.status(404).send('파일을 찾을 수 없습니다.');
  const abs = path.join(DATA_DIR, att.stored);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.query.download) return res.download(abs, att.name);
  if (isHtml(att.ext)) return res.redirect(302, viewUrl('a', `${m.id}.${att.id}`));
  sendSafe(res, abs, att.ext);
});
app.get('/msgfiles/:msgId/:attId/pdf', async (req, res) => {
  const m = state.messages[req.params.msgId];
  const att = m?.attachments?.find((x) => x.id === req.params.attId);
  const t = String(req.query.t || '');
  const s = !masterTokens.has(t) && t && Object.values(state.students).find((x) => x.token === t);
  const ok = att && (masterTokens.has(t) || (s && s.courseId === m.courseId && (!m.studentId || m.studentId === s.id)));
  if (!ok) return res.status(404).send('파일을 찾을 수 없습니다.');
  if (!canConvert || !CONVERTIBLE_EXT.has(att.ext)) return res.status(415).send('PDF 변환을 지원하지 않습니다.');
  try {
    res.type('pdf').sendFile(await convertToPdf(path.join(DATA_DIR, att.stored)));
  } catch {
    res.status(500).send('PDF 변환에 실패했습니다.');
  }
});
// 교사가 학생 문의를 읽음
app.post('/api/master/students/:id/messages/read', requireMaster, (req, res) => {
  const st = state.students[req.params.id];
  if (!st) return res.status(404).json({ error: '학생을 찾을 수 없습니다.' });
  const now = Date.now();
  for (const m of Object.values(state.messages)) {
    if (m.studentId !== st.id || m.from !== 'student' || m.readAt) continue;
    m.readAt = now;
    io.to('master').emit('message:update', teacherMessage(m));
    toStudent(st.id, 'message:update', studentMessage(m, st.id));
  }
  saveState();
  res.json({ ok: true });
});
app.delete('/api/master/messages/:id', requireMaster, (req, res) => {
  const m = state.messages[req.params.id];
  if (!m) return res.status(404).json({ error: '메시지를 찾을 수 없습니다.' });
  dropMessages((x) => x.id === m.id);
  saveState();
  io.to('master').emit('message:remove', { id: m.id });
  if (m.studentId) toStudent(m.studentId, 'message:remove', { id: m.id });
  else toCourse(m.courseId, 'message:remove', { id: m.id });
  res.json({ ok: true });
});

// 학생 → 선생님 문의 (도배 방지: 10분에 20개)
const questionTimes = new Map(); // studentId -> [시각]
// (파일 첨부 가능: 오류 화면 캡처 등 한 번에 5개)
app.post('/api/student/messages', requireStudent, (req, res, next) => {
  // 도배 검사를 먼저 해서 막힌 요청은 파일을 받지도 않음
  const now = Date.now();
  const recent = (questionTimes.get(req.student.id) || []).filter((t) => now - t < 10 * 60000);
  if (recent.length >= 20) return res.status(429).json({ error: '문의를 너무 많이 보냈습니다. 잠시 뒤 다시 보내 주세요.' });
  req.recentQuestions = recent;
  next();
}, parseMessageBody(5), (req, res) => {
  const files = req.files || [];
  const text = msgText(req.body?.text);
  if (!text && !files.length) return res.status(400).json({ error: '문의할 내용이나 파일을 넣어 주세요.' });
  req.recentQuestions.push(Date.now());
  questionTimes.set(req.student.id, req.recentQuestions);
  const m = newMessage({
    courseId: req.course.id, studentId: req.student.id, from: 'student', kind: 'question', text,
    ...(files.length ? { attachments: toAttachments(files) } : {}),
  });
  res.json({ message: studentMessage(m, req.student.id) });
});
// 학생이 선생님 메시지를 읽음
app.post('/api/student/messages/read', requireStudent, (req, res) => {
  const ids = new Set(Array.isArray(req.body?.ids) ? req.body.ids : []);
  const sid = req.student.id;
  const now = Date.now();
  for (const id of ids) {
    const m = state.messages[id];
    if (!m || m.from !== 'teacher' || m.courseId !== req.course.id) continue;
    if (m.studentId === sid && !m.readAt) m.readAt = now;
    else if (!m.studentId && !m.reads[sid]) m.reads[sid] = now;
    else continue;
    io.to('master').emit('message:update', teacherMessage(m));
  }
  saveState();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 팀 (공모전 팀 게시판): 교사가 팀을 만들고 학생을 배정. 팀원·교사만 보는 글·댓글·파일, 할 일, 팀 과제 제출물
// ---------------------------------------------------------------------------
// team: { id, courseId, name, memberIds[], contest: { name, url, dueAt } | null, createdAt }
// post: { id, courseId, teamId, author: { type: 'teacher'|'student', id }, text, attachments[], at, comments[{ id, author, text, at }] }
// task: { id, courseId, teamId, title, assigneeId, dueAt, done, doneAt, at }
const TEAM_DIR = path.join(DATA_DIR, 'teams');
const teamsOf = (courseId) => Object.values(state.teams).filter((t) => t.courseId === courseId).sort((a, b) => a.createdAt - b.createdAt);
const teamOf = (studentId) => Object.values(state.teams).find((t) => t.memberIds.includes(studentId)) || null;
const postsOf = (teamId) => Object.values(state.posts).filter((p) => p.teamId === teamId).sort((a, b) => b.at - a.at);
const tasksOf = (teamId) => Object.values(state.tasks).filter((x) => x.teamId === teamId).sort((a, b) => a.done - b.done || (a.dueAt || Infinity) - (b.dueAt || Infinity) || a.at - b.at);
const publicTeam = (t) => ({
  id: t.id, courseId: t.courseId, name: t.name, memberIds: t.memberIds, contest: t.contest || null, createdAt: t.createdAt,
  posts: postsOf(t.id).length, tasks: tasksOf(t.id).length, tasksDone: tasksOf(t.id).filter((x) => x.done).length,
});
const authorOut = (a) => (a.type === 'teacher' ? { type: 'teacher', name: '선생님' }
  : { type: 'student', id: a.id, name: state.students[a.id]?.name || '(나간 학생)', seat: state.students[a.id]?.seat || null });
const isAuthor = (a, viewer) => a.type === viewer.type && (a.type === 'teacher' || a.id === viewer.id);
// 팀 게시판 한 번에 (교사: viewer = { type: 'teacher' }, 학생: { type: 'student', id })
function teamBundle(t, viewer) {
  const members = t.memberIds.map((id) => state.students[id]).filter(Boolean);
  const teamAssignments = assignmentsOf(t.courseId).filter((a) => a.team);
  return {
    team: {
      id: t.id, name: t.name, contest: t.contest || null,
      members: members.map((s) => ({ id: s.id, name: s.name, seat: s.seat, online: (online.get(s.id) || 0) > 0 })),
    },
    posts: postsOf(t.id).map((p) => ({
      id: p.id, author: authorOut(p.author), mine: isAuthor(p.author, viewer), text: p.text, at: p.at,
      attachments: publicAttachments(p),
      comments: p.comments.map((c) => ({ id: c.id, author: authorOut(c.author), mine: isAuthor(c.author, viewer), text: c.text, at: c.at })),
    })),
    tasks: tasksOf(t.id).map(({ id, title, assigneeId, dueAt, done, doneAt, at }) => ({ id, title, assigneeId, dueAt, done, doneAt, at })),
    submissions: teamAssignments.map((a) => ({
      assignmentId: a.id, title: a.title, dueAt: a.dueAt || null, state: assignmentState(a),
      files: members.flatMap((s) => s.files.filter((f) => f.assignmentId === a.id).map((f) => ({
        ...publicFile(f), by: { id: s.id, name: s.name },
      }))).sort((x, y) => x.uploadedAt - y.uploadedAt),
    })),
  };
}
// 바뀌면 팀원·교사 화면이 다시 불러옴
function emitTeam(t, extraStudentIds = []) {
  for (const id of new Set([...t.memberIds, ...extraStudentIds])) toStudent(id, 'team:changed', { teamId: t.id });
  io.to('master').emit('team:update', publicTeam(t));
}
const touchTeamOf = (s) => { const t = teamOf(s.id); if (t) emitTeam(t); };
function dropPosts(match) {
  for (const p of Object.values(state.posts)) {
    if (!match(p)) continue;
    delete state.posts[p.id];
    for (const x of p.attachments || []) fs.rm(path.join(DATA_DIR, x.stored), { force: true }, () => {});
  }
}
async function removeTeam(t) {
  delete state.teams[t.id];
  dropPosts((p) => p.teamId === t.id);
  for (const x of Object.values(state.tasks)) if (x.teamId === t.id) delete state.tasks[x.id];
  await fsp.rm(path.join(TEAM_DIR, t.courseId, t.id), { recursive: true, force: true });
  for (const id of t.memberIds) toStudent(id, 'team:changed', { teamId: t.id });
  io.to('master').emit('team:remove', { id: t.id, courseId: t.courseId });
}
function readContest(body) {
  if (!body || !cleanText(body.name, 60)) return null;
  let url = cleanText(body.url, 500);
  if (url) {
    try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw new Error(); url = u.href; } catch { throw Object.assign(new Error('공모전 주소가 올바르지 않습니다.'), { status: 400 }); }
  }
  const due = body.dueAt == null || body.dueAt === '' ? null : Number(body.dueAt);
  if (due !== null && !(Number.isFinite(due) && due > 0)) throw Object.assign(new Error('마감 시각이 올바르지 않습니다.'), { status: 400 });
  return { name: cleanText(body.name, 60), url: url || '', dueAt: due };
}

// --- 교사: 팀 만들기·고치기·지우기
app.post('/api/master/courses/:id/teams', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  const name = cleanText(req.body?.name, 30) || `${teamsOf(c.id).length + 1}팀`;
  const t = { id: newId(), courseId: c.id, name, memberIds: [], contest: null, createdAt: Date.now() };
  state.teams[t.id] = t;
  saveState();
  emitTeam(t);
  res.json({ team: publicTeam(t) });
});
app.patch('/api/master/teams/:id', requireMaster, (req, res) => {
  const t = state.teams[req.params.id];
  if (!t) return res.status(404).json({ error: '팀을 찾을 수 없습니다.' });
  const body = req.body || {};
  if ('name' in body) {
    const name = cleanText(body.name, 30);
    if (!name) return res.status(400).json({ error: '팀 이름을 입력해 주세요.' });
    t.name = name;
  }
  if ('contest' in body) {
    try { t.contest = readContest(body.contest); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  }
  let removed = [];
  if ('memberIds' in body) {
    if (!Array.isArray(body.memberIds)) return res.status(400).json({ error: '팀원 목록이 올바르지 않습니다.' });
    const ids = [...new Set(body.memberIds.map(String))].filter((id) => state.students[id]?.courseId === t.courseId);
    removed = t.memberIds.filter((id) => !ids.includes(id));
    // 한 학생은 한 팀에만: 다른 팀에서 빼기
    for (const other of teamsOf(t.courseId)) {
      if (other.id === t.id) continue;
      const left = other.memberIds.filter((id) => !ids.includes(id));
      if (left.length !== other.memberIds.length) {
        const moved = other.memberIds.filter((id) => ids.includes(id));
        other.memberIds = left;
        emitTeam(other, moved);
      }
    }
    t.memberIds = ids;
  }
  saveState();
  emitTeam(t, removed);
  res.json({ team: publicTeam(t) });
});
app.delete('/api/master/teams/:id', requireMaster, async (req, res) => {
  const t = state.teams[req.params.id];
  if (!t) return res.status(404).json({ error: '팀을 찾을 수 없습니다.' });
  await removeTeam(t);
  saveState();
  res.json({ ok: true });
});
app.get('/api/master/teams/:id/board', requireMaster, (req, res) => {
  const t = state.teams[req.params.id];
  if (!t) return res.status(404).json({ error: '팀을 찾을 수 없습니다.' });
  res.json(teamBundle(t, { type: 'teacher' }));
});

// --- 글·댓글·할 일: 교사(어느 팀이든) 또는 그 팀 학생
// 요청한 사람과 팀을 찾아 req.team / req.viewer 에 넣음
function teamActor(teamFrom) {
  return (req, res, next) => {
    const mt = req.get('x-master-token');
    const t = teamFrom(req);
    if (mt && masterTokens.has(mt)) {
      if (!t) return res.status(404).json({ error: '찾을 수 없습니다.' });
      req.team = t; req.viewer = { type: 'teacher' };
      return next();
    }
    requireStudent(req, res, () => {
      if (!t || !t.memberIds.includes(req.student.id)) return res.status(404).json({ error: '찾을 수 없습니다.' });
      // 도배 방지: 학생은 10분에 글·댓글·할 일 60개
      const now = Date.now();
      const recent = (teamActs.get(req.student.id) || []).filter((x) => now - x < 10 * 60000);
      if (req.method !== 'GET' && recent.length >= 60) return res.status(429).json({ error: '너무 많이 올렸습니다. 잠시 뒤 다시 해 주세요.' });
      if (req.method !== 'GET') { recent.push(now); teamActs.set(req.student.id, recent); }
      req.team = t; req.viewer = { type: 'student', id: req.student.id };
      next();
    });
  };
}
const teamActs = new Map();
const byTeamParam = (req) => {
  if (req.params.teamId) return state.teams[req.params.teamId];
  const s = Object.values(state.students).find((x) => x.token === getToken(req, 'x-student-token'));
  return s ? teamOf(s.id) : null;
};
const byPost = (req) => state.teams[state.posts[req.params.postId]?.teamId];
const byTask = (req) => state.teams[state.tasks[req.params.taskId]?.teamId];

const teamUpload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(TEAM_DIR, req.team.courseId, req.team.id);
      fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
    },
    filename(req, file, cb) {
      const original = Buffer.from(file.originalname, 'latin1').toString('utf8');
      file.originalname = original.normalize('NFC');
      file.fileId = newId();
      const ext = extOf(original);
      cb(null, `${file.fileId}${ext ? '.' + ext : ''}`);
    },
  }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 10 },
  fileFilter(req, file, cb) {
    const ext = extOf(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    if (!ALLOWED_EXT.has(ext)) return cb(Object.assign(new Error(`지원하지 않는 파일 형식입니다: .${ext || '?'}`), { status: 415 }));
    cb(null, true);
  },
});
function parseTeamBody(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  const max = req.viewer.type === 'teacher' ? 10 : 5;
  teamUpload.array('files', max)(req, res, (err) => {
    if (!err) return next();
    for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {});
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `파일 용량은 ${MAX_FILE_MB}MB 이하만 가능합니다.`
      : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? `파일은 한 번에 ${max}개까지 올릴 수 있습니다.`
        : err.message;
    res.status(err.status || 400).json({ error: msg });
  });
}
const sendBundle = (req, res) => res.json(teamBundle(req.team, req.viewer));
const authorOf = (req) => (req.viewer.type === 'teacher' ? { type: 'teacher' } : { type: 'student', id: req.viewer.id });

app.get('/api/student/team', teamActor(byTeamParam), sendBundle);
for (const base of ['/api/master/teams/:teamId', '/api/student/team']) {
  app.post(`${base}/posts`, teamActor(byTeamParam), parseTeamBody, (req, res) => {
    const files = req.files || [];
    const text = cleanMultiline(req.body?.text, 3000);
    if (!text && !files.length) return res.status(400).json({ error: '내용이나 파일을 넣어 주세요.' });
    const p = { id: newId(), courseId: req.team.courseId, teamId: req.team.id, author: authorOf(req), text, attachments: toAttachments(files), at: Date.now(), comments: [] };
    state.posts[p.id] = p;
    saveState();
    emitTeam(req.team);
    sendBundle(req, res);
  });
  app.post(`${base}/tasks`, teamActor(byTeamParam), (req, res) => {
    const title = cleanText(req.body?.title, 100);
    if (!title) return res.status(400).json({ error: '할 일을 입력해 주세요.' });
    const x = { id: newId(), courseId: req.team.courseId, teamId: req.team.id, title, assigneeId: null, dueAt: null, done: false, doneAt: null, at: Date.now() };
    const err = readTask(req.body, x, req.team);
    if (err) return res.status(400).json({ error: err });
    state.tasks[x.id] = x;
    saveState();
    emitTeam(req.team);
    sendBundle(req, res);
  });
}
function readTask(body, x, t) {
  if ('title' in body) { const title = cleanText(body.title, 100); if (!title) return '할 일을 입력해 주세요.'; x.title = title; }
  if ('assigneeId' in body) x.assigneeId = body.assigneeId && t.memberIds.includes(String(body.assigneeId)) ? String(body.assigneeId) : null;
  if ('dueAt' in body) {
    const due = body.dueAt == null || body.dueAt === '' ? null : Number(body.dueAt);
    if (due !== null && !(Number.isFinite(due) && due > 0)) return '기한이 올바르지 않습니다.';
    x.dueAt = due;
  }
  if ('done' in body) { x.done = !!body.done; x.doneAt = x.done ? Date.now() : null; }
  return null;
}
app.post('/api/team/posts/:postId/comments', teamActor(byPost), (req, res) => {
  const text = cleanMultiline(req.body?.text, 1000);
  if (!text) return res.status(400).json({ error: '댓글을 입력해 주세요.' });
  state.posts[req.params.postId].comments.push({ id: newId(), author: authorOf(req), text, at: Date.now() });
  saveState();
  emitTeam(req.team);
  sendBundle(req, res);
});
app.delete('/api/team/posts/:postId', teamActor(byPost), (req, res) => {
  const p = state.posts[req.params.postId];
  if (req.viewer.type !== 'teacher' && !isAuthor(p.author, req.viewer)) return res.status(403).json({ error: '내가 쓴 글만 지울 수 있습니다.' });
  dropPosts((x) => x.id === p.id);
  saveState();
  emitTeam(req.team);
  sendBundle(req, res);
});
app.delete('/api/team/posts/:postId/comments/:commentId', teamActor(byPost), (req, res) => {
  const p = state.posts[req.params.postId];
  const c = p.comments.find((x) => x.id === req.params.commentId);
  if (!c) return res.status(404).json({ error: '댓글을 찾을 수 없습니다.' });
  if (req.viewer.type !== 'teacher' && !isAuthor(c.author, req.viewer)) return res.status(403).json({ error: '내가 쓴 댓글만 지울 수 있습니다.' });
  p.comments = p.comments.filter((x) => x.id !== c.id);
  saveState();
  emitTeam(req.team);
  sendBundle(req, res);
});
app.patch('/api/team/tasks/:taskId', teamActor(byTask), (req, res) => {
  const x = state.tasks[req.params.taskId];
  const draft = { ...x };
  const err = readTask(req.body || {}, draft, req.team);
  if (err) return res.status(400).json({ error: err });
  Object.assign(x, draft);
  saveState();
  emitTeam(req.team);
  sendBundle(req, res);
});
app.delete('/api/team/tasks/:taskId', teamActor(byTask), (req, res) => {
  delete state.tasks[req.params.taskId];
  saveState();
  emitTeam(req.team);
  sendBundle(req, res);
});
// 팀 글 첨부 파일: 교사 또는 그 팀 학생만. HTML 은 격리 보기 주소로
function teamFileAccess(req) {
  const p = state.posts[req.params.postId];
  const att = p?.attachments?.find((x) => x.id === req.params.attId);
  const t = String(req.query.t || '');
  if (!att || !t) return null;
  if (masterTokens.has(t)) return { p, att };
  const s = Object.values(state.students).find((x) => x.token === t);
  return s && state.teams[p.teamId]?.memberIds.includes(s.id) ? { p, att } : null;
}
app.get('/teamfiles/:postId/:attId', (req, res) => {
  const a = teamFileAccess(req);
  if (!a) return res.status(404).send('파일을 찾을 수 없습니다.');
  const abs = path.join(DATA_DIR, a.att.stored);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.query.download) return res.download(abs, a.att.name);
  if (isHtml(a.att.ext)) return res.redirect(302, viewUrl('t', `${a.p.id}.${a.att.id}`));
  sendSafe(res, abs, a.att.ext);
});
app.get('/teamfiles/:postId/:attId/pdf', async (req, res) => {
  const a = teamFileAccess(req);
  if (!a) return res.status(404).send('파일을 찾을 수 없습니다.');
  if (!canConvert || !CONVERTIBLE_EXT.has(a.att.ext)) return res.status(415).send('PDF 변환을 지원하지 않습니다.');
  try { res.type('pdf').sendFile(await convertToPdf(path.join(DATA_DIR, a.att.stored))); } catch { res.status(500).send('PDF 변환에 실패했습니다.'); }
});

// ---------------------------------------------------------------------------
// 과제 URL 분석 (교사 전용): 학생이 낸 링크를 열어 자동 점검·화면 캡처 → AI 피드백 초안
// ---------------------------------------------------------------------------
const ANALYSIS_CONCURRENCY = 2;
const analysisQueue = [];
let analysisRunning = 0;
const publicAnalysis = (a) => ({
  id: a.id, fileId: a.fileId, studentId: a.studentId, assignmentId: a.assignmentId, url: a.url,
  status: a.status, error: a.error || null, facts: a.facts || null, feedback: a.feedback || null, skipped: a.skipped || null,
  note: a.note || '', edited: !!a.edited, shots: a.shots || {}, usage: a.usage || null, model: a.model || null, sentAt: a.sentAt || null,
  queuedAt: a.queuedAt, doneAt: a.doneAt || null,
});
const pushAnalysis = (a) => io.to('master').emit('analysis:update', publicAnalysis(a));
function findFile(fileId) {
  for (const s of Object.values(state.students)) {
    const f = s.files.find((x) => x.id === fileId);
    if (f) return { s, f };
  }
  return null;
}
function dropAnalysis(fileId) {
  const a = state.analyses[fileId];
  if (!a) return;
  delete state.analyses[fileId];
  for (const k of ['desktop', 'mobile']) fs.rm(path.join(ANALYSIS_DIR, `${a.id}-${k}.jpg`), { force: true }, () => {});
  io.to('master').emit('analysis:remove', { id: a.id, fileId });
}
function queueAnalysis(fileId) {
  const hit = findFile(fileId);
  if (!hit || hit.f.kind !== 'link') return null;
  const old = state.analyses[fileId];
  if (old && ['queued', 'running'].includes(old.status)) return old;
  const a = {
    id: old?.id || newId(), fileId, studentId: hit.s.id, assignmentId: hit.f.assignmentId || null, url: hit.f.url,
    status: 'queued', queuedAt: Date.now(), note: old?.note || '',
  };
  state.analyses[fileId] = a;
  analysisQueue.push(fileId);
  pushAnalysis(a);
  setImmediate(runAnalyses);
  return a;
}
function analysisError(e) {
  const A = analyzer.Anthropic;
  if (e instanceof A.AuthenticationError) return 'Anthropic API 키가 올바르지 않습니다. Railway Variables 의 ANTHROPIC_API_KEY 를 확인하세요.';
  if (e instanceof A.PermissionDeniedError) return 'API 키에 이 모델을 쓸 권한이 없습니다.';
  if (e instanceof A.RateLimitError) return '요청이 많아 잠시 막혔습니다. 조금 뒤 다시 분석하세요.';
  if (e instanceof A.APIConnectionError) return 'Anthropic API 에 연결하지 못했습니다.';
  if (e instanceof A.APIError) return `AI 요청 실패 (${e.status || '오류'}). ${String(e.message || '').slice(0, 160)}`;
  return `분석 중 오류: ${String(e?.message || e).slice(0, 200)}`;
}
async function runAnalyses() {
  while (analysisRunning < ANALYSIS_CONCURRENCY && analysisQueue.length) {
    const fileId = analysisQueue.shift();
    const a = state.analyses[fileId];
    if (!a || a.status !== 'queued') continue;
    analysisRunning++;
    (async () => {
      a.status = 'running';
      a.startedAt = Date.now();
      pushAnalysis(a);
      try {
        const inspected = await analyzer.inspect(a.url);
        a.facts = inspected.facts;
        a.shots = {};
        await fsp.mkdir(ANALYSIS_DIR, { recursive: true });
        for (const k of ['desktop', 'mobile']) {
          if (!inspected[k]) continue;
          await fsp.writeFile(path.join(ANALYSIS_DIR, `${a.id}-${k}.jpg`), inspected[k]);
          a.shots[k] = Date.now(); // 캐시 무효화용 값
        }
        if (!state.analyses[fileId]) return; // 그사이 파일이 지워짐
        pushAnalysis(a);
        const assignment = state.assignments[a.assignmentId] || { title: '(과제 없음)', desc: '', criteria: '' };
        const fb = await analyzer.feedback({ assignment, url: a.url, inspected });
        a.feedback = fb.data || null;
        a.skipped = fb.skipped ? fb.reason : null;
        a.error = fb.error || null;
        a.usage = fb.usage || null;
        a.model = fb.model || null;
        a.edited = false;
        a.status = fb.error ? 'error' : 'done';
      } catch (e) {
        console.error('분석 실패', a.url, e?.message || e);
        a.status = 'error';
        a.error = analysisError(e);
      } finally {
        a.doneAt = Date.now();
        analysisRunning--;
        if (state.analyses[fileId] === a) { saveState(); pushAnalysis(a); }
        setImmediate(runAnalyses);
      }
    })();
  }
}
// 서버가 재시작되면 하던 분석은 다시 대기열로
for (const a of Object.values(state.analyses || {})) {
  if (['queued', 'running'].includes(a.status)) { a.status = 'queued'; analysisQueue.push(a.fileId); }
}
setImmediate(runAnalyses);

const analysisInfo = () => ({ apiKey: !!process.env.ANTHROPIC_API_KEY, capture: analyzer.canCapture(), model: analyzer.MODEL });
// 과제 전체 분석: 아직 분석 안 한 링크만 (force=true 면 전부 다시)
app.post('/api/master/assignments/:id/analyze', requireMaster, (req, res) => {
  const a = state.assignments[req.params.id];
  if (!a) return res.status(404).json({ error: '과제를 찾을 수 없습니다.' });
  const force = !!req.body?.force;
  let queued = 0;
  for (const s of studentsOf(a.courseId)) {
    for (const f of s.files) {
      if (f.kind !== 'link' || f.assignmentId !== a.id) continue;
      const old = state.analyses[f.id];
      if (!force && old && old.status !== 'error') continue;
      if (queueAnalysis(f.id)) queued++;
    }
  }
  saveState();
  res.json({ queued, ...analysisInfo() });
});
app.post('/api/master/files/:fileId/analyze', requireMaster, (req, res) => {
  const a = queueAnalysis(req.params.fileId);
  if (!a) return res.status(404).json({ error: '분석할 링크를 찾을 수 없습니다.' });
  saveState();
  res.json({ analysis: publicAnalysis(a) });
});
// 교사가 AI 초안을 고치거나 메모를 남김
app.patch('/api/master/analyses/:id', requireMaster, (req, res) => {
  const a = Object.values(state.analyses).find((x) => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: '분석 결과를 찾을 수 없습니다.' });
  const list = (v) => (Array.isArray(v) ? v.map((x) => cleanText(x, 400)).filter(Boolean).slice(0, 12) : undefined);
  const fb = req.body?.feedback;
  if (fb && typeof fb === 'object') {
    a.feedback = {
      ...(a.feedback || { criteria: [], security_notes: [] }),
      ...(fb.summary !== undefined ? { summary: cleanMultiline(fb.summary, 1000) } : {}),
      ...(list(fb.strengths) ? { strengths: list(fb.strengths) } : {}),
      ...(list(fb.improvements) ? { improvements: list(fb.improvements) } : {}),
      ...(list(fb.suggestions) ? { suggestions: list(fb.suggestions) } : {}),
    };
    a.edited = true;
  }
  if (req.body?.note !== undefined) a.note = cleanMultiline(req.body.note, 1000);
  saveState();
  pushAnalysis(a);
  res.json({ analysis: publicAnalysis(a) });
});
app.get('/api/master/analyses/:id/shot/:kind', requireMaster, (req, res) => {
  const a = Object.values(state.analyses).find((x) => x.id === req.params.id);
  const kind = req.params.kind === 'mobile' ? 'mobile' : 'desktop';
  if (!a?.shots?.[kind]) return res.status(404).json({ error: '화면 캡처가 없습니다.' });
  res.type('image/jpeg').sendFile(path.join(ANALYSIS_DIR, `${a.id}-${kind}.jpg`));
});

// ---------------------------------------------------------------------------
// 과제 (교사가 만들고, 학생은 과제를 골라 제출)
// ---------------------------------------------------------------------------
const cleanMultiline = (s, max) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f]/g, '').trim().slice(0, max);
function readAssignment(body, a) {
  if ('title' in body || !a) {
    const title = cleanText(body.title, 60);
    if (!title) return '과제 이름을 입력해 주세요.';
    a.title = title;
  }
  if ('desc' in body) a.desc = cleanMultiline(body.desc, 500);
  if ('dueAt' in body) {
    const t = body.dueAt == null || body.dueAt === '' ? null : Number(body.dueAt);
    if (t !== null && !(Number.isFinite(t) && t > 0)) return '마감 시각이 올바르지 않습니다.';
    a.dueAt = t;
  }
  if ('allowLate' in body) a.allowLate = !!body.allowLate;
  if ('criteria' in body) a.criteria = cleanMultiline(body.criteria, 1500); // AI 분석용 평가 기준 (한 줄에 하나)
  if ('closed' in body) a.closed = !!body.closed;
  if ('team' in body) a.team = !!body.team; // 팀 과제: 팀원 누가 내도 팀 제출
  return null;
}
function pushAssignment(a) {
  const pa = publicAssignment(a);
  toMasters('assignment:update', pa);
  toCourse(a.courseId, 'assignment:update', pa);
}

app.post('/api/master/courses/:id/assignments', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  const a = { id: newId(), courseId: c.id, title: '', desc: '', dueAt: null, allowLate: false, closed: false, createdAt: Date.now() };
  const err = readAssignment(req.body || {}, a);
  if (err) return res.status(400).json({ error: err });
  state.assignments[a.id] = a;
  saveState();
  pushAssignment(a);
  logEvent('assignment_create', { ...courseCtx(c), ...assignCtx(a.id) });
  res.json({ assignment: publicAssignment(a) });
});
app.patch('/api/master/assignments/:id', requireMaster, (req, res) => {
  const a = state.assignments[req.params.id];
  if (!a) return res.status(404).json({ error: '과제를 찾을 수 없습니다.' });
  const draft = { ...a };
  const err = readAssignment(req.body || {}, draft);
  if (err) return res.status(400).json({ error: err });
  Object.assign(a, draft);
  saveState();
  pushAssignment(a);
  res.json({ assignment: publicAssignment(a) });
});
// 과제 삭제: 제출물은 지우지 않고 '기타' 제출로 남김
app.delete('/api/master/assignments/:id', requireMaster, (req, res) => {
  const a = state.assignments[req.params.id];
  if (!a) return res.status(404).json({ error: '과제를 찾을 수 없습니다.' });
  logEvent('assignment_delete', { ...courseCtx(state.courses[a.courseId]), ...assignCtx(a.id),
    count: studentsOf(a.courseId).reduce((n, s) => n + s.files.filter((f) => f.assignmentId === a.id).length, 0) });
  delete state.assignments[a.id];
  for (const s of studentsOf(a.courseId)) {
    let changed = false;
    // 어느 과제였는지는 남겨 둠 (ZIP 의 '기타/삭제된 과제_이름' 폴더, 화면 표시)
    for (const f of s.files) if (f.assignmentId === a.id) { f.assignmentId = null; f.late = false; f.fromAssignment = a.title; changed = true; }
    if (changed) { pushStudent(s); toStudent(s.id, 'student:update', publicStudent(s)); }
  }
  saveState();
  const payload = { id: a.id, courseId: a.courseId };
  toMasters('assignment:remove', payload);
  toCourse(a.courseId, 'assignment:remove', payload);
  res.json({ ok: true });
});

const materialsOfCourse = (courseId) => Object.values(state.materials).filter((m) => m.courseId === courseId);
// archived: 새 수업을 시작하면 지난 수업 자료는 학생 화면에서 내림 (교사 화면 '지난 수업 자료'에 보관, 다시 보내기 가능)
const canSeeMaterial = (m, s) => !m.archived && m.courseId === s.courseId && (m.target === 'all' || m.target.includes(s.id));
const materialsFor = (s) => Object.values(state.materials).filter((m) => canSeeMaterial(m, s)).sort((a, b) => b.createdAt - a.createdAt);

function publicMaterial(m) {
  return {
    id: m.id, courseId: m.courseId, kind: m.kind || 'file', url: m.url || null, name: m.name, ext: m.ext,
    size: m.size, mime: m.mime, note: m.note, target: m.target, createdAt: m.createdAt, seen: m.seen,
    archived: !!m.archived,
  };
}
function studentMaterial(m, studentId) {
  return {
    id: m.id, kind: m.kind || 'file', url: m.url || null, name: m.name, ext: m.ext, size: m.size, mime: m.mime,
    note: m.note, createdAt: m.createdAt, seenAt: m.seen[studentId] || null,
  };
}
// 대상 학생들에게만 실시간 알림 (전체 대상이면 과목 방 전체)
function notifyMaterialTargets(m, event, payloadFor) {
  if (m.target === 'all') {
    for (const s of studentsOf(m.courseId)) toStudent(s.id, event, payloadFor(s));
  } else {
    for (const id of m.target) if (state.students[id]) toStudent(id, event, payloadFor(state.students[id]));
  }
}

// 공유할 URL: http/https 만 허용 (javascript: 등 차단), 'naver.com' 처럼 입력하면 https:// 를 붙임
function normalizeUrl(raw) {
  let s = String(raw ?? '').trim();
  if (!s || s.length > 2000) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null; // 'abc' 같은 오타 방지
  return u.href;
}
function parseLinks(raw) {
  if (!raw) return [];
  let list;
  try { list = JSON.parse(raw); } catch { list = null; }
  if (!Array.isArray(list)) throw Object.assign(new Error('링크 형식이 올바르지 않습니다.'), { status: 400 });
  return list.slice(0, MAX_FILES_PER_UPLOAD).map((x) => {
    const url = normalizeUrl(x?.url);
    if (!url) throw Object.assign(new Error(`올바른 인터넷 주소가 아닙니다: ${String(x?.url ?? '').slice(0, 80)}`), { status: 400 });
    return { url, title: linkTitle(url, x?.title) };
  });
}
// 제목이 없으면 도메인+경로로 대신 (예: youtube.com/watch)
function linkTitle(url, title) {
  const u = new URL(url);
  let fallback = u.hostname.replace(/^www\./, '') + (u.pathname === '/' ? '' : u.pathname);
  try { fallback = decodeURI(fallback); } catch { /* 그대로 사용 */ }
  return cleanText(title, 100) || fallback.slice(0, 100);
}

const materialUpload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(MATERIAL_DIR, req.course.id);
      fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
    },
    filename(req, file, cb) {
      const original = Buffer.from(file.originalname, 'latin1').toString('utf8');
      file.originalname = original.normalize('NFC');
      file.fileId = newId();
      const ext = extOf(original);
      cb(null, `${file.fileId}${ext ? '.' + ext : ''}`);
    },
  }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: MAX_FILES_PER_UPLOAD },
  fileFilter(req, file, cb) {
    const ext = extOf(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    if (!ALLOWED_EXT.has(ext)) return cb(Object.assign(new Error(`지원하지 않는 파일 형식입니다: .${ext || '?'}`), { status: 415 }));
    cb(null, true);
  },
});

app.post('/api/master/courses/:id/materials', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  req.course = c;
  materialUpload.array('files', MAX_FILES_PER_UPLOAD)(req, res, (err) => {
    const cleanup = () => { for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {}); };
    if (err) {
      cleanup();
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `파일 용량은 ${MAX_FILE_MB}MB 이하만 가능합니다.`
        : err.code === 'LIMIT_FILE_COUNT' ? `한 번에 ${MAX_FILES_PER_UPLOAD}개까지 보낼 수 있습니다.`
          : err.message;
      return res.status(err.status || 400).json({ error: msg });
    }
    let links;
    try { links = parseLinks(req.body.links); } catch (e) { cleanup(); return res.status(e.status || 400).json({ error: e.message }); }
    if (!req.files?.length && !links.length) return res.status(400).json({ error: '보낼 파일이나 링크를 추가해 주세요.' });
    let target = 'all';
    if (req.body.target && req.body.target !== 'all') {
      let ids;
      try { ids = JSON.parse(req.body.target); } catch { ids = null; }
      ids = Array.isArray(ids) ? [...new Set(ids.map(String))].filter((id) => state.students[id]?.courseId === c.id) : [];
      if (!ids.length) { cleanup(); return res.status(400).json({ error: '받을 학생을 선택해 주세요.' }); }
      target = ids;
    }
    const note = cleanText(req.body.note, 300);
    const created = [];
    const records = [
      ...req.files.map((f) => ({
        id: f.fileId, courseId: c.id, kind: 'file', name: f.originalname, ext: extOf(f.originalname), size: f.size,
        mime: f.mimetype, stored: path.relative(DATA_DIR, f.path), note, target,
        createdAt: Date.now(), seen: {},
      })),
      ...links.map((l) => ({
        id: newId(), courseId: c.id, kind: 'link', url: l.url, name: l.title, ext: '', size: 0,
        mime: '', stored: null, note, target, createdAt: Date.now(), seen: {},
      })),
    ];
    for (const m of records) {
      state.materials[m.id] = m;
      created.push(m);
      toMasters('material:update', publicMaterial(m));
      notifyMaterialTargets(m, 'material:new', (st) => studentMaterial(m, st.id));
    }
    saveState();
    res.json({ materials: created.map(publicMaterial) });
    if (canConvert) {
      for (const m of created) if (CONVERTIBLE_EXT.has(m.ext)) convertToPdf(path.join(DATA_DIR, m.stored)).catch(() => {});
    }
  });
});

app.delete('/api/master/materials/:id', requireMaster, async (req, res) => {
  const m = state.materials[req.params.id];
  if (!m) return res.status(404).json({ error: '자료를 찾을 수 없습니다.' });
  delete state.materials[m.id];
  if (m.stored) {
    const abs = path.join(DATA_DIR, m.stored);
    await fsp.rm(abs, { force: true });
    await fsp.rm(abs + '.pdf', { force: true });
  }
  saveState();
  toMasters('material:remove', { id: m.id });
  notifyMaterialTargets(m, 'material:remove', () => ({ id: m.id }));
  res.json({ ok: true });
});

// 지난 수업 자료 다시 보내기: 학생 화면에 새 자료로 다시 나타남 (확인 기록 초기화)
app.post('/api/master/materials/:id/restore', requireMaster, (req, res) => {
  const m = state.materials[req.params.id];
  if (!m) return res.status(404).json({ error: '자료를 찾을 수 없습니다.' });
  m.archived = false;
  m.createdAt = Date.now();
  m.seen = {};
  if (Array.isArray(m.target)) m.target = m.target.filter((id) => state.students[id]);
  saveState();
  toMasters('material:update', publicMaterial(m));
  notifyMaterialTargets(m, 'material:new', (st) => studentMaterial(m, st.id));
  res.json({ material: publicMaterial(m) });
});

// 자료 파일: 교사 또는 대상 학생만. 학생이 처음 열면 확인 시각 기록 (nt=1 은 썸네일용, 기록 안 함)
function resolveMaterialAccess(req) {
  const m = state.materials[req.params.id];
  if (!m) return null;
  const t = req.query.t || '';
  if (masterTokens.has(t)) return { m };
  const g = guestByToken(t);
  if (g && guestSees(g, m.courseId)) return { m }; // 참관자가 열어도 학생 '확인'으로 치지 않음
  const s = Object.values(state.students).find((x) => x.token === t);
  if (!s || !canSeeMaterial(m, s)) return null;
  if (!req.query.nt && !m.seen[s.id]) {
    m.seen[s.id] = Date.now();
    saveState();
    toMasters('material:update', publicMaterial(m));
    toStudent(s.id, 'material:new', studentMaterial(m, s.id));
  }
  return { m };
}

app.get('/materials/:id', (req, res) => {
  const a = resolveMaterialAccess(req);
  if (!a) return res.status(404).send('자료를 찾을 수 없습니다.');
  // 링크: 확인 기록을 남긴 뒤 원래 주소로 이동
  if (a.m.kind === 'link') return res.redirect(302, a.m.url);
  const abs = path.join(DATA_DIR, a.m.stored);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.query.download) return res.download(abs, a.m.name);
  if (isHtml(a.m.ext)) return res.redirect(302, viewUrl('m', a.m.id));
  sendSafe(res, abs, a.m.ext);
});

app.get('/materials/:id/pdf', async (req, res) => {
  const a = resolveMaterialAccess(req);
  if (!a) return res.status(404).send('자료를 찾을 수 없습니다.');
  if (!canConvert || a.m.kind === 'link' || !CONVERTIBLE_EXT.has(a.m.ext)) return res.status(415).send('PDF 변환을 지원하지 않습니다.');
  try {
    res.type('pdf').sendFile(await convertToPdf(path.join(DATA_DIR, a.m.stored)));
  } catch {
    res.status(500).send('PDF 변환에 실패했습니다.');
  }
});

// ---------------------------------------------------------------------------
// 인증 메일 연결: 교사 Gmail 의 Apps Script 가 특정 메일(예: OpenAI 인증 메일)만 골라 보내면
// 교사 대시보드에 표시하고, 받는 주소가 학생이 등록한 '가입 메일'과 같으면 그 학생 화면에도 표시.
// 메일은 메모리에만 두고 INBOX_TTL_MIN 분 뒤 지운다.
// ---------------------------------------------------------------------------
const INBOX_TTL_MIN = 60;
const INBOX_MAX = 300;
let inbox = []; // 최신이 앞
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const normEmail = (s) => String(s ?? '').trim().toLowerCase();
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 120;

function ensureInboxKey() {
  if (!state.inboxKey) { state.inboxKey = crypto.randomBytes(16).toString('hex'); saveState(); }
  return state.inboxKey;
}
function inboxKeyOk(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(ensureInboxKey());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const publicInbox = (m) => ({
  id: m.id, at: m.at, date: m.date, from: m.from, to: m.to, subject: m.subject, code: m.code, links: m.links, text: m.text,
});
const studentInbox = (m) => ({ id: m.id, at: m.at, date: m.date, subject: m.subject, code: m.code, links: m.links });

// 계정별 '코드 확인 링크': 과목·좌석과 상관없이, 등록한 주소로 온 코드만 그 링크에서 보임
//   mailboxes: { id: { id, address, label, token, createdAt } }
const publicMailbox = (b) => ({ id: b.id, address: b.address, label: b.label, token: b.token, createdAt: b.createdAt });
const mailboxByToken = (t) => (t ? Object.values(state.mailboxes).find((b) => b.token === t) : null);
// 통합 링크: 등록한 모든 계정의 코드를 한 화면에 (프로젝터용). 교사가 만들고 다시 만들 수 있음
const ensureCodeAllToken = () => { if (!state.codeAllToken) { state.codeAllToken = newToken(); saveState(); } return state.codeAllToken; };
const isCodeAllToken = (t) => !!t && t === state.codeAllToken;
const allMailboxInbox = () => {
  const boxes = Object.values(state.mailboxes);
  return inbox.map((m) => ({ m, b: boxes.find((x) => m.to.includes(x.address)) }))
    .filter((x) => x.b).map(({ m, b }) => ({ ...studentInbox(m), label: b.label, address: b.address }));
};
const mailboxInbox = (b) => inbox.filter((m) => m.to.includes(b.address)).map(studentInbox);
const pushMailboxes = () => toMasters('mailboxes:update', Object.values(state.mailboxes).map(publicMailbox));

// 메일 본문에서 인증 코드(6자리)와 인증용 링크만 추림
function parseInbound(b) {
  const id = cleanText(b?.id, 100);
  if (!id) return null;
  const subject = cleanText(b.subject, 200);
  const text = String(b.text ?? '').replace(/\r/g, '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, 8000);
  const to = [...new Set((String(b.to ?? '').match(EMAIL_RE) || []).map(normEmail))].slice(0, 10);
  const code = (subject.match(/\b(\d{6})\b/) || text.match(/\b(\d{6})\b/) || [])[1] || null;
  // 인증·로그인 링크: 주소에 verify/login/magic 등이 있거나, 버튼 글자가 '로그인'·'Log in'·'인증' 같은 링크
  // (Claude 로그인 메일은 코드 없이 10분짜리 로그인 링크만 옴 — 추적용 주소로 감싸져 있어도 버튼 글자로 찾음)
  const LINK_URL_RE = /verif|auth|login|log-in|signin|sign-in|confirm|magic|token|activate/i;
  const LINK_LABEL_RE = /로그인|인증|확인|log ?in|sign ?in|verify|confirm|continue|magic/i;
  const anchors = (Array.isArray(b.anchors) ? b.anchors : []).slice(0, 30)
    .map((a) => ({ url: String(a?.url || ''), label: String(a?.label || '') }))
    .filter((a) => /^https:\/\/\S+$/.test(a.url) && a.url.length <= 2000 && !/unsubscribe|수신.?거부/i.test(a.url + a.label));
  const fromText = text.match(/https:\/\/[^\s<>"'()[\]]+/g) || [];
  const labelled = [...text.matchAll(/(로그인|인증|log ?in|sign ?in|verify)[^\n\[]{0,20}\[\s*(https:\/\/[^\s\]<>"']+)\s*\]/gi)].map((m) => m[2]);
  const links = [...new Set([
    ...anchors.filter((a) => LINK_LABEL_RE.test(a.label) || LINK_URL_RE.test(a.url)).map((a) => a.url),
    ...labelled,
    ...fromText.filter((u) => LINK_URL_RE.test(u)),
  ])].slice(0, 3);
  const at = Date.now();
  return { id, at, date: Number(b.date) || at, from: cleanText(b.from, 200), to, subject, code, links, text };
}

// Apps Script(POST /api/inbox) 와 IMAP(서버가 직접 확인) 두 경로 모두 여기로 들어옴
function ingestInbound(raw) {
  const m = parseInbound(raw);
  if (!m) return 'invalid';
  if (inbox.some((x) => x.id === m.id)) return 'duplicate';
  inbox.unshift(m);
  inbox.length = Math.min(inbox.length, INBOX_MAX);
  toMasters('inbox:new', publicInbox(m));
  for (const b of Object.values(state.mailboxes)) {
    if (!m.to.includes(b.address)) continue;
    io.to(`mbox:${b.id}`).emit('inbox:new', studentInbox(m));
    io.to('mbox:all').emit('inbox:new', { ...studentInbox(m), label: b.label, address: b.address });
    break;
  }
  return 'ok';
}
app.post('/api/inbox', (req, res) => {
  if (!inboxKeyOk(req.get('x-inbox-key'))) return res.status(401).json({ error: '연결 키가 올바르지 않습니다.' });
  const r = ingestInbound(req.body);
  if (r === 'invalid') return res.status(400).json({ error: '메일 형식이 올바르지 않습니다.' });
  res.json({ ok: true, duplicate: r === 'duplicate' });
});

// IMAP: 환경 변수 INBOX_IMAP_USER / INBOX_IMAP_PASSWORD 가 있으면 서버가 메일함을 30초마다 확인
let imapStatus = { configured: false };
startImapInbox({
  maxAgeMs: INBOX_TTL_MIN * 60000,
  onMessage: (raw) => ingestInbound(raw),
  onStatus: (st) => {
    const changed = st.ok !== imapStatus.ok || st.error !== imapStatus.error;
    imapStatus = st;
    if (changed) toMasters('inbox:imap', imapStatus);
    if (changed && st.configured) console.log(st.ok ? `    인증 메일(IMAP): ${st.user} 연결됨` : `    인증 메일(IMAP): ${st.error}`);
  },
});

setInterval(() => {
  const cut = Date.now() - INBOX_TTL_MIN * 60000;
  const gone = inbox.filter((m) => m.at < cut).map((m) => m.id);
  if (!gone.length) return;
  inbox = inbox.filter((m) => m.at >= cut);
  io.emit('inbox:remove', { ids: gone }); // id 만 보내므로 전체에 알려도 됨
}, 60000).unref();

// 계정 등록: 한 줄에 하나 "주소 이름" (이름은 선택). 이미 있는 주소는 이름만 갱신
app.post('/api/master/mailboxes', requireMaster, (req, res) => {
  const lines = String(req.body?.text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 200);
  const bad = [];
  let added = 0;
  for (const line of lines) {
    const [first, ...rest] = line.split(/[\s,]+/);
    const address = normEmail(first);
    if (!isEmail(address)) { bad.push(first); continue; }
    const label = cleanText(rest.join(' '), 40);
    const old = Object.values(state.mailboxes).find((b) => b.address === address);
    if (old) { if (label) old.label = label; continue; }
    const b = { id: newId(), address, label: label || address.split('@')[0], token: newToken(), createdAt: Date.now() };
    state.mailboxes[b.id] = b;
    added++;
  }
  saveState();
  pushMailboxes();
  res.json({ added, bad, mailboxes: Object.values(state.mailboxes).map(publicMailbox) });
});
app.patch('/api/master/mailboxes/:id', requireMaster, (req, res) => {
  const b = state.mailboxes[req.params.id];
  if (!b) return res.status(404).json({ error: '계정을 찾을 수 없습니다.' });
  if (req.body?.label !== undefined) b.label = cleanText(req.body.label, 40) || b.label;
  if (req.body?.regen) {
    b.token = newToken(); // 링크가 샜을 때: 예전 링크는 바로 무효
    io.in(`mbox:${b.id}`).disconnectSockets(true);
  }
  saveState();
  pushMailboxes();
  res.json({ mailbox: publicMailbox(b) });
});
app.delete('/api/master/mailboxes/:id', requireMaster, (req, res) => {
  const b = state.mailboxes[req.params.id];
  if (!b) return res.status(404).json({ error: '계정을 찾을 수 없습니다.' });
  delete state.mailboxes[b.id];
  io.in(`mbox:${b.id}`).disconnectSockets(true);
  saveState();
  pushMailboxes();
  res.json({ ok: true });
});
// 학생용 코드 확인 페이지 데이터 (/code/:token)
app.post('/api/master/mailboxes/all-link/regen', requireMaster, (req, res) => {
  state.codeAllToken = newToken();
  io.in('mbox:all').disconnectSockets(true);
  saveState();
  toMasters('mailboxes:all', { codeAllToken: state.codeAllToken });
  res.json({ codeAllToken: state.codeAllToken });
});
// Google OTP: 환경 변수 GOOGLE_TOTP_SECRET 이 있으면 코드 확인 페이지에 Google 2단계 인증 코드(30초마다 바뀜)를 보여 줌.
//   GOOGLE_TOTP_ACCOUNT 를 넣으면 그 주소로 등록한 개인 링크와 통합 링크에만 보임 (없으면 모든 코드 확인 링크)
const googleOtp = loadGoogleOtp();
const googleOtpStatus = () => ({ configured: googleOtp.configured, account: googleOtp.account, error: googleOtp.error });
// 토큰으로 이 링크에서 OTP 를 볼 수 있는지 판단: undefined = 링크 없음, false = 링크는 맞지만 OTP 대상 아님
function otpAllowed(token) {
  if (isCodeAllToken(token)) return googleOtp.configured;
  const b = mailboxByToken(token);
  if (!b) return undefined;
  return googleOtp.configured && (!googleOtp.account || b.address === googleOtp.account);
}
app.get('/api/code/:token', (req, res) => {
  const otp = !!otpAllowed(req.params.token);
  if (isCodeAllToken(req.params.token)) {
    return res.json({ siteTitle: state.siteTitle, all: true, label: '전체 계정', address: `${Object.keys(state.mailboxes).length}개 계정`, ttlMin: INBOX_TTL_MIN, inbox: allMailboxInbox(), otp });
  }
  const b = mailboxByToken(req.params.token);
  if (!b) return res.status(404).json({ error: '링크가 올바르지 않거나 다시 만들어졌습니다. 선생님께 새 링크를 받아 주세요.' });
  res.json({ siteTitle: state.siteTitle, label: b.label, address: b.address, ttlMin: INBOX_TTL_MIN, inbox: mailboxInbox(b), otp });
});
app.get('/api/code/:token/otp', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ok = otpAllowed(req.params.token);
  if (ok === undefined) return res.status(404).json({ error: '링크가 올바르지 않거나 다시 만들어졌습니다. 선생님께 새 링크를 받아 주세요.' });
  if (!ok) return res.status(404).json({ error: '이 링크에는 Google OTP 가 설정되어 있지 않습니다.' });
  res.json({ account: googleOtp.account, ...googleOtp.now() });
});
app.get('/code/:token', (req, res) => res.sendFile(path.join(__dirname, 'public', 'code.html')));

app.post('/api/master/inbox/regen-key', requireMaster, (req, res) => {
  state.inboxKey = crypto.randomBytes(16).toString('hex');
  saveState();
  toMasters('inbox:config', { inboxKey: state.inboxKey });
  res.json({ inboxKey: state.inboxKey });
});
app.delete('/api/master/inbox/:id', requireMaster, (req, res) => {
  inbox = inbox.filter((m) => m.id !== req.params.id);
  toMasters('inbox:remove', { ids: [req.params.id] });
  io.emit('inbox:remove', { ids: [req.params.id] });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 참관(게스트) 링크 관리 + 참관자용 읽기 전용 상태
// ---------------------------------------------------------------------------
const publicGuest = (g) => ({ id: g.id, token: g.token, label: g.label, courseId: g.courseId, createdAt: g.createdAt, expiresAt: g.expiresAt, pin: g.pin || null, lastViewAt: g.lastViewAt || null });
// 참관 PIN: 링크와 따로 알려 주는 숫자 4자리. 10번 틀리면 링크를 막음 (링크가 퍼져도 PIN 없이는 못 봄)
function guestPinOk(g, pin, ip) {
  if (!g.pin) return true;
  if (String(pin || '') === g.pin) { g.pinFails = 0; return true; }
  g.pinFails = (g.pinFails || 0) + 1;
  logEvent('guest_pin_fail', { ...courseCtx(state.courses[g.courseId]), label: g.label, ip });
  if (g.pinFails >= 10) { g.expiresAt = Date.now(); logEvent('guest_view', { label: g.label, detail: 'PIN 을 10번 틀려 링크를 막음', ip }); }
  saveState();
  return false;
}
const pushGuests = () => toMasters('guests:update', Object.values(state.guests).map(publicGuest));
function dropGuest(id) {
  delete state.guests[id];
  io.in(`guestid:${id}`).disconnectSockets(true);
}

app.post('/api/master/guests', requireMaster, (req, res) => {
  const courseId = req.body?.courseId || null;
  if (courseId && !state.courses[courseId]) return res.status(404).json({ error: '과목을 찾을 수 없습니다.' });
  const hours = Math.min(24 * 30, Math.max(1, Math.round(Number(req.body?.hours) || 24)));
  const g = {
    id: newId(), token: newToken(), label: cleanText(req.body?.label, 40) || '참관자',
    courseId, createdAt: Date.now(), expiresAt: Date.now() + hours * 3600000,
    pin: String(crypto.randomInt(10000)).padStart(4, '0'),
  };
  state.guests[g.id] = g;
  saveState();
  logEvent('guest_create', { ...courseCtx(state.courses[courseId]), label: g.label, detail: `${hours}시간` });
  pushGuests();
  res.json({ guest: publicGuest(g) });
});
app.delete('/api/master/guests/:id', requireMaster, (req, res) => {
  if (!state.guests[req.params.id]) return res.status(404).json({ error: '링크를 찾을 수 없습니다.' });
  dropGuest(req.params.id);
  saveState();
  pushGuests();
  res.json({ ok: true });
});
// 만료된 링크 정리 (접속 중인 참관자도 끊음)
setInterval(() => {
  const expired = Object.values(state.guests).filter((g) => g.expiresAt <= Date.now());
  if (!expired.length) return;
  for (const g of expired) dropGuest(g.id);
  saveState();
  pushGuests();
}, 60000).unref();

app.get('/api/guest/state', (req, res) => {
  const g = guestByToken(getToken(req, 'x-master-token'));
  if (!g) return res.status(401).json({ error: '참관 링크가 만료되었거나 취소되었습니다.' });
  if (!guestPinOk(g, req.get('x-guest-pin'), req.ip)) {
    return res.status(401).json({ error: req.get('x-guest-pin') ? '참관 PIN 이 맞지 않습니다.' : '참관 PIN 을 입력해 주세요.', needPin: true });
  }
  if (!g.lastViewAt || Date.now() - g.lastViewAt > 10 * 60000) {
    logEvent('guest_view', { ...courseCtx(state.courses[g.courseId]), label: g.label, ip: req.ip, ua: String(req.get('user-agent') || '').slice(0, 160) });
    g.lastViewAt = Date.now();
    saveState();
    pushGuests();
  }
  const courses = Object.values(state.courses).filter((c) => guestSees(g, c.id));
  const ids = new Set(courses.map((c) => c.id));
  res.json({
    guest: { label: g.label, courseId: g.courseId, expiresAt: g.expiresAt },
    siteTitle: state.siteTitle,
    courses: courses.sort((a, b) => a.createdAt - b.createdAt).map(publicCourse),
    students: Object.values(state.students).filter((s) => ids.has(s.courseId)).map((s) => guestStudent(publicStudent(s))),
    materials: Object.values(state.materials).filter((m) => ids.has(m.courseId)).map(publicMaterial),
    assignments: Object.values(state.assignments).filter((a) => ids.has(a.courseId)).map(publicAssignment),
    publicUrl,
    publicUrlSource,
    lanUrls: lanUrls(),
    canConvert,
    usingDefaultPassword: false,
    maxFileMB: MAX_FILE_MB,
  });
});

// ---------------------------------------------------------------------------
// ZIP 다운로드 (학생별 폴더로 정리)
// ---------------------------------------------------------------------------
function studentFolder(s) {
  return safeFsName(`${String(s.seat).padStart(2, '0')}_${s.name}`);
}
function appendStudentFiles(archive, s, prefix, files = s.files) {
  const used = new Set();
  const links = files.filter((f) => f.kind === 'link');
  if (links.length) {
    const text = links.map((f) => `${f.late ? '[지각] ' : ''}${f.name}\r\n${f.url}\r\n`).join('\r\n');
    archive.append('\ufeff' + text, { name: `${prefix}링크.txt` });
    used.add('링크.txt');
  }
  for (const f of files) {
    if (f.kind === 'link') continue;
    let name = safeFsName(`${f.late ? '[지각] ' : ''}${f.name}`);
    const base = name.replace(/(\.[^.]*)?$/, '');
    const ext = name.slice(base.length);
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base} (${i})${ext}`;
    used.add(name.toLowerCase());
    const abs = path.join(UPLOAD_DIR, f.stored);
    if (fs.existsSync(abs)) archive.file(abs, { name: `${prefix}${name}`, date: new Date(f.uploadedAt) });
  }
}
// 과제 폴더 이름: 01_과제명 (만든 순서) / 과제 없이 낸 것은 '기타'
const assignmentFolders = (courseId) => new Map(assignmentsOf(courseId).map((a, i) => [a.id, safeFsName(`${String(i + 1).padStart(2, '0')}_${a.title}`)]));
const filesOf = (s, assignmentId) => s.files.filter((f) => (f.assignmentId && state.assignments[f.assignmentId] ? f.assignmentId : null) === assignmentId);
function submitStatus(files) {
  if (!files.length) return '미제출';
  return files.every((f) => f.late) ? '지각' : '제출';
}
const csvRow = (cells) => cells.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',');
const fmtTime = (t) => (t ? new Date(t).toLocaleString('ko-KR', { timeZone: TIME_ZONE }) : '');
const fileLabel = (f) => `${f.late ? '[지각] ' : ''}${f.kind === 'link' ? `${f.name} (${f.url})` : f.name}`;
async function sendZip(res, zipName, fill) {
  res.attachment(zipName);
  // 이미 압축된 미디어가 대부분이라 빠른 압축 레벨 사용
  const archive = archiver('zip', { zlib: { level: 1 } });
  archive.on('error', (err) => { console.error(err); res.destroy(err); });
  archive.pipe(res);
  try { await fill(archive); } catch (err) { console.error(err); }
  archive.finalize();
}
// 링크 모음 엑셀: 범위(assignmentId: undefined=전체, null=기타, id=그 과제) 안의 링크 + 학생 × 과제 제출 현황
function linksXlsx(courseId, scopeId) {
  const list = assignmentsOf(courseId);
  const students = studentsOf(courseId);
  const inScope = (f) => scopeId === undefined || (f.assignmentId && state.assignments[f.assignmentId] ? f.assignmentId : null) === scopeId;
  const links = students.flatMap((s) => s.files.filter((f) => f.kind === 'link' && inScope(f)).map((f) => ({
    seat: s.seat, name: s.name, assignment: state.assignments[f.assignmentId]?.title || (list.length ? '기타' : ''),
    title: f.name, url: f.url, at: f.uploadedAt, late: f.late,
  })));
  const shown = scopeId ? list.filter((a) => a.id === scopeId) : list;
  // AI 분석 결과 (있는 것만)
  const analyses = students.flatMap((s) => s.files.filter((f) => f.kind === 'link' && inScope(f) && state.analyses[f.id]?.feedback).map((f) => {
    const fb = state.analyses[f.id].feedback;
    return {
      seat: s.seat, name: s.name, url: f.url, summary: fb.summary || '', strengths: (fb.strengths || []).join('\n'),
      improvements: (fb.improvements || []).join('\n'), suggestions: (fb.suggestions || []).join('\n'),
      criteria: (fb.criteria || []).map((c) => `${c.criterion}: ${c.status}`).join('\n'), security: (fb.security_notes || []).join('\n'),
      note: state.analyses[f.id].note || '',
    };
  }));
  return buildLinksWorkbook({
    analyses,
    links,
    assignmentTitles: shown.map((a) => a.title),
    status: students.map((s) => ({ seat: s.seat, name: s.name, cells: shown.map((a) => submitStatus(filesOf(s, a.id))) })),
    timeZone: TIME_ZONE,
  });
}
const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
};

app.get('/api/master/courses/:id/zip', requireMaster, (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  const courseName = safeFsName(c.name);
  const folders = assignmentFolders(c.id);
  const list = assignmentsOf(c.id);
  sendZip(res, `${courseName}_과제_${stamp()}.zip`, async (archive) => {
    archive.append(await linksXlsx(c.id), { name: `${courseName}/링크모음.xlsx` });
    const students = studentsOf(c.id);
    for (const s of students) {
      if (!s.files.length) continue;
      const base = `${courseName}/${studentFolder(s)}/`;
      // 과제 없이 낸 것: 지워진 과제에 냈던 파일은 '삭제된 과제_이름' 폴더로 따로
      const appendOther = (prefix) => {
        const files = filesOf(s, null);
        const groups = new Map();
        for (const f of files) {
          const k = f.fromAssignment ? safeFsName(`삭제된 과제_${f.fromAssignment}`) + '/' : '';
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(f);
        }
        for (const [k, list] of groups) appendStudentFiles(archive, s, prefix + k, list);
      };
      if (!folders.size) { appendOther(base); continue; }
      // 과제가 있으면 학생 폴더 안을 과제별로 나눔
      for (const [id, folder] of folders) {
        const files = filesOf(s, id);
        if (files.length) appendStudentFiles(archive, s, `${base}${folder}/`, files);
      }
      if (filesOf(s, null).length) appendOther(`${base}기타/`);
    }
    const summary = [csvRow(['자리', '이름', ...list.map((a) => a.title), '제출 파일 수', '파일 목록'])]
      .concat(students.map((s) => csvRow([s.seat, s.name, ...list.map((a) => submitStatus(filesOf(s, a.id))),
        s.files.length, s.files.map(fileLabel).join(' | ')])))
      .join('\r\n');
    archive.append('\ufeff' + summary, { name: `${courseName}/제출현황.csv` });
  });
});

// 과제 하나만: 과제명/01_홍길동/… + 제출현황.csv (미제출 학생 포함)
app.get('/api/master/assignments/:id/zip', requireMaster, (req, res) => {
  const a = state.assignments[req.params.id];
  const c = a && state.courses[a.courseId];
  if (!c) return res.status(404).json({ error: '과제를 찾을 수 없습니다.' });
  const root = safeFsName(`${c.name}_${a.title}`);
  sendZip(res, `${root}_${stamp()}.zip`, async (archive) => {
    archive.append(await linksXlsx(c.id, a.id), { name: `${root}/링크모음.xlsx` });
    const students = studentsOf(c.id);
    // 팀 과제: 과제명/팀_이름/01_홍길동/… (팀 없는 학생은 '팀 없음')
    const teamName = (s) => teamOf(s.id)?.name || '';
    const teamDir = (s) => (a.team ? `${safeFsName(teamName(s) ? `팀_${teamName(s)}` : '팀 없음')}/` : '');
    for (const s of students) {
      const files = filesOf(s, a.id);
      if (files.length) appendStudentFiles(archive, s, `${root}/${teamDir(s)}${studentFolder(s)}/`, files);
    }
    const teamStatus = (s) => {
      const t = teamOf(s.id);
      return submitStatus(t ? t.memberIds.flatMap((id) => (state.students[id] ? filesOf(state.students[id], a.id) : [])) : filesOf(s, a.id));
    };
    const rows = students.map((s) => {
      const files = filesOf(s, a.id).sort((x, y) => x.uploadedAt - y.uploadedAt);
      return csvRow([...(a.team ? [teamName(s) || '팀 없음', teamStatus(s)] : []), s.seat, s.name, submitStatus(files), fmtTime(files[0]?.uploadedAt), fmtTime(files.at(-1)?.uploadedAt),
        files.length, files.map(fileLabel).join(' | ')]);
    });
    const head = [csvRow(['과제', a.title + (a.team ? ' (팀 과제)' : '')]), csvRow(['마감', a.dueAt ? fmtTime(a.dueAt) : '없음']), '',
      csvRow([...(a.team ? ['팀', '팀 제출'] : []), '자리', '이름', '상태', '처음 제출', '마지막 제출', '파일 수', '파일 목록'])];
    archive.append('\ufeff' + head.concat(rows).join('\r\n'), { name: `${root}/제출현황.csv` });
  });
});

// 발표용 PPT: 학생마다 1장 (?a=과제 id, _none=기타, 없으면 모든 제출물)
app.get('/api/master/courses/:id/pptx', requireMaster, async (req, res) => {
  const c = getCourse(req, res);
  if (!c) return;
  const q = typeof req.query.a === 'string' ? req.query.a : '';
  const a = q && q !== '_none' ? state.assignments[q] : null;
  if (q && q !== '_none' && (!a || a.courseId !== c.id)) return res.status(404).json({ error: '과제를 찾을 수 없습니다.' });
  const scopeId = a ? a.id : q === '_none' ? null : undefined;
  const hasAssignments = assignmentsOf(c.id).length > 0;
  const students = [];
  const missing = [];
  for (const s of studentsOf(c.id)) {
    const files = (scopeId === undefined ? s.files : filesOf(s, scopeId)).slice().sort((x, y) => x.uploadedAt - y.uploadedAt);
    if (!files.length) { missing.push({ seat: s.seat, name: s.name }); continue; }
    students.push({
      seat: s.seat, name: s.name,
      items: files.map((f) => ({
        kind: f.kind === 'link' ? 'link' : 'file', title: f.name, url: f.url || null, ext: f.ext, late: !!f.late,
        abs: f.stored ? path.join(UPLOAD_DIR, f.stored) : null,
        assignment: scopeId === undefined && hasAssignments ? (state.assignments[f.assignmentId]?.title || '기타') : '',
      })),
    });
  }
  const scope = a ? `과제: ${a.title}` : q === '_none' ? '기타 제출물' : '모든 제출물';
  try {
    const buf = await buildPptx({ title: c.name, scope, students, missing });
    res.attachment(`${safeFsName(`${c.name}_${a ? a.title : scope}`)}_${stamp()}.pptx`);
    res.type('application/vnd.openxmlformats-officedocument.presentationml.presentation').send(buf);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'PPT 를 만들지 못했습니다.' });
  }
});

app.get('/api/master/students/:id/zip', requireMaster, (req, res) => {
  const s = state.students[req.params.id];
  if (!s) return res.status(404).json({ error: '학생을 찾을 수 없습니다.' });
  const folder = studentFolder(s);
  sendZip(res, `${folder}_${stamp()}.zip`, (archive) => appendStudentFiles(archive, s, `${folder}/`));
});

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 휴지통 (교사 전용)
// ---------------------------------------------------------------------------
app.get('/api/master/trash', requireMaster, (req, res) => {
  const items = Object.values(state.trash).sort((a, b) => b.deletedAt - a.deletedAt).map(publicTrash);
  res.json({ items, days: TRASH_DAYS });
});
app.post('/api/master/trash/:id/restore', requireMaster, async (req, res) => {
  const t = state.trash[req.params.id];
  if (!t) return res.status(404).json({ error: '휴지통에 없는 항목입니다.' });
  const s = state.students[t.studentId];
  if (!s) return res.status(409).json({ error: '학생 등록이 지워져 되살릴 수 없습니다. ⬇️ 내려받기로 파일을 받아 주세요.' });
  const f = { ...t.file };
  if (s.files.some((x) => x.id === f.id)) f.id = newId();
  if (f.assignmentId && !state.assignments[f.assignmentId]) f.assignmentId = null; // 과제가 지워졌으면 '기타'로
  if (t.stored) {
    const dir = path.join(UPLOAD_DIR, s.courseId, s.id);
    const dest = path.join(dir, `${f.id}${f.ext ? '.' + f.ext : ''}`);
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.rename(path.join(DATA_DIR, t.stored), dest);
    } catch {
      return res.status(500).json({ error: '파일을 옮기지 못했습니다. 잠시 후 다시 시도해 주세요.' });
    }
    f.stored = path.relative(UPLOAD_DIR, dest);
    if (canConvert && CONVERTIBLE_EXT.has(f.ext)) convertToPdf(dest).catch(() => {});
  } else if (f.kind !== 'link') {
    return res.status(410).json({ error: '파일 원본이 남아 있지 않아 되살릴 수 없습니다.' });
  }
  s.files.push(f);
  s.files.sort((a, b) => a.uploadedAt - b.uploadedAt);
  delete state.trash[t.id];
  saveState();
  pushStudent(s);
  toStudent(s.id, 'student:update', publicStudent(s));
  touchTeamOf(s);
  logEvent('trash_restore', { ...studentCtx(s), ...fileLog(f) });
  res.json({ ok: true, studentId: s.id });
});
app.delete('/api/master/trash/:id', requireMaster, async (req, res) => {
  const t = state.trash[req.params.id];
  if (!t) return res.status(404).json({ error: '휴지통에 없는 항목입니다.' });
  await purgeTrash(t);
  saveState();
  logEvent('trash_purge', { courseId: t.courseId, courseName: t.courseName, studentId: t.studentId, studentName: t.studentName, seat: t.seat, name: t.file.name, assignmentTitle: t.assignmentTitle });
  res.json({ ok: true });
});
app.get('/trash/:id', requireMaster, (req, res) => {
  const t = state.trash[req.params.id];
  if (!t) return res.status(404).send('휴지통에 없는 항목입니다.');
  if (t.file.kind === 'link') return res.redirect(302, t.file.url);
  if (!t.stored) return res.status(410).send('파일 원본이 남아 있지 않습니다.');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.download(path.join(DATA_DIR, t.stored), t.file.name);
});
// 휴지통 전체 ZIP: 휴지통/과목/01_이름/과제/파일
app.get('/api/master/trash/zip', requireMaster, (req, res) => {
  sendZip(res, `휴지통_${stamp()}.zip`, async (archive) => {
    const used = new Set();
    const rows = [csvRow(['과목', '자리', '이름', '과제', '파일', '제출 시각', '삭제 시각', '삭제 이유', '자동 삭제 예정'])];
    for (const t of Object.values(state.trash).sort((a, b) => a.deletedAt - b.deletedAt)) {
      const p = publicTrash(t);
      rows.push(csvRow([p.courseName, p.seat, p.studentName, p.assignmentTitle || '기타', p.kind === 'link' ? `${p.name} (${p.url})` : p.name,
        fmtTime(p.uploadedAt), fmtTime(p.deletedAt), p.reason, fmtTime(p.expiresAt)]));
      if (!t.stored) continue;
      const dir = `휴지통/${safeFsName(p.courseName || '과목')}/${safeFsName(`${String(p.seat).padStart(2, '0')}_${p.studentName}`)}/${safeFsName(p.assignmentTitle || '기타')}/`;
      let name = safeFsName(t.file.name);
      const base = name.replace(/(\.[^.]*)?$/, '');
      const ext = name.slice(base.length);
      for (let i = 2; used.has((dir + name).toLowerCase()); i++) name = `${base} (${i})${ext}`;
      used.add((dir + name).toLowerCase());
      const abs = path.join(DATA_DIR, t.stored);
      if (fs.existsSync(abs)) archive.file(abs, { name: dir + name });
    }
    archive.append('\ufeff' + rows.join('\r\n'), { name: '휴지통/목록.csv' });
  });
});
// 7일이 지난 항목은 자동 삭제 (1시간마다 확인)
async function expireTrash() {
  const limit = Date.now() - TRASH_DAYS * 86400000;
  const old = Object.values(state.trash).filter((t) => t.deletedAt < limit);
  for (const t of old) await purgeTrash(t);
  if (old.length) { saveState(); logEvent('trash_expire', { count: old.length }); }
}
setInterval(() => { expireTrash().catch(() => {}); snapshotState(); }, 3600000).unref();

// ---------------------------------------------------------------------------
// 활동 기록 (교사 전용): 과목·학생·종류·검색어로 거르기, CSV 내려받기
// ---------------------------------------------------------------------------
const LOG_LABELS = {
  join: '입장(처음)', rejoin: '재입장(PIN)', key_login: '개인 링크 입장', join_request: '입장 승인 요청',
  join_approve: '입장 승인', join_reject: '입장 거절', join_denied: '입장 거부', pin_fail: 'PIN 틀림', rename: '이름 변경',
  upload: '파일 제출', link: '링크 제출', file_delete: '제출물 삭제', clear_submissions: '제출물 비우기',
  student_delete: '학생 삭제', course_clear: '과목 초기화', course_delete: '과목 삭제',
  assignment_create: '과제 만들기', assignment_delete: '과제 삭제',
  trash_restore: '휴지통에서 되살림', trash_purge: '휴지통에서 영구 삭제', trash_expire: '휴지통 자동 비움',
  teacher_login: '교사 로그인', teacher_login_fail: '교사 로그인 실패', teacher_logout_all: '모든 기기 로그아웃',
  password_change: '비밀번호 변경', guest_create: '참관 링크 만들기', guest_view: '참관 링크 접속', guest_pin_fail: '참관 PIN 틀림',
  backup_download: '전체 백업 받기',
};
function logDetail(e) {
  const parts = [];
  if (e.assignmentTitle) parts.push(`[${e.assignmentTitle}]`);
  if (e.files) parts.push(e.files.map((f) => f.name).join(', '));
  if (e.links) parts.push(e.links.map((l) => `${l.name} (${l.url})`).join(', '));
  if (e.name) parts.push(e.url ? `${e.name} (${e.url})` : e.name);
  if (e.count !== undefined) parts.push(`${e.count}개`);
  if (e.reason) parts.push(e.reason);
  if (e.detail) parts.push(e.detail);
  if (e.label) parts.push(e.label);
  if (e.by && !e.reason) parts.push(e.by === 'student' ? '학생이 함' : '교사가 함');
  return parts.join(' · ');
}
async function filteredLogs(q) {
  const courseId = String(q.courseId || '');
  const studentId = String(q.studentId || '');
  const type = String(q.type || '');
  const words = String(q.q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const types = type === 'submit' ? ['upload', 'link'] : type === 'delete' ? ['file_delete', 'clear_submissions', 'student_delete', 'course_clear', 'course_delete', 'assignment_delete', 'trash_purge', 'trash_expire']
    : type === 'access' ? ['join', 'rejoin', 'key_login', 'join_request', 'join_approve', 'join_reject', 'join_denied', 'pin_fail', 'teacher_login', 'teacher_login_fail', 'teacher_logout_all', 'guest_view', 'guest_pin_fail']
      : type ? [type] : null;
  return (await readLogs()).filter((e) => (!courseId || e.courseId === courseId) && (!studentId || e.studentId === studentId)
    && (!types || types.includes(e.type))
    && (!words.length || words.every((w) => `${e.studentName || ''} ${e.courseName || ''} ${LOG_LABELS[e.type] || e.type} ${logDetail(e)} ${e.ip || ''}`.toLowerCase().includes(w))))
    .reverse();
}
app.get('/api/master/logs', requireMaster, async (req, res) => {
  const all = await filteredLogs(req.query);
  const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 500));
  res.json({ total: all.length, logs: all.slice(0, limit).map((e) => ({ ...e, label: LOG_LABELS[e.type] || e.type, detail: logDetail(e) })) });
});
app.get('/api/master/logs.csv', requireMaster, async (req, res) => {
  const all = await filteredLogs(req.query);
  const rows = [csvRow(['시각', '종류', '과목', '자리', '이름', '내용', 'IP'])]
    .concat(all.map((e) => csvRow([fmtTime(e.at), LOG_LABELS[e.type] || e.type, e.courseName || '', e.seat ?? '', e.studentName || '', logDetail(e), e.ip || ''])));
  res.attachment(`활동기록_${stamp()}.csv`).type('text/csv; charset=utf-8').send('\ufeff' + rows.join('\r\n'));
});

// ---------------------------------------------------------------------------
// 전체 백업 ZIP (교사 전용): 기록(state.json) + 제출물·자료·메시지·팀 파일 + 휴지통 + 활동 기록 + 날짜별 사본
// ---------------------------------------------------------------------------
app.get('/api/master/backup', requireMaster, (req, res) => {
  flushState();
  logEvent('backup_download', { ip: req.ip });
  sendZip(res, `전체백업_${stamp()}.zip`, async (archive) => {
    archive.file(STATE_FILE, { name: 'backup/state.json' });
    for (const dir of ['uploads', 'materials', 'messages', 'teams', 'trash', 'backups']) {
      const abs = path.join(DATA_DIR, dir);
      if (fs.existsSync(abs)) archive.directory(abs, `backup/${dir}`);
    }
    await logQueue;
    if (fs.existsSync(LOG_FILE)) archive.file(LOG_FILE, { name: 'backup/activity.jsonl' });
    archive.append('이 ZIP 은 과제 제출 보드의 전체 백업입니다.\r\n서버의 DATA_DIR 폴더에 backup/ 안의 내용을 그대로 넣고 다시 시작하면 이 시점으로 돌아갑니다.\r\n', { name: 'backup/읽어주세요.txt' });
  });
});
app.get('/api/master/backups', requireMaster, async (req, res) => {
  let list = [];
  try { list = (await fsp.readdir(BACKUP_DIR)).filter((f) => /^state-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse(); } catch { /* 없음 */ }
  res.json({ snapshots: list.map((f) => ({ day: f.slice(6, 16), file: f })) });
});
app.get('/api/master/backups/:file', requireMaster, (req, res) => {
  const f = String(req.params.file);
  if (!/^state-\d{4}-\d{2}-\d{2}\.json$/.test(f)) return res.status(404).end();
  const abs = path.join(BACKUP_DIR, f);
  if (!fs.existsSync(abs)) return res.status(404).send('사본이 없습니다.');
  res.download(abs, f);
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || '서버 오류' });
});

/** 외부 접속 주소(예: Cloudflare 터널)를 실행 중에 변경하고 대시보드에 알림 */
function setPublicUrl(url, source = 'tunnel') {
  publicUrl = url ? String(url).replace(/\/+$/, '') : ENV_PUBLIC_URL;
  publicUrlSource = url ? source : (ENV_PUBLIC_URL ? 'env' : null);
  toMasters('config:update', { publicUrl, publicUrlSource });
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ✖ ${PORT}번 포트를 이미 사용 중입니다. 과제 제출 보드가 이미 실행 중인지 확인하세요.`);
    console.error('    (다른 포트로 실행하려면 PORT 환경 변수를 지정하세요)\n');
    process.exit(1);
  }
  throw err;
});

// 정상 종료: 재배포·재시작 시 Railway 등이 보내는 SIGTERM 을 받으면
// 저장을 마치고 접속을 정리한 뒤 오류 없이(exit 0) 종료
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  ■ ${signal} 수신 — 저장 후 서버를 종료합니다.`);
  try { flushState(); } catch (e) { console.error('상태 저장 실패:', e); }
  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

let markReady;
const ready = new Promise((resolve) => { markReady = resolve; });

server.listen(PORT, () => {
  snapshotState();
  expireTrash().catch(() => {});
  console.log(`\n  ▶ 실시간 과제 제출 보드 실행 중`);
  console.log(`    교사 대시보드 : http://localhost:${PORT}/master`);
  for (const u of lanUrls()) console.log(`    같은 Wi-Fi 접속: ${u}`);
  if (state.usingDefaultPassword) console.log(`    ⚠ 기본 교사 비밀번호(${DEFAULT_PASSWORD}) 사용 중 — 로그인 후 변경하세요.`);
  if (googleOtp.configured) console.log(`    Google OTP: 설정됨${googleOtp.account ? ` (${googleOtp.account})` : ''} — 코드 확인 페이지에 표시`);
  else if (googleOtp.error) console.log(`    Google OTP: ${googleOtp.error}`);
  if (sofficePath) selfTestConvert();
  else console.log('    PDF 변환(LibreOffice): 미설치 — 문서는 브라우저 간이 미리보기로 표시');
  markReady();
});

module.exports = { app, server, ready, setPublicUrl, PORT };
