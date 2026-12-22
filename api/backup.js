// ===== FADISC – Endpoint de Backup =====
// Exporta tablas críticas y las envía por email vía Resend
// Auth: x-fadisc-token (usuario logueado) OR x-backup-secret (tarea programada)

const SB_URL = process.env.SUPABASE_URL || 'https://qbsvsyhfjcjohttleeog.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const BACKUP_SECRET = process.env.BACKUP_SECRET;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-fadisc-token, x-backup-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function sbHeaders() {
  return {
    apikey: SB_KEY,
    Authorization: `Bearer ${SB_KEY}`,
    'Content-Type': 'application/json'
  };
}

async function sbGetAll(tabla, filtro = '') {
  const url = `${SB_URL}/rest/v1/${tabla}?${filtro}&limit=10000`;
  const res = await fetch(url, { headers: sbHeaders() });
  if (!res.ok) throw new Error(`Error leyendo ${tabla}: ${await res.text()}`);
  return res.json();
}

// Verifica sesión con token de usuario (Supabase JWT)
async function verificarToken(token) {
  const r = await fetch(`${SB_URL}/auth/v1/user`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` }
  });
  if (!r.ok) throw new Error('Sesión inválida o expirada.');
  const data = await r.json();
  return data.user_metadata?.empresa_id || null;
}

// Exporta todas las tablas de una empresa
async function exportarEmpresa(empresaId) {
  const TABLAS = [
    { name: 'comprobantes',    filtro: `empresa_id=eq.${empresaId}&order=fecha.desc` },
    { name: 'aranceles',       filtro: `empresa_id=eq.${empresaId}` },
    { name: 'clientes',        filtro: `empresa_id=eq.${empresaId}` },
    { name: 'concurrentes',    filtro: `empresa_id=eq.${empresaId}` },
    { name: 'operadores',      filtro: `empresa_id=eq.${empresaId}&select=id,empresa_id,nombre,email,rol,created_at` }, // excluye clave
    { name: 'prestaciones',    filtro: `empresa_id=eq.${empresaId}` },
    { name: 'configuracion',   filtro: `empresa_id=eq.${empresaId}` },
    { name: 'conciliaciones',  filtro: `empresa_id=eq.${empresaId}&order=fecha.desc` },
  ];

  const backup = {
    exportado_en: new Date().toISOString(),
    empresa_id: empresaId,
    version: 'fadisc-v42',
    tablas: {}
  };

  const resumen = [];
  for (const { name, filtro } of TABLAS) {
    try {
      let rows = await sbGetAll(name, filtro);
      if (name === 'configuracion') rows = rows.map(({ clave_operador, ...resto }) => resto); // nunca exportar claves
      backup.tablas[name] = rows;
      resumen.push(`${name}: ${rows.length} registros`);
    } catch (e) {
      backup.tablas[name] = [];
      resumen.push(`${name}: error (${e.message})`);
    }
  }

  return { backup, resumen };
}

// Envía el backup por email vía Resend
async function enviarBackupEmail(empresa, backup, resumen) {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY no configurada en Vercel.');
  if (!empresa.email) throw new Error(`La empresa "${empresa.nombre}" no tiene email configurado.`);

  const fecha = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Cordoba' });
  const nombreArchivo = `fadisc_backup_empresa${empresa.id}_${new Date().toISOString().slice(0, 10)}.json`;
  const contenidoJson = JSON.stringify(backup, null, 2);
  const contenidoBase64 = Buffer.from(contenidoJson, 'utf-8').toString('base64');

  const totalRegistros = Object.values(backup.tablas).reduce((acc, rows) => acc + (rows?.length || 0), 0);

  const emailRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: 'FADISC Backup <no-reply@fadisc.com.ar>',
      to: [empresa.email],
      subject: `Backup FADISC – ${empresa.nombre} – ${new Date().toISOString().slice(0, 10)}`,
      text: [
        `Backup automático de FADISC`,
        `Empresa: ${empresa.nombre} (ID: ${empresa.id})`,
        `Fecha: ${fecha}`,
        `Total de registros exportados: ${totalRegistros}`,
        ``,
        `Detalle por tabla:`,
        ...resumen.map(r => `  • ${r}`),
        ``,
        `El archivo JSON adjunto contiene todos los datos del sistema.`,
        `Guardarlo en un lugar seguro.`,
        ``,
        `Sistema FADISC`
      ].join('\n'),
      attachments: [
        {
          filename: nombreArchivo,
          content: contenidoBase64,
          type: 'application/json'
        }
      ]
    })
  });

  if (!emailRes.ok) {
    const err = await emailRes.text();
    throw new Error(`Error al enviar email: ${err.slice(0, 300)}`);
  }

  return { destinatario: empresa.email, archivo: nombreArchivo, registros: totalRegistros };
}

module.exports = async (req, res) => {
  Object.entries(cors).forEach(([k, v]) => res.setHeader(k, v));

  if (req.method === 'OPTIONS') { res.status(200).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Método no permitido' }); return; }

  try {
    const input = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});

    // --- Autenticación ---
    let empresasABackupear = []; // lista de empresa_id a procesar

    const userToken = req.headers['x-fadisc-token'];
    const backupSecret = req.headers['x-backup-secret'];

    if (backupSecret) {
      // Modo tarea programada: verifica secret
      if (!BACKUP_SECRET) throw new Error('BACKUP_SECRET no configurado en Vercel. Agregalo en las variables de entorno.');
      if (backupSecret !== BACKUP_SECRET) throw new Error('Secret de backup inválido.');

      // Respalda TODAS las empresas con email configurado
      const todasLasEmpresas = await sbGetAll('empresas', 'select=id,nombre,email&email=not.is.null&email=neq.');
      empresasABackupear = todasLasEmpresas.filter(e => e.email && e.email.trim());

    } else if (userToken) {
      // Modo usuario: verifica JWT y obtiene su empresa
      const empresaId = await verificarToken(userToken);
      if (!empresaId) throw new Error('No se pudo determinar la empresa del usuario.');

      const empresas = await sbGetAll('empresas', `id=eq.${empresaId}&select=id,nombre,email`);
      if (!empresas.length) throw new Error('Empresa no encontrada.');
      empresasABackupear = empresas;

    } else {
      res.status(401).json({ ok: false, error: 'No autenticado. Se requiere x-fadisc-token o x-backup-secret.' });
      return;
    }

    if (!empresasABackupear.length) {
      return res.status(400).json({ ok: false, error: 'No hay empresas con email configurado para respaldar.' });
    }

    // --- Procesar cada empresa ---
    const resultados = [];
    for (const empresa of empresasABackupear) {
      try {
        console.log(`[FADISC] backup | empresa=${empresa.id} (${empresa.nombre})`);
        const { backup, resumen } = await exportarEmpresa(empresa.id);
        const { destinatario, archivo, registros } = await enviarBackupEmail(empresa, backup, resumen);
        resultados.push({ empresa: empresa.nombre, ok: true, destinatario, archivo, registros });
      } catch (e) {
        console.error(`[FADISC] backup error empresa ${empresa.id}:`, e.message);
        resultados.push({ empresa: empresa.nombre, ok: false, error: e.message });
      }
    }

    const exitos = resultados.filter(r => r.ok).length;
    res.status(200).json({
      ok: exitos > 0,
      message: `Backup completado: ${exitos}/${resultados.length} empresas respaldadas.`,
      resultados
    });

  } catch (err) {
    console.error('[FADISC] backup error:', err.message);
    res.status(400).json({ ok: false, error: err.message });
  }
};
