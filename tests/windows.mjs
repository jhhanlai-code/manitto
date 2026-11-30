import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { pbkdf2Sync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { koreaToday } from '../web/model.js';

const directory = new URL('../.tooling/windows-test-' + randomUUID() + '/', import.meta.url);
const data = new URL('activities.json', directory);
const salt = randomUUID();
const password = 'synthetic-windows-password';
const oldPin = '0246';
const hash = pin => pbkdf2Sync(pin, salt, 120000, 32, 'sha256').toString('hex');
const activityId = randomUUID();
const students = Array.from({ length: 9 }, (_, i) =>
  ({ id: randomUUID(), no: i + 1, name: '가상 학생 ' + (i + 1), gender: '', exclude: false, pin: null }));
students[0].pin = { s: salt, h: hash(oldPin) };
const pairs = Object.fromEntries(students.map((person, i) => [person.id, students[(i + 1) % 9].id]));
const v1 = { activities: [{
  id: activityId, name: '가상 v1 활동', start: '', end: '', publicDate: '', desc: '', students,
  pairs, locked: true, confirmed: {}, guesses: {}, missions: [], hide: 10,
  rules: { mutual: true, previous: false, cross: false, fixed: [], blocked: [] },
  print: { design: '기본형', title: '우리 반 비밀친구', note: '가상 기록의 안내' },
}], active: activityId, admin: { s: salt, h: hash(password) } };

test('Windows EXE opens v1 data, saves calendar edits and PINs, and renders A4 8+1', { skip: process.platform !== 'win32' }, async t => {
  await mkdir(directory, { recursive: true });
  const original = JSON.stringify(v1);
  await writeFile(data, original);
  const exe = new URL('../release/Manitto.exe', import.meta.url);
  const server = spawn(fileURLToPath(exe), ['--headless', '--data-dir', fileURLToPath(directory)], { windowsHide: true });
  t.after(() => { if (server.exitCode === null) server.kill(); });
  const lines = createInterface({ input: server.stdout });
  const url = await Promise.race([once(lines, 'line').then(([line]) => line),
    once(server, 'exit').then(([code]) => { throw new Error('Windows server exited before readiness: ' + code); })]);
  const browser = await chromium.launch({ executablePath: process.env.MANITTO_CHROME || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const browserErrors = [];
  page.on('pageerror', error => browserErrors.push(error.message));
  const nextPassword = 'synthetic-windows-password-2';
  let loginPassword = password;
  page.on('dialog', dialog => dialog.accept(dialog.type() === 'prompt' ?
    (dialog.message().includes('새 비밀번호') ? nextPassword : loginPassword) : undefined));
  await page.addInitScript(() => {
    window.print = () => {
      window.cardsAtPrint = [...document.querySelectorAll('.sheet')].map(sheet =>
        [...sheet.querySelectorAll('.ticket')].map(ticket => ticket.querySelector('code')?.textContent ?? null));
      window.missionAtPrint = document.querySelector('.mission-paper')?.textContent ?? '';
    };
  });
  await page.goto(url);
  await page.getByRole('button', { name: '교사 화면 열기' }).click();
  await page.getByText('가상 v1 활동', { exact: true }).waitFor();
  await page.getByRole('button', { name: '관리 열기' }).click();
  await page.getByRole('button', { name: '활동 수정', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('활동 이름').fill('가상 v1 수정 활동');
  assert.equal(await editor.getByLabel('시작일', { exact: true }).getAttribute('type'), 'date');
  await editor.getByLabel('시작일', { exact: true }).fill('2026-11-01');
  await editor.getByLabel('종료일', { exact: true }).fill('2026-12-10');
  await editor.getByRole('button', { name: '저장' }).click();
  await page.locator('#activity-banner h2').filter({ hasText: '가상 v1 수정 활동' }).waitFor();
  const activityURL = 'https://example.test/manitto/?activity=' + activityId;
  await page.getByRole('button', { name: '학생 접속 링크 설정' }).click();
  await editor.getByLabel('웹 교사 화면의 학생 참여 링크 (HTTPS)').fill(activityURL);
  await editor.getByRole('button', { name: '저장' }).click();
  assert.equal(new URL(await page.getByRole('link', { name: '웹에서 이 활동 관리' }).getAttribute('href')).searchParams.get('manage'), activityId);
  await page.getByRole('button', { name: '활동 및 미션' }).click();
  await page.getByRole('button', { name: '미션 직접 추가' }).click();
  await editor.getByLabel('미션 제목').fill('가상 미션');
  const today = koreaToday();
  assert.equal(await editor.getByLabel('미션 시작일').getAttribute('min'), today);
  await editor.getByLabel('미션 시작일').fill('2000-01-01');
  assert.equal(await editor.getByLabel('미션 시작일').evaluate(input => input.validity.rangeUnderflow), true);
  await editor.getByLabel('미션 시작일').fill(today);
  await editor.getByRole('button', { name: '저장' }).click();
  await page.getByRole('button', { name: '미션 배부용 인쇄' }).click();
  assert.match(await page.evaluate(() => window.missionAtPrint), /가상 미션.*당일/);
  await page.getByRole('button', { name: '수행 기록', exact: true }).click();
  const studentRecord = page.locator('details.record').filter({ hasText: '1번 가상 학생 1' });
  await studentRecord.locator('summary').click();
  await studentRecord.getByRole('button', { name: '수행 기록 작성' }).click();
  await editor.getByLabel('학생 수행 과정').fill('가상 완료 메모');
  await editor.getByLabel('완료 여부').check();
  await editor.getByRole('button', { name: '저장' }).click();

  const lock = async () => {
    await page.getByRole('button', { name: '활동 관리', exact: true }).click();
    await page.getByRole('button', { name: '교사 설정' }).click();
    await page.getByRole('button', { name: '교사 화면 잠금' }).click();
  };
  const unlock = async () => {
    await page.getByRole('button', { name: '활동 관리', exact: true }).click();
    await page.getByRole('button', { name: '교사 화면 열기' }).click();
    await page.getByRole('button', { name: '관리 열기' }).click();
  };
  await lock();
  await page.locator('#pinInput').fill(oldPin);
  await page.getByRole('button', { name: '비밀 편지 열기' }).click();
  await page.locator('#secret').filter({ hasText: '2번 가상 학생 2' }).waitFor();
  await unlock();
  await page.getByRole('button', { name: '결과 인쇄', exact: true }).click();
  await page.locator('.ticket img').first().waitFor();
  await page.getByRole('button', { name: '인쇄 / PDF 저장' }).click();
  await page.waitForFunction(() => window.cardsAtPrint?.length === 2);
  assert.equal(await page.locator('.ticket code').count(), 0);
  assert.equal(await page.locator('.ticket img').count(), 9);
  const qrPath = await page.locator('.ticket img').first().getAttribute('src');
  assert.equal(new URL(qrPath, url).searchParams.get('url'), activityURL);
  assert.equal((await page.request.get(new URL(qrPath, url).href)).headers()['content-type'], 'image/png');
  assert.equal(JSON.parse(await readFile(data, 'utf8')).activities[0].students[0].pin.h, hash(oldPin));
  await page.getByRole('button', { name: '참여자 등록', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '명단 저장하기' }).click();
  const roster = await download;
  assert.match(roster.suggestedFilename(), /^가상 v1 수정 활동-명단-\d{4}-\d{2}-\d{2}_\d{6}\.csv$/);
  const rosterBytes = await readFile(await roster.path());
  assert.deepEqual([...rosterBytes.subarray(0, 3)], [239, 187, 191]);
  const rosterText = new TextDecoder('utf-8', { fatal: true }).decode(rosterBytes);
  assert.match(rosterText, /가상 학생 1/);
  assert.doesNotMatch(rosterText, /PIN|sealed|가상 완료 메모/);
  await page.getByRole('button', { name: '일괄 설정' }).click();
  await page.getByText('9명에게 PIN을 발급했습니다.').waitFor();
  await page.getByRole('button', { name: '결과 인쇄', exact: true }).click();
  await page.getByRole('button', { name: '인쇄 / PDF 저장' }).click();
  await page.waitForFunction(() => !!window.cardsAtPrint?.[0]?.[0]);
  const printed = await page.evaluate(() => window.cardsAtPrint);
  assert.deepEqual(printed.map(row => row.length), [8, 1]);
  for (const pin of printed.flat()) assert.match(pin, /^\d{10}$/);

  const savedText = await readFile(data, 'utf8');
  const saved = JSON.parse(savedText).activities[0];
  assert.deepEqual(saved.pairs, pairs);
  assert.equal(saved.start, '2026-11-01');
  assert.equal(saved.missions[0].date, today);
  assert.deepEqual(saved.students[0].progress, { done: true, note: '가상 완료 메모' });
  assert.ok(saved.students.every(s => s.pin?.sealed?.data));
  assert.ok(saved.students.every(s => s.pin && /^[a-f0-9]{64}$/.test(s.pin.h)));
  assert.notEqual(saved.students[0].pin.h, hash(oldPin));
  for (const pin of printed.flat()) assert.ok(!savedText.includes('"' + pin + '"'));
  const backups = await readdir(new URL('backup/', directory));
  assert.equal(await readFile(new URL('backup/' + backups.sort()[0], directory), 'utf8'), original);

  await page.evaluate(() => document.body.classList.add('printing'));
  const pdf = await page.pdf({ preferCSSPageSize: true });
  const contents = pdf.toString('latin1');
  assert.equal([...contents.matchAll(/\/Type\s*\/Page\b/g)].length, 2);
  assert.match(contents, /\/MediaBox\s*\[0 0 59[45](?:\.\d+)? 84[12](?:\.\d+)?\]/);
  await page.evaluate(() => document.body.classList.remove('printing'));
  await page.getByRole('button', { name: '활동 관리', exact: true }).click();
  await page.getByRole('button', { name: '교사 설정' }).click();
  await page.getByRole('button', { name: '관리자 비밀번호 변경' }).click();
  await page.getByText('관리자 비밀번호를 변경했습니다.').waitFor();
  loginPassword = nextPassword;
  await page.reload();
  await unlock();
  await page.getByRole('button', { name: '결과 인쇄', exact: true }).click();
  await page.locator('.ticket code').first().waitFor();
  assert.equal(await page.locator('.ticket code').first().textContent(), printed[0][0]);
  await lock();
  await page.locator('#pinInput').fill(printed[0][0]);
  await page.getByRole('button', { name: '비밀 편지 열기' }).click();
  await page.locator('#secret').filter({ hasText: '2번 가상 학생 2' }).waitFor();
  assert.deepEqual(browserErrors, []);

  await page.getByRole('button', { name: '활동 관리', exact: true }).click();
  await page.getByRole('button', { name: '교사 화면 열기' }).click();
  await page.getByRole('button', { name: '마니또 추가' }).click();
  await editor.getByLabel('활동 이름').fill('가상 신규 활동');
  await editor.getByLabel('참여 명단', { exact: false }).fill('12,"가상, 가나다",F\n14,가상 라마');
  await editor.getByRole('button', { name: '저장' }).click();
  await page.locator('#activity-banner h2').filter({ hasText: '가상 신규 활동' }).waitFor();
  await page.getByRole('cell', { name: '가상, 가나다' }).waitFor();
  await page.getByRole('cell', { name: '12', exact: true }).waitFor();
  assert.ok(await page.getByRole('button', { name: '마니또 추리 관리' }).isVisible());
  const upload = async (mode, contents) => {
    const file = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: '명단 파일 불러오기' }).click();
    await (await file).setFiles({ name: '가상.csv', mimeType: 'text/csv', buffer: Buffer.from('\uFEFF' + contents) });
    await editor.getByLabel('불러오기 방식').selectOption(mode);
    await editor.getByRole('button', { name: '저장' }).click();
  };
  await upload('append', '16,가상 추가');
  await page.getByRole('cell', { name: '가상 추가' }).waitFor();
  assert.ok(await page.getByRole('cell', { name: '가상, 가나다' }).isVisible());
  await upload('replace', '19,가상 교체');
  await page.getByRole('cell', { name: '가상 교체' }).waitFor();
  assert.equal(await page.getByRole('cell', { name: '가상 추가' }).count(), 0);
  await page.getByRole('button', { name: '명단 일괄 삭제' }).click();
  await page.getByText('명단을 모두 삭제했습니다.').waitFor();

  await page.getByRole('button', { name: '프로그램 종료' }).click();
  await page.getByText('프로그램이 종료되었습니다.').waitFor();
  assert.equal((await once(server, 'exit'))[0], 0);
});

