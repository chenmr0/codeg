/**
 * Evaluate header guards without a project's build flags. Other macros are
 * unknown. __cplusplus is zero in C and a positive signed long in C++.
 * Preprocessor integers on our supported targets use intmax_t/uintmax_t.
 */
const CPP_VERSION = Symbol('__cplusplus');
const SIGNED_MAX = (1n << 63n) - 1n;
const UNSIGNED_MAX = (1n << 64n) - 1n;
type Integer = { n: bigint; unsigned: boolean };
type Value = Integer | typeof CPP_VERSION | undefined;

const ZERO: Integer = { n: 0n, unsigned: false };
const ONE: Integer = { n: 1n, unsigned: false };

function truth(v: Value): boolean | undefined {
  if (v === CPP_VERSION) return true;
  return v === undefined ? undefined : v.n !== 0n;
}

function bool(v: boolean | undefined): Value {
  if (v === undefined) return undefined;
  return v ? ONE : ZERO;
}

function integer(n: bigint, unsigned: boolean): Value {
  if (unsigned) return { n: BigInt.asUintN(64, n), unsigned };
  return n >= -SIGNED_MAX - 1n && n <= SIGNED_MAX ? { n, unsigned } : undefined;
}

function literal(token: string): Value {
  const match = /^(0x[\da-f]+|0b[01]+|0[0-7]*|[1-9]\d*)(u(?:ll?|z)?|(?:ll?|z)u?)?$/i.exec(token.replace(/'/g, ''));
  if (!match) return undefined;
  const digits = match[1]!;
  const octal = /^0[0-7]+$/.test(digits);
  const n = BigInt(octal ? '0o' + digits : digits);
  if (n > UNSIGNED_MAX) return undefined;
  const explicitUnsigned = /u/i.test(match[2] ?? '');
  return integer(n, explicitUnsigned || (n > SIGNED_MAX && /^0/.test(digits)));
}

function compare(op: string, a: Exclude<Value, undefined>, b: Exclude<Value, undefined>): Value {
  if (a === CPP_VERSION && b === CPP_VERSION) return bool(['==', '<=', '>='].includes(op));
  const unsigned = (a !== CPP_VERSION && a.unsigned) || (b !== CPP_VERSION && b.unsigned);
  const valueOf = (v: Integer) => unsigned ? BigInt.asUintN(64, v.n) : v.n;
  const aMin = a === CPP_VERSION ? 1n : valueOf(a);
  const aMax = a === CPP_VERSION ? SIGNED_MAX : aMin;
  const bMin = b === CPP_VERSION ? 1n : valueOf(b);
  const bMax = b === CPP_VERSION ? SIGNED_MAX : bMin;

  if (op === '==' || op === '!=') {
    if (aMax < bMin || bMax < aMin) return bool(op === '!=');
    if (aMin === aMax && bMin === bMax) return bool(op === '==');
    return undefined;
  }
  const reverse = op === '>' || op === '>=';
  const [lowMin, lowMax, highMin, highMax] = reverse
    ? [bMin, bMax, aMin, aMax] : [aMin, aMax, bMin, bMax];
  if (op === '<' || op === '>') {
    if (lowMax < highMin) return ONE;
    if (lowMin >= highMax) return ZERO;
  } else {
    if (lowMax <= highMin) return ONE;
    if (lowMin > highMax) return ZERO;
  }
  return undefined;
}

function binary(op: string, a: Value, b: Value): Value {
  if (op === '&&' || op === '||') {
    const left = truth(a), right = truth(b);
    const decisive = op === '||';
    if (left === decisive || right === decisive) return bool(decisive);
    return bool(left !== undefined && right !== undefined ? !decisive : undefined);
  }
  if (a === undefined || b === undefined) return undefined;
  if (['==', '!=', '<', '<=', '>', '>='].includes(op)) return compare(op, a, b);
  if (a === CPP_VERSION || b === CPP_VERSION) return undefined;
  if (op === '<<' || op === '>>') {
    if (b.n < 0n || b.n >= 64n || a.n < 0n) return undefined;
    return integer(op === '<<' ? a.n << b.n : a.n >> b.n, a.unsigned);
  }
  const unsigned = a.unsigned || b.unsigned;
  const left = unsigned ? BigInt.asUintN(64, a.n) : a.n;
  const right = unsigned ? BigInt.asUintN(64, b.n) : b.n;
  if ((op === '/' || op === '%') && (right === 0n || (!unsigned && left === -SIGNED_MAX - 1n && right === -1n))) {
    return undefined;
  }
  switch (op) {
    case '+': return integer(left + right, unsigned);
    case '-': return integer(left - right, unsigned);
    case '*': return integer(left * right, unsigned);
    case '/': return integer(left / right, unsigned);
    case '%': return integer(left % right, unsigned);
    case '&': return integer(left & right, unsigned);
    case '|': return integer(left | right, unsigned);
    case '^': return integer(left ^ right, unsigned);
    default: return undefined;
  }
}

function conditional(condition: Value, yes: Value, no: Value): Value {
  const choose = truth(condition);
  if (choose === undefined) {
    if (yes === no) return yes;
    if (!yes || !no || yes === CPP_VERSION || no === CPP_VERSION || yes.n !== no.n) return undefined;
  }
  const selected = choose === false ? no : yes;
  const other = choose === false ? yes : no;
  if (selected === undefined) return undefined;
  if (selected === CPP_VERSION) {
    return other === undefined || (other !== CPP_VERSION && other.unsigned) ? undefined : CPP_VERSION;
  }
  if (selected.unsigned) return selected;
  // The usual arithmetic conversions apply even to an unevaluated alternative.
  if (other === undefined) return undefined;
  return integer(selected.n, other !== CPP_VERSION && other.unsigned);
}

const PRECEDENCE: Readonly<Record<string, number>> = {
  '?:': 1, '||': 2, '&&': 3, '|': 4, '^': 5, '&': 6,
  '==': 7, '!=': 7, '<': 8, '<=': 8, '>': 8, '>=': 8,
  '<<': 9, '>>': 9, '+': 10, '-': 10, '*': 11, '/': 11, '%': 11,
  'u+': 12, 'u-': 12, '!': 12, '~': 12,
};
const TOKENS = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|[0-9][\w']*|[\p{ID_Start}_$][\p{ID_Continue}$]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|&&|\|\||==|!=|<=|>=|<<|>>|\S/gu;
const IDENT = /^[\p{ID_Start}_$]/u;

/** Separate operator and value stacks also handle deeply nested generated guards. */
function evaluate(tokens: readonly string[], cpp: boolean): boolean | undefined {
  const ops: string[] = [];
  const values: Value[] = [];
  let operand = true;

  function reduce(): boolean {
    const op = ops.pop()!;
    if (op === '(' || op === '?' || values.length === 0) return false;
    const right = values.pop();
    if (PRECEDENCE[op] === 12) {
      if (op === '!') {
        const value = truth(right);
        values.push(bool(value === undefined ? undefined : !value));
      } else if (op === 'u+' || !right || right === CPP_VERSION) {
        values.push(op === 'u+' ? right : undefined);
      } else {
        values.push(integer(op === '~' ? ~right.n : -right.n, right.unsigned));
      }
    } else {
      if (values.length === 0) return false;
      const left = values.pop();
      if (op === '?:') {
        if (values.length === 0) return false;
        values.push(conditional(values.pop(), left, right));
      } else {
        values.push(binary(op, left, right));
      }
    }
    return true;
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (operand) {
      if (token === '(' || token === '!' || token === '~' || token === '+' || token === '-') {
        ops.push(token === '+' || token === '-' ? 'u' + token : token);
        continue;
      }
      let value: Value;
      if (/^\d/.test(token)) {
        value = literal(token);
      } else if (token === 'defined') {
        const parens = tokens[i + 1] === '(';
        if (parens) i++;
        const name = tokens[++i];
        if (!name || !IDENT.test(name) || (parens && tokens[++i] !== ')')) return undefined;
        value = name === '__cplusplus' ? bool(cpp) : undefined;
      } else if (IDENT.test(token)) {
        if (tokens[i + 1] === '(') {
          // Build-dependent function-like macros are a single unknown operand.
          let depth = 0;
          do {
            if (++i >= tokens.length) return undefined;
            if (tokens[i] === '(') depth++;
            if (tokens[i] === ')') depth--;
          } while (depth > 0);
        } else if (token === '__cplusplus') {
          value = cpp ? CPP_VERSION : ZERO;
        }
      } else if (!token.startsWith("'") && !token.startsWith('"')) {
        return undefined;
      }
      values.push(value);
      operand = false;
    } else if (token === ')' || token === ':') {
      const opening = token === ')' ? '(' : '?';
      while (ops.length && ops.at(-1) !== opening) {
        if (!reduce()) return undefined;
      }
      if (ops.pop() !== opening) return undefined;
      if (token === ':') {
        ops.push('?:');
        operand = true;
      }
    } else {
      const prec = token === '?' ? 1 : PRECEDENCE[token];
      if (typeof prec !== 'number' || prec >= 12) return undefined;
      while (ops.length) {
        const top = PRECEDENCE[ops.at(-1)!] ?? 0;
        if (top < prec || (token === '?' && top === prec)) break;
        if (!reduce()) return undefined;
      }
      ops.push(token);
      operand = true;
    }
  }
  if (operand) return undefined;
  while (ops.length) {
    if (!reduce()) return undefined;
  }
  return values.length === 1 ? truth(values[0]) : undefined;
}

export function headerCondition(expr: string): readonly [boolean | undefined, boolean | undefined] {
  const tokens = (expr.match(TOKENS) ?? []).filter(t => !t.startsWith('/*') && !t.startsWith('//'));
  const c = evaluate(tokens, false);
  return [c, tokens.includes('__cplusplus') ? evaluate(tokens, true) : c];
}
