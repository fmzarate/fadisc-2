// ===== WSFEv1 (Web Service de Facturación Electrónica) de ARCA =====
// Con el Token+Sign que da WSAA, acá pedimos el CAE de cada comprobante.
// Usa el módulo https de Node.js en lugar de fetch() para mayor compatibilidad
// con los certificados SSL de AFIP/ARCA.

const https = require('https');
const { URL } = require('url');

const WSFE_URL = {
  homologacion: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx',
  produccion: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx'
};

function extractTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : null;
}
function extractAllTags(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1].trim());
  return out;
}

function httpsPost(urlStr, body, headers) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + (parsed.search || ''),
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': Buffer.byteLength(body)
      },
      rejectUnauthorized: false,
      ciphers: 'DEFAULT:@SECLEVEL=0',
      minVersion: 'TLSv1',
      timeout: 30000
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text: data }));
    });
    req.on('error', (err) => {
      console.error('[FADISC] WSFEv1 httpsPost error — host:', parsed.hostname, '| code:', err.code, '| msg:', err.message);
      reject(new Error(`HTTPS error ${err.code || ''}: ${err.message}`));
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('HTTPS timeout al conectar con ' + parsed.hostname));
    });
    req.write(body);
    req.end();
  });
}

async function soapCall({ env, soapAction, body }) {
  const url = WSFE_URL[env] || WSFE_URL.homologacion;
  const { status, text } = await httpsPost(url, body, {
    'Content-Type': 'text/xml;charset=UTF-8',
    'SOAPAction': soapAction
  });
  if (status < 200 || status >= 300) {
    throw new Error(`WSFEv1 HTTP ${status}: ${text.slice(0, 800)}`);
  }
  if (text.includes('soap:Fault') || text.includes('soapenv:Fault')) {
    const faultString = extractTag(text, 'faultstring') || text.slice(0, 800);
    throw new Error(`WSFEv1 Fault: ${faultString}`);
  }
  return text;
}

// Consulta el último comprobante autorizado para un punto de venta + tipo
async function ultimoAutorizado({ env, token, sign, cuit, ptoVta, cbteTipo }) {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/">
  <soapenv:Header/>
  <soapenv:Body>
    <ar:FECompUltimoAutorizado>
      <ar:Auth>
        <ar:Token>${token}</ar:Token>
        <ar:Sign>${sign}</ar:Sign>
        <ar:Cuit>${cuit}</ar:Cuit>
      </ar:Auth>
      <ar:PtoVta>${ptoVta}</ar:PtoVta>
      <ar:CbteTipo>${cbteTipo}</ar:CbteTipo>
    </ar:FECompUltimoAutorizado>
  </soapenv:Body>
</soapenv:Envelope>`;

  const text = await soapCall({ env, soapAction: 'http://ar.gov.afip.dif.FEV1/FECompUltimoAutorizado', body });
  const cbteNro = extractTag(text, 'CbteNro');
  if (cbteNro === null) throw new Error('No se pudo leer CbteNro. Respuesta: ' + text.slice(0, 800));
  return parseInt(cbteNro, 10);
}

// Pide el CAE de un comprobante nuevo
async function solicitarCAE({ env, token, sign, cuit, datos }) {
  const {
    ptoVta, cbteTipo, docTipo, docNro, cbteNro, fecha,
    impTotal, condicionIVAReceptorId, concepto = 1,
    fchServDesde, fchServHasta, fchVtoPago,
    cbteAsoc, periodoAsoc,
    fceCbu, fceAliasCbu
  } = datos;

  const camposServicio = (concepto === 2 || concepto === 3) ? `
            <ar:FchServDesde>${fchServDesde}</ar:FchServDesde>
            <ar:FchServHasta>${fchServHasta}</ar:FchServHasta>
            <ar:FchVtoPago>${fchVtoPago}</ar:FchVtoPago>` : '';

  const camposCbteAsoc = cbteAsoc ? `
            <ar:CbtesAsoc>
              <ar:CbteAsoc>
                <ar:Tipo>${cbteAsoc.tipo}</ar:Tipo>
                <ar:PtoVta>${cbteAsoc.ptoVta}</ar:PtoVta>
                <ar:Nro>${cbteAsoc.nro}</ar:Nro>
              </ar:CbteAsoc>
            </ar:CbtesAsoc>` : '';

  const camposPeriodoAsoc = (!cbteAsoc && periodoAsoc) ? `
            <ar:PeriodoAsoc>
              <ar:FchDesde>${periodoAsoc.fchDesde}</ar:FchDesde>
              <ar:FchHasta>${periodoAsoc.fchHasta}</ar:FchHasta>
            </ar:PeriodoAsoc>` : '';

  const esFCE = [211, 212, 213, 201, 202, 203, 206, 207, 208].includes(Number(cbteTipo));
  let camposOpcionales = '';
  if (esFCE) {
    const cbuOpc = fceCbu ? `
              <ar:Opcional>
                <ar:Id>2101</ar:Id>
                <ar:Valor>${fceCbu}</ar:Valor>
              </ar:Opcional>` : '';
    const aliasOpc = fceAliasCbu ? `
              <ar:Opcional>
                <ar:Id>2102</ar:Id>
                <ar:Valor>${fceAliasCbu}</ar:Valor>
              </ar:Opcional>` : '';
    camposOpcionales = `
            <ar:Opcionales>
              <ar:Opcional>
                <ar:Id>27</ar:Id>
                <ar:Valor>SCA</ar:Valor>
              </ar:Opcional>${cbuOpc}${aliasOpc}
            </ar:Opcionales>`;
  }

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/">
  <soapenv:Header/>
  <soapenv:Body>
    <ar:FECAESolicitar>
      <ar:Auth>
        <ar:Token>${token}</ar:Token>
        <ar:Sign>${sign}</ar:Sign>
        <ar:Cuit>${cuit}</ar:Cuit>
      </ar:Auth>
      <ar:FeCAEReq>
        <ar:FeCabReq>
          <ar:CantReg>1</ar:CantReg>
          <ar:PtoVta>${ptoVta}</ar:PtoVta>
          <ar:CbteTipo>${cbteTipo}</ar:CbteTipo>
        </ar:FeCabReq>
        <ar:FeDetReq>
          <ar:FECAEDetRequest>
            <ar:Concepto>${concepto}</ar:Concepto>
            <ar:DocTipo>${docTipo}</ar:DocTipo>
            <ar:DocNro>${docNro}</ar:DocNro>
            <ar:CbteDesde>${cbteNro}</ar:CbteDesde>
            <ar:CbteHasta>${cbteNro}</ar:CbteHasta>
            <ar:CbteFch>${fecha}</ar:CbteFch>
            <ar:ImpTotal>${impTotal.toFixed(2)}</ar:ImpTotal>
            <ar:ImpTotConc>0.00</ar:ImpTotConc>
            <ar:ImpNeto>${impTotal.toFixed(2)}</ar:ImpNeto>
            <ar:ImpOpEx>0.00</ar:ImpOpEx>
            <ar:ImpTrib>0.00</ar:ImpTrib>
            <ar:ImpIVA>0.00</ar:ImpIVA>${camposServicio}${camposCbteAsoc}${camposPeriodoAsoc}
            <ar:MonId>PES</ar:MonId>
            <ar:MonCotiz>1</ar:MonCotiz>${camposOpcionales}
            <ar:CondicionIVAReceptorId>${condicionIVAReceptorId}</ar:CondicionIVAReceptorId>
          </ar:FECAEDetRequest>
        </ar:FeDetReq>
      </ar:FeCAEReq>
    </ar:FECAESolicitar>
  </soapenv:Body>
</soapenv:Envelope>`;

  const text = await soapCall({ env, soapAction: 'http://ar.gov.afip.dif.FEV1/FECAESolicitar', body });

  const resultado = extractTag(text, 'Resultado');
  const cae = extractTag(text, 'CAE');
  const caeFchVto = extractTag(text, 'CAEFchVto');
  const observaciones = extractAllTags(text, 'Msg').filter(Boolean);

  if (resultado !== 'A' || !cae) {
    const err = new Error(
      `ARCA rechazó el comprobante (Resultado=${resultado}). ` +
      (observaciones.length ? `Detalle: ${observaciones.join(' | ')}` : 'Respuesta: ' + text.slice(0, 1000))
    );
    err.arcaXmlRequest = body;
    err.arcaXmlResponse = text;
    throw err;
  }

  return { cae, caeFchVto, resultado, cbteNro, observaciones };
}

module.exports = { ultimoAutorizado, solicitarCAE, WSFE_URL };
