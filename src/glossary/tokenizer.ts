/**
 * Two-stage C/C++ identifier tokenizer and noise filter.
 *
 * Stage 1 (typos-style state machine):
 *   Splits snake_case, CamelCase, PascalCase, consecutive uppercase acronyms
 *   (e.g. `First10HTMLTokens`, `NGAP_UE_S1AP_ID`, `OGS_NAS_5GS_PDU`), and
 *   strips C/C++ typedef suffixes (`_t`, `_s`, `_e`, `_u`), hex literals,
 *   and namespace separators while preserving protocol/generation tokens
 *   like `5gs`, `5gmm`, `5gsm`, `3gpp`, `s1ap`, `n2`, `n4`, `ipv4`, `http2`.
 *
 * Stage 2 (spiral/Ronin-style corpus-frequency Viterbi DP splitter):
 *   Uses the repository's own Stage-1 clean token frequencies + standard
 *   vocabulary to segment unseparated glued compounds (e.g. `scellact` ->
 *   `scell` + `act`, `pwrctrl` -> `pwr` + `ctrl`, `smfctx` -> `smf` + `ctx`,
 *   `nasmsg` -> `nas` + `msg`).
 *
 * Noise filter (nostril-style heuristics):
 *   Filters hex hashes, pure numbers, C/C++ keywords/stdint types, and
 *   low-plausibility gibberish strings.
 */

import type { RawTokenOccurrence, StemCategory } from './types';

// -----------------------------------------------------------------------------
// Standard C/C++ keywords, stdint types, and noise tokens to ignore completely
// -----------------------------------------------------------------------------

const CODE_KEYWORDS = new Set<string>([
  // C / C++ keywords
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
  'bool', 'true', 'false', 'nullptr', 'null', 'class', 'namespace', 'template',
  'typename', 'public', 'private', 'protected', 'virtual', 'override', 'final',
  'explicit', 'mutable', 'constexpr', 'noexcept', 'decltype', 'static_cast',
  'dynamic_cast', 'reinterpret_cast', 'const_cast', 'operator', 'friend', 'using',
  'try', 'catch', 'throw', 'new', 'delete', 'this', 'alignas', 'alignof',
  // Preprocessor & common C macros / stdlib types
  'define', 'undef', 'ifdef', 'ifndef', 'endif', 'elif', 'include', 'pragma',
  'uint8', 'uint16', 'uint32', 'uint64', 'int8', 'int16', 'int32', 'int64',
  'u8', 'u16', 'u32', 'u64', 's8', 's16', 's32', 's64', 'i8', 'i16', 'i32', 'i64',
  'ssize', 'ptrdiff', 'uintptr', 'intptr', 'wchar', 'char16', 'char32',
  'std', 'stl', 'glibc', 'posix', 'errno', 'stdin', 'stdout', 'stderr',
  'printf', 'sprintf', 'snprintf', 'fprintf', 'vsnprintf', 'scanf', 'sscanf',
  'memcpy', 'memmove', 'memset', 'memcmp', 'strlen', 'strcmp', 'strncmp',
  'strcpy', 'strncpy', 'strcat', 'strncat', 'strchr', 'strstr', 'strdup',
  'malloc', 'calloc', 'realloc', 'free', 'assert', 'abort', 'exit',
  'va_list', 'va_start', 'va_end', 'typeof', 'attribute', 'unused', 'packed',
  'likely', 'unlikely', 'deprecated', 'weak', 'always', 'never',
  // Common include guard / file suffixes & synthetic parser names
  'hpp', 'cpp', 'cxx', 'hxx', 'cc', 'hh', 'inl', 'anonymous',
  // Common embedded/C/C++ primitive aliases & reserved placeholder tokens
  'uint', 'uchar', 'ulong', 'ushort', 'sint', 'schar', 'dword', 'boolean',
  'int128', 'uint128', 'longlong', 'ulonglong', 'float32', 'float64', 'f32', 'f64',
  'rsvd', 'resv', 'rsv', 'dummy', 'padding', 'pretty', 'lineno', 'builtin',
]);

/**
 * Ultra-generic programming verbs/variables/placeholders that carry virtually zero
 * business or domain retrieval value. Checked in `classifyStem` (returning `'standard'`)
 * so they are excluded from LLM expansion and do NOT crowd out `_global` slots, while
 * remaining intact in Stage-1 tokenization for identifier-splitting integrity.
 */
export const LOW_VALUE_DROP_STEMS = new Set<string>([
  'get', 'set', 'add', 'del', 'rm', 'rem', 'ins', 'put',
  'ok', 'fail', 'tmp', 'temp', 'len', 'idx', 'ptr', 'num', 'cnt', 'val', 'vals',
  'str', 'strs', 'arg', 'args', 'opt', 'opts', 'param', 'params', 'var', 'vars',
  'ret', 'rc', 'rv', 'res', 'id', 'ids', 'pos', 'off', 'ofs',
  'cur', 'curr', 'prev', 'next', 'nxt', 'src', 'dst', 'dest',
  'fn', 'func', 'funcs', 'cpy', 'copy', 'mv', 'clr', 'chk', 'check', 'vfy', 'verify',
  'max', 'min', 'avg', 'sum', 'tot', 'obj', 'objs', 'inst', 'ref', 'refs',
  'in', 'out', 'dn', 'ver', 'rev', 'aux', 'misc',
  'ctor', 'dtor', 'cmp', 'diff', 'typ', 'cls',
  'retcode', 'retval', 'errcode', 'errmsg', 'errstr', 'buflen', 'bufsize', 'maxlen', 'minlen',
  'test', 'tst', 'mock', 'stub', 'ut', 'it', 'bench', 'perf',
]);

/**
 * Generic engineering abbreviations & action/container stems that belong in
 * `_global.glossary.yml` rather than crowding out subsystem-specific domain terms.
 *
 * Keeping them in `_global` means:
 *   1. Subsystem glossaries focus on domain-specific abbreviations (e.g. FAR/PDR/SEID/SUPI/GUTI).
 *   2. Common engineering abbreviations (ctx/cfg/req/rsp/est/rel/mgr/tbl/cb) are still
 *      translated and indexed globally so Chinese queries like "上下文/配置/请求/建立/释放"
 *      work uniformly across the entire repository.
 */
export const GENERIC_ENGINEERING_STEMS = new Set<string>([
  'ctx', 'ctxt', 'mgr', 'mngr', 'cb', 'cbk', 'tbl', 'proc', 'cfg', 'conf', 'config',
  'init', 'fini', 'uninit', 'deinit', 'err', 'errno', 'ret', 'rc', 'rv', 'res',
  'buf', 'buff', 'bufs', 'len', 'idx', 'ptr', 'num', 'cnt', 'tmp', 'temp', 'val', 'vals',
  'str', 'strs', 'msg', 'msgs', 'req', 'reqs', 'rsp', 'resp', 'ind', 'cnf', 'conf',
  'ack', 'nack', 'nak', 'rej', 'hdr', 'hdrs', 'max', 'min', 'avg', 'sum', 'cnt',
  'list', 'lst', 'node', 'nodes', 'hash', 'htbl', 'pool', 'lock', 'mtx', 'mutex',
  'rwlock', 'sem', 'cond', 'tmr', 'timer', 'sock', 'sk', 'fd', 'fds', 'pkt', 'pkts',
  'mem', 'alloc', 'dealloc', 'impl', 'util', 'utils', 'hlp', 'helper', 'dbg', 'debug',
  'log', 'logs', 'dump', 'fmt', 'opt', 'opts', 'arg', 'args', 'param', 'params',
  'env', 'ver', 'rev', 'id', 'ids', 'pos', 'off', 'ofs', 'cap', 'lim', 'thr', 'thd',
  'wrk', 'evt', 'ev', 'evts', 'sig', 'cmd', 'cmds', 'op', 'ops', 'fn', 'func', 'funcs',
  'hdl', 'hdlr', 'handler', 'mod', 'sub', 'pub', 'src', 'dst', 'dest', 'prev', 'next',
  'cur', 'curr', 'ref', 'refs', 'obj', 'objs', 'inst', 'info', 'stat', 'stats',
  'desc', 'spec', 'attr', 'attrs', 'prop', 'props', 'flag', 'flags', 'msk', 'mask',
  'vec', 'arr', 'map', 'que', 'queue', 'iov', 'sync', 'async', 'notif', 'notify',
  'ok', 'fail', 'warn', 'fatal', 'trace', 'chk', 'check', 'vfy', 'verify',
  'enc', 'dec', 'ser', 'deser', 'cpy', 'copy', 'mv', 'clr', 'rst', 'upd', 'del',
  'rm', 'rem', 'ins', 'add', 'get', 'set', 'put', 'est', 'rel', 'act', 'deact',
  'reg', 'unreg', 'dereg', 'assoc', 'disassoc', 'conn', 'disconn', 'tmo', 'exp',
  'enq', 'deq', 'acq', 'tx', 'rx', 'ul', 'dl', 'up', 'dn', 'in', 'out',
  'addr', 'addrs', 'port', 'ip', 'ipv4', 'ipv6', 'uri', 'url', 'fqdn', 'host',
  'http', 'http2', 'tcp', 'udp', 'tls', 'ssl', 'dns', 'json', 'yaml', 'xml', 'bson',
  'db', 'sql', 'cli', 'srv', 'svr', 'svc', 'api', 'rpc', 'ipc', 'io', 'fs', 'os',
  'sys', 'dev', 'drv', 'hw', 'sw', 'fw', 'lib', 'app', 'pkg', 'bin', 'exe',
  'test', 'tst', 'mock', 'stub', 'ut', 'it', 'bench', 'perf',
  // Common generic engineering/data-structure abbreviations kept in `_global`
  'def', 'defs', 'glob', 'iter', 'dup', 'dups', 'avail', 'ctr',
  'priv', 'prot', 'iface', 'intf', 'sockopt', 'tok', 'toks',
  'elem', 'elems', 'ent', 'ents', 'rec', 'recs', 'fld', 'flds',
  'seq', 'seqno', 'grp', 'grps', 'ctrl', 'ctl', 'comm',
  'rcount', 'refcnt', 'refcount', 'part', 'parts',
  'rbtree', 'btree', 'trie', 'getopt', 'epoll', 'kqueue', 'uuid',
  'unreach', 'dstip', 'srcip',
]);

/**
 * Compact standard English + general programming dictionary.
 * Words here are considered self-explanatory English words (NOT mystery abbreviations)
 * UNLESS strong uppercase acronym evidence or scope concentration overrides them
 * (e.g. `RAN`, `FAR`, `BAR`, `MAR`, `RAT`, `MAC`, `CAP`, `ACT` in telecom C repos).
 */
export const STANDARD_ENGLISH_WORDS = new Set<string>([
  // Common English words & programming nouns/verbs/adjectives
  'abort', 'about', 'above', 'accept', 'accepted', 'access', 'account', 'accumulate',
  'acquire', 'action', 'activate', 'activation', 'active', 'actual', 'adapt', 'adapter',
  'add', 'added', 'adding', 'addition', 'additional', 'address', 'addresses', 'adjust',
  'admin', 'advance', 'after', 'again', 'agent', 'aggregate', 'alarm', 'alert', 'algo',
  'algorithm', 'algorithms', 'alias', 'align', 'aligned', 'alignment', 'alive', 'all', 'allocate',
  'allocated', 'allocation', 'allocator', 'allow', 'allowed', 'alone', 'already', 'also',
  'alter', 'alternate', 'always', 'amount', 'analyze', 'analytics', 'anchor', 'and', 'angle', 'answer',
  'any', 'append', 'apply', 'applied', 'archive', 'area', 'argument', 'arguments', 'array',
  'arrive', 'ascii', 'ask', 'assert', 'assign', 'assigned', 'assignment', 'assist',
  'assistance', 'associate', 'associated', 'association', 'assume', 'attach', 'attached',
  'attachment', 'attempt', 'attribute', 'attributes', 'audit', 'authenticate', 'authenticated',
  'authentication', 'author', 'authority', 'authorize', 'authorized', 'authorization',
  'auto', 'automatic', 'available', 'average', 'avoid', 'await', 'aware',
  'back', 'backend', 'background', 'backoff', 'backup', 'backward', 'bad', 'balance',
  'band', 'bandwidth', 'banner', 'bar', 'base', 'basic', 'batch', 'bearer', 'before', 'begin',
  'behavior', 'behind', 'below', 'bench', 'benchmark', 'best', 'between', 'beyond', 'big',
  'binary', 'bind', 'binding', 'bit', 'bitmap', 'bits', 'black', 'blank', 'block',
  'blocked', 'blocking', 'blue', 'board', 'body', 'book', 'bool', 'boolean', 'boot',
  'bootstrap', 'border', 'both', 'bottom', 'bound', 'boundary', 'box', 'branch', 'break',
  'bridge', 'brief', 'broadcast', 'broker', 'bucket', 'buffer', 'buffered', 'buffering',
  'buffers', 'build', 'builder', 'building', 'built', 'bulk', 'bundle', 'burst', 'bus',
  'busy', 'button', 'by', 'bypass', 'byte', 'bytes',
  'cache', 'cached', 'caching', 'calc', 'calculate', 'calculation', 'call', 'callback',
  'callbacks', 'called', 'caller', 'callers', 'calling', 'calls', 'cancel', 'canceled',
  'cancelled', 'candidate', 'candidates', 'cannot', 'capability', 'capabilities', 'capacity',
  'capture', 'card', 'care', 'carrier', 'carry', 'case', 'cases', 'cast', 'catalog',
  'catch', 'category', 'cause', 'causes', 'cell', 'cells', 'center', 'central', 'cert',
  'certificate', 'chain', 'challenge', 'change', 'changed', 'changes', 'channel', 'channels',
  'char', 'character', 'characters', 'charge', 'charging', 'chart', 'check', 'checked',
  'checker', 'checking', 'checksum', 'child', 'children', 'choice', 'choose', 'chunk',
  'chunks', 'cipher', 'ciphering', 'circle', 'circuit', 'class', 'classes', 'classify',
  'classifier', 'clean', 'cleaner', 'cleanup', 'clear', 'cleared', 'client', 'clients',
  'clock', 'clone', 'close', 'closed', 'closing', 'cluster', 'code', 'codec', 'codes',
  'coding', 'cold', 'collect', 'collection', 'collector', 'collision', 'color', 'column',
  'combine', 'combined', 'command', 'commands', 'comment', 'comments', 'commit', 'committed',
  'common', 'compact', 'compare', 'comparison', 'compat', 'compatible', 'compile', 'compiler',
  'complete', 'completed', 'completion', 'complex', 'component', 'components', 'compose',
  'composite', 'compress', 'compressed', 'compression', 'compute', 'computed', 'concat',
  'conceal', 'concealed', 'concept', 'concurrent', 'condition', 'conditional', 'conditions',
  'config', 'configure', 'configured', 'configuration', 'confirm', 'confirmation', 'conflict',
  'congestion', 'connect', 'connected', 'connection', 'connections', 'connectivity', 'connector', 'console',
  'const', 'constant', 'constants', 'constraint', 'construct', 'constructor', 'consume',
  'consumer', 'contact', 'contain', 'container', 'contains', 'content', 'contents', 'context',
  'contexts', 'continue', 'continuous', 'contract', 'control', 'controller', 'controls',
  'convert', 'converter', 'cookie', 'coord', 'coordinate', 'coordinator', 'copy', 'copied',
  'core', 'correct', 'correlate', 'correlation', 'corrupt', 'cost', 'count', 'counter',
  'counters', 'country', 'couple', 'cover', 'coverage', 'crash', 'create', 'created',
  'creation', 'creator', 'credential', 'credentials', 'credit', 'critical', 'cross', 'crypto',
  'current', 'cursor', 'custom', 'customer', 'cut', 'cycle', 'cycles',
  'daemon', 'daily', 'data', 'database', 'date', 'day', 'dead', 'deadline', 'deal',
  'deactivate', 'deactivation', 'debug', 'decay', 'decide', 'decision', 'declare',
  'declaration', 'decode', 'decoded', 'decoder', 'decoding', 'decompress', 'decorate',
  'decorator', 'decrease', 'decrement', 'decrypt', 'decryption', 'dedicated', 'deep',
  'default', 'defaults', 'defer', 'deferred', 'define', 'defined', 'definition', 'definitions',
  'degree', 'delay', 'delayed', 'delegate', 'delete', 'deleted', 'deletion', 'deliver',
  'delivery', 'delta', 'demand', 'demo', 'deny', 'denied', 'depend', 'dependency', 'depth',
  'dequeue', 'deregister', 'deregistration', 'derive', 'derived', 'describe', 'description',
  'descriptor', 'design', 'destination', 'destroy', 'destroyed', 'detach', 'detached',
  'detail', 'details', 'detect', 'detected', 'detection', 'detector', 'determine', 'device',
  'devices', 'diagnostic', 'diagnostics', 'dial', 'dialog', 'dict', 'dictionary', 'diff',
  'differ', 'difference', 'different', 'digest', 'digit', 'digits', 'direct', 'direction',
  'directory', 'dirty', 'disable', 'disabled', 'discard', 'disconnect', 'disconnected',
  'discover', 'discovery', 'disk', 'dispatch', 'dispatcher', 'display', 'distance', 'distinct',
  'distribute', 'distributed', 'distribution', 'divide', 'do', 'doc', 'document', 'domain',
  'domains', 'done', 'double', 'down', 'downlink', 'download', 'downstream', 'draft', 'drain',
  'draw', 'drive', 'driver', 'drop', 'dropped', 'dual', 'dummy', 'dump', 'dup', 'duplicate',
  'duration', 'during', 'dynamic',
  'each', 'eager', 'early', 'echo', 'edge', 'edges', 'edit', 'editor', 'effect', 'effective',
  'efficient', 'effort', 'egress', 'either', 'elapsed', 'element', 'elements', 'eligible',
  'else', 'embed', 'embedded', 'emergency', 'emit', 'emitter', 'empty', 'enable', 'enabled',
  'encode', 'encoded', 'encoder', 'encoding', 'encrypt', 'encrypted', 'encryption', 'end',
  'ending', 'endpoint', 'endpoints', 'ends', 'enforce', 'enforcement', 'engine', 'enqueue',
  'ensure', 'enter', 'entering', 'entire', 'entity', 'entities', 'entries', 'entry', 'enum',
  'enumerate', 'enumerated', 'enumeration', 'environment', 'epoch', 'equal', 'equals', 'equipment', 'erase', 'error',
  'errors', 'escape', 'establish', 'established', 'establishment', 'estimate', 'eval',
  'evaluate', 'evaluation', 'even', 'event', 'events', 'ever', 'every', 'evidence', 'exact',
  'example', 'exceed', 'exceeded', 'except', 'exception', 'exchange', 'exclude', 'excluded',
  'exclusive', 'exec', 'execute', 'execution', 'exempt', 'exist', 'existing', 'exists',
  'exit', 'expand', 'expanded', 'expansion', 'expect', 'expected', 'expire', 'expired',
  'expiry', 'explain', 'explicit', 'explore', 'export', 'exported', 'expose', 'expr',
  'expression', 'extend', 'extended', 'extension', 'extensions', 'extent', 'external',
  'extra', 'extract', 'extracted', 'extraction', 'extractor',
  'fabric', 'face', 'facility', 'fact', 'factor', 'factory', 'fail', 'failed', 'failing',
  'failure', 'failures', 'fair', 'fake', 'fall', 'fallback', 'false', 'family', 'fan', 'far',
  'fast', 'fatal', 'fault', 'feature', 'features', 'feed', 'feedback', 'fence', 'fetch',
  'fetched', 'field', 'fields', 'fifo', 'file', 'filename', 'files', 'fill', 'filled',
  'filter', 'filtered', 'filtering', 'final', 'finalize', 'find', 'finder', 'fine', 'finish',
  'finished', 'fire', 'firewall', 'firmware', 'first', 'fit', 'fix', 'fixed', 'flag', 'flags',
  'flat', 'flatten', 'flex', 'flexible', 'float', 'floor', 'flow', 'flows', 'flush',
  'flushed', 'focus', 'fold', 'folder', 'follow', 'following', 'font', 'footer', 'for',
  'forbid', 'forbidden', 'force', 'forced', 'foreign', 'fork', 'form', 'format', 'formatter',
  'forward', 'forwarded', 'forwarding', 'found', 'four', 'fourth', 'fraction', 'fragment',
  'frame', 'framed', 'frames', 'framework', 'free', 'freed', 'freeze', 'freq', 'frequency',
  'fresh', 'from', 'front', 'frontend', 'frozen', 'full', 'fully', 'func', 'function',
  'functions', 'fuse', 'fusion', 'future', 'fuzzy',
  'gain', 'gap', 'garbage', 'gate', 'gateway', 'gather', 'general', 'generate', 'generated',
  'generation', 'generator', 'generic', 'geo', 'get', 'getter', 'given', 'global', 'glob',
  'go', 'goal', 'good', 'grace', 'graceful', 'grade', 'grant', 'granted', 'graph', 'gray',
  'great', 'greater', 'green', 'grid', 'ground', 'group', 'grouped', 'groups', 'grow',
  'growth', 'guard', 'guess', 'guest', 'guide',
  'half', 'halt', 'hand', 'handle', 'handled', 'handler', 'handlers', 'handling', 'handover',
  'handshake', 'hang', 'hard', 'hardware', 'has', 'hash', 'hashed', 'hashing', 'have',
  'head', 'header', 'headers', 'health', 'healthy', 'heap', 'heart', 'heartbeat', 'heavy',
  'height', 'hello', 'help', 'helper', 'helpers', 'here', 'hex', 'hidden', 'hide',
  'hierarchy', 'high', 'higher', 'highest', 'highlight', 'hint', 'hints', 'histogram', 'history', 'hit',
  'hits', 'hold', 'holder', 'home', 'hook', 'hooks', 'hop', 'hops', 'host', 'hostname',
  'hosts', 'hot', 'hour', 'hours', 'how', 'hub', 'human', 'hybrid',
  'icon', 'idea', 'ideal', 'ident', 'identical', 'identifier', 'identifiers', 'identify',
  'identity', 'identities', 'idle', 'if', 'ignore', 'ignored', 'illegal', 'image',
  'immediate', 'immutable', 'impact', 'implement', 'implementation', 'implicit', 'import',
  'importance', 'important', 'imported', 'imports', 'improve', 'in', 'inactive', 'inbound',
  'inc', 'include', 'included', 'includes', 'incoming', 'incomplete', 'increase', 'increment',
  'incremental', 'index', 'indexed', 'indexer', 'indexes', 'indexing', 'indicate', 'indication',
  'indicator', 'indirect', 'individual', 'infer', 'infinite', 'info', 'inform', 'information', 'ingress',
  'inherit', 'inherited', 'init', 'initial', 'initialize', 'initialized', 'initializer',
  'initiate', 'initiated', 'initiator', 'inject', 'injected', 'inline', 'inner', 'input',
  'inputs', 'insert', 'inserted', 'insertion', 'inside', 'inspect', 'install', 'installer',
  'instance', 'instances', 'instant', 'instead', 'instruction', 'instrument', 'int',
  'integer', 'integral', 'integrate', 'integration', 'integrity', 'intent', 'inter',
  'interact', 'interactive', 'intercept', 'interest', 'interface', 'interfaces', 'interior',
  'intermediate', 'internal', 'internet', 'interval', 'into', 'intra', 'invalid', 'invalidate',
  'invariant', 'inverse', 'invert', 'invoke', 'invoked', 'ip', 'is', 'isolate', 'isolated',
  'isolation', 'issue', 'issued', 'issuer', 'item', 'items', 'iter', 'iterate', 'iteration',
  'iterator',
  'job', 'jobs', 'join', 'joined', 'journal', 'json', 'jump', 'just',
  'keep', 'keepalive', 'kernel', 'key', 'keys', 'keyword', 'kill', 'killed', 'kind', 'kinds',
  'know', 'knowledge', 'known',
  'label', 'labels', 'lag', 'lan', 'land', 'lang', 'language', 'large', 'larger', 'last',
  'late', 'latency', 'later', 'latest', 'launch', 'layer', 'layers', 'layout', 'lazy',
  'lead', 'leader', 'leading', 'leaf', 'leak', 'learn', 'lease', 'least', 'leave', 'left',
  'legacy', 'legal', 'len', 'length', 'lengths', 'less', 'let', 'letter', 'level', 'levels',
  'lex', 'lexical', 'lib', 'library', 'license', 'life', 'lifecycle', 'lifetime', 'lift',
  'light', 'like', 'likely', 'limit', 'limited', 'limiter', 'limits', 'line', 'linear',
  'lines', 'link', 'linked', 'linker', 'links', 'list', 'listen', 'listener', 'listing',
  'lists', 'literal', 'live', 'load', 'loaded', 'loader', 'loading', 'local', 'locale',
  'locate', 'location', 'locations', 'lock', 'locked', 'locking', 'locks', 'log', 'logged',
  'logger', 'logging', 'logic', 'logical', 'login', 'logout', 'logs', 'long', 'longer',
  'longest', 'look', 'lookup', 'loop', 'loopback', 'loose', 'lose', 'loss', 'lost', 'lot',
  'low', 'lower', 'lowest', 'lru',
  'machine', 'macro', 'macros', 'magic', 'mail', 'main', 'maintain', 'major', 'make',
  'maker', 'malformed', 'manage', 'managed', 'management', 'manager', 'mandatory', 'manifest',
  'manual', 'many', 'map', 'mapped', 'mapper', 'mapping', 'mappings', 'maps', 'mar', 'margin',
  'mark', 'marked', 'marker', 'markers', 'marshal', 'mask', 'masked', 'mass', 'master',
  'match', 'matched', 'matcher', 'matches', 'matching', 'material', 'math', 'matrix', 'max',
  'maximum', 'may', 'maybe', 'mean', 'meaning', 'measure', 'media', 'median', 'medium',
  'meet', 'member', 'members', 'membership', 'memo', 'memory', 'mention', 'menu', 'merge',
  'merged', 'mesh', 'message', 'messages', 'meta', 'metadata', 'meter', 'method', 'methods',
  'metric', 'metrics', 'micro', 'mid', 'middle', 'migrate', 'migration', 'milli', 'min',
  'minimal', 'minimize', 'minimum', 'minor', 'minus', 'minute', 'mirror', 'misc', 'mismatch',
  'miss', 'missed', 'missing', 'mix', 'mixed', 'mobile', 'mobility', 'mock', 'mode', 'model',
  'models', 'modes', 'modification', 'modified', 'modifier', 'modify', 'module', 'modules',
  'monitor', 'monitoring', 'mono', 'month', 'more', 'most', 'mount', 'mounted', 'move',
  'moved', 'movement', 'multi', 'multicast', 'multiple', 'multiply', 'must', 'mutable',
  'mutate', 'mutation', 'mutex', 'mutual',
  'name', 'named', 'names', 'namespace', 'namespaces', 'nano', 'narrow', 'native', 'natural',
  'navigate', 'navigation', 'near', 'nearest', 'need', 'needed', 'needs', 'neg', 'negate',
  'negative', 'negotiate', 'negotiation', 'neighbor', 'neighbors', 'neighbour', 'nest',
  'nested', 'net', 'network', 'networks', 'neutral', 'never', 'new', 'next', 'nice', 'nil',
  'no', 'node', 'nodes', 'noise', 'noisy', 'non', 'nonce', 'none', 'noop', 'nor', 'norm',
  'normal', 'normalize', 'normalized', 'not', 'note', 'notes', 'nothing', 'notice',
  'notification', 'notifications', 'notify', 'now', 'null', 'nullable', 'num', 'number',
  'numbers', 'numeric',
  'object', 'objects', 'observe', 'observer', 'obtain', 'occur', 'occurrence', 'octet',
  'octets', 'odd', 'of', 'off', 'offer', 'offline', 'offset', 'offsets', 'often', 'ok',
  'okay', 'old', 'older', 'omit', 'on', 'once', 'one', 'online', 'only', 'op', 'opaque',
  'open', 'opened', 'opening', 'operand', 'operate', 'operation', 'operational', 'operations', 'operator',
  'opt', 'optimal', 'optimization', 'optimize', 'option', 'optional', 'options', 'or', 'oracle', 'order',
  'ordered', 'ordering', 'ordinary', 'org', 'origin', 'original', 'other', 'others', 'out',
  'outbound', 'outcome', 'outer', 'outgoing', 'output', 'outputs', 'over', 'overall',
  'overflow', 'overhead', 'overlap', 'overlay', 'overload', 'override', 'overridden',
  'overview', 'overwrite', 'own', 'owned', 'owner', 'ownership',
  'pack', 'package', 'packages', 'packed', 'packet', 'packets', 'pad', 'padding', 'page',
  'pages', 'paging', 'pair', 'paired', 'pairs', 'panel', 'panic', 'parallel', 'param',
  'parameter', 'parameters', 'params', 'parent', 'parents', 'parity', 'parse', 'parsed',
  'parser', 'parsing', 'part', 'partial', 'participant', 'particle', 'partition', 'partner',
  'parts', 'pass', 'passed', 'passive', 'password', 'past', 'patch', 'path', 'paths',
  'pattern', 'patterns', 'pause', 'paused', 'pay', 'payload', 'payloads', 'peak', 'peek',
  'peer', 'peers', 'penalty', 'pending', 'per', 'percent', 'perf', 'perform', 'performance',
  'period', 'periodic', 'peripheral', 'permanent', 'permission', 'permissions', 'permit',
  'persist', 'persistent', 'person', 'phase', 'phases', 'phone', 'physical', 'pick', 'picker',
  'piece', 'pin', 'ping', 'pinned', 'pipe', 'pipeline', 'pivot', 'place', 'placeholder',
  'plain', 'plan', 'plane', 'planner', 'platform', 'play', 'player', 'plugin', 'plugins',
  'plural', 'plus', 'point', 'pointer', 'pointers', 'points', 'policy', 'policies', 'poll',
  'poller', 'polling', 'poly', 'pool', 'pooled', 'pop', 'popular', 'populate', 'populated',
  'port', 'portable', 'portal', 'ports', 'pos', 'position', 'positive', 'possible', 'post',
  'postfix', 'potential', 'power', 'practice', 'pre', 'preamble', 'precede', 'precise',
  'precision', 'preempt', 'preemption', 'prefer', 'preferred', 'prefix', 'prefixes',
  'prefetch', 'preload', 'prepare', 'prepared', 'prepend', 'presence', 'present', 'preserve',
  'preset', 'press', 'pretty', 'prev', 'prevent', 'preview', 'previous', 'price', 'primary',
  'prime', 'primitive', 'principal', 'print', 'printer', 'prior', 'priority', 'private',
  'privilege', 'probe', 'problem', 'proc', 'procedure', 'procedures', 'proceed', 'process',
  'processed', 'processing', 'processor', 'produce', 'producer', 'product', 'profile',
  'profiles', 'program', 'progress', 'project', 'projects', 'promise', 'promote', 'prompt',
  'prompts', 'proof', 'prop', 'propagate', 'propagation', 'proper', 'property', 'properties',
  'proposal', 'propose', 'prose', 'protect', 'protected', 'protection', 'proto', 'protocol',
  'protocols', 'prototype', 'prove', 'provenance', 'provide', 'provider', 'provision',
  'proxy', 'prune', 'pseudo', 'pub', 'public', 'publish', 'published', 'publisher', 'pull',
  'pulse', 'pure', 'purge', 'purpose', 'push', 'pushed', 'put',
  'qualify', 'qualified', 'quality', 'quant', 'quantity', 'quarter', 'query', 'queries',
  'question', 'queue', 'queued', 'queues', 'quick', 'quiet', 'quit', 'quota', 'quote',
  'quoted',
  'race', 'radio', 'radius', 'radix', 'raise', 'ran', 'random', 'range', 'ranges', 'ranging', 'rank', 'ranked',
  'ranking', 'rapid', 'rare', 'rat', 'rate', 'rates', 'ratio', 'raw', 're', 'reach', 'reachable', 'react',
  'reactive', 'read', 'readable', 'reader', 'readers', 'reading', 'readonly', 'reads',
  'ready', 'real', 'realm', 'realpath', 'reason', 'rebind', 'reboot', 'rebuild', 'recall',
  'receipt', 'receive', 'received', 'receiver', 'receiving', 'recent', 'recipient', 'reclaim',
  'recognize', 'recommend', 'reconcile', 'reconnect', 'record', 'recorded', 'records',
  'recover', 'recovered', 'recovery', 'recreate', 'recursive', 'recv', 'red', 'redirect',
  'redo', 'reduce', 'reduced', 'redundant', 'ref', 'refer', 'reference', 'referenced',
  'references', 'reflect', 'refresh', 'refs', 'refusal', 'refuse', 'region', 'register',
  'registered', 'registration', 'registry', 'regress', 'regression', 'regular', 'reject',
  'rejected', 'rejection', 'relate', 'related', 'relation', 'relationship', 'relative',
  'relay', 'release', 'released', 'releasing', 'relevance', 'relevant', 'reliable', 'reload',
  'remain', 'remaining', 'remap', 'remember', 'remind', 'reminder', 'remote', 'removal',
  'remove', 'removed', 'rename', 'render', 'renderer', 'renew', 'renewal', 'reopen',
  'reorder', 'repair', 'repeat', 'repeated', 'replace', 'replaced', 'replacement', 'replay',
  'replica', 'replicate', 'reply', 'report', 'reported', 'reporter', 'reporting', 'repo',
  'repository', 'represent', 'request', 'requested', 'requester', 'requests', 'require',
  'required', 'requirement', 'rescue', 'research', 'reselect', 'reserve', 'reserved',
  'reset', 'resident', 'residual', 'resize', 'resolution', 'resolve', 'resolved', 'resolver',
  'resource', 'resources', 'respect', 'respond', 'responder', 'responding', 'response', 'responses', 'rest',
  'restart', 'restore', 'restored', 'restrict', 'restricted', 'restriction', 'result',
  'results', 'resume', 'retain', 'retained', 'retention', 'retransmit', 'retransmission',
  'retrieve', 'retrieval', 'retry', 'return', 'returned', 'returns', 'reuse', 'rev',
  'reverse', 'revert', 'review', 'revision', 'revoke', 'rewrite', 'rich', 'right', 'ring',
  'risk', 'roam', 'roaming', 'role', 'roles', 'roll', 'rollback', 'room', 'root', 'roots',
  'rotate', 'rotation', 'round', 'route', 'routed', 'router', 'routes', 'routine', 'routing',
  'row', 'rows', 'rule', 'rules', 'run', 'runner', 'running', 'runtime',
  'safe', 'safety', 'salt', 'same', 'sample', 'sampled', 'sampler', 'samples', 'sampling',
  'sandbox', 'sanitize', 'satisfy', 'save', 'saved', 'saving', 'scalar', 'scale', 'scaled', 'scaling',
  'scan', 'scanned', 'scanner', 'scanning', 'scenario', 'scene', 'schedule', 'scheduled',
  'scheduler', 'schema', 'scheme', 'scope', 'scoped', 'scopes', 'score', 'scored', 'scoring',
  'scratch', 'screen', 'script', 'scroll', 'seal', 'seam', 'search', 'searched', 'searches',
  'sec', 'second', 'secondary', 'seconds', 'secret', 'secrets', 'section', 'sections',
  'sector', 'secure', 'security', 'see', 'seed', 'seeded', 'seeding', 'seeds', 'seek',
  'seen', 'segment', 'segments', 'select', 'selected', 'selection', 'selector', 'self',
  'semantic', 'semaphore', 'semi', 'send', 'sender', 'sending', 'sense', 'sensitive',
  'sent', 'sentence', 'sentinel', 'separate', 'separator', 'seq', 'sequence', 'sequential',
  'serial', 'serialize', 'serializer', 'series', 'serve', 'served', 'server', 'servers',
  'service', 'services', 'serving', 'session', 'sessions', 'set', 'sets', 'setter', 'setting',
  'settings', 'settle', 'setup', 'seven', 'several', 'severe', 'severity', 'shadow', 'shake',
  'shallow', 'shape', 'shard', 'share', 'shared', 'sharing', 'sheet', 'shell', 'shift',
  'shim', 'ship', 'short', 'shortcut', 'shorter', 'shot', 'should', 'show', 'shown', 'shrink',
  'shuffle', 'shut', 'shutdown', 'sibling', 'siblings', 'side', 'sidecar', 'sig', 'sign',
  'signal', 'signaling', 'signalling', 'signals', 'signature', 'signatures', 'signed',
  'silent', 'similar', 'simple', 'simplify', 'simulate', 'since', 'single', 'sink', 'site',
  'sites', 'six', 'size', 'sized', 'sizes', 'skeleton', 'sketch', 'skew', 'skip', 'skipped',
  'slab', 'slash', 'slave', 'sleep', 'slice', 'slices', 'slide', 'slim', 'slot', 'slots',
  'slow', 'slower', 'small', 'smaller', 'smart', 'smoke', 'smooth', 'snap', 'snapshot',
  'snapshots', 'sniff', 'socket', 'sockets', 'soft', 'software', 'sole', 'solid', 'solve',
  'solver', 'some', 'sort', 'sorted', 'sorting', 'sound', 'source', 'sources', 'space',
  'spaces', 'span', 'spans', 'spare', 'sparse', 'spawn', 'spec', 'special', 'specific',
  'specification', 'specificity', 'specify', 'speed', 'spell', 'spend', 'spin', 'split',
  'splitter', 'splitting', 'spool', 'spot', 'sprawl', 'spread', 'spring', 'square', 'stable',
  'stack', 'stage', 'staged', 'stages', 'stale', 'stall', 'stamp', 'stand', 'standalone',
  'standard', 'standby', 'star', 'start', 'started', 'starter', 'starting', 'stat', 'state',
  'stateful', 'stateless', 'statement', 'statements', 'states', 'static', 'station', 'stats',
  'status', 'stay', 'steady', 'steal', 'steer', 'steering', 'stem', 'stems', 'step', 'steps',
  'sticky', 'still', 'stop', 'stopped', 'storage', 'store', 'stored', 'stores', 'str',
  'straight', 'strategy', 'stream', 'streams', 'strength', 'strict', 'stride', 'strike',
  'string', 'strings', 'strip', 'stripped', 'strong', 'stronger', 'struct', 'structs',
  'structural', 'structure', 'structured', 'stub', 'stubs', 'stuck', 'style', 'sub',
  'subclass', 'subdir', 'subject', 'submit', 'subnetwork', 'subroutine', 'subscribe',
  'subscribed', 'subscriber', 'subscription', 'subscriptions', 'subsequence', 'subset',
  'subst', 'substitute', 'substring', 'subsystem', 'subsystems', 'subtract', 'subtree',
  'subtype', 'subtypes', 'succeed', 'success', 'successful', 'such', 'suffix', 'suffixes',
  'suggest', 'suite', 'sum', 'summary', 'summarize', 'super', 'supersequence', 'supplement',
  'supply', 'support', 'supported', 'suppress', 'surface', 'survive', 'suspend', 'suspended',
  'swap', 'sweep', 'switch', 'switched', 'switcher', 'switching', 'symbol', 'symbolic', 'symbols',
  'symlink', 'sync', 'synced', 'synchronize', 'synchronous', 'synonym', 'synonyms', 'syntax',
  'synth', 'synthesize', 'synthesized', 'synthesizer', 'system', 'systems',
  'tab', 'table', 'tables', 'tag', 'tagged', 'tags', 'tail', 'take', 'taken', 'talk',
  'target', 'targets', 'task', 'tasks', 'team', 'tear', 'teardown', 'tech', 'technical', 'technology',
  'telemetry', 'tell', 'temp', 'template', 'templates', 'temporary', 'ten', 'tenant',
  'term', 'terminal', 'terminate', 'terminated', 'termination', 'terms', 'terrestrial',
  'test', 'tested', 'tester', 'testing', 'tests', 'text', 'textual', 'than', 'that', 'the',
  'their', 'them', 'theme', 'then', 'there', 'these', 'they', 'thick', 'thin', 'thing',
  'think', 'third', 'this', 'those', 'though', 'thread', 'threads', 'three', 'threshold',
  'throttle', 'through', 'throughput', 'throw', 'tick', 'ticket', 'tie', 'tiebreak', 'tier',
  'tiered', 'tiers', 'tight', 'tile', 'time', 'timed', 'timeline', 'timeout', 'timeouts',
  'timer', 'timers', 'timestamp', 'timing', 'tiny', 'tip', 'title', 'to', 'today', 'toggle', 'token',
  'tokenize', 'tokenizer', 'tokens', 'tolerance', 'tolerant', 'tone', 'too', 'tool',
  'toolkit', 'tools', 'top', 'topic', 'topology', 'total', 'touch', 'touched', 'toward',
  'trace', 'traced', 'tracer', 'tracing', 'track', 'tracked', 'tracker', 'tracking', 'trade',
  'traffic', 'trail', 'trailing', 'train', 'trait', 'traits', 'trans', 'transaction',
  'transactions', 'transact', 'transfer', 'transferred', 'transform', 'transient', 'transit',
  'transition', 'translate', 'translation', 'transmit', 'transmission', 'transparent',
  'transport', 'trap', 'traversal', 'traverse', 'treat', 'tree', 'trees', 'trend', 'trial',
  'trie', 'trigger', 'triggered', 'trim', 'trimmed', 'triple', 'trivial', 'true', 'truncate',
  'truncated', 'trunk', 'trust', 'trusted', 'try', 'trying', 'tune', 'tunnel', 'tunneling',
  'tunnels', 'tuple', 'turn', 'twice', 'two', 'type', 'typed', 'typedef', 'types', 'typical',
  'uint', 'ultimate', 'unambiguous', 'unavailability', 'unbind', 'unbounded', 'uncaught', 'unchanged',
  'uncheck', 'unchecked', 'uncompressed', 'unconditional', 'undef', 'undefined', 'under',
  'underline', 'underlying', 'undo', 'unexpected', 'unfiltered', 'unhandled', 'uni',
  'unicast', 'unicode', 'unified', 'uniform', 'unify', 'unindexed', 'uninit', 'union',
  'unique', 'unit', 'units', 'universal', 'unix', 'unknown', 'unless', 'unlink', 'unlinked',
  'unlock', 'unlocked', 'unmap', 'unmarshal', 'unmatched', 'unnamed', 'unpack', 'unparsed',
  'unreachable', 'unregister', 'unregistered', 'unresolved', 'unsafe', 'unseen', 'unset',
  'unsigned', 'unspecified', 'unstable', 'unsupported', 'until', 'untracked', 'untrusted',
  'unused', 'unverified', 'unwrap', 'up', 'upcoming', 'update', 'updated', 'updater',
  'updates', 'updating', 'upgrade', 'uplink', 'upload', 'upon', 'upper', 'uppercase',
  'upsert', 'upstream', 'uptime', 'urgent', 'usage', 'use', 'used', 'useful', 'user',
  'users', 'uses', 'using', 'usual', 'utf', 'util', 'utility', 'utilities', 'utilization', 'utils',
  'valid', 'validate', 'validated', 'validation', 'validator', 'validity', 'value', 'values',
  'var', 'variable', 'variables', 'variant', 'variants', 'various', 'vary', 'vector',
  'vectors', 'vendor', 'verb', 'verbose', 'verdict', 'verif', 'verification', 'verified',
  'verifier', 'verify', 'version', 'versions', 'versus', 'vertex', 'vertical', 'very', 'via',
  'victim', 'video', 'view', 'viewer', 'virtual', 'visibility', 'visible', 'vision', 'visit',
  'visited', 'visitor', 'visual', 'vocab', 'vocabulary', 'voice', 'void', 'volatile',
  'volume', 'vote',
  'wait', 'waiter', 'waiting', 'wake', 'wakeup', 'walk', 'walker', 'wall', 'want', 'warm',
  'warmup', 'warn', 'warning', 'warnings', 'watch', 'watchdog', 'watcher', 'water', 'wave',
  'way', 'weak', 'web', 'week', 'weight', 'weighted', 'weighting', 'weights', 'well', 'what',
  'when', 'where', 'whether', 'which', 'while', 'white', 'whitelist', 'who', 'whole', 'whose',
  'why', 'wide', 'width', 'wild', 'wildcard', 'will', 'win', 'window', 'windowed', 'windows',
  'wire', 'wired', 'wireless', 'wiring', 'with', 'withdraw', 'within', 'without', 'witness',
  'word', 'words', 'work', 'worker', 'workers', 'workflow', 'working', 'workspace', 'world',
  'worst', 'worth', 'would', 'wrap', 'wrapped', 'wrapper', 'write', 'writer', 'writes',
  'writing', 'written', 'wrong',
  'year', 'yellow', 'yes', 'yet', 'yield', 'young', 'your',
  'zero', 'zip', 'zone', 'zones',
]);

/**
 * Short tokens (2-4 chars) that are English words on paper, yet very frequently
 * serve as domain acronyms in telecom/embedded/systems C/C++ codebases when
 * written in UPPERCASE or heavily scoped (e.g., RAN, FAR, BAR, MAR, RAT, MAC,
 * CAP, ACT, AMP, APN, ARP, CAT, EAR, GAP, MAP, NAT, PAD, PAN, PAT, PIN, POD,
 * POP, QOS, RAM, RAW, RED, RIP, ROM, SAP, SAT, SIP, SIM, SMS, SON, TAB, TAG,
 * TAP, TAR, URI, WAN).
 */
const AMBIGUOUS_ENGLISH_ACRONYM_MAX_LEN = 4;

/**
 * High-frequency English function words, prepositions, verbs, and generic
 * programming nouns that appear in ALL_CAPS C macros (e.g. `FOO_TO_BAR`,
 * `IS_VALID`, `OPEN_FILE`, `MAX_DATA_TYPE`) and must NEVER be rescued as
 * mysterious domain acronyms merely because they were written in uppercase.
 */
const NEVER_RESCUE_AS_ACRONYM = new Set<string>([
  'to', 'is', 'of', 'in', 'on', 'at', 'by', 'as', 'or', 'no', 'so', 'do', 'go', 'be', 'if', 'an', 'it', 'up', 'my', 'we', 'he', 'us',
  'from', 'open', 'data', 'type', 'name', 'code', 'size', 'list', 'mode', 'node', 'item', 'info', 'flag', 'mask',
  'base', 'core', 'main', 'init', 'free', 'copy', 'more', 'plus', 'show', 'pipe', 'none', 'null', 'true', 'send',
  'recv', 'find', 'read', 'make', 'load', 'save', 'call', 'line', 'file', 'path', 'port', 'host', 'user', 'time',
  'date', 'year', 'hour', 'last', 'next', 'prev', 'root', 'head', 'tail', 'left', 'high', 'low', 'fast', 'slow',
  'long', 'real', 'full', 'half', 'both', 'each', 'some', 'many', 'same', 'self', 'auto', 'test', 'mock', 'stub',
  'zero', 'one', 'two', 'four', 'five', 'six', 'ten', 'add', 'del', 'get', 'set', 'put', 'new', 'old', 'end',
  'use', 'used', 'non', 'all', 'any', 'not', 'has', 'was', 'are', 'for', 'the', 'and', 'but', 'out', 'key', 'val', 'len', 'pos',
  'bit', 'num', 'cnt', 'idx', 'ptr', 'ref', 'arg', 'opt', 'err', 'msg', 'pkt', 'buf', 'str', 'log', 'dbg', 'ver',
  'rev', 'tag', 'map', 'vec', 'arr', 'que', 'row', 'col', 'top', 'mid', 'run', 'job', 'app', 'lib', 'sys', 'dev',
  'net', 'web', 'raw', 'hex', 'bin', 'txt', 'doc', 'eof', 'eol', 'pad', 'hop', 'box', 'dot', 'wait', 'stop', 'done',
  'fail', 'pass', 'skip', 'warn', 'exit', 'kill', 'lock', 'pool', 'ring', 'tree', 'leaf', 'edge', 'link', 'peer',
  'sock', 'bind', 'poll', 'push', 'pop', 'peek', 'drop', 'keep', 'move', 'swap', 'sort', 'trim', 'fill', 'zero',
  'case', 'else', 'then', 'when', 'with', 'into', 'over', 'than', 'that', 'this', 'what', 'only', 'also', 'just',
  'even', 'ever', 'here', 'back', 'down', 'away', 'near', 'next', 'last', 'past', 'well', 'very', 'much', 'less',
  'most', 'best', 'good', 'bad', 'big', 'tiny', 'wide', 'deep', 'flat', 'soft', 'hard', 'warm', 'cold', 'live',
  'dead', 'idle', 'busy', 'safe', 'pure', 'rich', 'thin', 'slim', 'bold', 'gray', 'blue', 'cyan', 'gold', 'pink',
  'area', 'span', 'step', 'kind', 'form', 'term', 'unit', 'zone', 'rule', 'plan', 'view', 'page', 'body',
  'text', 'note', 'word', 'byte', 'sign', 'mark', 'rank', 'turn', 'hold', 'help', 'hint', 'meta', 'void', 'orig',
  'onto', 'upon', 'such', 'your', 'they', 'them', 'nine', 'east', 'west', 'bool', 'char', 'enum', 'goto', 'yes',
  'off', 'part', 'pair', 'dump', 'rest', 'need', 'want', 'know', 'take', 'give', 'tell', 'work', 'play', 'look',
  'seen', 'able', 'once', 'size',
]);

/**
 * Check whether an alphanumeric token like `5gs`, `5gmm`, `3gpp`, `s1ap`, `n2`,
 * `ipv4`, `http2`, `x2ap`, `f1ap`, `e2` should be preserved intact rather than
 * split at the digit boundary.
 */
function isCohesiveProtocolAlnum(token: string): boolean {
  const lower = token.toLowerCase();
  if (lower.length < 2 || lower.length > 7) return false;
  // Patterns like: 5g, 5gs, 5gmm, 5gsm, 3gpp, 4g, 2g, 3g, 6g
  if (/^[2-6]g[a-z]{0,4}$/.test(lower)) return true;
  // Interface / protocol IDs: n1, n2, n4, n11, s1, s1ap, s11, s6a, s5c, x2, x2ap, f1, f1ap, e2, l2, l3, r15
  if (/^[a-z]{1,3}\d{1,2}[a-z]{0,3}$/.test(lower)) return true;
  // Versioned protocol names: ipv4, ipv6, http2, gtpv1, gtpv2, tlsv1, sha256, asn1, snow3g, aes128
  if (/^(?:ipv[46]|gtpv[12]|tlsv\d+|http[123]?|asn1|sha\d+|md5|crc\d+|aes\d*|snow3g|eutra\d*)$/.test(lower)) return true;
  return false;
}

/**
 * Cohesive mixed-case domain compounds (`eNodeB`, `gNodeB`) and known telecom
 * protocol prefixes immediately followed by another ALL-CAPS token (`S1APIEs`,
 * `NGAPIEs`, `GTPv2IEs`, `5GMMMsg`) that must stay intact during Stage-1 splitting.
 */
const COHESIVE_MIXED_CASE_RE = /([eg]NodeB|ENodeB|GNodeB|(?:S1AP|X2AP|F1AP|E2AP|NGAP|GTPv[12]|IPv[46]|HTTP[123]|ASN1|5GMM|5GSM|5GS|3GPP)(?=[A-Z]))/g;

/**
 * Stage-1 identifier splitter (crate-ci/typos inspired state machine).
 * Handles:
 *   - C/C++ separators (`_`, `-`, `::`, `->`, `.`, `/`, whitespace)
 *   - Hex literals (`0xDEADBEEF`) -> skipped
 *   - Consecutive uppercase acronyms (`First10HTMLTokens` -> `First`, `HTML`, `Tokens`)
 *   - CamelCase / PascalCase boundaries
 *   - Cohesive protocol alphanumeric tokens (`5GS`, `S1AP`, `N2`, `IPv4`, `ASN1`)
 *   - Trailing C typedef boilerplate (`_t`, `_s`, `_e`, `_u`) stripped cleanly
 */
export function splitIdentifierStage1(identifier: string): RawTokenOccurrence[] {
  if (!identifier) return [];

  // Split on non-alphanumeric separators (underscores, dashes, ::, ->, spaces, etc.)
  const coarseParts = identifier.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (coarseParts.length === 0) return [];

  // Strip common trailing C typedef markers (`_t`, `_s`, `_e`, `_u`) when there is a stem before them
  if (coarseParts.length >= 2) {
    const last = coarseParts[coarseParts.length - 1]!.toLowerCase();
    if (last === 't' || last === 's' || last === 'e' || last === 'u') {
      coarseParts.pop();
    }
  }

  const out: RawTokenOccurrence[] = [];

  for (const part of coarseParts) {
    if (part.length === 0) continue;
    // Skip pure numbers and hex literals (e.g. `0xDEADBEEF`)
    if (/^\d+$/.test(part)) continue;
    if (/^0[xX][0-9a-fA-F]+$/.test(part)) continue;
    // Reject whole coarse noise/keyword/hex-hash parts BEFORE sub-splitting (catches `a1b2c3d4`, `uint32`),
    // EXCEPT mixed-case compounds (e.g. `GTPv2Msg`, `RRCConnReq`) which must be split first before
    // consonant-only gibberish checks run on individual subtokens!
    const partLower = part.toLowerCase();
    const hasMixedCaseBoundary = /[a-z][A-Z]/.test(part) || /[A-Z]{2,}[a-z]/.test(part);
    if (!hasMixedCaseBoundary && isNoiseToken(partLower, part)) continue;
    if (hasMixedCaseBoundary && (CODE_KEYWORDS.has(partLower) || (partLower.length >= 6 && /^[0-9a-f]+$/.test(partLower) && /\d/.test(partLower) && /[a-f]/.test(partLower)))) {
      continue;
    }
    // Preserve cohesive protocol alphanumeric tokens intact when they don't contain camelCase boundaries
    if (isCohesiveProtocolAlnum(part) && !/[a-z][A-Z]/.test(part)) {
      out.push({
        stem: partLower,
        raw: part,
        wasUppercase: part === part.toUpperCase() && /[A-Z]/.test(part),
        fromCompoundSplit: false,
      });
      continue;
    }

    // State-machine split on camelCase, acronym boundaries, and digit transitions
    const subtokens = splitCaseAndDigitBoundaries(part);
    for (const raw of subtokens) {
      const lower = raw.toLowerCase();
      if (isNoiseToken(lower, raw)) continue;
      out.push({
        stem: lower,
        raw,
        wasUppercase:
          (raw.length >= 2 && raw === raw.toUpperCase() && /[A-Z]/.test(raw)) ||
          /^[A-Z]{2,}s$/.test(raw) ||
          /^[A-Z]{2,}v\d+$/.test(raw),
        fromCompoundSplit: false,
      });
    }
  }

  return out;
}

/**
 * Character-level state machine for CamelCase, ACRONYMWord, pluralized acronyms
 * (`pdcpPDUs` -> `pdcp`, `PDUs`), versioned acronyms (`GTPv2Msg` -> `GTPv2`, `Msg`),
 * cohesive telecom mixed-case terms (`eNodeB`, `gNodeB`, `eNB`, `gNB`), and digit boundaries.
 */
function splitCaseAndDigitBoundaries(part: string): string[] {
  // First isolate cohesive mixed-case compounds (`eNodeB`, `gNodeB`) while splitting any prefix/suffix around them
  COHESIVE_MIXED_CASE_RE.lastIndex = 0;
  if (COHESIVE_MIXED_CASE_RE.test(part)) {
    COHESIVE_MIXED_CASE_RE.lastIndex = 0;
    const chunks: string[] = [];
    let cursor = 0;
    let m: RegExpExecArray | null;
    while ((m = COHESIVE_MIXED_CASE_RE.exec(part)) !== null) {
      if (m.index > cursor) {
        chunks.push(...splitCaseAndDigitBoundariesCore(part.slice(cursor, m.index)));
      }
      chunks.push(m[1]!);
      cursor = m.index + m[0].length;
    }
    if (cursor < part.length) {
      chunks.push(...splitCaseAndDigitBoundariesCore(part.slice(cursor)));
    }
    return chunks;
  }
  return splitCaseAndDigitBoundariesCore(part);
}

function splitCaseAndDigitBoundariesCore(part: string): string[] {
  const result: string[] = [];
  let start = 0;
  const n = part.length;

  const isUpper = (c: string) => c >= 'A' && c <= 'Z';
  const isLower = (c: string) => c >= 'a' && c <= 'z';
  const isDigit = (c: string) => c >= '0' && c <= '9';

  for (let i = 1; i < n; i++) {
    const prev = part[i - 1]!;
    const curr = part[i]!;
    const next = i + 1 < n ? part[i + 1]! : '';
    const next2 = i + 2 < n ? part[i + 2]! : '';

    let splitHere = false;
    // lower -> Upper: `fooBar` -> `foo` | `Bar`,
    // EXCEPT whitelisted single-letter telecom/virtualization prefixes attached to an
    // ALL-CAPS acronym (`eNB`, `eMBB`, `gNB`, `vCPU`, `vNF`) — never Hungarian pointers (`pPDU`, `pUE`, `gUE`).
    if (isLower(prev) && isUpper(curr)) {
      const isWhitelistedPrefixAcronym =
        i === start + 1 &&
        next !== '' &&
        isUpper(next) &&
        (prev === 'e' || prev === 'v' || (prev === 'g' && curr === 'N' && next === 'B'));
      if (!isWhitelistedPrefixAcronym) {
        splitHere = true;
      }
    }
    // UPPER -> Upper+lower: `HTMLParser` -> `HTML` | `Parser`,
    // EXCEPT pluralized ALL-CAPS acronyms (`PDUs`, `SDUs`, `UEs`, `PDUsCount`) and
    // versioned ALL-CAPS acronyms (`GTPv2`, `IPv4`, `TLSv1`).
    else if (isUpper(prev) && isUpper(curr) && next && isLower(next)) {
      const isPluralAcronym = next === 's' && (next2 === '' || isUpper(next2) || isDigit(next2));
      const isVersionedAcronym = next === 'v' && next2 !== '' && isDigit(next2);
      if (!isPluralAcronym && !isVersionedAcronym) {
        splitHere = true;
      }
    }
    // digit -> Upper+lower (e.g. `First10HTMLTokens` -> `First`, `10`, `HTML`, `Tokens`; `GTPv2Msg` -> `GTPv2`, `Msg`)
    else if (isDigit(prev) && isUpper(curr) && next && isLower(next)) {
      splitHere = true;
    }
    // letter -> digit when preceding chunk is a full word (len >= 4) and not an uppercase versioned acronym (`GTPv2`/`TLSv1`/`IPv4`)
    else if (!isDigit(prev) && isDigit(curr)) {
      const prefix = part.slice(start, i);
      const rest = part.slice(start);
      const isVersionMarker = /^[A-Z]{2,}[vV]$/.test(prefix);
      if (!isVersionMarker && !isCohesiveProtocolAlnum(rest) && prefix.length >= 4) {
        splitHere = true;
      }
    }
    // digit -> letter when current chunk is pure digits and doesn't form a cohesive protocol token
    else if (isDigit(prev) && !isDigit(curr)) {
      const chunkWithNext = part.slice(start, Math.min(n, i + 4));
      if (!isCohesiveProtocolAlnum(part.slice(start)) && !isCohesiveProtocolAlnum(chunkWithNext)) {
        splitHere = true;
      }
    }

    if (splitHere) {
      const seg = part.slice(start, i);
      if (seg.length > 0 && !/^\d+$/.test(seg)) result.push(seg);
      start = i;
    }
  }

  const tail = part.slice(start);
  if (tail.length > 0 && !/^\d+$/.test(tail)) result.push(tail);
  return result;
}

/**
 * Nostril-inspired gibberish / noise token filter.
 * Rejects:
 *   - Length < 2 or > 32
 *   - Pure digits or single letter + digits noise like `v1`, `p0` unless protocol-like
 *   - Hex hashes (length >= 6, all [0-9a-f] containing digits)
 *   - Repeated-character runs (`aaaa`, `xxxx`)
 *   - C/C++ keywords & stdlib boilerplate
 *   - Long consonant-only gibberish (len >= 7 with 0 vowels and no digits)
 */
export function isNoiseToken(lower: string, raw?: string): boolean {
  if (lower.length < 2 || lower.length > 32) return true;
  if (/^\d+$/.test(lower)) return true;
  if (CODE_KEYWORDS.has(lower)) return true;

  // Repeated single character (e.g. "xx", "aaa", "ffff")
  if (/^(.)\1+$/.test(lower)) return true;

  // Hex hash / random hex literal without 0x prefix (must have digits + hex letters, len >= 6)
  if (lower.length >= 6 && /^[0-9a-f]+$/.test(lower) && /\d/.test(lower) && /[a-f]/.test(lower)) {
    return true;
  }

  // UUID / hash-like mix of digits and letters of length >= 10
  if (lower.length >= 10 && /\d/.test(lower) && /[a-z]/.test(lower)) {
    const digitCount = (lower.match(/\d/g) ?? []).length;
    if (digitCount >= 4) return true;
  }

  // Generic numbered placeholders like arg1, var2, tmp0, p1, x2 (keep protocol IDs like n2, s1, l2, f1, e2, 5g)
  if (/^(?:arg|var|tmp|val|ptr|buf|str|obj|fn|cb|err|ret|res|item|elem|node|field|param|dummy|pad|resv|reserved)\d+$/.test(lower)) {
    return true;
  }

  // Very long consonant-only string (len >= 8 with no vowels [aeiouy]) is almost always noise/base64/hash,
  // unless it is a known ALL-UPPERCASE acronym of reasonable length (<= 7).
  if (lower.length >= 8 && !/[aeiouy]/.test(lower)) {
    const isUpper = raw !== undefined && raw === raw.toUpperCase();
    if (!isUpper || lower.length > 10) return true;
  }

  return false;
}

// Precomputed length-bucketed index of standard English words (length >= 6)
// for sub-millisecond Damerau-Levenshtein distance-1 typo detection.
const STANDARD_WORDS_BY_LEN: Map<number, string[]> = (() => {
  const map = new Map<number, string[]>();
  for (const w of STANDARD_ENGLISH_WORDS) {
    if (w.length < 6 || !/^[a-z]+$/.test(w)) continue;
    const list = map.get(w.length);
    if (list) list.push(w);
    else map.set(w.length, [w]);
  }
  return map;
})();

const COMPOUND_PREFIXES = ['un', 're', 'in', 'im', 'de', 'di', 'pre', 'sub', 'non', 'out', 'over', 'co', 'bi', 'ex', 'ss'];

/**
 * Exact Damerau-Levenshtein distance <= 1 check (single substitution, insertion,
 * deletion, or adjacent character transposition). Returns the 0-based index of
 * the first differing character, or -1 if distance > 1.
 */
function damerauDist1FirstDiff(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return -1;

  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (i === la && i === lb) return -1; // identical (distance 0)

  if (la === lb) {
    // 1) Adjacent transposition: a[i]===b[i+1] && a[i+1]===b[i], rest identical
    if (i + 1 < la && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2)) {
      return i;
    }
    // 2) Single substitution: rest after i identical
    if (a.slice(i + 1) === b.slice(i + 1)) {
      return i;
    }
    return -1;
  }

  // Insertion or deletion: skip 1 char in the longer string
  if (la > lb) {
    return a.slice(i + 1) === b.slice(i) ? i : -1;
  }
  return a.slice(i) === b.slice(i + 1) ? i : -1;
}

/**
 * Returns true if `lower` is a regular English inflection or valid prefix
 * compound of an existing dictionary word (e.g. `sharding`, `freezer`, `flusher`,
 * `fetcher`, `merger`, `sorter`, `sstable`, `unblock`, `reconfirm`), which must
 * NEVER be misclassified as a typo.
 */
const COMPOUND_GLUE_SKIP = new Set<string>([
  'and', 'for', 'the', 'not', 'but', 'are', 'was', 'has', 'had', 'can', 'may',
  'did', 'its', 'too', 'yet', 'nor', 'all', 'any', 'ten', 'one', 'two', 'six',
]);

function isRegularInflectionOrCompound(lower: string): boolean {
  // Regular morphological suffixes: base + (s|es|ed|d|er|r|or|ing)
  for (const suf of ['ing', 'ers', 'er', 'or', 'ed', 'es', 's', 'r', 'd']) {
    if (lower.endsWith(suf) && lower.length - suf.length >= 4) {
      const base = lower.slice(0, -suf.length);
      if (STANDARD_ENGLISH_WORDS.has(base) || STANDARD_ENGLISH_WORDS.has(`${base}e`)) {
        return true;
      }
    }
  }
  // C/POSIX single-letter variant suffix on a >=5-char standard verb/noun (e.g. `writev`, `pread`, `readv`)
  if (lower.length >= 6 && STANDARD_ENGLISH_WORDS.has(lower.slice(0, -1))) {
    return true;
  }
  // Intentional prefix truncation of a longer standard word (e.g. `compar` -> `compare`)
  const longerWords = STANDARD_WORDS_BY_LEN.get(lower.length + 1);
  if (longerWords?.some(w => w.startsWith(lower))) {
    return true;
  }
  // Valid compound prefix + standard word (e.g. `sstable` = `s`+`stable`, `unblock` = `un`+`block`)
  for (const pre of COMPOUND_PREFIXES) {
    if (lower.startsWith(pre) && lower.length - pre.length >= 4) {
      const rest = lower.slice(pre.length);
      if (STANDARD_ENGLISH_WORDS.has(rest)) return true;
    }
  }
  if (lower.length >= 7 && lower[0] === lower[1] && STANDARD_ENGLISH_WORDS.has(lower.slice(1))) {
    return true;
  }
  // Two-part standard word compound (e.g. `subnet` = `sub` + `net`, `rowkey` = `row` + `key`)
  for (let cut = 3; cut <= lower.length - 3; cut++) {
    const left = lower.slice(0, cut);
    const right = lower.slice(cut);
    if (COMPOUND_GLUE_SKIP.has(left) || COMPOUND_GLUE_SKIP.has(right)) continue;
    if (STANDARD_ENGLISH_WORDS.has(left) && STANDARD_ENGLISH_WORDS.has(right)) {
      return true;
    }
  }
  return false;
}

/**
 * Detect developer spelling typos in legacy C/C++ identifiers (e.g. `tenand`,
 * `partitoin`, `tranverse`, `recieve`, `listenner`, `compeleted`, `inverval`,
 * `threashold`, `acccepted`, `exectue`, `serivce`, `defult`, `inital`, `maping`,
 * `reclain`, `pricision`, `incomplate`).
 *
 * Strict safeguards to guarantee ~0% false drops on real domain acronyms/terms:
 *   - Length >= 6 and pure [a-z] (all 2-5 char acronyms like `palf`, `guami`, `scell`, `candi` are immune)
 *   - Requires matching first character (protects `caster` vs `master`)
 *   - Protects regular inflections & valid compounds (`sharding`, `freezer`, `flusher`, `sstable`, `unblock`, `subnet`, `tablets`)
 *   - Never treats trailing prefix truncation or trailing plural/tense diffs (`compar`/`compare`, `analytic`/`analytics`, `elapse`/`elapsed`, `writev`/`writes`) as typos
 *   - Only compares against standard dictionary words of length >= 6 (protects `tablet` vs `table`)
 */
export function isLikelyEnglishTypo(lower: string, uppercaseRatio = 0): boolean {
  if (lower.length < 6 || !/^[a-z]+$/.test(lower)) return false;
  if (uppercaseRatio >= 0.4 && lower.length <= 5) return false;
  if (STANDARD_ENGLISH_WORDS.has(lower) || GENERIC_ENGINEERING_STEMS.has(lower)) return false;
  if (isRegularInflectionOrCompound(lower)) return false;

  const firstChar = lower[0]!;
  for (const targetLen of [lower.length - 1, lower.length, lower.length + 1]) {
    const bucket = STANDARD_WORDS_BY_LEN.get(targetLen);
    if (!bucket) continue;
    for (const word of bucket) {
      if (word[0] !== firstChar) continue;
      // When both are plurals (`tablets` vs `tables`), only judge their singular roots (`tablet` vs `table` -> safe)
      if (lower.endsWith('s') && word.endsWith('s') && lower.length !== word.length) {
        if (word.length - 1 < 6) continue;
      }
      const diffIdx = damerauDist1FirstDiff(lower, word);
      if (diffIdx < 1) continue;
      // Never treat trailing truncation/extension at the very end as a typo (`compar`/`compare`, `analytic`/`analytics`, `elapse`/`elapsed`)
      if (lower.length !== word.length && diffIdx >= Math.min(lower.length, word.length)) {
        continue;
      }
      if (lower.length === word.length) {
        const isTransposition = diffIdx + 1 < lower.length &&
          lower[diffIdx] === word[diffIdx + 1] &&
          lower[diffIdx + 1] === word[diffIdx];
        if (!isTransposition) {
          // Avoid distinct trailing inflection swaps (`tablet`/`tables`, `writev`/`writes`, `flusher`/`flushed`)
          if (diffIdx === lower.length - 1) {
            if (word.endsWith('s') || lower.endsWith('s')) continue;
            const pair = `${lower[diffIdx]}${word[diffIdx]}`;
            if (pair === 'rd' || pair === 'dr' || pair === 'rs' || pair === 'sr' || pair === 'ds' || pair === 'sd') {
              continue;
            }
          } else if (lower.length < 7) {
            // Avoid colliding distinct 6-letter English words differing by 1 internal letter (`linger` vs `longer`)
            continue;
          }
        }
      }
      return true;
    }
  }
  return false;
}

const STANDARD_INFLECTION_PREFIXES = ['un', 'de', 'dis', 'non'];

/**
 * Check whether `lower` is a pure English grammatical inflection (plural, past
 * participle, `-ation`/`-ful`/`-ness`/`-ly` abstract form, or `un`/`de`/`dis`/`non`
 * negation) of a word already in `STANDARD_ENGLISH_WORDS` (e.g. `alarms`,
 * `collected`, `allocations`, `deregistered`, `transmitted`, `preparation`,
 * `unsuccessful`).
 *
 * Strict guards protect domain acronyms, C/C++ abbreviations, and agent/component
 * nouns (`freezer`, `flusher`, `fetcher`, `merger`, `sorter`, `committer`, `sharding`):
 *   - Length >= 5 and pure [a-z] (short 2-4 char acronyms are never filtered here)
 *   - Predominantly uppercase tokens (uppercaseRatio >= 0.4) are skipped
 *   - Base word must be >= 4 chars and present in `STANDARD_ENGLISH_WORDS`
 */
export function isStandardEnglishInflection(lower: string, uppercaseRatio = 0): boolean {
  if (lower.length < 5 || !/^[a-z]+$/.test(lower)) return false;
  if (uppercaseRatio >= 0.4) return false;

  const isKnownInflectedWord = (w: string): boolean => {
    if (STANDARD_ENGLISH_WORDS.has(w)) return true;
    // Pure grammatical inflections & abstract derivations (intentionally excludes
    // agent/component `-er`/`-or`/`-ing` nouns like `freezer`, `committer`, `sharding`)
    for (const suf of ['ations', 'itions', 'ation', 'ition', 'ments', 'ment', 'ness', 'ies', 'ied', 'ful', 'less', 'able', 'ible', 'es', 'ed', 'ly', 's', 'd']) {
      if (!w.endsWith(suf)) continue;
      const base = w.slice(0, -suf.length);
      if (base.length < 4) continue;
      if (STANDARD_ENGLISH_WORDS.has(base)) return true;
      if (STANDARD_ENGLISH_WORDS.has(`${base}e`)) return true;
      if ((suf === 'ies' || suf === 'ied') && STANDARD_ENGLISH_WORDS.has(`${base}y`)) {
        return true;
      }
      // Doubled final consonant past participle (e.g. `transmitted` -> `transmit`, `stopped` -> `stop`)
      if (
        suf === 'ed' &&
        base.length >= 5 &&
        base[base.length - 1] === base[base.length - 2] &&
        STANDARD_ENGLISH_WORDS.has(base.slice(0, -1))
      ) {
        return true;
      }
    }
    return false;
  };

  if (isKnownInflectedWord(lower)) return true;

  // Transparent negative prefix + >= 6-char standard word/inflection
  // (e.g. `unsuccessful`, `deregistered`, `uninitialized`)
  for (const pre of STANDARD_INFLECTION_PREFIXES) {
    if (lower.startsWith(pre) && lower.length - pre.length >= 6) {
      const rest = lower.slice(pre.length);
      if (isKnownInflectedWord(rest)) return true;
    }
  }

  return false;
}

/**
 * Classify a token as standard English, generic engineering boilerplate, or domain candidate.
 *
 * Crucial telecom/C/C++ safeguard:
 *   Short tokens (<= 4 chars) like `RAN`, `FAR`, `BAR`, `MAR`, `RAT`, `MAC`, `CAP`, `APN`
 *   collide with lowercase English words, so if they occur predominantly in UPPERCASE
 *   (uppercaseRatio >= 0.45) or have strong scope concentration, we KEEP them as `'domain'`!
 */
export function classifyStem(
  stem: string,
  options: { uppercaseRatio?: number; specificity?: number } = {},
): StemCategory {
  const lower = stem.toLowerCase();
  if (LOW_VALUE_DROP_STEMS.has(lower)) {
    return 'standard';
  }
  if (GENERIC_ENGINEERING_STEMS.has(lower)) {
    return 'engineering';
  }
  if (NEVER_RESCUE_AS_ACRONYM.has(lower)) {
    return 'standard';
  }
  if (STANDARD_ENGLISH_WORDS.has(lower)) {
    const upper = options.uppercaseRatio ?? 0;
    const spec = options.specificity ?? 0;
    // Short acronyms that happen to spell an English word (RAN, FAR, BAR, MAR, RAT, MAC, CAP, ...).
    // For 2-letter standard English words (e.g. `re`), require real UPPERCASE acronym evidence
    // (`RE` in PHY Resource Element) rather than rescuing lowercase prefixes (`re_attempt`) via specificity.
    const rescueHit = lower.length <= 2
      ? upper >= 0.35
      : lower.length <= AMBIGUOUS_ENGLISH_ACRONYM_MAX_LEN &&
        (upper >= 0.35 || spec >= 0.55 || (upper >= 0.2 && spec >= 0.35));
    if (rescueHit) {
      return 'domain';
    }
    return 'standard';
  }
  if (isStandardEnglishInflection(lower, options.uppercaseRatio ?? 0)) {
    return 'standard';
  }
  if (isLikelyEnglishTypo(lower, options.uppercaseRatio ?? 0)) {
    return 'standard';
  }
  return 'domain';
}

/**
 * Stage-2 corpus-frequency Viterbi DP compound splitter (inspired by casics/spiral Ronin).
 *
 * Given a Stage-1 repository stem frequency table, segments unseparated glued
 * identifiers (e.g. `scellact` -> `['scell', 'act']`, `pwrctrl` -> `['pwr', 'ctrl']`,
 * `smfctx` -> `['smf', 'ctx']`, `nasmsg` -> `['nas', 'msg']`) ONLY when every
 * piece is strongly supported by the repository corpus or standard vocabulary.
 */
export class RoninSplitter {
  private readonly freqMap: Map<string, number>;
  private readonly meanStemFreq: number;
  private readonly minPartLen: number;
  private readonly minCompoundLen: number;
  private readonly minPartRepoFreq: number;

  constructor(
    corpusFreq: Map<string, number>,
    options: {
      minPartLen?: number;
      minCompoundLen?: number;
      minPartRepoFreq?: number;
    } = {},
  ) {
    this.freqMap = corpusFreq;
    let total = 0;
    for (const v of corpusFreq.values()) total += v;
    const uniqueStems = Math.max(1, corpusFreq.size);
    // Scale-invariant reference frequency (average occurrences per unique stem,
    // not raw total token count N which drifts by -log(N) on million-node repos).
    this.meanStemFreq = Math.max(10, total / uniqueStems);
    this.minPartLen = options.minPartLen ?? 2;
    this.minCompoundLen = options.minCompoundLen ?? 6;
    this.minPartRepoFreq = options.minPartRepoFreq ?? 3;
  }

  /**
   * Decide whether `token` is a glued compound and return its constituent parts,
   * or `[token]` if it should remain unsplit.
   */
  split(token: string): string[] {
    const lower = token.toLowerCase();

    // Never split short tokens, standard English words, engineering stems, or protocol tokens
    if (lower.length < this.minCompoundLen || lower.length > 28) return [lower];
    if (STANDARD_ENGLISH_WORDS.has(lower) || GENERIC_ENGINEERING_STEMS.has(lower)) return [lower];
    if (isCohesiveProtocolAlnum(lower)) return [lower];

    // Viterbi DP over character indices 0..n
    const n = lower.length;
    const NEG_INF = -1e15;
    const dp = new Array<number>(n + 1).fill(NEG_INF);
    const back = new Array<number>(n + 1).fill(-1);
    const segCount = new Array<number>(n + 1).fill(0);
    dp[0] = 0;

    for (let i = 1; i <= n; i++) {
      for (let j = Math.max(0, i - 14); j <= i - this.minPartLen; j++) {
        if (dp[j] === NEG_INF) continue;
        // Skip the full unsplit token in DP so we compare best multi-part split vs unsplit directly
        if (j === 0 && i === n) continue;

        const piece = lower.slice(j, i);
        const pieceScore = this.scorePiece(piece);
        if (pieceScore === NEG_INF) continue;

        // Avoid breaking into more than 4 tiny segments
        if (segCount[j]! >= 4) continue;

        // Penalty per split boundary + tiny extra penalty for 2-char pieces unless high-freq
        const boundaryPenalty = j === 0 ? 0 : 1.6;
        const shortPenalty = piece.length === 2 && !this.isStrongShortPiece(piece) ? 1.8 : 0;
        const candidate = dp[j]! + pieceScore - boundaryPenalty - shortPenalty;
        if (candidate > dp[i]!) {
          dp[i] = candidate;
          back[i] = j;
          segCount[i] = segCount[j]! + 1;
        }
      }
    }

    if (dp[n] === NEG_INF || back[n] === -1) return [lower];

    // Reconstruct split parts
    const parts: string[] = [];
    let cur = n;
    while (cur > 0) {
      const prev = back[cur]!;
      parts.push(lower.slice(prev, cur));
      cur = prev;
    }
    parts.reverse();

    if (parts.length < 2) return [lower];

    // Guard against over-splitting an established standalone repo word:
    // Every piece must have independent corpus/vocabulary support.
    const ownFreq = this.freqMap.get(lower) ?? 0;
    const allPiecesStrong = parts.every(p => this.isValidPiece(p));
    if (!allPiecesStrong) return [lower];

    // Scale-invariant geometric-mean support ratio:
    // Compare the geometric mean frequency of the candidate pieces against `ownFreq`.
    // Unlike summing raw `log(f / N)`, `mean(log(f_i)) - log(ownFreq)` does NOT drift
    // with total corpus size N, working identically from N=600 up to N=10,000,000!
    const minSubFreq = Math.min(...parts.map(p => this.effectiveFreq(p)));
    if (ownFreq >= 25 && minSubFreq < ownFreq * 0.5) {
      return [lower];
    }

    const partLogMean =
      parts.reduce((acc, p) => acc + Math.log(this.effectiveFreq(p) + 1), 0) / parts.length;
    const unsplitLog = Math.log(ownFreq + 1);
    // Require parts' geometric-mean frequency to clearly exceed the glued token's standalone count
    // (`exp(0.35) ≈ 1.42x` for rare compounds; `exp(0.75) ≈ 2.12x` for recurring words).
    const splitMargin = ownFreq <= 10 ? 0.35 : 0.75;
    if (partLogMean >= unsplitLog + splitMargin && minSubFreq >= Math.max(this.minPartRepoFreq, ownFreq * 0.35)) {
      return parts;
    }

    return [lower];
  }

  private effectiveFreq(piece: string): number {
    const repoFreq = this.freqMap.get(piece) ?? 0;
    const dictFloor = Math.min(24, Math.max(10, Math.round(this.meanStemFreq * 0.35)));
    if (STANDARD_ENGLISH_WORDS.has(piece)) return Math.max(repoFreq, dictFloor);
    if (GENERIC_ENGINEERING_STEMS.has(piece)) return Math.max(repoFreq, Math.max(10, dictFloor - 2));
    return repoFreq;
  }

  private isStrongShortPiece(piece: string): boolean {
    if (piece.length !== 2) return true;
    const repoFreq = this.freqMap.get(piece) ?? 0;
    return repoFreq >= Math.max(8, this.minPartRepoFreq * 2) || GENERIC_ENGINEERING_STEMS.has(piece);
  }

  private isValidPiece(piece: string): boolean {
    if (piece.length < this.minPartLen) return false;
    if (STANDARD_ENGLISH_WORDS.has(piece)) return piece.length >= 3 || (this.freqMap.get(piece) ?? 0) >= 8;
    if (GENERIC_ENGINEERING_STEMS.has(piece)) return true;
    const repoFreq = this.freqMap.get(piece) ?? 0;
    return repoFreq >= this.minPartRepoFreq;
  }

  private scorePiece(piece: string): number {
    if (!this.isValidPiece(piece)) return -1e15;
    const freq = this.effectiveFreq(piece);
    // Favor longer meaningful stems gently so `context` beats `con` + `text`;
    // normalize by `meanStemFreq` so scores remain scale-invariant across repo sizes.
    const lengthBonus = Math.min(piece.length, 8) * 0.35;
    return Math.log((freq + 1) / (this.meanStemFreq + 1)) + lengthBonus;
  }
}

/**
 * Full two-stage tokenization of an identifier using a trained RoninSplitter.
 */
export function tokenizeIdentifier(
  identifier: string,
  ronin?: RoninSplitter,
): RawTokenOccurrence[] {
  const stage1 = splitIdentifierStage1(identifier);
  if (!ronin) return stage1;

  const out: RawTokenOccurrence[] = [];
  for (const tok of stage1) {
    const parts = ronin.split(tok.stem);
    if (parts.length <= 1) {
      out.push(tok);
    } else {
      for (const p of parts) {
        if (isNoiseToken(p)) continue;
        out.push({
          stem: p,
          raw: tok.wasUppercase ? p.toUpperCase() : p,
          wasUppercase: tok.wasUppercase,
          fromCompoundSplit: true,
        });
      }
    }
  }
  return out;
}
