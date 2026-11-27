// ===== Consulta a Padrón - Constancia de Inscripción (ws_sr_constancia_inscripcion) =====
// Busca los datos fiscales de un CUIT: razón social, domicilio, condición frente al IVA, etc.

const PADRON_URL = {
  homologacion: 'https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA5',
  produccion: 'https://aws.afip.gov.ar/sr-padron/webservices/personaServiceA5'
};

function extractTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : null;
}
function extractBlock(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1] : null;
}
function extractAllBlocks(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

async function consultarPersona({ env, token, sign, cuitRepresentada, cuitConsultado }) {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:a5="http://a5.soap.ws.server.puc.sr/">
  <soapenv:Header/>
  <soapenv:Body>
    <a5:getPersona_v2>
      <token>${token}</token>
      <sign>${sign}</sign>
      <cuitRepresentada>${cuitRepresentada}</cuitRepresentada>
      <idPersona>${cuitConsultado}</idPersona>
    </a5:getPersona_v2>
  </soapenv:Body>
</soapenv:Envelope>`;

  const url = PADRON_URL[env] || PADRON_URL.homologacion;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml;charset=UTF-8', 'SOAPAction': '' },
    body
  });
  const text = await res.text();

  if (!res.ok) throw new Error(`Padrón HTTP ${res.status}: ${text.slice(0, 800)}`);
  if (text.includes(':Fault>') || text.includes('<Fault>')) {
    throw new Error(`Padrón Fault: ${extractTag(text, '[a-zA-Z0-9]*:?faultstring') || text.slice(0, 800)}`);
  }

  // El tag real que envuelve los datos es <personaReturn>, no <persona>
  const persona = extractBlock(text, '[a-zA-Z0-9]*:?personaReturn');
  if (!persona) {
    throw new Error('ARCA no devolvió datos para ese CUIT. Respuesta recibida: ' + text.slice(0, 1200));
  }

  const datosGenerales = extractBlock(persona, '[a-zA-Z0-9]*:?datosGenerales') || '';

  // Razón social (persona jurídica) o Apellido + Nombre (persona física)
  const razonSocial = extractTag(datosGenerales, '[a-zA-Z0-9]*:?razonSocial');
  const nombre = extractTag(datosGenerales, '[a-zA-Z0-9]*:?nombre');
  const apellido = extractTag(datosGenerales, '[a-zA-Z0-9]*:?apellido');
  const nombreCompleto = razonSocial || [apellido, nombre].filter(Boolean).join(' ') || null;

  // Domicilio fiscal
  const domicilioBlock = extractBlock(datosGenerales, '[a-zA-Z0-9]*:?domicilioFiscal') || '';
  const direccion = extractTag(domicilioBlock, '[a-zA-Z0-9]*:?direccion');
  const localidad = extractTag(domicilioBlock, '[a-zA-Z0-9]*:?localidad');
  const provincia = extractTag(domicilioBlock, '[a-zA-Z0-9]*:?descripcionProvincia');
  const domicilio = [direccion, localidad, provincia].filter(Boolean).join(', ') || null;

  // Condición frente al IVA (mejor esfuerzo, revisar manualmente)
  let condicionIva = null;
  const datosMonotributo = extractBlock(persona, '[a-zA-Z0-9]*:?datosMonotributo');
  if (datosMonotributo) {
    condicionIva = 'Responsable Monotributo';
  } else {
    const regimenGeneral = extractBlock(persona, '[a-zA-Z0-9]*:?datosRegimenGeneral') || '';
    const impuestos = extractAllBlocks(regimenGeneral, '[a-zA-Z0-9]*:?impuesto');
    const tieneIVA = impuestos.some(imp => {
      const idImp = extractTag(imp, '[a-zA-Z0-9]*:?idImpuesto');
      const estado = extractTag(imp, '[a-zA-Z0-9]*:?estadoImpuesto') || extractTag(imp, '[a-zA-Z0-9]*:?estado');
      return idImp === '30' && (!estado || estado.toUpperCase() === 'AC' || estado.toUpperCase().includes('ACTIV'));
    });
    if (tieneIVA) condicionIva = 'IVA Responsable Inscripto';
  }

  return {
    cuit: cuitConsultado,
    nombre: nombreCompleto,
    domicilio,
    condicionIva, // puede venir null: el usuario debe confirmarla a mano en ese caso
    tipoPersona: extractTag(datosGenerales, '[a-zA-Z0-9]*:?tipoPersona')
  };
}

module.exports = { consultarPersona, PADRON_URL };
