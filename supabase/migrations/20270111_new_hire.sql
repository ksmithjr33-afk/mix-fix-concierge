-- New hire is a box an admin ticks on a staff profile (lib/team/pay-db.ts).
-- Nobody is a new hire unless an admin says so: the old automatic rule (fewer
-- approved Bartender events than the new hire event count) is gone.
--
-- staff.new_hire        on: paid the new hire rate on service fee events.
--                       Off for everyone, including all current staff.
-- staff.new_hire_since  when it was ticked. It turns itself off after the new
--                       hire event count of approved Bartender events since then.
--
-- Until this runs, nobody is a new hire and the box cannot be saved.
-- Server only (service role). Safe to run twice.

begin;

alter table public.staff add column if not exists new_hire boolean not null default false;
alter table public.staff add column if not exists new_hire_since timestamptz;

commit;
