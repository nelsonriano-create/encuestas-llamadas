// Función de servidor: el supervisor de encuestas crea, desactiva, reactiva y restablece encuestadores.
// La clave de administración (SUPABASE_SERVICE_ROLE_KEY) la pone Supabase en el servidor; nunca llega al navegador.
// verify_jwt está apagado porque la función valida la sesión ella misma (auth.getUser + supervisor activo).
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const resp = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const error = (mensaje: string, status = 400) => resp({ error: mensaje }, status);

// Contraseña temporal fácil de dictar: 3 bloques de 4, sin letras o números que se confundan.
function claveTemporal(): string {
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = new Uint32Array(12);
  crypto.getRandomValues(b);
  const t = [...b].map((x) => abc[x % abc.length]).join("");
  return `${t.slice(0, 4)}-${t.slice(4, 8)}-${t.slice(8)}`.replace(/^./, (c) => c.toUpperCase()) + "7";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return error("Método no permitido", 405);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 1. Quién llama: solo un supervisor activo de encuestas.
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) return error("Sesión no válida. Vuelva a entrar.", 401);
  const { data: quien } = await admin.auth.getUser(jwt);
  if (!quien?.user) return error("Sesión no válida. Vuelva a entrar.", 401);
  const { data: esSup } = await admin.rpc("enc_srv_es_supervisor", { p_uid: quien.user.id });
  if (!esSup) return error("Solo un supervisor activo de encuestas puede hacer esto.", 403);

  let b: Record<string, string> = {};
  try { b = await req.json(); } catch { return error("Solicitud inválida"); }

  const perfilDe = async (id: string) =>
    (await admin.from("enc_perfiles").select("id,correo,nombre,rol,activo,sip_usuario,creado_por_app").eq("id", id).maybeSingle()).data;

  if (b.accion === "crear") {
    const correo = String(b.correo || "").trim().toLowerCase();
    const nombre = String(b.nombre || "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(correo)) return error("Escriba un correo válido.");
    if (!nombre) return error("Escriba el nombre completo.");
    const { data: est } = await admin.rpc("enc_srv_estado_correo", { p_correo: correo });
    if (est?.en_encuestas) return error("Ese correo ya está en el equipo de encuestas.");
    if (est?.uid) return error("Ese correo ya tiene cuenta en otra aplicación de Pacífico (por ejemplo Nisaba). No cambié su contraseña ni sus permisos. Use otro correo para el encuestador.");
    if (est?.invitacion_nisaba || est?.admin_plataforma) return error("Ese correo tiene una invitación o un permiso pendiente en Nisaba. Para no darle acceso a la contabilidad, use otro correo.");
    // Antes de crear nada, confirmar que queda una cuenta de llamadas libre.
    const { data: ocupadas } = await admin.from("enc_perfiles").select("sip_usuario").not("sip_usuario", "is", null);
    if ((ocupadas || []).length >= 6) return error("No quedan cuentas de llamadas libres (enc1 a enc6). Desactive a alguien para liberar una.");

    const clave = claveTemporal();
    const { data: nuevo, error: e1 } = await admin.auth.admin.createUser({
      email: correo, password: clave, email_confirm: true,
      user_metadata: { nombre, debe_cambiar_clave: true, creado_por: "encuestas" },
    });
    if (e1 || !nuevo?.user) return error("No se pudo crear el usuario: " + (e1?.message || "error desconocido"));
    const uid = nuevo.user.id;
    const { error: e2 } = await admin.from("enc_perfiles").insert({
      id: uid, correo, nombre, rol: "encuestador", activo: true, creado_por_app: true,
      telefono: b.telefono || null, documento: b.documento || null,
    });
    if (e2) { await admin.rpc("enc_srv_deshacer_usuario", { p_uid: uid }); return error("No se pudo crear el perfil: " + e2.message); }
    const { data: sip } = await admin.rpc("enc_srv_asignar_sip", { p_uid: uid });
    if (!sip) {
      await admin.rpc("enc_srv_deshacer_usuario", { p_uid: uid });
      return error("No quedan cuentas de llamadas libres. No se creó el usuario.");
    }
    return resp({ ok: true, id: uid, correo, clave, sip });
  }

  if (!b.id) return error("Falta el usuario.");
  if (b.id === quien.user.id) return error("Esta acción no se puede hacer sobre su propio usuario.");
  const p = await perfilDe(b.id);
  if (!p) return error("Ese usuario no está en el equipo de encuestas.");

  if (b.accion === "desactivar") {
    await admin.from("enc_perfiles").update({ activo: false }).eq("id", p.id);
    await admin.rpc("enc_srv_liberar_sip", { p_uid: p.id });
    // Solo se bloquea el ingreso si la cuenta la creó esta app (no se toca a usuarios de Nisaba).
    if (p.creado_por_app) await admin.auth.admin.updateUserById(p.id, { ban_duration: "876000h" });
    return resp({ ok: true });
  }

  if (b.accion === "reactivar") {
    if (p.creado_por_app) await admin.auth.admin.updateUserById(p.id, { ban_duration: "none" });
    await admin.from("enc_perfiles").update({ activo: true }).eq("id", p.id);
    const { data: sip } = await admin.rpc("enc_srv_asignar_sip", { p_uid: p.id });
    return resp({ ok: true, sip, aviso: sip ? null : "Quedó activo, pero sin cuenta de llamadas: no hay ninguna libre." });
  }

  if (b.accion === "restablecer") {
    if (!p.creado_por_app) return error("Esta cuenta no la creó la app (puede usarse en Nisaba). Que la persona cambie su contraseña desde su propia sesión.");
    const clave = claveTemporal();
    const { data: u } = await admin.auth.admin.getUserById(p.id);
    const { error: e } = await admin.auth.admin.updateUserById(p.id, {
      password: clave, user_metadata: { ...(u?.user?.user_metadata || {}), debe_cambiar_clave: true },
    });
    if (e) return error("No se pudo restablecer: " + e.message);
    return resp({ ok: true, correo: p.correo, clave });
  }

  return error("Acción desconocida.");
});
