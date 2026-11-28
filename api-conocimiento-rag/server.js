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

const RAG_VERSION = '1.5.0';
const app = express();
const PORT = Number(process.env.PORT || process.env.RAG_SERVICE_PORT || 3600);

// Parámetros estándar de ranking Okapi BM25 y fragmentación semántica
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const DEFAULT_MAX_CHUNK_CHARS = 1400;
const DEFAULT_OVERLAP_CHARS = 160;
const MIN_MEANINGFUL_CHARS = 20;

const STOP_WORDS = new Set([
  'el', 'la', 'lo', 'los', 'las', 'al', 'del', 'de', 'en', 'un', 'una', 'uno', 'unos', 'unas',
  'es', 'son', 'fue', 'ser', 'ha', 'han', 'se', 'su', 'sus', 'le', 'les', 'me', 'mi', 'mis',
  'tu', 'tus', 'no', 'si', 'ya', 'muy', 'mas', 'pero', 'por', 'para', 'con', 'sin', 'sobre',
  'entre', 'hasta', 'desde', 'ante', 'bajo', 'tras', 'hacia', 'segun', 'mediante', 'como',
  'cuando', 'donde', 'quien', 'cual', 'cuales', 'que', 'este', 'esta', 'esto', 'estos', 'estas',
  'ese', 'esa', 'eso', 'esos', 'esas', 'aquel', 'aquella', 'tambien', 'solo',
  // Partículas vacías frecuentes en catalán e inglés para búsquedas bilingües limpias
  'els', 'les', 'als', 'dels', 'una', 'uns', 'unes', 'per', 'amb', 'sense', 'sota', 'cap', 'com', 'mes',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'into', 'onto'
]);

/**
 * Grupos de equivalencia léxica bidireccional (Castellano <-> Catalán jurídico/registral + Acrónimos financieros).
 */
const DOMAIN_SYNONYM_GROUPS = [
  ['vuelo', 'vol', 'sobreelevacion', 'sobreelevacio'],
  ['estatuto', 'estatutos', 'estatut', 'estatuts'],
  ['comunidad', 'comunidades', 'comunitat', 'comunitats'],
  ['propietario', 'propietarios', 'propietari', 'propietaris'],
  ['junta', 'juntas', 'juntes', 'asamblea', 'assemblea'],
  ['acta', 'actas', 'actes'],
  ['acuerdo', 'acuerdos', 'acord', 'acords'],
  ['deuda', 'deudas', 'deute', 'deutes', 'moroso', 'morosos', 'morosidad', 'morositat'],
  ['recibo', 'recibos', 'rebut', 'rebuts', 'cuota', 'cuotas', 'quota', 'quotes'],
  ['tablon', 'tauler', 'edicto', 'edicte'],
  ['ausente', 'ausentes', 'absent', 'absents'],
  ['oposicion', 'oposicio'],
  ['almacen', 'almacenes', 'magatzem', 'magatzems', 'trastero', 'trasteros', 'traster'],
  ['parada', 'paradas', 'parades'],
  ['aparcamiento', 'garaje', 'aparcament', 'garatge'],
  ['cubierta', 'coberta', 'terraza', 'terrassa', 'forjado', 'forjat'],
  ['ascensor', 'ascensors', 'servidumbre', 'servitud'],
  ['vivienda', 'viviendas', 'habitatge', 'habitatges', 'turistico', 'turistic', 'hut'],
  ['presidente', 'president', 'secretario', 'secretari'],
  ['escritura', 'escriptura', 'notario', 'notari', 'registro', 'registre', 'inscripcion', 'inscripcio'],
  ['dscr', 'rcsd', 'cobertura'],
  ['ltv', 'ltc', 'apalancamiento'],
  ['capex', 'inversion', 'presupuesto'],
  ['opex', 'explotacion'],
  ['tir', 'irr', 'van', 'npv', 'payback'],
  ['leasing', 'arrendamiento', 'iedmt', 'matriculacion'],
  ['farmacia', 'botica'],
  ['rele', 'reles', 'fusible', 'fusibles', 'esquema', 'circuito']
];

const SYNONYM_MAP = new Map();
for (const group of DOMAIN_SYNONYM_GROUPS) {
  for (const term of group) {
    if (!SYNONYM_MAP.has(term)) SYNONYM_MAP.set(term, new Set());
    const bucket = SYNONYM_MAP.get(term);
    for (const peer of group) {
      if (peer !== term) bucket.add(peer);
    }
  }
}

app.use(localSecurityMiddleware);
app.use(cors(createLocalCorsOptions()));
app.use(express.json({ limit: '25mb' }));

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
 * Convierte a minúsculas y elimina marcas diacríticas (acentos/diéresis).
 */
function normalizeRawText(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Determina si un token individual es indexable (conserva dígitos de 1 cifra como art. 9 LH o Gate 0).
 */
function isIndexableToken(token) {
  if (!token || STOP_WORDS.has(token)) return false;
  return token.length > 1 || /^\d$/.test(token);
}

/**
 * Extrae tokens base limpios preservando códigos compuestos con guiones y puntos internos (ej. 553-26.3, 12.2).
 */
function extractBaseTokens(text) {
  return normalizeRawText(text)
    .replace(/l·l/g, 'll')
    .replace(/[^a-z0-9.\s-]/g, ' ')
    .replace(/(^|\s)[.-]+|[.-]+(?=\s|$)/g, ' ')
    .split(/\s+/)
    .filter(isIndexableToken);
}

/**
 * Expande tokens compuestos con guion o punto (ej. 553-26.3.a -> 553-26, 553, 26, 3; infra-firebase -> infra, firebase).
 */
function expandCompoundTokens(baseTokens) {
  const expanded = [];
  for (const token of baseTokens) {
    expanded.push(token);
    if (!token.includes('-') && !token.includes('.')) continue;

    const addedLocal = new Set([token]);

    if (token.includes('.')) {
      const dotParts = token.split('.');
      let prefix = dotParts[0];
      if (isIndexableToken(prefix) && !addedLocal.has(prefix)) {
        expanded.push(prefix);
        addedLocal.add(prefix);
      }
      for (let i = 1; i < dotParts.length - 1; i++) {
        prefix = `${prefix}.${dotParts[i]}`;
        if (isIndexableToken(prefix) && !addedLocal.has(prefix)) {
          expanded.push(prefix);
          addedLocal.add(prefix);
        }
      }
    }

    const segments = token.split(/[.-]+/);
    for (const seg of segments) {
      if (isIndexableToken(seg) && !addedLocal.has(seg)) {
        expanded.push(seg);
        addedLocal.add(seg);
      }
    }
  }
  return expanded;
}

/**
 * Lematizador ligero determinista hispano-catalán para unificar plurales, adverbios y género nominal/adjetival.
 */
function stemSpanish(token) {
  if (!/^[a-z]{4,}$/.test(token)) return token;
  let word = token;

  if (word.length > 7 && word.endsWith('mente')) {
    word = word.slice(0, -5);
  } else if (word.length > 6 && word.endsWith('ment')) {
    word = word.slice(0, -4);
  }

  if (word.endsWith('ciones') && word.length >= 7) {
    word = `${word.slice(0, -6)}cion`;
  } else if (word.endsWith('cions') && word.length >= 6) {
    word = `${word.slice(0, -5)}cio`;
  } else if (word.endsWith('siones') && word.length >= 7) {
    word = `${word.slice(0, -6)}sion`;
  } else if (word.endsWith('ces') && word.length >= 5) {
    word = `${word.slice(0, -3)}z`;
  } else if (/[dlrn]es$/.test(word) && word.length >= 6) {
    word = word.slice(0, -2);
  } else if (/[aeiou]s$/.test(word) && word.length >= 5) {
    word = word.slice(0, -1);
  } else if (/[dlrnt]s$/.test(word) && word.length >= 6) {
    word = word.slice(0, -1);
  }

  if (word.length >= 6 && /[oa]$/.test(word)) {
    word = word.slice(0, -1);
  }

  return word;
}

/**
 * Decodifica entidades HTML frecuentes en documentos editoriales y normativos.
 */
function decodeHtmlEntities(htmlText) {
  const named = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    euro: '€',
    middot: '·',
    mdash: '—',
    ndash: '–',
    laquo: '«',
    raquo: '»',
    sect: '§',
    ordm: 'º',
    ordf: 'ª',
    copy: '©',
    bull: '•',
    rarr: '→',
    larr: '←'
  };

  return String(htmlText || '')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&([a-z0-9]+);/gi, (full, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : full;
    });
}

/**
 * Convierte documentos HTML (ej. .hoja-a4 de dossieres, actas, estatutos o circuitos técnicos) a Markdown semántico.
 */
function convertHtmlToSemanticMarkdown(rawHtml) {
  let html = String(rawHtml || '');
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const docHtmlTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() : '';

  html = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript|head|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Convertir tablas HTML en filas Markdown legibles | c1 | c2 |
  html = html.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, tableInner) => {
    const rows = [];
    const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRegex.exec(tableInner)) !== null) {
      const cells = [];
      const cellRegex = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let cellMatch;
      while ((cellMatch = cellRegex.exec(trMatch[1])) !== null) {
        const cellText = decodeHtmlEntities(cellMatch[1].replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim();
        if (cellText) cells.push(cellText);
      }
      if (cells.length > 0) {
        rows.push(`| ${cells.join(' | ')} |`);
      }
    }
    return rows.length > 0 ? `\n${rows.join('\n')}\n` : ' ';
  });

  // Convertir encabezados H1..H4 a sintaxis Markdown
  html = html.replace(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
    const hashes = '#'.repeat(Number(level));
    const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    return clean ? `\n\n${hashes} ${clean}\n` : '\n';
  });

  // Listas y bloques estructurales
  html = html
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|header|blockquote|ul|ol|dl|dt|dd)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  let md = decodeHtmlEntities(html)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (docHtmlTitle && !/^#\s+/m.test(md)) {
    md = `# ${docHtmlTitle}\n\n${md}`;
  }

  return md;
}

/**
 * Convierte catálogos o metadatos JSON estructurados (ej. catalogo_resoluciones_cccat.json) a Markdown semántico.
 */
function convertJsonToSemanticMarkdown(rawJson, fallbackTitle = 'Documento JSON') {
  let parsed;
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch {
    return String(rawJson || '');
  }

  if (!parsed || typeof parsed !== 'object') return String(parsed ?? '');

  // Ignorar archivos JSON Schema puros
  if (parsed.$schema && parsed.properties) {
    return '';
  }

  const lines = [];
  const topTitle = parsed.title || parsed.name || parsed.description || fallbackTitle;
  lines.push(`# ${String(topTitle).trim()}\n`);

  const formatEntryObject = (item, idx) => {
    if (!item || typeof item !== 'object') return;
    const idPart = item.id || item.key || item.code || item.slug || `${idx + 1}`;
    const labelPart = item.referencia_oficial || item.title || item.heading || item.materia || item.name || '';
    lines.push(`## [${idPart}] ${labelPart}`.trim());

    for (const [k, v] of Object.entries(item)) {
      if (v === null || v === undefined || v === '') continue;
      if (k === 'id' || k === 'key') continue;
      if (Array.isArray(v)) {
        const joined = v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ');
        if (joined) lines.push(`- **${k}**: ${joined}`);
      } else if (typeof v === 'object') {
        lines.push(`- **${k}**: ${JSON.stringify(v)}`);
      } else {
        lines.push(`- **${k}**: ${String(v)}`);
      }
    }
    lines.push('');
  };

  if (Array.isArray(parsed)) {
    parsed.forEach(formatEntryObject);
    return lines.join('\n').trim();
  }

  // Buscar si el objeto raíz envuelve una colección principal de entradas (ej. resolutions, items, projects, rules)
  const arrayEntries = Object.entries(parsed).filter(([, val]) => Array.isArray(val) && val.length > 0 && typeof val[0] === 'object');
  if (arrayEntries.length > 0) {
    for (const [arrKey, arrVal] of arrayEntries) {
      lines.push(`### Colección: ${arrKey}\n`);
      arrVal.forEach(formatEntryObject);
    }
    return lines.join('\n').trim();
  }

  // Objeto plano de configuración o metadatos editoriales
  for (const [k, v] of Object.entries(parsed)) {
    if (v === null || v === undefined || v === '') continue;
    if (typeof v === 'object') {
      lines.push(`- **${k}**: ${JSON.stringify(v)}`);
    } else {
      lines.push(`- **${k}**: ${String(v)}`);
    }
  }
  return lines.join('\n').trim();
}

/**
 * Normaliza automáticamente el contenido entrante según formato explícito o detección heurística HTML/JSON.
 */
function normalizeIncomingContent(rawContent, title = '', explicitFormat = '') {
  const text = String(rawContent || '').trim();
  if (!text) return '';

  const fmt = String(explicitFormat || '').toLowerCase();
  const lowerTitle = String(title || '').toLowerCase();

  if (
    fmt === 'html'
    || lowerTitle.endsWith('.html')
    || lowerTitle.endsWith('.htm')
    || /^(<!doctype\s+html|<html\b|<section\s+class=)/i.test(text)
  ) {
    return convertHtmlToSemanticMarkdown(text);
  }

  if (fmt === 'json' || lowerTitle.endsWith('.json')) {
    return convertJsonToSemanticMarkdown(text, title);
  }

  return text;
}

/**
 * Limpia frontmatter YAML inicial si el documento proviene directamente de un archivo Markdown crudo.
 */
function stripYamlFrontmatter(rawMarkdown) {
  const normalized = String(rawMarkdown || '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]+?)\n---\n*/);
  if (!match) return { frontmatterTitle: '', body: normalized };

  let frontmatterTitle = '';
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const val = line.slice(colonIdx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (key === 'title' && val) {
        frontmatterTitle = val;
        break;
      }
    }
  }
  return { frontmatterTitle, body: normalized.slice(match[0].length) };
}

/**
 * Divide un bloque largo superando maxChars en ventanas con solapamiento respetando saltos de línea y oraciones.
 */
function splitOversizedText(text, maxChars = DEFAULT_MAX_CHUNK_CHARS, overlapChars = DEFAULT_OVERLAP_CHARS) {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return [trimmed];

  const lines = trimmed.split('\n');
  const segments = [];
  for (const line of lines) {
    if (line.length <= maxChars) {
      segments.push(line);
    } else {
      let cursor = 0;
      while (cursor < line.length) {
        let end = Math.min(line.length, cursor + maxChars);
        if (end < line.length) {
          const periodBreak = line.lastIndexOf('. ', end);
          const spaceBreak = line.lastIndexOf(' ', end);
          if (periodBreak > cursor + Math.floor(maxChars * 0.55)) {
            end = periodBreak + 1;
          } else if (spaceBreak > cursor + Math.floor(maxChars * 0.55)) {
            end = spaceBreak;
          }
        }
        const piece = line.slice(cursor, end).trim();
        if (piece) segments.push(piece);
        if (end >= line.length) break;
        cursor = Math.max(cursor + 1, end - overlapChars);
      }
    }
  }

  const chunks = [];
  let buffer = [];
  let bufferLen = 0;

  for (const seg of segments) {
    const segLen = seg.length + (buffer.length > 0 ? 1 : 0);
    if (buffer.length > 0 && bufferLen + segLen > maxChars) {
      chunks.push(buffer.join('\n').trim());

      const overlapBuffer = [];
      let overlapLen = 0;
      for (let i = buffer.length - 1; i >= 0; i--) {
        const candidate = buffer[i];
        if (overlapLen + candidate.length > overlapChars) break;
        overlapBuffer.unshift(candidate);
        overlapLen += candidate.length + 1;
      }
      buffer = overlapBuffer;
      bufferLen = overlapLen;
    }
    buffer.push(seg);
    bufferLen += seg.length + 1;
  }

  if (buffer.length > 0) {
    const tail = buffer.join('\n').trim();
    if (tail) chunks.push(tail);
  }

  return chunks.length > 0 ? chunks : [trimmed];
}

/**
 * Fragmentador semántico Markdown:
 * - Agrupa por encabezados (#..####) respetando bloques de código cercados (```).
 * - Fusiona encabezados huérfanos sin cuerpo con la sección siguiente.
 * - Mantiene secciones cohesivas juntas si caben en maxChars y divide bloques gigantes con contexto de sección.
 */
function chunkDocumentSemantically(rawContent, options = {}) {
  const maxChars = Number(options.maxChars) > 200 ? Number(options.maxChars) : DEFAULT_MAX_CHUNK_CHARS;
  const overlapChars = Number(options.overlapChars) >= 0 ? Number(options.overlapChars) : DEFAULT_OVERLAP_CHARS;

  const { frontmatterTitle, body } = stripYamlFrontmatter(rawContent);
  const fullTrimmed = body.trim();
  if (!fullTrimmed) return [];

  const lines = fullTrimmed.split('\n');
  const rawSections = [];
  let currentHeadingLine = '';
  let currentBodyLines = [];
  let insideFence = false;

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      insideFence = !insideFence;
      currentBodyLines.push(line);
      continue;
    }

    if (!insideFence && /^#{1,4}\s+\S/.test(line.trim())) {
      if (currentHeadingLine || currentBodyLines.length > 0) {
        rawSections.push({
          headingLine: currentHeadingLine,
          body: currentBodyLines.join('\n').trim()
        });
      }
      currentHeadingLine = line.trim();
      currentBodyLines = [];
    } else {
      currentBodyLines.push(line);
    }
  }

  if (currentHeadingLine || currentBodyLines.length > 0) {
    rawSections.push({
      headingLine: currentHeadingLine,
      body: currentBodyLines.join('\n').trim()
    });
  }

  const mergedSections = [];
  let pendingHeadings = [];

  for (const sec of rawSections) {
    const cleanHeadingText = sec.headingLine ? sec.headingLine.replace(/^#{1,6}\s+/, '').trim() : '';
    if (!sec.body) {
      if (cleanHeadingText) pendingHeadings.push(sec.headingLine);
      continue;
    }

    const effectiveHeadingLines = [...pendingHeadings];
    if (sec.headingLine) effectiveHeadingLines.push(sec.headingLine);
    pendingHeadings = [];

    const primaryHeading = cleanHeadingText
      || (effectiveHeadingLines.length > 0
        ? effectiveHeadingLines[effectiveHeadingLines.length - 1].replace(/^#{1,6}\s+/, '').trim()
        : frontmatterTitle);

    mergedSections.push({
      sectionLabel: primaryHeading || '',
      headerPrefix: effectiveHeadingLines.join('\n'),
      body: sec.body
    });
  }

  if (mergedSections.length === 0 && pendingHeadings.length > 0) {
    const joined = pendingHeadings.join('\n').trim();
    if (joined.length >= MIN_MEANINGFUL_CHARS) {
      return [{
        section: pendingHeadings[0].replace(/^#{1,6}\s+/, '').trim(),
        text: joined
      }];
    }
    return [];
  }

  const finalChunks = [];

  for (const sec of mergedSections) {
    const fullSectionText = sec.headerPrefix ? `${sec.headerPrefix}\n${sec.body}`.trim() : sec.body.trim();
    if (sec.body.length < MIN_MEANINGFUL_CHARS && mergedSections.length > 1) {
      continue;
    }
    if (fullSectionText.length < MIN_MEANINGFUL_CHARS) {
      continue;
    }

    if (!sec.headerPrefix) {
      const paragraphs = sec.body.split(/\n\s*\n+/).map((p) => p.trim()).filter(Boolean);
      let acc = '';
      for (const p of paragraphs) {
        if (p.length > maxChars) {
          if (acc.length >= MIN_MEANINGFUL_CHARS) {
            finalChunks.push({ section: sec.sectionLabel, text: acc });
            acc = '';
          }
          for (const piece of splitOversizedText(p, maxChars, overlapChars)) {
            if (piece.length >= MIN_MEANINGFUL_CHARS) {
              finalChunks.push({ section: sec.sectionLabel, text: piece });
            }
          }
          continue;
        }

        if (!acc) {
          acc = p;
        } else if (acc.length < 80 || (acc.length + p.length + 2 <= Math.min(450, maxChars))) {
          acc = `${acc}\n\n${p}`;
        } else {
          if (acc.length >= MIN_MEANINGFUL_CHARS) {
            finalChunks.push({ section: sec.sectionLabel, text: acc });
          }
          acc = p;
        }
      }
      if (acc.length >= MIN_MEANINGFUL_CHARS) {
        finalChunks.push({ section: sec.sectionLabel, text: acc });
      }
      continue;
    }

    if (fullSectionText.length <= maxChars) {
      finalChunks.push({
        section: sec.sectionLabel,
        text: fullSectionText
      });
      continue;
    }

    const headerBudget = Math.min(240, sec.headerPrefix.length + 16);
    const bodyBudget = Math.max(400, maxChars - headerBudget);
    const bodyPieces = splitOversizedText(sec.body, bodyBudget, overlapChars);

    bodyPieces.forEach((piece, idx) => {
      const prefix = bodyPieces.length > 1 && idx > 0
        ? `${sec.headerPrefix} (parte ${idx + 1}/${bodyPieces.length})`
        : sec.headerPrefix;
      finalChunks.push({
        section: sec.sectionLabel,
        text: `${prefix}\n${piece}`.trim()
      });
    });
  }

  return finalChunks;
}

// Almacenamiento en memoria e índices BM25 precalculados (global y por colección)
let documentStore = [];
let corpusDocFreq = new Map();
let corpusStemDocFreq = new Map();
let avgChunkLength = 1;
let collectionStats = new Map();

// Control de persistencia asíncrona serializada (libre de colisiones en Windows NTFS)
let pendingSaveTimer = null;
let saveInProgress = false;
let saveQueuedAfterCurrent = false;
let tmpSeqCounter = 0;

/**
 * Construye un registro de fragmento en memoria con frecuencias léxicas exactas y de raíz (stem).
 */
function buildChunkRecord({ id, title, section = '', text, updatedAt, metadata = {}, collection }) {
  const normCol = normalizeCollection(collection, metadata);
  const resolvedSection = section || metadata?.section || '';

  const baseBodyTokens = extractBaseTokens(text);
  const tokens = expandCompoundTokens(baseBodyTokens);
  const stems = tokens.map(stemSpanish);

  const titleAndSectionBase = extractBaseTokens(`${title || ''} ${resolvedSection}`);
  const titleTokens = expandCompoundTokens(titleAndSectionBase);
  const titleStems = titleTokens.map(stemSpanish);

  const termFreq = Object.create(null);
  for (const t of tokens) {
    termFreq[t] = (termFreq[t] || 0) + 1;
  }

  const stemFreq = Object.create(null);
  for (const s of stems) {
    stemFreq[s] = (stemFreq[s] || 0) + 1;
  }

  return {
    id,
    collection: normCol,
    title,
    section: resolvedSection,
    text,
    tokens,
    stems,
    titleTokenSet: new Set(titleTokens),
    titleStemSet: new Set(titleStems),
    termFreq,
    stemFreq,
    cleanText: baseBodyTokens.join(' '),
    updatedAt,
    metadata: {
      ...metadata,
      collection: normCol,
      ...(resolvedSection ? { section: resolvedSection } : {})
    }
  };
}

/**
 * Recalcula las estadísticas globales y por colección de frecuencia documental (IDF exacto y stem) y longitud media.
 */
function rebuildCorpusStats() {
  const globalDf = new Map();
  const globalStemDf = new Map();
  let globalTokens = 0;
  const perCol = new Map();

  for (const chunk of documentStore) {
    const col = chunk.collection || 'default';
    if (!perCol.has(col)) {
      perCol.set(col, { df: new Map(), stemDf: new Map(), totalTokens: 0, count: 0 });
    }
    const colStat = perCol.get(col);

    const tokens = chunk.tokens || [];
    const stems = chunk.stems || [];
    globalTokens += tokens.length;
    colStat.totalTokens += tokens.length;
    colStat.count += 1;

    for (const token of new Set(tokens)) {
      globalDf.set(token, (globalDf.get(token) || 0) + 1);
      colStat.df.set(token, (colStat.df.get(token) || 0) + 1);
    }

    for (const stem of new Set(stems)) {
      globalStemDf.set(stem, (globalStemDf.get(stem) || 0) + 1);
      colStat.stemDf.set(stem, (colStat.stemDf.get(stem) || 0) + 1);
    }
  }

  corpusDocFreq = globalDf;
  corpusStemDocFreq = globalStemDf;
  avgChunkLength = documentStore.length > 0 ? Math.max(1, globalTokens / documentStore.length) : 1;

  const builtColStats = new Map();
  for (const [col, data] of perCol.entries()) {
    builtColStats.set(col, {
      df: data.df,
      stemDf: data.stemDf,
      count: data.count,
      avgChunkLength: data.count > 0 ? Math.max(1, data.totalTokens / data.count) : 1
    });
  }
  collectionStats = builtColStats;
}

/**
 * Serializa únicamente los campos persistibles (sin arrays de tokens derivados) reduciendo ~50% en disco.
 */
function serializeStore() {
  const compact = documentStore.map(({ id, collection, title, section, text, updatedAt, metadata }) => ({
    id,
    collection: collection || 'default',
    title,
    ...(section ? { section } : {}),
    text,
    updatedAt,
    metadata
  }));
  return JSON.stringify(compact);
}

/**
 * Guardado síncrono atómico (usado durante apagado limpio o señales de sistema).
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
    const tmpPath = `${STORE_PATH}.${process.pid}.${++tmpSeqCounter}.sync.tmp`;
    fs.writeFileSync(tmpPath, serializeStore(), 'utf-8');
    fs.renameSync(tmpPath, STORE_PATH);
    return true;
  } catch (err) {
    console.error('Error al guardar la base de conocimiento en disco (sync):', err.message);
    return false;
  }
}

/**
 * Ejecuta en serie la persistencia asíncrona atómica evitando colisiones de archivo temporal en Windows.
 */
async function flushAsyncSaveQueue() {
  if (saveInProgress) {
    saveQueuedAfterCurrent = true;
    return;
  }

  saveInProgress = true;
  try {
    do {
      saveQueuedAfterCurrent = false;
      const dir = path.dirname(STORE_PATH);
      await fs.promises.mkdir(dir, { recursive: true });
      const tmpPath = `${STORE_PATH}.${process.pid}.${++tmpSeqCounter}.tmp`;
      await fs.promises.writeFile(tmpPath, serializeStore(), 'utf-8');
      await fs.promises.rename(tmpPath, STORE_PATH);
    } while (saveQueuedAfterCurrent);
  } catch (err) {
    console.error('Error al persistir store RAG asíncronamente:', err.message);
  } finally {
    saveInProgress = false;
  }
}

/**
 * Programa el guardado asíncrono con debounce ligero para absorber ráfagas de escritura.
 */
function scheduleSaveStore() {
  if (pendingSaveTimer) {
    clearTimeout(pendingSaveTimer);
  }
  pendingSaveTimer = setTimeout(() => {
    pendingSaveTimer = null;
    flushAsyncSaveQueue();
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
          section: chunk.section || chunk.metadata?.section || '',
          text: chunk.text,
          updatedAt: chunk.updatedAt || null,
          metadata: chunk.metadata || {}
        })
      );
      rebuildCorpusStats();
    }
    console.log(
      `Base de conocimiento RAG v${RAG_VERSION} cargada: ${documentStore.length} chunks en ${collectionStats.size} colección(es).`
    );
  } else {
    console.log('No se detectó base de conocimiento persistente en disco. Iniciando vacía.');
  }
} catch (err) {
  console.error('Error al cargar la base de conocimiento desde disco:', err.message);
}

/**
 * Construye los pares de búsqueda expandiendo sinónimos bilingües ES/CA y financieros con peso controlado.
 */
function buildQueryPairsWithSynonyms(expandedQueryTokens) {
  const pairs = [];
  const seenTokens = new Set();

  for (const token of expandedQueryTokens) {
    seenTokens.add(token);
    pairs.push({ token, stem: stemSpanish(token), weight: 1.0 });
  }

  for (const token of expandedQueryTokens) {
    const synBucket = SYNONYM_MAP.get(token);
    if (!synBucket) continue;
    let addedForToken = 0;
    for (const syn of synBucket) {
      if (seenTokens.has(syn)) continue;
      seenTokens.add(syn);
      pairs.push({ token: syn, stem: stemSpanish(syn), weight: 0.8 });
      addedForToken += 1;
      if (addedForToken >= 4) break;
    }
  }

  return pairs;
}

/**
 * Calcula la puntuación Okapi BM25 híbrida (léxica exacta + raíz hispano-catalana + sinónimos de dominio + frase exacta).
 */
function scoreChunkBM25(queryPairs, cleanQuery, chunk, targetCollection = null) {
  const stats = targetCollection ? collectionStats.get(targetCollection) : null;
  const N = stats ? stats.count : documentStore.length;
  const dfMap = stats ? stats.df : corpusDocFreq;
  const stemDfMap = stats ? stats.stemDf : corpusStemDocFreq;
  const avgLen = stats ? stats.avgChunkLength : avgChunkLength;

  if (N === 0) return 0;

  let score = 0;
  const docLen = chunk.tokens.length || 1;
  const tfMap = chunk.termFreq || {};
  const stemTfMap = chunk.stemFreq || {};
  const titleTokenSet = chunk.titleTokenSet;
  const titleStemSet = chunk.titleStemSet;

  for (const { token, stem, weight = 1.0 } of queryPairs) {
    const exactTf = tfMap[token] || 0;
    const df = dfMap.get(token) || 0;
    const exactIdf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

    if (exactTf > 0) {
      const norm = exactTf + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / avgLen));
      score += weight * exactIdf * ((exactTf * (BM25_K1 + 1)) / norm) * 2.5;
    } else if (stem && stem !== token) {
      const stemTf = stemTfMap[stem] || 0;
      if (stemTf > 0) {
        const sDf = stemDfMap.get(stem) || 0;
        const stemIdf = Math.log(1 + (N - sDf + 0.5) / (sDf + 0.5));
        const norm = stemTf + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / avgLen));
        score += weight * stemIdf * ((stemTf * (BM25_K1 + 1)) / norm) * 1.9;
      }
    }

    if (titleTokenSet?.has(token)) {
      score += weight * (2.0 + exactIdf * 1.5);
    } else if (stem && stem !== token && titleStemSet?.has(stem)) {
      const sDf = stemDfMap.get(stem) || 0;
      const stemIdf = Math.log(1 + (N - sDf + 0.5) / (sDf + 0.5));
      score += weight * (1.3 + stemIdf * 1.1);
    }
  }

  if (cleanQuery.length > 3 && chunk.cleanText.includes(cleanQuery)) {
    score += 8.0;
  }

  return Number(score.toFixed(4));
}

/**
 * Verifica si los metadatos del chunk cumplen el filtro clave-valor solicitado.
 */
function matchesMetadataFilter(chunkMetadata, filter) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return true;
  const entries = Object.entries(filter);
  if (entries.length === 0) return true;

  for (const [key, expected] of entries) {
    if (expected === undefined || expected === null || expected === '') continue;
    const actual = chunkMetadata?.[key];
    if (actual === undefined || actual === null) return false;
    if (String(actual).toLowerCase() !== String(expected).toLowerCase()) return false;
  }
  return true;
}

/**
 * Indexa un documento en memoria por par (collection, title) convirtiendo automáticamente Markdown/HTML/JSON.
 */
function upsertDocumentInMemory(title, content, metadata = {}, rawCollection = null, chunkOptions = {}) {
  const normCol = normalizeCollection(rawCollection, metadata);
  const previousLength = documentStore.length;
  documentStore = documentStore.filter(
    (chunk) => !(chunk.title === title && (chunk.collection || 'default') === normCol)
  );
  const replacedChunks = previousLength - documentStore.length;

  const normalizedContent = normalizeIncomingContent(content, title, chunkOptions.format);
  if (!normalizedContent) {
    return { collection: normCol, chunksCreated: 0, replacedChunks };
  }

  const semanticPieces = chunkDocumentSemantically(normalizedContent, chunkOptions);
  const newChunks = [];
  const nowIso = new Date().toISOString();
  const baseTs = Date.now();

  semanticPieces.forEach((piece, idx) => {
    const resolvedSection = piece.section || metadata?.section || '';
    newChunks.push(
      buildChunkRecord({
        id: `${baseTs}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        collection: normCol,
        title,
        section: resolvedSection,
        text: piece.text,
        updatedAt: nowIso,
        metadata: {
          ...metadata,
          collection: normCol,
          ...(resolvedSection ? { section: resolvedSection } : {}),
          paragraphIndex: idx
        }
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

/**
 * Elimina los campos internos de indexación antes de devolver un chunk por HTTP.
 */
function toPublicChunk(chunk, score) {
  const {
    tokens,
    stems,
    titleTokenSet,
    titleStemSet,
    termFreq,
    stemFreq,
    cleanText,
    ...publicFields
  } = chunk;
  return { ...publicFields, score };
}

/**
 * Adjunta opcionalmente la ventana de fragmentos contiguos del mismo documento (includeNeighbors > 0).
 */
function attachNeighborContext(publicChunk, radius = 1) {
  const r = Math.min(3, Math.max(0, Math.floor(Number(radius) || 0)));
  if (r === 0) return publicChunk;

  const currentIdx = publicChunk.metadata?.paragraphIndex;
  if (typeof currentIdx !== 'number') return publicChunk;

  const siblings = documentStore
    .filter(
      (c) =>
        (c.collection || 'default') === (publicChunk.collection || 'default')
        && c.title === publicChunk.title
        && typeof c.metadata?.paragraphIndex === 'number'
        && c.metadata.paragraphIndex >= currentIdx - r
        && c.metadata.paragraphIndex <= currentIdx + r
    )
    .sort((a, b) => a.metadata.paragraphIndex - b.metadata.paragraphIndex);

  if (siblings.length <= 1) {
    return { ...publicChunk, contextWindow: publicChunk.text, neighborsIncluded: 0 };
  }

  return {
    ...publicChunk,
    contextWindow: siblings.map((s) => s.text).join('\n\n---\n\n'),
    neighborsIncluded: siblings.length - 1
  };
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
      version: RAG_VERSION,
      rankingEngine: 'Okapi BM25 + Bilingual ES/CA Synonyms + HTML/JSON/MD Chunker + Collections',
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

// 2. POST: Indexar nuevo texto / archivo (con Upsert automático por collection + title y soporte Markdown/HTML/JSON)
app.post('/index', (req, res) => {
  const { title, content, metadata = {}, collection, format, maxChars, overlapChars } = req.body;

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
      collection,
      { format, maxChars, overlapChars }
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

// 2.2 POST: Indexar lote de documentos en una sola transacción en memoria (1 recálculo BM25 + 1 guardado)
app.post('/index-batch', (req, res) => {
  const {
    documents,
    collection: defaultBatchCollection,
    replaceCollection = false,
    maxChars,
    overlapChars
  } = req.body;

  if (!Array.isArray(documents) || documents.length === 0) {
    return res.status(400).json({
      ok: false,
      error: 'INVALID_BATCH',
      message: 'Se requiere un array no vacío en el campo documents.'
    });
  }

  try {
    const targetBatchCol = defaultBatchCollection ? normalizeCollection(defaultBatchCollection) : null;
    let purgedCollectionChunks = 0;

    if (replaceCollection && targetBatchCol) {
      const before = documentStore.length;
      documentStore = documentStore.filter((c) => (c.collection || 'default') !== targetBatchCol);
      purgedCollectionChunks = before - documentStore.length;
    }

    let documentsProcessed = 0;
    let totalChunksCreated = 0;
    let totalReplacedChunks = 0;

    for (const doc of documents) {
      if (!doc?.title || !doc?.content) continue;
      const { chunksCreated, replacedChunks } = upsertDocumentInMemory(
        doc.title,
        doc.content,
        doc.metadata || {},
        doc.collection || targetBatchCol || 'default',
        { format: doc.format, maxChars, overlapChars }
      );
      documentsProcessed += 1;
      totalChunksCreated += chunksCreated;
      totalReplacedChunks += replacedChunks;
    }

    rebuildCorpusStats();
    scheduleSaveStore();

    res.json({
      ok: true,
      data: {
        collection: targetBatchCol || 'mixed',
        documentsProcessed,
        chunksCreated: totalChunksCreated,
        replacedChunks: totalReplacedChunks + purgedCollectionChunks,
        totalStoreChunks: documentStore.length
      },
      message: `Lote indexado con éxito: ${documentsProcessed} documentos (${totalChunksCreated} chunks creados).`
    });
  } catch (error) {
    console.error('Error al indexar lote de documentos:', error);
    res.status(500).json({
      ok: false,
      error: 'BATCH_INDEXING_FAILED',
      message: `Error al procesar lote en RAG: ${error.message}`
    });
  }
});

// 2.5 POST: Indexar recursivamente una carpeta local (.md, .mdx, .txt, .html, .json)
app.post('/index-directory', async (req, res) => {
  const {
    directoryPath,
    extensions = ['.md', '.mdx', '.txt', '.html', '.json'],
    excludePatterns = [],
    titlePrefix = '',
    collection,
    maxChars,
    overlapChars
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
    (Array.isArray(extensions) ? extensions : ['.md', '.mdx', '.txt', '.html', '.json']).map((e) =>
      e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`
    )
  );
  const ignoredDirs = new Set([
    'node_modules', '.git', 'dist', 'build', '.astro', '.next', '.infra-logs', 'preview', 'uploads'
  ]);
  const normalizedExcludes = Array.isArray(excludePatterns)
    ? excludePatterns.map((p) => String(p).toLowerCase())
    : [];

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

      const lowerName = entry.name.toLowerCase();
      if (lowerName.endsWith('.schema.json') || lowerName === 'package.json' || lowerName === 'package-lock.json') {
        continue;
      }

      const fullFilePath = path.join(currentDir, entry.name);
      const relPath = path.relative(resolvedRoot, fullFilePath).replace(/\\/g, '/');
      const relLower = relPath.toLowerCase();

      if (normalizedExcludes.some((pat) => pat && relLower.includes(pat))) {
        continue;
      }

      const stats = await fs.promises.stat(fullFilePath);
      const maxBytes = ext === '.json' ? 512 * 1024 : 4 * 1024 * 1024;
      if (stats.size > maxBytes) continue;

      const content = await fs.promises.readFile(fullFilePath, 'utf-8');
      const docTitle = titlePrefix ? `${titlePrefix}/${relPath}` : relPath;

      const { chunksCreated } = upsertDocumentInMemory(
        docTitle,
        content,
        {
          sourcePath: fullFilePath,
          relativePath: relPath,
          format: ext.slice(1)
        },
        normCol,
        { format: ext.slice(1), maxChars, overlapChars }
      );
      if (chunksCreated > 0) {
        filesIndexed += 1;
        chunksCreatedTotal += chunksCreated;
      }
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

// 3. POST: Buscar pasajes relevantes (Retrieval BM25 + sinónimos ES/CA + filtros + vecinos contextuales)
app.post('/search', (req, res) => {
  const {
    query,
    limit = 3,
    collection,
    minScore = 0,
    maxPerDoc = 0,
    filter = null,
    includeNeighbors = 0
  } = req.body;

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
    const baseQueryTokens = extractBaseTokens(query);
    const expandedQueryTokens = Array.from(new Set(expandCompoundTokens(baseQueryTokens)));

    if (expandedQueryTokens.length === 0) {
      return res.json({
        ok: true,
        collection: targetCol || 'all',
        data: [],
        message: 'No se encontraron tokens validos para buscar.'
      });
    }

    const queryPairs = buildQueryPairsWithSynonyms(expandedQueryTokens);
    const cleanQuery = baseQueryTokens.join(' ');
    const minScoreThreshold = Math.max(0, Number(minScore) || 0);

    const scored = [];
    for (const chunk of documentStore) {
      if (targetCol && (chunk.collection || 'default') !== targetCol) continue;
      if (!matchesMetadataFilter(chunk.metadata, filter)) continue;

      const score = scoreChunkBM25(queryPairs, cleanQuery, chunk, targetCol);
      if (score > 0 && score >= minScoreThreshold) {
        scored.push(toPublicChunk(chunk, score));
      }
    }

    scored.sort((a, b) => b.score - a.score);

    const maxResults = Math.min(50, Math.max(1, Number(limit) || 3));
    const capPerDoc = Math.max(0, Number(maxPerDoc) || 0);
    const neighborRadius = Math.min(3, Math.max(0, Math.floor(Number(includeNeighbors) || 0)));
    const cleanResults = [];
    const docCounts = new Map();

    for (const item of scored) {
      if (capPerDoc > 0) {
        const docKey = `${item.collection}::${item.title}`;
        const used = docCounts.get(docKey) || 0;
        if (used >= capPerDoc) continue;
        docCounts.set(docKey, used + 1);
      }
      cleanResults.push(neighborRadius > 0 ? attachNeighborContext(item, neighborRadius) : item);
      if (cleanResults.length >= maxResults) break;
    }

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
    version: RAG_VERSION,
    port: PORT,
    chunks: documentStore.length,
    collections: collectionStats.size,
    ...getProcessMetrics()
  });
});

let serverInstance = null;

// 6. POST: Shutdown limpio con volcado síncrono garantizado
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
  const handleTermination = (signal) => {
    console.log(`[${signal}] Persistiendo base de conocimientos RAG antes de finalizar...`);
    saveStoreSync();
    if (serverInstance) {
      serverInstance.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 300).unref();
    } else {
      process.exit(0);
    }
  };

  process.once('SIGINT', () => handleTermination('SIGINT'));
  process.once('SIGTERM', () => handleTermination('SIGTERM'));

  serverInstance = app.listen(PORT, LOCAL_HOST, () => {
    console.log(`API de Conocimiento & RAG v${RAG_VERSION} activa en http://${LOCAL_HOST}:${PORT}`);
  });
}

export {
  app,
  saveStoreSync,
  chunkDocumentSemantically,
  convertHtmlToSemanticMarkdown,
  convertJsonToSemanticMarkdown,
  extractBaseTokens,
  stemSpanish
};
