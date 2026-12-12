import crypto from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '@/lib/supabase';
import { toE164 } from '@/lib/csv';

// POST /api/calendly/webhook — Calendly invitee.created / invitee.canceled /
// invitee_no_show.created / invitee_no_show.deleted.
//
// Booked: we match the invitee to a lead (UTM leadId → email → phone). If no lead
// exists — she booked from the website or an ad, not from Relay — we CREATE one
// (owned by the Calendly owner rep, Seth) from her booking answers, so every demo
// booking lands in Relay ready to call, text and email. Then we log it on the
// timeline, set the stage, schedule the next action at the demo time, and bump
// the daily Demos count (a kind='book' activity with no call disposition counts
// as a demo but not a dial — see fetchTodayStats).
//
// No-show: stamps leads.noshow_at (+ noshow_count) and makes her due now. The
// rescheduling campaign runs off noshow_at; a rebook or a removed no-show mark
// clears it, which is what stops the campaign.
export const dynamic = 'force-dynamic';

const DEFAULT_CADENCE = '11111111-1111-1111-1111-111111111111';
const TZ = process.env.RELAY_TZ || 'America/Denver';

// Verify Calendly's signature: header is "t=<ts>,v1=<hmac>", HMAC-SHA256 of
// "<ts>.<rawBody>" with the subscription's signing key.
function verify(raw: string, header: string | null, key: string): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=')));
  const t = parts.t; const v1 = parts.v1;
  if (!t || !v1) return false;
  const expected = crypto.createHmac('sha256', key).update(`${t}.${raw}`).digest('hex');
  try { return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1)); } catch { return false; }
}

type QA = { question?: string; answer?: string };

// Pull a booking-form answer by what the question asks ("Salon name", "Mobile #"…).
function answer(qas: QA[], re: RegExp): string {
  const hit = qas.find((q) => re.test(String(q.question || '')) && String(q.answer || '').trim());
  return hit ? String(hit.answer).trim() : '';
}

// ilike treats _ and % as wildcards; emails often contain _.
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);

// Who owns leads Calendly creates. CALENDLY_OWNER_REP_ID wins; else the rep whose
// email is CALENDLY_OWNER_EMAIL; else the earliest active admin (the first
// sign-up becomes admin — see migration 0003 — which is Seth).
async function calendlyOwner(db: SupabaseClient): Promise<string | null> {
  const id = (process.env.CALENDLY_OWNER_REP_ID || '').trim();
  if (id) {
    const { data } = await db.from('reps').select('id').eq('id', id).maybeSingle();
    if (data?.id) return data.id;
    console.warn('[calendly] CALENDLY_OWNER_REP_ID not found in reps — falling back');
  }
  const email = (process.env.CALENDLY_OWNER_EMAIL || '').trim();
  if (email) {
    const { data } = await db.from('reps').select('id').ilike('email', likeEscape(email)).limit(1);
    if (data?.[0]?.id) return data[0].id;
  }
  const { data } = await db.from('reps').select('id').eq('role', 'admin').eq('active', true)
    .order('created_at', { ascending: true }).limit(1);
  return data?.[0]?.id ?? null;
}

async function findLead(db: SupabaseClient, leadIdHint: string, email: string, phone: string | null) {
  const cols = 'id, salon, phone, city, source, owner_rep_id, noshow_at, noshow_count, calendly_invitee_uri';
  if (leadIdHint && /^[0-9a-f-]{36}$/i.test(leadIdHint)) {
    const { data } = await db.from('leads').select(cols).eq('id', leadIdHint).maybeSingle();
    if (data) return data as any;
  }
  if (email) {
    const { data } = await db.from('leads').select(cols).ilike('email', likeEscape(email))
      .order('created_at', { ascending: true }).limit(1);
    if (data?.[0]) return data[0] as any;
  }
  if (phone) {
    const { data } = await db.from('leads').select(cols).eq('phone', phone)
      .order('created_at', { ascending: true }).limit(1);
    if (data?.[0]) return data[0] as any;
  }
  return null;
}

export async function POST(req: Request) {
  const raw = await req.text();
  const key = process.env.CALENDLY_WEBHOOK_SIGNING_KEY || '';
  if (key && !verify(raw, req.headers.get('calendly-webhook-signature'), key)) {
    return Response.json({ error: 'bad signature' }, { status: 401 });
  }
  if (!key) console.warn('calendly webhook: no signing key set — accepting unverified');

  let evt: any;
  try { evt = JSON.parse(raw); } catch { return Response.json({ error: 'bad json' }, { status: 400 }); }
  const type = evt.event as string;
  const p = evt.payload || {};
  const inviteeUri = String(p.uri || '');
  const email = String(p.email || '').trim().toLowerCase();
  const name = String(p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || '').trim();
  const qas: QA[] = Array.isArray(p.questions_and_answers) ? p.questions_and_answers : [];
  const phoneRaw = answer(qas, /phone|cell|mobile|number/i) || String(p.text_reminder_number || '');
  const phone = toE164(phoneRaw);
  const salonAns = answer(qas, /salon|business|company|shop|studio|spa/i);
  const cityAns = answer(qas, /city|location|where/i);
  const sched = p.scheduled_event || {};
  const startIso = sched.start_time || null;
  const eventName = sched.name || '15-minute demo';
  const leadIdHint = String(p.tracking?.utm_content || '').trim();
  const utm = p.tracking || {};

  const db = supabaseAdmin();
  if (!db) return Response.json({ skipped: 'no db' });

  const when = startIso
    ? new Date(startIso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: TZ })
    : 'soon';

  let lead = await findLead(db, leadIdHint, email, phone);
  let created = false;

  // A booking (or a no-show on a booking made before this existed) from someone
  // Relay has never seen: create her so follow-up can run from Relay.
  const canCreate = type === 'invitee.created' || type === 'invitee_no_show.created';
  if (!lead && canCreate && (email || phone)) {
    const ownerRepId = await calendlyOwner(db);
    const source = [utm.utm_source, utm.utm_campaign].filter(Boolean).join(' / ');
    const qaText = qas.filter((q) => q.question && q.answer).map((q) => `${q.question}: ${q.answer}`).join('\n');
    const { data: L, error } = await db.from('leads').insert({
      salon: salonAns || name || email || 'Calendly booking',
      city: cityAns || null,
      phone: phone ?? (phoneRaw || null),
      email: email || null,
      source: 'calendly',
      stage: 'hot',
      owner: 'rep', // never hand a booked demo to the AI dialer
      cadence_id: DEFAULT_CADENCE,
      cadence_pos: 0,
      owner_rep_id: ownerRepId,
      notes: [source && `Booked via ${source}`, qaText].filter(Boolean).join('\n') || null,
    }).select('id, salon, phone, city, source, owner_rep_id, noshow_at, noshow_count, calendly_invitee_uri').single();
    if (error || !L) {
      console.error('[calendly] lead insert failed', error);
      return Response.json({ error: 'insert failed' }, { status: 500 }); // Calendly retries
    }
    lead = L as any;
    created = true;
    await db.from('contacts').insert({
      lead_id: L.id, name: name || salonAns || email, role: 'Owner',
      phone: phone ?? (phoneRaw || null), email: email || null, is_primary: true,
    });
    await db.from('activities').insert({
      lead_id: L.id, kind: 'note', direction: 'in',
      ai_note: `New lead from a Calendly booking${source ? ` (${source})` : ''}.`,
      body: qaText || `Booked ${eventName} on Calendly.`,
    });
  }

  if (!lead) return Response.json({ ok: true, matched: false });
  const leadId: string = lead.id;

  if (type === 'invitee.created') {
    // Calendly retries deliveries; the same invitee must not log twice.
    if (!created && inviteeUri && lead.calendly_invitee_uri === inviteeUri) {
      return Response.json({ ok: true, matched: true, leadId, duplicate: true });
    }
    const rebook = !!lead.noshow_at;
    await db.from('activities').insert({
      lead_id: leadId, kind: 'book', direction: 'out',
      body: `${rebook ? 'Demo REBOOKED after a no-show' : 'Demo booked via Calendly'} — ${eventName} · ${when}`,
      ai_note: `Scheduled with ${name || email || 'the salon'}.`,
    });
    const patch: any = { stage: 'hot', noshow_at: null };
    if (inviteeUri) patch.calendly_invitee_uri = inviteeUri;
    if (startIso) patch.next_action_at = startIso;
    if (!lead.owner_rep_id) patch.owner_rep_id = await calendlyOwner(db);
    await db.from('leads').update(patch).eq('id', leadId);
  } else if (type === 'invitee.canceled') {
    if (p.rescheduled) {
      // A reschedule fires canceled (old) + created (new) in either order — log
      // it, but leave next_action_at to the invitee.created delivery.
      await db.from('activities').insert({
        lead_id: leadId, kind: 'note', direction: 'out',
        body: `Demo rescheduled in Calendly — was ${when}.`,
      });
    } else {
      await db.from('activities').insert({
        lead_id: leadId, kind: 'note', direction: 'out',
        body: `Demo canceled in Calendly — ${eventName} (was ${when}).${p.cancellation?.reason ? ` Reason: ${p.cancellation.reason}` : ''}`,
      });
      await db.from('leads').update({ next_action_at: null }).eq('id', leadId);
    }
  } else if (type === 'invitee_no_show.created') {
    if (lead.noshow_at && lead.calendly_invitee_uri === inviteeUri) {
      return Response.json({ ok: true, matched: true, leadId, duplicate: true });
    }
    const now = new Date().toISOString();
    await db.from('activities').insert({
      lead_id: leadId, kind: 'note', direction: 'in',
      body: `No-show — missed ${eventName} (${when}). Rescheduling follow-up starts.`,
    });
    const patch: any = {
      noshow_at: now,
      noshow_count: (lead.noshow_count || 0) + 1,
      next_action_at: now, // due in the owner's queue right away
      stage: 'working',
    };
    if (inviteeUri) patch.calendly_invitee_uri = inviteeUri;
    if (!lead.owner_rep_id) patch.owner_rep_id = await calendlyOwner(db);
    await db.from('leads').update(patch).eq('id', leadId);
  } else if (type === 'invitee_no_show.deleted') {
    // The no-show mark was removed in Calendly (marked by mistake) — undo it.
    if (lead.noshow_at) {
      await db.from('activities').insert({
        lead_id: leadId, kind: 'note', direction: 'out',
        body: `No-show mark removed in Calendly — rescheduling follow-up stopped.`,
      });
      await db.from('leads').update({
        noshow_at: null,
        noshow_count: Math.max(0, (lead.noshow_count || 0) - 1),
        stage: 'hot',
      }).eq('id', leadId);
    }
  }

  return Response.json({ ok: true, matched: true, leadId, created });
}
