// ===== Función principal: pedir CAE a ARCA para un comprobante =====
// v31-vercel — fix: usa arcaEnv enviado por el frontend (por empresa)

const { loginCms } = require('./lib/wsaa');
const { ultimoAutorizado, solicitarCAE } = require('./lib/wsfev1');

const SB_URL = process.env.SUPABASE_URL || 'https://qbsvsyhfjcjohttleeog.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;

function sbHeaders() {
  return {
    apikey: SB_KEY,
    Authorization: `Bearer ${SB_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };
}

async function sbGet(table, query) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?${query}`, { headers: sbHeaders() });
  if (!res.ok) throw new Error(`Supabase GET ${table}: ${await res.text()}`);
  return res.json();
}

async function sbUpsertToken(row) {
  await fetch(`${SB_URL}/rest/v1/arca_tokens?empresa_id=eq.${row.empresa_id}&service=eq.${encodeURIComponent(row.service)}`, {
    method: 'DELETE', headers: sbHeaders()
  });
  const res = await fetch(`${SB_URL}/rest/v1/arca_tokens`, {
    method: 'POST', headers: sbHeaders(), body: JSON.stringify(row)
  });
  if (!res.ok) throw new Error(`Supabase INSERT arca_tokens: ${await res.text()}`);
  return res.json();
}

function getEmpresaCreds(empresaId, env) {
  let cert, key;
  if (env === 'homologacion') {
    // Para homologación: busca primero certs específicos HOMO, si no hay usa los de producción
    cert = process.env[`ARCA_CERT_HOMO_${empresaId}`] || process.env[`ARCA_CERT_${empresaId}`];
    key  = process.env[`ARCA_KEY_HOMO_${empresaId}`]  || process.env[`ARCA_KEY_${empresaId}`];
  } else {
    cert = process.env[`ARCA_CERT_${empresaId}`];
    key  = process.env[`ARCA_KEY_${empresaId}`];
  }
  if (!cert || !key) {
    throw new Error(
      `No hay certificado/clave configurados para la empresa ${empresaId} ` +
      `(faltan las variables de entorno ARCA_CERT_${empresaId} / ARCA_KEY_${empresaId} en Vercel).`
    );
  }
  return { cert, key };
}

async function getAuth(empresaId, env) {
  // Clave de caché separada por ambiente para evitar mezclar tokens
  const serviceKey = `wsfe-${env}`;
  const cached = await sbGet('arca_tokens', `empresa_id=eq.${empresaId}&service=eq.${serviceKey}&order=created_at.desc&limit=1`);
  if (cached.length) {
    const exp = new Date(cached[0].expiration_time);
    if (exp.getTime() - Date.now() > 5 * 60 * 1000) {
      return { token: cached[0].token, sign: cached[0].sign };
    }
  }
  const { cert, key } = getEmpresaCreds(empresaId, env);
  const { token, sign, expirationTime } = await loginCms({ service: 'wsfe', certPem: cert, keyPem: key, env });
  await sbUpsertToken({ empresa_id: empresaId, service: serviceKey, token, sign, expiration_time: expirationTime });
  return { token, sign };
}

const FUNCTION_VERSION = 'v31-vercel';
console.log('[FADISC] arca-facturar cargado', FUNCTION_VERSION);

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-fadisc-token',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

// Verifica que el request venga de una sesión válida de FADISC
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
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Método no permitido' }); return;
  }

  try {
    await verificarSesion(req);

    const input = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const {
      arcaEnv: inputArcaEnv,   // <- NUEVO: el frontend envía el ambiente por empresa
      empresaId, ptoVta, cbteTipo, docTipo, docNro, impTotal,
      condicionIVAReceptorId, concepto, fecha,
      fchServDesde, fchServHasta, fchVtoPago,
      cbteAsoc, periodoAsoc,
      fceCbu, fceAliasCbu
    } = input;

    // El ambiente lo determina el frontend (configuración por empresa).
    // Si no viene en el request, se cae al env var de Vercel, y si tampoco está, produccion.
    const ARCA_ENV = (inputArcaEnv === 'homologacion' || inputArcaEnv === 'produccion')
      ? inputArcaEnv
      : (process.env.ARCA_ENV || 'produccion');

    console.log(`[FADISC] arca-facturar ${FUNCTION_VERSION} | empresa=${empresaId} | env=${ARCA_ENV} (req=${inputArcaEnv || 'no enviado'})`);

    if (!empresaId) throw new Error('Falta empresaId');
    if (!ptoVta)    throw new Error('Falta ptoVta');
    if (!cbteTipo)  throw new Error('Falta cbteTipo');
    if (impTotal === undefined || impTotal === null) throw new Error('Falta impTotal');

    const empresas = await sbGet('empresas', `id=eq.${empresaId}&select=cuit,nombre`);
    if (!empresas.length || !empresas[0].cuit) {
      throw new Error('No se encontró el CUIT de la empresa en la base de datos');
    }
    const cuit = empresas[0].cuit.replace(/[^0-9]/g, '');

    const { token, sign } = await getAuth(empresaId, ARCA_ENV);
    const proximoNro = (await ultimoAutorizado({ env: ARCA_ENV, token, sign, cuit, ptoVta, cbteTipo })) + 1;

    let fechaFmt;
    if (fecha) {
      fechaFmt = fecha.replace(/-/g, '');
    } else {
      const hoy = new Date();
      fechaFmt = hoy.getFullYear().toString() +
        String(hoy.getMonth() + 1).padStart(2, '0') +
        String(hoy.getDate()).padStart(2, '0');
    }

    const esFCE = [211, 212, 213, 201, 202, 203, 206, 207, 208].includes(Number(cbteTipo));
    if (esFCE) {
      const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
      const compFecha = new Date(
        parseInt(fechaFmt.slice(0, 4)),
        parseInt(fechaFmt.slice(4, 6)) - 1,
        parseInt(fechaFmt.slice(6, 8))
      );
      const diffDias = Math.round((compFecha - hoy) / 86400000);
      if (diffDias < -5 || diffDias > 1) {
        throw new Error(
          `Para FCE la fecha del comprobante debe estar entre 5 días atrás y mañana ` +
          `(ARCA rechaza fechas fuera de ese rango). Fecha enviada: ${fecha || fechaFmt}.`
        );
      }
    }

    const resultado = await solicitarCAE({
      env: ARCA_ENV, token, sign, cuit,
      datos: {
        ptoVta, cbteTipo,
        docTipo: docTipo || 99,
        docNro: docNro || 0,
        cbteNro: proximoNro,
        fecha: fechaFmt,
        impTotal: parseFloat(impTotal),
        condicionIVAReceptorId: condicionIVAReceptorId || 5,
        concepto: concepto || 2,
        fchServDesde: fchServDesde ? fchServDesde.replace(/-/g, '') : fechaFmt,
        fchServHasta: fchServHasta ? fchServHasta.replace(/-/g, '') : fechaFmt,
        fchVtoPago:   fchVtoPago   ? fchVtoPago.replace(/-/g, '')   : fechaFmt,
        cbteAsoc:    cbteAsoc    || null,
        periodoAsoc: periodoAsoc || null,
        fceCbu:      fceCbu      || null,
        fceAliasCbu: fceAliasCbu || null
      }
    });

    res.status(200).json({
      ok: true,
      version: FUNCTION_VERSION,
      cae: resultado.cae,
      caeFchVto: resultado.caeFchVto,
      cbteNro: proximoNro,
      ptoVta, cbteTipo,
      ambiente: ARCA_ENV,
      observaciones: resultado.observaciones
    });

  } catch (err) {
    console.error(`[FADISC] arca-facturar error:`, err.message);
    res.status(400).json({
      ok: false,
      version: FUNCTION_VERSION,
      error: err.message,
      debug_xml_request:  err.arcaXmlRequest  || null,
      debug_xml_response: err.arcaXmlResponse || null
    });
  }
};
