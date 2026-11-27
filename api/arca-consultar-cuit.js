// ===== Función: consultar datos de un CUIT en el Padrón oficial de ARCA =====
// Versión Vercel (migrada desde Netlify Functions)

const { loginCms } = require('./lib/wsaa');
const { consultarPersona } = require('./lib/padron');

const SB_URL = process.env.SUPABASE_URL || 'https://qbsvsyhfjcjohttleeog.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
const ARCA_ENV = process.env.ARCA_ENV || 'homologacion';
const SERVICE = 'ws_sr_constancia_inscripcion';

function sbHeaders() {
  return { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' };
}
async function sbGet(table, query) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?${query}`, { headers: sbHeaders() });
  if (!res.ok) throw new Error(`Supabase GET ${table}: ${await res.text()}`);
  return res.json();
}
async function sbUpsertToken(row) {
  await fetch(`${SB_URL}/rest/v1/arca_tokens?empresa_id=eq.${row.empresa_id}&service=eq.${row.service}`, { method: 'DELETE', headers: sbHeaders() });
  const res = await fetch(`${SB_URL}/rest/v1/arca_tokens`, { method: 'POST', headers: sbHeaders(), body: JSON.stringify(row) });
  if (!res.ok) throw new Error(`Supabase INSERT arca_tokens: ${await res.text()}`);
  return res.json();
}
function getEmpresaCreds(empresaId) {
  const cert = process.env[`ARCA_CERT_${empresaId}`];
  const key = process.env[`ARCA_KEY_${empresaId}`];
  if (!cert || !key) throw new Error(`No hay certificado configurado para la empresa ${empresaId}.`);
  return { cert, key };
}
async function getAuth(empresaId) {
  const cached = await sbGet('arca_tokens', `empresa_id=eq.${empresaId}&service=eq.${SERVICE}&order=created_at.desc&limit=1`);
  if (cached.length) {
    const exp = new Date(cached[0].expiration_time);
    if (exp.getTime() - Date.now() > 5 * 60 * 1000) return { token: cached[0].token, sign: cached[0].sign };
  }
  const { cert, key } = getEmpresaCreds(empresaId);
  const { token, sign, expirationTime } = await loginCms({ service: SERVICE, certPem: cert, keyPem: key, env: ARCA_ENV });
  await sbUpsertToken({ empresa_id: empresaId, service: SERVICE, token, sign, expiration_time: expirationTime });
  return { token, sign };
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-fadisc-token',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

async function verificarSesion(req) {
  const token = req.headers['x-fadisc-token'];
  if (!token) throw new Error('No autenticado. Recargá la página e iniciá sesión nuevamente.');
  const r = await fetch(`${SB_URL}/auth/v1/user`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` }
  });
  if (!r.ok) throw new Error('Sesión inválida o expirada. Recargá la página.');
}

module.exports = async (req, res) => {
  Object.entries(cors).forEach(([k, v]) => res.setHeader(k, v));

  if (req.method === 'OPTIONS') { res.status(200).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Método no permitido' }); return; }

  try {
    await verificarSesion(req);

    const input = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { empresaId, cuit } = input;
    if (!empresaId) throw new Error('Falta empresaId');
    if (!cuit) throw new Error('Falta el CUIT a consultar');
    const cuitLimpio = String(cuit).replace(/[^0-9]/g, '');
    if (cuitLimpio.length !== 11) throw new Error('El CUIT debe tener 11 dígitos');

    const empresas = await sbGet('empresas', `id=eq.${empresaId}&select=cuit`);
    if (!empresas.length || !empresas[0].cuit) throw new Error('No se encontró el CUIT de la empresa');
    const cuitEmpresa = empresas[0].cuit.replace(/[^0-9]/g, '');

    const { token, sign } = await getAuth(empresaId);
    const persona = await consultarPersona({ env: ARCA_ENV, token, sign, cuitRepresentada: cuitEmpresa, cuitConsultado: cuitLimpio });

    res.status(200).json({ ok: true, ...persona });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
};
