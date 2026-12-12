// "Booked in Calendly" — which leads have booked a demo with us on Calendly.
//
// The signal (one rule, used by the Leads filter and the row tag):
//   • an activity kind='book' with NO call disposition. Only the Calendly webhook
//     writes that shape; a rep's "Booked" call outcome is kind='book' WITH
//     disposition 'booked' (useRelay logCall) and does not count — that's a demo
//     the rep set on the phone, which only becomes a Calendly booking when the
//     webhook logs it. Same rule fetchTodayStats uses for the Demos count.
//   • or source='calendly' — a lead the webhook created from a booking.
// A later cancel or no-show does not remove a lead from the list: she still booked.

export type CalendlyFilter = 'all' | 'booked' | 'not';

export interface BookRow {
  lead_id?: string;
  leadId?: string;
  kind?: string;
  disposition?: string | null;
  created_at?: string;
  at?: string;
}

/** Is this activity row a Calendly booking? */
export function isCalendlyBookRow(r: BookRow): boolean {
  return r.kind === 'book' && !r.disposition;
}

/** leadId → ISO time of her most recent Calendly booking. */
export function calendlyBookedMap(rows: BookRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    if (!isCalendlyBookRow(r)) continue;
    const id = r.lead_id || r.leadId;
    if (!id) continue;
    const at = r.created_at || r.at || '';
    if (!(id in out) || at > out[id]) out[id] = at;
  }
  return out;
}

/** Merge two maps, keeping the later time per lead. */
export function mergeBooked(a: Record<string, string>, b: Record<string, string>): Record<string, string> {
  const out = { ...a };
  for (const [id, at] of Object.entries(b)) if (!(id in out) || at > out[id]) out[id] = at;
  return out;
}

export function isCalendlyBooked(lead: { id: string; source?: string | null }, booked: Record<string, string>): boolean {
  return lead.id in booked || lead.source === 'calendly';
}

export function matchesCalendly(lead: { id: string; source?: string | null }, booked: Record<string, string>, f: CalendlyFilter): boolean {
  if (f === 'all') return true;
  const yes = isCalendlyBooked(lead, booked);
  return f === 'booked' ? yes : !yes;
}

/** Newest booking first; leads with no booking time keep their order at the end. */
export function byBookedDesc<T extends { id: string }>(leads: T[], booked: Record<string, string>): T[] {
  return leads
    .map((l, i) => ({ l, i, at: booked[l.id] || '' }))
    .sort((x, y) => (x.at === y.at ? x.i - y.i : x.at < y.at ? 1 : -1))
    .map((x) => x.l);
}
