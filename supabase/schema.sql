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
                                  'rellamar','numero_errado','buzon','incompleta','fuera_de_muestra')),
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
declare l enc_llamadas;
begin
  select * into l from enc_llamadas where id = p_id and (encuestador = auth.uid() or enc_es_supervisor());
  if l.id is null then raise exception 'llamada no encontrada'; end if;
  if p_resultado = 'efectiva' and not coalesce(p_completada,false) then
    raise exception 'Una llamada efectiva requiere el formulario completo';
  end if;
  update enc_llamadas set resultado = p_resultado, notas = p_notas, fin = coalesce(fin, now()) where id = p_id;
  update enc_casos set estado = p_resultado,
         rellamar_en = case when p_resultado in ('rellamar','no_contesta','ocupado','buzon')
                            then coalesce(p_rellamar_en, now() + interval '2 hours') else null end,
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
  if p_archivo !~ '^[A-Za-z0-9_-]+\.mp3$' then raise exception 'archivo inválido'; end if;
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
