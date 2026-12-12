// Run: node --test src/lib/__tests__/*.test.mts  (Node 22.6+ strips TS types)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCalendlyBookRow, calendlyBookedMap, mergeBooked, isCalendlyBooked, matchesCalendly, byBookedDesc } from '../calendlyBooked.ts';

const rows = [
  { lead_id: 'a', kind: 'book', disposition: null, created_at: '2026-12-01T10:00:00Z' },  // Calendly
  { lead_id: 'a', kind: 'book', disposition: null, created_at: '2026-12-09T10:00:00Z' },  // rebooked later
  { lead_id: 'b', kind: 'book', disposition: 'booked', created_at: '2026-12-05T10:00:00Z' }, // rep's call outcome
  { lead_id: 'c', kind: 'call', disposition: null, created_at: '2026-12-05T10:00:00Z' },
  { lead_id: 'd', kind: 'note', disposition: null, created_at: '2026-12-05T10:00:00Z' },
  { lead_id: 'e', kind: 'book', created_at: '2026-12-03T10:00:00Z' },                     // disposition missing = Calendly
];

test('only kind=book with no disposition is a Calendly booking', () => {
  assert.equal(isCalendlyBookRow(rows[0]), true);
  assert.equal(isCalendlyBookRow(rows[2]), false);
  assert.equal(isCalendlyBookRow(rows[3]), false);
  assert.equal(isCalendlyBookRow(rows[5]), true);
});

test('map keeps the latest booking per lead', () => {
  const m = calendlyBookedMap(rows);
  assert.deepEqual(Object.keys(m).sort(), ['a', 'e']);
  assert.equal(m.a, '2026-12-09T10:00:00Z');
});

test('client activity shape (leadId/at) works too', () => {
  const m = calendlyBookedMap([{ leadId: 'z', kind: 'book', at: '2026-12-10T00:00:00Z' }]);
  assert.equal(m.z, '2026-12-10T00:00:00Z');
});

test('merge keeps the later time', () => {
  const m = mergeBooked({ a: '2026-12-01', b: '2026-12-05' }, { a: '2026-12-09', c: '2026-12-02' });
  assert.deepEqual(m, { a: '2026-12-09', b: '2026-12-05', c: '2026-12-02' });
});

test('source=calendly counts as booked even before activities load', () => {
  assert.equal(isCalendlyBooked({ id: 'x', source: 'calendly' }, {}), true);
  assert.equal(isCalendlyBooked({ id: 'x', source: 'book-a-demo' }, {}), false); // form, not a booking
});

test('filter: all / booked / not', () => {
  const m = calendlyBookedMap(rows);
  const leads = [{ id: 'a' }, { id: 'b' }, { id: 'c', source: 'calendly' }, { id: 'd' }];
  assert.deepEqual(leads.filter((l) => matchesCalendly(l, m, 'all')).map((l) => l.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(leads.filter((l) => matchesCalendly(l, m, 'booked')).map((l) => l.id), ['a', 'c']);
  assert.deepEqual(leads.filter((l) => matchesCalendly(l, m, 'not')).map((l) => l.id), ['b', 'd']);
});

test('newest booking first, untimed keep order at the end', () => {
  const m = { a: '2026-12-01', b: '2026-12-09' };
  const out = byBookedDesc([{ id: 'c' }, { id: 'a' }, { id: 'd' }, { id: 'b' }], m).map((l) => l.id);
  assert.deepEqual(out, ['b', 'a', 'c', 'd']);
});
