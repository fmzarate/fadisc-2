-- Suspensiones por período: desde/hasta (AAAA-MM). periodo_no_facturado = primer período suspendido.
alter table public.suspensiones add column if not exists periodo_hasta text;       -- null = sin fecha de fin
alter table public.suspensiones add column if not exists periodo_confirmado text;  -- último período confirmado (suspensión sin fin)
