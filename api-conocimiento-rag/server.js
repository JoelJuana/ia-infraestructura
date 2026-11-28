import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import shared from '../packages/shared/index.cjs';

const {
  LOCAL_HOST,
  createLocalCorsOptions,
  localSecurityMiddleware,
  getProcessMetrics
} = shared;

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STORE_PATH = process.env.RAG_STORE_PATH || path.resolve(__dirname, 'data', 'store.json');

const app = express();
const PORT = Number(process.env.PORT || process.env.RAG_SERVICE_PORT || 3600);

// Parámetros estándar de ranking Okapi BM25
const BM25_K1 = 1.5;
const BM25_B = 0.75;

const STOP_WORDS = new Set([
  'del', 'las', 'los', 'una', 'uno', 'unos', 'unas', 'por', 'para', 'con',
  'sin', 'sobre', 'entre', 'hasta', 'desde', 'como', 'mas', 'pero', 'sus',
  'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'esos', 'esas', 'que',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were'
]);

app.use(localSecurityMiddleware);
app.use(cors(createLocalCorsOptions()));
app.use(express.json({ limit: '15mb' }));

// Logger simple
app.use((req, _res, next) => {
  console.log(`[REQUEST] ${req.method} ${req.url}`);
  next();
});

/**
 * Normaliza el identificador de colección (por defecto 'default' para compatibilidad retroactiva).
 */
function normalizeCollection(rawCollection, metadata = {}) {
  const candidate = rawCollection || metadata?.collection || 'default';
  return String(candidate).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-') || 'default';
}

/**
 * Limpia y tokeniza texto eliminando acentos, puntuación y stop-words triviales.
 */
function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

// Almacenamiento en memoria de fragmentos (chunks) e índices BM25 precalculados (global y por colección)
let documentStore = [];
let corpusDocFreq = new Map();
let avgChunkLength = 1;
let collectionStats = new Map();
let pendingSaveTimer = null;

/**
 * Recalcula las estadísticas globales y por colección de frecuencia documental (IDF) y longitud media para BM25.
 */
function rebuildCorpusStats() {
  const globalDf = new Map();
  let globalTokens = 0;
  const perCol = new Map();

  for (const chunk of documentStore) {
    const col = chunk.collection || 'default';
    if (!perCol.has(col)) {
      perCol.set(col, { df: new Map(), totalTokens: 0, count: 0 });
    }
    const colStat = perCol.get(col);

    const tokens = chunk.tokens || [];
    globalTokens += tokens.length;
    colStat.totalTokens += tokens.length;
    colStat.count += 1;

    const uniqueInChunk = new Set(tokens);
    for (const token of uniqueInChunk) {
      globalDf.set(token, (globalDf.get(token) || 0) + 1);
      colStat.df.set(token, (colStat.df.get(token) || 0) + 1);
    }

    if (!Array.isArray(chunk.titleTokens)) {
      chunk.titleTokens = tokenize(chunk.title || '');
    }
    if (!chunk.termFreq) {
      const tf = Object.create(null);
      for (const t of tokens) {
        tf[t] = (tf[t] || 0) + 1;
      }
      chunk.termFreq = tf;
    }
  }

  corpusDocFreq = globalDf;
  avgChunkLength = documentStore.length > 0 ? Math.max(1, globalTokens / documentStore.length) : 1;

  const builtColStats = new Map();
  for (const [col, data] of perCol.entries()) {
    builtColStats.set(col, {
      df: data.df,
      count: data.count,
      avgChunkLength: data.count > 0 ? Math.max(1, data.totalTokens / data.count) : 1
    });
  }
  collectionStats = builtColStats;
}

/**
 * Prepara un objeto chunk listo para almacenamiento y búsqueda rápida.
 */
function buildChunkRecord({ id, title, text, updatedAt, metadata = {}, collection }) {
  const normCol = normalizeCollection(collection, metadata);
  const tokens = tokenize(text);
  const titleTokens = tokenize(title);
  const termFreq = Object.create(null);
  for (const t of tokens) {
    termFreq[t] = (termFreq[t] || 0) + 1;
  }

  return {
    id,
    collection: normCol,
    title,
    text,
    tokens,
    titleTokens,
    termFreq,
    cleanText: tokens.join(' '),
    updatedAt,
    metadata: { ...metadata, collection: normCol }
  };
}

/**
 * Serializa únicamente los campos persistibles para mantener store.json compacto en disco.
 */
function serializeStore() {
  const compact = documentStore.map(({ id, collection, title, text, tokens, updatedAt, metadata }) => ({
    id,
    collection: collection || 'default',
    title,
    text,
    tokens,
    updatedAt,
    metadata
  }));
  return JSON.stringify(compact);
}

/**
 * Guardado síncrono atómico (usado únicamente durante apagado limpio).
 */
function saveStoreSync() {
  try {
    if (pendingSaveTimer) {
      clearTimeout(pendingSaveTimer);
      pendingSaveTimer = null;
    }
    const dir = path.dirname(STORE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${STORE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, serializeStore(), 'utf-8');
    fs.renameSync(tmpPath, STORE_PATH);
    return true;
  } catch (err) {
    console.error('Error al guardar la base de conocimiento en disco (sync):', err.message);
    return false;
  }
}

/**
 * Guardado asíncrono atómico con debounce ligero para no bloquear el event loop en ráfagas de indexación.
 */
function scheduleSaveStore() {
  if (pendingSaveTimer) {
    clearTimeout(pendingSaveTimer);
  }
  pendingSaveTimer = setTimeout(async () => {
    pendingSaveTimer = null;
    try {
      const dir = path.dirname(STORE_PATH);
      await fs.promises.mkdir(dir, { recursive: true });
      const tmpPath = `${STORE_PATH}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmpPath, serializeStore(), 'utf-8');
      await fs.promises.rename(tmpPath, STORE_PATH);
    } catch (err) {
      console.error('Error al persistir store RAG asíncronamente:', err.message);
    }
  }, 80);
  pendingSaveTimer.unref?.();
}

// Cargar base de conocimiento existente al iniciar
try {
  if (fs.existsSync(STORE_PATH)) {
    const rawData = fs.readFileSync(STORE_PATH, 'utf-8');
    const parsed = JSON.parse(rawData);
    if (Array.isArray(parsed)) {
      documentStore = parsed.map((chunk) =>
        buildChunkRecord({
          id: chunk.id,
          collection: chunk.collection,
          title: chunk.title,
          text: chunk.text,
          updatedAt: chunk.updatedAt || null,
          metadata: chunk.metadata || {}
        })
      );
      rebuildCorpusStats();
    }
    console.log(`Base de conocimiento RAG cargada desde disco: ${documentStore.length} chunks en ${collectionStats.size} colección(es).`);
  } else {
    console.log('No se detectó base de conocimiento persistente en disco. Iniciando vacía.');
  }
} catch (err) {
  console.error('Error al cargar la base de conocimiento desde disco:', err.message);
}

/**
 * Calcula la puntuación Okapi BM25 real + bonus ponderado por título y coincidencia exacta de frase.
 * Si se filtra por colección, usa las estadísticas IDF/longitud exclusivas de dicha colección.
 */
function scoreChunkBM25(queryTokens, cleanQuery, chunk, targetCollection = null) {
  const stats = targetCollection ? collectionStats.get(targetCollection) : null;
  const N = stats ? stats.count : documentStore.length;
  const dfMap = stats ? stats.df : corpusDocFreq;
  const avgLen = stats ? stats.avgChunkLength : avgChunkLength;

  if (N === 0) return 0;

  let score = 0;
  const docLen = chunk.tokens.length || 1;
  const tfMap = chunk.termFreq || {};
  const titleTokens = chunk.titleTokens || [];

  for (const token of queryTokens) {
    const df = dfMap.get(token) || 0;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    const tf = tfMap[token] || 0;

    if (tf > 0) {
      const norm = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / avgLen));
      score += idf * ((tf * (BM25_K1 + 1)) / norm) * 2.5;
    }

    if (titleTokens.includes(token)) {
      score += 2.0 + idf * 1.5;
    }
  }

  if (cleanQuery.length > 3 && chunk.cleanText.includes(cleanQuery)) {
    score += 8.0;
  }

  return Number(score.toFixed(4));
}

/**
 * Indexa un documento en memoria por par (collection, title) sin disparar guardado aún.
 */
function upsertDocumentInMemory(title, content, metadata = {}, rawCollection = null) {
  const normCol = normalizeCollection(rawCollection, metadata);
  const previousLength = documentStore.length;
  documentStore = documentStore.filter(
    (chunk) => !(chunk.title === title && (chunk.collection || 'default') === normCol)
  );
  const replacedChunks = previousLength - documentStore.length;

  const paragraphs = String(content).split(/\n\s*\n+/);
  const newChunks = [];
  const nowIso = new Date().toISOString();
  const baseTs = Date.now();

  paragraphs.forEach((p, idx) => {
    const trimmed = p.trim();
    if (!trimmed || trimmed.length < 20) return;

    newChunks.push(
      buildChunkRecord({
        id: `${baseTs}-${idx}`,
        collection: normCol,
        title,
        text: trimmed,
        updatedAt: nowIso,
        metadata: { ...metadata, collection: normCol, paragraphIndex: idx }
      })
    );
  });

  documentStore.push(...newChunks);
  return { collection: normCol, chunksCreated: newChunks.length, replacedChunks };
}

/**
 * Construye el resumen de colecciones activas.
 */
function buildCollectionsSummary() {
  const summaryMap = new Map();
  for (const chunk of documentStore) {
    const col = chunk.collection || 'default';
    if (!summaryMap.has(col)) {
      summaryMap.set(col, { collection: col, docsSet: new Set(), chunksCount: 0 });
    }
    const entry = summaryMap.get(col);
    entry.docsSet.add(chunk.title);
    entry.chunksCount += 1;
  }
  return Array.from(summaryMap.values()).map(({ collection, docsSet, chunksCount }) => ({
    collection,
    documentsCount: docsSet.size,
    chunksCount
  }));
}

// --- Endpoints ---

// 1. Root: Información de la API
app.get('/', (_req, res) => {
  const uniqueDocs = new Set(documentStore.map((c) => `${c.collection || 'default'}::${c.title}`)).size;
  const collections = buildCollectionsSummary();
  res.json({
    ok: true,
    data: {
      name: 'Proyectos IA - API de Conocimiento & RAG',
      version: '1.3.0',
      rankingEngine: 'Okapi BM25 + Phrase Boost + Collections',
      totalDocuments: uniqueDocs,
      totalIndexedChunks: documentStore.length,
      vocabularySize: corpusDocFreq.size,
      collectionsCount: collections.length,
      collections
    },
    message: 'Servicio de RAG en linea.'
  });
});

// 1.2 GET: Listar colecciones activas
app.get('/collections', (_req, res) => {
  const collections = buildCollectionsSummary();
  res.json({
    ok: true,
    data: collections,
    totalCollections: collections.length,
    totalChunks: documentStore.length
  });
});

// 1.5 GET: Listar documentos únicos indexados (filtrable por ?collection=...)
app.get('/documents', (req, res) => {
  const filterCol = req.query.collection ? normalizeCollection(req.query.collection) : null;
  const docsMap = new Map();

  for (const chunk of documentStore) {
    const col = chunk.collection || 'default';
    if (filterCol && col !== filterCol) continue;

    const mapKey = `${col}::${chunk.title}`;
    const existing = docsMap.get(mapKey);
    if (!existing) {
      docsMap.set(mapKey, {
        collection: col,
        title: chunk.title,
        chunksCount: 1,
        metadata: chunk.metadata || {},
        updatedAt: chunk.updatedAt || null
      });
    } else {
      existing.chunksCount += 1;
    }
  }

  const list = Array.from(docsMap.values());
  const totalChunks = list.reduce((acc, d) => acc + d.chunksCount, 0);

  res.json({
    ok: true,
    collection: filterCol || 'all',
    data: list,
    totalDocuments: list.length,
    totalChunks
  });
});

// 2. POST: Indexar nuevo texto / archivo (con Upsert automático por collection + title)
app.post('/index', (req, res) => {
  const { title, content, metadata = {}, collection } = req.body;

  if (!title || !content) {
    return res.status(400).json({
      ok: false,
      error: 'MISSING_FIELDS',
      message: 'Se requiere el titulo (title) y contenido (content) del documento.'
    });
  }

  try {
    const { collection: normCol, chunksCreated, replacedChunks } = upsertDocumentInMemory(
      title,
      content,
      metadata,
      collection
    );
    rebuildCorpusStats();
    scheduleSaveStore();

    res.json({
      ok: true,
      data: {
        collection: normCol,
        documentTitle: title,
        chunksCreated,
        replacedChunks,
        totalStoreChunks: documentStore.length
      },
      message: replacedChunks > 0
        ? `Documento actualizado en colección '${normCol}' (upsert): ${replacedChunks} chunks reemplazados por ${chunksCreated} nuevos.`
        : `Documento fragmentado e indexado con exito en colección '${normCol}'.`
    });
  } catch (error) {
    console.error('Error al indexar documento:', error);
    res.status(500).json({
      ok: false,
      error: 'INDEXING_FAILED',
      message: 'Error de servidor al procesar el documento.'
    });
  }
});

// 2.5 POST: Indexar recursivamente una carpeta local de documentación (.md, .mdx, .txt)
app.post('/index-directory', async (req, res) => {
  const {
    directoryPath,
    extensions = ['.md', '.mdx', '.txt'],
    titlePrefix = '',
    collection
  } = req.body;

  if (!directoryPath || typeof directoryPath !== 'string') {
    return res.status(400).json({
      ok: false,
      error: 'MISSING_DIRECTORY',
      message: 'El campo directoryPath es obligatorio.'
    });
  }

  const resolvedRoot = path.resolve(directoryPath);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return res.status(400).json({
      ok: false,
      error: 'INVALID_DIRECTORY',
      message: `El directorio especificado no existe o no es válido: ${resolvedRoot}`
    });
  }

  const normCol = normalizeCollection(collection);
  const allowedExt = new Set(
    (Array.isArray(extensions) ? extensions : ['.md', '.mdx', '.txt']).map((e) =>
      e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`
    )
  );
  const ignoredDirs = new Set(['node_modules', '.git', 'dist', 'build', '.astro', '.next', '.infra-logs']);

  let filesIndexed = 0;
  let chunksCreatedTotal = 0;

  async function walkDir(currentDir) {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.isDirectory()) continue;
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) {
          await walkDir(path.join(currentDir, entry.name));
        }
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (!allowedExt.has(ext)) continue;

      const fullFilePath = path.join(currentDir, entry.name);
      const stats = await fs.promises.stat(fullFilePath);
      if (stats.size > 2 * 1024 * 1024) continue;

      const content = await fs.promises.readFile(fullFilePath, 'utf-8');
      const relPath = path.relative(resolvedRoot, fullFilePath).replace(/\\/g, '/');
      const docTitle = titlePrefix ? `${titlePrefix}/${relPath}` : relPath;

      const { chunksCreated } = upsertDocumentInMemory(
        docTitle,
        content,
        {
          sourcePath: fullFilePath,
          relativePath: relPath
        },
        normCol
      );
      filesIndexed += 1;
      chunksCreatedTotal += chunksCreated;
    }
  }

  try {
    await walkDir(resolvedRoot);
    rebuildCorpusStats();
    scheduleSaveStore();

    res.json({
      ok: true,
      data: {
        collection: normCol,
        directory: resolvedRoot,
        filesIndexed,
        chunksCreated: chunksCreatedTotal,
        totalStoreChunks: documentStore.length
      },
      message: `Directorio indexado con éxito en colección '${normCol}': ${filesIndexed} archivos procesados (${chunksCreatedTotal} chunks).`
    });
  } catch (error) {
    console.error('Error al indexar directorio en RAG:', error);
    res.status(500).json({
      ok: false,
      error: 'DIRECTORY_INDEXING_FAILED',
      message: `Fallo al indexar directorio: ${error.message}`
    });
  }
});

// 3. POST: Buscar pasajes relevantes (Retrieval BM25 global o aislado por colección)
app.post('/search', (req, res) => {
  const { query, limit = 3, collection } = req.body;
  const targetCol = collection || req.query?.collection
    ? normalizeCollection(collection || req.query.collection)
    : null;

  if (!query || typeof query !== 'string' || !query.trim()) {
    return res.status(400).json({
      ok: false,
      error: 'INVALID_QUERY',
      message: 'La consulta (query) es obligatoria.'
    });
  }

  try {
    const queryTokens = Array.from(new Set(tokenize(query)));

    if (queryTokens.length === 0) {
      return res.json({
        ok: true,
        collection: targetCol || 'all',
        data: [],
        message: 'No se encontraron tokens validos para buscar.'
      });
    }

    const cleanQuery = tokenize(query).join(' ');

    const scored = [];
    for (const chunk of documentStore) {
      if (targetCol && (chunk.collection || 'default') !== targetCol) continue;

      const score = scoreChunkBM25(queryTokens, cleanQuery, chunk, targetCol);
      if (score > 0) {
        const { tokens, titleTokens, termFreq, cleanText, ...publicFields } = chunk;
        scored.push({ ...publicFields, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const cleanResults = scored.slice(0, Math.max(1, Number(limit) || 3));

    res.json({
      ok: true,
      collection: targetCol || 'all',
      data: cleanResults,
      message: `Busqueda completada${targetCol ? ` en colección '${targetCol}'` : ''}. Se recuperaron ${cleanResults.length} pasajes relevantes.`
    });
  } catch (error) {
    console.error('Error al buscar en RAG:', error);
    res.status(500).json({
      ok: false,
      error: 'SEARCH_FAILED',
      message: 'Error de servidor al buscar en RAG.'
    });
  }
});

// 3.5 DELETE: Eliminar un documento específico por su título (y colección opcional)
app.delete('/documents/:title', (req, res) => {
  const targetTitle = decodeURIComponent(req.params.title || '');
  const filterCol = req.query.collection ? normalizeCollection(req.query.collection) : null;
  const beforeCount = documentStore.length;

  documentStore = documentStore.filter((c) => {
    if (c.title !== targetTitle) return true;
    if (filterCol && (c.collection || 'default') !== filterCol) return true;
    return false;
  });
  const removedChunks = beforeCount - documentStore.length;

  if (removedChunks === 0) {
    return res.status(404).json({
      ok: false,
      error: 'DOCUMENT_NOT_FOUND',
      message: `No se encontró ningún documento con el título "${targetTitle}"${filterCol ? ` en la colección '${filterCol}'` : ''}.`
    });
  }

  rebuildCorpusStats();
  scheduleSaveStore();
  res.json({
    ok: true,
    data: {
      collection: filterCol || 'all',
      title: targetTitle,
      removedChunks,
      totalStoreChunks: documentStore.length
    },
    message: `Documento "${targetTitle}" eliminado (${removedChunks} chunks).`
  });
});

// 4. DELETE: Limpiar el store completo o únicamente una colección específica (?collection=...)
app.delete('/store', (req, res) => {
  const rawCol = req.query.collection || req.body?.collection;
  const targetCol = rawCol ? normalizeCollection(rawCol) : null;

  if (targetCol) {
    const before = documentStore.length;
    documentStore = documentStore.filter((c) => (c.collection || 'default') !== targetCol);
    const removed = before - documentStore.length;
    rebuildCorpusStats();
    scheduleSaveStore();
    return res.json({
      ok: true,
      data: { collection: targetCol, removedChunks: removed, remainingChunks: documentStore.length },
      message: `Colección '${targetCol}' vaciada correctamente (${removed} chunks eliminados).`
    });
  }

  documentStore = [];
  rebuildCorpusStats();
  scheduleSaveStore();
  return res.json({
    ok: true,
    message: 'Base de conocimientos RAG restablecida correctamente.'
  });
});

// 5. GET: Ping healthcheck
app.get('/ping', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'api-conocimiento-rag',
    version: '1.3.0',
    port: PORT,
    chunks: documentStore.length,
    collections: collectionStats.size,
    ...getProcessMetrics()
  });
});

let serverInstance = null;

// 6. POST: Shutdown
app.post('/api/shutdown', (_req, res) => {
  saveStoreSync();
  res.json({ success: true, message: 'Servidor apagándose...' });
  console.log('Recibida petición de apagado. Cerrando servidor de RAG...');
  setTimeout(() => {
    if (serverInstance) serverInstance.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 400).unref();
  }, 300);
});

app.use((err, _req, res, next) => {
  if (err && err.status === 403) {
    return res.status(403).json({ ok: false, error: 'CORS_BLOCKED', message: err.message });
  }
  return next(err);
});

if (process.env.NODE_ENV !== 'test') {
  serverInstance = app.listen(PORT, LOCAL_HOST, () => {
    console.log(`API de Conocimiento & RAG activa en http://${LOCAL_HOST}:${PORT}`);
  });
}

export { app, saveStoreSync };
