// ===== WSAA (Web Service de Autenticación y Autorización) de ARCA =====
// Este módulo arma el "Ticket de Acceso" (TRA), lo firma con el certificado
// digital de la empresa (formato CMS/PKCS#7) y lo intercambia por un
// Token + Sign que después se usa para llamar a WSFEv1 (facturación).
//
// Los tokens duran 12hs, así que los cacheamos en Supabase para no pedir
// uno nuevo en cada factura (ARCA limita la cantidad de logins por hora).
//
// Usa el módulo https de Node.js en lugar de fetch() para mayor compatibilidad
// con los certificados SSL de AFIP/ARCA.

const forge = require('node-forge');
const https = require('https');
const { URL } = require('url');

const WSAA_URL = {
  homologacion: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms',
  produccion: 'https://wsaa.afip.gov.ar/ws/services/LoginCms'
};

// Helper: hace un POST HTTPS y devuelve el body como string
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
      // AFIP usa DH keys de 1024 bits (demasiado pequeñas para OpenSSL moderno)
      // y certificados con cadena intermedia no siempre en el store de Node.js.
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
      console.error('[FADISC] httpsPost error — host:', parsed.hostname, '| code:', err.code, '| msg:', err.message);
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

// Arma el XML del "Ticket de Requerimiento de Acceso" (TRA)
function buildTRA(service) {
  const now = new Date();
  const generationTime = new Date(now.getTime() - 10 * 60 * 1000); // -10 min de margen
  const expirationTime = new Date(now.getTime() + 10 * 60 * 1000); // +10 min de margen
  const uniqueId = Math.floor(now.getTime() / 1000);

  const fmt = (d) => d.toISOString().replace(/\.\d{3}Z$/, '-00:00');

  return `<?xml version="1.0" encoding="UTF-8"?>
<loginTicketRequest version="1.0">
  <header>
    <uniqueId>${uniqueId}</uniqueId>
    <generationTime>${fmt(generationTime)}</generationTime>
    <expirationTime>${fmt(expirationTime)}</expirationTime>
  </header>
  <service>${service}</service>
</loginTicketRequest>`;
}

// Firma el TRA con el certificado + clave privada de la empresa (CMS/PKCS#7)
function signTRA(traXml, certPem, keyPem) {
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(traXml, 'utf8');

  const cert = forge.pki.certificateFromPem(certPem);
  const privateKey = forge.pki.privateKeyFromPem(keyPem);

  p7.addCertificate(cert);
  p7.addSigner({
    key: privateKey,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() }
    ]
  });

  p7.sign({ detached: false });

  const der = forge.asn1.toDer(p7.toAsn1()).getBytes();
  return forge.util.encode64(der);
}

// Extrae un tag simple de un XML (sin depender de un parser XML completo)
function extractTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : null;
}

// Llama a WSAA y devuelve { token, sign, expirationTime }
async function loginCms({ service, certPem, keyPem, env }) {
  const tra = buildTRA(service);
  const cms = signTRA(tra, certPem, keyPem);

  const soapBody = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov">
  <soapenv:Header/>
  <soapenv:Body>
    <wsaa:loginCms>
      <wsaa:in0>${cms}</wsaa:in0>
    </wsaa:loginCms>
  </soapenv:Body>
</soapenv:Envelope>`;

  const url = WSAA_URL[env] || WSAA_URL.homologacion;
  console.log('[FADISC] WSAA loginCms → url:', url);

  const { status, text } = await httpsPost(url, soapBody, {
    'Content-Type': 'text/xml;charset=UTF-8',
    'SOAPAction': ''
  });

  if (status < 200 || status >= 300) {
    throw new Error(`WSAA HTTP ${status}: ${text.slice(0, 500)}`);
  }
  if (text.includes('soapenv:Fault') || text.includes('soap:Fault')) {
    const faultString = extractTag(text, 'faultstring') || text.slice(0, 500);
    throw new Error(`WSAA Fault: ${faultString}`);
  }

  // El resultado viene XML-escapado dentro de <loginCmsReturn>
  const returnXmlEscaped = extractTag(text, 'loginCmsReturn');
  if (!returnXmlEscaped) {
    throw new Error('WSAA: no se pudo leer loginCmsReturn. Respuesta: ' + text.slice(0, 500));
  }
  const returnXml = returnXmlEscaped
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

  const token = extractTag(returnXml, 'token');
  const sign = extractTag(returnXml, 'sign');
  const expirationTime = extractTag(returnXml, 'expirationTime');

  if (!token || !sign) {
    throw new Error('WSAA: respuesta sin token/sign: ' + returnXml.slice(0, 500));
  }

  return { token, sign, expirationTime };
}

module.exports = { loginCms, buildTRA, signTRA, WSAA_URL };
