import QRCode from 'qrcode';
import presets from './presets.json';
import { app, busyForm, captcha, dateFields, datesLabel, field, formatTime, html, label, logoutButton, rpc, say, watch } from './shared.js';
import { chronologicalMissions, dates, defaultPrint, defaultRules, drawPairs, koreaToday, missionLabel,
  missionPeriod, normalizeLegacy, pagesOfEight, parseRoster, parseRulePairs, readRoster, rosterCSV, rosterFilename, studentURL } from './model.js';

const ok = '<button type="submit">';
const panel = '<section class="panel">';
const btn = (key, text, style = '') => '<button type="button" data-command="' + key + '" class="' + style + '">' + text + '</button>';
const activitySections = [
  ['overview', '활동 개요'], ['roster', '명단·PIN'], ['missions', '미션 배부'], ['records', '수행 기록'],
  ['guesses', '마니또 추리'], ['cards', '비밀 카드 인쇄'],
];
const activityPanel = key => '<section class="panel" data-activity-panel="' + key + '"' + (key === 'overview' ? '' : ' hidden') + '>';

export async function teacherApp(client) {
  let list = [];
  let selected;
  let current;
  let stopWatch;
  let revision = 0;
  let legacy;
  const area = document.querySelector('#print-area');
  const dialog = document.querySelector('#card-dialog');
  dialog.addEventListener('close', () => {
    dialog.replaceChildren();
    area.replaceChildren();
    document.body.classList.remove('printing');
  });

  const write = (action, data, activity = selected) => rpc(client, 'teacher_write', {
    p_action: action, p_activity: activity ?? null, p_data: data,
  });
  const get = id => rpc(client, 'teacher_overview', { p_activity: id });

  function login() {
    app.className = 'narrow stack';
    logoutButton.hidden = true;
    app.innerHTML = '<section class="hero"><h1>교사 로그인</h1><p>교사 계정으로 활동을 만들고 우리 반 기록을 확인하세요.</p></section>' +
      '<form class="panel stack">' + field('email', '이메일', '', 'email', 'required autocomplete="username"') +
      field('password', '비밀번호', '', 'password', 'required autocomplete="current-password"') +
      '<div data-captcha></div>' + ok + '교사 로그인</button></form>';
    const form = app.querySelector('form');
    const challenge = captcha(form);
    busyForm(form, async fields => {
      const check = await challenge;
      const { error } = await client.auth.signInWithPassword({
        email: fields.get('email'), password: fields.get('password'), options: { captchaToken: check?.token() },
      });
      if (error) { check?.reset(); throw error; }
      try { await enter(); }
      catch (error) { await client.auth.signOut({ scope: 'local' }); check?.reset(); throw error; }
    });
  }

  function renderList() {
    app.querySelector('#activities').innerHTML = list.map(a =>
      '<button class="secondary activity-button" type="button" data-activity="' + html(a.id) +
      '" aria-current="' + (selected === a.id) + '">' + html(a.name) +
      '<small>' + html(datesLabel(a)) + '</small></button>').join('') || '<p class="muted">아직 만든 활동이 없습니다.</p>';
  }

  function renderDashboard() {
    const { students, missions, progress, guesses, activity } = current;
    const roster = new Map(students.map(s => [s.id, s]));
    const open = new Set([...app.querySelectorAll('[data-student][open]')].map(node => node.dataset.student));
    const openGuesses = new Set([...app.querySelectorAll('[data-guesser][open]')].map(node => node.dataset.guesser));
    const overview = app.querySelector('#overview');
    app.querySelector('#title').textContent = activity.name;
    app.querySelector('#activity-meta').textContent = datesLabel(activity) + ' · ' + (activity.reveal_on ? '공개일 ' + activity.reveal_on + ' · ' : '') +
      (activity.drawn ? '추첨 확정' : '추첨 준비');
    const active = students.filter(s => !s.exclude);
    overview.textContent = '참여 ' + active.length + '명 · 비밀친구 확인 ' + active.filter(s => s.confirmed_at).length +
      '명 · 공통 미션 ' + missions.length + '개';
    const drawButton = app.querySelector('[data-command=draw]');
    drawButton.disabled = activity.drawn || active.length < 2;
    app.querySelector('[data-command=print]').disabled = !activity.drawn;
    app.querySelector('[data-command=reveal]').disabled = !activity.drawn || activity.revealed;
    app.querySelector('[data-command=issue-all]').disabled = !active.some(s => !s.printable_pin);
    app.querySelector('[data-command=save-roster]').disabled = !students.length;
    app.querySelector('[data-command=clear-roster]').disabled = !students.length;
    app.querySelector('#pin-roster').innerHTML = students.map(s =>
      '<li class="pin-row"><div><strong>' + html(label(s)) + '</strong><br><small>' +
      (s.exclude ? '참여 제외' : s.printable_pin ? '인쇄 가능' : s.pin_version ? '인쇄용 PIN 재발급 필요' : '미발급') +
      '</small></div>' + (s.exclude ? '' : '<button type="button" class="secondary" data-issue-pin="' + html(s.id) +
      '">' + (s.pin_version ? '재설정' : '설정') + '</button>') + '</li>').join('') || '<li>등록된 학생이 없습니다.</li>';
    const pick = app.querySelector('#ticket-list');
    const rosterKey = active.map(s => s.id).join(',');
    if (pick.dataset.roster !== rosterKey) {
      const options = new Map([...pick.querySelectorAll('input')].map(input => [input.value, input.checked]));
      pick.innerHTML = active.map(s => '<label class="check"><input type="checkbox" value="' + html(s.id) + '" checked>' +
        html(label(s)) + '</label>').join('');
      for (const input of pick.querySelectorAll('input')) input.checked = options.get(input.value) ?? true;
      pick.dataset.roster = rosterKey;
    }

    app.querySelector('#teacher-missions').innerHTML = chronologicalMissions(missions).map(m =>
      '<li><div class="mission-title"><h3>' + html(m.title) + '</h3><small>' + html(missionLabel(m)) + '</small></div>' +
      '<p class="mission-content">' + html(m.content) + '</p>' +
      (m.legacy_done ? '<small>v1 활동 공통 완료 기록</small> ' : '') +
      '<button type="button" class="secondary" data-edit-mission="' + html(m.id) + '">미션 수정</button></li>').join('') ||
      '<li class="muted">등록된 미션이 없습니다.</li>';

    const byStudent = new Map();
    for (const items of [progress, guesses]) for (const item of items) {
      if (!byStudent.has(item.student_id)) byStudent.set(item.student_id, { progress: [], guesses: [] });
      const row = byStudent.get(item.student_id);
      (items === progress ? row.progress : row.guesses).push(item);
    }
    const byMission = new Map(missions.map(m => [m.id, m]));
    app.querySelector('#student-dashboard').innerHTML = students.map(s => {
      const records = byStudent.get(s.id) ?? { progress: [], guesses: [] };
      const latest = new Map();
      for (const p of records.progress) if (!latest.has(p.mission_id)) latest.set(p.mission_id, p);
      const count = [...latest.values()].filter(p => p.done).length;
      return '<details class="student-row" data-student="' + html(s.id) + '"' + (open.has(s.id) ? ' open' : '') +
        '><summary><span>' + html(label(s)) + '</span><span>' + (s.exclude ? '참여 제외' : (s.confirmed_at ? '비밀친구 확인' : '미확인') +
        ' · 미션 ' + count + '/' + missions.length) +
        '</span></summary><div><p>챙겨줄 친구 ' + html(label(roster.get(s.target_id))) + ' · ' + (s.pin_version > 0 ? 'PIN 발급됨' : 'PIN 미발급') + '</p>' +
        '<h3>미션 수행 기록</h3>' + (records.progress.map(p =>
          '<div class="record"><small>' + formatTime(p.created_at) + ' · ' + html(byMission.get(p.mission_id)?.title) +
          ' · ' + (p.done ? '완료' : '진행 중') + '</small><p>' + html(p.note) + '</p></div>').join('') || '<p class="muted">기록 없음</p>') +
        '</div></details>';
    }).join('') || '<p class="muted">참여자가 없습니다.</p>';
    const actualByStudent = new Map(active.filter(s => s.target_id).map(s => [s.target_id, s]));
    app.querySelector('#guess-dashboard').innerHTML = '<p class="muted">' + active.filter(s => byStudent.get(s.id)?.guesses.length).length +
      '/' + active.length + '명 기록 제출</p>' + active.map(s => {
      const entries = byStudent.get(s.id)?.guesses ?? [];
      const actual = actualByStudent.get(s.id);
      const latest = entries[0];
      return '<details class="student-row" data-guesser="' + html(s.id) + '"' + (openGuesses.has(s.id) ? ' open' : '') +
        '><summary><span>' + html(label(s)) + '</span><span>' + (latest ? '추리 ' + entries.length + '건 · 최근 ' +
          html(label(roster.get(latest.suspect_id))) : '미제출') + '</span></summary><div>' +
        (actual ? '<p>실제 마니또 ' + html(label(actual)) + '</p>' : '') + (entries.map(g =>
          '<div class="record"><small>' + formatTime(g.created_at) + ' · ' + html(label(roster.get(g.suspect_id))) +
          (actual ? (g.suspect_id === actual.id ? ' · 일치' : ' · 불일치') : '') +
          '</small><p>' + html(g.reason) + '</p></div>').join('') || '<p class="muted">기록 없음</p>') + '</div></details>';
    }).join('');
    const revealed = app.querySelector('#teacher-reveal');
    revealed.hidden = !activity.revealed;
    revealed.querySelector('ul').innerHTML = activity.revealed ? active.map(s =>
      '<li>' + html(label(s)) + ' 학생을 챙긴 마니또는 ' + html(label(active.find(giver => giver.target_id === s.id))) + ' 학생</li>').join('') : '';
  }

  async function refresh(id = selected, force = false) {
    if (id !== selected) return;
    const order = ++revision;
    try {
      const next = await get(id);
      if (id !== selected || order !== revision) return;
      current = next;
      renderDashboard();
    } catch (error) {
      if (order !== revision) return;
      if (force) throw error;
      say('활동을 동기화하지 못했습니다. 연결이 복구되면 다시 불러옵니다.', true);
    }
  }

  async function open(id) {
    stopWatch?.();
    selected = id;
    current = undefined;
    const order = ++revision;
    renderList();
    const view = app.querySelector('#detail');
    view.innerHTML = '<p>활동을 불러오는 중…</p>';
    const snapshot = await get(id);
    if (id !== selected || order !== revision) return;
    current = snapshot;
    const activity = snapshot.activity;
    const url = studentURL(id);
    const qr = await QRCode.toDataURL(url, { width: 288, margin: 4, errorCorrectionLevel: 'M' });
    if (id !== selected || order !== revision) return;

    view.innerHTML = '<section class="hero activity-heading"><p class="activity-context">선택한 활동</p><h1 id="title"></h1><p id="activity-meta"></p><p id="overview"></p></section>' +
      '<nav class="activity-tabs" aria-label="선택한 활동 메뉴">' + activitySections.map(([key, name]) =>
        '<button type="button" class="secondary" data-section="' + key + '" aria-current="' + (key === 'overview' ? 'page' : 'false') + '">' + name + '</button>').join('') + '</nav>' +
      activityPanel('overview') + '<h2>학생 참여 링크</h2><div class="share"><img alt="학생용 활동 QR 코드" src="' + html(qr) + '">' +
      '<div><a class="share-url" href="' + html(url) + '" target="_blank" rel="noopener noreferrer">' + html(url) + '</a>' +
      btn('copy', '링크 복사', 'secondary') + '</div></div></section>' +
      activityPanel('overview') + '<h2>추첨 및 공개</h2>' +
      '<div class="controls">' + btn('draw', '추첨 확정') + btn('clone', '활동 복제', 'secondary') +
      btn('reveal', '최종 공개', 'secondary') + '</div>' +
      '<details id="teacher-reveal" hidden><summary>공개 결과 보기</summary><ul class="list"></ul></details></section>' +
      activityPanel('roster') + '<div class="controls roster-tools"><h2>참여 명단</h2>' +
      '<div class="controls">' + btn('save-roster', '명단 저장하기', 'secondary') +
      btn('clear-roster', '명단 일괄 삭제', 'secondary') + '</div></div>' +
      '<details><summary>명단 불러오기</summary><form class="stack" id="import-roster">' +
      '<label>TXT 또는 CSV 명단<input type="file" name="file" accept=".txt,.csv,.tsv" required></label>' +
      '<label>불러오기 방식<select name="mode" required><option value="">선택하세요</option>' +
      '<option value="append">기존 명단에 이어 넣기</option><option value="replace">기존 명단 덮어쓰기</option></select></label>' +
      '<div>' + ok + '명단 적용</button></div></form></details><div class="controls pin-tools"><strong>PIN</strong>' +
      btn('issue-all', '일괄 설정', 'secondary') +
      '</div><p class="muted">미발급 학생과 인쇄용 PIN이 없는 학생에게 한 번에 발급합니다.</p><ul class="list" id="pin-roster"></ul></section>' +
      activityPanel('cards') + '<h2>비밀 카드 인쇄</h2><p>명단·PIN에서 발급한 번호만 인쇄됩니다. 카드마다 학생 참여 QR이 들어갑니다.</p>' +
      btn('print', '카드 미리보기') +
      '<details><summary>인쇄할 학생 선택</summary><div id="ticket-list" class="ticket-list"></div></details>' +
      '</section>' +
      activityPanel('missions') + '<h2>공통 미션 배부</h2><p class="muted">배부하면 이 활동의 학생 페이지에 미션이 표시됩니다.</p><form class="stack" id="mission-form"><label>기본 미션 선택<select name="preset">' +
      '<option value="">직접 입력</option>' + presets.map(text => '<option>' + html(text) + '</option>').join('') +
      '</select></label><input type="hidden" name="id">' + field('title', '미션 제목', '', 'text', 'required maxlength="120"') +
      '<label>미션 내용<textarea name="content" maxlength="2000"></textarea></label>' +
      '<div class="field-grid">' + field('date', '미션 시작일', koreaToday(), 'date', 'required min="' + koreaToday() + '"') +
      field('endDate', '미션 종료일 (선택)', '', 'date', 'min="' + koreaToday() + '"') +
      '</div><p id="mission-date-hint" class="muted">종료일을 비워 두면 시작일 하루 동안 진행합니다.</p>' +
      '<div class="controls">' + ok + '미션 배부</button>' +
      btn('new-mission', '새 미션으로 전환', 'secondary') + '</div></form><ul id="teacher-missions" class="list"></ul></section>' +
      activityPanel('records') + '<h2>학생별 수행 기록</h2><div id="student-dashboard"></div></section>' +
      activityPanel('guesses') + '<h2>학생별 마니또 추리</h2><div id="guess-dashboard"></div></section>' +
      activityPanel('overview') + '<details><summary>활동 이름과 날짜 변경</summary><form class="stack" id="dates-form">' +
      field('name', '활동 이름', activity.name, 'text', 'required maxlength="120"') + dateFields(activity) + '<div>' +
      ok + '변경 저장</button></div></form></details><details><summary>활동 삭제</summary>' +
      '<p>활동, 명단, 추첨 결과와 기록이 Supabase에서 함께 삭제됩니다.</p>' +
      btn('delete', '이 활동 삭제', 'secondary') + '</details></section>';
    renderDashboard();

    const form = view.querySelector('#mission-form');
    const hint = form.querySelector('#mission-date-hint');
    const dayHint = hint.textContent;
    let historical;
    const updateLimits = () => {
      const today = koreaToday();
      form.elements.date.min = today;
      form.elements.endDate.min = form.elements.date.value > today ? form.elements.date.value : today;
      form.elements.date.required = !historical || !!form.elements.endDate.value;
    };
    const resetMission = () => {
      historical = undefined;
      form.reset();
      form.elements.date.value = koreaToday();
      hint.textContent = dayHint;
      updateLimits();
      form.querySelector('[type=submit]').textContent = '미션 배부';
    };
    form.elements.date.oninput = updateLimits;
    form.elements.endDate.oninput = updateLimits;
    form.elements.preset.onchange = () => { if (form.elements.preset.value) form.elements.title.value = form.elements.preset.value; };
    busyForm(form, async values => {
      const range = historical && !values.get('date') && !values.get('endDate') ? historical :
        missionPeriod(values.get('date'), values.get('endDate'));
      await write('mission', { id: values.get('id') || null, title: String(values.get('title')).trim(),
        content: String(values.get('content')).trim(), ...range }, id);
      resetMission();
      await refresh(id, true);
      say('미션을 저장했습니다.');
    });
    const rosterForm = view.querySelector('#import-roster');
    busyForm(rosterForm, async fields => {
      const snapshot = current;
      const mode = fields.get('mode');
      const raw = await readRoster(fields.get('file'));
      if (selected !== id) return;
      const students = parseRoster(raw, mode === 'append' ? snapshot.students : [], 1);
      if (mode === 'replace' && snapshot.students.length &&
        !confirm('명단을 덮어쓰면 기존 명단과 추첨·학생 기록이 삭제됩니다. 계속할까요?')) return;
      if (mode === 'append' && snapshot.activity.drawn &&
        !confirm('학생을 추가하면 기존 추첨과 추리 기록이 초기화됩니다. 계속할까요?')) return;
      const count = await updateRoster(id, mode, students, snapshot.students);
      rosterForm.reset();
      say('참여 명단을 ' + count + '명으로 저장했습니다.');
    });
    busyForm(view.querySelector('#dates-form'), async values => {
      await write('dates', dates(Object.fromEntries(values)), id);
      list = await rpc(client, 'teacher_list');
      renderList();
      await refresh(id, true);
      say('활동 정보를 저장했습니다.');
    });
    let commandInFlight = false;
    view.onclick = async event => {
      const control = event.target.closest('button');
      if (!control || !current || selected !== id) return;
      const section = control.dataset.section;
      if (section) {
        for (const target of view.querySelectorAll('[data-activity-panel]')) target.hidden = target.dataset.activityPanel !== section;
        for (const tab of view.querySelectorAll('[data-section]')) tab.setAttribute('aria-current', tab === control ? 'page' : 'false');
        return;
      }
      const command = control.dataset.command || (control.dataset.issuePin ? 'issue-one' : '');
      if (control.dataset.editMission) {
        const mission = current.missions.find(m => m.id === control.dataset.editMission);
        form.elements.id.value = mission.id;
        form.elements.title.value = mission.title;
        form.elements.content.value = mission.content;
        historical = !mission.due_on || mission.due_on < koreaToday() ? {
          date: mission.due_on || '', endDate: mission.ends_on || '',
        } : undefined;
        form.elements.date.value = historical ? '' : mission.due_on;
        form.elements.endDate.value = historical ? '' : (mission.ends_on ?? '');
        hint.textContent = historical ? '기존 일정 ' + missionLabel(mission) + ' · 날짜를 비워 두면 기존 일정을 유지합니다.' : dayHint;
        updateLimits();
        form.querySelector('[type=submit]').textContent = '미션 변경 저장';
        form.elements.title.focus();
        return;
      }
      if (!command || commandInFlight) return;
      commandInFlight = true;
      control.disabled = true;
      say();
      try {
        await commandAction(command, id, url, qr, resetMission, control.dataset.issuePin);
      } catch (error) { say(error.message, true); }
      finally {
        commandInFlight = false;
        control.disabled = false;
        if (current && selected === id) renderDashboard();
      }
    };
    stopWatch = watch(client, id, 'teacher', () => refresh(id));
  }

  async function updateRoster(id, mode, students, existing) {
    const count = await rpc(client, 'teacher_roster', {
      p_activity: id, p_mode: mode, p_students: students, p_expected: existing.map(s => s.id),
    });
    await refresh(id, true);
    return count;
  }

  async function commandAction(command, id, url, qr, resetMission, studentId) {
    const snapshot = current;
    if (command === 'copy') { await navigator.clipboard.writeText(url); say('학생 참여 링크를 복사했습니다.'); }
    if (command === 'new-mission') resetMission();
    if (command === 'save-roster') {
      const href = URL.createObjectURL(new Blob([rosterCSV(snapshot.students)], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = href;
      link.download = rosterFilename(snapshot.activity.name);
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    }
    if (command === 'clear-roster') {
      if (!confirm('이 활동의 명단과 추첨·학생 기록을 모두 삭제할까요? 미션은 유지됩니다.')) return;
      await updateRoster(id, 'replace', [], snapshot.students);
      say('명단을 모두 삭제했습니다.');
    }
    if (command === 'issue-all' || command === 'issue-one') {
      const chosen = snapshot.students.filter(s => !s.exclude && (command === 'issue-all' ? !s.printable_pin : s.id === studentId));
      if (!chosen.length) return;
      if (chosen.some(s => s.pin_version) &&
        !confirm('선택한 학생의 기존 PIN과 로그인 세션이 만료됩니다. 새 PIN을 발급할까요?')) return;
      let issued;
      try {
        issued = await rpc(client, 'teacher_issue_card_pins', {
          p_activity: id, p_picks: chosen.map(s => ({ id: s.id, version: s.pin_version })),
        });
      } catch (error) { await refresh(id); throw error; }
      await refresh(id, true);
      say(issued + '명에게 PIN을 발급했습니다.');
    }
    if (command === 'draw') {
      if (!confirm('추첨을 확정할까요? 이 활동의 추첨 결과가 잠깁니다.')) return;
      const pairs = drawPairs(snapshot.students, snapshot.activity.config.rules ?? defaultRules, snapshot.previous);
      await write('draw', pairs, id);
      await refresh(id, true);
      say('추첨을 확정했습니다.');
    }
    if (command === 'reveal') {
      if (!confirm('학생들에게 자신을 챙겨준 마니또를 공개할까요?')) return;
      await write('reveal', {}, id);
      await refresh(id, true);
      say('최종 결과를 공개했습니다.');
    }
    if (command === 'clone') {
      const a = snapshot.activity;
      const name = prompt('복제할 활동 이름', a.name + ' (복제)');
      if (!name?.trim()) return;
      const details = dates({ name, start: a.starts_on, end: a.ends_on, publicDate: a.reveal_on });
      await create({ ...details, config: a.config, students: snapshot.students.map(({id, no, name, gender, exclude}) =>
        ({id, no, name, gender, exclude})), missions: snapshot.missions.map(m =>
        ({ title: m.title, content: m.content, date: m.due_on, endDate: m.ends_on })) });
      say('명단과 미션을 복제했습니다.');
    }
    if (command === 'delete') {
      if (!confirm('활동과 온라인 기록을 삭제할까요? 이 작업을 되돌릴 수 없습니다.')) return;
      await write('delete', {}, id);
      if (id !== selected) return;
      stopWatch?.();
      selected = null;
      current = undefined;
      revision += 1;
      list = await rpc(client, 'teacher_list');
      renderList();
      app.querySelector('#detail').innerHTML = '<section class="hero"><h1>마니또 활동 관리</h1><p>새 활동을 만들거나 저장한 활동을 선택하세요.</p></section>';
      say('활동을 삭제했습니다.');
    }
    if (command === 'print') {
      const ids = [...app.querySelectorAll('#ticket-list input:checked')].map(input => input.value);
      if (!ids.length) throw new Error('인쇄할 학생을 선택해 주세요.');
      const cards = await rpc(client, 'teacher_print_card_pins', { p_activity: id, p_students: ids });
      if (selected !== id) return;
      openCards(snapshot, ids, cards, qr);
    }
  }

  function openCards(snapshot, ids, cards, qr) {
    const pins = new Map(cards.map(card => [card.id, card.pin]));
    const roster = new Map(snapshot.students.map(s => [s.id, s]));
    const print = snapshot.activity.config.print ?? defaultPrint;
    area.innerHTML = pagesOfEight(snapshot.students.filter(s => ids.includes(s.id))).map(rows =>
      '<div class="ticket-page">' + rows.map(s => '<article class="ticket" data-design="' + html(print.design) + '"><div>' +
        '<small>' + html(print.title) + ' · ' + html(snapshot.activity.name) + '</small><div>' + html(label(s)) +
        ' 학생에게</div><div>내가 챙겨줄 비밀친구</div><strong>' + html(label(roster.get(s.target_id))) +
        '</strong>' + (pins.has(s.id) ? '<div>개인 PIN <code>' + html(pins.get(s.id)) + '</code></div>' : '') + '<small>' + html(print.note) +
        '</small></div><img alt="학생 활동 QR" src="' + html(qr) + '"></article>').join('') + '</div>').join('');
    dialog.innerHTML = '<h2>비밀 카드 인쇄</h2><p>인쇄 설정은 A4 세로, 배율 100%, 머리글·바닥글 해제입니다.</p>' +
      '<div class="controls">' + btn('do-print', '인쇄 / PDF 저장') + btn('close', '카드 닫기', 'secondary') + '</div>' +
      '<div id="card-preview"></div>';
    dialog.querySelector('#card-preview').innerHTML = area.innerHTML;
    dialog.querySelector('[data-command=do-print]').onclick = () => {
      document.body.classList.add('printing');
      try { window.print(); }
      finally { document.body.classList.remove('printing'); }
    };
    dialog.querySelector('[data-command=close]').onclick = () => dialog.close();
    dialog.showModal();
  }

  async function create(data) {
    const id = await write('create', data, null);
    list = await rpc(client, 'teacher_list');
    await open(id);
  }

  async function enter() {
    list = await rpc(client, 'teacher_list');
    logoutButton.hidden = false;
    app.className = 'teacher-layout';
    app.innerHTML = '<aside class="stack">' + panel + '<h2>마니또 활동</h2><div id="activities"></div></section>' +
      panel + '<details><summary>마니또 추가</summary><form class="stack" id="create">' +
      field('name', '활동 이름', '', 'text', 'required maxlength="120"') + dateFields() +
      '<label>참여 명단<textarea name="roster" required placeholder="한 줄에 이름 하나 또는 번호,이름,성별"></textarea></label>' +
      '<label>TXT 또는 CSV 명단<input type="file" id="roster-file" accept=".txt,.csv,.tsv"></label>' +
      '<details><summary>추첨 조건</summary><div class="stack"><label class="check"><input type="checkbox" name="mutual" checked> 서로 뽑기 방지</label>' +
      '<label class="check"><input type="checkbox" name="previous"> 이전 활동 중복 방지</label>' +
      '<label class="check"><input type="checkbox" name="cross"> 남녀 교차</label>' +
      field('blocked', '금지 연결 (예. 1>2,3>4)') + field('fixed', '지정 연결 (예. 1>3,2>4)') + '</div></details>' +
      '<div>' + ok + '활동 만들기</button></div></form></details></section>' +
      panel + '<details><summary>v1 저장 파일 이관</summary><div class="stack"><label>백업 JSON 파일<input type="file" id="legacy-file" accept=".json"></label>' +
      '<p id="legacy-preview" class="muted">v1에서 저장한 백업 또는 activities.json을 선택하세요.</p>' +
      '<button id="import" type="button" disabled>Supabase로 이관</button></div></details></section></aside>' +
      '<div class="stack" id="detail"><section class="hero"><h1>마니또 활동 관리</h1><p>새 활동을 만들거나 저장한 활동을 선택하세요.</p></section></div>';
    renderList();
    app.querySelector('#activities').onclick = event => {
      const id = event.target.closest('[data-activity]')?.dataset.activity;
      if (id && (id !== selected || !current)) void open(id).catch(error => say(error.message, true));
    };
    const createForm = app.querySelector('#create');
    busyForm(createForm, async fields => {
      const students = parseRoster(String(fields.get('roster')));
      const rules = { mutual: fields.has('mutual'), previous: fields.has('previous'), cross: fields.has('cross'),
        blocked: parseRulePairs(String(fields.get('blocked')), students), fixed: parseRulePairs(String(fields.get('fixed')), students) };
      await create({ ...dates(Object.fromEntries(fields)), students, config: { rules, print: defaultPrint, hide: 10 } });
      createForm.reset();
      say('활동을 만들었습니다.');
    });
    app.querySelector('#roster-file').onchange = async event => {
      const file = event.currentTarget.files[0];
      if (!file) return;
      if (file.size > 100000) { say('명단 파일은 100KB까지 읽을 수 있습니다.', true); return; }
      try { createForm.elements.roster.value = await readRoster(file); }
      catch (error) { say(error.message, true); }
    };
    const upload = app.querySelector('#import');
    const preview = app.querySelector('#legacy-preview');
    const input = app.querySelector('#legacy-file');
    input.onchange = async () => {
      legacy = undefined;
      upload.disabled = true;
      const file = input.files[0];
      if (!file) { preview.textContent = '이관할 백업 JSON을 선택하세요.'; return; }
      try {
        if (file.size > 16000000) throw new Error('16MB 이하의 v1 백업 파일을 선택해 주세요.');
        const result = normalizeLegacy(await file.text());
        if (input.files[0] !== file) return;
        legacy = result;
        preview.textContent = legacy.length + '개 활동 확인 · 명단 ' + legacy.reduce((n, row) => n + row.students.length, 0) +
          '건 · 추첨 결과와 기록을 이관합니다. 온라인 PIN은 카드 화면에서 새로 발급하세요.';
        upload.disabled = false;
      } catch (error) { preview.textContent = error.message; }
    };
    upload.onclick = async () => {
      if (!legacy || !confirm('선택한 활동의 학생 명단, 비밀친구 결과, 기록을 설정된 Supabase 프로젝트에 저장할까요?')) return;
      input.disabled = true;
      upload.disabled = true;
      try {
        const result = await rpc(client, 'teacher_import', { p_activities: legacy });
        list = await rpc(client, 'teacher_list');
        renderList();
        legacy = undefined;
        input.value = '';
        preview.textContent = '이관 ' + result.imported + '개 · 이미 이관된 활동 ' + result.skipped + '개';
      } catch (error) { say(error.message, true); }
      finally { input.disabled = false; upload.disabled = !legacy; }
    };
    const requested = new URLSearchParams(location.search).get('manage');
    if (requested && list.some(activity => activity.id === requested)) {
      await open(requested).catch(error => say(error.message, true));
    } else if (requested) {
      say('이 교사 계정에서 열 수 있는 활동인지 확인해 주세요.', true);
    }
  }

  logoutButton.onclick = async () => {
    stopWatch?.();
    current = undefined;
    legacy = undefined;
    if (dialog.open) dialog.close();
    app.replaceChildren();
    logoutButton.disabled = true;
    try { await client.auth.signOut({ scope: 'local' }); }
    finally { sessionStorage.removeItem('manitto-teacher'); location.reload(); }
  };

  const { data } = await client.auth.getSession();
  if (data.session) {
    try { await enter(); return; }
    catch (error) { if (error.code === '42501') await client.auth.signOut({ scope: 'local' }); say(error.message, true); }
  }
  login();
}
