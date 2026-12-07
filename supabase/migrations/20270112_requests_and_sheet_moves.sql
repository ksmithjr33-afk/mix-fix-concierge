-- Client requests that can be acted on, and Shopping list lines moved by hand.
--
-- 1. client_list_holds: two new kinds next to 'change' and 'custom_recipe':
--    'extra_drinks' (drinks beyond the package count) and 'management' (add
--    ons, discounts, anything off menu, from update mode or first planning).
--    A management request ends 'handled' (with what was agreed) instead of
--    approved. New columns: what the client asked in their own words, the
--    concierge's note, where it came from, the decline reason the client sees,
--    the handled note, the price choice, and the event update it came from.
-- 2. order_sheet_lines.section_override: a calculated line moved to another
--    section; a recalculation keeps it there, Reset to calculated clears it.
-- Server only (service role), like the other team tables. Safe to run twice.

begin;

-- ----- 1. Client requests -----
alter table public.client_list_holds drop constraint if exists client_list_holds_kind_check;
alter table public.client_list_holds add constraint client_list_holds_kind_check check (kind in ('change', 'custom_recipe', 'extra_drinks', 'management'));
alter table public.client_list_holds drop constraint if exists client_list_holds_status_check;
alter table public.client_list_holds add constraint client_list_holds_status_check check (status in ('pending', 'approved', 'declined', 'handled'));
alter table public.client_list_holds add column if not exists client_words   text;
alter table public.client_list_holds add column if not exists asked          text;
alter table public.client_list_holds add column if not exists source         text check (source is null or source in ('update', 'intake', 'converted'));
alter table public.client_list_holds add column if not exists decline_reason text;
alter table public.client_list_holds add column if not exists handled_note   text;
alter table public.client_list_holds add column if not exists price_choice   jsonb;
alter table public.client_list_holds add column if not exists update_id      uuid references public.event_updates (id) on delete set null;
create unique index if not exists client_list_holds_update_idx on public.client_list_holds (update_id) where update_id is not null;
-- One intake request per event: the conversion and the submission never make two.
create unique index if not exists client_list_holds_intake_idx on public.client_list_holds (session_id) where source = 'intake' and kind = 'management';

-- ----- 2. Shopping list lines moved by hand -----
alter table public.order_sheet_lines add column if not exists section_override text;

commit;
