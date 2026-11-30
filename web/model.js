export const defaultPrint = {
  design: '기본형', title: '우리 반 비밀친구', note: '친구에게 따뜻한 마음을 전해요.',
};
export const defaultRules = { mutual: true, previous: false, cross: false, blocked: [], fixed: [] };
export const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const designs = ['기본형', '캐릭터형', '비밀 편지형', '흑백 절약형'];

function cleanText(value, limit, required = false) {
  if (typeof value !== 'string') throw new Error('문자열 항목의 형식을 확인해 주세요.');
  const text = value.trim();
  if ((required && !text) || [...text].length > limit || text.includes('\0')) {
    throw new Error('필수 항목 또는 글자 수를 확인해 주세요.');
  }
  return text;
}

function date(value) {
  if (value == null || value === '') return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000') ||
    Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error('날짜를 확인해 주세요.');
  }
  return value;
}

export function dates(source) {
  const start = date(source.start);
  const end = date(source.end);
  const publicDate = date(source.publicDate);
  if (start && end && start > end) throw new Error('종료일은 시작일과 같거나 이후여야 합니다.');
  return { name: cleanText(source.name, 120, true), start, end, publicDate };
}

function requireRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('지원하지 않는 v1 저장 형식입니다.');
  return value;
}

export function normalizeLegacy(text) {
  const original = requireRecord(JSON.parse(text.replace(/^\uFEFF/, '')));
  if (!Array.isArray(original.activities) || original.activities.length < 1 || original.activities.length > 100) {
    throw new Error('v1 파일에는 1~100개의 활동이 있어야 합니다.');
  }

  const used = new Set();
  return original.activities.map((source, index) => {
    try {
      requireRecord(source);
      const details = dates(source);
      if (!uuidPattern.test(source.id) || used.has(source.id)) throw new Error('활동 ID가 올바르지 않습니다.');
      used.add(source.id);
      if (!Array.isArray(source.students) || source.students.length > 100) throw new Error('학생 명단을 확인해 주세요.');

      const numbers = new Set();
      const ids = new Set();
      const students = source.students.map(student => {
        requireRecord(student);
        if (!uuidPattern.test(student.id) || ids.has(student.id) || !Number.isInteger(student.no) ||
          student.no < 1 || student.no > 9999 || numbers.has(student.no)) {
          throw new Error('중복된 번호나 올바르지 않은 학생 ID가 있습니다.');
        }
        numbers.add(student.no);
        ids.add(student.id);
        return { id: student.id, no: student.no, name: cleanText(student.name, 100, true),
          gender: ['F', 'M'].includes(student.gender) ? student.gender : '', exclude: student.exclude === true };
      });
      const included = new Set(students.filter(s => !s.exclude).map(s => s.id));
      const pairs = requireRecord(source.pairs ?? {});
      if (Object.keys(pairs).length) {
        const entries = Object.entries(pairs);
        if (included.size < 2 || entries.length !== included.size ||
          new Set(Object.values(pairs)).size !== included.size ||
          entries.some(([a, b]) => a === b || !included.has(a) || !included.has(b))) {
          throw new Error('추첨 결과가 현재 참여 명단과 일치하지 않습니다.');
        }
      }
      const confirmed = Object.fromEntries(Object.entries(requireRecord(source.confirmed ?? {}))
        .filter(([id, seen]) => included.has(id) && seen === true));
      const guesses = Object.fromEntries(Object.entries(requireRecord(source.guesses ?? {})).map(([id, guess]) => {
        if (!included.has(id) || id === guess?.id || !included.has(guess?.id)) throw new Error('추리 기록의 학생 ID를 확인해 주세요.');
        return [id, { id: guess.id, reason: cleanText(guess.reason ?? '', 1000) }];
      }));
      if (!Array.isArray(source.missions) || source.missions.length > 100) throw new Error('미션 목록을 확인해 주세요.');
      const missions = source.missions.map(mission => {
        const start = date(mission.date);
        const end = date(mission.endDate);
        if (end && (!start || end < start)) throw new Error('미션의 시작일과 종료일을 확인해 주세요.');
        return { title: cleanText(mission.title, 120, true), content: cleanText(mission.content ?? '', 2000),
          date: start, endDate: end, done: mission.done === true };
      });
      const savedRules = requireRecord(source.rules ?? {});
      const rules = {
        mutual: savedRules.mutual !== false, previous: savedRules.previous === true, cross: savedRules.cross === true,
        blocked: [], fixed: [],
      };
      for (const key of ['blocked', 'fixed']) {
        if (savedRules[key] === undefined) continue;
        if (!Array.isArray(savedRules[key]) || savedRules[key].length > 10000 ||
          savedRules[key].some(pair => !Array.isArray(pair) || pair.length !== 2 ||
            pair[0] === pair[1] || pair.some(id => !ids.has(id)))) {
          throw new Error('추첨 제한의 학생 ID를 확인해 주세요.');
        }
        rules[key] = savedRules[key];
      }
      const savedPrint = requireRecord(source.print ?? {});
      const print = {
        design: designs.includes(savedPrint.design) ? savedPrint.design : defaultPrint.design,
        title: cleanText(savedPrint.title ?? defaultPrint.title, 120),
        note: cleanText(savedPrint.note ?? defaultPrint.note, 250),
      };
      const hide = Number.isInteger(source.hide) && source.hide >= 3 && source.hide <= 60 ? source.hide : 10;
      return { id: source.id, ...details, students, pairs, confirmed, guesses, missions,
        config: { rules, print, hide, description: cleanText(source.desc ?? '', 2000), legacyLocked: source.locked === true } };
    } catch (error) {
      throw new Error((index + 1) + '번째 활동 · ' + error.message);
    }
  });
}

export function parseRoster(raw, existing = [], minimum = 2) {
  const students = [];
  const used = new Set(existing.map(s => s.no));
  for (const line of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim() || /^번호\s*[,\t]\s*이름/.test(line.trim())) continue;
    const row = rosterFields(line);
    if (row[0] === '번호' && row[1] === '이름') continue;
    if (row.length > 4) throw new Error('한 줄에 이름 또는 번호, 이름, 성별, 제외를 입력해 주세요.');
    let no = 1;
    while (used.has(no)) no += 1;
    if (row.length > 1) {
      if (!/^\d{1,4}$/.test(row[0])) throw new Error('번호는 1~9999의 정수여야 합니다.');
      no = Number(row[0]);
    }
    if (!no || used.has(no)) throw new Error('학생 번호가 중복되었거나 올바르지 않습니다.');
    used.add(no);
    const gender = (row[2] ?? '').toUpperCase();
    if (gender && !['F', 'M'].includes(gender)) throw new Error('성별은 F, M 또는 빈칸을 사용해 주세요.');
    students.push({ id: crypto.randomUUID(), no, name: cleanText(row[row.length > 1 ? 1 : 0], 100, true), gender, exclude: row[3] === '1' });
  }
  if (students.length < minimum || students.length + existing.length > 100) {
    throw new Error('등록할 학생 ' + minimum + '명 이상과 활동 최대 100명 한도를 확인해 주세요.');
  }
  return students;
}

function rosterFields(line) {
  const delimiter = line.includes('\t') ? '\t' : ',';
  const fields = [];
  let field = '', quoted = false, closed = false;
  for (let i = 0; i < line.length; i++) {
    const character = line[i];
    if (quoted && character === '"' && line[i + 1] === '"') {
      field += '"';
      i++;
      continue;
    }
    if (character === '"' && !quoted && !closed && !field.trim()) { quoted = true; continue; }
    if (character === '"' && quoted) { quoted = false; closed = true; continue; }
    if (!quoted && character === delimiter) { fields.push(field.trim()); field = ''; closed = false; continue; }
    if (closed && character.trim()) throw new Error('CSV 따옴표를 확인해 주세요.');
    field += character;
  }
  if (quoted) throw new Error('CSV 따옴표를 확인해 주세요.');
  return [...fields, field.trim()];
}

export function rosterCSV(students) {
  const cell = value => {
    const text = String(value);
    return '"' + (/^[=+@\-\t\r]/.test(text) ? "'" + text : text).replace(/"/g, '""') + '"';
  };
  return '\uFEFF' + ['번호,이름,성별,제외', ...students.map(s =>
    [s.no, s.name, s.gender, s.exclude ? '1' : '0'].map(cell).join(','))].join('\r\n');
}

export async function readRoster(file) {
  if (file.size > 100000) throw new Error('명단 파일은 100KB까지 읽을 수 있습니다.');
  const data = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return new TextDecoder('euc-kr', { fatal: true }).decode(data); }
}

export function koreaToday(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export function rosterFilename(name, now = new Date()) {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(now).replaceAll(':', '');
  return name.replace(/[<>:"/\\|?*]/g, '_') + '-명단-' + koreaToday(now) + '_' + time + '.csv';
}

export function missionPeriod(start, end, today = koreaToday()) {
  const begins = date(start);
  const finishes = date(end);
  if (!begins || begins < today) throw new Error('미션 시작일은 오늘 이후로 선택해 주세요.');
  if (finishes && finishes < begins) throw new Error('종료일은 시작일과 같거나 이후여야 합니다.');
  return { date: begins, endDate: finishes };
}

export function missionLabel(mission) {
  if (!mission.due_on) return '일정 미정';
  return mission.ends_on && mission.ends_on !== mission.due_on ?
    mission.due_on + ' ~ ' + mission.ends_on : mission.due_on + ' · 당일';
}

export function chronologicalMissions(missions) {
  return [...missions].sort((a, b) => (a.due_on || '9999-12-31').localeCompare(b.due_on || '9999-12-31'));
}

export function parseRulePairs(raw, students) {
  const ids = new Map(students.map(s => [s.no, s.id]));
  if (!raw.trim()) return [];
  return raw.trim().split(/[\n,]+/).map(pair => {
    const match = /^\s*(\d+)\s*>\s*(\d+)\s*$/.exec(pair);
    const first = match && ids.get(Number(match[1]));
    const second = match && ids.get(Number(match[2]));
    if (!first || !second || first === second) throw new Error('연결 제한은 명단에 있는 두 번호를 1>2 형식으로 입력해 주세요.');
    return [first, second];
  });
}

function shuffle(items) {
  const random = new Uint32Array(1);
  for (let i = items.length - 1; i > 0; i--) {
    const ceiling = 2 ** 32 - (2 ** 32 % (i + 1));
    do { crypto.getRandomValues(random); } while (random[0] >= ceiling);
    const j = random[0] % (i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

// Mirrors v1's minimum-remaining-options search with bounded work.
export function drawPairs(roster, rules, previous = [], limit = 700000) {
  const students = roster.filter(s => !s.exclude);
  if (students.length < 2) throw new Error('참여 학생을 두 명 이상 등록해 주세요.');
  const fixed = new Map();
  const known = new Set(students.map(s => s.id));
  for (const [from, to] of rules.fixed) {
    if (!known.has(from) || !known.has(to) || (fixed.has(from) && fixed.get(from) !== to)) {
      throw new Error('직접 지정한 연결이 충돌하거나 제외된 학생을 포함합니다.');
    }
    fixed.set(from, to);
  }
  const disallowed = new Set([...rules.blocked, ...(rules.previous ? previous : [])].map(pair => pair.join('|')));
  if (rules.mutual && students.length > 2 && !rules.cross && !fixed.size && !disallowed.size) {
    const cycle = shuffle(students.map(s => s.id));
    return Object.fromEntries(cycle.map((from, index) => [from, cycle[(index + 1) % cycle.length]]));
  }
  const options = new Map(students.map(from => [from.id, shuffle(students.filter(to =>
    from.id !== to.id && (!rules.cross || (from.gender && to.gender && from.gender !== to.gender)) &&
    (!fixed.has(from.id) || fixed.get(from.id) === to.id) && !disallowed.has(from.id + '|' + to.id)
  ).map(s => s.id))]));
  const assigned = new Map();
  const used = new Set();
  let steps = 0;

  function search() {
    if (++steps > limit) throw new Error('탐색 한도에 도달했습니다. 추첨 조건을 줄여 주세요.');
    let next;
    let choices;
    for (const [from, allowed] of options) {
      if (assigned.has(from)) continue;
      const available = allowed.filter(to => !used.has(to) &&
        (!rules.mutual || students.length === 2 || assigned.get(to) !== from));
      if (!available.length) return false;
      if (!choices || available.length < choices.length) {
        next = from;
        choices = available;
      }
    }
    if (!choices) return true;
    for (const to of choices) {
      assigned.set(next, to);
      used.add(to);
      if (search()) return true;
      assigned.delete(next);
      used.delete(to);
    }
    return false;
  }

  if (!search()) throw new Error('조건을 만족하는 추첨 결과가 없습니다.');
  return Object.fromEntries(assigned);
}

export function studentURL(activity, location = window.location.href) {
  if (!uuidPattern.test(activity)) throw new Error('활동 주소가 올바르지 않습니다.');
  const url = new URL(location);
  url.search = new URLSearchParams({ activity }).toString();
  url.hash = '';
  return url.href;
}

export function pagesOfEight(items) {
  return Array.from({ length: Math.ceil(items.length / 8) }, (_, page) => items.slice(page * 8, page * 8 + 8));
}
