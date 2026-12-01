-- Order receipts: what supply orders really cost, line by line.
--
-- A second thing, separate from staff receipts (event_receipts), which are not
-- changed. An admin or manager adds the receipt or order confirmation for a
-- supply order (photos, screenshots, a PDF, or pasted email text); the AI reads
-- it; a person matches each line to a product and splits it across events.
-- Nothing counts toward any cost until an admin presses Confirm.
--
-- 1. supply_orders: one row per order. Store, order date, who placed it, how it
--    was paid (a card nickname or last four only, never a full number),
--    subtotal, tax, fees, total. Status draft (files still being added),
--    waiting (read, waiting for review), confirmed. needs_look_cents is the
--    amount the lines plus tax plus fees miss the total by; it stays on the
--    order after "Confirm anyway". duplicate_of: an order with the same store,
--    date and total.
-- 2. supply_order_files: the files, in the private order-receipts bucket under
--    orders/<order>/..., shown only through short lived signed links. Pasted
--    text is saved there as a .txt file.
-- 3. supply_order_lines: each line as the receipt words it. line_cents is null
--    for "Could not read" until a person fills it in. Discounts, coupons and
--    returns are negative. catalog_id is the product; not_item marks things
--    like tape. share_cents is its part of tax and fees, set on Confirm.
--    kind 'difference' is the "Unexplained difference" line an admin's
--    "Confirm anyway" adds, always to General stock.
-- 4. supply_order_splits: a line's quantity split across events (with the
--    Shopping list line it covers) or to General stock (session_id null).
--    cents is that part of the line plus its share of tax and fees, set on Confirm.
-- 5. supply_match_memory: confirmed matches, so the same wording from the same
--    store matches by itself next time.
-- 6. supply_catalog gains last_paid_cents and last_paid_on: the last price paid
--    before tax and fees, kept up to date on Confirm and reopen. The typed
--    cost_cents stays as the fallback.
--
-- Admins see everything. Managers add orders and do the matching; only admins
-- confirm, see Item costs, paid prices on the Shopping list, or Business.
-- Staff and clients see none of it. Server only (service role), like the
-- other team tables.

begin;

create table if not exists public.supply_orders (
  id                uuid        primary key default gen_random_uuid(),
  store_id          text        references public.order_sheet_stores (id) on update cascade on delete set null,
  store_name        text        not null default '' check (length(store_name) <= 80),
  order_date        date,
  placed_by         uuid        references public.staff (id) on delete set null,
  placed_by_name    text        not null default '' check (length(placed_by_name) <= 80),
  payment_label     text        not null default '' check (length(payment_label) <= 40 and payment_label !~ '[0-9]{5,}'),
  subtotal_cents    integer,
  tax_cents         integer     not null default 0,
  delivery_cents    integer     not null default 0,
  tip_cents         integer     not null default 0,
  bag_cents         integer     not null default 0,
  other_fee_cents   integer     not null default 0,
  total_cents       integer,
  status            text        not null default 'draft' check (status in ('draft', 'waiting', 'confirmed')),
  needs_look_cents  integer     not null default 0,
  confirm_note      text        not null default '' check (length(confirm_note) <= 300),
  duplicate_of      uuid        references public.supply_orders (id) on delete set null,
  read_note         text        not null default '' check (length(read_note) <= 300),
  read_at           timestamptz,
  event_hint        text        references public.sessions (id) on delete set null,
  created_by        uuid        references public.staff (id) on delete set null,
  created_by_name   text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  confirmed_by      uuid        references public.staff (id) on delete set null,
  confirmed_by_name text,
  confirmed_at      timestamptz,
  deleted_at        timestamptz
);
create index if not exists supply_orders_status_idx on public.supply_orders (status, created_at desc) where deleted_at is null;
create index if not exists supply_orders_dupe_idx on public.supply_orders (order_date, total_cents) where deleted_at is null;

create table if not exists public.supply_order_files (
  id         uuid        primary key default gen_random_uuid(),
  order_id   uuid        not null references public.supply_orders (id) on delete cascade,
  path       text        not null,
  file_type  text        not null check (file_type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain')),
  size_bytes integer     not null default 0,
  status     text        not null default 'pending' check (status in ('pending', 'stored')),
  position   integer     not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists supply_order_files_order_idx on public.supply_order_files (order_id, position);

create table if not exists public.supply_order_lines (
  id          uuid        primary key default gen_random_uuid(),
  order_id    uuid        not null references public.supply_orders (id) on delete cascade,
  position    integer     not null default 0,
  kind        text        not null default 'item' check (kind in ('item', 'discount', 'return', 'unreadable', 'difference')),
  raw_text    text        not null default '' check (length(raw_text) <= 200),
  brand       text        not null default '' check (length(brand) <= 80),
  size        text        not null default '' check (length(size) <= 60),
  quantity    numeric     not null default 1 check (quantity > 0 and quantity <= 10000),
  unit_cents  integer,
  line_cents  integer,
  catalog_id  uuid        references public.supply_catalog (id) on delete set null,
  not_item    boolean     not null default false,
  list_item   text        check (list_item is null or length(list_item) <= 120), -- a Shopping list item with no catalog row yet; the row is made on Confirm
  match_from  text        check (match_from in ('memory', 'ai', 'name', 'person')),
  spread      boolean     not null default false, -- an order wide discount or coupon: spread across the lines like tax
  attached    boolean     not null default false, -- a discount printed under an item: follows the item above
  share_cents integer     not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists supply_order_lines_order_idx on public.supply_order_lines (order_id, position);
create index if not exists supply_order_lines_catalog_idx on public.supply_order_lines (catalog_id) where catalog_id is not null;

create table if not exists public.supply_order_splits (
  id         uuid        primary key default gen_random_uuid(),
  line_id    uuid        not null references public.supply_order_lines (id) on delete cascade,
  order_id   uuid        not null references public.supply_orders (id) on delete cascade,
  session_id text        references public.sessions (id) on delete set null,
  line_ref   text        check (line_ref is null or length(line_ref) <= 200),
  quantity   numeric     not null check (quantity > 0 and quantity <= 10000),
  cents      integer     not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists supply_order_splits_session_idx on public.supply_order_splits (session_id) where session_id is not null;
create index if not exists supply_order_splits_line_idx on public.supply_order_splits (line_id);

create table if not exists public.supply_match_memory (
  store_key   text        not null,
  wording_key text        not null,
  catalog_id  uuid        references public.supply_catalog (id) on delete cascade,
  not_item    boolean     not null default false,
  times       integer     not null default 1,
  updated_at  timestamptz not null default now(),
  primary key (store_key, wording_key),
  constraint supply_match_memory_target check (not_item or catalog_id is not null)
);

alter table public.supply_catalog add column if not exists last_paid_cents integer check (last_paid_cents is null or last_paid_cents >= 0);
alter table public.supply_catalog add column if not exists last_paid_on date;

alter table public.supply_orders enable row level security;
alter table public.supply_order_files enable row level security;
alter table public.supply_order_lines enable row level security;
alter table public.supply_order_splits enable row level security;
alter table public.supply_match_memory enable row level security;
revoke all on public.supply_orders, public.supply_order_files, public.supply_order_lines, public.supply_order_splits, public.supply_match_memory from anon, authenticated;

-- Private bucket: photos, screenshots, PDFs and pasted text, 10 MB each.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('order-receipts', 'order-receipts', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

commit;
