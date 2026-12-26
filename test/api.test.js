'use strict';
// 서버 API 통합 테스트: 실제 서버를 임시 폴더로 띄워 입장 → 업로드 → ZIP 흐름을 확인
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-test-'));
let proc;
// RFC 6238 시험용 키(ASCII '12345678901234567890')를 Google 화면처럼 소문자·4자씩 띄어 씀
const OTP_SECRET = 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq';

async function call(method, url, { body, token, student, pin } = {}) {
  const headers = {};
  if (token) headers['x-master-token'] = token;
  if (pin) headers['x-guest-pin'] = pin;
  if (student) headers['x-student-token'] = student;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + url, { method, headers, body: payload });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

before(async () => {
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, MASTER_PASSWORD: 'test-pw', GOOGLE_TOTP_SECRET: OTP_SECRET, GOOGLE_TOTP_ACCOUNT: 'Flow@Example.com' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 150; i++) {
    try { await fetch(`${BASE}/api/public/config`); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('server did not start');
});
after(() => { proc.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });

test('입장 → 업로드 → 교사 조회 → ZIP 다운로드', async () => {
  assert.equal((await call('POST', '/api/master/login', { body: { password: 'nope' } })).status, 401);
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  assert.ok(token);

  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '미디어 실습', maxStudents: 2 } });
  assert.equal(course.maxStudents, 2);
  assert.match(course.code, /^[A-Z0-9]{6}$/);

  // 정원 50명 초과 요청은 50으로 제한
  const big = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '대형', maxStudents: 999 } });
  assert.equal(big.data.course.maxStudents, 50);

  assert.equal((await call('POST', '/api/join', { body: { code: 'WRONG1', name: 'x', pin: '1234' } })).status, 404);
  const a = await call('POST', '/api/join', { body: { code: course.code.toLowerCase(), name: '김학생', pin: '1234' } });
  assert.equal(a.status, 200);
  const dup = await call('POST', '/api/join', { body: { code: course.code, name: '김학생', pin: '9999' } });
  assert.equal(dup.status, 401, '같은 이름 + 다른 PIN 은 거부');
  await call('POST', '/api/join', { body: { code: course.code, name: '이학생', pin: '1234' } });
  const full = await call('POST', '/api/join', { body: { code: course.code, name: '박학생', pin: '1234' } });
  assert.equal(full.status, 403, '정원 초과');

  const form = new FormData();
  form.append('files', new Blob(['hello']), '과제 1.txt');
  form.append('files', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'photo.png');
  const up = await call('POST', '/api/student/upload', { student: a.data.token, body: form });
  assert.equal(up.status, 200);
  assert.deepEqual(up.data.student.files.map((f) => f.name), ['과제 1.txt', 'photo.png']);

  const bad = new FormData();
  bad.append('files', new Blob(['x']), 'virus.exe');
  assert.equal((await call('POST', '/api/student/upload', { student: a.data.token, body: bad })).status, 415);

  const st = await call('GET', '/api/master/state', { token });
  const kim = st.data.students.find((s) => s.name === '김학생');
  assert.equal(kim.seat, 1);
  assert.equal(kim.files.length, 2);

  // 파일 접근 권한: 다른 학생 토큰으로는 불가
  const b = st.data.students.find((s) => s.name === '이학생');
  assert.ok(b);
  const fid = kim.files[0].id;
  assert.equal((await call('GET', `/files/${fid}?t=${token}`)).data.toString(), 'hello');
  assert.equal((await call('GET', `/files/${fid}?t=invalid`)).status, 404);

  const zip = await call('GET', `/api/master/courses/${course.id}/zip?t=${token}`);
  assert.equal(zip.status, 200);
  assert.equal(zip.data.subarray(0, 2).toString(), 'PK');
  const listing = zip.data.toString('latin1');
  assert.ok(listing.includes(Buffer.from('01_김학생/과제 1.txt').toString('latin1')), '학생별 폴더 구조');

  // 정원을 등록된 자리보다 작게 줄일 수 없음
  assert.equal((await call('PATCH', `/api/master/courses/${course.id}`, { token, body: { maxStudents: 1 } })).status, 400);

  // 마감 시 업로드 차단
  await call('PATCH', `/api/master/courses/${course.id}`, { token, body: { open: false } });
  const closed = new FormData();
  closed.append('files', new Blob(['x']), 'a.txt');
  assert.equal((await call('POST', '/api/student/upload', { student: a.data.token, body: closed })).status, 403);

  // 과목 초기화 → 학생 토큰 무효
  await call('POST', `/api/master/courses/${course.id}/clear`, { token });
  assert.equal((await call('GET', '/api/student/me', { student: a.data.token })).status, 401);
});

test('수업 시작/종료: 새 코드 발급, 입장·제출 열고 닫기', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '세션', maxStudents: 5 } });
  const a = await call('POST', '/api/join', { body: { code: course.code, name: '학생A', pin: '1234' } });

  const ended = await call('POST', `/api/master/courses/${course.id}/end`, { token });
  assert.equal(ended.data.course.open, false);
  assert.equal((await call('POST', '/api/join', { body: { code: course.code, name: '학생B', pin: '1234' } })).status, 403);

  const started = await call('POST', `/api/master/courses/${course.id}/start`, { token });
  assert.equal(started.data.course.open, true);
  assert.notEqual(started.data.course.code, course.code, '새 코드 발급');
  assert.ok(started.data.course.sessionStartedAt);
  assert.equal((await call('POST', '/api/join', { body: { code: course.code, name: '학생B', pin: '1234' } })).status, 404, '지난 코드는 무효');
  assert.equal((await call('POST', '/api/join', { body: { code: started.data.course.code, name: '학생B', pin: '1234' } })).status, 200);
  // 이미 입장한 학생은 코드와 무관하게 유지
  assert.equal((await call('GET', '/api/student/me', { student: a.data.token })).status, 200);
});

test('자료 보내기: 전체/선택 대상, 권한, 확인 기록, 회수', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '자료반', maxStudents: 5 } });
  const a = (await call('POST', '/api/join', { body: { code: course.code, name: '가', pin: '1234' } })).data;
  const b = (await call('POST', '/api/join', { body: { code: course.code, name: '나', pin: '1234' } })).data;

  const send = (target, name, text) => {
    const form = new FormData();
    form.append('files', new Blob([text]), name);
    form.append('note', '실습 예제');
    form.append('target', target);
    return call('POST', `/api/master/courses/${course.id}/materials`, { token, body: form });
  };
  const all = await send('all', '전체자료.txt', 'ALL');
  assert.equal(all.status, 200);
  const only = await send(JSON.stringify([b.studentId]), '개별자료.txt', 'ONLY');
  assert.equal(only.status, 200);
  assert.deepEqual(only.data.materials[0].target, [b.studentId]);
  assert.equal((await send(JSON.stringify(['없는학생']), 'x.txt', 'x')).status, 400, '대상 없음');

  const meA = (await call('GET', '/api/student/me', { student: a.token })).data;
  const meB = (await call('GET', '/api/student/me', { student: b.token })).data;
  assert.deepEqual(meA.materials.map((m) => m.name), ['전체자료.txt']);
  assert.deepEqual(meB.materials.map((m) => m.name).sort(), ['개별자료.txt', '전체자료.txt']);

  // 나중에 입장한 학생도 전체 자료를 받음
  const c = (await call('POST', '/api/join', { body: { code: course.code, name: '다', pin: '1234' } })).data;
  assert.deepEqual((await call('GET', '/api/student/me', { student: c.token })).data.materials.map((m) => m.name), ['전체자료.txt']);

  // 대상이 아닌 학생은 파일 접근 불가
  const onlyId = only.data.materials[0].id;
  assert.equal((await call('GET', `/materials/${onlyId}?t=${a.token}`)).status, 404);
  // 썸네일(nt=1) 요청은 확인으로 치지 않음, 실제 열람은 기록
  assert.equal((await call('GET', `/materials/${onlyId}?t=${b.token}&nt=1`)).data.toString(), 'ONLY');
  let st = (await call('GET', '/api/master/state', { token })).data.materials.find((m) => m.id === onlyId);
  assert.equal(Object.keys(st.seen).length, 0);
  await call('GET', `/materials/${onlyId}?t=${b.token}&download=1`);
  st = (await call('GET', '/api/master/state', { token })).data.materials.find((m) => m.id === onlyId);
  assert.ok(st.seen[b.studentId]);
  assert.ok((await call('GET', '/api/student/me', { student: b.token })).data.materials.find((m) => m.id === onlyId).seenAt);

  // 수업 종료 후에도 자료는 볼 수 있음
  await call('POST', `/api/master/courses/${course.id}/end`, { token });
  assert.equal((await call('GET', `/materials/${all.data.materials[0].id}?t=${a.token}`)).status, 200);

  // 회수
  assert.equal((await call('DELETE', `/api/master/materials/${onlyId}`, { token })).status, 200);
  assert.equal((await call('GET', `/materials/${onlyId}?t=${b.token}`)).status, 404);
  assert.equal((await call('GET', '/api/student/me', { student: b.token })).data.materials.length, 1);
});

test('링크(URL) 보내기: 주소 검사, 확인 기록 후 이동, 회수', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '링크반', maxStudents: 5 } });
  const a = (await call('POST', '/api/join', { body: { code: course.code, name: '가', pin: '1234' } })).data;
  const b = (await call('POST', '/api/join', { body: { code: course.code, name: '나', pin: '1234' } })).data;

  const send = (links, target = 'all', file) => {
    const form = new FormData();
    if (file) form.append('files', new Blob(['F']), file);
    form.append('links', JSON.stringify(links));
    form.append('note', '수업 링크');
    form.append('target', target);
    return call('POST', `/api/master/courses/${course.id}/materials`, { token, body: form });
  };
  // javascript: 등 http(s) 가 아닌 주소, 오타는 거부
  assert.equal((await send([{ url: 'javascript:alert(1)' }])).status, 400);
  assert.equal((await send([{ url: 'abc' }])).status, 400);
  assert.equal((await send([])).status, 400, '파일도 링크도 없음');

  // 파일과 링크를 함께, 스킴 없이 입력하면 https:// 를 붙이고 제목이 없으면 주소로 대신
  const r = await send([{ url: 'www.youtube.com/watch?v=abc', title: '' }, { url: 'https://padlet.com/x', title: '패들렛' }], 'all', '함께.txt');
  assert.equal(r.status, 200);
  const [file, yt, pd] = r.data.materials;
  assert.equal(file.kind, 'file');
  assert.equal(yt.kind, 'link');
  assert.equal(yt.url, 'https://www.youtube.com/watch?v=abc');
  assert.equal(yt.name, 'youtube.com/watch');
  assert.equal(pd.name, '패들렛');

  const only = (await send([{ url: 'https://example.com/b' }], JSON.stringify([b.studentId]))).data.materials[0];
  const meA = (await call('GET', '/api/student/me', { student: a.token })).data;
  assert.ok(!meA.materials.some((m) => m.id === only.id), '대상 아닌 학생에게는 안 보임');
  assert.equal(meA.materials.find((m) => m.id === yt.id).url, yt.url);

  // 학생이 열면 확인 기록 후 원래 주소로 이동, 대상이 아니면 404
  const go = (id, t) => fetch(`${BASE}/materials/${id}?t=${t}`, { redirect: 'manual' });
  assert.equal((await go(only.id, a.token)).status, 404);
  const res = await go(yt.id, a.token);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), yt.url);
  const st = (await call('GET', '/api/master/state', { token })).data.materials.find((m) => m.id === yt.id);
  assert.ok(st.seen[a.studentId]);
  assert.ok(!st.seen[b.studentId]);
  assert.equal((await fetch(`${BASE}/materials/${yt.id}/pdf?t=${a.token}`)).status, 415);

  // 회수 (저장된 파일이 없어도 정상 처리)
  assert.equal((await call('DELETE', `/api/master/materials/${yt.id}`, { token })).status, 200);
  assert.equal((await go(yt.id, a.token)).status, 404);
});

test('학생 링크 제출: 주소 검사, 교사 조회, 이동, ZIP·CSV, 삭제, 마감', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '링크제출반', maxStudents: 5 } });
  const a = (await call('POST', '/api/join', { body: { code: course.code, name: '가', pin: '1234' } })).data;
  const other = (await call('POST', '/api/join', { body: { code: course.code, name: '나', pin: '1234' } })).data;
  const submit = (body, t = a.token) => call('POST', '/api/student/links', { student: t, body });

  assert.equal((await submit({ url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await submit({ url: '' })).status, 400);
  assert.equal((await submit({ url: 'https://x.com' }, 'bad-token')).status, 401);

  const r = await submit({ url: 'docs.google.com/document/d/abc/edit', title: '조별 보고서' });
  assert.equal(r.status, 200);
  const link = r.data.student.files.find((f) => f.kind === 'link');
  assert.equal(link.url, 'https://docs.google.com/document/d/abc/edit');
  assert.equal(link.name, '조별 보고서');
  assert.equal(link.ext, 'link');
  const yt = (await submit({ url: 'https://www.youtube.com/watch?v=1' })).data.student.files.at(-1);
  assert.equal(yt.name, 'youtube.com/watch');

  // 교사 대시보드에 보이고, 교사·본인만 열 수 있음 (원래 주소로 이동)
  const st = (await call('GET', '/api/master/state', { token })).data;
  assert.equal(st.students.find((x) => x.id === a.studentId).files.filter((f) => f.kind === 'link').length, 2);
  const go = (t) => fetch(`${BASE}/files/${link.id}?t=${t}`, { redirect: 'manual' });
  assert.equal((await go(token)).headers.get('location'), link.url);
  assert.equal((await go(a.token)).status, 302);
  assert.equal((await go(other.token)).status, 404);

  // ZIP: 학생 폴더에 링크.txt, 제출현황.csv 에 주소 (압축 레벨 1이라 본문을 그대로 찾기 어려워 파일 이름과 CSV 만 확인)
  const zip = await call('GET', `/api/master/courses/${course.id}/zip?t=${token}`);
  assert.equal(zip.status, 200);
  const JSZip = require('jszip');
  const z = await JSZip.loadAsync(zip.data);
  const names = Object.keys(z.files);
  assert.ok(names.some((n) => n.endsWith('/링크.txt')), names.join(','));
  const txt = await z.file(names.find((n) => n.endsWith('/링크.txt'))).async('string');
  assert.ok(txt.includes('조별 보고서') && txt.includes(link.url));
  const csv = await z.file(names.find((n) => n.endsWith('제출현황.csv'))).async('string');
  assert.ok(csv.includes(`조별 보고서 (${link.url})`));

  // 삭제 (저장 파일 없음)
  assert.equal((await call('DELETE', `/api/student/files/${yt.id}`, { student: a.token })).status, 200);
  // 마감되면 제출 불가
  await call('POST', `/api/master/courses/${course.id}/end`, { token });
  assert.equal((await submit({ url: 'https://example.com' })).status, 403);
});

test('인증 메일 연결: 키 검사, 코드 추출, 계정별 코드 확인 링크', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const st = (await call('GET', '/api/master/state', { token })).data;
  assert.match(st.inboxKey, /^[0-9a-f]{32}$/);
  const post = (body, key = st.inboxKey) => fetch(`${BASE}/api/inbox`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-inbox-key': key }, body: JSON.stringify(body),
  });
  const mail = (id, to, code) => ({
    id, to: `"학생" <${to}>`, from: 'OpenAI <noreply@tm.openai.com>', subject: `Your ChatGPT code is ${code}`,
    text: `Enter this code: ${code}\nhttps://auth.openai.com/verify?token=abc\nhttps://openai.com/privacy`,
  });
  assert.equal((await post(mail('m0', 'x@y.com', '000000'), 'wrong')).status, 401);

  // 계정 등록 (한 줄에 하나, 이름 선택, 형식 오류는 건너뜀, 대소문자 무시)
  const reg = await call('POST', '/api/master/mailboxes', { token, body: { text: 'Han7603+S01@gmail.com 홍길동\nhan7603+s02@gmail.com\nnot-an-email' } });
  assert.equal(reg.status, 200);
  assert.equal(reg.data.added, 2);
  assert.deepEqual(reg.data.bad, ['not-an-email']);
  const b1 = reg.data.mailboxes.find((b) => b.address === 'han7603+s01@gmail.com');
  const b2 = reg.data.mailboxes.find((b) => b.address === 'han7603+s02@gmail.com');
  assert.equal(b1.label, '홍길동');
  assert.equal(b2.label, 'han7603+s02');
  assert.equal((await call('POST', '/api/master/mailboxes', { token, body: { text: 'han7603+s01@gmail.com' } })).data.added, 0, '중복 무시');

  assert.equal((await post(mail('m1', 'han7603+s01@gmail.com', '123456'))).status, 200);
  assert.equal((await post(mail('m1', 'han7603+s01@gmail.com', '123456'))).status, 200, '중복은 무시');
  await post(mail('m2', 'han7603+s09@gmail.com', '999999'));

  const inboxM = (await call('GET', '/api/master/state', { token })).data.inbox;
  assert.equal(inboxM.length, 2);
  const m1 = inboxM.find((m) => m.id === 'm1');
  assert.equal(m1.code, '123456');
  assert.deepEqual(m1.to, ['han7603+s01@gmail.com']);
  assert.deepEqual(m1.links, ['https://auth.openai.com/verify?token=abc']);

  // 코드 확인 링크: 자기 주소 것만, 본문 없음, 과목·입장과 무관
  const c1 = (await call('GET', `/api/code/${b1.token}`)).data;
  assert.equal(c1.label, '홍길동');
  assert.deepEqual(c1.inbox.map((m) => m.code), ['123456']);
  assert.equal(c1.inbox[0].text, undefined);
  assert.equal((await call('GET', `/api/code/${b2.token}`)).data.inbox.length, 0);
  assert.equal((await call('GET', '/api/code/nope')).status, 404);
  assert.equal((await call('GET', `/code/${b1.token}`)).status, 200);

  // 통합 링크: 등록한 모든 계정의 코드 + 계정 이름 (등록 안 된 주소의 메일은 제외)
  const allTok = (await call('GET', '/api/master/state', { token })).data.codeAllToken;
  assert.match(allTok, /^[0-9a-f]{48}$/);
  const all = (await call('GET', `/api/code/${allTok}`)).data;
  assert.equal(all.all, true);
  assert.deepEqual(all.inbox.map((m) => `${m.label}:${m.code}`), ['홍길동:123456']);
  const allTok2 = (await call('POST', '/api/master/mailboxes/all-link/regen', { token })).data.codeAllToken;
  assert.equal((await call('GET', `/api/code/${allTok}`)).status, 404, '예전 통합 링크 무효');
  assert.equal((await call('GET', `/api/code/${allTok2}`)).status, 200);

  // 링크 다시 만들기 → 예전 링크 무효, 삭제
  const re = (await call('PATCH', `/api/master/mailboxes/${b1.id}`, { token, body: { regen: true, label: '홍길동(1)' } })).data.mailbox;
  assert.notEqual(re.token, b1.token);
  assert.equal(re.label, '홍길동(1)');
  assert.equal((await call('GET', `/api/code/${b1.token}`)).status, 404);
  assert.equal((await call('GET', `/api/code/${re.token}`)).status, 200);
  assert.equal((await call('DELETE', `/api/master/mailboxes/${b2.id}`, { token })).status, 200);
  assert.equal((await call('GET', `/api/code/${b2.token}`)).status, 404);
  // 학생·참관자는 계정 관리 불가
  assert.equal((await call('POST', '/api/master/mailboxes', { body: { text: 'a@b.com' } })).status, 401);

  // 키 재발급 후 예전 키 거부
  const { data: { inboxKey } } = await call('POST', '/api/master/inbox/regen-key', { token });
  assert.equal((await post(mail('m3', 'a@b.com', '111111'))).status, 401);
  assert.equal((await post(mail('m3', 'a@b.com', '111111'), inboxKey)).status, 200);
});

test('수업 시작: 지난 수업 자료는 학생 화면에서 내리고 다시 보내기 가능', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '보관반', maxStudents: 5 } });
  const a = (await call('POST', '/api/join', { body: { code: course.code, name: '가', pin: '1234' } })).data;
  const form = new FormData();
  form.append('files', new Blob(['W1']), '1주차.txt');
  form.append('target', 'all');
  const m = (await call('POST', `/api/master/courses/${course.id}/materials`, { token, body: form })).data.materials[0];
  await call('GET', `/materials/${m.id}?t=${a.token}`); // 학생이 확인
  assert.equal((await call('GET', '/api/student/me', { student: a.token })).data.materials.length, 1);

  await call('POST', `/api/master/courses/${course.id}/start`, { token });
  assert.equal((await call('GET', '/api/student/me', { student: a.token })).data.materials.length, 0, '새 수업에선 안 보임');
  assert.equal((await call('GET', `/materials/${m.id}?t=${a.token}`)).status, 404);
  const archived = (await call('GET', '/api/master/state', { token })).data.materials.find((x) => x.id === m.id);
  assert.equal(archived.archived, true, '교사에겐 보관');

  const r = await call('POST', `/api/master/materials/${m.id}/restore`, { token });
  assert.equal(r.status, 200);
  assert.equal(r.data.material.archived, false);
  assert.deepEqual(r.data.material.seen, {}, '확인 기록 초기화');
  const me = (await call('GET', '/api/student/me', { student: a.token })).data;
  assert.equal(me.materials.length, 1);
  assert.equal(me.materials[0].seenAt, null, '다시 NEW');
});

test('참관(게스트) 링크: 읽기 전용, 과목 범위, 민감 정보 제외, 취소', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const c1 = (await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '참관반', maxStudents: 5 } })).data.course;
  const c2 = (await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '다른반', maxStudents: 5 } })).data.course;
  const a = (await call('POST', '/api/join', { body: { code: c1.code, name: '가', pin: '1234' } })).data;
  const b = (await call('POST', '/api/join', { body: { code: c2.code, name: '나', pin: '1234' } })).data;
  const form = new FormData(); form.append('files', new Blob(['HELLO']), 'a.txt');
  const fa = (await call('POST', '/api/student/upload', { student: a.token, body: form })).data.student.files[0];
  const form2 = new FormData(); form2.append('files', new Blob(['OTHER']), 'b.txt');
  const fb = (await call('POST', '/api/student/upload', { student: b.token, body: form2 })).data.student.files[0];

  const g = (await call('POST', '/api/master/guests', { token, body: { label: '김 선생님', courseId: c1.id, hours: 2 } })).data.guest;
  assert.match(g.token, /^[0-9a-f]{48}$/);
  assert.ok(g.expiresAt - Date.now() > 1.9 * 3600000);

  // 참관 PIN 없이는 못 봄
  assert.match(g.pin, /^\d{4}$/);
  const noPin = await call('GET', '/api/guest/state', { token: g.token });
  assert.equal(noPin.status, 401);
  assert.equal(noPin.data.needPin, true);
  assert.equal((await call('GET', '/api/guest/state', { token: g.token, pin: g.pin === '0000' ? '1111' : '0000' })).status, 401);
  const st = await call('GET', '/api/guest/state', { token: g.token, pin: g.pin });
  assert.equal(st.status, 200);
  assert.deepEqual(st.data.courses.map((c) => c.name), ['참관반'], '허락한 과목만');
  assert.deepEqual(st.data.students.map((s) => s.name), ['가']);
  for (const k of ['inbox', 'inboxKey', 'guests', 'mailboxes']) assert.equal(st.data[k], undefined, k);

  // 파일: 허락한 과목만 열람
  assert.equal((await call('GET', `/files/${fa.id}?t=${g.token}`)).data.toString(), 'HELLO');
  assert.equal((await call('GET', `/files/${fb.id}?t=${g.token}`)).status, 404);
  // 교사 기능은 전부 거부
  assert.equal((await call('GET', '/api/master/state', { token: g.token })).status, 401);
  assert.equal((await call('DELETE', `/api/master/students/${a.studentId}/files/${fa.id}`, { token: g.token })).status, 401);
  assert.equal((await call('POST', `/api/master/courses/${c1.id}/end`, { token: g.token })).status, 401);
  assert.equal((await call('GET', `/api/master/courses/${c1.id}/zip?t=${g.token}`)).status, 401);
  assert.equal((await call('POST', '/api/master/guests', { token: g.token, body: {} })).status, 401);

  // 전체 과목 링크
  const gAll = (await call('POST', '/api/master/guests', { token, body: { label: '교감', hours: 1 } })).data.guest;
  assert.equal((await call('GET', '/api/guest/state', { token: gAll.token, pin: gAll.pin })).data.courses.length >= 2, true);
  assert.equal((await call('GET', '/api/master/state', { token })).data.guests.length >= 2, true);

  // 취소하면 즉시 막힘
  assert.equal((await call('DELETE', `/api/master/guests/${g.id}`, { token })).status, 200);
  assert.equal((await call('GET', '/api/guest/state', { token: g.token })).status, 401);
  assert.equal((await call('GET', `/files/${fa.id}?t=${g.token}`)).status, 404);
  assert.equal((await call('GET', '/api/guest/state', { token: 'nope' })).status, 401);
});

test('학생 PIN·개인 링크: 재입장 확인, 잠금, 교사 초기화, 링크 다시 만들기', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '핀반', maxStudents: 5 } });
  const join = (name, pin, code = course.code) => call('POST', '/api/join', { body: { code, name, pin } });
  assert.equal((await join('가', '12')).status, 400, 'PIN 형식');
  assert.equal((await join('가', 'abcd')).status, 400);
  const a = (await join('가', '4321')).data;
  assert.match(a.key, /^[0-9a-f]{48}$/);

  // 개인 링크로 입장: 코드·이름·PIN 없이 같은 학생
  assert.equal((await call('GET', `/s/${a.key}`)).status, 200); // /student?k= 로 이동 후 페이지
  const byKey = await call('POST', '/api/join/key', { body: { key: a.key } });
  assert.equal(byKey.data.studentId, a.studentId);
  assert.equal(byKey.data.code, course.code);
  assert.equal((await call('POST', '/api/join/key', { body: { key: 'nope' } })).status, 404);

  // 같은 이름 + 맞는 PIN → 본인 재입장 (새 세션, 이전 토큰 무효)
  const re = await join('가', '4321');
  assert.equal(re.status, 200);
  assert.equal(re.data.studentId, a.studentId);
  assert.equal((await call('GET', '/api/student/me', { student: a.token })).status, 401, '이전 기기 로그아웃');
  assert.equal((await call('GET', '/api/student/me', { student: re.data.token })).data.student.key, a.key, '본인은 개인 링크 확인 가능');

  // 5번 틀리면 잠금 → 맞는 PIN 도 거부
  for (let i = 0; i < 4; i++) assert.equal((await join('가', '0000')).status, 401);
  assert.equal((await join('가', '0000')).status, 401);
  assert.equal((await join('가', '4321')).status, 423, '잠김');
  let st = (await call('GET', '/api/master/state', { token })).data.students.find((x) => x.id === a.studentId);
  assert.equal(st.pinLocked, true);
  assert.equal(st.hasPin, true);

  // 교사 PIN 초기화 → 다음 입장 때 새 PIN 으로 설정
  await call('POST', `/api/master/students/${a.studentId}/reset-pin`, { token });
  const after = await join('가', '5555');
  assert.equal(after.status, 200);
  assert.equal((await join('가', '4321')).status, 401, '예전 PIN 무효');
  assert.equal((await join('가', '5555')).status, 200);

  // 개인 링크 다시 만들기 → 예전 링크 무효
  const nk = (await call('POST', `/api/master/students/${a.studentId}/regen-key`, { token })).data.key;
  assert.notEqual(nk, a.key);
  assert.equal((await call('POST', '/api/join/key', { body: { key: a.key } })).status, 404);
  assert.equal((await call('POST', '/api/join/key', { body: { key: nk } })).status, 200);

  // 수업이 끝나도 본인 재입장·개인 링크는 가능, 새 학생은 불가
  await call('POST', `/api/master/courses/${course.id}/end`, { token });
  assert.equal((await join('가', '5555')).status, 200);
  assert.equal((await join('새학생', '1111')).status, 403);
  assert.equal((await call('POST', '/api/join/key', { body: { key: nk } })).status, 200);

  // 참관자에게는 개인 링크가 보이지 않음
  const g = (await call('POST', '/api/master/guests', { token, body: { label: '참관', hours: 1 } })).data.guest;
  st = (await call('GET', '/api/guest/state', { token: g.token, pin: g.pin })).data.students.find((x) => x.id === a.studentId);
  assert.equal(st.key, undefined);
});

test('과제별 제출·마감: 지각 허용, 마감 후 차단·삭제 금지, 과제 ZIP, 과제 삭제', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '과제반', maxStudents: 5 } });
  const other = (await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '다른반', maxStudents: 5 } })).data.course;
  const st = (await call('POST', '/api/join', { body: { code: course.code, name: '최학생', pin: '1234' } })).data.token;
  await call('POST', '/api/join', { body: { code: course.code, name: '안낸학생', pin: '1234' } });

  assert.equal((await call('POST', `/api/master/courses/${course.id}/assignments`, { token, body: { title: ' ' } })).status, 400);
  assert.equal((await call('POST', `/api/master/courses/${course.id}/assignments`, { token, body: { title: 'x', dueAt: 'abc' } })).status, 400);
  assert.equal((await call('POST', `/api/master/courses/${course.id}/assignments`, { student: st, body: { title: 'x' } })).status, 401);
  const mk = async (body, cid = course.id) => (await call('POST', `/api/master/courses/${cid}/assignments`, { token, body })).data.assignment;
  const open = await mk({ title: '포스터 시안', desc: 'A4\n세로', dueAt: Date.now() + 3600e3 });
  const lateOk = await mk({ title: '지난 과제', dueAt: Date.now() - 1000, allowLate: true });
  const shut = await mk({ title: '닫힌 과제', dueAt: Date.now() - 1000 });
  const foreign = await mk({ title: '다른 반 과제' }, other.id);
  assert.equal(open.desc, 'A4\n세로');

  const me = await call('GET', '/api/student/me', { student: st });
  assert.deepEqual(me.data.assignments.map((a) => a.title), ['포스터 시안', '지난 과제', '닫힌 과제'], '자기 과목 과제만');

  const send = (a, name) => {
    const f = new FormData();
    f.append('files', new Blob(['x']), name);
    return call('POST', `/api/student/upload${a ? `?a=${a}` : ''}`, { student: st, body: f });
  };
  const ok = await send(open.id, '시안.png');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.data.student.files.map((f) => [f.assignmentId, f.late]), [[open.id, false]]);
  const late = await send(lateOk.id, '늦음.png');
  assert.equal(late.data.student.files.at(-1).late, true, '마감 지난 과제는 지각으로 받음');
  assert.equal((await send(shut.id, '안됨.png')).status, 403, '마감된 과제는 거부');
  assert.equal((await send(foreign.id, '남의반.png')).status, 404, '다른 과목 과제는 거부');
  assert.equal((await send(null, '기타.png')).status, 200, '과제 없이 기타 제출');
  const link = await call('POST', '/api/student/links', { student: st, body: { url: 'https://example.com/a', assignmentId: shut.id } });
  assert.equal(link.status, 403, '링크도 마감 적용');
  const link2 = await call('POST', '/api/student/links', { student: st, body: { url: 'https://example.com/b', assignmentId: open.id } });
  assert.equal(link2.data.student.files.at(-1).assignmentId, open.id);

  // 교사가 '지금 마감' → 제출·삭제 모두 막힘, 다시 열면 풀림
  await call('PATCH', `/api/master/assignments/${open.id}`, { token, body: { closed: true } });
  assert.equal((await send(open.id, '늦게.png')).status, 403);
  const openFile = ok.data.student.files[0];
  assert.equal((await call('DELETE', `/api/student/files/${openFile.id}`, { student: st })).status, 403, '마감된 과제 제출물은 못 지움');
  const lateFile = late.data.student.files.at(-1);
  assert.equal((await call('DELETE', `/api/student/files/${lateFile.id}`, { student: st })).status, 200, '지각 받는 과제는 지울 수 있음');
  const re = await call('PATCH', `/api/master/assignments/${open.id}`, { token, body: { closed: false, dueAt: null } });
  assert.equal(re.data.assignment.dueAt, null);
  assert.equal((await send(open.id, '다시.png')).status, 200);

  // 과제 ZIP: 과제 파일만 + 제출현황(미제출 학생 포함)
  const JSZip = require('jszip');
  const z = await JSZip.loadAsync((await call('GET', `/api/master/assignments/${open.id}/zip?t=${token}`)).data);
  const names = Object.keys(z.files);
  assert.ok(names.some((n) => n.endsWith('01_최학생/시안.png')) && names.some((n) => n.endsWith('01_최학생/다시.png')));
  assert.ok(!names.some((n) => n.includes('기타.png')), '다른 과제·기타 제출물은 빠짐');
  const csv = await z.file(names.find((n) => n.endsWith('제출현황.csv'))).async('string');
  assert.ok(csv.includes('"최학생","제출"') && csv.includes('"안낸학생","미제출"'));

  // 과목 ZIP: 학생 폴더 안을 과제별로
  const cz = await JSZip.loadAsync((await call('GET', `/api/master/courses/${course.id}/zip?t=${token}`)).data);
  const cn = Object.keys(cz.files);
  assert.ok(cn.some((n) => n.endsWith('01_최학생/01_포스터 시안/시안.png')));
  assert.ok(cn.some((n) => n.endsWith('01_최학생/기타/기타.png')));
  const ccsv = await cz.file(cn.find((n) => n.endsWith('제출현황.csv'))).async('string');
  assert.ok(ccsv.includes('"포스터 시안","지난 과제","닫힌 과제"'));

  // 과제 삭제: 제출물은 남고 '기타'로
  assert.equal((await call('DELETE', `/api/master/assignments/${open.id}`, { token })).status, 200);
  const after = await call('GET', '/api/student/me', { student: st });
  assert.ok(after.data.student.files.some((f) => f.name === '시안.png' && f.assignmentId === null));
  assert.equal(after.data.assignments.length, 2);

  // 참관자에게도 과제 목록은 보임
  const g = (await call('POST', '/api/master/guests', { token, body: { label: '참관', courseId: course.id, hours: 2 } })).data.guest;
  const gs = await call('GET', '/api/guest/state', { token: g.token, pin: g.pin });
  assert.deepEqual(gs.data.assignments.map((a) => a.title).sort(), ['닫힌 과제', '지난 과제']);

  // 과목을 지우면 과제도 지움
  await call('DELETE', `/api/master/courses/${course.id}`, { token });
  const ms = await call('GET', '/api/master/state', { token });
  assert.ok(!ms.data.assignments.some((a) => a.courseId === course.id));
});

test('Claude 로그인 메일: 코드 없이 버튼 링크만 와도 코드 확인 페이지에 로그인 링크 표시', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const st = (await call('GET', '/api/master/state', { token })).data;
  const post = (body) => fetch(`${BASE}/api/inbox`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-inbox-key': st.inboxKey }, body: JSON.stringify(body),
  });
  const reg = await call('POST', '/api/master/mailboxes', { token, body: { text: 'claude-s01@example.com' } });
  const box = reg.data.mailboxes.find((b) => b.address === 'claude-s01@example.com');
  const magic = 'https://claude.ai/magic-link#tok123:Y2xhdWRl';
  // 1) HTML 버튼 링크(추적 주소로 감싸진 경우 포함)는 버튼 글자로 찾음, 지원·수신거부 링크는 제외
  await post({
    id: 'cl1', to: 'claude-s01@example.com', from: 'Anthropic <no-reply@mail.anthropic.com>', subject: 'Claude에 로그인',
    text: 'Claude에 로그인\n아래 버튼을 클릭하여 로그인을 완료하세요.',
    anchors: [{ url: 'https://click.example.net/ls/click?u=abc', label: '로그인' }, { url: 'https://support.anthropic.com', label: 'Anthropic 지원팀' },
      { url: 'https://example.net/unsubscribe', label: 'Unsubscribe' }],
  });
  // 2) 텍스트 본문에 '로그인 [주소]' 형태로만 있는 경우
  await post({ id: 'cl2', to: 'claude-s01@example.com', from: 'Anthropic', subject: 'Claude에 로그인', text: `로그인 [${magic}]\n도움이 필요하신가요?` });
  const inbox = (await call('GET', `/api/code/${box.token}`)).data.inbox;
  const by = Object.fromEntries(inbox.map((m) => [m.id, m]));
  assert.equal(by.cl1.code, null);
  assert.deepEqual(by.cl1.links, ['https://click.example.net/ls/click?u=abc']);
  assert.deepEqual(by.cl2.links, [magic], '# 뒤 토큰까지 그대로');
});

test('제출물 비우기: 과목 전체·과제별, 학생 등록·PIN·전용 링크는 유지', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '비우기반', maxStudents: 3 } });
  const a1 = (await call('POST', `/api/master/courses/${course.id}/assignments`, { token, body: { title: '과제1' } })).data.assignment;
  const j = (await call('POST', '/api/join', { body: { code: course.code, name: '정학생', pin: '1234' } })).data;
  const send = (a, name) => {
    const f = new FormData();
    f.append('files', new Blob(['x']), name);
    return call('POST', `/api/student/upload${a ? `?a=${a}` : ''}`, { student: j.token, body: f });
  };
  await send(a1.id, '과제1.png');
  await send(null, '기타.png');
  await call('POST', '/api/student/links', { student: j.token, body: { url: 'https://example.com/x', assignmentId: a1.id } });
  assert.equal((await call('POST', `/api/master/assignments/${a1.id}/clear-submissions`, { student: j.token })).status, 401, '교사만');

  const r1 = await call('POST', `/api/master/assignments/${a1.id}/clear-submissions`, { token });
  assert.equal(r1.data.removed, 2, '그 과제의 파일·링크만');
  let me = (await call('GET', '/api/student/me', { student: j.token })).data;
  assert.deepEqual(me.student.files.map((f) => f.name), ['기타.png']);
  assert.equal(me.assignments.length, 1, '과제는 남음');

  await send(a1.id, '다시.png');
  const r2 = await call('POST', `/api/master/courses/${course.id}/clear-submissions`, { token });
  assert.equal(r2.data.removed, 2);
  me = (await call('GET', '/api/student/me', { student: j.token })).data;
  assert.equal(me.student.files.length, 0);
  // 학생 등록·PIN·전용 링크 유지
  assert.equal((await call('POST', '/api/join/key', { body: { key: j.key } })).status, 200);
  assert.equal((await call('POST', '/api/join', { body: { code: course.code, name: '정학생', pin: '1234' } })).data.reclaimed, true);
  assert.equal((await call('POST', `/api/master/assignments/nope/clear-submissions`, { token })).status, 404);
});

test('학생 링크 여러 개 한 번에 제출: 모두 같은 과제로, 하나라도 잘못되면 전부 거부, 중복 제거', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '링크반', maxStudents: 3 } });
  const a = (await call('POST', `/api/master/courses/${course.id}/assignments`, { token, body: { title: '조사' } })).data.assignment;
  const st = (await call('POST', '/api/join', { body: { code: course.code, name: '링크학생', pin: '1234' } })).data.token;
  const bad = await call('POST', '/api/student/links', { student: st, body: { links: [{ url: 'https://a.com/1' }, { url: 'nope' }], assignmentId: a.id } });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /2번째/);
  assert.equal((await call('GET', '/api/student/me', { student: st })).data.student.files.length, 0, '부분 제출 없음');
  const ok = await call('POST', '/api/student/links', { student: st, body: {
    links: [{ url: 'https://a.com/1', title: '첫째' }, { url: 'b.com/2' }, { url: 'https://a.com/1' }], assignmentId: a.id } });
  assert.equal(ok.status, 200);
  const files = ok.data.student.files;
  assert.deepEqual(files.map((f) => f.url), ['https://a.com/1', 'https://b.com/2']);
  assert.equal(files[0].name, '첫째');
  assert.ok(files.every((f) => f.assignmentId === a.id));
  // 같은 과제에 이미 낸 주소는 막음 (끝의 / 무시), 섞여 있으면 새 것만 받음, 다른 과제·기타에는 낼 수 있음
  const dup = await call('POST', '/api/student/links', { student: st, body: { url: 'https://a.com/1/', assignmentId: a.id } });
  assert.equal(dup.status, 409);
  const mix = await call('POST', '/api/student/links', { student: st, body: { links: [{ url: 'https://b.com/2' }, { url: 'https://d.com/3' }], assignmentId: a.id } });
  assert.equal(mix.status, 200);
  assert.deepEqual([mix.data.added, mix.data.skipped], [1, 1]);
  assert.equal((await call('POST', '/api/student/links', { student: st, body: { url: 'https://a.com/1' } })).status, 200, '기타로는 따로 낼 수 있음');
  const many = Array.from({ length: 21 }, (_, i) => ({ url: `https://c.com/${i}` }));
  assert.equal((await call('POST', '/api/student/links', { student: st, body: { links: many } })).status, 400, '한 번에 20개까지');
});

test('내보내기: ZIP 안 링크모음.xlsx(하이퍼링크·제출 현황), 발표용 PPT(학생별 슬라이드·이미지·링크·미제출)', async () => {
  const JSZip = require('jszip');
  const ExcelJS = require('exceljs');
  const QR = require('qrcode');
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '발표반', maxStudents: 4 } });
  const a = (await call('POST', `/api/master/courses/${course.id}/assignments`, { token, body: { title: '포스터' } })).data.assignment;
  const st = (await call('POST', '/api/join', { body: { code: course.code, name: '발표학생', pin: '1234' } })).data.token;
  await call('POST', '/api/join', { body: { code: course.code, name: '안낸학생', pin: '1234' } });
  const f = new FormData();
  f.append('files', new Blob([await QR.toBuffer('img', { width: 120 })], { type: 'image/png' }), '시안.png');
  await call('POST', `/api/student/upload?a=${a.id}`, { student: st, body: f });
  // 사설 IP 주소는 서버가 미리보기를 가져오지 않음 → QR 로 대신
  await call('POST', '/api/student/links', { student: st, body: { links: [{ url: 'https://10.0.0.1/secret', title: '내부 주소' }, { url: 'https://192.168.0.1/x' }], assignmentId: a.id } });

  const zip = await JSZip.loadAsync((await call('GET', `/api/master/assignments/${a.id}/zip?t=${token}`)).data);
  const xName = Object.keys(zip.files).find((n) => n.endsWith('링크모음.xlsx'));
  assert.ok(xName, 'ZIP 에 링크모음.xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await zip.file(xName).async('nodebuffer'));
  const ws = wb.getWorksheet('링크 모음');
  assert.equal(ws.getRow(2).getCell(4).value, '내부 주소');
  assert.equal(ws.getRow(2).getCell(5).value.hyperlink, 'https://10.0.0.1/secret');
  const stat = wb.getWorksheet('제출 현황');
  assert.deepEqual(stat.getRow(1).values.slice(1), ['자리', '이름', '포스터']);
  assert.deepEqual([stat.getRow(2).getCell(3).value, stat.getRow(3).getCell(3).value], ['제출', '미제출']);
  const czip = await JSZip.loadAsync((await call('GET', `/api/master/courses/${course.id}/zip?t=${token}`)).data);
  assert.ok(Object.keys(czip.files).some((n) => n.endsWith('발표반/링크모음.xlsx')), '전체 ZIP 에도');

  const ppt = await call('GET', `/api/master/courses/${course.id}/pptx?t=${token}&a=${a.id}`);
  assert.equal(ppt.status, 200);
  assert.match(ppt.headers.get('content-type'), /presentationml/);
  const pz = await JSZip.loadAsync(ppt.data);
  const slides = Object.keys(pz.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  assert.equal(slides.length, 3, '표지 + 학생 1명 + 미제출');
  const xml = await pz.file('ppt/slides/slide2.xml').async('string');
  const rels = await pz.file('ppt/slides/_rels/slide2.xml.rels').async('string');
  assert.ok(xml.includes('발표학생') && xml.includes('내부 주소'));
  assert.ok(rels.includes('https://10.0.0.1/secret'), '링크가 눌러서 열림');
  assert.ok(Object.keys(pz.files).filter((n) => n.startsWith('ppt/media/')).length >= 3, '이미지 제출물 + QR 2개');
  assert.ok((await pz.file('ppt/slides/slide3.xml').async('string')).includes('안낸학생'));
  assert.equal((await call('GET', `/api/master/courses/${course.id}/pptx?t=${token}&a=nope`)).status, 404);
  assert.equal((await call('GET', `/api/master/courses/${course.id}/pptx`)).status, 401);
});

test('메시지: 공지·개인 메시지·학생 문의, 읽음 표시, 과목·학생 범위, 삭제', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '메시지반', maxStudents: 4 } });
  const other = (await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '다른반2', maxStudents: 4 } })).data.course;
  const s1 = (await call('POST', '/api/join', { body: { code: course.code, name: '일번', pin: '1234' } })).data;
  const s2 = (await call('POST', '/api/join', { body: { code: course.code, name: '이번', pin: '1234' } })).data;
  const x = (await call('POST', '/api/join', { body: { code: other.code, name: '남의반', pin: '1234' } })).data;
  const me = async (st) => (await call('GET', '/api/student/me', { student: st.token })).data.messages;

  assert.equal((await call('POST', `/api/master/courses/${course.id}/messages`, { token, body: { text: ' ' } })).status, 400);
  assert.equal((await call('POST', `/api/master/courses/${course.id}/messages`, { student: s1.token, body: { text: 'x' } })).status, 401, '학생은 공지 못 보냄');
  const notice = (await call('POST', `/api/master/courses/${course.id}/messages`, { token, body: { text: '오늘 18시까지 제출' } })).data.messages[0];
  assert.equal(notice.kind, 'notice');
  const dm = (await call('POST', `/api/master/courses/${course.id}/messages`, { token, body: { text: '일번 학생만 보세요', studentIds: [s1.studentId, x.studentId] } })).data.messages;
  assert.equal(dm.length, 1, '다른 과목 학생은 빠짐');

  let m1 = await me(s1);
  assert.deepEqual(m1.map((m) => [m.kind, m.text, m.read]), [['notice', '오늘 18시까지 제출', false], ['dm', '일번 학생만 보세요', false]]);
  assert.deepEqual((await me(s2)).map((m) => m.text), ['오늘 18시까지 제출'], '개인 메시지는 그 학생만');
  assert.equal((await me(x)).length, 0, '다른 과목 공지는 안 보임');

  // 학생 읽음 → 교사 화면에 읽음 수
  await call('POST', '/api/student/messages/read', { student: s1.token, body: { ids: m1.map((m) => m.id) } });
  m1 = await me(s1);
  assert.ok(m1.every((m) => m.read));
  const tm = (await call('GET', '/api/master/state', { token })).data.messages;
  assert.equal(tm.find((m) => m.id === notice.id).reads, 1);
  assert.ok(tm.find((m) => m.id === dm[0].id).readAt);

  // 학생 문의 → 교사가 읽음 → 학생에게 '읽음'
  assert.equal((await call('POST', '/api/student/messages', { student: s2.token, body: { text: '' } })).status, 400);
  const q = (await call('POST', '/api/student/messages', { student: s2.token, body: { text: '제출이 안 돼요' } })).data.message;
  assert.deepEqual([q.from, q.kind, q.read], ['student', 'question', false]);
  assert.equal((await call('GET', '/api/master/state', { token })).data.messages.find((m) => m.id === q.id).readAt, null);
  await call('POST', `/api/master/students/${s2.studentId}/messages/read`, { token });
  assert.equal((await me(s2)).find((m) => m.id === q.id).read, true);
  // 학생은 다른 학생 메시지를 읽음 처리 못 함
  await call('POST', '/api/student/messages/read', { student: s2.token, body: { ids: [dm[0].id] } });

  // 교사가 메시지 삭제
  await call('DELETE', `/api/master/messages/${notice.id}`, { token });
  assert.ok(!(await me(s2)).some((m) => m.id === notice.id));
  // 학생 삭제 시 그 학생 대화도 삭제
  await call('DELETE', `/api/master/students/${s2.studentId}`, { token });
  assert.ok(!(await call('GET', '/api/master/state', { token })).data.messages.some((m) => m.id === q.id));
});

test('메시지 파일 첨부: 공지·개인 메시지·학생 문의에 파일, 받는 사람만 열기, HTML 격리, 삭제하면 파일도 삭제', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '첨부반', maxStudents: 4 } });
  const other = (await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '첨부다른반', maxStudents: 4 } })).data.course;
  const s1 = (await call('POST', '/api/join', { body: { code: course.code, name: '첨부일', pin: '1234' } })).data;
  const s2 = (await call('POST', '/api/join', { body: { code: course.code, name: '첨부이', pin: '1234' } })).data;
  const x = (await call('POST', '/api/join', { body: { code: other.code, name: '첨부남', pin: '1234' } })).data;
  const url = (m, a, t, opt = '') => `${BASE}/msgfiles/${m.id}/${a.id}?t=${encodeURIComponent(t)}${opt}`;

  // 글 없이 파일만 보내는 공지
  const f1 = new FormData();
  f1.append('text', '');
  f1.append('files', new Blob(['공지 첨부 내용']), '안내문.txt');
  const notice = (await call('POST', `/api/master/courses/${course.id}/messages`, { token, body: f1 })).data.messages[0];
  assert.equal(notice.kind, 'notice');
  assert.deepEqual(notice.attachments.map((a) => [a.name, a.ext, a.size]), [['안내문.txt', 'txt', Buffer.byteLength('공지 첨부 내용')]]);
  assert.equal(notice.attachments[0].stored, undefined, '저장 경로는 숨김');

  // 두 학생에게 개인 메시지 + 파일 2개 (HTML 포함)
  const f2 = new FormData();
  f2.append('text', '자료 확인하세요');
  f2.append('studentIds', JSON.stringify([s1.studentId, s2.studentId, x.studentId]));
  f2.append('files', new Blob(['%PDF-1.4 test']), '과제 안내.pdf');
  f2.append('files', new Blob(['<script>alert(localStorage.lb_master)</script><h1>예제</h1>'], { type: 'text/html' }), 'example.html');
  const dms = (await call('POST', `/api/master/courses/${course.id}/messages`, { token, body: f2 })).data.messages;
  assert.equal(dms.length, 2, '다른 과목 학생은 빠짐');
  assert.deepEqual(dms[0].attachments.map((a) => a.name), ['과제 안내.pdf', 'example.html']);

  // 형식·빈 메시지 검사
  const bad = new FormData();
  bad.append('files', new Blob(['MZ']), 'virus.exe');
  assert.equal((await call('POST', `/api/master/courses/${course.id}/messages`, { token, body: bad })).status, 415);
  assert.equal((await call('POST', `/api/master/courses/${course.id}/messages`, { token, body: new FormData() })).status, 400);

  // 학생 화면: 첨부 목록
  const m1 = (await call('GET', '/api/student/me', { student: s1.token })).data.messages;
  const dm1 = m1.find((m) => m.kind === 'dm');
  assert.equal(dm1.attachments.length, 2);
  const pdf = dm1.attachments[0];
  const html = dm1.attachments[1];

  // 열기 권한: 받은 학생·교사만. 다른 학생·다른 과목·토큰 없음은 거부
  const ok = await fetch(url(dm1, pdf, s1.token));
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /^application\/pdf/);
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(url(dm1, pdf, token))).status, 200, '교사');
  assert.equal((await fetch(url(dm1, pdf, s2.token))).status, 404, '다른 학생에게 온 메시지 파일');
  assert.equal((await fetch(url(dm1, pdf, ''))).status, 404);
  const dl = await fetch(url(dm1, pdf, s1.token, '&download=1'));
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  // 공지 파일: 같은 과목 학생은 모두, 다른 과목은 안 됨
  const na = notice.attachments[0];
  assert.equal(await (await fetch(url(notice, na, s2.token))).text(), '공지 첨부 내용');
  assert.equal((await fetch(url(notice, na, x.token))).status, 404);

  // HTML 첨부: 토큰 없는 서명 주소로 격리 실행
  const r = await fetch(url(dm1, html, s1.token), { redirect: 'manual' });
  assert.equal(r.status, 302);
  const loc = r.headers.get('location');
  assert.match(loc, /^\/view\/a\//);
  assert.ok(!loc.includes(s1.token));
  const v = await fetch(BASE + loc);
  assert.match(v.headers.get('content-security-policy'), /^sandbox allow-scripts/);
  assert.ok(!/allow-same-origin/.test(v.headers.get('content-security-policy')));
  assert.ok((await v.text()).includes('<h1>예제</h1>'));

  // 한 학생 메시지를 지워도 다른 학생 쪽 파일은 남고, 둘 다 지우면 파일 삭제
  const dm2 = dms.find((m) => m.studentId === s2.studentId);
  const stored = path.join(dataDir, 'messages', course.id);
  const count = () => fs.readdirSync(stored).length;
  assert.equal(count(), 3);
  await call('DELETE', `/api/master/messages/${dm1.id}`, { token });
  assert.equal((await fetch(url(dm1, pdf, s1.token))).status, 404);
  assert.equal((await fetch(url(dm2, dm2.attachments[0], s2.token))).status, 200, '함께 받은 다른 학생은 그대로');
  assert.equal(count(), 3);
  await call('DELETE', `/api/master/messages/${dm2.id}`, { token });
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(count(), 1, '공지 파일만 남음');
  // 학생 문의에도 파일 (글 없이 캡처만, 5개 제한) → 교사·본인만 열기
  const qf = new FormData();
  qf.append('files', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')]), '오류화면.png');
  const q = (await call('POST', '/api/student/messages', { student: s1.token, body: qf })).data.message;
  assert.deepEqual([q.kind, q.text, q.attachments[0].name], ['question', '', '오류화면.png']);
  const qa = q.attachments[0];
  assert.equal((await fetch(url(q, qa, token))).status, 200, '교사');
  assert.match((await fetch(url(q, qa, s1.token))).headers.get('content-type'), /^image\/png/);
  assert.equal((await fetch(url(q, qa, s2.token))).status, 404, '다른 학생');
  assert.equal((await call('GET', '/api/master/state', { token })).data.messages.find((m) => m.id === q.id).attachments.length, 1);
  const many = new FormData();
  for (let i = 0; i < 6; i++) many.append('files', new Blob(['x']), `${i}.txt`);
  assert.equal((await call('POST', '/api/student/messages', { student: s1.token, body: many })).status, 400, '6개는 거부');
  const bad2 = new FormData();
  bad2.append('files', new Blob(['MZ']), 'a.exe');
  assert.equal((await call('POST', '/api/student/messages', { student: s1.token, body: bad2 })).status, 415);
  // 학생 삭제 시 그 학생 문의 파일도 삭제
  await call('DELETE', `/api/master/students/${s1.studentId}`, { token });
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(count(), 1, '공지 파일만 남음');
  // 과목 삭제 시 첨부 폴더도 삭제
  await call('DELETE', `/api/master/courses/${course.id}`, { token });
  assert.ok(!fs.existsSync(stored));
});

test('팀 게시판: 교사 배정(한 팀만), 팀원·교사만 글·댓글·파일·할 일, 팀 과제 제출 공유·ZIP 팀 폴더, 정리', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '공모전반', maxStudents: 6 } });
  const join = async (name) => (await call('POST', '/api/join', { body: { code: course.code, name, pin: '1234' } })).data;
  const [a1, a2, b1] = [await join('가팀원1'), await join('가팀원2'), await join('나팀원1')];
  const T = (t) => call('GET', '/api/student/team', { student: t.token });

  const ta = (await call('POST', `/api/master/courses/${course.id}/teams`, { token, body: { name: '가팀' } })).data.team;
  const tb = (await call('POST', `/api/master/courses/${course.id}/teams`, { token, body: {} })).data.team;
  assert.equal(tb.name, '2팀', '이름 없으면 n팀');
  assert.equal((await call('POST', `/api/master/courses/${course.id}/teams`, { student: a1.token, body: {} })).status, 401);
  await call('PATCH', `/api/master/teams/${tb.id}`, { token, body: { memberIds: [a1.studentId, b1.studentId] } });
  // a1 을 가팀으로 옮기면 2팀에서 빠짐
  const up = await call('PATCH', `/api/master/teams/${ta.id}`, { token, body: { memberIds: [a1.studentId, a2.studentId, 'nope'], contest: { name: '청소년 앱 공모전', url: 'https://example.com/c', dueAt: Date.now() + 86400000 } } });
  assert.deepEqual(up.data.team.memberIds, [a1.studentId, a2.studentId]);
  assert.equal(up.data.team.contest.name, '청소년 앱 공모전');
  assert.equal((await call('PATCH', `/api/master/teams/${ta.id}`, { token, body: { contest: { name: 'x', url: 'javascript:alert(1)' } } })).status, 400);
  let st = (await call('GET', '/api/master/state', { token })).data.teams;
  assert.deepEqual(st.find((t) => t.id === tb.id).memberIds, [b1.studentId]);

  // 학생: 내 팀 정보 (/me 와 /team)
  const me1 = (await call('GET', '/api/student/me', { student: a1.token })).data.team;
  assert.equal(me1.team.name, '가팀');
  assert.deepEqual(me1.team.members.map((m) => m.name), ['가팀원1', '가팀원2']);

  // 글 (파일 포함) → 같은 팀만 보임
  const f = new FormData();
  f.append('text', '아이디어: 급식 메뉴 앱');
  f.append('files', new Blob(['기획 초안']), '기획서.txt');
  const posted = await call('POST', '/api/student/team/posts', { student: a1.token, body: f });
  assert.equal(posted.status, 200);
  const post = posted.data.posts[0];
  assert.deepEqual([post.author.name, post.mine, post.attachments[0].name], ['가팀원1', true, '기획서.txt']);
  assert.equal((await T(a2)).data.posts[0].mine, false);
  assert.equal((await T(b1)).data.posts.length, 0, '다른 팀은 안 보임');
  assert.equal((await call('POST', '/api/student/team/posts', { student: a1.token, body: { text: ' ' } })).status, 400);

  // 첨부 열기: 팀원·교사만
  const fu = (t) => `${BASE}/teamfiles/${post.id}/${post.attachments[0].id}?t=${encodeURIComponent(t)}`;
  assert.equal(await (await fetch(fu(a2.token))).text(), '기획 초안');
  assert.equal((await fetch(fu(token))).status, 200);
  assert.equal((await fetch(fu(b1.token))).status, 404);

  // 댓글: 팀원·교사, 다른 팀은 404, 남의 댓글은 못 지움
  const cm = await call('POST', `/api/team/posts/${post.id}/comments`, { student: a2.token, body: { text: '좋아요!' } });
  assert.equal(cm.data.posts[0].comments[0].author.name, '가팀원2');
  assert.equal((await call('POST', `/api/team/posts/${post.id}/comments`, { student: b1.token, body: { text: '몰래' } })).status, 404);
  const tc = await call('POST', `/api/team/posts/${post.id}/comments`, { token, body: { text: '선생님 의견' } });
  assert.equal(tc.data.posts[0].comments[1].author.name, '선생님');
  const cid = cm.data.posts[0].comments[0].id;
  assert.equal((await call('DELETE', `/api/team/posts/${post.id}/comments/${cid}`, { student: a1.token })).status, 403);
  assert.equal((await call('DELETE', `/api/team/posts/${post.id}`, { student: a2.token })).status, 403, '남의 글');
  // 교사도 팀 게시판에 글
  await call('POST', `/api/master/teams/${ta.id}/posts`, { token, body: { text: '마감 일주일 전 중간 점검' } });
  assert.equal((await T(a1)).data.posts[0].author.type, 'teacher');

  // 할 일: 담당자는 팀원만, 완료 체크
  const task = (await call('POST', '/api/student/team/tasks', { student: a1.token, body: { title: '화면 설계', assigneeId: b1.studentId, dueAt: Date.now() + 3600e3 } })).data.tasks[0];
  assert.equal(task.assigneeId, null, '다른 팀 학생은 담당자 불가');
  const done = await call('PATCH', `/api/team/tasks/${task.id}`, { student: a2.token, body: { done: true, assigneeId: a2.studentId } });
  assert.deepEqual([done.data.tasks[0].done, done.data.tasks[0].assigneeId], [true, a2.studentId]);
  assert.equal((await call('PATCH', `/api/team/tasks/${task.id}`, { student: b1.token, body: { done: false } })).status, 404);
  st = (await call('GET', '/api/master/state', { token })).data.teams.find((t) => t.id === ta.id);
  assert.deepEqual([st.posts, st.tasks, st.tasksDone], [2, 1, 1]);

  // 팀 과제: 팀원 제출이 서로 보이고 열림, 다른 팀은 못 엶, ZIP 은 팀 폴더
  const asg = (await call('POST', `/api/master/courses/${course.id}/assignments`, { token, body: { title: '공모전 출품작', team: true } })).data.assignment;
  assert.equal(asg.team, true);
  const sub = new FormData();
  sub.append('files', new Blob(['최종본']), '출품작.txt');
  const upd = await call('POST', `/api/student/upload?a=${asg.id}`, { student: a1.token, body: sub });
  assert.equal(upd.status, 200, JSON.stringify(upd.data));
  const sb = (await T(a2)).data.submissions.find((x) => x.assignmentId === asg.id);
  assert.deepEqual(sb.files.map((x) => [x.name, x.by.name]), [['출품작.txt', '가팀원1']]);
  const fid = sb.files[0].id;
  assert.equal((await fetch(`${BASE}/files/${fid}?t=${a2.token}`)).status, 200, '같은 팀은 열림');
  assert.equal((await fetch(`${BASE}/files/${fid}?t=${b1.token}`)).status, 404, '다른 팀은 못 엶');
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync((await call('GET', `/api/master/assignments/${asg.id}/zip?t=${token}`)).data);
  const names = Object.keys(zip.files);
  assert.ok(names.some((n) => /\/팀_가팀\/.*가팀원1\/출품작\.txt$/.test(n)), names.join('\n'));
  const csv = await zip.file(names.find((n) => n.endsWith('제출현황.csv'))).async('string');
  assert.match(csv, /"가팀","제출",.*"가팀원2","미제출"/, '팀원 한 명만 내도 팀 제출');

  // 학생 삭제 → 팀에서 빠짐, 팀 삭제 → 글·할 일·파일 삭제
  await call('DELETE', `/api/master/students/${a2.studentId}`, { token });
  assert.deepEqual((await call('GET', '/api/master/state', { token })).data.teams.find((t) => t.id === ta.id).memberIds, [a1.studentId]);
  const dir = path.join(dataDir, 'teams', course.id, ta.id);
  assert.ok(fs.existsSync(dir));
  await call('DELETE', `/api/master/teams/${ta.id}`, { token });
  assert.equal((await T(a1)).status, 404, '팀이 없으면 404');
  assert.equal((await call('GET', '/api/student/me', { student: a1.token })).data.team, null);
  assert.ok(!fs.existsSync(dir));
  assert.equal((await fetch(fu(token))).status, 404);
});

test('HTML 제출: 토큰 없는 서명 주소로 격리(sandbox) 실행, 위장 파일은 확장자대로, 서명 위조·만료 거부', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: 'HTML반', maxStudents: 3 } });
  const st = (await call('POST', '/api/join', { body: { code: course.code, name: '웹학생', pin: '1234' } })).data.token;
  const form = new FormData();
  form.append('files', new Blob(['<script>alert(localStorage.lb_master)</script><h1>게임</h1>'], { type: 'text/html' }), 'game.html');
  form.append('files', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), '위장.txt');
  const up = await call('POST', '/api/student/upload', { student: st, body: form });
  assert.equal(up.status, 200);
  const [html, txt] = up.data.student.files;
  assert.equal(html.ext, 'html');

  const r = await fetch(`${BASE}/files/${html.id}?t=${token}`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const loc = r.headers.get('location');
  assert.match(loc, /^\/view\/f\//);
  assert.ok(!loc.includes(token), '서명 주소에 교사 토큰이 없음');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  const v = await fetch(BASE + loc);
  assert.equal(v.status, 200);
  assert.match(v.headers.get('content-type'), /^text\/html/);
  assert.match(v.headers.get('content-security-policy'), /^sandbox allow-scripts/);
  assert.ok(!/allow-same-origin/.test(v.headers.get('content-security-policy')));
  assert.ok((await v.text()).includes('<h1>게임</h1>'));
  assert.equal((await fetch(BASE + loc.replace(/s=[^&]+/, 's=AAAA'))).status, 403, '서명 위조');
  assert.equal((await fetch(BASE + loc.replace(/e=\d+/, `e=${Date.now() - 1000}`))).status, 403, '만료');
  assert.equal((await fetch(`${BASE}/view/f/${txt.id}?e=1&s=x`)).status, 403);
  assert.equal((await fetch(`${BASE}/files/${html.id}?t=wrong`, { redirect: 'manual' })).status, 404, '권한 없으면 서명 주소도 안 줌');

  const t = await fetch(`${BASE}/files/${txt.id}?t=${token}`);
  assert.match(t.headers.get('content-type'), /^text\/plain/, '브라우저가 보낸 text/html 이 아니라 확장자대로');
  assert.equal(t.headers.get('x-content-type-options'), 'nosniff');
  const d = await fetch(`${BASE}/files/${html.id}?t=${token}&download=1`, { redirect: 'manual' });
  assert.equal(d.status, 200);
  assert.match(d.headers.get('content-disposition'), /attachment/);
});

test('공용 PC 모드: 과목 설정이 입장 확인·입장·개인 링크 응답에 전달됨', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: 'PC실', maxStudents: 3 } });
  assert.equal(course.sharedPc, false);
  const r = await call('PATCH', `/api/master/courses/${course.id}`, { token, body: { sharedPc: true } });
  assert.equal(r.data.course.sharedPc, true);
  assert.equal((await call('POST', '/api/join/check', { body: { code: course.code } })).data.sharedPc, true);
  const j = await call('POST', '/api/join', { body: { code: course.code, name: '공용', pin: '1234' } });
  assert.equal(j.data.sharedPc, true);
  assert.equal((await call('POST', '/api/join', { body: { code: course.code, name: '공용', pin: '1234' } })).data.sharedPc, true, '재입장도');
  assert.equal((await call('POST', '/api/join/key', { body: { key: j.data.key } })).data.sharedPc, true);
  assert.equal((await call('GET', '/api/student/me', { student: (await call('POST', '/api/join/key', { body: { key: j.data.key } })).data.token })).data.course.sharedPc, true);
});

// 로그인 차단 테스트는 이 IP 를 15분간 막으므로 항상 마지막에 둔다
test('Google OTP: 설정한 계정의 코드 확인 링크·통합 링크에만 현재 6자리 코드, 비밀 키는 노출 안 함', async () => {
  const { totp, base32Decode } = require('../totp');
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const reg = await call('POST', '/api/master/mailboxes', { token, body: { text: 'flow@example.com 공용계정\nother-otp@example.com' } });
  const flow = reg.data.mailboxes.find((b) => b.address === 'flow@example.com');
  const other = reg.data.mailboxes.find((b) => b.address === 'other-otp@example.com');

  assert.equal((await call('GET', `/api/code/${flow.token}`)).data.otp, true);
  assert.equal((await call('GET', `/api/code/${other.token}`)).data.otp, false, '다른 계정 링크에는 OTP 없음');

  const before = Date.now();
  const r = await call('GET', `/api/code/${flow.token}/otp`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.data.account, 'flow@example.com');
  assert.match(r.data.code, /^\d{6}$/);
  assert.equal(r.data.period, 30);
  assert.ok(r.data.remaining >= 1 && r.data.remaining <= 30);
  const key = base32Decode(OTP_SECRET);
  assert.ok([totp(key, before), totp(key, Date.now())].includes(r.data.code), '서버 코드 = 같은 키로 계산한 코드');
  assert.ok(!JSON.stringify(r.data).toLowerCase().includes('gezd'), '비밀 키는 응답에 없음');

  assert.equal((await call('GET', `/api/code/${other.token}/otp`)).status, 404);
  assert.equal((await call('GET', '/api/code/nope/otp')).status, 404);
  const allTok = (await call('GET', '/api/master/state', { token })).data.codeAllToken;
  assert.equal((await call('GET', `/api/code/${allTok}`)).data.otp, true);
  assert.equal((await call('GET', `/api/code/${allTok}/otp`)).status, 200);

  const st = (await call('GET', '/api/master/state', { token })).data;
  assert.deepEqual(st.googleOtp, { configured: true, account: 'flow@example.com', error: null });
  assert.ok(!JSON.stringify(st).toLowerCase().includes('gezd'), '교사 화면 데이터에도 비밀 키 없음');
});

test('보안: 검색엔진·AI 수집기 차단, robots.txt, noindex', async () => {
  const bot = await fetch(`${BASE}/master`, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } });
  assert.equal(bot.status, 403);
  const fb = await fetch(`${BASE}/student?code=ABC`, { headers: { 'User-Agent': 'facebookexternalhit/1.1' } });
  assert.equal(fb.status, 403);
  const gpt = await fetch(`${BASE}/api/public/config`, { headers: { 'User-Agent': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.1; +https://openai.com/gptbot)' } });
  assert.equal(gpt.status, 403);
  const robots = await fetch(`${BASE}/robots.txt`, { headers: { 'User-Agent': 'Googlebot/2.1' } });
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Disallow: \//);
  const human = await fetch(`${BASE}/master`);
  assert.equal(human.status, 200);
  assert.match(human.headers.get('x-robots-tag'), /noindex/);
  assert.match(await human.text(), /name="robots" content="noindex/);
});

test('입장 방식: 승인 후 입장 · 명단 입장 · 이름 변경 제한', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  // 새 과목은 기본으로 승인 후 입장
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { name: '승인반', maxStudents: 5 } });
  assert.equal(course.joinMode, 'approve');
  assert.equal((await call('POST', '/api/join/check', { body: { code: course.code } })).data.joinMode, 'approve');

  const req1 = await call('POST', '/api/join', { body: { code: course.code, name: '이가윤', pin: '1234' } });
  assert.equal(req1.status, 202);
  assert.equal(req1.data.pending, true);
  assert.equal((await call('POST', '/api/join/status', { body: { requestToken: req1.data.requestToken } })).data.status, 'pending');
  // 아직 학생이 아님
  let ms = (await call('GET', '/api/master/state', { token })).data;
  assert.ok(!ms.students.some((s) => s.courseId === course.id));
  const pend = ms.joinRequests.filter((r) => r.courseId === course.id);
  assert.deepEqual(pend.map((r) => r.name), ['이가윤']);
  assert.equal(pend[0].pinHash, undefined, 'PIN 해시는 보내지 않음');
  // 승인 → 학생 화면이 토큰을 받음
  assert.equal((await call('POST', `/api/master/join-requests/${pend[0].id}/approve`, { token })).status, 200);
  const ok = await call('POST', '/api/join/status', { body: { requestToken: req1.data.requestToken } });
  assert.equal(ok.data.status, 'approved');
  const me = await call('GET', '/api/student/me', { student: ok.data.token });
  assert.equal(me.data.student.name, '이가윤');
  assert.equal(me.data.course.roster, undefined, '학생에게 명단을 보내지 않음');
  // 승인된 학생은 같은 이름·PIN 으로 바로 재입장 (승인 다시 필요 없음)
  assert.equal((await call('POST', '/api/join', { body: { code: course.code, name: '이가윤', pin: '1234' } })).status, 200);
  // 거절
  const req2 = await call('POST', '/api/join', { body: { code: course.code, name: '모르는사람', pin: '0000' } });
  const r2 = (await call('GET', '/api/master/state', { token })).data.joinRequests.find((r) => r.name === '모르는사람');
  assert.equal((await call('POST', `/api/master/join-requests/${r2.id}/reject`, { token })).status, 200);
  assert.equal((await call('POST', '/api/join/status', { body: { requestToken: req2.data.requestToken } })).data.status, 'rejected');
  // 모두 승인
  await call('POST', '/api/join', { body: { code: course.code, name: '가', pin: '1111' } });
  await call('POST', '/api/join', { body: { code: course.code, name: '나', pin: '2222' } });
  const all = await call('POST', `/api/master/courses/${course.id}/join-requests/approve-all`, { token });
  assert.equal(all.data.approved, 2);

  // 명단 입장: 명단에 없으면 거부, 띄어쓰기는 무시
  assert.equal((await call('PATCH', `/api/master/courses/${course.id}`, { token, body: { joinMode: 'roster', roster: '' } })).status, 400);
  const p = await call('PATCH', `/api/master/courses/${course.id}`, { token, body: { joinMode: 'roster', roster: '홍 길동\n김철수, 김철수' } });
  assert.equal(p.status, 200);
  assert.deepEqual(p.data.course.roster, ['홍 길동', '김철수']);
  assert.equal((await call('POST', '/api/join', { body: { code: course.code, name: '침입자', pin: '1234' } })).status, 403);
  const hong = await call('POST', '/api/join', { body: { code: course.code, name: '홍길동', pin: '1234' } });
  assert.equal(hong.status, 200);
  // 명단 과목에서는 명단에 없는 이름으로 못 바꿈
  assert.equal((await call('PATCH', '/api/student/name', { student: hong.data.token, body: { name: '다른이름' } })).status, 403);
  assert.equal((await call('PATCH', '/api/student/name', { student: hong.data.token, body: { name: '김철수' } })).status, 200);

  // 활동 기록에 입장 요청·승인·거절·거부가 남음
  const logs = (await call('GET', `/api/master/logs?courseId=${course.id}&type=access`, { token })).data.logs;
  const types = new Set(logs.map((e) => e.type));
  for (const t of ['join_request', 'join_approve', 'join_reject', 'join_denied', 'rejoin']) assert.ok(types.has(t), t);
  assert.equal((await call('GET', '/api/master/logs')).status, 401);
});

test('휴지통·활동 기록: 제출물 비우기 후 되살리기, 7일 보관 표시, 기록 검색·CSV', async () => {
  const { data: { token } } = await call('POST', '/api/master/login', { body: { password: 'test-pw' } });
  const { data: { course } } = await call('POST', '/api/master/courses', { token, body: { joinMode: 'open', name: '휴지통반', maxStudents: 5 } });
  const a = (await call('POST', `/api/master/courses/${course.id}/assignments`, { token, body: { title: '중간과제' } })).data.assignment;
  const st = (await call('POST', '/api/join', { body: { code: course.code, name: '이가윤', pin: '1234' } })).data;
  const form = new FormData(); form.append('files', new Blob(['MIDTERM']), '중간보고서.txt');
  const up = await call('POST', `/api/student/upload?a=${a.id}`, { student: st.token, body: form });
  assert.equal(up.status, 200);

  // 과제 제출물 비우기 → 학생 목록에서는 사라지고 휴지통에 들어감
  assert.equal((await call('POST', `/api/master/assignments/${a.id}/clear-submissions`, { token })).data.removed, 1);
  assert.equal((await call('GET', '/api/student/me', { student: st.token })).data.student.files.length, 0);
  const trash = (await call('GET', '/api/master/trash', { token })).data;
  const item = trash.items.find((x) => x.name === '중간보고서.txt');
  assert.ok(item);
  assert.equal(trash.days, 7);
  assert.equal(item.studentName, '이가윤');
  assert.equal(item.assignmentTitle, '중간과제');
  assert.ok(item.canRestore && item.hasFile);
  assert.ok(Math.abs(item.expiresAt - item.deletedAt - 7 * 86400000) < 1000);
  // 내려받기 (교사만)
  assert.equal((await call('GET', `/trash/${item.id}?t=${token}`)).data.toString(), 'MIDTERM');
  assert.equal((await call('GET', `/trash/${item.id}?t=${st.token}`)).status, 401);
  const tz = await call('GET', `/api/master/trash/zip?t=${token}`);
  assert.equal(tz.status, 200);
  assert.ok(tz.data.includes(Buffer.from('목록.csv')));
  // 되살리기 → 다시 그 과제 제출물로
  assert.equal((await call('POST', `/api/master/trash/${item.id}/restore`, { token })).status, 200);
  const back = (await call('GET', '/api/student/me', { student: st.token })).data.student.files;
  assert.equal(back.length, 1);
  assert.equal(back[0].assignmentId, a.id);
  assert.equal((await call('GET', `/files/${back[0].id}?t=${st.token}`)).data.toString(), 'MIDTERM');
  assert.ok(!(await call('GET', '/api/master/trash', { token })).data.items.some((x) => x.id === item.id));

  // 과제를 지워도 어느 과제였는지 남음
  assert.equal((await call('DELETE', `/api/master/assignments/${a.id}`, { token })).status, 200);
  const other = (await call('GET', '/api/student/me', { student: st.token })).data.student.files[0];
  assert.equal(other.assignmentId, null);
  assert.equal(other.fromAssignment, '중간과제');
  const zip = await call('GET', `/api/master/courses/${course.id}/zip?t=${token}`);
  assert.ok(zip.data.includes(Buffer.from('삭제된 과제_중간과제')));

  // 학생을 지워도 파일은 휴지통에서 내려받을 수 있음 (되살리기는 불가)
  await call('DELETE', `/api/master/students/${st.studentId}`, { token });
  const gone = (await call('GET', '/api/master/trash', { token })).data.items.find((x) => x.studentId === st.studentId);
  assert.ok(gone && !gone.canRestore && gone.hasFile);
  assert.equal((await call('POST', `/api/master/trash/${gone.id}/restore`, { token })).status, 409);
  assert.equal((await call('GET', `/trash/${gone.id}?t=${token}`)).data.toString(), 'MIDTERM');
  // 영구 삭제
  assert.equal((await call('DELETE', `/api/master/trash/${gone.id}`, { token })).status, 200);
  assert.equal((await call('GET', `/trash/${gone.id}?t=${token}`)).status, 404);

  // 활동 기록: 학생이 지워진 뒤에도 '이가윤이 중간과제에 냈는지' 확인 가능
  const logs = (await call('GET', '/api/master/logs?q=이가윤 중간과제&type=submit', { token })).data.logs;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, 'upload');
  assert.equal(logs[0].assignmentTitle, '중간과제');
  assert.deepEqual(logs[0].files.map((f) => f.name), ['중간보고서.txt']);
  const del = (await call('GET', `/api/master/logs?courseId=${course.id}&type=delete`, { token })).data.logs.map((e) => e.type);
  for (const t of ['clear_submissions', 'file_delete', 'assignment_delete', 'student_delete', 'trash_purge']) assert.ok(del.includes(t), t);
  const csv = await call('GET', `/api/master/logs.csv?t=${token}&courseId=${course.id}`);
  assert.match(csv.data.toString(), /파일 제출.*이가윤.*중간과제/);
  // 교사 로그인도 기록 (IP 포함)
  const login = (await call('GET', '/api/master/logs?type=teacher_login', { token })).data.logs[0];
  assert.ok(login.ip);

  // 전체 백업 ZIP
  const bk = await call('GET', `/api/master/backup?t=${token}`);
  assert.equal(bk.status, 200);
  assert.ok(bk.data.includes(Buffer.from('backup/state.json')));
  assert.ok((await call('GET', '/api/master/backups', { token })).data.snapshots.length >= 1);
});

test('교사: 모든 기기 로그아웃, 비밀번호를 바꾸면 다른 기기 로그아웃', async () => {
  const t1 = (await call('POST', '/api/master/login', { body: { password: 'test-pw' } })).data.token;
  const t2 = (await call('POST', '/api/master/login', { body: { password: 'test-pw' } })).data.token;
  assert.equal((await call('POST', '/api/master/logout-all', { token: t1 })).status, 200);
  assert.equal((await call('GET', '/api/master/state', { token: t1 })).status, 401);
  assert.equal((await call('GET', '/api/master/state', { token: t2 })).status, 401);
  const t3 = (await call('POST', '/api/master/login', { body: { password: 'test-pw' } })).data.token;
  const t4 = (await call('POST', '/api/master/login', { body: { password: 'test-pw' } })).data.token;
  assert.equal((await call('POST', '/api/master/password', { token: t3, body: { password: 'test-pw' } })).status, 200);
  assert.equal((await call('GET', '/api/master/state', { token: t3 })).status, 200);
  assert.equal((await call('GET', '/api/master/state', { token: t4 })).status, 401);
});


test('로그인 실패가 반복되면 차단', async () => {
  let last;
  for (let i = 0; i < 11; i++) last = await call('POST', '/api/master/login', { body: { password: 'wrong' } });
  assert.equal(last.status, 429);
  // 차단 중에는 올바른 비밀번호도 거부
  assert.equal((await call('POST', '/api/master/login', { body: { password: 'test-pw' } })).status, 429);
});
