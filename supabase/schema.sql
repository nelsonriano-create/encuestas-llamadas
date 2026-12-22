-- =====================================================================
-- Encuestas telefónicas con grabación — esquema Supabase
-- Todas las tablas llevan prefijo enc_ para convivir con otros datos.
-- Ejecutar completo en el SQL Editor de Supabase (es idempotente).
-- =====================================================================

-- ---------- Perfiles (1 por usuario de Supabase Auth) ----------------
create table if not exists public.enc_perfiles (
  id           uuid primary key references auth.users(id) on delete cascade,
  correo       text not null,
  nombre       text,
  rol          text not null default 'encuestador' check (rol in ('encuestador','supervisor')),
  sip_usuario  text unique,          -- enc1 ... enc5 (cuenta en Asterisk)
  sip_clave    text,
  activo       boolean not null default true,
  creado       timestamptz not null default now()
);

-- ---------- Instrumento (cuestionario en JSON) ------------------------
create table if not exists public.enc_instrumento (
  version     text primary key,
  definicion  jsonb not null,
  activo      boolean not null default false,
  creado      timestamptz not null default now()
);
create unique index if not exists enc_instrumento_un_activo on public.enc_instrumento(activo) where activo;

-- ---------- Casos (muestra a llamar) ----------------------------------
create table if not exists public.enc_casos (
  id            text primary key,                -- ENC-0001
  telefono      text not null,
  telefono2     text,
  nombre        text,
  datos         jsonb not null default '{}'::jsonb, -- columnas extra de la base
  asignado_a    uuid references public.enc_perfiles(id),
  estado        text not null default 'pendiente'
                check (estado in ('pendiente','en_curso','efectiva','no_contesta','ocupado','rechazo',
                                  'rellamar','numero_errado','fuera_de_servicio','buzon','incompleta','fuera_de_muestra')),
  intentos      int not null default 0,
  rellamar_en   timestamptz,
  ultima_llamada timestamptz,
  actualizado   timestamptz not null default now()
);
create index if not exists enc_casos_asignado on public.enc_casos(asignado_a, estado);
create index if not exists enc_casos_estado on public.enc_casos(estado);

-- ---------- Llamadas (cada intento) -----------------------------------
create table if not exists public.enc_llamadas (
  id            uuid primary key,
  caso_id       text not null references public.enc_casos(id) on delete cascade,
  encuestador   uuid not null references public.enc_perfiles(id),
  telefono      text not null,
  inicio        timestamptz not null default now(),
  contestada    timestamptz,
  fin           timestamptz,
  duracion_seg  int,
  resultado     text,
  causa         text,          -- causa técnica de fin (SIP)
  archivo       text,          -- nombre de la grabación (CASO_fecha_id.mp3)
  notas         text
);
create index if not exists enc_llamadas_caso on public.enc_llamadas(caso_id);
create index if not exists enc_llamadas_inicio on public.enc_llamadas(inicio);

-- ---------- Respuestas (1 por caso) -----------------------------------
create table if not exists public.enc_respuestas (
  caso_id       text primary key references public.enc_casos(id) on delete cascade,
  llamada_id    uuid references public.enc_llamadas(id),
  encuestador   uuid references public.enc_perfiles(id),
  instrumento_version text,
  consentimiento boolean,
  completada    boolean not null default false,
  respuestas    jsonb not null default '{}'::jsonb,
  creado        timestamptz not null default now(),
  actualizado   timestamptz not null default now()
);

-- ---------- Configuración privada (nadie la lee desde la app) ---------
create table if not exists public.enc_config_privada (
  clave text primary key,
  valor text not null
);

-- =====================================================================
-- Funciones auxiliares
-- =====================================================================
create or replace function public.enc_es_supervisor() returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from enc_perfiles where id = auth.uid() and rol = 'supervisor' and activo);
$$;

create or replace function public.enc_es_activo() returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from enc_perfiles where id = auth.uid() and activo);
$$;

-- Este proyecto de Supabase lo comparten otras apps: NO se crean perfiles
-- automáticamente. El supervisor agrega por correo a quien ya tenga usuario en Auth.
drop trigger if exists enc_al_crear_usuario on auth.users;
drop function if exists public.enc_nuevo_usuario();

create or replace function public.enc_agregar_miembro(p_correo text, p_rol text default 'encuestador', p_nombre text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare u uuid;
begin
  if not enc_es_supervisor() then raise exception 'solo supervisores'; end if;
  select id into u from auth.users where lower(email) = lower(trim(p_correo));
  if u is null then raise exception 'No existe un usuario con ese correo. Créelo primero en Supabase > Authentication > Users.'; end if;
  insert into enc_perfiles(id, correo, nombre, rol) values (u, lower(trim(p_correo)), coalesce(p_nombre, split_part(p_correo,'@',1)), p_rol)
  on conflict (id) do update set activo = true, rol = excluded.rol;
  return u;
end $$;
revoke execute on function public.enc_agregar_miembro(text,text,text) from anon, public;
grant execute on function public.enc_agregar_miembro(text,text,text) to authenticated;

-- Toma el siguiente caso: primero rellamadas vencidas propias, luego
-- pendientes propios, luego pendientes sin asignar (se asigna al que lo toma).
create or replace function public.enc_siguiente_caso() returns public.enc_casos
language plpgsql security definer set search_path = public as $$
declare c enc_casos;
begin
  if not enc_es_activo() then raise exception 'usuario no autorizado'; end if;
  select * into c from enc_casos
   where asignado_a = auth.uid()
     and (estado = 'rellamar' and coalesce(rellamar_en, now()) <= now()
          or estado in ('pendiente','no_contesta','ocupado','buzon') and coalesce(rellamar_en, now()) <= now())
     and intentos < 6
   order by (estado='rellamar') desc, intentos, ultima_llamada nulls first, id
   limit 1 for update skip locked;
  if c.id is null then
    select * into c from enc_casos
     where asignado_a is null and estado = 'pendiente'
     order by id limit 1 for update skip locked;
    if c.id is not null then
      update enc_casos set asignado_a = auth.uid(), actualizado = now() where id = c.id returning * into c;
    end if;
  end if;
  return c;
end $$;

-- Abre un intento de llamada (lo llama la app justo antes de marcar)
create or replace function public.enc_abrir_llamada(p_id uuid, p_caso text, p_telefono text, p_archivo text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists(select 1 from enc_casos where id = p_caso and (asignado_a = auth.uid() or enc_es_supervisor())) then
    raise exception 'caso no asignado';
  end if;
  insert into enc_llamadas(id, caso_id, encuestador, telefono, archivo) values (p_id, p_caso, auth.uid(), p_telefono, p_archivo);
  update enc_casos set estado = 'en_curso', intentos = intentos + 1, ultima_llamada = now(), actualizado = now() where id = p_caso;
end $$;

-- Datos técnicos al contestar / colgar
create or replace function public.enc_evento_llamada(p_id uuid, p_evento text, p_causa text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_evento = 'contestada' then
    update enc_llamadas set contestada = now() where id = p_id and encuestador = auth.uid() and contestada is null;
  elsif p_evento = 'fin' then
    update enc_llamadas set fin = now(), causa = p_causa,
           duracion_seg = case when contestada is null then 0 else extract(epoch from now() - contestada)::int end
     where id = p_id and encuestador = auth.uid() and fin is null;
  end if;
end $$;

-- Cierra el intento con el resultado elegido por el encuestador y guarda respuestas
create or replace function public.enc_cerrar_llamada(
  p_id uuid, p_resultado text, p_notas text default null, p_rellamar_en timestamptz default null,
  p_respuestas jsonb default null, p_completada boolean default false, p_consentimiento boolean default null,
  p_version text default null)
returns void language plpgsql security definer set search_path = public as $$
declare l enc_llamadas; n_fs int;
begin
  select * into l from enc_llamadas where id = p_id and (encuestador = auth.uid() or enc_es_supervisor());
  if l.id is null then raise exception 'llamada no encontrada'; end if;
  if p_resultado = 'efectiva' and not coalesce(p_completada,false) then
    raise exception 'Una llamada efectiva requiere el formulario completo';
  end if;
  update enc_llamadas set resultado = p_resultado, notas = p_notas, fin = coalesce(fin, now()) where id = p_id;
  -- "Fuera de servicio" puede ser una falla pasajera de la ruta: se reintenta 3 h después
  -- y solo queda cerrado tras 3 intentos con ese resultado en horas distintas.
  if p_resultado = 'fuera_de_servicio' then
    select count(distinct date_trunc('hour', coalesce(inicio, fin))) into n_fs
      from enc_llamadas where caso_id = l.caso_id and resultado = 'fuera_de_servicio';
  end if;
  update enc_casos set estado = p_resultado,
         rellamar_en = case when p_resultado in ('rellamar','no_contesta','ocupado','buzon')
                              then coalesce(p_rellamar_en, now() + interval '2 hours')
                            when p_resultado = 'fuera_de_servicio' and n_fs < 3
                              then now() + interval '3 hours'
                            else null end,
         actualizado = now()
   where id = l.caso_id;
  if p_respuestas is not null and p_respuestas <> '{}'::jsonb then
    insert into enc_respuestas(caso_id, llamada_id, encuestador, instrumento_version, consentimiento, completada, respuestas)
    values (l.caso_id, p_id, l.encuestador, p_version, p_consentimiento, coalesce(p_completada,false), p_respuestas)
    on conflict (caso_id) do update set
      llamada_id = excluded.llamada_id, encuestador = excluded.encuestador,
      instrumento_version = excluded.instrumento_version, consentimiento = excluded.consentimiento,
      completada = excluded.completada, respuestas = excluded.respuestas, actualizado = now()
    where not enc_respuestas.completada or excluded.completada;
  end if;
end $$;

-- URL firmada (1 hora) para escuchar una grabación en el servidor (nginx secure_link)
create or replace function public.enc_url_grabacion(p_archivo text) returns text
language plpgsql stable security definer set search_path = public, extensions as $$
declare s text; e bigint; uri text;
begin
  if not enc_es_supervisor() then raise exception 'solo supervisores'; end if;
  if p_archivo !~ '^[A-Za-z0-9_-]+\.mp3$' and p_archivo <> 'manifiesto.json' then raise exception 'archivo inválido'; end if;
  select valor into s from enc_config_privada where clave = 'secure_link_secreto';
  if s is null then raise exception 'falta secure_link_secreto en enc_config_privada'; end if;
  e := extract(epoch from now())::bigint + 3600;
  uri := '/grabaciones/' || p_archivo;
  return uri || '?md5=' || rtrim(translate(encode(decode(md5(e::text || uri || ' ' || s), 'hex'), 'base64'), '+/', '-_'), '=')
             || '&expires=' || e;
end $$;

-- Carga masiva de casos desde la app (solo supervisor). p_casos = [{id, telefono, telefono2, nombre, asignado (correo), datos}]
create or replace function public.enc_cargar_casos(p_casos jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not enc_es_supervisor() then raise exception 'solo supervisores'; end if;
  insert into enc_casos(id, telefono, telefono2, nombre, datos, asignado_a)
  select x->>'id', x->>'telefono', nullif(x->>'telefono2',''), nullif(x->>'nombre',''),
         coalesce(x->'datos','{}'::jsonb),
         (select p.id from enc_perfiles p where lower(p.correo) = lower(nullif(x->>'asignado','')))
    from jsonb_array_elements(p_casos) x
   where coalesce(x->>'id','') <> '' and coalesce(x->>'telefono','') <> ''
  on conflict (id) do update set telefono = excluded.telefono, telefono2 = excluded.telefono2,
     nombre = excluded.nombre, datos = excluded.datos,
     asignado_a = coalesce(excluded.asignado_a, enc_casos.asignado_a), actualizado = now();
  get diagnostics n = row_count;
  return n;
end $$;

-- =====================================================================
-- Seguridad por filas (RLS)
-- =====================================================================
alter table public.enc_perfiles      enable row level security;
alter table public.enc_instrumento   enable row level security;
alter table public.enc_casos         enable row level security;
alter table public.enc_llamadas      enable row level security;
alter table public.enc_respuestas    enable row level security;
alter table public.enc_config_privada enable row level security;  -- sin políticas: nadie la lee vía API

drop policy if exists enc_perfiles_leer on public.enc_perfiles;
create policy enc_perfiles_leer on public.enc_perfiles for select to authenticated
  using (id = auth.uid() or public.enc_es_supervisor());
drop policy if exists enc_perfiles_sup on public.enc_perfiles;
create policy enc_perfiles_sup on public.enc_perfiles for update to authenticated
  using (public.enc_es_supervisor()) with check (public.enc_es_supervisor());

drop policy if exists enc_instr_leer on public.enc_instrumento;
create policy enc_instr_leer on public.enc_instrumento for select to authenticated using (public.enc_es_activo());
drop policy if exists enc_instr_sup on public.enc_instrumento;
create policy enc_instr_sup on public.enc_instrumento for all to authenticated
  using (public.enc_es_supervisor()) with check (public.enc_es_supervisor());

drop policy if exists enc_casos_leer on public.enc_casos;
create policy enc_casos_leer on public.enc_casos for select to authenticated
  using (asignado_a = auth.uid() or public.enc_es_supervisor());
drop policy if exists enc_casos_sup on public.enc_casos;
create policy enc_casos_sup on public.enc_casos for all to authenticated
  using (public.enc_es_supervisor()) with check (public.enc_es_supervisor());

drop policy if exists enc_llamadas_leer on public.enc_llamadas;
create policy enc_llamadas_leer on public.enc_llamadas for select to authenticated
  using (encuestador = auth.uid() or public.enc_es_supervisor());

drop policy if exists enc_resp_leer on public.enc_respuestas;
create policy enc_resp_leer on public.enc_respuestas for select to authenticated
  using (encuestador = auth.uid() or public.enc_es_supervisor());
drop policy if exists enc_resp_guardar on public.enc_respuestas;
create policy enc_resp_guardar on public.enc_respuestas for insert to authenticated
  with check (exists(select 1 from public.enc_casos c where c.id = caso_id and c.asignado_a = auth.uid()));
drop policy if exists enc_resp_editar on public.enc_respuestas;
create policy enc_resp_editar on public.enc_respuestas for update to authenticated
  using ((encuestador = auth.uid() and not completada) or public.enc_es_supervisor());

-- Permisos de ejecución de funciones
revoke execute on function public.enc_url_grabacion(text) from anon, public;
revoke execute on function public.enc_cargar_casos(jsonb) from anon, public;
revoke execute on function public.enc_siguiente_caso() from anon, public;
revoke execute on function public.enc_abrir_llamada(uuid,text,text,text) from anon, public;
revoke execute on function public.enc_evento_llamada(uuid,text,text) from anon, public;
revoke execute on function public.enc_cerrar_llamada(uuid,text,text,timestamptz,jsonb,boolean,boolean,text) from anon, public;
grant execute on function public.enc_url_grabacion(text) to authenticated;
grant execute on function public.enc_cargar_casos(jsonb) to authenticated;
grant execute on function public.enc_siguiente_caso() to authenticated;
grant execute on function public.enc_abrir_llamada(uuid,text,text,text) to authenticated;
grant execute on function public.enc_evento_llamada(uuid,text,text) to authenticated;
grant execute on function public.enc_cerrar_llamada(uuid,text,text,timestamptz,jsonb,boolean,boolean,text) to authenticated;

-- Vista de avance (respeta RLS del que consulta)
create or replace view public.enc_avance with (security_invoker = true) as
select p.id as encuestador, coalesce(p.nombre, p.correo) as nombre,
       count(l.*) as llamadas,
       count(l.*) filter (where l.contestada is not null) as contestadas,
       count(l.*) filter (where l.resultado = 'efectiva') as efectivas,
       count(l.*) filter (where (l.inicio at time zone 'America/Bogota')::date = (now() at time zone 'America/Bogota')::date) as llamadas_hoy,
       count(l.*) filter (where l.resultado = 'efectiva' and (l.inicio at time zone 'America/Bogota')::date = (now() at time zone 'America/Bogota')::date) as efectivas_hoy,
       coalesce(sum(l.duracion_seg),0) as segundos_hablados
  from public.enc_perfiles p left join public.enc_llamadas l on l.encuestador = p.id
 group by p.id, p.nombre, p.correo;

-- Cierre de permisos adicionales
revoke all on public.enc_config_privada from anon, authenticated;
revoke all on public.enc_avance from anon;
revoke all on public.enc_perfiles, public.enc_casos, public.enc_llamadas, public.enc_respuestas, public.enc_instrumento from anon;
create index if not exists enc_llamadas_encuestador on public.enc_llamadas(encuestador);
create index if not exists enc_respuestas_llamada on public.enc_respuestas(llamada_id);
create index if not exists enc_respuestas_encuestador on public.enc_respuestas(encuestador);

-- Permisos de tabla (algunos proyectos no los dan por defecto al rol authenticated; RLS sigue filtrando)
grant usage on schema public to authenticated;
grant select, update on public.enc_perfiles to authenticated;
grant select, insert, update on public.enc_instrumento to authenticated;
grant select, insert, update, delete on public.enc_casos to authenticated;
grant select on public.enc_llamadas to authenticated;
grant select, insert, update on public.enc_respuestas to authenticated;
grant select on public.enc_avance to authenticated;
grant execute on function public.enc_es_supervisor() to authenticated;
grant execute on function public.enc_es_activo() to authenticated;

-- =====================================================================
-- Asignación por municipio con meta (cuota) por encuestador
-- y protección de los datos originales de la base
-- =====================================================================
alter table public.enc_casos add column if not exists municipio text not null default 'Sin reporte';
alter table public.enc_casos add column if not exists prioridad int;
create index if not exists enc_casos_municipio on public.enc_casos(municipio, asignado_a, estado);
alter table public.enc_perfiles add column if not exists telefono text;
alter table public.enc_perfiles add column if not exists documento text;

create table if not exists public.enc_asignaciones (
  id            bigint generated always as identity primary key,
  encuestador   uuid not null references public.enc_perfiles(id),
  municipio     text not null,
  meta          int  not null check (meta > 0),
  activa        boolean not null default true,
  creada        timestamptz not null default now(),
  cerrada       timestamptz,
  motivo_cierre text
);
create unique index if not exists enc_asig_una_activa on public.enc_asignaciones(encuestador, municipio) where activa;
alter table public.enc_asignaciones enable row level security;
drop policy if exists enc_asig_leer on public.enc_asignaciones;
create policy enc_asig_leer on public.enc_asignaciones for select to authenticated
  using (encuestador = auth.uid() or public.enc_es_supervisor());
revoke all on public.enc_asignaciones from anon;
grant select on public.enc_asignaciones to authenticated;

-- Efectivas logradas por un encuestador en un municipio
create or replace function public.enc_efectivas(p_encuestador uuid, p_municipio text) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from enc_casos where asignado_a = p_encuestador and municipio = p_municipio and estado = 'efectiva';
$$;

-- Asignar (o ampliar) un municipio a un encuestador con su meta.
-- p_casos: cuántos casos libres entregarle (null = todos los libres del municipio).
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
                 where municipio = p_municipio and asignado_a is null and estado = 'pendiente'
                 order by prioridad nulls last, id
                 limit coalesce(p_casos, 2147483647)
                 for update skip locked);
  get diagnostics n = row_count;
  return n;
end $$;

-- Cerrar una asignación: la cierra el supervisor o el propio encuestador. NUNCA se cierra sola:
-- al cumplir la meta solo aparece un aviso (se puede seguir y exceder la cuota).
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
   where asignado_a = a.encuestador and municipio = a.municipio and estado = 'pendiente' and intentos = 0;
  get diagnostics n = row_count;
  return n;
end $$;

-- Nadie puede cambiar los datos originales de un caso ni borrarlo
create or replace function public.enc_proteger_caso() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'Los casos no se pueden borrar (base protegida).'; end if;
  if new.id is distinct from old.id or new.telefono is distinct from old.telefono or new.telefono2 is distinct from old.telefono2
     or new.nombre is distinct from old.nombre or new.municipio is distinct from old.municipio or new.datos is distinct from old.datos
     or new.prioridad is distinct from old.prioridad then
    raise exception 'Los datos originales del caso % no se pueden modificar (base protegida).', old.id;
  end if;
  return new;
end $$;
drop trigger if exists enc_casos_proteger on public.enc_casos;
create trigger enc_casos_proteger before update or delete on public.enc_casos
  for each row execute function public.enc_proteger_caso();
revoke delete on public.enc_casos from authenticated;

-- La carga ya no sobrescribe casos existentes: solo agrega los nuevos
create or replace function public.enc_cargar_casos(p_casos jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not enc_es_supervisor() then raise exception 'solo supervisores'; end if;
  insert into enc_casos(id, telefono, telefono2, nombre, municipio, prioridad, datos, asignado_a)
  select x->>'id', x->>'telefono', nullif(x->>'telefono2',''), nullif(x->>'nombre',''),
         coalesce(nullif(trim(x->>'municipio'),''), 'Sin reporte'), nullif(x->>'prioridad','')::int,
         coalesce(x->'datos','{}'::jsonb),
         (select p.id from enc_perfiles p where lower(p.correo) = lower(nullif(x->>'asignado','')))
    from jsonb_array_elements(p_casos) x
   where coalesce(x->>'id','') <> '' and coalesce(x->>'telefono','') <> ''
  on conflict (id) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- Siguiente caso: solo de los municipios que el encuestador tiene activos
create or replace function public.enc_siguiente_caso() returns public.enc_casos
language plpgsql security definer set search_path = public as $$
declare c enc_casos;
begin
  if not enc_es_activo() then raise exception 'usuario no autorizado'; end if;
  select k.* into c from enc_casos k
   where k.asignado_a = auth.uid()
     and exists(select 1 from enc_asignaciones a where a.encuestador = k.asignado_a and a.municipio = k.municipio and a.activa)
     and (k.estado = 'rellamar' and coalesce(k.rellamar_en, now()) <= now()
          or k.estado in ('pendiente','no_contesta','ocupado','buzon') and coalesce(k.rellamar_en, now()) <= now()
          or k.estado = 'fuera_de_servicio' and k.rellamar_en <= now())
     and k.intentos < 6
   order by (k.estado='rellamar') desc, k.intentos, k.prioridad nulls last, k.ultima_llamada nulls first, k.id
   limit 1 for update skip locked;
  return c;
end $$;

-- Abrir llamada: el caso debe pertenecer a un municipio activo del encuestador
create or replace function public.enc_abrir_llamada(p_id uuid, p_caso text, p_telefono text, p_archivo text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not enc_es_supervisor() and not exists(
       select 1 from enc_casos k join enc_asignaciones a on a.encuestador = k.asignado_a and a.municipio = k.municipio and a.activa
        where k.id = p_caso and k.asignado_a = auth.uid()) then
    raise exception 'Este caso no está en sus municipios activos .';
  end if;
  insert into enc_llamadas(id, caso_id, encuestador, telefono, archivo) values (p_id, p_caso, auth.uid(), p_telefono, p_archivo);
  update enc_casos set estado = 'en_curso', intentos = intentos + 1, ultima_llamada = now(), actualizado = now() where id = p_caso;
end $$;

-- Agregar miembro con datos del encuestador
drop function if exists public.enc_agregar_miembro(text,text,text);
create or replace function public.enc_agregar_miembro(p_correo text, p_rol text default 'encuestador', p_nombre text default null,
  p_telefono text default null, p_documento text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare u uuid;
begin
  if not enc_es_supervisor() then raise exception 'solo supervisores'; end if;
  select id into u from auth.users where lower(email) = lower(trim(p_correo));
  if u is null then raise exception 'No existe un usuario con ese correo. Créelo primero en Supabase > Authentication > Users.'; end if;
  insert into enc_perfiles(id, correo, nombre, rol, telefono, documento)
  values (u, lower(trim(p_correo)), coalesce(p_nombre, split_part(p_correo,'@',1)), p_rol, p_telefono, p_documento)
  on conflict (id) do update set activo = true, rol = excluded.rol,
     nombre = coalesce(excluded.nombre, enc_perfiles.nombre), telefono = coalesce(excluded.telefono, enc_perfiles.telefono),
     documento = coalesce(excluded.documento, enc_perfiles.documento);
  return u;
end $$;

-- Avance por asignación (respeta RLS: el encuestador ve las suyas, el supervisor todas)
create or replace view public.enc_asignaciones_avance with (security_invoker = true) as
select a.id, a.encuestador, coalesce(p.nombre, p.correo) as nombre_encuestador, a.municipio, a.meta, a.activa,
       a.creada, a.cerrada, a.motivo_cierre,
       public.enc_efectivas(a.encuestador, a.municipio) as efectivas,
       (select count(*) from public.enc_casos k where k.asignado_a = a.encuestador and k.municipio = a.municipio)::int as casos,
       (select count(*) from public.enc_casos k where k.asignado_a = a.encuestador and k.municipio = a.municipio and k.estado = 'pendiente')::int as sin_llamar
  from public.enc_asignaciones a join public.enc_perfiles p on p.id = a.encuestador;

-- Resumen por municipio (para el supervisor)
create or replace view public.enc_municipios_resumen with (security_invoker = true) as
select municipio,
       count(*)::int as casos,
       count(*) filter (where asignado_a is null and estado = 'pendiente')::int as libres,
       count(*) filter (where asignado_a is not null)::int as asignados,
       count(*) filter (where estado <> 'pendiente')::int as llamados,
       count(*) filter (where estado = 'efectiva')::int as efectivas
  from public.enc_casos group by municipio;

revoke all on public.enc_asignaciones_avance, public.enc_municipios_resumen from anon;
grant select on public.enc_asignaciones_avance, public.enc_municipios_resumen to authenticated;
revoke execute on function public.enc_asignar_municipio(uuid,text,int,int) from anon, public;
revoke execute on function public.enc_cerrar_asignacion(bigint,text) from anon, public;
revoke execute on function public.enc_efectivas(uuid,text) from anon, public;
revoke execute on function public.enc_agregar_miembro(text,text,text,text,text) from anon, public;
grant execute on function public.enc_asignar_municipio(uuid,text,int,int) to authenticated;
grant execute on function public.enc_cerrar_asignacion(bigint,text) to authenticated;
grant execute on function public.enc_efectivas(uuid,text) to authenticated;
grant execute on function public.enc_agregar_miembro(text,text,text,text,text) to authenticated;

-- Cuotas proporcionales por municipio (800 efectivas según población DANE 2025, base Censo 2018)
create table if not exists public.enc_cuotas (
  municipio  text primary key,
  poblacion  int not null,
  porcentaje numeric(5,2) not null,
  cuota      int not null,
  fuente     text not null default 'DANE, proyecciones de población 2025 (base Censo 2018)'
);
alter table public.enc_cuotas enable row level security;
drop policy if exists enc_cuotas_leer on public.enc_cuotas;
create policy enc_cuotas_leer on public.enc_cuotas for select to authenticated using (public.enc_es_activo());
drop policy if exists enc_cuotas_sup on public.enc_cuotas;
create policy enc_cuotas_sup on public.enc_cuotas for update to authenticated using (public.enc_es_supervisor()) with check (public.enc_es_supervisor());
revoke all on public.enc_cuotas from anon;
grant select, update on public.enc_cuotas to authenticated;
insert into public.enc_cuotas(municipio, poblacion, porcentaje, cuota) values
('Rionegro',154192,18.98,152),
('Marinilla',74390,9.15,73),
('La Ceja',73275,9.02,72),
('Carmen de Viboral',69588,8.56,69),
('Guarne',65173,8.02,64),
('El Santuario',39984,4.92,39),
('Sonsón',35980,4.43,35),
('El Retiro',27218,3.35,27),
('San Vicente Ferrer',24776,3.05,24),
('San Roque',24555,3.02,24),
('La Unión',24057,2.96,24),
('El Peñol',23827,2.93,24),
('Abejorral',21147,2.6,21),
('Puerto Triunfo',20173,2.48,20),
('San Rafael',17411,2.14,17),
('San Carlos',16938,2.08,17),
('Cocorná',16089,1.98,16),
('San Luis',14447,1.78,14),
('Santo Domingo',13488,1.66,13),
('Nariño',11000,1.35,11),
('Granada',10511,1.29,10),
('Guatapé',9695,1.19,10),
('Argelia',8215,1.01,8),
('San Francisco',6058,0.75,6),
('Alejandría',5285,0.65,5),
('Concepción',5112,0.63,5)
on conflict (municipio) do nothing;

-- Control de calidad (migración encuestas_revision_calidad): separado de enc_respuestas, nunca las modifica.
create table if not exists public.enc_revisiones (
  llamada_id uuid primary key references public.enc_llamadas(id),
  veredicto  text not null check (veredicto in ('coincide','no_coincide','parcial')),
  nota       text,
  revisor    uuid not null default auth.uid() references public.enc_perfiles(id),
  revisado   timestamptz not null default now()
);
alter table public.enc_revisiones enable row level security;
drop policy if exists enc_revisiones_sup on public.enc_revisiones;
create policy enc_revisiones_sup on public.enc_revisiones for all to authenticated
  using (public.enc_es_supervisor()) with check (public.enc_es_supervisor());
revoke all on public.enc_revisiones from anon;
grant select, insert, update on public.enc_revisiones to authenticated;
