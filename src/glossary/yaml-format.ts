/**
 * Contextive-compatible scoped `*.glossary.yml` serializer and parser backed by
 * the standards-compliant `yaml` (YAML 1.2) package.
 *
 * Compatible with `dev-cycles/contextive` IDE plugins (`contexts` -> `name`,
 * `domainVisionStatement`, `paths`, `terms` -> `name`, `definition`, `aliases`)
 * while storing structured CodeGraph metadata (`stem`, `english`, `zh`,
 * `category`, `verification`, `verificationReason`, `frequency`, `sampleSymbols`,
 * `scopeAliases`, `reviewed`, `locked`) and preserving unknown user-authored
 * fields (`extraFields`) and multiline block scalars (`|` / `>`) across
 * round-trips (note: YAML comments are parsed cleanly on read but are not
 * preserved when regenerated via `serializeGlossaryYaml`).
 *
 * Strict error semantics: malformed YAML, duplicate keys, or invalid top-level
 * structure throws an Error rather than silently misparsing corrupt data.
 */

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type {
  GlossaryTermEntry,
  ScopedGlossaryDocument,
  VerificationStatus,
} from './types';

const KNOWN_CONTEXT_KEYS = new Set<string>([
  'name',
  'scope',
  'domainVisionStatement',
  'paths',
  'scopeAliases',
  'terms',
]);

const KNOWN_TERM_KEYS = new Set<string>([
  'name',
  'stem',
  'english',
  'zh',
  'category',
  'verification',
  'verificationReason',
  'reviewed',
  'locked',
  'frequency',
  'definition',
  'aliases',
  'sampleSymbols',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function asStringList(value: unknown, fieldName: string, fileLabel: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`Invalid glossary YAML (${fileLabel}): "${fieldName}" must be a list`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      const s = String(item).trim();
      if (s) out.push(s);
    }
  }
  return out;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === 'yes' || lower === '1') return true;
    if (lower === 'false' || lower === 'no' || lower === '0') return false;
  }
  if (typeof value === 'number') return value !== 0;
  return undefined;
}

const PROTOTYPE_POLLUTION_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

function extractExtraFields(
  obj: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = Object.create(null);
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (knownKeys.has(k) || PROTOTYPE_POLLUTION_KEYS.has(k) || v === undefined) continue;
    extra[k] = v;
    count++;
  }
  return count > 0 ? extra : undefined;
}

/**
 * Serialize a ScopedGlossaryDocument to Contextive-compatible YAML 1.2.
 * Preserves multiline definitions (emitted cleanly as YAML block scalars)
 * and any user-authored `extraFields` on contexts or terms.
 */
export function serializeGlossaryYaml(doc: ScopedGlossaryDocument): string {
  const serializedTerms = doc.terms.map((term) => {
    const entry: Record<string, unknown> = {
      name: term.name,
      stem: term.stem,
      english: term.english,
      zh: term.zh,
      category: term.category,
      verification: term.verification,
    };
    if (term.verificationReason && term.verification !== 'verified') {
      entry.verificationReason = term.verificationReason;
    }
    if (term.reviewed) {
      entry.reviewed = true;
    }
    if (term.locked) {
      entry.locked = true;
    }
    if (term.frequency !== undefined) {
      entry.frequency = Math.max(0, Math.round(term.frequency));
    }
    entry.definition = term.definition;
    if (term.aliases.length > 0) {
      entry.aliases = term.aliases;
    }
    if (term.sampleSymbols && term.sampleSymbols.length > 0) {
      entry.sampleSymbols = term.sampleSymbols;
    }
    if (term.extraFields) {
      for (const [k, v] of Object.entries(term.extraFields)) {
        if (!KNOWN_TERM_KEYS.has(k) && !PROTOTYPE_POLLUTION_KEYS.has(k) && v !== undefined) {
          entry[k] = v;
        }
      }
    }
    return entry;
  });

  const ctxObj: Record<string, unknown> = {
    name: doc.name,
    scope: doc.scope,
    domainVisionStatement: doc.domainVisionStatement,
  };
  if (doc.paths.length > 0) {
    ctxObj.paths = doc.paths;
  }
  if (doc.scopeAliases.length > 0) {
    ctxObj.scopeAliases = doc.scopeAliases;
  }
  if (doc.extraFields) {
    for (const [k, v] of Object.entries(doc.extraFields)) {
      if (!KNOWN_CONTEXT_KEYS.has(k) && !PROTOTYPE_POLLUTION_KEYS.has(k) && v !== undefined) {
        ctxObj[k] = v;
      }
    }
  }
  ctxObj.terms = serializedTerms;

  const header = [
    '# CodeGraph Scoped Repository Glossary (Contextive-compatible)',
    `# Scope: ${doc.scope}`,
    '',
  ].join('\n');

  const body = stringifyYaml(
    { contexts: [ctxObj] },
    {
      indent: 2,
      lineWidth: 0,
      defaultKeyType: 'PLAIN',
    },
  );

  return `${header}${body.endsWith('\n') ? body : `${body}\n`}`;
}

/**
 * Parse a Contextive-compatible `*.glossary.yml` file into one or more
 * ScopedGlossaryDocument objects. Also gracefully parses plain Contextive YAML
 * authored by humans without CodeGraph-specific fields (`stem`/`english`/`zh`),
 * preserving block scalars (`|` / `>`) and unknown user fields (`extraFields`).
 *
 * Throws on invalid YAML syntax, duplicate mapping keys, or malformed top-level
 * structure so corrupted files never silently poison retrieval or overwrite human edits.
 */
export function parseGlossaryYaml(content: string, filePath?: string): ScopedGlossaryDocument[] {
  const fileLabel = filePath ?? '<inline>';
  const trimmed = content.trim();
  if (!trimmed) return [];

  const parsed: unknown = parseYaml(content, {
    strict: true,
    uniqueKeys: true,
  });

  // Comment-only YAML parses to `null`
  if (parsed === null || parsed === undefined) return [];

  if (!isPlainRecord(parsed) || !Array.isArray(parsed.contexts)) {
    throw new Error(`Invalid glossary YAML (${fileLabel}): expected top-level object with "contexts" array`);
  }

  const docs: ScopedGlossaryDocument[] = [];

  for (let ctxIdx = 0; ctxIdx < parsed.contexts.length; ctxIdx++) {
    const rawCtx = parsed.contexts[ctxIdx];
    if (!isPlainRecord(rawCtx)) {
      throw new Error(`Invalid glossary YAML (${fileLabel}): contexts[${ctxIdx}] must be a mapping`);
    }

    const name = asString(rawCtx.name).trim();
    const explicitScope = asString(rawCtx.scope).trim();
    const domainVisionStatement = asString(rawCtx.domainVisionStatement).trim();
    const paths = asStringList(rawCtx.paths, `contexts[${ctxIdx}].paths`, fileLabel);
    const scopeAliases = dedupeAliases(asStringList(rawCtx.scopeAliases, `contexts[${ctxIdx}].scopeAliases`, fileLabel));
    const scope = explicitScope || inferScopeFromPaths(paths, name);
    const ctxExtra = extractExtraFields(rawCtx, KNOWN_CONTEXT_KEYS);

    const rawTerms = rawCtx.terms;
    if (rawTerms !== undefined && rawTerms !== null && !Array.isArray(rawTerms)) {
      throw new Error(`Invalid glossary YAML (${fileLabel}): contexts[${ctxIdx}].terms must be a list`);
    }

    const terms: GlossaryTermEntry[] = [];
    for (let termIdx = 0; termIdx < (rawTerms?.length ?? 0); termIdx++) {
      const rawTerm = rawTerms![termIdx];
      if (!isPlainRecord(rawTerm)) {
        throw new Error(`Invalid glossary YAML (${fileLabel}): contexts[${ctxIdx}].terms[${termIdx}] must be a mapping`);
      }

      const termName = asString(rawTerm.name).trim();
      const rawStem = asString(rawTerm.stem).trim().toLowerCase();
      if (!rawStem && !termName) continue;

      const rawAliases = asStringList(rawTerm.aliases, `contexts[${ctxIdx}].terms[${termIdx}].aliases`, fileLabel);
      const sampleSymbols = asStringList(
        rawTerm.sampleSymbols,
        `contexts[${ctxIdx}].terms[${termIdx}].sampleSymbols`,
        fileLabel,
      );
      const stem = (rawStem || inferStemFromTermName(termName, rawAliases)).toLowerCase();
      const english = asString(rawTerm.english).trim() || termName || stem;
      const zh = asString(rawTerm.zh).trim();
      // Preserve intentional newlines in multiline block-scalar definitions; trim only trailing whitespace
      const rawDef = asString(rawTerm.definition).replace(/\r\n/g, '\n').trim();
      const definition = rawDef || (zh ? `${zh} (${english})` : english);

      const categoryRaw = asString(rawTerm.category).trim().toLowerCase();
      const category: 'domain' | 'engineering' = categoryRaw === 'engineering' ? 'engineering' : 'domain';
      const verification = normalizeVerificationStatus(asString(rawTerm.verification).trim());
      const verificationReason = asString(rawTerm.verificationReason).trim() || undefined;
      const reviewed = asBoolean(rawTerm.reviewed);
      const locked = asBoolean(rawTerm.locked);
      const freqNum = typeof rawTerm.frequency === 'number'
        ? rawTerm.frequency
        : typeof rawTerm.frequency === 'string' && rawTerm.frequency.trim() !== ''
          ? Number(rawTerm.frequency)
          : undefined;
      const frequency = freqNum !== undefined && Number.isFinite(freqNum) ? freqNum : undefined;
      const termExtra = extractExtraFields(rawTerm, KNOWN_TERM_KEYS);

      const aliases = dedupeAliases([
        ...rawAliases,
        stem,
        termName,
        english,
        ...(zh ? [zh] : []),
      ]);

      terms.push({
        stem,
        name: termName || stem.toUpperCase(),
        english,
        zh,
        definition,
        aliases,
        category,
        verification,
        ...(verificationReason ? { verificationReason } : {}),
        ...(reviewed ? { reviewed: true } : {}),
        ...(locked ? { locked: true } : {}),
        ...(frequency !== undefined ? { frequency } : {}),
        ...(sampleSymbols.length > 0 ? { sampleSymbols } : {}),
        ...(termExtra ? { extraFields: termExtra } : {}),
      });
    }

    docs.push({
      scope,
      name: name || scope,
      domainVisionStatement,
      paths: paths.length > 0 ? paths : (scope === '_global' ? ['**/*'] : [`${scope}/**`]),
      filePath,
      scopeAliases,
      terms,
      ...(ctxExtra ? { extraFields: ctxExtra } : {}),
    });
  }

  return docs;
}

function normalizeVerificationStatus(raw?: string): VerificationStatus {
  if (raw === 'verified' || raw === 'conventional' || raw === 'needs_review' || raw === 'unverified') {
    return raw;
  }
  return 'unverified';
}

function inferScopeFromPaths(paths: string[], fallbackName: string): string {
  const first = paths[0];
  if (!first || first === '**/*' || first === '**') return '_global';
  return first.replace(/\/\*\*.*$/, '').replace(/\/\*$/, '').replace(/^\/+|\/+$/g, '') || fallbackName || '_global';
}

function inferStemFromTermName(name: string, aliases: string[]): string {
  // Prefer short ASCII alias if present, else first alphanumeric token of name
  const shortAlias = aliases.find(a => /^[A-Za-z0-9]{2,14}$/.test(a));
  if (shortAlias) return shortAlias.toLowerCase();
  const match = name.match(/[A-Za-z0-9]+/);
  return (match?.[0] ?? name).toLowerCase();
}

export function dedupeAliases(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Convert a scope ID like `src/amf` or `_global` into a safe filename
 * under `<dataDir>/glossaries/`, e.g. `src-amf.glossary.yml`, `_global.glossary.yml`.
 */
export function scopeToGlossaryFilename(scope: string): string {
  if (scope === '_global') return '_global.glossary.yml';
  const safe = scope
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-');
  return `${safe || 'scope'}.glossary.yml`;
}
