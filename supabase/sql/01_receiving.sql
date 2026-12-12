/* LWH Offline Receiving 2.0 - Supabase tables (LWH Companion).
   The phone talks only to the edge function "offline-receiving" (service role), so the tables have RLS on
   and no policies: nobody can read or write them with the public key.
   rcv_loads   one row per inbound load (BOL)       id = the phone's own UUID, so retries never duplicate
   rcv_lines   one row per scanned unit             replaced as a set on every sync while the load is open
   rcv_photos  BOL / load / damage photos and the PDF packet, files in private bucket "receiving"
   rcv_settings  where the per-load email goes (Apps Script relay link + key + recipients) */

create table if not exists public.rcv_loads (
  id uuid primary key,
  status text not null default 'open' check (status in ('open','closed','void')),
  consignee text not null default '',
  consignee_name text not null default '',
  shipper text not null default '',
  shipper_name text not null default '',
  bill_to text not null default 'ARCFO',
  po text not null default '',
  order_no text not null default '',
  bol_no text not null default '',
  arcbest_ref text not null default '',
  carrier text not null default '',
  trailer text not null default '',
  seal text not null default '',
  expected_pcs int,
  lot text not null default '',
  arrived_on date,
  notes text not null default '',
  bol_vins text[] not null default '{}',
  units int not null default 0,
  started_by_emp int,
  started_by text not null default '',
  closed_at timestamptz,
  closed_by text not null default '',
  email_status text not null default '' check (email_status in ('','sent','failed')),
  email_to text not null default '',
  email_error text not null default '',
  emailed_at timestamptz,
  office_ref text not null default '',
  entered_wms boolean not null default false,
  entered_by text not null default '',
  entered_at timestamptz,
  device_id text not null default '',
  app_version text not null default '',
  client_created_at timestamptz,
  client_updated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rcv_loads_created on public.rcv_loads (created_at desc);
create index if not exists rcv_loads_po on public.rcv_loads (po);

create table if not exists public.rcv_lines (
  id uuid primary key,
  load_id uuid not null references public.rcv_loads(id) on delete cascade,
  line_no int not null,
  item text not null default '',
  item_desc text not null default '',
  lot text not null default '',
  vin text not null default '',
  color text not null default '',
  qty int not null default 1,
  scanned_at timestamptz,
  scanned_by text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists rcv_lines_load on public.rcv_lines (load_id, line_no);
create index if not exists rcv_lines_vin on public.rcv_lines (vin) where vin <> '';

create table if not exists public.rcv_photos (
  id uuid primary key,
  load_id uuid not null references public.rcv_loads(id) on delete cascade,
  kind text not null default 'BOL',
  path text not null,
  mime text not null default 'image/jpeg',
  bytes int not null default 0,
  taken_at timestamptz,
  taken_by text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists rcv_photos_load on public.rcv_photos (load_id);

create table if not exists public.rcv_settings (
  id int primary key default 1 check (id = 1),
  gas_url text not null default '',
  gas_key text not null default '',
  email_to text not null default '',
  email_cc text not null default '',
  updated_at timestamptz not null default now()
);
insert into public.rcv_settings (id, email_to) values (1, 'tjennings@logistics-warehouse.com') on conflict (id) do nothing;

alter table public.rcv_loads enable row level security;
alter table public.rcv_lines enable row level security;
alter table public.rcv_photos enable row level security;
alter table public.rcv_settings enable row level security;
revoke all on public.rcv_loads, public.rcv_lines, public.rcv_photos, public.rcv_settings from anon, authenticated;

insert into storage.buckets (id, name, public) values ('receiving', 'receiving', false) on conflict (id) do nothing;

/* Save a load and its full set of lines from a phone. Returns VIN warnings:
   - the VIN is on another receiving load (any device)
   - the VIN is already in BirdsEye inventory (current_inventory, synced hourly) */
create or replace function public.rcv_sync(p_load jsonb, p_lines jsonb, p_emp int, p_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id uuid := (p_load->>'id')::uuid;
  v_cur public.rcv_loads%rowtype;
  v_closed boolean := coalesce(p_load->>'status','open') = 'closed';
  v_warn jsonb;
  v_vins text[];
begin
  select * into v_cur from rcv_loads where id = v_id for update;
  if found and v_cur.status = 'void' then
    return jsonb_build_object('ok', false, 'message', 'This load was voided in the office.');
  end if;

  insert into rcv_loads as l (id, status, consignee, consignee_name, shipper, shipper_name, bill_to, po, order_no, bol_no,
    arcbest_ref, carrier, trailer, seal, expected_pcs, lot, arrived_on, notes, bol_vins, units, started_by_emp, started_by,
    closed_at, closed_by, device_id, app_version, client_created_at, client_updated_at)
  values (v_id, case when v_closed then 'closed' else 'open' end,
    coalesce(p_load->>'consignee',''), coalesce(p_load->>'consignee_name',''), coalesce(p_load->>'shipper',''),
    coalesce(p_load->>'shipper_name',''), coalesce(nullif(p_load->>'bill_to',''),'ARCFO'), coalesce(p_load->>'po',''),
    coalesce(p_load->>'order_no',''), coalesce(p_load->>'bol_no',''), coalesce(p_load->>'arcbest_ref',''),
    coalesce(p_load->>'carrier',''), coalesce(p_load->>'trailer',''), coalesce(p_load->>'seal',''),
    nullif(p_load->>'expected_pcs','')::int, coalesce(p_load->>'lot',''), nullif(p_load->>'arrived_on','')::date,
    coalesce(p_load->>'notes',''),
    coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p_load->'bol_vins','[]'::jsonb)) x), '{}'),
    jsonb_array_length(coalesce(p_lines,'[]'::jsonb)), p_emp, coalesce(p_name,''),
    case when v_closed then coalesce(nullif(p_load->>'closed_at','')::timestamptz, now()) end,
    case when v_closed then coalesce(p_load->>'closed_by', p_name, '') else '' end,
    coalesce(p_load->>'device_id',''), coalesce(p_load->>'app_version',''),
    nullif(p_load->>'created_at','')::timestamptz, nullif(p_load->>'updated_at','')::timestamptz)
  on conflict (id) do update set
    status = case when l.status = 'closed' then 'closed' else excluded.status end,
    consignee = excluded.consignee, consignee_name = excluded.consignee_name, shipper = excluded.shipper,
    shipper_name = excluded.shipper_name, bill_to = excluded.bill_to, po = excluded.po, order_no = excluded.order_no,
    bol_no = excluded.bol_no, arcbest_ref = excluded.arcbest_ref, carrier = excluded.carrier, trailer = excluded.trailer,
    seal = excluded.seal, expected_pcs = excluded.expected_pcs, lot = excluded.lot, arrived_on = excluded.arrived_on,
    notes = excluded.notes, bol_vins = excluded.bol_vins, units = excluded.units,
    closed_at = coalesce(l.closed_at, excluded.closed_at), closed_by = case when l.closed_by <> '' then l.closed_by else excluded.closed_by end,
    app_version = excluded.app_version, client_updated_at = excluded.client_updated_at, updated_at = now();

  delete from rcv_lines where load_id = v_id
    and id not in (select (x->>'id')::uuid from jsonb_array_elements(coalesce(p_lines,'[]'::jsonb)) x);
  insert into rcv_lines as r (id, load_id, line_no, item, item_desc, lot, vin, color, qty, scanned_at, scanned_by)
  select (x->>'id')::uuid, v_id, coalesce((x->>'n')::int, 0), upper(coalesce(x->>'item','')), coalesce(x->>'item_desc',''),
         coalesce(x->>'lot',''), upper(coalesce(x->>'vin','')), upper(coalesce(x->>'color','')),
         coalesce(nullif(x->>'qty','')::int, 1), nullif(x->>'scanned_at','')::timestamptz, coalesce(x->>'scanned_by','')
    from jsonb_array_elements(coalesce(p_lines,'[]'::jsonb)) x
  on conflict (id) do update set line_no = excluded.line_no, item = excluded.item, item_desc = excluded.item_desc,
    lot = excluded.lot, vin = excluded.vin, color = excluded.color, qty = excluded.qty;

  select array_agg(distinct vin) into v_vins from rcv_lines where load_id = v_id and vin <> '';
  select coalesce(jsonb_agg(w), '[]'::jsonb) into v_warn from (
    select r.vin, 'other_load' as kind, coalesce(nullif(l.bol_no,''), nullif(l.po,''), 'another load') as ref,
           l.consignee_name as site, to_char(r.scanned_at at time zone 'America/Chicago', 'Mon DD HH12:MI AM') as at
      from rcv_lines r join rcv_loads l on l.id = r.load_id
     where r.vin = any(coalesce(v_vins,'{}')) and r.load_id <> v_id and l.status <> 'void'
    union all
    select ci.customer_id, 'in_wms', coalesce(ci.warehouse,'') || coalesce(' bay ' || ci.bay_name, ''), coalesce(ci.lot_number,''), ''
      from current_inventory ci
     where ci.customer = 'CFMOTO' and ci.customer_id = any(coalesce(v_vins,'{}'))
  ) w;
  return jsonb_build_object('ok', true, 'warnings', v_warn,
    'status', (select status from rcv_loads where id = v_id), 'email_status', (select email_status from rcv_loads where id = v_id));
end $$;
revoke all on function public.rcv_sync(jsonb, jsonb, int, text) from public, anon, authenticated;
