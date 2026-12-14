-- Registro histórico de suspensiones de concurrentes (períodos no facturados)
create table if not exists public.suspensiones (
  id bigint generated always as identity primary key,
  empresa_id bigint not null,
  concurrente_id bigint not null references public.concurrentes(id) on delete cascade,
  fecha_desde date not null,
  fecha_hasta date,                 -- null = suspensión vigente
  periodo_no_facturado text,        -- formato AAAA-MM
  motivo text not null,
  created_at timestamptz not null default now()
);

create index if not exists suspensiones_concurrente_idx on public.suspensiones (concurrente_id);
create index if not exists suspensiones_empresa_idx on public.suspensiones (empresa_id);

alter table public.suspensiones enable row level security;

create policy "suspensiones_acceso_autenticado" on public.suspensiones
  for all to authenticated using (true) with check (true);

grant select, insert, update, delete on public.suspensiones to authenticated;
