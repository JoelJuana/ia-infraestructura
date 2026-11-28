import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import shared from '../packages/shared/index.cjs';

const {
  isAllowedLocalOrigin,
  isPrivateOrReservedIp,
  validateSafeExternalUrl,
  writeEnvFileSafe,
  readLogTail
} = shared;

// Configurar entorno aislado de pruebas antes de importar servidores
process.env.NODE_ENV = 'test';
const tmpTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ia-infra-tests-'));
process.env.RAG_STORE_PATH = path.join(tmpTestDir, 'rag-store-test.json');
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

/**
 * Levanta temporalmente una app Express en un puerto efímero de loopback para pruebas HTTP reales.
 */
function startEphemeralServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((res) => server.close(res))
      });
    });
  });
}

describe('1. Seguridad y Utilidades Compartidas (@ia-infra/shared)', () => {
  it('permite orígenes locales (localhost / 127.0.0.1) y bloquea dominios externos', () => {
    assert.equal(isAllowedLocalOrigin(undefined), true);
    assert.equal(isAllowedLocalOrigin('http://localhost:3000'), true);
    assert.equal(isAllowedLocalOrigin('http://127.0.0.1:5173'), true);
    assert.equal(isAllowedLocalOrigin('https://evil.example.com'), false);
    assert.equal(isAllowedLocalOrigin('http://localhost.evil.com'), false);
  });

  it('identifica rangos IP privados, loopback, link-local y metadata cloud', () => {
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
    assert.equal(isPrivateOrReservedIp('172.16.10.1'), true);
    assert.equal(isPrivateOrReservedIp('192.168.1.50'), true);
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('::1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
    assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
  });

  it('bloquea intentos de SSRF hacia localhost, IPs internas y esquemas no HTTP', async () => {
    const loop1 = await validateSafeExternalUrl('http://127.0.0.1:3100/api/config', { resolveDns: false });
    assert.equal(loop1.safe, false);

    const loop2 = await validateSafeExternalUrl('http://localhost:3000/api/health', { resolveDns: false });
    assert.equal(loop2.safe, false);

    const meta = await validateSafeExternalUrl('http://169.254.169.254/latest/meta-data/', { resolveDns: false });
    assert.equal(meta.safe, false);

    const fileScheme = await validateSafeExternalUrl('file:///C:/Windows/win.ini', { resolveDns: false });
    assert.equal(fileScheme.safe, false);

    const publicIp = await validateSafeExternalUrl('https://1.1.1.1/', { resolveDns: false });
    assert.equal(publicIp.safe, true);
  });

  it('escribe archivos .env de forma atómica preservando comentarios y leyendo cola de logs', () => {
    const envFile = path.join(tmpTestDir, '.env.test');
    fs.writeFileSync(envFile, '# Comentario inicial\nEXISTING_KEY=valor1\n', 'utf8');

    writeEnvFileSafe(envFile, { NEW_KEY: 'valor2', EXISTING_KEY: 'actualizado' });
    const content = fs.readFileSync(envFile, 'utf8');
    assert.match(content, /# Comentario inicial/);
    assert.match(content, /EXISTING_KEY=actualizado/);
    assert.match(content, /NEW_KEY=valor2/);

    const logFile = path.join(tmpTestDir, 'sample.log');
    const lines = Array.from({ length: 100 }, (_, i) => `Linea ${i + 1}`).join('\n');
    fs.writeFileSync(logFile, lines, 'utf8');
    const tail = readLogTail(logFile, 5, 1024);
    assert.equal(tail, 'Linea 96\nLinea 97\nLinea 98\nLinea 99\nLinea 100');
  });
});

describe('2. Motor RAG Okapi BM25 e Indexación de Directorios (api-conocimiento-rag)', () => {
  let ctx;
  let flushRagSync;

  before(async () => {
    const { app, saveStoreSync } = await import('../api-conocimiento-rag/server.js');
    flushRagSync = saveStoreSync;
    ctx = await startEphemeralServer(app);
  });

  after(async () => {
    flushRagSync();
    await ctx.close();
  });

  it('indexa documentos, prioriza términos con mayor IDF en BM25 y soporta indexación de carpetas', async () => {
    // Limpiar store de prueba
    await fetch(`${ctx.baseUrl}/store`, { method: 'DELETE' });

    // Indexar 3 documentos donde "arquitectura" aparece en todos pero "snapdragon" es específico de uno
    const docs = [
      {
        title: 'guia-general-1',
        content: 'La arquitectura del sistema define componentes modulares reutilizables para aplicaciones empresariales modernas.'
      },
      {
        title: 'guia-general-2',
        content: 'Toda arquitectura moderna requiere observabilidad centralizada y arquitectura limpia en sus capas.'
      },
      {
        title: 'optimizacion-arm64',
        content: 'La arquitectura sobre procesadores Snapdragon ARM64 evita emulación Prism ejecutando binarios nativos.'
      }
    ];

    for (const d of docs) {
      const res = await fetch(`${ctx.baseUrl}/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(d)
      });
      assert.equal(res.status, 200);
    }

    const searchRes = await fetch(`${ctx.baseUrl}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'arquitectura snapdragon', limit: 3 })
    });
    const searchJson = await searchRes.json();
    assert.equal(searchJson.ok, true);
    assert.equal(searchJson.data[0].title, 'optimizacion-arm64');

    // Probar indexación por lotes de carpeta
    const docsDir = path.join(tmpTestDir, 'batch-docs');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(
      path.join(docsDir, 'manual-fiscal.md'),
      '# Fiscalidad AEAT\n\nEl modelo 303 permite liquidar trimestralmente el impuesto sobre el valor añadido en España.',
      'utf8'
    );

    const dirRes = await fetch(`${ctx.baseUrl}/index-directory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directoryPath: docsDir, titlePrefix: 'skills' })
    });
    const dirJson = await dirRes.json();
    assert.equal(dirJson.ok, true);
    assert.equal(dirJson.data.filesIndexed, 1);

    const fiscalSearch = await fetch(`${ctx.baseUrl}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'modelo 303 trimestralmente' })
    });
    const fiscalJson = await fiscalSearch.json();
    assert.equal(fiscalJson.data[0].title, 'skills/manual-fiscal.md');
  });

  it('aísla colecciones en BM25/borrado, soporta index-batch, dígitos únicos, stemming español y chunking de textos largos', async () => {
    // 1. Ingestar colección especializada vía /index-batch sin tocar 'default'
    const longArticleBody = Array.from(
      { length: 30 },
      (_, i) => `Apartado ${i + 1}. El titular registral deberá acreditar el tracto sucesivo conforme a las inscripciones previas del folio real inmobiliario.`
    ).join('\n');

    const batchRes = await fetch(`${ctx.baseUrl}/index-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: 'juridico-test',
        replaceCollection: true,
        documents: [
          {
            title: 'normativa/ley-hipotecaria.md',
            content: `# Ley Hipotecaria Consolidada\n\n## [LH:9] Artículo 9. Folio real.\n${longArticleBody}`,
            metadata: { fuente: 'BOE', norma: 'LH' }
          },
          {
            title: 'normativa/cccat-propiedad-horizontal.md',
            content: '## [CCCat:553-26] Artículo 553-26. Unanimidad.\nEn el supuesto del artículo 553-26.3.a los estatutos de las comunidades regulan derechos de vuelo por plazo máximo de treinta años.',
            metadata: { fuente: 'BOE', norma: 'CCCat' }
          }
        ]
      })
    });
    const batchJson = await batchRes.json();
    assert.equal(batchRes.status, 200);
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.data.documentsProcessed, 2);
    // El artículo largo (>2.500 chars) debe haberse dividido en varios chunks <= 1.450 chars y sin chunk huérfano del H1
    assert.ok(batchJson.data.chunksCreated >= 3);

    // 2. Búsqueda con dígito de 1 cifra ("artículo 9 LH") y diversificación maxPerDoc: 1
    const lhSearch = await fetch(`${ctx.baseUrl}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: 'juridico-test',
        query: 'articulo 9 lh inscripcion',
        limit: 3,
        maxPerDoc: 1,
        filter: { norma: 'LH' }
      })
    });
    const lhJson = await lhSearch.json();
    assert.equal(lhJson.ok, true);
    assert.equal(lhJson.data.length, 1);
    assert.equal(lhJson.data[0].title, 'normativa/ley-hipotecaria.md');
    assert.ok(lhJson.data[0].text.length <= 1500);

    // 3. Stemming en español (singular "estatuto comunidad" encuentra plural "estatutos ... comunidades") y sub-referencia "553-26"
    const stemSearch = await fetch(`${ctx.baseUrl}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: 'juridico-test',
        query: 'estatuto comunidad 553-26 derecho vuelo plazo maximo treinta años',
        limit: 2
      })
    });
    const stemJson = await stemSearch.json();
    assert.equal(stemJson.ok, true);
    assert.equal(stemJson.data[0].title, 'normativa/cccat-propiedad-horizontal.md');

    // 4. Vaciar únicamente 'juridico-test' debe conservar intactos los documentos de 'default'
    const delColRes = await fetch(`${ctx.baseUrl}/store?collection=juridico-test`, { method: 'DELETE' });
    const delColJson = await delColRes.json();
    assert.equal(delColJson.ok, true);
    assert.ok(delColJson.data.remainingChunks >= 4);

    const colsRes = await fetch(`${ctx.baseUrl}/collections`);
    const colsJson = await colsRes.json();
    const activeNames = colsJson.data.map((c) => c.collection);
    assert.ok(activeNames.includes('default'));
    assert.ok(!activeNames.includes('juridico-test'));
  });

  it('ingiere documentos HTML/JSON nativos, cruza búsquedas bilingües ES/CA y devuelve vecinos en contextWindow', async () => {
    const htmlActaCatalan = `
      <!DOCTYPE html>
      <html>
        <head><title>Acta Assemblea Mercat</title><style>.hoja-a4 { width: 210mm; }</style></head>
        <body>
          <section class="hoja-a4">
            <h2>Acord Primer: Aprovació dels Estatuts i Dret de Vol</h2>
            <p>L'assemblea de propietaris aprova per unanimitat la reserva del dret de vol sobre els magatzems i parades amb liquidació del deute pendent al tauler.</p>
            <table>
              <tr><th>Entitat</th><th>Quota</th></tr>
              <tr><td>Magatzem 14</td><td>2,450%</td></tr>
            </table>
          </section>
          <section class="hoja-a4">
            <h2>Acord Segon: Règim de RCSD i Finançament</h2>
            <p>S'aprova un covenant bancari amb ràtio mínima DSCR de 1,35x per a la inversió d'obres comunitàries.</p>
          </section>
        </body>
      </html>
    `;

    const jsonCatalogo = JSON.stringify({
      description: 'Resoluciones verificadas de prueba',
      resolutions: [
        {
          id: 'RES-TEST-01',
          referencia_oficial: 'Resolución DGDyEJ de prueba sobre voto presunto',
          preceptos: ['CCCat:553-26.3'],
          criterio: 'El cómputo del mes de oposición de propietarios ausentes se realiza de fecha a fecha.'
        }
      ]
    });

    const batchRes = await fetch(`${ctx.baseUrl}/index-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: 'bilingue-test',
        replaceCollection: true,
        documents: [
          { title: 'actas/acta_assemblea.html', content: htmlActaCatalan },
          { title: 'doctrina/catalogo.json', content: jsonCatalogo }
        ]
      })
    });
    assert.equal(batchRes.status, 200);

    // Consultar en CASTELLANO ("asamblea derecho de vuelo almacenes deuda tablon") y recuperar el HTML escrito en CATALÁN + ventana contigua
    const esQueryRes = await fetch(`${ctx.baseUrl}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: 'bilingue-test',
        query: 'asamblea derecho de vuelo almacenes deuda tablon',
        limit: 2,
        includeNeighbors: 1
      })
    });
    const esQueryJson = await esQueryRes.json();
    assert.equal(esQueryJson.ok, true);
    assert.equal(esQueryJson.data[0].title, 'actas/acta_assemblea.html');
    assert.match(esQueryJson.data[0].text, /Magatzem 14/);
    assert.ok(esQueryJson.data[0].neighborsIncluded >= 1);
    assert.match(esQueryJson.data[0].contextWindow, /Acord Segon/);

    // Consultar JSON indexado por código de precepto
    const jsonSearchRes = await fetch(`${ctx.baseUrl}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: 'bilingue-test',
        query: '553-26.3 oposicion ausentes fecha',
        limit: 1
      })
    });
    const jsonSearchData = await jsonSearchRes.json();
    assert.equal(jsonSearchData.data[0].title, 'doctrina/catalogo.json');

    await fetch(`${ctx.baseUrl}/store?collection=bilingue-test`, { method: 'DELETE' });
  });
});

describe('3. Protección Anti-SSRF y Conversión Markdown (api-utilidades-scraping)', () => {
  let ctx;
  let convertHtmlFn;

  before(async () => {
    const mod = await import('../api-utilidades-scraping/server.js');
    convertHtmlFn = mod.convertHtmlFragmentToMarkdown;
    ctx = await startEphemeralServer(mod.app);
  });

  after(async () => {
    await ctx.close();
  });

  it('rechaza peticiones SSRF dirigidas a puertos internos o IPs privadas con HTTP 403', async () => {
    const res = await fetch(`${ctx.baseUrl}/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:3100/api/config' })
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'SSRF_BLOCKED');
  });

  it('convierte tablas HTML, enlaces relativos y bloques de código a Markdown GFM limpio', () => {
    const sampleHtml = `
      <main>
        <h1>Título Principal</h1>
        <p>Visita la <a href="/docs/inicio">documentación oficial</a> usando <code>npm run start</code>.</p>
        <table>
          <tr><th>Servicio</th><th>Puerto</th></tr>
          <tr><td>Gateway</td><td>3000</td></tr>
        </table>
      </main>
    `;
    const md = convertHtmlFn(sampleHtml, 'https://ejemplo.com');
    assert.match(md, /# Título Principal/);
    assert.match(md, /\[documentación oficial\]\(https:\/\/ejemplo\.com\/docs\/inicio\)/);
    assert.match(md, /`npm run start`/);
    assert.match(md, /\| Servicio \| Puerto \|/);
  });
});

describe('4. Encriptación Autenticada GCM, Diseño y Blindaje CORS Local', () => {
  let designCtx;
  let dnsMod;
  let dnsCtx;

  before(async () => {
    const designMod = await import('../api-design-assets/server.js');
    designCtx = await startEphemeralServer(designMod.app);

    const dnsImported = await import('../infra-domain-manager/server.js');
    dnsMod = dnsImported.default || dnsImported;
    dnsCtx = await startEphemeralServer(dnsMod.app);
  });

  after(async () => {
    await designCtx.close();
    await dnsCtx.close();
    fs.rmSync(tmpTestDir, { recursive: true, force: true });
  });

  it('cifra y descifra tokens con AES-256-GCM autenticado y detecta manipulación', () => {
    const secret = 'cf_secret_token_123456789';
    const encrypted = dnsMod.encrypt(secret);
    assert.ok(encrypted.startsWith('gcm:'));
    assert.equal(dnsMod.decrypt(encrypted), secret);

    // Manipular un byte del ciphertext debe invalidar el AuthTag y devolver cadena vacía
    const tampered = encrypted.slice(0, -2) + (encrypted.endsWith('aa') ? 'bb' : 'aa');
    assert.equal(dnsMod.decrypt(tampered), '');
  });

  it('devuelve paletas, mockups y telemetría de memoria en /ping, rechazando orígenes remotos maliciosos', async () => {
    const pingRes = await fetch(`${designCtx.baseUrl}/ping`);
    const pingData = await pingRes.json();
    assert.equal(pingData.status, 'ok');
    assert.equal(typeof pingData.memoryMB, 'number');

    const palRes = await fetch(`${designCtx.baseUrl}/palette`);
    assert.equal(palRes.status, 200);

    // Simular petición desde un sitio externo en el navegador
    const blockedRes = await fetch(`${dnsCtx.baseUrl}/api/config`, {
      headers: { Origin: 'https://sitio-malicioso.org' }
    });
    assert.equal(blockedRes.status, 403);
  });
});
