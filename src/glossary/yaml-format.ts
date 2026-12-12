/**
 * Contextive-compatible scoped `*.glossary.yml` serializer and parser.
 *
 * Compatible with `dev-cycles/contextive` IDE plugins (`contexts` -> `name`,
 * `domainVisionStatement`, `paths`, `terms` -> `name`, `definition`, `aliases`)
 * while storing structured CodeGraph metadata (`stem`, `english`, `zh`,
 * `category`, `verification`, `verificationReason`, `frequency`, `sampleSymbols`,
 * `scopeAliases`) cleanly in the same human-editable YAML file.
 *
 * Zero external YAML dependencies.
 */

import type {
  GlossaryTermEntry,
  ScopedGlossaryDocument,
  VerificationStatus,
} from './types';

function quoteYamlString(value: string): string {
  const cleaned = value.replace(/\r?\n/g, ' ').trim();
  return JSON.stringify(cleaned);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  // Strip trailing inline comment on unquoted scalars
  const hashIdx = trimmed.indexOf(' #');
  return (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
}

function parseInlineYamlList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      cur += ch;
      if (escaped) { escaped = false; continue; }
      if (quote === '"' && ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      const val = unquoteYamlScalar(cur);
      if (val) items.push(val);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = unquoteYamlScalar(cur);
  if (tail) items.push(tail);
  return items;
}

/**
 * Serialize a ScopedGlossaryDocument to Contextive-compatible YAML.
 */
export function serializeGlossaryYaml(doc: ScopedGlossaryDocument): string {
  const lines: string[] = [
    '# CodeGraph Scoped Repository Glossary (Contextive-compatible)',
    `# Scope: ${doc.scope}`,
    'contexts:',
    `  - name: ${quoteYamlString(doc.name)}`,
    `    scope: ${quoteYamlString(doc.scope)}`,
    `    domainVisionStatement: ${quoteYamlString(doc.domainVisionStatement)}`,
  ];

  if (doc.paths.length > 0) {
    lines.push('    paths:');
    for (const p of doc.paths) {
      lines.push(`      - ${quoteYamlString(p)}`);
    }
  }

  if (doc.scopeAliases.length > 0) {
    lines.push('    scopeAliases:');
    for (const alias of doc.scopeAliases) {
      lines.push(`      - ${quoteYamlString(alias)}`);
    }
  }

  lines.push('    terms:');
  for (const term of doc.terms) {
    lines.push(`      - name: ${quoteYamlString(term.name)}`);
    lines.push(`        stem: ${quoteYamlString(term.stem)}`);
    lines.push(`        english: ${quoteYamlString(term.english)}`);
    lines.push(`        zh: ${quoteYamlString(term.zh)}`);
    lines.push(`        category: ${quoteYamlString(term.category)}`);
    lines.push(`        verification: ${quoteYamlString(term.verification)}`);
    if (term.verificationReason && term.verification !== 'verified') {
      lines.push(`        verificationReason: ${quoteYamlString(term.verificationReason)}`);
    }
    if (term.reviewed) {
      lines.push('        reviewed: true');
    }
    if (term.locked) {
      lines.push('        locked: true');
    }
    if (term.frequency !== undefined) {
      lines.push(`        frequency: ${Math.max(0, Math.round(term.frequency))}`);
    }
    lines.push(`        definition: ${quoteYamlString(term.definition)}`);
    if (term.aliases.length > 0) {
      lines.push('        aliases:');
      for (const a of term.aliases) {
        lines.push(`          - ${quoteYamlString(a)}`);
      }
    }
    if (term.sampleSymbols && term.sampleSymbols.length > 0) {
      lines.push('        sampleSymbols:');
      for (const sym of term.sampleSymbols) {
        lines.push(`          - ${quoteYamlString(sym)}`);
      }
    }
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Parse a Contextive-compatible `*.glossary.yml` file into one or more
 * ScopedGlossaryDocument objects. Also gracefully parses plain Contextive YAML
 * authored by humans without CodeGraph-specific fields (`stem`/`english`/`zh`).
 */
export function parseGlossaryYaml(content: string, filePath?: string): ScopedGlossaryDocument[] {
  const docs: ScopedGlossaryDocument[] = [];
  const rawLines = content.split(/\r?\n/);

  interface MutableTerm {
    name: string;
    stem?: string;
    english?: string;
    zh?: string;
    category?: 'domain' | 'engineering';
    verification?: VerificationStatus;
    verificationReason?: string;
    reviewed?: boolean;
    locked?: boolean;
    frequency?: number;
    definition: string;
    aliases: string[];
    sampleSymbols: string[];
  }

  interface MutableContext {
    name: string;
    scope?: string;
    domainVisionStatement: string;
    paths: string[];
    scopeAliases: string[];
    terms: MutableTerm[];
  }

  let currentCtx: MutableContext | null = null;
  let currentTerm: MutableTerm | null = null;
  let activeList: 'paths' | 'scopeAliases' | 'aliases' | 'sampleSymbols' | null = null;
  let ctxIndent = -1;
  let termIndent = -1;

  const finalizeContext = (ctx: MutableContext): ScopedGlossaryDocument => {
    const scope = ctx.scope || inferScopeFromPaths(ctx.paths, ctx.name);
    const terms: GlossaryTermEntry[] = ctx.terms
      .filter(t => (t.stem || t.name).trim().length > 0)
      .map(t => {
        const stem = (t.stem || inferStemFromTermName(t.name, t.aliases)).toLowerCase();
        const english = t.english || t.name;
        const zh = t.zh || '';
        const aliases = dedupeAliases([
          ...t.aliases,
          stem,
          t.name,
          english,
          ...(zh ? [zh] : []),
        ]);
        return {
          stem,
          name: t.name || stem.toUpperCase(),
          english,
          zh,
          definition: t.definition || (zh ? `${zh} (${english})` : english),
          aliases,
          category: t.category === 'engineering' ? 'engineering' : 'domain',
          verification: normalizeVerificationStatus(t.verification),
          verificationReason: t.verificationReason,
          ...(t.reviewed ? { reviewed: true } : {}),
          ...(t.locked ? { locked: true } : {}),
          frequency: t.frequency,
          sampleSymbols: t.sampleSymbols.length > 0 ? t.sampleSymbols : undefined,
        };
      });

    return {
      scope,
      name: ctx.name || scope,
      domainVisionStatement: ctx.domainVisionStatement || '',
      paths: ctx.paths.length > 0 ? ctx.paths : (scope === '_global' ? ['**/*'] : [`${scope}/**`]),
      filePath,
      scopeAliases: dedupeAliases(ctx.scopeAliases),
      terms,
    };
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    // Top-level `contexts:` header
    if (indent === 0 && /^contexts\s*:/.test(trimmed)) {
      activeList = null;
      continue;
    }

    // List item starting with `- `
    if (trimmed.startsWith('- ')) {
      const rest = trimmed.slice(2).trim();

      // List item inside an active scalar list (`paths`, `scopeAliases`, `aliases`, `sampleSymbols`)
      if (activeList && !/^[a-zA-Z_][a-zA-Z0-9_]*\s*:/.test(rest)) {
        const val = unquoteYamlScalar(rest);
        if (val) {
          if (activeList === 'paths' && currentCtx) currentCtx.paths.push(val);
          else if (activeList === 'scopeAliases' && currentCtx) currentCtx.scopeAliases.push(val);
          else if (activeList === 'aliases' && currentTerm) currentTerm.aliases.push(val);
          else if (activeList === 'sampleSymbols' && currentTerm) currentTerm.sampleSymbols.push(val);
        }
        continue;
      }

      // Context item vs Term item (`- key: value`)
      const kv = splitKeyValue(rest);
      if (kv) {
        // Is this a new context or a new term?
        const isContextStart =
          currentCtx === null ||
          indent <= ctxIndent ||
          (ctxIndent === -1 && indent <= 4);

        if (isContextStart && (termIndent === -1 || indent < termIndent)) {
          if (currentCtx) docs.push(finalizeContext(currentCtx));
          ctxIndent = indent;
          termIndent = -1;
          currentTerm = null;
          activeList = null;
          currentCtx = {
            name: '',
            domainVisionStatement: '',
            paths: [],
            scopeAliases: [],
            terms: [],
          };
          applyContextField(currentCtx, kv.key, kv.value, (list) => { activeList = list; });
          continue;
        }

        // Otherwise, start of a new term entry under `terms:`
        if (currentCtx) {
          termIndent = indent;
          activeList = null;
          currentTerm = {
            name: '',
            definition: '',
            aliases: [],
            sampleSymbols: [],
          };
          currentCtx.terms.push(currentTerm);
          applyTermField(currentTerm, kv.key, kv.value, (list) => { activeList = list; });
          continue;
        }
      }
      continue;
    }

    // Key: value property line
    const kv = splitKeyValue(trimmed);
    if (!kv || !currentCtx) continue;

    if (currentTerm && termIndent >= 0 && indent > termIndent) {
      activeList = null;
      applyTermField(currentTerm, kv.key, kv.value, (list) => { activeList = list; });
    } else {
      if (kv.key === 'terms') {
        activeList = null;
        currentTerm = null;
        continue;
      }
      activeList = null;
      applyContextField(currentCtx, kv.key, kv.value, (list) => { activeList = list; });
    }
  }

  if (currentCtx) docs.push(finalizeContext(currentCtx));
  return docs;
}

function splitKeyValue(line: string): { key: string; value: string } | null {
  const m = line.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
  if (!m) return null;
  return { key: m[1]!, value: m[2] ?? '' };
}

function applyContextField(
  ctx: {
    name: string;
    scope?: string;
    domainVisionStatement: string;
    paths: string[];
    scopeAliases: string[];
  },
  key: string,
  rawValue: string,
  setActiveList: (list: 'paths' | 'scopeAliases' | null) => void,
): void {
  if (key === 'paths') {
    if (rawValue.trim().startsWith('[')) ctx.paths.push(...parseInlineYamlList(rawValue));
    else setActiveList('paths');
  } else if (key === 'scopeAliases') {
    if (rawValue.trim().startsWith('[')) ctx.scopeAliases.push(...parseInlineYamlList(rawValue));
    else setActiveList('scopeAliases');
  } else if (key === 'name') {
    ctx.name = unquoteYamlScalar(rawValue);
  } else if (key === 'scope') {
    ctx.scope = unquoteYamlScalar(rawValue);
  } else if (key === 'domainVisionStatement') {
    ctx.domainVisionStatement = unquoteYamlScalar(rawValue);
  }
}

function applyTermField(
  term: {
    name: string;
    stem?: string;
    english?: string;
    zh?: string;
    category?: 'domain' | 'engineering';
    verification?: VerificationStatus;
    verificationReason?: string;
    reviewed?: boolean;
    locked?: boolean;
    frequency?: number;
    definition: string;
    aliases: string[];
    sampleSymbols: string[];
  },
  key: string,
  rawValue: string,
  setActiveList: (list: 'aliases' | 'sampleSymbols' | null) => void,
): void {
  if (key === 'aliases') {
    if (rawValue.trim().startsWith('[')) term.aliases.push(...parseInlineYamlList(rawValue));
    else setActiveList('aliases');
  } else if (key === 'sampleSymbols') {
    if (rawValue.trim().startsWith('[')) term.sampleSymbols.push(...parseInlineYamlList(rawValue));
    else setActiveList('sampleSymbols');
  } else if (key === 'name') {
    term.name = unquoteYamlScalar(rawValue);
  } else if (key === 'stem') {
    term.stem = unquoteYamlScalar(rawValue).toLowerCase();
  } else if (key === 'english') {
    term.english = unquoteYamlScalar(rawValue);
  } else if (key === 'zh') {
    term.zh = unquoteYamlScalar(rawValue);
  } else if (key === 'category') {
    const v = unquoteYamlScalar(rawValue).toLowerCase();
    term.category = v === 'engineering' ? 'engineering' : 'domain';
  } else if (key === 'verification') {
    term.verification = normalizeVerificationStatus(unquoteYamlScalar(rawValue));
  } else if (key === 'verificationReason') {
    term.verificationReason = unquoteYamlScalar(rawValue);
  } else if (key === 'reviewed') {
    const v = unquoteYamlScalar(rawValue).toLowerCase();
    term.reviewed = v === 'true' || v === 'yes' || v === '1';
  } else if (key === 'locked') {
    const v = unquoteYamlScalar(rawValue).toLowerCase();
    term.locked = v === 'true' || v === 'yes' || v === '1';
  } else if (key === 'frequency') {
    const n = Number(unquoteYamlScalar(rawValue));
    if (Number.isFinite(n)) term.frequency = n;
  } else if (key === 'definition') {
    term.definition = unquoteYamlScalar(rawValue);
  }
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
