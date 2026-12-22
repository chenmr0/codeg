/**
 * Reference Resolution Orchestrator
 *
 * Coordinates all reference resolution strategies.
 */

import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'node:perf_hooks';
import {
  RESOLVE_PROFILE_ENABLED,
  drainProfile,
  formatProfile,
  mergeProfile,
  newProfile,
  recordRef,
  timeStage,
} from './resolve-profile';
import { Node, UnresolvedReference, Edge, Language } from '../types';
import { QueryBuilder, SCOPED_REFERENCE_BATCH_SIZE, SUPERTYPE_NODE_KINDS, type PendingReferenceCursor } from '../db/queries';
import {
  UnresolvedRef,
  ResolvedRef,
  ResolutionResult,
  ResolutionContext,
  FrameworkResolver,
  ImportMapping,
} from './types';
import {
  matchReference,
  matchByFilePath,
  matchFunctionRef,
  matchDottedCallChain,
  matchScopedCallChain,
  sameLanguageFamily,
  sameInstantiationLanguageFamily,
  crossesKnownFamily,
  isValidInstantiationTarget,
  clearNameMatcherMemos,
  clearNameMatcherSupertypeMemos,
  CPP_LOW_VALUE_REF_TARGET_KINDS,
  CPP_TYPE_TARGET_KINDS,
  GTEST_CASE_MACROS,
} from './name-matcher';
import { resolveViaImport, resolveJvmImport, extractImportMappings, extractReExports, loadCppIncludeDirs, clearImportMappingCache, clearImportPathCache, isPhpIncludePathRef } from './import-resolver';
import { detectFrameworks, isFrameworkEnabled } from './frameworks';
import { getLanguageScopeKey, isLanguageEnabled } from '../extraction/language-scope';
import {
  isDedupEdgesEnabled,
  isPruneMacroCallsEnabled,
  isRefTargetGateEnabled,
} from '../extraction/symbol-scope';
import {
  synthesizeCallbackEdges,
  synthesizeIncrementalCCppEdges,
} from './callback-synthesizer';
import { loadProjectAliases, type AliasMap } from './path-aliases';
import { loadGoModule, type GoModule } from './go-module';
import { loadWorkspacePackages, type WorkspacePackages } from './workspace-packages';
import { logDebug } from '../errors';
import type { ReExport } from './types';
import { LRUCache } from './lru-cache';
import { ResolutionTextCache } from './text-cache';
import { CppReceiverDeclarationCache } from './cpp-receiver-index';
import { refineCppOverload } from './cpp-overload';
import { isCppSupertypeRef, matchCppSupertype, clearCppSupertypeMemos } from './cpp-supertypes';
import {
  CPP_CONSTRUCTOR_PRIMITIVE_TYPES,
  clearCppConstructorMemos,
  isCppConstructorRef,
  matchCppConstructorDetailed,
} from './cpp-constructor';
import { clearCppTemplateMemos } from './cpp-templates';
import { clearCppRawStringMemos } from './cpp-raw-strings';
import { clearCppMacroVisibility, isVisibleCppMacro } from './cpp-macro-visibility';
import { clearCppIncluderMemos } from './cpp-includers';
import { clearCppTypeAliasMemos, cppFileMayHaveLocalAlias, hasCppTypeAliasName } from './cpp-type-aliases';
import { clearCppNamespaceMemos } from './cpp-namespaces';
import { measureResolution, ResolutionDiagnostics } from './diagnostics';
import { IndexedNameLookup, syncNameLookupMode, type NameLookupMode } from './name-lookup';
import { canonicalFilePath, clearCanonicalCache } from '../utils';
import {
  ResolverPool,
  minRefsForResolverPool,
  type ResolverAdmissionResult,
} from './resolver-pool';

/** Node kinds that can declare supertypes (extends/implements). */
const SUPERTYPE_BEARING_KINDS = new Set(SUPERTYPE_NODE_KINDS);
const SCOPED_REFERENCE_READ_PAGE_SIZE = 2_000;

/**
 * Languages whose chained static-factory/fluent calls defer to the conformance
 * second pass. Dotted-receiver languages resolve via matchDottedCallChain; the
 * `::`-receiver ones (Rust) via matchScopedCallChain.
 */
const CHAIN_LANGUAGES = new Set(['java', 'kotlin', 'csharp', 'swift', 'rust', 'go', 'scala', 'dart']);
const SCOPED_CHAIN_LANGUAGES = new Set(['rust']);

/** The extractor's chained-receiver encoding: `<inner>().<method>`. */
const CHAIN_SHAPE = /^(.+)\(\)\.(\w+)$/;

/**
 * Cache size limits. Each per-resolver cache is bounded so memory
 * stays flat on large codebases (20k+ files). Sizes were chosen to
 * cover the working set for typical resolution batches without
 * exceeding a few hundred MB worst-case. Override via the env var
 * `CODEGRAPH_RESOLVER_CACHE_SIZE` (single integer applied to all
 * caches) when tuning for very large or very small projects.
 */
const DEFAULT_CACHE_LIMIT = 5_000;
function resolveCacheLimit(): number {
  const raw = process.env.CODEGRAPH_RESOLVER_CACHE_SIZE;
  if (!raw) return DEFAULT_CACHE_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_CACHE_LIMIT;
}

// Re-export types
export * from './types';

// Pre-built Sets for O(1) built-in lookups (allocated once, shared across all instances)
const JS_BUILT_INS = new Set([
  'console', 'window', 'document', 'global', 'process',
  'Promise', 'Array', 'Object', 'String', 'Number', 'Boolean',
  'Date', 'Math', 'JSON', 'RegExp', 'Error', 'Map', 'Set',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'fetch', 'require', 'module', 'exports', '__dirname', '__filename',
]);

const REACT_HOOKS = new Set([
  'useState', 'useEffect', 'useContext', 'useReducer', 'useCallback',
  'useMemo', 'useRef', 'useLayoutEffect', 'useImperativeHandle', 'useDebugValue',
]);

const PYTHON_BUILT_INS = new Set([
  'print', 'len', 'range', 'str', 'int', 'float', 'list', 'dict', 'set', 'tuple',
  'open', 'input', 'type', 'isinstance', 'hasattr', 'getattr', 'setattr',
  'super', 'self', 'cls', 'None', 'True', 'False',
]);

const PYTHON_BUILT_IN_TYPES = new Set([
  'list', 'dict', 'set', 'tuple', 'str', 'int', 'float', 'bool',
  'bytes', 'bytearray', 'frozenset', 'object', 'super',
]);

const PYTHON_BUILT_IN_METHODS = new Set([
  'append', 'extend', 'insert', 'remove', 'pop', 'clear', 'sort', 'reverse', 'copy',
  'update', 'keys', 'values', 'items', 'get',
  'add', 'discard', 'union', 'intersection', 'difference',
  'split', 'join', 'strip', 'lstrip', 'rstrip', 'replace', 'lower', 'upper',
  'startswith', 'endswith', 'find', 'index', 'count', 'encode', 'decode',
  'format', 'isdigit', 'isalpha', 'isalnum',
  'read', 'write', 'readline', 'readlines', 'close', 'flush', 'seek',
]);

const GO_STDLIB_PACKAGES = new Set([
  'fmt', 'os', 'io', 'net', 'http', 'log', 'math', 'sort', 'sync',
  'time', 'path', 'bytes', 'strings', 'strconv', 'errors', 'context',
  'json', 'xml', 'csv', 'html', 'template', 'regexp', 'reflect',
  'runtime', 'testing', 'flag', 'bufio', 'crypto', 'encoding',
  'filepath', 'hash', 'mime', 'rand', 'signal', 'sql', 'syscall',
  'unicode', 'unsafe', 'atomic', 'binary', 'debug', 'exec', 'heap',
  'ring', 'scanner', 'tar', 'zip', 'gzip', 'zlib', 'tls', 'url',
  'user', 'pprof', 'trace', 'ast', 'build', 'parser', 'printer',
  'token', 'types', 'cgo', 'plugin', 'race', 'ioutil',
  // Kubernetes-common stdlib aliases
  'utilruntime', 'utilwait', 'utilnet',
]);

const GO_BUILT_INS = new Set([
  'make', 'new', 'len', 'cap', 'append', 'copy', 'delete', 'close',
  'panic', 'recover', 'print', 'println', 'complex', 'real', 'imag',
  'error', 'nil', 'true', 'false', 'iota',
  'int', 'int8', 'int16', 'int32', 'int64',
  'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr',
  'float32', 'float64', 'complex64', 'complex128',
  'string', 'bool', 'byte', 'rune', 'any',
]);

const PASCAL_UNIT_PREFIXES = [
  'System.', 'Winapi.', 'Vcl.', 'Fmx.', 'Data.', 'Datasnap.',
  'Soap.', 'Xml.', 'Web.', 'REST.', 'FireDAC.', 'IBX.',
  'IdHTTP', 'IdTCP', 'IdSSL',
];

const PASCAL_BUILT_INS = new Set([
  'System', 'SysUtils', 'Classes', 'Types', 'Variants', 'StrUtils',
  'Math', 'DateUtils', 'IOUtils', 'Generics.Collections', 'Generics.Defaults',
  'Rtti', 'TypInfo', 'SyncObjs', 'RegularExpressions',
  'SysInit', 'Windows', 'Messages', 'Graphics', 'Controls', 'Forms',
  'Dialogs', 'StdCtrls', 'ExtCtrls', 'ComCtrls', 'Menus', 'ActnList',
  'WriteLn', 'Write', 'ReadLn', 'Read', 'Inc', 'Dec', 'Ord', 'Chr',
  'Length', 'SetLength', 'High', 'Low', 'Assigned', 'FreeAndNil',
  'Format', 'IntToStr', 'StrToInt', 'FloatToStr', 'StrToFloat',
  'Trim', 'UpperCase', 'LowerCase', 'Pos', 'Copy', 'Delete', 'Insert',
  'Now', 'Date', 'Time', 'DateToStr', 'StrToDate',
  'Raise', 'Exit', 'Break', 'Continue', 'Abort',
  'True', 'False', 'nil', 'Self', 'Result',
  'Create', 'Destroy', 'Free',
  'TObject', 'TComponent', 'TPersistent', 'TInterfacedObject',
  'TList', 'TStringList', 'TStrings', 'TStream', 'TMemoryStream', 'TFileStream',
  'Exception', 'EAbort', 'EConvertError', 'EAccessViolation',
  'IInterface', 'IUnknown',
]);

const C_BUILT_INS = new Set([
  // Standard C library functions
  'printf', 'fprintf', 'sprintf', 'snprintf', 'scanf', 'fscanf', 'sscanf',
  'malloc', 'calloc', 'realloc', 'free',
  'memcpy', 'memmove', 'memset', 'memcmp', 'memchr',
  'strlen', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strcmp', 'strncmp',
  'strstr', 'strchr', 'strrchr', 'strtok', 'strdup',
  'fopen', 'fclose', 'fread', 'fwrite', 'fgets', 'fputs', 'fputc', 'fgetc',
  'feof', 'ferror', 'fflush', 'fseek', 'ftell', 'rewind',
  'exit', 'abort', 'atexit', 'atoi', 'atol', 'atof', 'strtol', 'strtoul', 'strtod',
  'qsort', 'bsearch',
  'abs', 'labs', 'rand', 'srand',
  'sin', 'cos', 'tan', 'sqrt', 'pow', 'log', 'log10', 'exp', 'ceil', 'floor', 'fabs',
  'time', 'clock', 'difftime', 'mktime', 'localtime', 'gmtime', 'strftime', 'asctime',
  'assert', 'errno',
  'perror', 'remove', 'rename', 'tmpfile', 'tmpnam',
  'getenv', 'system',
  'signal', 'raise',
  'setjmp', 'longjmp',
  'va_start', 'va_end', 'va_arg', 'va_copy',
  'NULL', 'EOF', 'BUFSIZ', 'FILENAME_MAX', 'RAND_MAX', 'EXIT_SUCCESS', 'EXIT_FAILURE',
  'size_t', 'ptrdiff_t', 'wchar_t', 'intptr_t', 'uintptr_t',
  'int8_t', 'int16_t', 'int32_t', 'int64_t',
  'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'FILE',
  // POSIX additions commonly seen
  'stat', 'lstat', 'fstat', 'open', 'close', 'read', 'write', 'pipe',
  'fork', 'exec', 'waitpid', 'getpid', 'getppid', 'kill', 'sleep', 'usleep',
  'pthread_create', 'pthread_join', 'pthread_mutex_lock', 'pthread_mutex_unlock',
  'dlopen', 'dlsym', 'dlclose',
]);

const CPP_BUILT_INS = new Set([
  // iostream objects (often used without std:: prefix via using)
  'cout', 'cin', 'cerr', 'clog', 'endl', 'flush', 'ws',
  'std', // the namespace itself when used as std::something
  // Common C++ keywords that leak as references
  'nullptr', 'true', 'false', 'this', 'sizeof', 'alignof', 'typeid',
  'static_cast', 'dynamic_cast', 'reinterpret_cast', 'const_cast',
  'make_unique', 'make_shared', 'make_pair',
  'move', 'forward', 'swap',
]);

const C_CPP_STDLIB_HEADERS: ReadonlySet<string> = new Set([
  // C standard library
  'assert.h', 'complex.h', 'ctype.h', 'errno.h', 'fenv.h', 'float.h',
  'inttypes.h', 'iso646.h', 'limits.h', 'locale.h', 'math.h', 'setjmp.h',
  'signal.h', 'stdalign.h', 'stdarg.h', 'stdatomic.h', 'stdbool.h',
  'stddef.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'stdnoreturn.h',
  'string.h', 'tgmath.h', 'threads.h', 'time.h', 'uchar.h', 'wchar.h', 'wctype.h',
  // POSIX / Unix / Windows system headers
  'unistd.h', 'fcntl.h', 'pthread.h', 'dlfcn.h', 'dirent.h', 'poll.h',
  'netdb.h', 'syslog.h', 'termios.h', 'utime.h', 'pwd.h', 'grp.h',
  'sched.h', 'semaphore.h', 'mqueue.h', 'spawn.h', 'glob.h', 'fnmatch.h',
  'regex.h', 'getopt.h', 'strings.h', 'alloca.h', 'endian.h', 'byteswap.h',
  'execinfo.h', 'ucontext.h', 'ifaddrs.h', 'err.h', 'sysexits.h', 'libgen.h',
  'windows.h', 'winsock2.h', 'ws2tcpip.h', 'winbase.h', 'winnt.h',
  'io.h', 'direct.h', 'process.h', 'malloc.h', 'memory.h', 'conio.h',
  'tchar.h', 'intrin.h', 'immintrin.h', 'emmintrin.h', 'xmmintrin.h',
  'pmmintrin.h', 'smmintrin.h', 'nmmintrin.h', 'avxintrin.h', 'avx2intrin.h',
  // C++ standard library
  'algorithm', 'any', 'array', 'atomic', 'barrier', 'bit', 'bitset',
  'cassert', 'cctype', 'cerrno', 'cfenv', 'cfloat', 'charconv', 'chrono',
  'cinttypes', 'climits', 'clocale', 'cmath', 'codecvt', 'compare',
  'complex', 'concepts', 'condition_variable', 'coroutine', 'csetjmp',
  'csignal', 'cstdarg', 'cstddef', 'cstdint', 'cstdio', 'cstdlib',
  'cstring', 'ctime', 'cuchar', 'cwchar', 'cwctype', 'deque', 'exception',
  'execution', 'expected', 'filesystem', 'format', 'forward_list', 'fstream',
  'functional', 'future', 'initializer_list', 'iomanip', 'ios', 'iosfwd',
  'iostream', 'istream', 'iterator', 'latch', 'limits', 'list', 'locale',
  'map', 'mdspan', 'memory', 'memory_resource', 'mutex', 'new', 'numbers',
  'numeric', 'optional', 'ostream', 'print', 'queue', 'random', 'ranges',
  'ratio', 'regex', 'scoped_allocator', 'semaphore', 'set', 'shared_mutex',
  'source_location', 'span', 'spanstream', 'sstream', 'stack', 'stacktrace',
  'stdexcept', 'stdfloat', 'stop_token', 'streambuf', 'string', 'string_view',
  'strstream', 'syncstream', 'system_error', 'thread', 'tuple', 'type_traits',
  'typeindex', 'typeinfo', 'unordered_map', 'unordered_set', 'utility',
  'valarray', 'variant', 'vector', 'version',
]);

const C_CPP_SYS_HEADER_PREFIXES = [
  'sys/', 'arpa/', 'netinet/', 'net/', 'linux/', 'asm/', 'asm-generic/',
  'bits/', 'gnu/', 'mach/', 'os/', 'x86_64-linux-gnu/', 'aarch64-linux-gnu/',
];

function isStdlibCCppHeader(name: string): boolean {
  const normalized = name.replace(/\\/g, '/');
  if (C_CPP_STDLIB_HEADERS.has(normalized)) return true;
  for (const prefix of C_CPP_SYS_HEADER_PREFIXES) {
    if (normalized.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Reference Resolver
 *
 * Orchestrates reference resolution using multiple strategies.
 */
export class ReferenceResolver {
  private projectRoot: string;
  private queries: QueryBuilder;
  private context: ResolutionContext;
  private frameworks: FrameworkResolver[] = [];
  private frameworkScopeKey = getLanguageScopeKey();
  private frameworksDirty = false;
  private externalCacheEpoch = 0;
  private frameworkDiagnostics: import('./types').ResolutionDiagnostic[] = [];
  // Chained static-factory/fluent call refs the first pass couldn't resolve,
  // collected in-memory (the batched resolver deletes unresolved refs from the
  // DB, so they can't be re-read). Drained by resolveChainedCallsViaConformance
  // once implements/extends edges exist, to resolve methods on a supertype the
  // receiver conforms to (#750).
  private deferredChainRefs: UnresolvedRef[] = [];
  // Per-`.razor`/`.cshtml`-file `@using` namespace set (own directives + folder
  // `_Imports.razor`, cascading to the project root). Used to disambiguate a
  // markup type ref to the right C# namespace.
  private razorUsingsCache = new Map<string, string[]>();
  // All per-resolver caches are LRU-bounded. Previously these were
  // unbounded Maps that grew with every distinct lookup and OOM'd on
  // codebases with 20k+ files (see issue: unbounded cache growth).
  private nodeCache: LRUCache<string, Node[]>; // per-file node cache
  private nodeByIdCache: LRUCache<string, Node | null>; // node id -> node cache
  private nodeKindCache: LRUCache<string, Node['kind']>; // bounded id -> kind cache for createEdges
  private activeBatchEdgeDedup: LRUCache<string, true> | null = null; // per-run edge dedup across batches
  private cppMacroNames: Set<string> | null = null; // lazy superset of C/C++ macro names for O(1) gate
  private cppPureMacroNames: Set<string> | null = null; // lazy C/C++ macro names with no callable collision
  private cppClassQualifiedNames: Set<string> | null = null; // lazy C/C++ class/struct/union qualifiedNames
  private cppNamespaceQualifiedNames: Set<string> | null = null; // lazy C/C++ namespace qualifiedNames
  private cppTypeAliasNames: Set<string> | null = null; // lazy C/C++ type_alias names
  private cppPureHeaderNamespaces: { names: Set<string>; headerQualifiedNames: Set<string> } | null = null;
  // Sync-mode indexed point-lookup memos (avoid full-table scans on small syncs;
  // auto-promote to the full Sets above once distinct probes reach 2,000).
  private cppMacroNameMemo = new Map<string, boolean>();
  private cppPureMacroNameMemo = new Map<string, boolean>();
  private cppTypeAliasNameMemo = new Map<string, boolean>();
  private cppClassQualifiedNameMemo = new Map<string, boolean>();
  private cppNamespaceQualifiedNameMemo = new Map<string, boolean>();
  private cppPureNamespaceNameMemo = new Map<string, boolean>();
  private cppHeaderNamespaceQualifiedMemo = new Map<string, boolean>();
  private hasAnyCppImportNodesCache: boolean | null = null;
  private fileCache: LRUCache<string, string | null>; // per-file content cache
  private fileExistsMemo = new Map<string, boolean>(); // bounded negative/positive memo for fileExists
  private readonly textCache = new ResolutionTextCache();
  private readonly cppReceiverCache = new CppReceiverDeclarationCache();
  private importMappingCache: LRUCache<string, ImportMapping[]>;
  private reExportCache: LRUCache<string, ReExport[]>;
  private nameCache: LRUCache<string, Node[]>; // name → nodes cache
  private nameCountCache: LRUCache<string, number>; // name → covering-index row count cache
  private lowerNameCache: LRUCache<string, Node[]>; // lower(name) → nodes cache
  private qualifiedNameCache: LRUCache<string, Node[]>; // qualified_name → nodes cache
  private supertypeNodeCache: LRUCache<string, Node[]>;
  private methodMatchCache: LRUCache<string, Node[]>;
  private methodOwnerIndexCache: LRUCache<string, Map<string, Node[]>>;
  private nodesByKindCache = new Map<Node['kind'], Node[]>();
  private supertypeGeneration = 0;
  private staticEdgeSnapshot = false;
  private supertypeInProgress = new Set<string>();
  private supertypeMemo = new Map<string, { generation: number; values: string[]; declared: boolean }>();
  private readonly equivalenceCachesEnabled =
    process.env.CODEGRAPH_NO_RESOLVE_EQUIVALENCE_CACHE !== '1';
  private knownNames: Set<string> | null = null; // all known symbol names for fast pre-filtering
  private knownLowerNames: Set<string> | null = null; // lazy lowercased knownNames for O(1) fuzzy miss skip
  private indexedNames: IndexedNameLookup | null = null;
  private knownFiles: Set<string> | null = null;
  private allFilesCache: string[] | null = null;
  private cachesWarmed = false;
  // tsconfig/jsconfig path-alias map. `undefined` = not yet computed,
  // `null` = computed and absent. Treated as immutable for the
  // resolver's lifetime; callers re-create the resolver if config changes.
  private projectAliases: AliasMap | null | undefined = undefined;
  // go.mod module path. Same lazy/immutable convention as projectAliases.
  private goModule: GoModule | null | undefined = undefined;
  // Monorepo workspace member packages. Same lazy/immutable convention.
  private workspacePackages: WorkspacePackages | null | undefined = undefined;

  constructor(projectRoot: string, queries: QueryBuilder) {
    this.projectRoot = projectRoot;
    this.queries = queries;

    const limit = resolveCacheLimit();
    // The content cache is heavier (full file text), so we give it a
    // smaller budget than the metadata caches.
    const contentLimit = Math.max(64, Math.floor(limit / 5));
    this.nodeCache = new LRUCache(Math.min(limit, 2_000));
    this.nodeByIdCache = new LRUCache(Math.max(limit * 4, 20_000));
    this.nodeKindCache = new LRUCache(200_000);
    this.fileCache = new LRUCache(Math.min(contentLimit, 256));
    this.importMappingCache = new LRUCache(limit);
    this.reExportCache = new LRUCache(limit);
    this.nameCache = new LRUCache(limit, {
      maxWeight: ReferenceResolver.NAME_CACHE_MAX_TOTAL_ROWS,
      weightOf: (nodes) => Math.max(1, nodes.length),
    });
    this.nameCountCache = new LRUCache(Math.max(limit * 4, 16_384));
    this.lowerNameCache = new LRUCache(Math.min(limit, 1_000), {
      maxWeight: ReferenceResolver.LOWER_NAME_CACHE_MAX_TOTAL_ROWS,
      weightOf: (nodes) => Math.max(1, nodes.length),
    });
    this.qualifiedNameCache = new LRUCache(limit);
    this.supertypeNodeCache = new LRUCache(limit);
    this.methodMatchCache = new LRUCache(limit);
    this.methodOwnerIndexCache = new LRUCache(limit, {
      maxWeight: ReferenceResolver.NAME_CACHE_MAX_TOTAL_ROWS,
      weightOf: (ownerIndex) => {
        let total = 0;
        for (const bucket of ownerIndex.values()) total += bucket.length;
        return Math.max(1, total);
      },
    });

    this.context = this.createContext();
  }

  /**
   * Initialize the resolver (detect frameworks, etc.)
   */
  initialize(): void {
    this.invalidateExternalCaches();
    this.clearCaches();
    // Frameworks keep WeakMap caches keyed by context (RN, Swift/ObjC, Rust).
    // A new context prevents a scope switch or reindex from reusing old maps.
    this.context = this.createContext();
    this.frameworkScopeKey = getLanguageScopeKey();
    this.frameworkDiagnostics = [];
    this.frameworks = detectFrameworks(this.context, (framework, error) => {
      this.frameworkDiagnostics.push({
        severity: 'error',
        code: 'framework_detection_failed',
        message: `Framework detection '${framework}' failed: ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          `The index may be incomplete.`,
      });
    });
    this.clearCaches();
    this.frameworksDirty = false;
  }

  /** Invalidate cheaply now; defer framework/context rebuilding until actually needed. */
  invalidateExternalCaches(): void {
    this.queries.invalidateExternalCaches();
    const epoch = this.queries.getExternalCacheEpoch();
    if (epoch === this.externalCacheEpoch) return;
    this.externalCacheEpoch = epoch;
    this.clearCaches();
    this.frameworksDirty = true;
  }

  private ensureFrameworkScope(): void {
    this.invalidateExternalCaches();
    if (this.frameworksDirty || this.frameworkScopeKey !== getLanguageScopeKey()) this.initialize();
  }

  /**
   * Run each framework resolver's cross-file finalization pass and persist
   * the returned node updates. Idempotent — safe to call after every indexAll
   * and every incremental sync. Returns the number of nodes updated.
   *
   * Caches are cleared before/after so the post-extract pass sees fresh DB
   * state and downstream queries see the updated names.
   */
  runPostExtract(): number {
    this.ensureFrameworkScope();
    let updated = 0;
    this.clearCaches();
    for (const fw of this.frameworks) {
      if (!fw.postExtract || !isFrameworkEnabled(fw)) continue;
      try {
        const nodes = fw.postExtract(this.context);
        for (const node of nodes) {
          if (!isLanguageEnabled(node.language)) continue;
          this.queries.updateNode(node);
          updated++;
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.frameworkDiagnostics.push({
          severity: 'error',
          code: 'framework_post_extract_failed',
          message: `Framework post-processing '${fw.name}' failed: ${error}. ` +
            `The index may be incomplete.`,
        });
        logDebug(`Framework '${fw.name}' postExtract failed`, { error });
      }
    }
    if (updated > 0) this.clearCaches();
    return updated;
  }

  /** Node finalization failures must not be advertised as symbol-ready. */
  hasPostExtractErrors(): boolean {
    return this.frameworkDiagnostics.length > 0;
  }

  /**
   * Pre-build lightweight caches for resolution.
   * Node lookups are now handled by indexed SQLite queries instead of
   * loading all nodes into memory (which caused OOM on large codebases).
   * We cache the set of known symbol names for fast pre-filtering.
   */
  warmCaches(diagnostics?: ResolutionDiagnostics, nameLookup: NameLookupMode = 'full'): void {
    this.ensureFrameworkScope();
    // Reuse a complete Set if already available. An indexed epoch must be
    // promoted before a later bulk call; it is never a partial knownNames Set.
    const indexed = nameLookup === 'indexed' && this.knownNames === null;
    const ready = this.cachesWarmed || (indexed && this.indexedNames !== null && this.knownFiles !== null);
    if (diagnostics) {
      diagnostics.cache = ready ? 'warm' : 'cold';
      diagnostics.knownFiles = this.knownFiles?.size ?? 0;
      diagnostics.knownNames = indexed ? 'not-loaded' : this.knownNames?.size ?? 0;
      diagnostics.nameLookup = indexed ? 'indexed' : 'full';
      diagnostics.nameCacheEntries = indexed ? this.indexedNames?.size ?? 0 : 0;
    }
    if (ready) return;

    // Only cache the set of known file paths (lightweight string set)
    if (this.knownFiles === null) {
      const files = measureResolution(diagnostics, 'fileNamesLoadMs', () => this.queries.getAllFilePaths());
      this.allFilesCache = files;
      this.knownFiles = measureResolution(diagnostics, 'fileNamesSetMs', () => new Set(files));
    }
    if (diagnostics) diagnostics.knownFiles = this.knownFiles.size;

    if (indexed) {
      this.indexedNames ??= new IndexedNameLookup(name => this.queries.hasNodeName(name));
      return;
    }

    // Cache all distinct symbol names for fast pre-filtering (just strings, not full nodes)
    const names = measureResolution(diagnostics, 'symbolNamesLoadMs', () => this.queries.getAllNodeNames());
    this.knownNames = measureResolution(diagnostics, 'symbolNamesSetMs', () => new Set(names));
    if (diagnostics) diagnostics.knownNames = this.knownNames.size;

    this.indexedNames = null;
    this.cachesWarmed = true;
  }

  /**
   * Seed the known file-path cache from an already-loaded tracked file list
   * (e.g. modify-only incremental sync where no files were added or removed),
   * avoiding a redundant `SELECT path FROM files ORDER BY path` scan.
   */
  seedKnownFiles(filePaths: readonly string[]): void {
    if (this.knownFiles !== null || filePaths.length === 0) return;
    const copy = [...filePaths];
    this.allFilesCache = copy;
    this.knownFiles = new Set(copy);
  }

  /**
   * Clear internal caches
   */
  /** Read-only worker connections observe a static edge snapshot between recycles. */
  setStaticEdgeSnapshot(enabled: boolean): void {
    this.staticEdgeSnapshot = enabled;
  }

  /** Expose the resolution context for read-only synthesis passes in workers. */
  getContext(): ResolutionContext {
    return this.context;
  }

  /** Advance the supertype generation after a worker reopens a newer SQLite snapshot. */
  invalidateSupertypeCaches(): void {
    this.supertypeGeneration++;
    if (this.supertypeMemo.size > 50_000) this.supertypeMemo.clear();
    if (this.context) clearNameMatcherSupertypeMemos(this.context);
  }

  /** Refresh project configuration even when source bytes have not changed. */
  resetProjectConfiguration(): void {
    this.projectAliases = undefined;
    this.goModule = undefined;
    this.workspacePackages = undefined;
    clearImportMappingCache();
    this.initialize();
  }

  clearCaches(): void {
    this.nodeCache.clear();
    this.nodeByIdCache.clear();
    this.nodeKindCache.clear();
    this.cppMacroNames = null;
    this.cppPureMacroNames = null;
    this.cppClassQualifiedNames = null;
    this.cppNamespaceQualifiedNames = null;
    this.cppTypeAliasNames = null;
    this.cppPureHeaderNamespaces = null;
    this.cppMacroNameMemo.clear();
    this.cppPureMacroNameMemo.clear();
    this.cppTypeAliasNameMemo.clear();
    this.cppClassQualifiedNameMemo.clear();
    this.cppNamespaceQualifiedNameMemo.clear();
    this.cppPureNamespaceNameMemo.clear();
    this.cppHeaderNamespaceQualifiedMemo.clear();
    this.hasAnyCppImportNodesCache = null;
    this.fileCache.clear();
    this.fileExistsMemo.clear();
    this.textCache.clear();
    this.cppReceiverCache.clear();
    this.importMappingCache.clear();
    this.reExportCache.clear();
    this.nameCache.clear();
    this.nameCountCache.clear();
    this.lowerNameCache.clear();
    this.qualifiedNameCache.clear();
    this.supertypeNodeCache.clear();
    this.methodMatchCache.clear();
    this.methodOwnerIndexCache.clear();
    this.nodesByKindCache.clear();
    this.supertypeMemo.clear();
    this.supertypeGeneration++;
    this.knownNames = null;
    this.knownLowerNames = null;
    this.indexedNames = null;
    this.knownFiles = null;
    this.allFilesCache = null;
    this.cachesWarmed = false;
    // Drop the canonical-path (realpath) cache so a repointed symlink is
    // reflected on the next resolve pass rather than serving a stale canonical.
    clearCanonicalCache();
    if (this.context) {
      clearCppTypeAliasMemos(this.context);
      clearCppConstructorMemos(this.context);
      clearCppSupertypeMemos(this.context);
      clearCppNamespaceMemos(this.context);
      clearCppTemplateMemos(this.context);
      clearCppRawStringMemos(this.context);
      clearCppMacroVisibility(this.context);
      clearCppIncluderMemos(this.context);
      clearImportPathCache(this.context);
      clearNameMatcherMemos(this.context);
    }
  }

  // Real hot symbols on large C++ repos (`Get`, `base`, `SetUp`, `TearDown`,
  // `blink`, `ash`, `Create`, `AddObserver`) hold 2k–15k rows and are queried
  // hundreds of times per batch; pathological macro/test symbols (`TEST_F`
  // 189k, `TEST` 45k, `operator=` 55k) sit well above 25k and stay uncached.
  private static readonly NAME_CACHE_MAX_ROWS_PER_KEY = 25_000;
  private static readonly NAME_CACHE_MAX_TOTAL_ROWS = 500_000;
  private static readonly LOWER_NAME_CACHE_MAX_TOTAL_ROWS = 200_000;

  private cacheNameEntry(name: string, nodes: Node[]): void {
    this.nameCountCache.set(name, nodes.length);
    if (nodes.length > ReferenceResolver.NAME_CACHE_MAX_ROWS_PER_KEY) {
      return;
    }
    this.nameCache.set(name, nodes);
  }

  /**
   * True when `name` is provably absent from `nodes`. Uses `knownNames` in bulk
   * mode, or `indexedNames.peek()` + `nameCountCache` + covering-index
   * `hasNodeName` in indexed sync mode without skewing `IndexedNameLookup`
   * probe/hit diagnostics.
   */
  private isKnownAbsentName(name: string): boolean {
    if (this.knownNames !== null) {
      if (!this.knownNames.has(name)) {
        this.nameCountCache.set(name, 0);
        return true;
      }
      return false;
    }
    if (this.indexedNames !== null) {
      const peeked = this.indexedNames.peek(name);
      if (peeked !== undefined) {
        if (!peeked) this.nameCountCache.set(name, 0);
        return !peeked;
      }
      const cachedCount = this.nameCountCache.get(name);
      if (cachedCount !== undefined) {
        return cachedCount === 0;
      }
      if (typeof this.queries.hasNodeName === 'function') {
        const exists = this.queries.hasNodeName(name);
        if (!exists) {
          this.nameCountCache.set(name, 0);
          return true;
        }
      }
    }
    return false;
  }

  /** Fast canonical path: indexed paths in `knownFiles` are already canonical POSIX paths. */
  private canonicalIndexedPath(filePath: string): string {
    return this.knownFiles?.has(filePath) ? filePath : canonicalFilePath(this.projectRoot, filePath);
  }

  /**
   * Create the resolution context
   */
  private createContext(): ResolutionContext {
    return {
      getNodesInFile: (filePath: string) => {
        // Canonicalize so a path reaching the file via a symlink resolves to
        // the same canonical (realpath-relative) key the file was indexed under.
        // Indexed paths already in `knownFiles` skip `canonicalFilePath` (`fs.realpathSync`).
        const c = this.canonicalIndexedPath(filePath);
        if (!this.nodeCache.has(c)) {
          this.nodeCache.set(c, this.queries.getNodesByFile(c));
        }
        return this.nodeCache.get(c)!;
      },

      getNodeById: (id: string) => this.nodeById(id),

      getNodesByName: (name: string) => {
        const cached = this.nameCache.get(name);
        if (cached !== undefined) return cached;
        if (this.isKnownAbsentName(name)) {
          return [];
        }
        const result = this.queries.getNodesByName(name);
        this.cacheNameEntry(name, result);
        return result;
      },

      isAbsentName: (name: string) => this.isKnownAbsentName(name),

      countNodesByName: (name: string) => {
        const cachedCount = this.nameCountCache.get(name);
        if (cachedCount !== undefined) return cachedCount;
        const cachedNodes = this.nameCache.get(name);
        if (cachedNodes !== undefined) {
          this.nameCountCache.set(name, cachedNodes.length);
          return cachedNodes.length;
        }
        if (this.isKnownAbsentName(name)) {
          return 0;
        }
        const count =
          typeof this.queries.countNodesByName === 'function'
            ? this.queries.countNodesByName(name)
            : this.queries.getNodesByName(name).length;
        this.nameCountCache.set(name, count);
        return count;
      },

      getCppNamespaceMacrosSnapshot: () =>
        typeof this.queries.getCppNamespaceMacrosCache === 'function'
          ? this.queries.getCppNamespaceMacrosCache()
          : null,

      saveCppNamespaceMacrosSnapshot: (snapshot) => {
        if (typeof this.queries.saveCppNamespaceMacrosCache === 'function') {
          this.queries.saveCppNamespaceMacrosCache(snapshot);
        }
      },

      getMethodMatches: (typeName: string, methodName: string, language) => {
        if (!this.equivalenceCachesEnabled) {
          const want = `${typeName}::${methodName}`;
          return this.queries
            .getNodesByName(methodName)
            .filter(
              (candidate) =>
                candidate.kind === 'method' &&
                candidate.language === language &&
                (
                  candidate.qualifiedName === want ||
                  candidate.qualifiedName.endsWith(`::${want}`)
                )
            );
        }
        const cacheKey = `${language}\0${typeName}::${methodName}`;
        const cached = this.methodMatchCache.get(cacheKey);
        if (cached !== undefined) return cached;

        const want = `${typeName}::${methodName}`;
        let matches: Node[];
        if (!methodName.includes(':') && !typeName.endsWith('::')) {
          // Check `methodOwnerIndexCache` BEFORE `nameCache` so high-fanout
          // methods (`init`, `reset`, `is_valid`) do not trigger 70ms SQLite
          // `getNodesByName` re-queries when `nameCache` evicts them while
          // their per-owner index is still warm.
          const ownerIndexKey = `${language}\0${methodName}`;
          let ownerIndex = this.methodOwnerIndexCache.get(ownerIndexKey);
          if (!ownerIndex) {
            let candidates = this.nameCache.get(methodName);
            if (candidates === undefined) {
              if (this.isKnownAbsentName(methodName)) {
                candidates = [];
              } else {
                candidates = this.queries.getNodesByName(methodName);
                this.cacheNameEntry(methodName, candidates);
              }
            }
            ownerIndex = new Map<string, Node[]>();
            for (const candidate of candidates) {
              if (candidate.kind !== 'method' || candidate.language !== language) continue;
              const qualifiedName = candidate.qualifiedName;
              const lastSeparator = qualifiedName.lastIndexOf('::');
              if (lastSeparator < 0) continue;
              const ownerSeparator = qualifiedName.lastIndexOf('::', lastSeparator - 1);
              const key =
                ownerSeparator < 0
                  ? qualifiedName
                  : qualifiedName.slice(ownerSeparator + 2);
              const bucket = ownerIndex.get(key);
              if (bucket) bucket.push(candidate);
              else ownerIndex.set(key, [candidate]);
            }
            this.methodOwnerIndexCache.set(ownerIndexKey, ownerIndex);
          }
          if (typeName.includes('::')) {
            // Every qualifiedName matching `want` or `::${want}` shares the
            // exact same last two segments (`shortOwner::methodName`), letting
            // qualified types probe the tiny owner bucket instead of scanning
            // 20k+ method rows linearly.
            const shortOwner = typeName.slice(typeName.lastIndexOf('::') + 2);
            const bucket = ownerIndex.get(`${shortOwner}::${methodName}`);
            if (!bucket || bucket.length === 0) {
              matches = [];
            } else {
              matches = [];
              for (let i = 0; i < bucket.length; i++) {
                const candidate = bucket[i]!;
                const qualifiedName = candidate.qualifiedName;
                if (
                  qualifiedName === want ||
                  qualifiedName.endsWith(`::${want}`)
                ) {
                  matches.push(candidate);
                }
              }
            }
          } else {
            matches = ownerIndex.get(want) ?? [];
          }
        } else {
          // Preserve the exact legacy scan for ObjC selectors (`:`) or
          // degenerate trailing-`::` shapes.
          let candidates = this.nameCache.get(methodName);
          if (candidates === undefined) {
            if (this.isKnownAbsentName(methodName)) {
              candidates = [];
            } else {
              candidates = this.queries.getNodesByName(methodName);
              this.cacheNameEntry(methodName, candidates);
            }
          }
          matches = [];
          for (const candidate of candidates) {
            if (candidate.kind !== 'method' || candidate.language !== language) continue;
            const qualifiedName = candidate.qualifiedName;
            if (
              qualifiedName === want ||
              qualifiedName.endsWith(`::${want}`)
            ) {
              matches.push(candidate);
            }
          }
        }

        this.methodMatchCache.set(cacheKey, matches);
        return matches;
      },

      getNodesByQualifiedName: (qualifiedName: string) => {
        const cached = this.qualifiedNameCache.get(qualifiedName);
        if (cached !== undefined) return cached;
        const result = this.queries.getNodesByQualifiedNameExact(qualifiedName);
        this.qualifiedNameCache.set(qualifiedName, result);
        return result;
      },

      hasCppClassQualifiedName: (qualifiedName: string) => {
        if (this.cppClassQualifiedNames !== null) {
          return this.cppClassQualifiedNames.has(qualifiedName);
        }
        if (
          this.indexedNames !== null &&
          typeof this.queries.hasCppClassQualifiedNameExact === 'function' &&
          this.cppClassQualifiedNameMemo.size < 2_000
        ) {
          const hit = this.cppClassQualifiedNameMemo.get(qualifiedName);
          if (hit !== undefined) return hit;
          const ok = this.queries.hasCppClassQualifiedNameExact(qualifiedName);
          this.cppClassQualifiedNameMemo.set(qualifiedName, ok);
          return ok;
        }
        this.cppClassQualifiedNames =
          typeof this.queries.getCppClassQualifiedNames === 'function'
            ? this.queries.getCppClassQualifiedNames()
            : new Set();
        return this.cppClassQualifiedNames.has(qualifiedName);
      },

      hasCppNamespaceQualifiedName: (qualifiedName: string) => {
        if (this.cppNamespaceQualifiedNames !== null) {
          return this.cppNamespaceQualifiedNames.has(qualifiedName);
        }
        if (
          this.indexedNames !== null &&
          typeof this.queries.hasCppNamespaceQualifiedNameExact === 'function' &&
          this.cppNamespaceQualifiedNameMemo.size < 2_000
        ) {
          const hit = this.cppNamespaceQualifiedNameMemo.get(qualifiedName);
          if (hit !== undefined) return hit;
          const ok = this.queries.hasCppNamespaceQualifiedNameExact(qualifiedName);
          this.cppNamespaceQualifiedNameMemo.set(qualifiedName, ok);
          return ok;
        }
        this.cppNamespaceQualifiedNames =
          typeof this.queries.getCppNamespaceQualifiedNames === 'function'
            ? this.queries.getCppNamespaceQualifiedNames()
            : new Set();
        return this.cppNamespaceQualifiedNames.has(qualifiedName);
      },

      getCppPureHeaderNamespaces: () => {
        if (this.cppPureHeaderNamespaces === null) {
          this.cppPureHeaderNamespaces =
            typeof this.queries.getCppPureHeaderNamespaces === 'function'
              ? this.queries.getCppPureHeaderNamespaces()
              : { names: new Set(), headerQualifiedNames: new Set() };
        }
        return this.cppPureHeaderNamespaces;
      },

      isCppPureNamespaceName: (name: string) => {
        if (this.cppPureHeaderNamespaces !== null) {
          return this.cppPureHeaderNamespaces.names.has(name);
        }
        if (
          this.indexedNames !== null &&
          typeof this.queries.isCppPureNamespaceNameExact === 'function' &&
          this.cppPureNamespaceNameMemo.size < 2_000
        ) {
          const hit = this.cppPureNamespaceNameMemo.get(name);
          if (hit !== undefined) return hit;
          const ok = this.queries.isCppPureNamespaceNameExact(name);
          this.cppPureNamespaceNameMemo.set(name, ok);
          return ok;
        }
        this.cppPureHeaderNamespaces =
          typeof this.queries.getCppPureHeaderNamespaces === 'function'
            ? this.queries.getCppPureHeaderNamespaces()
            : { names: new Set(), headerQualifiedNames: new Set() };
        return this.cppPureHeaderNamespaces.names.has(name);
      },

      isCppHeaderNamespaceQualified: (qualifiedName: string) => {
        if (this.cppPureHeaderNamespaces !== null) {
          return this.cppPureHeaderNamespaces.headerQualifiedNames.has(qualifiedName);
        }
        if (
          this.indexedNames !== null &&
          typeof this.queries.isCppHeaderNamespaceQualifiedExact === 'function' &&
          this.cppHeaderNamespaceQualifiedMemo.size < 2_000
        ) {
          const hit = this.cppHeaderNamespaceQualifiedMemo.get(qualifiedName);
          if (hit !== undefined) return hit;
          const ok = this.queries.isCppHeaderNamespaceQualifiedExact(qualifiedName);
          this.cppHeaderNamespaceQualifiedMemo.set(qualifiedName, ok);
          return ok;
        }
        this.cppPureHeaderNamespaces =
          typeof this.queries.getCppPureHeaderNamespaces === 'function'
            ? this.queries.getCppPureHeaderNamespaces()
            : { names: new Set(), headerQualifiedNames: new Set() };
        return this.cppPureHeaderNamespaces.headerQualifiedNames.has(qualifiedName);
      },

      getNodesByKind: (kind: Node['kind']) => {
        if (!this.equivalenceCachesEnabled) {
          return this.queries.getNodesByKind(kind);
        }
        const cached = this.nodesByKindCache.get(kind);
        if (cached !== undefined) return cached;
        const result = this.queries.getNodesByKind(kind);
        this.nodesByKindCache.set(kind, result);
        return result;
      },

      iterateNodesByKind: (kind: Node['kind']) => this.queries.iterateNodesByKind(kind),
      getCppIncludeNodes: () => this.queries.getCppIncludeNodes(),
      iterateCppIncludeNodes: () => this.queries.iterateCppIncludeNodes(),
      getCppIncludeEdges: () =>
        typeof this.queries.getCppIncludeEdges === 'function'
          ? this.queries.getCppIncludeEdges()
          : [],
      preferFullCppIncludeGraph: () => this.indexedNames === null,
      getCppDirectIncludeTargetsForFile:
        typeof this.queries.getCppDirectIncludeTargetsForFile === 'function'
          ? (filePath: string) => this.queries.getCppDirectIncludeTargetsForFile(filePath)
          : undefined,
      getCppPendingIncludesForFile:
        typeof this.queries.getCppPendingIncludesForFile === 'function'
          ? (filePath: string) => this.queries.getCppPendingIncludesForFile(filePath)
          : undefined,
      getCppImportNodesForFile:
        typeof this.queries.getCppImportNodesForFile === 'function'
          ? (filePath: string) => {
              if (this.hasAnyCppImportNodesCache === null) {
                this.hasAnyCppImportNodesCache =
                  typeof this.queries.hasAnyCppImportNodes === 'function'
                    ? this.queries.hasAnyCppImportNodes()
                    : true;
              }
              return this.hasAnyCppImportNodesCache
                ? this.queries.getCppImportNodesForFile(filePath)
                : [];
            }
          : undefined,
      iterateCppUnresolvedIncludes: () =>
        typeof this.queries.iterateCppUnresolvedIncludes === 'function'
          ? this.queries.iterateCppUnresolvedIncludes()
          : [][Symbol.iterator](),

      resolveImport: (ref: UnresolvedRef) =>
        resolveViaImport(ref, this.context) ??
        (ref.referenceKind === 'imports' ? matchByFilePath(ref, this.context) : null),

      fileExists: (filePath: string) => {
        // Fast path 1: already-canonical indexed path in `knownFiles`.
        if (this.knownFiles?.has(filePath)) return true;
        // Fast path 2: memoized negative/positive lookup.
        const memoHit = this.fileExistsMemo.get(filePath);
        if (memoHit !== undefined) return memoHit;

        // Fast path 3: pure in-memory POSIX normalization against `knownFiles`
        // (covers virtual DB-only tests without disk I/O).
        let normalized = filePath.includes('\\') ? filePath.replace(/\\/g, '/') : filePath;
        if (normalized.includes('..') || normalized.includes('./') || normalized.includes('//')) {
          normalized = path.posix.normalize(normalized);
        }
        let exists = false;
        if (normalized !== filePath && this.knownFiles?.has(normalized)) {
          exists = true;
        } else {
          // Check `fs.existsSync` directly instead of calling `canonicalFilePath`
          // (`fs.realpathSync`): `existsSync` follows symlinks and avoids throwing
          // ENOENT exceptions + polluting `canonicalCache` on missing `#include`s.
          const fullPath = path.resolve(this.projectRoot, normalized);
          try {
            exists = fs.existsSync(fullPath);
          } catch (error) {
            logDebug('Error checking file existence', { filePath, error: String(error) });
            exists = false;
          }
        }
        if (this.fileExistsMemo.size >= 200_000) this.fileExistsMemo.clear();
        this.fileExistsMemo.set(filePath, exists);
        return exists;
      },

      readFile: (filePath: string) => {
        const c = this.canonicalIndexedPath(filePath);
        if (this.fileCache.has(c)) {
          return this.fileCache.get(c)!;
        }

        const fullPath = path.join(this.projectRoot, c);
        try {
          const content = fs.readFileSync(fullPath, 'utf-8');
          this.fileCache.set(c, content);
          return content;
        } catch (error) {
          logDebug('Failed to read file for resolution', { filePath, error: String(error) });
          this.fileCache.set(c, null);
          return null;
        }
      },

      scanFile: (filePath: string) => {
        const c = this.canonicalIndexedPath(filePath);
        if (this.fileCache.has(c)) {
          return this.fileCache.get(c)!;
        }
        const fullPath = path.join(this.projectRoot, c);
        try {
          return fs.readFileSync(fullPath, 'utf-8');
        } catch {
          return null;
        }
      },

      getFileLines: (filePath: string) => {
        // Always obtain the resolver's current content first. If the file
        // cache was evicted/refilled, a same-path edit cannot hit stale lines.
        const source = this.context.readFile(filePath);
        return source === null ? null : this.textCache.fileLines(source);
      },

      getCppReceiverDeclarations: (filePath: string, receiver: string) => {
        const source = this.context.readFile(filePath);
        return source === null ? null : this.cppReceiverCache.get(source, receiver);
      },

      getNameWords: (name: string) => this.textCache.nameWords(name),
      getLowerNameWords: (name: string) => this.textCache.lowerNameWords(name),

      getProjectRoot: () => this.projectRoot,

      getAllFiles: () => {
        if (this.allFilesCache === null) {
          this.allFilesCache = this.queries.getAllFilePaths();
          if (this.knownFiles === null) {
            this.knownFiles = new Set(this.allFilesCache);
          }
        }
        return this.allFilesCache;
      },

      listDirectories: (relativePath: string) => {
        const target = relativePath === '.' || relativePath === ''
          ? this.projectRoot
          : path.join(this.projectRoot, relativePath);
        try {
          return fs
            .readdirSync(target, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
        } catch (error) {
          logDebug('Failed to list directory for resolution', {
            relativePath,
            error: String(error),
          });
          return [];
        }
      },

      getNodesByLowerName: (lowerName: string) => {
        if (this.knownNames !== null) {
          if (this.knownLowerNames === null) {
            const lower = new Set<string>();
            for (const name of this.knownNames) lower.add(name.toLowerCase());
            this.knownLowerNames = lower;
          }
          if (!this.knownLowerNames.has(lowerName)) return [];
        }
        const cached = this.lowerNameCache.get(lowerName);
        if (cached !== undefined) return cached;
        const result = this.queries.getNodesByLowerName(lowerName);
        if (result.length <= ReferenceResolver.NAME_CACHE_MAX_ROWS_PER_KEY) {
          this.lowerNameCache.set(lowerName, result);
        }
        return result;
      },

      getSupertypes: (typeName: string, language) => {
        const memoKey = `${language}\0${typeName}`;
        if (this.supertypeInProgress.has(memoKey)) return [];
        if (this.equivalenceCachesEnabled) {
          const memoized = this.supertypeMemo.get(memoKey);
          if (memoized?.generation === this.supertypeGeneration) {
            return memoized.values;
          }
        }
        // Union the `implements`/`extends` targets of every same-named type node.
        // Matching by simple name (not id) reconciles a type declared in one node
        // (`KF::Builder`) with conformance declared in a separate extension node
        // (`KF.Builder: KFOptionSetter`) — both have name `Builder`.
        const typeNodes = this.getSupertypeNodes(typeName, language);
        if (typeNodes.length === 0) {
          if (!this.equivalenceCachesEnabled) return [];
          this.supertypeMemo.set(memoKey, {
            generation: this.supertypeGeneration,
            values: [],
            declared: false,
          });
          return [];
        }
        const supertypes = new Set<string>();
        let declared = false;
        this.supertypeInProgress.add(memoKey);
        try {
          for (const tn of typeNodes) {
            const edges = this.queries.getOutgoingEdges(tn.id, ['implements', 'extends']);
            declared ||= edges.length > 0;
            for (const edge of edges) {
              const target = this.nodeById(edge.target);
              if (target?.name && target.name !== typeName) supertypes.add(language === 'cpp' ? target.qualifiedName : target.name);
            }
            if (language === 'cpp') {
              // In a first/full pass the inheritance references are extracted but
              // their edges may not be persisted yet. Read that same pending
              // relation instead of making method resolution depend on batch order
              // (or on a previous sync having already populated the extends edge).
              const pendingBases = this.queries.getPendingSupertypes(tn.id);
              declared ||= pendingBases.length > 0;
              for (const pending of pendingBases) {
                const resolved = this.resolveOne({...pending, filePath:tn.filePath, language:tn.language});
                const target = resolved && this.nodeById(resolved.targetNodeId);
                if (target && SUPERTYPE_BEARING_KINDS.has(target.kind) && target.language === language
                  && target.name !== typeName) supertypes.add(target.qualifiedName);
              }
            }
          }
        } finally { this.supertypeInProgress.delete(memoKey); }
        const values = [...supertypes];
        if (this.equivalenceCachesEnabled) {
          this.supertypeMemo.set(memoKey, {
            generation: this.supertypeGeneration,
            values,
            declared,
          });
          if (this.supertypeMemo.size > 50_000) {
            this.supertypeMemo.clear();
            this.supertypeMemo.set(memoKey, {
              generation: this.supertypeGeneration,
              values,
              declared,
            });
          }
        }
        return values;
      },

      hasCppInheritance: (typeName: string) => {
        const key = `cpp\0${typeName}`;
        if (this.supertypeInProgress.has(key)) return true; // incomplete recursive evidence
        this.context.getSupertypes!(typeName, 'cpp');
        const memoized = this.supertypeMemo.get(key);
        if (this.equivalenceCachesEnabled && memoized?.generation === this.supertypeGeneration) return memoized.declared;
        // Debug cache-off mode must give the same answer, without retaining an
        // extra graph cache. Normally the preceding failed lookup already
        // supplied both resolved and pending bases to the existing memo.
        const types = this.getSupertypeNodes(typeName, 'cpp');
        return types.some(n =>
          (this.queries.getOutgoingEdges(n.id, ['extends', 'implements']).length > 0 || this.queries.getPendingSupertypes(n.id).length > 0));
      },

      getImportMappings: (filePath: string, language) => {
        const cacheKey = filePath;
        const cached = this.importMappingCache.get(cacheKey);
        if (cached) return cached;

        const content = this.context.readFile(filePath);
        if (!content) {
          this.importMappingCache.set(cacheKey, []);
          return [];
        }

        const mappings = extractImportMappings(filePath, content, language);
        this.importMappingCache.set(cacheKey, mappings);
        return mappings;
      },

      getProjectAliases: () => {
        if (this.projectAliases === undefined) {
          this.projectAliases = loadProjectAliases(this.projectRoot);
        }
        return this.projectAliases;
      },

      getGoModule: () => {
        if (this.goModule === undefined) {
          this.goModule = loadGoModule(this.projectRoot);
        }
        return this.goModule;
      },

      getWorkspacePackages: () => {
        if (this.workspacePackages === undefined) {
          this.workspacePackages = loadWorkspacePackages(this.projectRoot);
        }
        return this.workspacePackages;
      },

      getReExports: (filePath: string, language) => {
        const c = this.canonicalIndexedPath(filePath);
        const cached = this.reExportCache.get(c);
        if (cached) return cached;
        const content = this.context.readFile(c);
        if (!content) {
          this.reExportCache.set(c, []);
          return [];
        }
        // Re-exports are a JS/TS-only construct, and what matters is the
        // BARREL file's own language — not the consuming reference's. A
        // `.svelte`/`.vue` consumer threads its own language down the
        // re-export chase, which would make extractReExports() bail on a
        // `.ts` index barrel and silently break the chain (#629). Re-key
        // the parse on the barrel's extension so the chase works no matter
        // what kind of file imports through it.
        const isJsFamily = /\.(?:d\.ts|[cm]?tsx?|[cm]?jsx?)$/i.test(c);
        const reExports = extractReExports(content, isJsFamily ? 'typescript' : language);
        this.reExportCache.set(c, reExports);
        return reExports;
      },

      getCppIncludeDirs: () => {
        return loadCppIncludeDirs(this.projectRoot);
      },

      hasCppTypeAliasName: (name: string) => {
        if (this.cppTypeAliasNames !== null) {
          return this.cppTypeAliasNames.has(name);
        }
        if (
          this.indexedNames !== null &&
          typeof this.queries.hasCppTypeAliasNameExact === 'function' &&
          this.cppTypeAliasNameMemo.size < 2_000
        ) {
          const hit = this.cppTypeAliasNameMemo.get(name);
          if (hit !== undefined) return hit;
          const ok = this.queries.hasCppTypeAliasNameExact(name);
          this.cppTypeAliasNameMemo.set(name, ok);
          return ok;
        }
        this.cppTypeAliasNames =
          typeof this.queries.getCppTypeAliasNames === 'function'
            ? this.queries.getCppTypeAliasNames()
            : new Set();
        return this.cppTypeAliasNames.has(name);
      },

      hasCppFunctionMacroName: (name: string) => {
        if (this.cppMacroNames !== null) {
          return this.cppMacroNames.has(name);
        }
        if (
          this.indexedNames !== null &&
          typeof this.queries.hasCppFunctionMacroNameExact === 'function' &&
          this.cppMacroNameMemo.size < 2_000
        ) {
          const hit = this.cppMacroNameMemo.get(name);
          if (hit !== undefined) return hit;
          const ok = this.queries.hasCppFunctionMacroNameExact(name);
          this.cppMacroNameMemo.set(name, ok);
          return ok;
        }
        this.cppMacroNames =
          typeof this.queries.getCppFunctionMacroNames === 'function'
            ? this.queries.getCppFunctionMacroNames()
            : new Set();
        return this.cppMacroNames.has(name);
      },

      immutableNodes: true,
    };
  }

  /** Type candidates depend on nodes, so share the ordinary node-cache lifetime. */
  private getSupertypeNodes(typeName: string, language: Language): Node[] {
    if (language !== 'c' && language !== 'cpp') {
      return this.context.getNodesByName(typeName)
        .filter(node => SUPERTYPE_BEARING_KINDS.has(node.kind) && node.language === language);
    }
    const key = `${language}\0${typeName}`;
    const cached = this.supertypeNodeCache.get(key);
    if (cached !== undefined) return cached;
    const nodes = this.queries.getSupertypeNodes(typeName, language, language === 'cpp' && typeName.includes('::'));
    this.supertypeNodeCache.set(key, nodes);
    return nodes;
  }

  /** Resolve all unresolved references. */
  resolveAll(
    unresolvedRefs: UnresolvedReference[],
    onProgress?: (current: number, total: number) => void,
    diagnostics?: ResolutionDiagnostics,
    nameLookup: NameLookupMode = 'full',
  ): ResolutionResult {
    // Public/bulk callers retain full prewarming. Explicit scoped sync passes
    // share bounded indexed probes until their cache epoch is invalidated.
    if (diagnostics) diagnostics.refs = unresolvedRefs.length;
    this.warmCaches(diagnostics, nameLookup);
    // Implements/extends edges may have advanced since the previous batch on a
    // writer connection. Read-only workers observe a static snapshot until
    // recycled, so preserve `supertypeMemo` across their 500-ref chunks.
    if (!this.staticEdgeSnapshot) {
      this.supertypeGeneration++;
      if (this.supertypeMemo.size > 50_000) this.supertypeMemo.clear();
      clearNameMatcherSupertypeMemos(this.context);
    }

    const resolved: ResolvedRef[] = [];
    const unresolved: UnresolvedRef[] = [];
    const discarded: UnresolvedRef[] = [];
    const byMethod: Record<string, number> = {};

    // Convert to our internal format, using denormalized fields when available
    const refs: UnresolvedRef[] = measureResolution(diagnostics, 'normalizeMs', () => unresolvedRefs.map((ref) => ({
      rowId: ref.rowId,
      fromNodeId: ref.fromNodeId,
      referenceName: ref.referenceName,
      referenceKind: ref.referenceKind,
      line: ref.line,
      column: ref.column,
      filePath: ref.filePath || this.getFilePathFromNodeId(ref.fromNodeId),
      language: ref.language || this.getLanguageFromNodeId(ref.fromNodeId),
    })));

    const total = refs.length;
    let lastReportedPercent = -1;

    let promotionMs = 0;
    const match = () => {
      for (let i = 0; i < refs.length; i++) {
        const reason = this.indexedNames?.promotionReason ?? 'none';
        if (reason !== 'none') {
          if (diagnostics) diagnostics.namePromotion = reason;
          const started = diagnostics ? performance.now() : 0;
          try { this.warmCaches(diagnostics, 'full'); }
          finally { if (diagnostics) promotionMs += performance.now() - started; }
        }
        const ref = refs[i]!; // Array index is guaranteed to be in bounds
        const profT0 = RESOLVE_PROFILE_ENABLED ? performance.now() : 0;
        const outcome = this.resolveOneDetailed(ref);
        if (RESOLVE_PROFILE_ENABLED) {
          recordRef(
            `${ref.language}:${ref.referenceKind}`,
            ref.referenceName,
            outcome.outcome,
            outcome.outcome === 'resolved' ? outcome.match.resolvedBy : '-',
            performance.now() - profT0,
          );
        }

        if (outcome.outcome === 'resolved') {
          resolved.push(outcome.match);
          byMethod[outcome.match.resolvedBy] = (byMethod[outcome.match.resolvedBy] || 0) + 1;
        } else if (outcome.outcome === 'discarded') {
          discarded.push(ref);
        } else {
          unresolved.push(ref);
        }

        // Report progress every 1% to avoid too many updates
        if (onProgress) {
          const currentPercent = Math.floor((i / total) * 100);
          if (currentPercent > lastReportedPercent) {
            lastReportedPercent = currentPercent;
            onProgress(i + 1, total);
          }
        }
      }

      // Final progress report
      if (onProgress && total > 0) {
        onProgress(total, total);
      }
    };
    try {
      // Capture the original lookup even if promotion drops it mid-pass.
      const lookup = this.indexedNames;
      measureResolution(diagnostics, 'matchMs', () => lookup
        ? lookup.capture(diagnostics, match) : match());
    } finally {
      // The full-name warmup already has its own timers; don't count it twice.
      if (diagnostics) diagnostics.timings.matchMs = Math.max(0, diagnostics.timings.matchMs - promotionMs);
    }
    if (diagnostics) {
      diagnostics.resolved = resolved.length;
      diagnostics.unresolved = unresolved.length;
    }

    return {
      resolved,
      unresolved,
      discarded,
      stats: {
        total: refs.length,
        resolved: resolved.length,
        unresolved: unresolved.length,
        discarded: discarded.length,
        byMethod,
      },
    };
  }

  /**
   * Resolve a worker-owned list without database side effects and drain the
   * deferred conformance queue produced by exactly this list.
   */
  resolveListForAdmission(refs: UnresolvedReference[]): ResolverAdmissionResult {
    const result = this.resolveAll(refs);
    const discardedRowIds: number[] = [];
    const discardedLegacy: UnresolvedRef[] = [];
    for (const ref of result.discarded ?? []) {
      if (ref.rowId !== undefined) {
        discardedRowIds.push(ref.rowId);
      } else {
        discardedLegacy.push(ref);
      }
    }
    return {
      resolved: result.resolved,
      unresolved: result.unresolved,
      discardedRowIds,
      ...(discardedLegacy.length > 0 ? { discardedLegacy } : {}),
      deferredChain: this.deferredChainRefs.splice(0),
      byMethod: result.stats.byMethod,
      ...(RESOLVE_PROFILE_ENABLED ? { profile: drainProfile() } : {}),
    };
  }

  /** Re-admit worker-produced deferred refs in original input order. */
  appendDeferredFromWorkers(refs: UnresolvedRef[]): void {
    this.deferredChainRefs.push(...refs);
  }

  private journalDeferredConformance(refs: readonly UnresolvedRef[]): void {
    const rowIds = refs.flatMap(ref => ref.rowId === undefined ? [] : [ref.rowId]);
    this.queries.journalDeferredConformanceReferences(rowIds);
  }

  /** Exact membership, with the same false result when no lookup is prepared. */
  private hasKnownName(name: string): boolean {
    return this.knownNames ? this.knownNames.has(name) : this.indexedNames?.has(name) ?? false;
  }

  /** Preserve every pre-filter spelling rule; only membership storage varies. */
  private hasAnyPossibleMatch(name: string): boolean {
    if (!this.knownNames && !this.indexedNames) return true; // no pre-filter available

    // Direct name match
    if (this.hasKnownName(name)) return true;

    // For qualified names like "obj.method" or "Class::method", check the parts
    const dotIdx = name.indexOf('.');
    if (dotIdx > 0) {
      const receiver = name.substring(0, dotIdx);
      const member = name.substring(dotIdx + 1);
      if (this.hasKnownName(receiver) || this.hasKnownName(member)) return true;
      // Also check capitalized receiver (instance-method resolution)
      const capitalized = receiver.charAt(0).toUpperCase() + receiver.slice(1);
      if (this.hasKnownName(capitalized)) return true;
      // JVM FQN: `com.example.foo.Bar` — the only useful segment is the
      // last one (`Bar`); the earlier check finds `example.foo.Bar` which
      // never matches a node name.
      const lastDot = name.lastIndexOf('.');
      if (lastDot > dotIdx) {
        const tail = name.substring(lastDot + 1);
        if (tail && this.hasKnownName(tail)) return true;
      }
    }
    const colonIdx = name.indexOf('::');
    if (colonIdx >= 0) {
      const receiver = name.substring(0, colonIdx);
      const member = name.substring(colonIdx + 2);
      if ((receiver && this.hasKnownName(receiver)) || (member && this.hasKnownName(member))) return true;
      const lastColon = name.lastIndexOf('::');
      if (lastColon > colonIdx) {
        const tail = name.substring(lastColon + 2);
        if (tail && this.hasKnownName(tail)) return true;
      }
    }

    // For path-like references (e.g., "snippets/drawer-menu.liquid"), check the filename
    const slashIdx = name.lastIndexOf('/');
    if (slashIdx > 0) {
      const fileName = name.substring(slashIdx + 1);
      if (this.hasKnownName(fileName)) return true;
    }

    return false;
  }

  /**
   * Does `ref.referenceName` match an import declared in its containing
   * file? Used as a pre-filter escape so re-export chain resolution
   * still gets a chance when the name has no project-wide declaration.
   */
  private matchesAnyImport(ref: UnresolvedRef): boolean {
    const imports = this.context.getImportMappings(ref.filePath, ref.language);
    if (imports.length === 0) return false;
    for (const imp of imports) {
      if (
        imp.localName === ref.referenceName ||
        ref.referenceName.startsWith(imp.localName + '.')
      ) {
        return true;
      }
    }
    return false;
  }

  private isPureCppMacroName(name: string): boolean {
    if (this.cppPureMacroNames !== null) {
      return this.cppPureMacroNames.has(name);
    }
    if (
      this.indexedNames !== null &&
      typeof this.queries.isCppPureMacroNameExact === 'function' &&
      this.cppPureMacroNameMemo.size < 2_000
    ) {
      const hit = this.cppPureMacroNameMemo.get(name);
      if (hit !== undefined) return hit;
      const ok = this.queries.isCppPureMacroNameExact(name);
      this.cppPureMacroNameMemo.set(name, ok);
      return ok;
    }
    this.cppPureMacroNames =
      typeof this.queries.getCppPureMacroNames === 'function'
        ? this.queries.getCppPureMacroNames()
        : new Set();
    return this.cppPureMacroNames.has(name);
  }

  /**
   * Resolve a single reference
   */
  resolveOne(ref: UnresolvedRef): ResolvedRef | null {
    const outcome = this.resolveOneDetailed(ref);
    return outcome.outcome === 'resolved' ? outcome.match : null;
  }

  private resolveOneDetailed(
    ref: UnresolvedRef,
  ):
    | { outcome: 'resolved'; match: ResolvedRef }
    | { outcome: 'discarded' }
    | { outcome: 'unresolved' } {
    this.ensureFrameworkScope();
    const pruneMacros = isPruneMacroCallsEnabled();
    // Skip built-in/external references
    if (this.isBuiltInOrExternal(ref)) {
      return pruneMacros ? { outcome: 'discarded' } : { outcome: 'unresolved' };
    }

    // Part 1: Prune C/C++/ObjC macro expansion calls cleanly (0 edges, deleted
    // from unresolved_refs so they do not bloat `status='failed'` rows).
    if (
      pruneMacros &&
      ref.referenceKind === 'calls' &&
      (ref.language === 'c' || ref.language === 'cpp' || ref.language === 'objc') &&
      /^\w+$/.test(ref.referenceName)
    ) {
      if (GTEST_CASE_MACROS.has(ref.referenceName)) {
        return { outcome: 'discarded' };
      }
      if (timeStage('prune:pureMacroSet', () => this.isPureCppMacroName(ref.referenceName))) {
        return { outcome: 'discarded' };
      }
      if (
        (ref.language === 'c' || ref.language === 'cpp') &&
        (!this.context.hasCppFunctionMacroName || this.context.hasCppFunctionMacroName(ref.referenceName)) &&
        timeStage('prune:isVisibleCppMacro', () => isVisibleCppMacro(ref, this.context))
      ) {
        return { outcome: 'discarded' };
      }
    }

    const wrap = (match: ResolvedRef | null) =>
      match ? ({ outcome: 'resolved', match } as const) : ({ outcome: 'unresolved' } as const);

    // C/C++ base-class lookup follows C++ lexical/using/alias/macro-namespace
    // scoping directly and never falls through to generic name heuristics.
    if (isCppSupertypeRef(ref)) {
      return wrap(timeStage('cppSupertype', () => matchCppSupertype(ref, this.context)));
    }

    // C++ stack construction (`ns::T::T/<arity>`) resolves directly to the
    // matching constructor overload and never falls through to generic matchers.
    if (isCppConstructorRef(ref)) {
      const slash = ref.referenceName.lastIndexOf('/');
      const lastColon = ref.referenceName.lastIndexOf('::', slash);
      const ctorName = lastColon >= 0 ? ref.referenceName.slice(lastColon + 2, slash) : '';
      if (
        pruneMacros &&
        (ref.referenceName.startsWith('std::') ||
          (ctorName &&
            CPP_CONSTRUCTOR_PRIMITIVE_TYPES.has(ctorName) &&
            (lastColon === ctorName.length || ref.referenceName.startsWith(`::${ctorName}::`))))
      ) {
        return { outcome: 'discarded' };
      }
      if (this.knownNames || this.indexedNames) {
        if (
          ctorName &&
          !this.hasKnownName(ctorName) &&
          !hasCppTypeAliasName(ctorName, this.context) &&
          !cppFileMayHaveLocalAlias(ref.filePath, this.context)
        ) {
          return { outcome: 'unresolved' };
        }
      }
      const ctorOutcome = timeStage('cppConstructor', () => matchCppConstructorDetailed(ref, this.context));
      if (ctorOutcome.status === 'resolved') return { outcome: 'resolved', match: ctorOutcome.match };
      if (ctorOutcome.status === 'discarded' && pruneMacros) return { outcome: 'discarded' };
      return { outcome: 'unresolved' };
    }

    // Function-as-value references (`&fn`, `&Cls::method`, callback tables)
    // resolve strictly to callable targets via matchFunctionRef.
    if (ref.referenceKind === 'function_ref') {
      const isBareCCpp =
        (ref.language === 'c' || ref.language === 'cpp') &&
        !ref.referenceName.includes('::') &&
        !ref.referenceName.includes('.');
      if (!this.hasAnyPossibleMatch(ref.referenceName)) {
        if (pruneMacros && isBareCCpp && /^[A-Z][A-Z0-9_]+$/.test(ref.referenceName)) {
          return { outcome: 'discarded' };
        }
        return { outcome: 'unresolved' };
      }
      const fnRefMatch = timeStage('functionRef', () => this.gateLanguage(matchFunctionRef(ref, this.context), ref));
      if (fnRefMatch) return { outcome: 'resolved', match: fnRefMatch };
      if (pruneMacros && isBareCCpp) {
        const named = this.context.getNodesByName(ref.referenceName);
        if (
          (named.length > 0 && named.every((n) => n.kind !== 'function' && n.kind !== 'method')) ||
          /^[A-Z][A-Z0-9_]+$/.test(ref.referenceName)
        ) {
          return { outcome: 'discarded' };
        }
      }
      return { outcome: 'unresolved' };
    }

    // C/C++ AST-extracted type references (`struct`/`class`/`union` member types,
    // `typedef`/`using` targets, function-body declaration types, casts, `sizeof(T)`).
    // Resolve strictly to C/C++ type symbols (both uppercase and lowercase C types)
    // without running framework/import/call-chain/fuzzy matchers.
    if (ref.referenceKind === 'type_of' && (ref.language === 'c' || ref.language === 'cpp')) {
      if (!this.hasAnyPossibleMatch(ref.referenceName)) {
        if (pruneMacros && /^[A-Z][A-Z0-9_]+$/.test(ref.referenceName)) {
          return { outcome: 'discarded' };
        }
        return { outcome: 'unresolved' };
      }
      const typeMatch = timeStage('cppTypeRef', () =>
        this.gateLanguage(matchReference(ref, this.context), ref),
      );
      if (typeMatch) return { outcome: 'resolved', match: typeMatch };
      if (pruneMacros) {
        const lookupName = ref.referenceName.startsWith('::')
          ? ref.referenceName.slice(2)
          : ref.referenceName;
        if (!lookupName.includes('::')) {
          const named = this.context.getNodesByName(lookupName);
          if (
            (named.length > 0 && named.every((n) => !CPP_TYPE_TARGET_KINDS.has(n.kind))) ||
            /^[A-Z][A-Z0-9_]+$/.test(lookupName)
          ) {
            return { outcome: 'discarded' };
          }
        } else {
          const exact = this.context.getNodesByQualifiedName(lookupName);
          if (exact.length > 0 && exact.every((n) => !CPP_TYPE_TARGET_KINDS.has(n.kind))) {
            return { outcome: 'discarded' };
          }
        }
      }
      return { outcome: 'unresolved' };
    }

    // Fast pre-filter: skip if no symbol with this name exists anywhere
    // AND the name doesn't match a local import. The import escape is
    // necessary because re-export rename chains (`import { login }
    // from './barrel'` where the barrel has `export { signIn as login }
    // from './auth'`) intentionally call a name that has no
    // declaration anywhere — only the renamed upstream symbol does.
    if (
      !this.hasAnyPossibleMatch(ref.referenceName) &&
      !this.matchesAnyImport(ref) &&
      !this.frameworks.some((f) => f.claimsReference?.(ref.referenceName))
    ) {
      if (
        pruneMacros &&
        ref.referenceKind === 'imports' &&
        (ref.language === 'c' || ref.language === 'cpp') &&
        isStdlibCCppHeader(ref.referenceName)
      ) {
        return { outcome: 'discarded' };
      }
      return { outcome: 'unresolved' };
    }

    // JVM FQN imports skip framework/name-matcher: `import com.example.Bar`
    // resolves directly through the qualifiedName index, which is unambiguous
    // even when several `Bar` classes exist in different packages.
    const jvmImport = resolveJvmImport(ref, this.context);
    if (jvmImport) return { outcome: 'resolved', match: jvmImport };

    // Razor/Blazor: a markup or `@code` type ref resolves through the file's
    // `@using` namespaces (incl. folder `_Imports.razor`). This precisely
    // disambiguates a simple name that exists in several namespaces — e.g.
    // `CatalogBrand` resolving to `BlazorShared.Models::CatalogBrand` (the DTO,
    // which the `.razor` `@using`s) rather than the same-named domain entity.
    if (ref.language === 'razor') {
      const razorResult = this.resolveRazorUsing(ref);
      if (razorResult) return { outcome: 'resolved', match: razorResult };
    }

    const candidates: ResolvedRef[] = [];

    // Strategy 1: Try framework-specific resolution. Cross-language bridges
    // are deliberately preserved (Drupal `routing.yml` → PHP controller, RN
    // JS → native `calls`) — `gateFrameworkLanguage` only drops a type/import
    // edge between two KNOWN families (see its doc), never a `calls` bridge or
    // a config↔code edge.
    for (const framework of this.frameworks) {
      const result = timeStage(`framework:${framework.name}`, () =>
        this.gateFrameworkLanguage(framework.resolve(ref, this.context), ref));
      if (result) {
        if (result.confidence >= 0.9) return { outcome: 'resolved', match: result }; // High confidence, return immediately
        candidates.push(result);
      }
    }

    // Strategy 2: Try import-based resolution
    const importResult = timeStage('import', () => this.gateLanguage(resolveViaImport(ref, this.context), ref));
    if (importResult) {
      if (importResult.confidence >= 0.9) return { outcome: 'resolved', match: importResult };
      candidates.push(importResult);
    }

    // PHP include/require paths resolve to files via import resolution only.
    // If that didn't find the file, do NOT fall back to the symbol
    // name-matcher — it would mis-connect e.g. "inc/db.php" to an unrelated
    // db.php elsewhere in the tree (a wrong edge is worse than none, #660).
    if (isPhpIncludePathRef(ref)) {
      return wrap(
        candidates.length > 0
          ? candidates.reduce((best, curr) =>
              curr.confidence > best.confidence ? curr : best
            )
          : null,
      );
    }

    // Strategy 3: Try name matching
    const nameResult = this.gateLanguage(matchReference(ref, this.context), ref);
    if (nameResult) {
      candidates.push(nameResult);
    }

    if (candidates.length === 0) {
      // Defer a chained static-factory/fluent call the first pass couldn't
      // resolve — its method may live on a supertype the receiver conforms to,
      // resolvable once implements/extends edges exist (the conformance pass).
      if (
        ref.referenceKind === 'calls' &&
        CHAIN_LANGUAGES.has(ref.language) &&
        CHAIN_SHAPE.test(ref.referenceName)
      ) {
        this.deferredChainRefs.push(ref);
      }
      if (pruneMacros && (ref.language === 'c' || ref.language === 'cpp')) {
        if (ref.referenceKind === 'imports' && isStdlibCCppHeader(ref.referenceName)) {
          return { outcome: 'discarded' };
        }
        if (ref.referenceKind === 'references' && isRefTargetGateEnabled()) {
          const lookupName = ref.referenceName.startsWith('::')
            ? ref.referenceName.slice(2)
            : ref.referenceName;
          if (lookupName.includes('::')) {
            const exact = this.context.getNodesByQualifiedName(lookupName);
            if (exact.length > 0 && exact.every((n) => CPP_LOW_VALUE_REF_TARGET_KINDS.has(n.kind))) {
              return { outcome: 'discarded' };
            }
            const lastSep = lookupName.lastIndexOf('::');
            const tail = lookupName.slice(lastSep + 2);
            if (tail) {
              const suffix = `::${lookupName}`;
              const matched = this.context
                .getNodesByName(tail)
                .filter((n) => n.qualifiedName === lookupName || n.qualifiedName.endsWith(suffix));
              if (matched.length > 0 && matched.every((n) => CPP_LOW_VALUE_REF_TARGET_KINDS.has(n.kind))) {
                return { outcome: 'discarded' };
              }
            }
          } else {
            const named = this.context.getNodesByName(lookupName);
            if (named.length > 0 && named.every((n) => CPP_LOW_VALUE_REF_TARGET_KINDS.has(n.kind))) {
              return { outcome: 'discarded' };
            }
          }
        }
      }
      return { outcome: 'unresolved' };
    }

    // Return highest confidence candidate
    return {
      outcome: 'resolved',
      match: candidates.reduce((best, curr) =>
        curr.confidence > best.confidence ? curr : best
      ),
    };
  }

  /**
   * Create edges from resolved references
   */
  createEdges(resolved: ResolvedRef[]): Edge[] {
    // Batch-fetch only (id, kind) for targets/sources needed by edge-kind promotion
    // instead of hitting single-row `SELECT * FROM nodes WHERE id = ?` millions of times.
    const missingKindIds = new Set<string>();
    const kindOf = (id: string): Node['kind'] | undefined => {
      const hit = this.nodeKindCache.get(id);
      if (hit !== undefined) return hit;
      const cachedNode = this.nodeByIdCache.get(id);
      if (cachedNode) {
        this.nodeKindCache.set(id, cachedNode.kind);
        return cachedNode.kind;
      }
      return undefined;
    };
    for (const ref of resolved) {
      const rk = ref.original.referenceKind;
      if (rk === 'calls') {
        if (kindOf(ref.targetNodeId) === undefined) missingKindIds.add(ref.targetNodeId);
      } else if (rk === 'extends') {
        if (kindOf(ref.targetNodeId) === undefined) missingKindIds.add(ref.targetNodeId);
        if (kindOf(ref.original.fromNodeId) === undefined) missingKindIds.add(ref.original.fromNodeId);
      }
    }
    if (missingKindIds.size > 0) {
      if (this.nodeKindCache.size + missingKindIds.size > 500_000) {
        this.nodeKindCache.clear();
      }
      if (typeof this.queries.getNodeKindsByIds === 'function') {
        for (const [id, k] of this.queries.getNodeKindsByIds([...missingKindIds])) {
          this.nodeKindCache.set(id, k);
        }
      } else {
        for (const id of missingKindIds) {
          const n = this.nodeById(id);
          if (n) this.nodeKindCache.set(id, n.kind);
        }
      }
    }

    // Emit `function_ref` edges before plain `references` edges so that when
    // both resolve to the same callable at the same site, `INSERT OR IGNORE`
    // (and Batch 2.2a edge deduplication) preserves the richer `fnRef: true`
    // metadata without losing non-callable references where `matchFunctionRef`
    // declined.
    const ordered = [
      ...resolved.filter((r) => r.original.referenceKind === 'function_ref'),
      ...resolved.filter((r) => r.original.referenceKind !== 'function_ref'),
    ];
    const dedupEnabled = isDedupEdgesEnabled();
    const sharedDedup = dedupEnabled ? this.activeBatchEdgeDedup : null;
    const localDedup = dedupEnabled && !sharedDedup ? new Set<string>() : null;
    const edges: Edge[] = [];
    for (const ref of ordered) {
      let kind: Edge['kind'] =
        ref.original.referenceKind === 'function_ref' ||
        (ref.original.referenceKind === 'type_of' &&
          (ref.original.language === 'c' || ref.original.language === 'cpp'))
          ? 'references'
          : ref.original.referenceKind;

      // Promote "extends" to "implements" when a class/struct targets an interface
      if (kind === 'extends') {
        const targetKind = kindOf(ref.targetNodeId);
        if (targetKind === 'interface' || targetKind === 'protocol') {
          const sourceKind = kindOf(ref.original.fromNodeId);
          if (sourceKind && sourceKind !== 'interface' && sourceKind !== 'protocol') {
            kind = 'implements';
          }
        }
      }

      // Promote "calls" to "instantiates" when the resolved target is a
      // class/struct. Languages without a `new` keyword (Python, Ruby)
      // express instantiation as `Foo()` — extraction can't tell that
      // apart from a function call without symbol info, but resolution
      // can: if `Foo` resolves to a class, the call IS an instantiation.
      if (kind === 'calls') {
        const targetKind = kindOf(ref.targetNodeId);
        if (targetKind === 'class' || targetKind === 'struct') {
          kind = 'instantiates';
        }
      }

      if (
        dedupEnabled &&
        (ref.original.language === 'c' || ref.original.language === 'cpp') &&
        (kind === 'calls' || kind === 'references' || kind === 'instantiates')
      ) {
        const dedupKey = `${ref.original.fromNodeId}\0${ref.targetNodeId}\0${kind}`;
        if (sharedDedup) {
          if (sharedDedup.get(dedupKey)) continue;
          sharedDedup.set(dedupKey, true);
        } else if (localDedup) {
          if (localDedup.has(dedupKey)) continue;
          localDedup.add(dedupKey);
        }
      }

      edges.push({
        source: ref.original.fromNodeId,
        target: ref.targetNodeId,
        kind,
        line: ref.original.line,
        column: ref.original.column,
        metadata: {
          confidence: ref.confidence,
          resolvedBy: ref.resolvedBy,
          // Preserve the exact extracted reference. If the target file is
          // later deleted, sync can reconstruct the same reference without
          // losing C++ receiver/namespace context such as `ns::helper`.
          refName: ref.original.referenceName,
          ...(ref.original.referenceKind !== kind
            ? { refKind: ref.original.referenceKind }
            : {}),
          ...(ref.original.referenceKind === 'function_ref'
            ? { fnRef: true }
            : {}),
        },
      });
    }
    return edges;
  }

  private static partitionCleanup(refs: UnresolvedRef[]): {
    rowIds: number[];
    legacyKeys: Array<{
      fromNodeId: string;
      referenceName: string;
      referenceKind: string;
    }>;
  } {
    const rowIds: number[] = [];
    const legacyKeys: Array<{
      fromNodeId: string;
      referenceName: string;
      referenceKind: string;
    }> = [];
    for (const ref of refs) {
      if (ref.rowId !== undefined) {
        rowIds.push(ref.rowId);
      } else {
        legacyKeys.push({
          fromNodeId: ref.fromNodeId,
          referenceName: ref.referenceName,
          referenceKind: ref.referenceKind,
        });
      }
    }
    return { rowIds, legacyKeys };
  }

  private static partitionFailedCleanup(refs: UnresolvedRef[]): {
    byRowId: Array<{ rowId: number; referenceName: string }>;
    legacyKeys: Array<{
      fromNodeId: string;
      referenceName: string;
      referenceKind: string;
    }>;
  } {
    const byRowId: Array<{ rowId: number; referenceName: string }> = [];
    const legacyKeys: Array<{
      fromNodeId: string;
      referenceName: string;
      referenceKind: string;
    }> = [];
    for (const ref of refs) {
      if (ref.rowId !== undefined) {
        byRowId.push({ rowId: ref.rowId, referenceName: ref.referenceName });
      } else {
        legacyKeys.push({
          fromNodeId: ref.fromNodeId,
          referenceName: ref.referenceName,
          referenceKind: ref.referenceKind,
        });
      }
    }
    return { byRowId, legacyKeys };
  }

  /**
   * Resolve and persist edges to database
   */
  resolveAndPersist(
    unresolvedRefs: UnresolvedReference[],
    onProgress?: (current: number, total: number) => void,
    diagnostics?: ResolutionDiagnostics,
    nameLookup: NameLookupMode = 'full',
    requireExactRowCleanup: boolean = false,
  ): ResolutionResult {
    if (requireExactRowCleanup && unresolvedRefs.some(ref =>
      !Number.isSafeInteger(ref.rowId) || ref.rowId! <= 0)) {
      throw new Error('Scoped reference cleanup requires database row IDs');
    }
    const deferredStart = this.deferredChainRefs.length;
    const result = this.resolveAll(unresolvedRefs, onProgress, diagnostics, nameLookup);
    this.journalDeferredConformance(this.deferredChainRefs.slice(deferredStart));
    let removedPending = 0;

    // Create edges from resolved references
    const edges = measureResolution(diagnostics, 'edgeBuildMs', () => this.createEdges(result.resolved));
    if (diagnostics) diagnostics.edges = edges.length;

    // Insert edges into database
    if (edges.length > 0) {
      measureResolution(diagnostics, 'edgeInsertMs', () => this.queries.insertEdges(edges));
    }

    // Clean up resolved and intentionally discarded refs from unresolved_refs table
    if (result.resolved.length > 0 || (result.discarded && result.discarded.length > 0)) {
      measureResolution(diagnostics, 'resolvedCleanupMs', () => {
        const toDelete = result.discarded?.length
          ? [...result.resolved.map((ref) => ref.original), ...result.discarded]
          : result.resolved.map((ref) => ref.original);
        const cleanup = ReferenceResolver.partitionCleanup(toDelete);
        removedPending += this.queries.deleteReferencesByRowIds(cleanup.rowIds);
        this.queries.deleteSpecificResolvedReferences(cleanup.legacyKeys);
      });
    }

    // A completed pass must also remove failures from the pending set. Keep
    // them parked for a later symbol-driven retry instead of deleting them.
    if (result.unresolved.length > 0) {
      measureResolution(diagnostics, 'failedCleanupMs', () => {
        const cleanup = ReferenceResolver.partitionFailedCleanup(result.unresolved);
        removedPending += this.queries.markReferencesFailedByRowIds(cleanup.byRowId);
        this.queries.markReferencesFailed(cleanup.legacyKeys);
      });
    }

    if (requireExactRowCleanup) {
      // Count actual writes, not a full pending-table COUNT per page. A seek
      // cursor must never hide a failed cleanup by advancing past its rows.
      measureResolution(diagnostics, 'failedCleanupMs', () => {
        if (removedPending !== unresolvedRefs.length) {
          throw new Error(`Scoped reference cleanup incomplete: consumed ${removedPending} of ${unresolvedRefs.length} rows`);
        }
      });
    }
    return result;
  }

  /**
   * Bound database reads AND resolution outputs for scoped sync. Keep one
   * page and scalar counters, sharing the existing cache epoch. Loading all
   * files before slicing would still retain millions of reference objects.
   */
  async resolveFilesAndPersist(
    filePaths: readonly string[],
    onProgress?: (current: number, total: number) => void,
    options: {
      diagnostics?: ResolutionDiagnostics;
      nameLookup?: NameLookupMode | 'sync';
      batchSize?: number;
      afterWrite?: () => Promise<void> | null;
    } = {},
  ): Promise<number> {
    const size = options.batchSize ?? SCOPED_REFERENCE_BATCH_SIZE;
    if (!Number.isSafeInteger(size) || size < 1 || size > SCOPED_REFERENCE_BATCH_SIZE) {
      throw new Error(`Reference batch size must be between 1 and ${SCOPED_REFERENCE_BATCH_SIZE}`);
    }
    const detail = options.diagnostics;
    const readSize = Math.max(size, SCOPED_REFERENCE_READ_PAGE_SIZE);
    const plan = measureResolution(detail, 'loadRefsMs',
      () => this.queries.planPendingReferencesByFiles(filePaths));
    if (detail) detail.plannedRefs = plan.total;
    const nameLookup = options.nameLookup === 'sync'
      ? syncNameLookupMode(plan.total) : options.nameLookup ?? 'full';
    let processed = 0;
    let lastPercent = -1;
    this.activeBatchEdgeDedup = isDedupEdgesEnabled() ? new LRUCache<string, true>(65_536) : null;
    try {
    for (const chunk of plan.chunks) {
      let cursor: PendingReferenceCursor | undefined;
      let chunkProcessed = 0;
      let page: UnresolvedReference[] = [];
      let pageOffset = 0;
      while (chunkProcessed < chunk.total) {
        const batchDetail = detail ? new ResolutionDiagnostics(detail.scope) : undefined;
        try {
          if (pageOffset === page.length) {
            page = measureResolution(batchDetail, 'loadRefsMs', () => {
              const refs = this.queries.getPendingReferenceFileBatch(chunk, cursor, readSize);
              const last = refs[refs.length - 1];
              if (!last || last.rowId === undefined || last.filePath === undefined ||
                  (last.filePath === cursor?.filePath && last.rowId <= cursor.rowId) ||
                  chunkProcessed + refs.length > chunk.total) {
                throw new Error('Scoped reference snapshot changed or cursor made no progress');
              }
              cursor = { filePath: last.filePath, rowId: last.rowId };
              return refs;
            });
            pageOffset = 0;
            if (detail) {
              detail.readPages++;
              detail.maxReadRefs = Math.max(detail.maxReadRefs, page.length);
            }
          }
          // Prefetch only immutable reference fields. Unprocessed rows stay
          // pending in SQLite, so interruption discards no outstanding work.
          const batch = page.slice(pageOffset, pageOffset + size);
          pageOffset += batch.length;
          if (detail) {
            detail.batches++;
            detail.maxBatchRefs = Math.max(detail.maxBatchRefs, batch.length);
          }
          // Exact row-ID cleanup leaves the current/unvisited pages pending
          // on interruption. The caller promotes the journal only on success.
          this.resolveAndPersist(batch, onProgress ? (current) => {
            const value = processed + current;
            const percent = Math.floor(value / plan.total * 100);
            if (percent > lastPercent) {
              lastPercent = percent;
              onProgress(value, plan.total);
            }
          } : undefined, batchDetail, nameLookup, true);
          processed += batch.length;
          chunkProcessed += batch.length;
          // Exact cleanup and all edge writes have committed; no SQLite
          // transaction or reader is retained while the valve catches up.
          const wait = options.afterWrite?.();
          if (wait) await wait;
        } finally {
          if (detail && batchDetail) detail.add(batchDetail);
        }
        // Yield only between completed writes, with no open SQLite reader or
        // transaction. A one-batch small sync needs no extra event-loop turn.
        if (processed < plan.total) await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
    return processed;
    } finally {
      this.activeBatchEdgeDedup = null;
    }
  }

  /**
   * Cooperative, bounded counterpart used for failed-reference retries during
   * sync. Each chunk is fully persisted before yielding to the event loop.
   */
  async resolveAndPersistListYielding(
    refs: UnresolvedReference[],
    batchSize: number = 500
  ): Promise<ResolutionResult> {
    const safeBatchSize = Math.max(1, Math.floor(batchSize));
    const aggregate: ResolutionResult = {
      resolved: [],
      unresolved: [],
      stats: { total: 0, resolved: 0, unresolved: 0, byMethod: {} },
    };

    for (let offset = 0; offset < refs.length; offset += safeBatchSize) {
      const result = this.resolveAndPersist(refs.slice(offset, offset + safeBatchSize));
      aggregate.resolved.push(...result.resolved);
      aggregate.unresolved.push(...result.unresolved);
      aggregate.stats.total += result.stats.total;
      aggregate.stats.resolved += result.stats.resolved;
      aggregate.stats.unresolved += result.stats.unresolved;
      for (const [method, count] of Object.entries(result.stats.byMethod)) {
        aggregate.stats.byMethod[method] =
          (aggregate.stats.byMethod[method] ?? 0) + count;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    return aggregate;
  }

  /**
   * Rebuild only the C/C++ heuristic relationships invalidated by the files
   * replaced during incremental sync. The synthesizer uses indexed, scoped
   * lookups; it does not run the full callback/framework synthesis pipeline.
   */
  async synthesizeIncrementalCCpp(filePaths: readonly string[]): Promise<number> {
    this.clearCaches();
    try {
      return await synthesizeIncrementalCCppEdges(this.queries, filePaths);
    } finally {
      // Heuristic inserts are immediately visible to subsequent conformance
      // and impact queries; do not leave any pre-synthesis cache entries live.
      this.clearCaches();
    }
  }

  /**
   * Second resolution pass for chained static-factory / fluent calls whose
   * chained method is defined on a SUPERTYPE the receiver's type conforms to —
   * a protocol-extension / inherited / default-interface method (#750). The
   * first pass can't resolve these because `implements`/`extends` edges aren't
   * built yet; this runs AFTER edges are persisted, so `context.getSupertypes`
   * (and the conformance fallback in resolveMethodOnType) can walk them.
   *
   * Operates only on the leftover unresolved refs that have the `inner().method`
   * chain shape, for the dotted-chain languages — a small set — and is idempotent
   * (re-resolving an already-resolved ref is a no-op since it's been deleted).
   * Returns the number of newly-created edges.
   */
  resolveChainedCallsViaConformance(): number {
    const deferred = this.deferredChainRefs;
    this.deferredChainRefs = [];
    if (deferred.length === 0) return 0;
    // Persist the exact outstanding rows before the final pass. If it throws
    // or the process stops, an ordinary orphan sweep can recover them without
    // re-extracting source or retrying every historical failed reference.
    const durable = deferred.filter((ref): ref is UnresolvedRef & { rowId: number } =>
      ref.rowId !== undefined);
    this.journalDeferredConformance(durable);
    this.queries.markReferencesPendingByRowIds(durable.map(ref => ref.rowId));

    // Read fresh edges (the main pass built the implements/extends edges after
    // these refs were deferred). matchDottedCallChain now resolves a method on a
    // supertype via context.getSupertypes -> resolveMethodOnType's conformance walk.
    this.clearCaches();
    const resolved: ResolvedRef[] = [];
    for (const ref of deferred) {
      // `::`-receiver languages (Rust) split on `::` (matchScopedCallChain);
      // dotted-receiver languages on `.` (matchDottedCallChain).
      const chainMatch = SCOPED_CHAIN_LANGUAGES.has(ref.language)
        ? matchScopedCallChain(ref, this.context)
        : matchDottedCallChain(ref, this.context);
      const match = this.gateLanguage(chainMatch, ref);
      if (match) resolved.push(match);
    }
    if (resolved.length === 0) {
      this.queries.markReferencesFailedByRowIds(durable);
      return 0;
    }

    const edges = this.createEdges(resolved);
    if (edges.length > 0) {
      this.queries.insertEdges(edges);
      this.clearCaches();
    }
    this.queries.markReferencesFailedByRowIds(durable);
    return edges.length;
  }

  /**
   * Resolve and persist in batches to keep memory bounded.
   * Processes unresolved references in chunks, persisting edges and cleaning
   * up resolved refs after each batch to avoid accumulating large arrays.
   */
  async resolveAndPersistBatched(
    onProgress?: (current: number, total: number) => void,
    batchSize: number = 12000,
    options?: {
      dbPath?: string;
      bulkEdgeLoad?: { begin: () => void; end: () => void | Promise<void> };
      bulkRefLoad?: { begin: () => void; end: () => void | Promise<void> };
      resolutionIndexesDeferred?: boolean;
      onSynthesisProgress?: (current: number, total: number) => void;
      replaySynthesis?: boolean;
      afterWrite?: () => Promise<void> | null;
      beforePool?: () => void;
    }
  ): Promise<ResolutionResult> {
    this.warmCaches();

    const total = this.queries.getUnresolvedReferencesCount();
    let processed = 0;
    const aggregateStats = {
      total: 0,
      resolved: 0,
      unresolved: 0,
      discarded: 0,
      byMethod: {} as Record<string, number>,
    };
    const resolutionStartedAt = Date.now();
    let sequentialBatches = 0;
    let parallelBatches = 0;

    // Large runs may resolve a fixed database batch on read-only workers. The
    // main thread remains the sole writer and admits worker results in row order.
    let pool: ResolverPool | null = null;
    let poolReady = false;
    if (options?.dbPath && total >= minRefsForResolverPool()) {
      pool = ResolverPool.tryCreate(options.dbPath, this.projectRoot, {
        beforeStart: options.beforePool,
      });
      const startingPool = pool;
      if (startingPool) {
        void startingPool.ready().then(
          () => {
            if (pool === startingPool) poolReady = true;
          },
          () => {
            if (pool === startingPool) pool = null;
            void startingPool.destroy().catch(() => undefined);
          }
        );
      }
    }

    let bulkEdgesActive = false;
    let bulkRefsActive = false;
    if (total >= minRefsForResolverPool() && options?.bulkEdgeLoad) {
      // Mark active before begin(): a partially successful sequence of DDL
      // drops must still be repaired in finally if a later DROP throws.
      bulkEdgesActive = true;
      if (!options.resolutionIndexesDeferred) {
        try {
          options.bulkEdgeLoad.begin();
        } catch {
          // end() in finally recreates any indexes that were partially dropped.
        }
      }
    }
    if (total >= minRefsForResolverPool() && options?.bulkRefLoad) {
      bulkRefsActive = true;
      if (!options.resolutionIndexesDeferred) {
        try {
          options.bulkRefLoad.begin();
        } catch {
          // end() in finally recreates any indexes that were partially dropped.
        }
      }
    }
    // Small repos (< minRefsForResolverPool) skipped bulk index drops: restore
    // the 8 parse-deferred indexes now so synthesis passes see them immediately.
    if (options?.resolutionIndexesDeferred && total < minRefsForResolverPool()) {
      try {
        if (options.bulkRefLoad) await options.bulkRefLoad.end();
      } finally {
        if (options.bulkEdgeLoad) await options.bulkEdgeLoad.end();
      }
    }

    let afterRowId = 0;
    // Double-buffered pipelining (workers reading batch k+1 while the main
    // thread persists batch k) and periodic WAL-read-mark recycling are ONLY
    // safe in WAL mode. Under `fastInit` (`journal_mode = MEMORY`, a rollback
    // journal mode), concurrent reads + writes serialize on exclusive file
    // locks and trigger `database is locked` failures that destroy the pool.
    const isWalMode = typeof this.queries.getJournalMode === 'function'
      ? this.queries.getJournalMode() === 'wal'
      : false;
    const RECYCLE_EVERY_BATCHES = 20;
    let batchesSinceRecycle = 0;
    let workerWaitMs = 0;
    const runProfile = RESOLVE_PROFILE_ENABLED ? newProfile() : null;
    let createEdgesMs = 0;
    let commitMs = 0;
    let recycleMs = 0;
    let walWaitMs = 0;
    let bulkEndMs = 0;
    type PoolSettled =
      | { ok: true; out: ResolverAdmissionResult }
      | { ok: false; err: unknown };
    type Prefetched = {
      batch: UnresolvedReference[];
      inFlight: Promise<PoolSettled>;
    };
    const startParallelBatch = (b: UnresolvedReference[]): Prefetched => ({
      batch: b,
      inFlight: pool!.resolveBatch(b).then(
        (out) => ({ ok: true as const, out }),
        (err: unknown) => ({ ok: false as const, err })
      ),
    });

    let prefetched: Prefetched | null = null;
    this.activeBatchEdgeDedup = isDedupEdgesEnabled() ? new LRUCache<string, true>(131_072) : null;
    try {
      try {
        while (true) {
        let batch: UnresolvedReference[];
        let currentInFlight: Promise<PoolSettled> | null = null;
        if (prefetched) {
          batch = prefetched.batch;
          currentInFlight = prefetched.inFlight;
          prefetched = null;
        } else {
          batch = this.queries.getUnresolvedReferencesBatchAfter(afterRowId, batchSize);
        }
        if (batch.length === 0) break;

        const batchLastRowId = batch[batch.length - 1]?.rowId ?? afterRowId;
        const canUsePool = !!(pool && poolReady && ResolverPool.worthParallel(batch.length));
        if (!currentInFlight && canUsePool) {
          currentInFlight = pool!.resolveBatch(batch).then(
            (out) => ({ ok: true as const, out }),
            (err: unknown) => ({ ok: false as const, err })
          );
        }

        const deferredStart = this.deferredChainRefs.length;
        let result: ResolutionResult;
        let batchDiscardedRowIds: number[] = [];
        let batchDiscardedLegacy: UnresolvedRef[] = [];
        let ranParallel = false;
        if (currentInFlight) {
          const waitT0 = Date.now();
          const settled = await currentInFlight;
          workerWaitMs += Date.now() - waitT0;
          if (settled.ok) {
            parallelBatches++;
            batchesSinceRecycle++;
            ranParallel = true;
            this.appendDeferredFromWorkers(settled.out.deferredChain);
            if (runProfile) mergeProfile(runProfile, settled.out.profile);
            batchDiscardedRowIds = settled.out.discardedRowIds ?? [];
            batchDiscardedLegacy = settled.out.discardedLegacy ?? [];
            const discardedCount = batchDiscardedRowIds.length + batchDiscardedLegacy.length;
            result = {
              resolved: settled.out.resolved,
              unresolved: settled.out.unresolved,
              stats: {
                total: batch.length,
                resolved: settled.out.resolved.length,
                unresolved: settled.out.unresolved.length,
                discarded: discardedCount,
                byMethod: settled.out.byMethod,
              },
            };
          } else {
            const errMsg = settled.err instanceof Error ? settled.err.message : String(settled.err);
            logDebug('Parallel resolution failed; retrying the batch sequentially', {
              error: errMsg,
            });
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
              console.error(`[resolve-pool] fallback to sequential: ${errMsg}`);
            }
            const failedPool = pool;
            pool = null;
            poolReady = false;
            if (failedPool) await failedPool.destroy().catch(() => undefined);
            sequentialBatches++;
            result = this.resolveAll(batch);
            for (const d of result.discarded ?? []) {
              if (d.rowId !== undefined) batchDiscardedRowIds.push(d.rowId);
              else batchDiscardedLegacy.push(d);
            }
          }
        } else {
          sequentialBatches++;
          result = this.resolveAll(batch);
          for (const d of result.discarded ?? []) {
            if (d.rowId !== undefined) batchDiscardedRowIds.push(d.rowId);
            else batchDiscardedLegacy.push(d);
          }
        }

        // Prefetch and fan out batch k+1 BEFORE persisting batch k ONLY in WAL
        // mode where readers and the writer never block each other. Skip
        // prefetch on recycle boundaries so workers go idle for WAL checkpoints.
        const shouldRecycle = isWalMode && ranParallel && pool !== null && batchesSinceRecycle >= RECYCLE_EVERY_BATCHES;
        if (
          isWalMode &&
          !shouldRecycle &&
          pool &&
          poolReady &&
          batchLastRowId > afterRowId &&
          batch.length === batchSize
        ) {
          const nextBatch = this.queries.getUnresolvedReferencesBatchAfter(batchLastRowId, batchSize);
          if (nextBatch.length > 0 && ResolverPool.worthParallel(nextBatch.length)) {
            prefetched = startParallelBatch(nextBatch);
          }
        }

        // Journal before any cleanup/yield can lose the in-memory deferred
        // queue, including results admitted from read-only resolver workers.
        this.journalDeferredConformance(this.deferredChainRefs.slice(deferredStart));

        // Persist edges + cleanup resolved/failed rows in a single transaction.
        const ceT0 = Date.now();
        const edges = this.createEdges(result.resolved);
        createEdgesMs += Date.now() - ceT0;

        const cmT0 = Date.now();
        const resolvedCleanup = ReferenceResolver.partitionCleanup(
          result.resolved.map((ref) => ref.original)
        );
        const deleteRowIds = batchDiscardedRowIds.length > 0
          ? [...resolvedCleanup.rowIds, ...batchDiscardedRowIds]
          : resolvedCleanup.rowIds;
        const deleteLegacyKeys = batchDiscardedLegacy.length > 0
          ? [
              ...resolvedCleanup.legacyKeys,
              ...batchDiscardedLegacy.map((ref) => ({
                fromNodeId: ref.fromNodeId,
                referenceName: ref.referenceName,
                referenceKind: ref.referenceKind,
              })),
            ]
          : resolvedCleanup.legacyKeys;
        const unresolvedCleanup = ReferenceResolver.partitionFailedCleanup(result.unresolved);
        let removedThisBatch = 0;
        if (typeof this.queries.commitResolutionBatch === 'function') {
          removedThisBatch += this.queries.commitResolutionBatch(
            edges,
            deleteRowIds,
            unresolvedCleanup.byRowId
          );
          if (deleteLegacyKeys.length > 0) {
            this.queries.deleteSpecificResolvedReferences(deleteLegacyKeys);
          }
          if (unresolvedCleanup.legacyKeys.length > 0) {
            removedThisBatch += this.queries.markReferencesFailed(unresolvedCleanup.legacyKeys);
          }
        } else {
          if (edges.length > 0) {
            this.queries.insertEdges(edges);
          }
          removedThisBatch += this.queries.deleteReferencesByRowIds(deleteRowIds);
          this.queries.deleteSpecificResolvedReferences(deleteLegacyKeys);
          removedThisBatch += this.queries.markReferencesFailedByRowIds(unresolvedCleanup.byRowId);
          removedThisBatch += this.queries.markReferencesFailed(unresolvedCleanup.legacyKeys);
        }
        commitMs += Date.now() - cmT0;

        // Aggregate stats
        aggregateStats.total += result.stats.total;
        aggregateStats.resolved += result.stats.resolved;
        aggregateStats.unresolved += result.stats.unresolved;
        aggregateStats.discarded += result.stats.discarded ?? 0;
        for (const [method, count] of Object.entries(result.stats.byMethod)) {
          aggregateStats.byMethod[method] = (aggregateStats.byMethod[method] || 0) + count;
        }

        processed += batch.length;
        onProgress?.(processed, total);

        if (shouldRecycle && pool) {
          batchesSinceRecycle = 0;
          const recT0 = Date.now();
          try {
            await pool.recycleWorkers();
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logDebug('Parallel worker recycle failed; falling back to sequential', {
              error: errMsg,
            });
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
              console.error(`[resolve-pool] recycle fallback to sequential: ${errMsg}`);
            }
            const failedPool = pool;
            pool = null;
            poolReady = false;
            if (failedPool) await failedPool.destroy().catch(() => undefined);
          }
          recycleMs += Date.now() - recT0;
        }

        // Admission and exact cleanup are complete, including results from
        // read-only workers. Never pause inside their resolution/fallback try.
        const walT0 = Date.now();
        const wait = options?.afterWrite?.();
        if (wait) await wait;
        walWaitMs += Date.now() - walT0;

        // Yield so progress UI can render between batches
        await new Promise(resolve => setImmediate(resolve));

        // Non-progress guard (defense-in-depth). Every SQLite-backed row in the
        // batch must leave the pending set. If none does, stop
        // instead of repeatedly admitting edges while walking newly appended rows.
        // An entirely unresolvable batch is still progress because those exact
        // source rows are parked as failed and keyset pagination advances.
        if (removedThisBatch === 0 && batch.some((ref) => ref.rowId !== undefined)) {
          break;
        }
        afterRowId = batchLastRowId;
      }
    } finally {
      this.activeBatchEdgeDedup = null;
      if (prefetched) {
        await prefetched.inFlight.catch(() => undefined);
      }
      // Release main-thread caches and worker RSS before rebuilding the 8
      // deferred indexes so the OS page cache has maximum headroom for SQLite
      // B-tree index sorts.
      this.clearCaches();
      const finishedPool = pool;
      pool = null;
      poolReady = false;
      if (finishedPool) {
        await finishedPool.destroy().catch(() => undefined);
      }
      const bulkEndT0 = Date.now();
      try {
        if (bulkRefsActive) await options!.bulkRefLoad!.end();
      } finally {
        if (bulkEdgesActive) await options!.bulkEdgeLoad!.end();
      }
      bulkEndMs = Date.now() - bulkEndT0;
    }

    // Index restoration above may itself append substantial WAL. Its worker
    // has finished before this boundary, and synthesis has not started yet.
    const walT1 = Date.now();
    const restoredWait = options?.afterWrite?.();
    if (restoredWait) await restoredWait;
    walWaitMs += Date.now() - walT1;

    if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
      console.error(
        `[phase-timing] reference-batches=${Date.now() - resolutionStartedAt}ms ` +
          `(parallel=${parallelBatches}, sequential=${sequentialBatches}, walPipeline=${isWalMode}, ` +
          `resolved=${aggregateStats.resolved}, discarded=${aggregateStats.discarded}, unresolved=${aggregateStats.unresolved}, ` +
          `workerWait=${workerWaitMs}ms, createEdges=${createEdgesMs}ms, commit=${commitMs}ms, ` +
          `recycle=${recycleMs}ms, walWait=${walWaitMs}ms, bulkEnd=${bulkEndMs}ms, rssMB=${Math.round(process.memoryUsage().rss / 1048576)})`
      );
    }
    if (runProfile) {
      mergeProfile(runProfile, drainProfile());
      console.error(formatProfile(runProfile));
    }

    // Dynamic-edge synthesis: now that all base `calls` edges are persisted,
    // synthesize observer/callback dispatch edges (dispatcher → registered
    // callbacks) that static parsing leaves out. Best-effort — never fail the
    // index on it. See docs/design/callback-edge-synthesis.md.
    options?.onSynthesisProgress?.(0, 1);
    // Release resolution-only name/file sets and populated LRUs before the
    // post-100% synthesis tail. Any pass-specific lookup is rebuilt lazily.
    this.clearCaches();
    await new Promise(resolve => setImmediate(resolve));
    const synthesisStartedAt = Date.now();
    const diagnostics: import('./types').ResolutionDiagnostic[] =
      this.frameworkDiagnostics.splice(0);
    let synthPool: ResolverPool | null = null;
    if (
      options?.dbPath &&
      total >= minRefsForResolverPool() &&
      !options?.replaySynthesis &&
      process.env.CODEGRAPH_NO_PARALLEL_SYNTH !== '1'
    ) {
      const candidateSynthPool = ResolverPool.tryCreate(
        options.dbPath,
        this.projectRoot,
        { maxWorkers: 3 }
      );
      if (candidateSynthPool) {
        try {
          await candidateSynthPool.ready();
          synthPool = candidateSynthPool;
        } catch (err) {
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
            console.error(
              `[synth-pool] prep failed; falling back to sequential: ${err instanceof Error ? err.message : String(err)}`
            );
          }
          await candidateSynthPool.destroy().catch(() => undefined);
        }
      }
    }
    try {
      const synthesis = await synthesizeCallbackEdges(
        this.queries,
        this.context,
        {
          replaceExisting: options?.replaySynthesis,
          onPassComplete: () => this.clearCaches(),
          synthPool,
          onParallelWaveComplete: async () => {
            const wavePool = synthPool;
            synthPool = null;
            if (wavePool) await wavePool.destroy().catch(() => undefined);
          },
        },
      );
      aggregateStats.byMethod['callback-synthesis'] = synthesis.edgesAdded;
      diagnostics.push(...synthesis.diagnostics);
    } catch (error) {
      const message = `Dynamic-edge synthesis failed: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `The index is incomplete.`;
      console.error(`[CodeGraph] ${message}`);
      diagnostics.push({
        severity: 'error',
        code: 'synthesis_failed',
        message,
      });
    } finally {
      const activeSynthPool = synthPool;
      synthPool = null;
      if (activeSynthPool) await activeSynthPool.destroy().catch(() => undefined);
    }
    // A valve failure is load-bearing. Keep it outside the best-effort
    // synthesis catch so it cannot be reported as a successful base index.
    const synthesisWait = options?.afterWrite?.();
    if (synthesisWait) await synthesisWait;
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
      console.error(
        `[phase-timing] callback-synthesis=${Date.now() - synthesisStartedAt}ms`
      );
    }
    options?.onSynthesisProgress?.(1, 1);

    return {
      resolved: [],
      unresolved: [],
      stats: aggregateStats,
      diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
    };
    } finally {
      const activePool = pool;
      pool = null;
      if (activePool) await activePool.destroy().catch(() => undefined);
    }
  }

  /**
   * Get detected frameworks
   */
  getDetectedFrameworks(): string[] {
    this.ensureFrameworkScope();
    return this.frameworks.map((f) => f.name);
  }

  /**
   * Check if reference is to a built-in or external symbol
   */
  private isBuiltInOrExternal(ref: UnresolvedRef): boolean {
    const name = ref.referenceName;
    const isJsTs = ref.language === 'typescript' || ref.language === 'javascript'
      || ref.language === 'tsx' || ref.language === 'jsx';

    // JavaScript/TypeScript built-ins
    if (isJsTs && JS_BUILT_INS.has(name)) {
      return true;
    }

    // Common JS/TS library calls (console.log, Math.floor, JSON.parse)
    if (isJsTs && (name.startsWith('console.') || name.startsWith('Math.') || name.startsWith('JSON.'))) {
      return true;
    }

    // React hooks from React itself
    if (isJsTs && REACT_HOOKS.has(name)) {
      return true;
    }

    // Python built-ins (bare calls only — dotted calls like console.print are method calls)
    if (ref.language === 'python' && PYTHON_BUILT_INS.has(name)) {
      return true;
    }

    // Python built-in method calls (e.g., list.extend, dict.update)
    if (ref.language === 'python') {
      const dotIdx = name.indexOf('.');
      if (dotIdx > 0) {
        const receiver = name.substring(0, dotIdx);
        const method = name.substring(dotIdx + 1);
        // Filter calls on built-in types (list.append, dict.update, etc.)
        if (PYTHON_BUILT_IN_TYPES.has(receiver)) {
          return true;
        }
        // Filter built-in methods on non-class receivers
        // (e.g., items.append where items is a local list variable)
        // But allow if the capitalized receiver matches a known codebase class
        if (PYTHON_BUILT_IN_METHODS.has(method)) {
          const capitalized = receiver.charAt(0).toUpperCase() + receiver.slice(1);
          if (!this.hasKnownName(capitalized)) {
            return true;
          }
        }
      }
      // A bare name colliding with a builtin method (index, get, update, count…)
      // is only a builtin when NOTHING in the codebase declares it. A declared
      // symbol with that exact name — e.g. a Flask/FastAPI view `def index()` or
      // `def get()` — is a real reference target. Mirrors the knownNames guard on
      // the dotted branch above; without it, every handler named after a builtin
      // method silently loses its route→handler edge.
      if (PYTHON_BUILT_IN_METHODS.has(name) && !this.hasKnownName(name)) {
        return true;
      }
    }

    // Go standard library packages — refs like "fmt.Println", "http.ListenAndServe", etc.
    if (ref.language === 'go') {
      const dotIdx = name.indexOf('.');
      if (dotIdx > 0) {
        const pkg = name.substring(0, dotIdx);
        if (GO_STDLIB_PACKAGES.has(pkg)) {
          return true;
        }
      }
      if (GO_BUILT_INS.has(name)) {
        return true;
      }
    }

    // Pascal/Delphi built-ins and standard library units
    if (ref.language === 'pascal') {
      if (PASCAL_UNIT_PREFIXES.some((p) => name.startsWith(p))) {
        return true;
      }
      if (PASCAL_BUILT_INS.has(name)) {
        return true;
      }
    }

    // C/C++ standard library symbols (printf, malloc, std::vector, etc.).
    // Names that collide with user-defined symbols are NOT filtered —
    // C and C++ projects routinely shadow stdlib names (custom allocators
    // define `malloc`/`free`, stream wrappers define `read`/`write`/`open`,
    // containers define `move`/`swap`, logging libs wrap `printf`). Killing
    // those resolutions makes the graph wrong, not cleaner. We only filter
    // when there's no user node with this name — then name-matching would
    // produce zero edges anyway and the filter just short-circuits work.
    if (ref.language === 'c' || ref.language === 'cpp') {
      // C++ std:: namespace prefix — safe to filter unconditionally,
      // since `std::foo` is never a user-defined qualified name in
      // tree-sitter output.
      if (name.startsWith('std::')) return true;
      if (C_BUILT_INS.has(name) || CPP_BUILT_INS.has(name)) {
        return !this.hasAnyPossibleMatch(name);
      }
    }

    return false;
  }

  /** Cached single-node lookup by ID (avoids millions of repeated point queries). */
  private nodeById(id: string): Node | null {
    const cached = this.nodeByIdCache.get(id);
    if (cached !== undefined) return cached;
    const node = this.queries.getNodeById(id);
    this.nodeByIdCache.set(id, node);
    return node;
  }

  /**
   * Get file path from node ID
   */
  private getFilePathFromNodeId(nodeId: string): string {
    const node = this.nodeById(nodeId);
    return node?.filePath || '';
  }

  /**
   * Get language from node ID
   */
  private getLanguageFromNodeId(nodeId: string): UnresolvedRef['language'] {
    const node = this.nodeById(nodeId);
    return node?.language || 'unknown';
  }

  /**
   * Drop an import/name-strategy resolution that crosses a language family.
   * Two regimes (mirrors `applyLanguageGate`'s candidate filter):
   *  - `references` (type usage): STRICT — a `Type.member` static read names a
   *    same-family type, never a coincidentally same-named symbol in another
   *    language. Drops any non-same-family target.
   *  - `imports` (import binding / `#include`): both-known — a C++ `#include
   *    "X.h"` must not resolve to a same-named ObjC header on another platform
   *    (basename collision), but a singleton-family / SFC language (`vue` →
   *    `.ts`) importing across is left alone.
   * Applies to the import (strategy 2) + name-match (strategy 3) results.
   */
  /**
   * Collect the `@using` namespaces in scope for a `.razor`/`.cshtml` file: its
   * own `@using` directives plus every `_Imports.razor` from the file's folder up
   * to the project root (Razor `_Imports` cascade). Cached per file.
   */
  private getRazorUsings(filePath: string): string[] {
    const cached = this.razorUsingsCache.get(filePath);
    if (cached) return cached;
    const usings = new Set<string>();
    const addFrom = (src: string | null): void => {
      if (!src) return;
      for (const m of src.matchAll(/^\s*@using\s+(?:static\s+)?([A-Za-z_][\w.]*)/gm)) usings.add(m[1]!);
    };
    addFrom(this.context.readFile(filePath));
    let dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
    // Walk up to the project root, reading each level's _Imports.razor.
    for (;;) {
      addFrom(this.context.readFile(dir ? `${dir}/_Imports.razor` : '_Imports.razor'));
      if (!dir) break;
      const slash = dir.lastIndexOf('/');
      dir = slash >= 0 ? dir.slice(0, slash) : '';
    }
    const arr = [...usings];
    this.razorUsingsCache.set(filePath, arr);
    return arr;
  }

  /**
   * Resolve a Razor/Blazor simple type ref through the file's `@using`
   * namespaces: `CatalogBrand` + `@using BlazorShared.Models` → the node whose
   * qualified name is `BlazorShared.Models::CatalogBrand`. Only resolves when the
   * `@using` set yields exactly ONE type (otherwise it stays ambiguous and falls
   * through to name-matching).
   */
  private resolveRazorUsing(ref: UnresolvedRef): ResolvedRef | null {
    if (ref.referenceName.includes('.') || ref.referenceName.includes('::')) return null;
    const usings = this.getRazorUsings(ref.filePath);
    if (usings.length === 0) return null;
    const found = new Map<string, Node>();
    for (const ns of usings) {
      for (const cand of this.context.getNodesByQualifiedName(`${ns}::${ref.referenceName}`)) {
        found.set(cand.id, cand);
      }
    }
    if (found.size !== 1) return null;
    const target = found.values().next().value!;
    return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'import' };
  }

  private gateLanguage(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result) return result;
    const target = this.nodeById(result.targetNodeId);
    if (ref.referenceKind === 'instantiates' && target && !isValidInstantiationTarget(target, ref)) {
      return null;
    }
    if (
      ref.referenceKind === 'type_of' &&
      (ref.language === 'c' || ref.language === 'cpp') &&
      target &&
      !CPP_TYPE_TARGET_KINDS.has(target.kind)
    ) {
      return null;
    }
    if (
      ref.referenceKind === 'references' &&
      (ref.language === 'c' || ref.language === 'cpp') &&
      isRefTargetGateEnabled() &&
      target &&
      CPP_LOW_VALUE_REF_TARGET_KINDS.has(target.kind)
    ) {
      return null;
    }
    const tgt = target?.language ?? this.getLanguageFromNodeId(result.targetNodeId);
    if (!tgt || !ref.language) return result;
    if (
      (ref.referenceKind === 'references' || ref.referenceKind === 'type_of') &&
      !sameLanguageFamily(tgt, ref.language)
    ) return null;
    if (
      ref.referenceKind === 'instantiates' &&
      !sameInstantiationLanguageFamily(tgt, ref.language, ref.filePath)
    ) return null;
    if (ref.referenceKind === 'imports' && crossesKnownFamily(tgt, ref.language)) return null;
    return refineCppOverload(result, target, ref, this.context);
  }

  /**
   * Drop a FRAMEWORK-strategy resolution that crosses two *known* language
   * families for a type-usage (`references`) or import-binding (`imports`)
   * edge. The framework strategy is intentionally ungated for cross-language
   * bridges, but those legitimate bridges are either `calls` edges (RN/Expo
   * JS → native) or config↔code edges whose config side (`yaml`/`blade`/…) is
   * not a known programming-language family. A `references`/`imports` edge
   * between two *known* families is always a coincidental name collision — the
   * React/Svelte/Vue PascalCase component resolvers name-match `getNodesByName`
   * without a language check, so a TS `<TestRunner>` ref happily matched a
   * Kotlin `class TestRunner`. Gating only the both-known-cross-family case
   * lets config bridges and `calls` bridges through untouched.
   */
  private gateFrameworkLanguage(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result) return result;
    if (ref.referenceKind === 'instantiates' || ref.language==='cpp' && ref.referenceKind==='calls') return this.gateLanguage(result, ref);
    if (ref.referenceKind !== 'references' && ref.referenceKind !== 'imports') return result;
    const tgt = this.getLanguageFromNodeId(result.targetNodeId);
    if (tgt && ref.language && crossesKnownFamily(tgt, ref.language)) return null;
    return result;
  }
}

/**
 * Create a reference resolver instance
 */
export function createResolver(projectRoot: string, queries: QueryBuilder): ReferenceResolver {
  const resolver = new ReferenceResolver(projectRoot, queries);
  resolver.initialize();
  return resolver;
}
