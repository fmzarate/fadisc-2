// ===== Función: recuperar clave de operador por email =====

const SB_URL = process.env.SUPABASE_URL || 'https://qbsvsyhfjcjohttleeog.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;

function sbHeaders() {
  return { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' };
}
async function sbGet(table, query) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?${query}`, { headers: sbHeaders() });
  if (!res.ok) throw new Error(`Supabase GET ${table}: ${await res.text()}`);
  return res.json();
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

module.exports = async (req, res) => {
  Object.entries(cors).forEach(([k, v]) => res.setHeader(k, v));

  if (req.method === 'OPTIONS') { res.status(200).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Método no permitido' }); return; }

  try {
    const input = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { empresaId } = input;
    if (!empresaId) throw new Error('Falta empresaId');

    // Buscar empresa y email de contacto
    const empresas = await sbGet('empresas', `id=eq.${empresaId}&select=nombre,email`);
    if (!empresas.length) throw new Error('Empresa no encontrada');
    const { nombre, email } = empresas[0];
    if (!email) throw new Error('La empresa no tiene email configurado');

    // Buscar operadores
    const operadores = await sbGet('operadores', `empresa_id=eq.${empresaId}&select=nombre,clave,email`);
    if (!operadores.length) throw new Error('No hay operadores configurados para esta empresa');

    if (!RESEND_API_KEY) {
      // Sin servicio de email configurado: no exponer contraseñas
      return res.status(503).json({
        ok: false,
        error: 'El servicio de recuperación de clave no está disponible. Contactá al administrador del sistema.'
      });
    }

    // Enviar email con Resend
    const destino = email;
    const cuerpo = operadores.map(o => `• ${o.nombre || 'Operador'}: ${o.clave}`).join('\n');

    const emailRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'FADISC <no-reply@fadisc.com.ar>',
        to: [destino],
        subject: 'Recuperación de clave - FADISC',
        text: `Hola,\n\nLas claves de acceso al sistema FADISC para ${nombre} son:\n\n${cuerpo}\n\nSi no solicitaste esta información, ignorá este email.\n\nSistema FADISC`
      })
    });

    if (!emailRes.ok) {
      const errText = await emailRes.text();
      throw new Error(`Error al enviar email: ${errText.slice(0, 300)}`);
    }

    res.status(200).json({ ok: true, message: `Se envió un email a ${destino} con las claves de acceso.` });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
};
