-- Relay migration 0018 — Calendly no-shows + where a lead's booking came from.
-- noshow_at: set when Calendly marks the invitee a no-show (invitee_no_show.created),
--   cleared when the mark is removed or she books again. The rescheduling campaign
--   (next build) runs only while this is set, so a rebook stops it automatically.
-- noshow_count: how many demos she has missed (shown on the card, caps the campaign).
-- calendly_invitee_uri: the latest Calendly invitee for this lead — lets the webhook
--   ignore Calendly's retries instead of logging the same booking twice.
-- Idempotent: safe to re-run.
alter table leads add column if not exists noshow_at            timestamptz;
alter table leads add column if not exists noshow_count         int not null default 0;
alter table leads add column if not exists calendly_invitee_uri text;
create index if not exists leads_noshow_at_idx on leads (noshow_at) where noshow_at is not null;
