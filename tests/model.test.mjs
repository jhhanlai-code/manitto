import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { dates, defaultRules, drawPairs, normalizeLegacy, pagesOfEight, parseRoster, studentURL } from '../web/model.js';

test('legacy v1 migration retains records and strips credentials', () => {
  const a = randomUUID();
  const b = randomUUID();
  const id = randomUUID();
  const raw = { admin: { s: 'old-admin-salt', h: 'old-admin-hash' }, active: id, activities: [{
    id, name: '가상 이관', start: '2024-02-29', end: '2024-03-05',
    students: [{ id: a, no: 1, name: '동명이인', pin: { s: 'old-salt', h: 'old-pin-hash' } }, { id: b, no: 2, name: '동명이인' }],
    pairs: { [a]: b, [b]: a }, confirmed: { [a]: true }, guesses: { [b]: { id: a, reason: '가상 기록' } },
    missions: [{ title: '연습', date: '2024-03-03', done: true }], locked: true, hide: 5,
  }] };
  const [item] = normalizeLegacy('\ufeff' + JSON.stringify(raw));
  assert.equal(item.id, id);
  assert.deepEqual(item.pairs, raw.activities[0].pairs);
  assert.equal(item.missions[0].done, true);
  assert.equal(item.guesses[b].reason, '가상 기록');
  assert.equal(item.config.legacyLocked, true);
  assert.equal(item.config.hide, 5);
  assert.doesNotMatch(JSON.stringify(item), /old-|pin|admin/);
  assert.throws(() => dates({ name: '날짜', start: '2025-02-29' }), /날짜/);
  assert.throws(() => dates({ name: '날짜', start: '2024-03-01', end: '2024-02-01' }), /종료일/);
  raw.activities[0].pairs[a] = a;
  assert.throws(() => normalizeLegacy(JSON.stringify(raw)), /첫|1번째 활동/);
});

test('draw handles two through one hundred students and honors exclusions and fixed choices', () => {
  for (const size of [2, 3, 23, 24, 25, 100]) {
    const roster = parseRoster(Array.from({ length: size }, (_, i) => '가상 ' + i).join('\n'));
    const pairs = drawPairs(roster, defaultRules);
    assert.equal(new Set(Object.values(pairs)).size, size);
    for (const [from, to] of Object.entries(pairs)) {
      assert.notEqual(from, to);
      if (size > 2) assert.notEqual(pairs[to], from);
    }
  }
  const [a, b, c, excluded] = parseRoster('1,가상가,F\n2,가상나,M\n3,가상다,F\n4,가상라,M');
  excluded.exclude = true;
  const rules = { ...defaultRules, blocked: [[a.id, c.id]], fixed: [[a.id, b.id]] };
  assert.deepEqual(drawPairs([a, b, c, excluded], rules), { [a.id]: b.id, [b.id]: c.id, [c.id]: a.id });
  assert.throws(() => drawPairs([a, b, c], { ...rules, cross: true }), /조건을 만족/);
});

test('URLs carry only the activity identifier and A4 pagination holds eight tickets per sheet', () => {
  const id = randomUUID();
  assert.equal(studentURL(id, 'https://ex.github.io/manitto/?test=example#old'),
    'https://ex.github.io/manitto/?activity=' + id);
  assert.deepEqual(pagesOfEight(Array(23)).map(page => page.length), [8, 8, 7]);
  assert.deepEqual(pagesOfEight([]), []);
});
