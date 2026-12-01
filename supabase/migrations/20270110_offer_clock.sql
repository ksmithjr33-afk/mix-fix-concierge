-- Ranked shift offers: the clock a run counts its head start and window on
-- (lib/team/offers.ts clockFor). "daytime" counts 9 AM to 8 PM in the
-- market only; "all_hours" counts every hour, for an event that starts
-- within the "Count night hours" setting of the moment offers started. A run
-- keeps the clock it started with.
--
-- Until this runs, offers still start and run: the clock is worked out again
-- from offer_runs.started_at, which gives the same answer unless the setting
-- or the event's start time changed while offers were running.
--
-- Server only (service role), like the other team tables. Safe to run twice.

begin;

alter table public.offer_runs add column if not exists clock text check (clock is null or clock in ('daytime', 'all_hours'));

commit;
