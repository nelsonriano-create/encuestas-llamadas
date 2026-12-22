-- Aplicado en Supabase el 22-dic-2026 (migración encuestas_generales_y_relevos), autorizado por el supervisor.
-- 1) Las efectivas de casos "Sin reporte" (generales) suman a la cuota del municipio que la persona dijo en la P2.
-- 2) Al cerrar una asignación o desactivar a un encuestador, sus casos en gestión quedan libres para otra persona.
-- No cambia enc_casos.municipio (base protegida), ni llamadas, respuestas, grabaciones o pagos.

-- ---------- 1. Municipio de la P2 ----------
create or replace function public.enc_municipio_p2(p_caso text) returns text
language sql stable set search_path = public as $$
  select q.municipio
    from enc_respuestas r
    join enc_instrumento i on i.version = r.instrumento_version
    cross join lateral jsonb_path_query(i.definicion, '$.**?(@.id == "P2_MUNICIPIO").opciones[*]') o
    join enc_cuotas q on q.municipio = o->>'etiqueta'
   where r.caso_id = p_caso and r.completada and o->>'valor' = r.respuestas->>'P2_MUNICIPIO'
   limit 1;
$$;
revoke execute on function public.enc_municipio_p2(text) from anon, public;
grant execute on function public.enc_municipio_p2(text) to authenticated;

create or replace function public.enc_llamadas_base(p_desde date, p_hasta date, p_enc uuid)
returns table(id uuid, encuestador uuid, caso_id text, municipio text, dia date, contestada boolean, resultado text, duracion integer, tarifa numeric, no_coincide boolean)
language sql stable security definer set search_path = public as $$
  select l.id, l.encuestador, l.caso_id,
         case when l.resultado = 'efectiva' and coalesce(k.municipio,'Sin reporte') = 'Sin reporte'
              then coalesce(enc_municipio_p2(l.caso_id), 'Sin reporte') else coalesce(k.municipio,'Sin reporte') end,
         (coalesce(l.fin,l.inicio) at time zone 'America/Bogota')::date,
         l.contestada is not null, l.resultado, coalesce(l.duracion_seg,0),
         case when l.resultado='efectiva' then (select t.tarifa from enc_tarifas t where t.encuestador=l.encuestador and t.desde <= coalesce(l.fin,l.inicio) order by t.desde desc limit 1) end,
         exists(select 1 from enc_revisiones r where r.llamada_id=l.id and r.veredicto='no_coincide')
    from enc_llamadas l left join enc_casos k on k.id=l.caso_id
   where l.caso_id like 'ENC-%' and (p_enc is null or l.encuestador = p_enc)
     and (coalesce(l.fin,l.inicio) at time zone 'America/Bogota')::date between p_desde and p_hasta;
$$;

-- ---------- 2. Casos que puede recibir otra persona ----------
-- Sin cerrar y con intentos disponibles (enc_siguiente_caso no entrega casos con 6 o más intentos).
create or replace function public.enc_caso_abierto(p_estado text, p_intentos int, p_rellamar timestamptz) returns boolean
language sql immutable set search_path = public as $$
  select p_intentos < 6 and (p_estado in ('pendiente','no_contesta','ocupado','buzon','rellamar')
                             or p_estado = 'fuera_de_servicio' and p_rellamar is not null);
$$;
revoke execute on function public.enc_caso_abierto(text,int,timestamptz) from anon, public;
grant execute on function public.enc_caso_abierto(text,int,timestamptz) to authenticated;

create or replace view public.enc_municipios_resumen with (security_invoker = true) as
with g as (select public.enc_municipio_p2(id) as m, count(*)::int as n
             from public.enc_casos where municipio = 'Sin reporte' and estado = 'efectiva' group by 1)
select c.municipio,
       count(*)::int as casos,
       count(*) filter (where c.asignado_a is null and public.enc_caso_abierto(c.estado, c.intentos, c.rellamar_en))::int as libres,
       count(*) filter (where c.asignado_a is not null)::int as asignados,
       count(*) filter (where c.estado <> 'pendiente')::int as llamados,
       (count(*) filter (where c.estado = 'efectiva')
         + case when c.municipio = 'Sin reporte' then -coalesce((select sum(n) from g where m is not null), 0)
                else coalesce((select n from g where m = c.municipio), 0) end)::int as efectivas,
       (case when c.municipio = 'Sin reporte' then 0 else coalesce((select n from g where m = c.municipio), 0) end)::int as efectivas_generales,
       count(*) filter (where c.asignado_a is null and c.intentos > 0 and public.enc_caso_abierto(c.estado, c.intentos, c.rellamar_en))::int as libres_ya_llamados
  from public.enc_casos c group by c.municipio;

create or replace function public.enc_asignar_municipio(p_encuestador uuid, p_municipio text, p_meta int, p_casos int default null)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not enc_es_supervisor() then raise exception 'solo supervisores'; end if;
  if not exists(select 1 from enc_perfiles where id = p_encuestador and activo) then raise exception 'encuestador no activo'; end if;
  if coalesce(p_meta,0) <= 0 then raise exception 'la meta debe ser mayor que cero'; end if;
  insert into enc_asignaciones(encuestador, municipio, meta) values (p_encuestador, p_municipio, p_meta)
  on conflict (encuestador, municipio) where activa do update set meta = excluded.meta;
  update enc_casos set asignado_a = p_encuestador, actualizado = now()
   where id in (select id from enc_casos
                 where municipio = p_municipio and asignado_a is null and enc_caso_abierto(estado, intentos, rellamar_en)
                 order by (estado = 'rellamar') desc, prioridad nulls last, id
                 limit coalesce(p_casos, 2147483647)
                 for update skip locked);
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.enc_cerrar_asignacion(p_id bigint, p_motivo text default null)
returns int language plpgsql security definer set search_path = public as $$
declare a enc_asignaciones; n int;
begin
  select * into a from enc_asignaciones where id = p_id and activa;
  if a.id is null then return 0; end if;
  if not (enc_es_supervisor() or a.encuestador = auth.uid()) then raise exception 'no autorizado'; end if;
  update enc_asignaciones set activa = false, cerrada = now(),
         motivo_cierre = coalesce(p_motivo, case when enc_es_supervisor() then 'cerrada por el supervisor' else 'cerrada por el encuestador' end)
   where id = p_id;
  update enc_casos set asignado_a = null, actualizado = now()
   where asignado_a = a.encuestador and municipio = a.municipio and enc_caso_abierto(estado, intentos, rellamar_en);
  get diagnostics n = row_count;
  return n;
end $$;

-- Al desactivar a un encuestador se cierran sus asignaciones y se liberan sus casos abiertos.
create or replace function public.enc_relevo_al_desactivar() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update enc_asignaciones set activa = false, cerrada = now(), motivo_cierre = 'encuestador desactivado'
   where encuestador = new.id and activa;
  update enc_casos set asignado_a = null, actualizado = now()
   where asignado_a = new.id and id like 'ENC-%' and enc_caso_abierto(estado, intentos, rellamar_en);
  return new;
end $$;
revoke execute on function public.enc_relevo_al_desactivar() from anon, authenticated, public;
drop trigger if exists enc_perfiles_relevo on public.enc_perfiles;
create trigger enc_perfiles_relevo after update of activo on public.enc_perfiles
  for each row when (old.activo and not new.activo) execute function public.enc_relevo_al_desactivar();

-- Una sola vez: liberar los casos abiertos que ya habían quedado quietos en asignaciones cerradas.
update public.enc_casos k set asignado_a = null, actualizado = now()
 where k.asignado_a is not null and k.id like 'ENC-%' and public.enc_caso_abierto(k.estado, k.intentos, k.rellamar_en)
   and not exists(select 1 from public.enc_asignaciones a where a.encuestador = k.asignado_a and a.municipio = k.municipio and a.activa);

-- ---------- 3. Población y porcentaje 2026 (DANE), iguales a la tabla entregada; las cuotas suman 800 ----------
update public.enc_cuotas q set poblacion = v.p, porcentaje = v.pc, cuota = v.c
  from (values
('Rionegro',156303,19.02,152),
('Marinilla',75558,9.19,74),
('La Ceja',74386,9.05,72),
('Carmen de Viboral',70734,8.61,69),
('Guarne',66158,8.05,64),
('El Santuario',40538,4.93,39),
('Sonsón',35750,4.35,35),
('El Retiro',27622,3.36,27),
('San Vicente Ferrer',24984,3.04,24),
('San Roque',24855,3.02,24),
('La Unión',24374,2.97,24),
('El Peñol',24121,2.93,23),
('Abejorral',21126,2.57,21),
('Puerto Triunfo',20322,2.47,20),
('San Rafael',17572,2.14,17),
('San Carlos',16961,2.06,17),
('Cocorná',16099,1.96,16),
('San Luis',14593,1.78,14),
('Santo Domingo',13568,1.65,13),
('Nariño',11059,1.35,11),
('Granada',10502,1.28,10),
('Guatapé',9842,1.20,10),
('Argelia',8242,1.00,8),
('San Francisco',6089,0.74,6),
('Alejandría',5347,0.65,5),
('Concepción',5136,0.62,5)) v(m,p,pc,c) where q.municipio = v.m;
