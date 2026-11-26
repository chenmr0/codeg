/**
 * Every place the code refers to one definition, line by line: what an agent
 * asking "who calls X", "what uses X" or "what breaks if X changes" would
 * otherwise grep for and then open each hit to name its function (#3407).
 *
 * Enhanced for C/C++: aggregates incoming references across paired `defines`
 * declaration/definition twins (excluding `defines` itself from reference
 * relations) and resolves `memberContainer` through header declarations for
 * out-of-line `.cpp` method definitions.
 *
 * Read-only and query-time: nothing here writes the index.
 */
import type CodeGraph from '../index';
import type { Edge, EdgeKind, Node, NodeKind, UnresolvedReference } from '../types';
import { goPackageReaderFor } from './go-package';

/** How a site depends on the definition, in the order an answer lists them. */
export type ReferenceRelation =
  | 'extends'
  | 'implements'
  | 'overrides'
  | 'instantiates'
  | 'calls'
  | 'uses'
  | 'exports'
  | 'imports';

export const REFERENCE_RELATION_ORDER: readonly ReferenceRelation[] = [
  'extends', 'implements', 'overrides', 'instantiates', 'calls', 'uses', 'exports', 'imports',
];

const RELATION_OF: Partial<Record<EdgeKind, ReferenceRelation>> = {
  extends: 'extends',
  implements: 'implements',
  overrides: 'overrides',
  instantiates: 'instantiates',
  calls: 'calls',
  references: 'uses',
  type_of: 'uses',
  returns: 'uses',
  decorates: 'uses',
  navigates: 'uses',
  exports: 'exports',
  imports: 'imports',
};

/** One line of code that depends on the definition. */
export interface ReferenceSite {
  relation: ReferenceRelation;
  filePath: string;
  /** 1-based line of the site; 0 when neither the edge nor the source places it. */
  line: number;
  /** The innermost symbol holding the site; null at file level. */
  owner: Node | null;
  /** The edge that links the site; absent for a use found in the source or by its written name. */
  edge?: Edge;
}

export interface SymbolReferences {
  /** One site per line, in relation order, then by file and line. */
  sites: ReferenceSite[];
  /**
   * References with the definition's name that the resolver could not tie to
   * any definition (`h.ServeHTTP()` on an interface value) and that aren't
   * written as this one's, at most `unlinkedLimit` of them.
   */
  unlinked: UnresolvedReference[];
  /** How many such references the index holds in all. */
  unlinkedTotal: number;
}

export interface ReferenceReadOptions {
  /**
   * A file's lines, or null when it can't be read or its indexed line numbers
   * can't be trusted (changed on disk since indexing). The caller caches.
   */
  readLines: (filePath: string) => readonly string[] | null;
  /** Most unlinked same-name references to return; 0 skips that list. */
  unlinkedLimit: number;
  /**
   * Most importing files read for uses no edge records. Past it, an importing
   * file contributes its import line and its linked sites only.
   */
  maxScannedFiles: number;
}

/** Kinds that can hold a site — what a reader names as "the caller". */
const OWNER_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'function', 'method', 'component', 'class', 'struct', 'interface', 'trait', 'protocol',
  'enum', 'union', 'module', 'namespace', 'variable', 'constant', 'property', 'field',
  'type_alias', 'route',
]);

/** Containers whose children are members: a member's name is not unique to it. */
export const MEMBER_CONTAINER_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum', 'union',
]);

/** Most unresolved references read when matching them to the definition. */
const MAX_UNLINKED_READ = 400;

/** Sources whose whole body is read for more lines naming the definition: small, single-purpose spans. */
const BODY_SCANNED_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'function', 'method', 'component', 'variable', 'constant', 'property', 'field',
]);

/** Relations whose source may name the definition again in its body (not a class's `extends` line). */
const BODY_SCANNED_RELATIONS: ReadonlySet<ReferenceRelation> = new Set<ReferenceRelation>(['calls', 'uses', 'instantiates']);

/** Most linked bodies read for those other lines. */
const MAX_BODIES_SCANNED = 100;

/** How a language writes comments and strings, for telling a use of a name from prose about it. */
interface Syntax {
  line: readonly string[];
  block: ReadonlyArray<readonly [string, string]>;
  quotes: readonly string[];
}

const C_STYLE: Syntax = { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'"] };
const C_STYLE_TRIPLE: Syntax = { ...C_STYLE, block: [['/*', '*/'], ['"""', '"""']] };

const SYNTAX: Partial<Record<string, Syntax>> = {
  typescript: C_STYLE, javascript: C_STYLE, tsx: C_STYLE, jsx: C_STYLE, arkts: C_STYLE,
  java: C_STYLE_TRIPLE, kotlin: C_STYLE_TRIPLE, scala: C_STYLE_TRIPLE, swift: C_STYLE_TRIPLE, dart: C_STYLE_TRIPLE,
  c: C_STYLE, cpp: C_STYLE, objc: C_STYLE, csharp: C_STYLE, solidity: C_STYLE, cfscript: C_STYLE,
  go: { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'", '`'] },
  rust: { line: ['//'], block: [['/*', '*/']], quotes: ['"'] },
  php: { line: ['//', '#'], block: [['/*', '*/']], quotes: ['"', "'"] },
  python: { line: ['#'], block: [['"""', '"""'], ["'''", "'''"]], quotes: ['"', "'"] },
  ruby: { line: ['#'], block: [['=begin', '=end']], quotes: ['"', "'"] },
  r: { line: ['#'], block: [], quotes: ['"', "'"] },
  nix: { line: ['#'], block: [['/*', '*/']], quotes: ['"'] },
  terraform: { line: ['#', '//'], block: [['/*', '*/']], quotes: ['"'] },
  lua: { line: ['--'], block: [['--[[', ']]']], quotes: ['"', "'"] },
  luau: { line: ['--'], block: [['--[[', ']]']], quotes: ['"', "'"] },
  erlang: { line: ['%'], block: [], quotes: ['"'] },
  vbnet: { line: ["'"], block: [], quotes: ['"'] },
  vue: { line: ['//'], block: [['/*', '*/'], ['<!--', '-->']], quotes: [] },
  svelte: { line: ['//'], block: [['/*', '*/'], ['<!--', '-->']], quotes: [] },
  astro: { line: ['//'], block: [['/*', '*/'], ['<!--', '-->']], quotes: [] },
};

function codeMentionLines(
  lines: readonly string[],
  from: number,
  to: number,
  pattern: RegExp,
  language: string | undefined,
): number[] {
  const syntax = language ? SYNTAX[language] : undefined;
  const found: number[] = [];
  const state: { close: string | null } = { close: null };
  for (let ln = Math.max(1, from); ln <= Math.min(to, lines.length); ln++) {
    const text = lines[ln - 1]!;
    if (!syntax) {
      if (pattern.test(text)) found.push(ln);
      continue;
    }
    if (!pattern.test(text) && state.close === null && !syntax.block.some(([open]) => text.includes(open))) continue;
    if (pattern.test(codeOf(text, syntax, state))) found.push(ln);
  }
  return found;
}

function codeOf(line: string, syntax: Syntax, state: { close: string | null }): string {
  let out = '';
  let i = 0;
  scan: while (i < line.length) {
    if (state.close !== null) {
      const end = line.indexOf(state.close, i);
      if (end < 0) return out;
      i = end + state.close.length;
      state.close = null;
      out += ' ';
      continue;
    }
    for (const [open, close] of syntax.block) {
      if (line.startsWith(open, i)) { state.close = close; i += open.length; continue scan; }
    }
    for (const opener of syntax.line) if (line.startsWith(opener, i)) return out;
    const ch = line[i]!;
    if (syntax.quotes.includes(ch)) {
      let j = i + 1;
      while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
      if (j >= line.length) return out;
      i = j + 1;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** `name` as a whole word: not inside a longer identifier, in any script. */
export function wholeNamePattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`, 'u');
}

/**
 * The innermost symbol of `nodes` (one file's) whose span holds `line`, or
 * null at file level.
 */
export function innermostOwner(nodes: readonly Node[], line: number): Node | null {
  let best: Node | null = null;
  for (const n of nodes) {
    if (!OWNER_KINDS.has(n.kind)) continue;
    const end = n.endLine ?? n.startLine;
    if (n.startLine > line || end < line) continue;
    if (!best) { best = n; continue; }
    const span = end - n.startLine;
    const bestSpan = (best.endLine ?? best.startLine) - best.startLine;
    if (span < bestSpan || (span === bestSpan && n.startLine > best.startLine)) best = n;
  }
  return best;
}

/**
 * Paired C/C++ declaration/definition twin IDs via `defines` edges
 * (`cpp-decl-def` / `c-decl-def`). Returns only the paired twins (not `def`).
 */
export function pairedDeclDefTwins(cg: CodeGraph, def: Node): Node[] {
  if (def.language !== 'c' && def.language !== 'cpp') return [];
  if (def.kind !== 'function' && def.kind !== 'method' && def.kind !== 'variable' && def.kind !== 'constant') {
    return [];
  }
  const twinIds = new Set<string>();
  try {
    for (const e of cg.getOutgoingEdges(def.id, ['defines'])) {
      if (e.target !== def.id) twinIds.add(e.target);
    }
    for (const e of cg.getIncomingEdges(def.id, ['defines'])) {
      if (e.source !== def.id) twinIds.add(e.source);
    }
  } catch { /* ignore */ }
  if (twinIds.size === 0) return [];
  return [...cg.getNodesByIds([...twinIds]).values()];
}

/** The class-like symbol `def` is a member of, or null for a top-level definition. */
export function memberContainer(cg: CodeGraph, def: Node, incoming?: readonly Edge[]): Node | null {
  const edges = incoming ?? cg.getIncomingEdges(def.id);
  for (const e of edges) {
    if (e.kind !== 'contains') continue;
    const parent = cg.getNode(e.source);
    if (parent && MEMBER_CONTAINER_KINDS.has(parent.kind)) return parent;
  }
  // Out-of-line C++ method definitions in `.cpp` are not `contains`-linked to
  // their class in the header; follow the `defines` bridge to the `.h` declaration.
  for (const twin of pairedDeclDefTwins(cg, def)) {
    for (const e of cg.getIncomingEdges(twin.id, ['contains'])) {
      const parent = cg.getNode(e.source);
      if (parent && MEMBER_CONTAINER_KINDS.has(parent.kind)) return parent;
    }
  }
  return null;
}

/**
 * What code writes in front of `def`'s name to mean it, and nothing else, from
 * elsewhere: a member's class (`BaseModelAdmin.to_field_allowed`), or a Go
 * top-level name's package (`binding.Query`, by the file's `package` clause).
 */
export function homeQualifiers(cg: CodeGraph, def: Node, container: Node | null): string[] {
  if (container) return [container.name];
  if (def.language !== 'go') return [];
  const pkg = goPackageReaderFor(cg)?.(def.filePath);
  return pkg ? [pkg] : [];
}

function relationOfKind(kind: string): ReferenceRelation {
  return RELATION_OF[kind as EdgeKind] ?? 'uses';
}

/**
 * Every site that refers to `def`.
 */
export function collectReferenceSites(cg: CodeGraph, def: Node, opts: ReferenceReadOptions): SymbolReferences {
  const incoming = cg.getIncomingEdges(def.id);
  const twins = pairedDeclDefTwins(cg, def);
  const twinIds = new Set(twins.map((t) => t.id));
  const allIncoming: Edge[] = [...incoming];
  for (const twin of twins) {
    for (const e of cg.getIncomingEdges(twin.id)) {
      if (e.kind === 'defines' || e.kind === 'contains') continue;
      if (e.source === def.id || twinIds.has(e.source)) continue;
      allIncoming.push(e);
    }
  }

  const container = memberContainer(cg, def, incoming);
  const pattern = wholeNamePattern(def.name);

  let ownMembers = new Set<string>();
  let children: Node[] = [];
  try {
    children = cg.getChildren(def.id);
    ownMembers = new Set(children.map((c) => c.id));
  } catch { /* none */ }

  // For C++ classes/structs, stack/direct construction (`Foo x;`) emits a
  // `calls` edge to the constructor `Foo::Foo` (or its out-of-line definition)
  // rather than an edge to `class Foo`. Surface those constructor calls as
  // `instantiates` sites on the class card.
  if (def.language === 'cpp' && (def.kind === 'class' || def.kind === 'struct')) {
    const ctorIds = new Set<string>();
    for (const child of children) {
      if (child.kind === 'method' && child.name === def.name) {
        ctorIds.add(child.id);
        for (const twin of pairedDeclDefTwins(cg, child)) ctorIds.add(twin.id);
      }
    }
    for (const ctorId of ctorIds) {
      for (const e of cg.getIncomingEdges(ctorId, ['calls'])) {
        if (e.source === def.id || ownMembers.has(e.source) || ctorIds.has(e.source)) continue;
        allIncoming.push({ ...e, kind: 'instantiates' });
      }
    }
  }

  const linked = allIncoming.filter((e) => e.kind !== 'contains' && e.kind !== 'defines' && RELATION_OF[e.kind] !== undefined);
  const sources = cg.getNodesByIds([...new Set(linked.map((e) => e.source))]);

  const fileNodes = new Map<string, Node[]>();
  const nodesIn = (filePath: string): Node[] => {
    let nodes = fileNodes.get(filePath);
    if (!nodes) {
      try { nodes = cg.getNodesInFile(filePath); } catch { nodes = []; }
      fileNodes.set(filePath, nodes);
    }
    return nodes;
  };
  const ownerAt = (source: Node, line: number): Node => {
    if (source.kind === 'function' || source.kind === 'method' || source.kind === 'component') return source;
    return innermostOwner(nodesIn(source.filePath), line) ?? source;
  };

  const byLine = new Map<string, ReferenceSite>();
  const rank = (r: ReferenceRelation) => REFERENCE_RELATION_ORDER.indexOf(r);
  const keyOf = (filePath: string, line: number) => `${filePath}\0${line}`;
  const add = (site: ReferenceSite): void => {
    if (site.relation === 'uses' && site.owner && ownMembers.has(site.owner.id)) return;
    const key = keyOf(site.filePath, site.line);
    const held = byLine.get(key);
    if (!held || rank(site.relation) < rank(held.relation)) byLine.set(key, site);
  };

  const importingFiles: string[] = [];
  const filesWithSymbolSites = new Set<string>();
  const bodiesToScan = new Map<string, Node>();
  for (const edge of linked) {
    const source = sources.get(edge.source);
    if (!source) continue;
    const relation = RELATION_OF[edge.kind]!;
    const filePath = source.filePath;
    const atFileLevel = source.kind === 'file';
    if (relation === 'imports' && !importingFiles.includes(filePath)) importingFiles.push(filePath);
    if (!atFileLevel) filesWithSymbolSites.add(filePath);
    if (typeof edge.line === 'number' && edge.line > 0) {
      add({ relation, filePath, line: edge.line, owner: atFileLevel ? null : ownerAt(source, edge.line), edge });
      if (BODY_SCANNED_KINDS.has(source.kind) && BODY_SCANNED_RELATIONS.has(relation)
          && bodiesToScan.size < MAX_BODIES_SCANNED) bodiesToScan.set(source.id, source);
      continue;
    }
    if (atFileLevel) {
      add({ relation, filePath, line: 0, owner: null, edge });
      continue;
    }
    const lines = opts.readLines(filePath);
    const hits = lines
      ? codeMentionLines(lines, source.startLine, source.endLine ?? source.startLine, pattern, source.language)
      : [];
    for (const ln of hits) add({ relation, filePath, line: ln, owner: ownerAt(source, ln), edge });
    if (hits.length === 0) add({ relation, filePath, line: 0, owner: source, edge });
  }

  if (!container) {
    for (const source of bodiesToScan.values()) {
      const lines = opts.readLines(source.filePath);
      if (!lines) continue;
      for (const ln of codeMentionLines(lines, source.startLine, source.endLine ?? source.startLine, pattern, source.language)) {
        if (byLine.has(keyOf(source.filePath, ln))) continue;
        add({ relation: 'uses', filePath: source.filePath, line: ln, owner: ownerAt(source, ln) });
      }
    }
  }

  if (!container) {
    const scanned = importingFiles
      .filter((f) => f !== def.filePath && !filesWithSymbolSites.has(f))
      .slice(0, Math.max(0, opts.maxScannedFiles));
    for (const filePath of scanned) {
      const lines = opts.readLines(filePath);
      if (!lines) continue;
      const nodes = nodesIn(filePath);
      for (const ln of codeMentionLines(lines, 1, lines.length, pattern, nodes[0]?.language)) {
        if (byLine.has(keyOf(filePath, ln))) continue;
        add({ relation: 'uses', filePath, line: ln, owner: innermostOwner(nodes, ln) });
      }
    }
  }

  const homes = homeQualifiers(cg, def, container);
  const written = homes.flatMap((h) => [`${h}.${def.name}`, `${h}::${def.name}`]);
  let writtenAsThis: UnresolvedReference[] = [];
  try { writtenAsThis = cg.getUnlinkedReferencesWritten(written, MAX_UNLINKED_READ); } catch { /* none */ }
  if (writtenAsThis.length > 0) {
    const owners = cg.getNodesByIds([...new Set(writtenAsThis.map((r) => r.fromNodeId))]);
    for (const r of writtenAsThis) {
      if (r.referenceKind === 'imports') continue;
      const from = owners.get(r.fromNodeId);
      const filePath = r.filePath ?? from?.filePath;
      if (!filePath) continue;
      const owner = from && from.kind !== 'file' ? ownerAt(from, r.line) : innermostOwner(nodesIn(filePath), r.line);
      add({ relation: relationOfKind(r.referenceKind), filePath, line: r.line, owner });
    }
  }

  const sites = [...byLine.values()].sort((a, b) =>
    rank(a.relation) - rank(b.relation)
    || a.filePath.localeCompare(b.filePath)
    || a.line - b.line);

  let unlinked: UnresolvedReference[] = [];
  let unlinkedTotal = 0;
  if (opts.unlinkedLimit > 0) {
    try {
      const found = cg.getUnlinkedReferencesNamed(def.name, Math.min(MAX_UNLINKED_READ, opts.unlinkedLimit + sites.length));
      const isSite = (r: UnresolvedReference) => byLine.has(keyOf(r.filePath ?? '', r.line));
      unlinked = found.refs.filter((r) => !isSite(r)).slice(0, opts.unlinkedLimit);
      unlinkedTotal = Math.max(unlinked.length, found.total - found.refs.filter(isSite).length);
    } catch { /* never fail an answer over the unlinked list */ }
  }
  return { sites, unlinked, unlinkedTotal };
}
