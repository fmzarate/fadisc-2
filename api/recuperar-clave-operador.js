// ===== Función: restablecer clave de operador y enviarla por email =====
// Requiere sesión iniciada (x-fadisc-token). Genera una clave temporal aleatoria,
// la guarda como clave de operador de la empresa y la envía SOLO al email
// que la empresa tiene cargado.

const crypto = require('crypto');

const SB_URL = process.env.SUPABASE_URL || 'https://qbsvsyhfjcjohttleeog.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-fadisc-token',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function sbHeaders(extra = {}) {
  return { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', ...extra };
}

async function verificarSesion(req) {
  const token = req.headers['x-fadisc-token'];
  if (!token) throw new Error('No autenticado. Recargá la página e iniciá sesión nuevamente.');
  const r = await fetch(`${SB_URL}/auth/v1/user`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` }
  });
  if (!r.ok) throw new Error('Sesión inválida o expirada. Recargá la página.');
}

function generarClaveTemporal() {
  // Sin caracteres ambiguos (0/O, 1/l/I)
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(10);
  let out = '';
  for (const b of bytes) out += abc[b % abc.length];
  return out;
}

module.exports = async (req, res) => {
  Object.entries(cors).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Método no permitido' }); return; }

  try {
    await verificarSesion(req);
    const input = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const empresaId = parseInt(input.empresaId, 10);
    if (!empresaId) throw new Error('Falta empresaId');
    if (!RESEND_API_KEY) throw new Error('El servicio de envío de email no está disponible. Contactá al administrador.');

    // Email de la empresa (único destino posible)
    const er = await fetch(`${SB_URL}/rest/v1/empresas?id=eq.${empresaId}&select=nombre,email`, { headers: sbHeaders() });
    if (!er.ok) throw new Error('No se pudo leer la empresa.');
    const empresas = await er.json();
    if (!empresas.length) throw new Error('Empresa no encontrada');
    const { nombre, email } = empresas[0];
    if (!email) throw new Error('La empresa no tiene email de recuperación configurado. Cargalo en Configuración → Acceso y Seguridad.');

    // Fila actual de configuración (para poder revertir si falla el envío)
    const cr = await fetch(`${SB_URL}/rest/v1/configuracion?empresa_id=eq.${empresaId}&select=id,clave_operador`, { headers: sbHeaders() });
    if (!cr.ok) throw new Error('No se pudo leer la configuración.');
    const filas = await cr.json();
    const fila = filas[0] || null;

    const nueva = generarClaveTemporal();

    // Guardar la clave temporal
    if (fila) {
      const u = await fetch(`${SB_URL}/rest/v1/configuracion?id=eq.${fila.id}&empresa_id=eq.${empresaId}`, {
        method: 'PATCH', headers: sbHeaders(), body: JSON.stringify({ clave_operador: nueva })
      });
      if (!u.ok) throw new Error('No se pudo guardar la clave temporal.');
    } else {
      const i = await fetch(`${SB_URL}/rest/v1/configuracion`, {
        method: 'POST', headers: sbHeaders({ Prefer: 'return=representation' }),
        body: JSON.stringify({ empresa_id: empresaId, clave_operador: nueva })
      });
      if (!i.ok) throw new Error('No se pudo guardar la clave temporal.');
    }

    // Enviar el email; si falla, se revierte para no dejar a nadie sin acceso
    let envioOk = false, envioErr = '';
    try {
      const emailRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: 'FADISC <no-reply@fadisc.com.ar>',
          to: [email],
          subject: 'Clave de operador temporal - FADISC',
          text: `Hola,\n\nSe restableció la clave de operador de ${nombre}.\n\nClave temporal: ${nueva}\n\nIngresá a Configuración → Acceso y Seguridad → Clave de operador y cambiala por una propia lo antes posible.\n\nSi no pediste este cambio, ingresá al sistema y cambiá la clave de operador y la clave de acceso de inmediato.\n\nSistema FADISC`
        })
      });
      envioOk = emailRes.ok;
      if (!envioOk) envioErr = (await emailRes.text()).slice(0, 200);
    } catch (e) { envioErr = e.message; }

    if (!envioOk) {
      if (fila) {
        await fetch(`${SB_URL}/rest/v1/configuracion?id=eq.${fila.id}&empresa_id=eq.${empresaId}`, {
          method: 'PATCH', headers: sbHeaders(), body: JSON.stringify({ clave_operador: fila.clave_operador })
        });
      } else {
        await fetch(`${SB_URL}/rest/v1/configuracion?empresa_id=eq.${empresaId}`, { method: 'DELETE', headers: sbHeaders() });
      }
      throw new Error('No se pudo enviar el email, por eso no se cambió la clave. ' + envioErr);
    }

    res.status(200).json({ ok: true, message: `Se envió una clave temporal a ${email}.` });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
};
