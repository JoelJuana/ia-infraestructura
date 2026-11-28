import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const infraRoot = path.resolve(__dirname, '..');

const GATEWAY_RAG_URL = 'http://127.0.0.1:3000/api/rag';
const EDITORIAL_ROOT = 'C:/Users/jjtei/Desktop/IA_Proyectos/docs/editorial';
const EDITORIAL_PRESETS_ROOT = 'C:/Users/jjtei/Desktop/IA_Configuracion/skills/gestiona_editorial/presets';
const DOCS_INDEXER = 'C:/Users/jjtei/Desktop/IA_Documentacion/src/docs/scripts/index-rag.js';
const CCCAT_SYNC = 'C:/Users/jjtei/Desktop/IA_Configuracion/plugins/comite-registral-cccat/skills/verifica_registral_cccat/scripts/sync_rag_normativa.py';
const FISCAL_SYNC = 'C:/Users/jjtei/Desktop/IA_Configuracion/plugins/comite-dossier-bancario/skills/comite_dossier/scripts/sync_rag_financiero.py';

async function isRagOnline() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(`${GATEWAY_RAG_URL}/ping`, { signal: controller.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForRagOnline(maxMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    if (await isRagOnline()) return true;
    await new Promise((r) => setTimeout(r, 600));
  }
  return false;
}

async function postJson(endpoint, body) {
  const res = await fetch(`${GATEWAY_RAG_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} en ${endpoint}`);
  }
  return res.json();
}

async function syncEditorialCollection() {
  const collection = 'expedientes-editoriales';
  await fetch(`${GATEWAY_RAG_URL}/store?collection=${collection}`, { method: 'DELETE' });

  if (fs.existsSync(EDITORIAL_ROOT)) {
    const edRes = await postJson('/index-directory', {
      collection,
      directoryPath: EDITORIAL_ROOT,
      extensions: ['.md', '.html'],
      excludePatterns: [
        '_identidad/',
        'comite_output',
        'fuente_ayuda.html',
        'fuente_catalogo.html',
        '/index.html'
      ],
      titlePrefix: 'editorial'
    });
    console.log(`[OK] ${edRes.message}`);
  }

  if (fs.existsSync(EDITORIAL_PRESETS_ROOT)) {
    const prRes = await postJson('/index-directory', {
      collection,
      directoryPath: EDITORIAL_PRESETS_ROOT,
      extensions: ['.md'],
      titlePrefix: 'presets-identidad'
    });
    console.log(`[OK] ${prRes.message}`);
  }
}

async function main() {
  const alreadyOnline = await isRagOnline();
  let startedHere = false;

  try {
    if (!alreadyOnline) {
      console.log('[RAG-SYNC] Gateway en reposo; arrancando infraestructura en modo JIT...');
      execSync('node scripts/infra-runner.js start', { cwd: infraRoot, stdio: 'inherit' });
      startedHere = true;
      const ready = await waitForRagOnline(20000);
      if (!ready) {
        throw new Error('api-conocimiento-rag no respondió tras arrancar la infraestructura.');
      }
    }

    console.log('\n--- [1/4] Sincronizando colección juridico-cccat (BOE + Jurisprudencia + Plantillas) ---');
    if (fs.existsSync(CCCAT_SYNC)) {
      execSync(`python "${CCCAT_SYNC}"`, { stdio: 'inherit' });
    }

    console.log('\n--- [2/4] Sincronizando colección financiero-fiscal (BOE Tributario/Mercantil + Playbooks) ---');
    if (fs.existsSync(FISCAL_SYNC)) {
      execSync(`python "${FISCAL_SYNC}"`, { stdio: 'inherit' });
    }

    console.log('\n--- [3/4] Sincronizando colección expedientes-editoriales (Mercat Devesa, Dossieres, OCA, SEAT 124) ---');
    await syncEditorialCollection();

    console.log('\n--- [4/4] Sincronizando colección default (Portal de Documentación IA) ---');
    if (fs.existsSync(DOCS_INDEXER)) {
      execSync(`node "${DOCS_INDEXER}"`, { stdio: 'inherit' });
    }

    const summaryRes = await fetch(`${GATEWAY_RAG_URL}/collections`);
    const summaryJson = await summaryRes.json();
    console.log('\n=== Resumen Final de Colecciones en api-conocimiento-rag ===');
    console.table(summaryJson.data);
  } finally {
    if (startedHere) {
      console.log('\n[RAG-SYNC] Deteniendo infraestructura arrancada en modo JIT...');
      execSync('node scripts/infra-runner.js stop', { cwd: infraRoot, stdio: 'inherit' });
    }
  }
}

main().catch((err) => {
  console.error('[RAG-SYNC ERROR]:', err.message);
  process.exit(1);
});
