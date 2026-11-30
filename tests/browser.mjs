import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright';
import { teacher, childA, database } from './db-fixture.mjs';

const endpoint = 'https://manitto-test.supabase.co';
const build = spawnSync(process.execPath, ['scripts/build.mjs', '--browser-test'], {
  env: { ...process.env, MANITTO_SUPABASE_URL: endpoint, MANITTO_SUPABASE_KEY: 'sb_publishable_synthetic',
    MANITTO_TURNSTILE_SITE_KEY: '', MANITTO_REQUIRE_CONFIG: 'false' }, stdio: 'inherit',
});
assert.equal(build.status, 0);

const fields = {
  teacher_list: [], teacher_overview: ['p_activity'], teacher_import: ['p_activities'],
  teacher_issue_card_pins: ['p_activity', 'p_picks'], teacher_print_card_pins: ['p_activity', 'p_students'],
  teacher_roster: ['p_activity', 'p_mode', 'p_students', 'p_expected'],
  teacher_write: ['p_action', 'p_activity', 'p_data'],
  student_login: ['p_activity', 'p_no', 'p_pin'], student_get: ['p_activity'],
  student_write: ['p_action', 'p_activity', 'p_data'],
};
const mime = { 'index.html': 'text/html', 'app.js': 'text/javascript', 'app.css': 'text/css' };
const users = {
  [teacher]: { id: teacher, role: 'authenticated', aud: 'authenticated', email: 'teacher@example.test', is_anonymous: false,
    app_metadata: {}, user_metadata: {}, created_at: '2020-01-01' },
  [childA]: { id: childA, role: 'authenticated', aud: 'authenticated', is_anonymous: true,
    app_metadata: {}, user_metadata: {}, created_at: '2020-01-01' },
};
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = user => encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({
  sub: user.id, is_anonymous: user.is_anonymous, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600,
}) + '.c2ln';

test('mobile student and teacher exchange missions, private notes, and guesses', async t => {
  const { pg, as, rpc } = await database();
  t.after(() => pg.close());
  const server = createServer(async (req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname.split('/').pop() || 'index.html';
    if (!Object.hasOwn(mime, name)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': mime[name] }).end(await readFile(new URL('../.tooling/browser-dist/' + name, import.meta.url)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const site = 'http://127.0.0.1:' + server.address().port + '/manitto/';
  const browser = await chromium.launch({ executablePath: process.env.MANITTO_CHROME || undefined });
  t.after(() => browser.close());

  let joined = [];
  let count = 0;
  const unexpected = [];
  async function connect(context) {
    await context.route(endpoint + '/**', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const headers = { 'access-control-allow-origin': '*' };
      const send = (value, status = 200) => route.fulfill({ json: value, status, headers });
      if (url.pathname === '/auth/v1/token' || url.pathname === '/auth/v1/signup') {
        const user = url.pathname.endsWith('token') ? users[teacher] : users[childA];
        await send({ access_token: token(user), refresh_token: 'synthetic-refresh', token_type: 'bearer', expires_in: 3600, user });
        return;
      }
      if (url.pathname === '/auth/v1/logout') { await route.fulfill({ status: 204, headers }); return; }
      const match = /^\/rest\/v1\/rpc\/manitto_(\w+)$/.exec(url.pathname);
      if (!match || !Object.hasOwn(fields, match[1])) { unexpected.push(url.pathname); await send({}, 404); return; }
      const command = match[1];
      const claims = JSON.parse(Buffer.from(req.headers().authorization.split('.')[1], 'base64url').toString());
      const args = req.postDataJSON() ?? {};
      try {
        const result = await rpc(claims.sub, claims.is_anonymous, command, fields[command].map(key => args[key]));
        await send(result);
        if (command.endsWith('write') && args.p_activity) {
          const audience = command === 'teacher_write' ? 'student' : 'teacher';
          for (const channel of joined.filter(c => c.topic.includes('-' + audience + '-' + args.p_activity))) {
            const user = audience === 'teacher' ? users[teacher] : users[childA];
            const visible = await as(user.id, user.is_anonymous, 'select * from public.manitto_sync where activity_id=$1 and audience=$2',
              [args.p_activity, audience]);
            if (!visible.rows.length) continue;
            channel.send(channel.join, null, channel.topic, 'postgres_changes', {
              ids: [1], data: { type: 'UPDATE', schema: 'public', table: 'manitto_sync',
                columns: [{ name: 'audience', type: 'text' }], record: { audience }, commit_timestamp: new Date().toISOString() },
            });
            count += 1;
          }
        }
      } catch (error) { await send({ code: error.code, message: error.message }, error.code === '42501' ? 403 : 400); }
    });
    await context.routeWebSocket(/wss:\/\/manitto-test\.supabase\.co\/realtime/, socket => {
      socket.onClose(() => { joined = joined.filter(channel => channel.socket !== socket); });
      socket.onMessage(raw => {
        const message = JSON.parse(String(raw));
        const v2 = Array.isArray(message);
        const [join, ref, topic, event, payload] = v2 ? message :
          [message.join_ref, message.ref, message.topic, message.event, message.payload];
        const send = (joinRef, id, name, type, data) => socket.send(JSON.stringify(v2 ?
          [joinRef, id, name, type, data] : { join_ref: joinRef, ref: id, topic: name, event: type, payload: data }));
        if (event === 'phx_join') {
          joined.push({ join, topic, send, socket });
          send(join, ref, topic, 'phx_reply', { status: 'ok',
            response: { postgres_changes: payload.config.postgres_changes.map(filter => ({ ...filter, id: 1 })) } });
        } else if (event === 'heartbeat' || event === 'phx_leave') {
          send(join, ref, topic, 'phx_reply', { status: 'ok', response: {} });
          if (event === 'phx_leave') joined = joined.filter(channel => channel.topic !== topic);
        }
      });
    });
  }

  const instructor = await browser.newContext();
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await Promise.all([connect(instructor), connect(mobile)]);
  const teacherPage = await instructor.newPage();
  const studentPage = await mobile.newPage();
  teacherPage.on('dialog', d => d.accept());
  const browserErrors = [];
  for (const page of [teacherPage, studentPage]) page.on('pageerror', e => browserErrors.push(e.message));

  await teacherPage.goto(site);
  await teacherPage.getByLabel('이메일').fill('teacher@example.test');
  await teacherPage.getByLabel('비밀번호').fill('synthetic-password');
  await teacherPage.getByRole('button', { name: '교사 로그인' }).click();
  await teacherPage.getByText('마니또 추가').click();
  await teacherPage.getByLabel('활동 이름', { exact: true }).fill('브라우저 가상 활동');
  await teacherPage.getByLabel('시작일', { exact: true }).fill('2000-01-01');
  await teacherPage.getByLabel('참여 명단').fill(Array.from('가나다라마바사아자', suffix => '가상학생' + suffix).join('\n'));
  await teacherPage.getByRole('button', { name: '활동 만들기' }).click();
  const qr = teacherPage.getByRole('img', { name: '학생용 활동 QR 코드' });
  await qr.waitFor();
  assert.match(await qr.getAttribute('src'), /^data:image\/png;base64,/);
  const url = await teacherPage.locator('.share-url').getAttribute('href');
  assert.match(url, /\/manitto\/\?activity=[0-9a-f-]{36}$/);
  await teacherPage.getByRole('button', { name: '추첨 확정' }).click();
  const navigation = teacherPage.getByRole('navigation', { name: '선택한 활동 메뉴' });
  await navigation.getByRole('button', { name: '비밀 카드 인쇄' }).click();
  const cards = teacherPage.getByRole('button', { name: '카드 미리보기' });
  await cards.click();
  await teacherPage.getByRole('dialog').waitFor();
  assert.equal(await teacherPage.locator('#card-preview code').count(), 0);
  assert.equal(await teacherPage.locator('#card-preview img').count(), 9);
  await teacherPage.getByRole('button', { name: '카드 닫기' }).click();
  await teacherPage.locator('#print-area .ticket').first().waitFor({ state: 'detached' });
  await navigation.getByRole('button', { name: '명단·PIN' }).click();
  const download = teacherPage.waitForEvent('download');
  await teacherPage.getByRole('button', { name: '명단 저장하기' }).click();
  assert.match((await download).suggestedFilename(), /^브라우저 가상 활동-명단-\d{4}-\d{2}-\d{2}_\d{6}\.csv$/);
  await teacherPage.getByRole('button', { name: '일괄 설정' }).click();
  await teacherPage.getByText('9명에게 PIN을 발급했습니다.').waitFor();
  await navigation.getByRole('button', { name: '비밀 카드 인쇄' }).click();
  await cards.click();
  await teacherPage.getByRole('dialog').waitFor();
  assert.deepEqual(await teacherPage.locator('#card-preview .ticket-page').evaluateAll(
    pages => pages.map(page => page.querySelectorAll('.ticket').length)), [8, 1]);
  const pin = await teacherPage.locator('#card-preview code').first().textContent();
  assert.match(pin, /^\d{10}$/);
  await teacherPage.evaluate(() => document.body.classList.add('printing'));
  const pdf = await teacherPage.pdf({ preferCSSPageSize: true });
  assert.equal([...pdf.toString('latin1').matchAll(/\/Type\s*\/Page\b/g)].length, 2);
  await teacherPage.evaluate(() => document.body.classList.remove('printing'));
  await teacherPage.getByRole('button', { name: '카드 닫기' }).click();
  await teacherPage.locator('#print-area .ticket').first().waitFor({ state: 'detached' });
  const manage = new URL(url);
  manage.search = new URLSearchParams({ manage: manage.searchParams.get('activity') });
  await teacherPage.goto(manage.href);
  await navigation.getByRole('button', { name: '비밀 카드 인쇄' }).click();
  await cards.click();
  await teacherPage.getByRole('dialog').waitFor();
  assert.equal(await teacherPage.locator('#card-preview code').first().textContent(), pin);
  await teacherPage.getByRole('button', { name: '카드 닫기' }).click();
  await studentPage.goto(url);
  await studentPage.getByLabel('학생 번호').fill('1');
  await studentPage.getByLabel('개인 PIN 10자리').fill(pin);
  await studentPage.getByRole('button', { name: '학생 입장' }).click();
  await studentPage.getByRole('button', { name: '비밀친구 확인' }).click();
  await studentPage.getByRole('button', { name: '이름 숨기기' }).waitFor();
  assert.match(await studentPage.locator('#secret').textContent(), /가상학생[나다라마바사아자]/);
  await studentPage.getByRole('button', { name: '이름 숨기기' }).click();

  await navigation.getByRole('button', { name: '미션 배부' }).click();
  await teacherPage.getByLabel('미션 제목').fill('응원하기');
  await teacherPage.getByLabel('미션 내용').fill('응원 글을 쓰세요.');
  await teacherPage.locator('#mission-form').getByRole('button', { name: '미션 배부' }).click();
  await studentPage.getByRole('heading', { name: '응원하기' }).waitFor({ timeout: 12000 });
  await studentPage.getByLabel('수행 과정').fill('응원 글을 썼어요.');
  await studentPage.getByLabel('수행 완료').check();
  await teacherPage.getByLabel('미션 제목').fill('인사하기');
  await teacherPage.locator('#mission-form').getByRole('button', { name: '미션 배부' }).click();
  await studentPage.getByRole('heading', { name: '인사하기' }).waitFor({ timeout: 12000 });
  assert.equal(await studentPage.getByLabel('수행 과정').first().inputValue(), '응원 글을 썼어요.');
  await studentPage.getByRole('button', { name: '미션 기록 저장' }).first().click();
  await studentPage.getByText('미션 기록을 저장했어요.').waitFor();

  const choices = studentPage.getByLabel('나를 챙겨준 것 같은 친구');
  await choices.selectOption({ label: '2번 가상학생나' });
  await studentPage.getByLabel('그렇게 생각한 이유').fill('인사를 받아서요.');
  await studentPage.getByRole('button', { name: '추리 저장' }).click();
  await studentPage.getByText('추리 기록을 저장했어요.').waitFor();
  await navigation.getByRole('button', { name: '수행 기록' }).click();
  const row = teacherPage.locator('#student-dashboard summary').filter({ hasText: '1번 가상학생가' });
  await row.filter({ hasText: '미션 1/2' }).waitFor({ timeout: 12000 });
  await row.click();
  await teacherPage.getByText('응원 글을 썼어요.').waitFor();
  await navigation.getByRole('button', { name: '마니또 추리' }).click();
  const guessRow = teacherPage.locator('#guess-dashboard summary').filter({ hasText: '1번 가상학생가' });
  await guessRow.filter({ hasText: '추리 1건' }).waitFor({ timeout: 12000 });
  await guessRow.click();
  await teacherPage.getByText('인사를 받아서요.').waitFor();
  assert.equal(await studentPage.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.ok(count >= 4);
  await navigation.getByRole('button', { name: '명단·PIN' }).click();
  await teacherPage.getByText('명단 불러오기', { exact: true }).click();
  const importFile = async (mode, csv) => {
    await teacherPage.locator('#import-roster input[type=file]').setInputFiles({
      name: '가상.csv', mimeType: 'text/csv', buffer: Buffer.from('\uFEFF' + csv),
    });
    await teacherPage.getByLabel('불러오기 방식').selectOption(mode);
    await teacherPage.getByRole('button', { name: '명단 적용' }).click();
  };
  await importFile('append', '10,가상 추가');
  const roster = teacherPage.locator('#pin-roster');
  await roster.getByText('10번 가상 추가').waitFor();
  assert.equal(await roster.locator('li').count(), 10);
  await importFile('replace', '21,가상 교체');
  await roster.getByText('21번 가상 교체').waitFor();
  assert.equal(await roster.locator('li').count(), 1);
  await teacherPage.getByRole('button', { name: '명단 일괄 삭제' }).click();
  await roster.getByText('등록된 학생이 없습니다.').waitFor();
  assert.deepEqual(browserErrors, []);
  assert.deepEqual(unexpected, []);
});
