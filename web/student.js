import { app, busyForm, captcha, datesLabel, field, formatTime, html, label, logoutButton, rpc, say, watch } from './shared.js';
import { chronologicalMissions, koreaToday, missionLabel } from './model.js';

export async function studentApp(client, activity) {
  let stopWatch;
  let current;
  let sequence = 0;
  let hideTimer;
  let secretRequest = 0;

  const read = () => rpc(client, 'student_get', { p_activity: activity });
  const write = (action, data = {}) => rpc(client, 'student_write', { p_action: action, p_activity: activity, p_data: data });

  function hide() {
    clearTimeout(hideTimer);
    secretRequest += 1;
    const secret = app.querySelector('#secret');
    if (secret) secret.textContent = '✉ 비밀 편지';
    const hideButton = app.querySelector('#hide-secret');
    if (hideButton) hideButton.hidden = true;
  }

  function showLogin(session) {
    current = null;
    sequence += 1;
    hide();
    stopWatch?.();
    logoutButton.hidden = true;
    app.className = 'stack narrow';
    app.innerHTML = '<section class="hero"><h1>내 비밀 편지 열기</h1><p>선생님이 나누어 준 카드에서 학생 번호와 PIN을 확인해 주세요.</p></section>' +
      '<form class="panel stack" id="student-login">' +
      field('no', '학생 번호', '', 'text', 'required inputmode="numeric" pattern="[0-9]{1,4}" autocomplete="off"') +
      field('pin', '개인 PIN 10자리', '', 'password', 'required inputmode="numeric" pattern="[0-9]{10}" maxlength="10" autocomplete="off"') +
      '<div data-captcha></div><button type="submit">학생 입장</button></form>';
    const form = app.querySelector('form');
    const challenge = session ? Promise.resolve(undefined) : captcha(form);
    busyForm(form, async fields => {
      let check;
      if (!session) {
        check = await challenge;
        const { data, error } = await client.auth.signInAnonymously({ options: { captchaToken: check?.token() } });
        if (error) { check?.reset(); throw error; }
        check?.remove();
        session = data.session;
      }
      const success = await rpc(client, 'student_login', {
        p_activity: activity, p_no: Number(fields.get('no')), p_pin: fields.get('pin'),
      });
      form.elements.pin.value = '';
      if (!success) throw new Error('번호와 PIN을 확인해 주세요. 반복해서 틀렸다면 15분 뒤 다시 시도해 주세요.');
      await enter(await read());
    });
  }

  function recordList(rows, render, empty) {
    return rows.length ? '<ol class="list">' + rows.map((row, i) =>
      '<li class="record" data-entry="' + i + '">' + render(row) + '</li>').join('') + '</ol>' : '<p class="muted">' + empty + '</p>';
  }

  function progressMarkup(rows) {
    return recordList(rows, row => '<small>' + formatTime(row.created_at) + ' · ' + (row.done ? '완료' : '진행 중') +
      '</small><p>' + html(row.note) + '</p>', '아직 기록이 없어요.');
  }

  function update(snapshot) {
    const { student, missions, progress, guesses, choices, activity: info } = snapshot;
    app.querySelector('#student-heading').textContent = info.name;
    app.querySelector('#student-caption').textContent = label(student) + ' · ' + datesLabel(info);
    app.querySelector('#schedule-message').textContent = snapshot.started ? (snapshot.writable ? '' : '기록 기간이 끝났어요. 작성한 기록은 계속 확인할 수 있어요.') : '활동이 시작되면 비밀 편지와 미션을 확인할 수 있어요.';
    app.querySelector('#friend-button').disabled = !snapshot.started;
    if (!snapshot.started) hide();
    app.querySelector('#reveal-text').textContent = snapshot.revealed ? '나를 챙겨준 마니또는 ' + label(snapshot.revealed) + ' 학생이에요!' : '';
    app.querySelector('#reveal-text').hidden = !snapshot.revealed;

    const nodes = app.querySelector('#missions');
    const active = new Set(missions.map(m => m.id));
    for (const node of nodes.querySelectorAll('[data-mission]')) {
      if (!active.has(node.dataset.mission)) node.remove();
    }
    app.querySelector('#no-missions').hidden = missions.length > 0;
    const today = koreaToday();
    const ordered = chronologicalMissions(missions);
    for (const [i, mission] of ordered.entries()) {
      const history = progress.filter(p => p.mission_id === mission.id);
      let node = [...nodes.children].find(n => n.dataset.mission === mission.id);
      if (!node) {
        node = document.createElement('li');
        node.dataset.mission = mission.id;
        node.innerHTML = '<div class="mission-title"><h3></h3><small></small></div><p class="mission-content"></p>' +
          '<form class="stack"><label class="check"><input name="done" type="checkbox"> 수행 완료</label>' +
          '<label>수행 과정<textarea name="note" maxlength="1000" placeholder="어떤 일을 했는지 적어 보세요."></textarea></label>' +
          '<div><button type="submit">미션 기록 저장</button></div></form><details><summary>수행 기록</summary><div data-history></div></details>';
        const form = node.querySelector('form');
        form.addEventListener('input', () => { form.dataset.dirty = 'true'; });
        busyForm(form, async fields => {
          await write('progress', { mission_id: mission.id, done: fields.has('done'), note: String(fields.get('note')).trim() });
          form.dataset.dirty = 'false';
          await refresh();
          say('미션 기록을 저장했어요.');
        });
      }
      if (nodes.children[i] !== node) nodes.insertBefore(node, nodes.children[i] ?? null);
      node.querySelector('h3').textContent = mission.title;
      const future = !!mission.due_on && today < mission.due_on;
      const expired = !!mission.due_on && today > (mission.ends_on || mission.due_on);
      node.querySelector('small').textContent = missionLabel(mission) + (future ? ' · 시작 전' : expired ? ' · 종료' : '');
      node.querySelector('.mission-content').textContent = mission.content;
      const form = node.querySelector('form');
      form.hidden = !snapshot.writable || future || expired;
      if (form.dataset.dirty !== 'true') {
        form.elements.done.checked = history[0]?.done ?? false;
        form.elements.note.value = history[0]?.note ?? '';
      }
      node.querySelector('[data-history]').innerHTML = progressMarkup(history);
    }

    const guessForm = app.querySelector('#guess');
    guessForm.hidden = !snapshot.writable || !!snapshot.revealed;
    const select = guessForm.elements.suspect;
    const selected = guessForm.dataset.dirty === 'true' ? select.value : guesses[0]?.suspect_id;
    const options = '<option value="">친구를 선택하세요</option>' + choices.map(s =>
      '<option value="' + html(s.id) + '">' + html(label(s)) + '</option>').join('');
    if (select.dataset.options !== options) {
      select.innerHTML = options;
      select.dataset.options = options;
    }
    select.value = choices.some(s => s.id === selected) ? selected : '';
    if (guessForm.dataset.dirty !== 'true') guessForm.elements.reason.value = guesses[0]?.reason ?? '';
    app.querySelector('#guess-history').innerHTML = recordList(guesses, row =>
      '<small>' + formatTime(row.created_at) + ' · ' + html(label(choices.find(s => s.id === row.suspect_id))) +
      '</small><p>' + html(row.reason) + '</p>', '아직 추리 기록이 없어요.');
  }

  async function refresh() {
    if (!current) return;
    const generation = ++sequence;
    try {
      const snapshot = await read();
      if (sequence !== generation) return;
      current = snapshot;
      update(snapshot);
    } catch (error) {
      if (sequence !== generation) return;
      if (error.code === '42501') {
        const { data } = await client.auth.getSession();
        showLogin(data.session);
        say('PIN으로 다시 로그인해 주세요.', true);
      } else {
        say('동기화에 실패했습니다. 연결이 복구되면 다시 불러옵니다.', true);
      }
    }
  }

  async function enter(snapshot) {
    current = snapshot;
    logoutButton.hidden = false;
    app.className = 'stack student-layout';
    app.innerHTML = '<section class="hero"><h1 id="student-heading"></h1><p id="student-caption"></p></section>' +
      '<section class="panel"><h2>내가 챙겨줄 친구</h2><p id="schedule-message" class="muted"></p>' +
      '<p id="secret" class="sealed" aria-live="polite">✉ 비밀 편지</p><div class="controls">' +
      '<button id="friend-button" type="button">비밀친구 확인</button><button id="hide-secret" type="button" class="secondary" hidden>이름 숨기기</button>' +
      '</div><p id="reveal-text" class="callout" hidden></p></section>' +
      '<section class="panel"><h2>우리 반 미션</h2><p id="no-missions" class="muted">아직 등록된 미션이 없어요.</p><ul class="list" id="missions"></ul></section>' +
      '<section class="panel stack"><h2>나의 마니또 추리</h2><form class="stack" id="guess">' +
      '<label>나를 챙겨준 것 같은 친구<select name="suspect" required></select></label>' +
      '<label>그렇게 생각한 이유<textarea name="reason" maxlength="1000"></textarea></label>' +
      '<div><button type="submit">추리 저장</button></div></form><div id="guess-history"></div></section>';
    app.querySelector('#hide-secret').onclick = hide;
    app.querySelector('#friend-button').onclick = async event => {
      const button = event.currentTarget;
      const request = ++secretRequest;
      button.disabled = true;
      try {
        const friend = await write('friend');
        if (secretRequest !== request || !current || document.hidden) return;
        app.querySelector('#secret').textContent = label(friend);
        app.querySelector('#hide-secret').hidden = false;
        clearTimeout(hideTimer);
        hideTimer = setTimeout(hide, Math.min(60, Math.max(3, Number(current.activity.hide) || 10)) * 1000);
      } catch (error) { say(error.message, true); }
      finally { button.disabled = !current?.started; }
    };
    const guessForm = app.querySelector('#guess');
    guessForm.addEventListener('input', () => { guessForm.dataset.dirty = 'true'; });
    busyForm(guessForm, async fields => {
      await write('guess', { suspect_id: fields.get('suspect'), reason: String(fields.get('reason')).trim() });
      guessForm.dataset.dirty = 'false';
      await refresh();
      say('추리 기록을 저장했어요.');
    });
    update(snapshot);
    stopWatch = watch(client, activity, 'student', refresh);
  }

  logoutButton.onclick = async () => {
    logoutButton.disabled = true;
    try { await write('logout'); }
    catch { /* Clear the browser session even when the server cannot be reached. */ }
    finally {
      await client.auth.signOut({ scope: 'local' }).catch(() => {});
      sessionStorage.removeItem('manitto-student');
      location.reload();
    }
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); });
  const { data } = await client.auth.getSession();
  if (data.session?.user?.is_anonymous) {
    try { await enter(await read()); return; }
    catch (error) { if (error.code !== '42501') say('저장된 세션을 불러오지 못했습니다.', true); }
  }
  showLogin(data.session?.user?.is_anonymous ? data.session : null);
}
