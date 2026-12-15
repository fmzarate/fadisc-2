-- Registro del control de facturas en la Superintendencia de Servicios de Salud
create table if not exists public.control_superintendencia (
  id bigint generated always as identity primary key,
  empresa_id bigint not null,
  comprobante_id bigint not null references public.comprobantes(id) on delete cascade,
  estado text not null check (estado in ('cargada','no_ingreso','no_aplica','pendiente')),
  fecha_control date not null default current_date,
  observacion text,
  operador text,
  created_at timestamptz not null default now()
);

create index if not exists control_super_comp_idx on public.control_superintendencia (comprobante_id);
create index if not exists control_super_empresa_idx on public.control_superintendencia (empresa_id);

alter table public.control_superintendencia enable row level security;

drop policy if exists "control_super_acceso_autenticado" on public.control_superintendencia;
create policy "control_super_acceso_autenticado" on public.control_superintendencia
  for all to authenticated using (true) with check (true);

grant select, insert, update, delete on public.control_superintendencia to authenticated;
