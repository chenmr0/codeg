/**
 * Deterministic Supersequence Post-Condition Verifier
 * (inspired by jiangyanjie/abbreviation-expansion, IEEE TSE 2025).
 *
 * Prevents LLM hallucination when expanding cryptic C/C++ abbreviations into
 * English full names by verifying that the abbreviation stem structurally
 * aligns with the proposed expansion (exact word, prefix, single-word ordered
 * subsequence, multi-word initialism/prefix-acronym, multi-word ordered
 * subsequence, or well-known engineering/telecom phonetic alias).
 *
 * Also guards against "echo cheating" (where an LLM copies `(STEM)` inside the
 * expansion to trivially contain the characters) and overly verbose essays.
 */

import type { VerificationResult } from './types';

const FUNCTION_WORDS = new Set<string>([
  'a', 'an', 'the', 'of', 'and', 'or', 'for', 'in', 'on', 'to', 'by', 'with',
  'at', 'from', 'as', 'into', 'over', 'per', 'via',
]);

/**
 * Small curated table of universal C/C++/telecom phonetic abbreviations whose
 * spelling intentionally substitutes a letter/digit not literally present in
 * the English words (e.g., `tx` -> Transmit, `rx` -> Receive, `xres` -> Expected Response).
 * Matches via this table are marked `conventional` rather than blindly rejected.
 */
const CONVENTIONAL_PAIRS: ReadonlyArray<[RegExp, RegExp]> = [
  [/^tx$/, /\btransmit(?:ter|ting|sion)?\b/i],
  [/^rx$/, /\breceiv(?:e|er|ing|ed)|reception\b/i],
  [/^xfer$/, /\btransfer\b/i],
  [/^xmit$/, /\btransmit\b/i],
  [/^xact$/, /\btransaction\b/i],
  [/^xres$/, /\bexpected\s+response\b/i],
  [/^hxres$/, /\bhashed\s+expected\s+response\b/i],
  [/^xresstar$/, /\bexpected\s+response\s+star\b/i],
  [/^x2(?:ap)?$/, /\bx2\b/i],
  [/^xn(?:ap)?$/, /\bxn\b/i],
  [/^f1(?:ap)?$/, /\bf1\b/i],
  [/^e2(?:ap)?$/, /\be2\b/i],
  [/^n[1-9]\d?$/, /\bn[1-9]\d?\b|\binterface\b/i],
  [/^s\d+[a-z]?$/, /\bs\d+[a-z]?\b|\binterface\b/i],
  [/^k[a-z]{2,8}$/, /\bkey\b/i],
  [/^ik$/, /\bintegrity\s+key\b/i],
  [/^ck$/, /\bcipher(?:ing)?\s+key\b/i],
  [/^ak$/, /\banonymity\s+key\b/i],
  [/^sqn$/, /\bsequence\s+number\b/i],
  [/^autn$/, /\bauthentication\s+token\b/i],
  [/^rand$/, /\brandom(?:\s+challenge|\s+number)?\b/i],
  [/^opc?$/, /\boperator\b/i],
  [/^ki$/, /\b(?:subscriber|secret|permanent)\s+(?:key|identity)\b/i],
  [/^ogs$/, /\bopen5gs\b/i],
  [/^pkbuf$/, /\bpacket\s+buffer\b/i],
  [/^gtp[cu]?$/, /\bgprs\s+tunnel(?:ing|ling)\s+protocol\b/i],
  [/^fteid$/, /\bfully\s+qualified\s+tunnel\s+endpoint\s+id(?:entifier)?\b/i],
  [/^fseid$/, /\bfully\s+qualified\s+session\s+endpoint\s+id(?:entifier)?\b/i],
  [/^qos$/, /\bquality\s+of\s+service\b/i],
  [/^qoe$/, /\bquality\s+of\s+experience\b/i],
  [/^qfi$/, /\bqos\s+flow\s+id(?:entifier)?\b/i],
  [/^qci$/, /\bqos\s+class\s+id(?:entifier)?\b/i],
  [/^5qi$/, /\b5g\s+qos\s+id(?:entifier)?\b/i],
  [/^snssai$/, /\bsingle\s+network\s+slice\s+selection\s+assistance\s+info(?:rmation)?\b/i],
  [/^nssai$/, /\bnetwork\s+slice\s+selection\s+assistance\s+info(?:rmation)?\b/i],
  [/^eutra$/, /\bevolved\s+universal\s+terrestrial\s+radio\s+access\b/i],
  [/^utran$/, /\bumts\s+terrestrial\s+radio\s+access\s+network\b/i],
  [/^geran$/, /\bgsm\s+edge\s+radio\s+access\s+network\b/i],
  [/^epc$/, /\bevolved\s+packet\s+core\b/i],
  [/^eps$/, /\bevolved\s+packet\s+system\b/i],
  [/^5gs$/, /\b5g\s+system\b/i],
  [/^5gmm$/, /\b5g\s+mobility\s+management\b/i],
  [/^5gsm$/, /\b5g\s+session\s+management\b/i],
  [/^milenage$/, /\bmilenage\b/i],
  [/^tuak$/, /\btuak\b/i],
  [/^zuc$/, /\bzuc\b/i],
  [/^snow3g$/, /\bsnow\s*3g\b/i],
  [/^aka$/, /\bauthentication\s+and\s+key\s+agreement\b/i],
  [/^eap$/, /\bextensible\s+authentication\s+protocol\b/i],
  [/^sctp$/, /\bstream\s+control\s+transmission\s+protocol\b/i],
  [/^ipfw$/, /\bip\s+firewall\b/i],
  [/^tun$/, /\btunnel\b/i],
  [/^dbi$/, /\bdatabase\s+interface\b/i],
  [/^tlv$/, /\btype\s+length\s+value\b/i],
  [/^ie$/, /\binformation\s+element\b/i],
  [/^ies$/, /\binformation\s+elements\b/i],
  [/^fsm$/, /\bfinite\s+state\s+machine\b/i],
  [/^sm$/, /\b(?:state\s+machine|session\s+management)\b/i],
  [/^mm$/, /\bmobility\s+management\b/i],
  [/^cm$/, /\bconnection\s+management\b/i],
  [/^rm$/, /\bregistration\s+management\b/i],
  [/^cp$/, /\bcontrol\s+plane\b/i],
  [/^up$/, /\buser\s+plane\b/i],
  [/^ul$/, /\buplink\b/i],
  [/^dl$/, /\bdownlink\b/i],
  [/^ho$/, /\bhandover\b/i],
  [/^mt$/, /\bmobile\s+terminated\b/i],
  [/^mo$/, /\bmobile\s+originated\b/i],
];

/**
 * Strip parenthetical echoes like `Forwarding Action Rule (FAR)` so the verifier
 * never trivially passes by matching the echoed abbreviation inside parentheses.
 */
function sanitizeExpansion(stem: string, english: string): string {
  const stemEsc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let cleaned = english.trim();
  // Remove trailing or embedded parenthetical that merely echoes the stem (or uppercase/hyphenated stem)
  cleaned = cleaned.replace(new RegExp(`\\(\\s*${stemEsc}\\s*\\)`, 'gi'), ' ');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  return cleaned;
}

/**
 * Split expansion into lowercase alphanumeric words, breaking on hyphens/slashes/spaces
 * and also splitting CamelCase inside words (e.g. `Open5GS` -> `open5gs`, also keeping compact form).
 */
function splitExpansionWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Check if `needle` is an ordered subsequence of `haystack`.
 * Returns the first unmatched character if it fails, or null if it passes.
 */
function findMissingSubsequenceChar(needle: string, haystack: string): string | null {
  let hi = 0;
  for (let ni = 0; ni < needle.length; ni++) {
    const ch = needle[ni]!;
    const found = haystack.indexOf(ch, hi);
    if (found === -1) return ch;
    hi = found + 1;
  }
  return null;
}

/**
 * Check whether `stem` can be formed by taking ordered non-empty prefixes
 * (0 to N chars, usually 1-4 chars from the start of each word) across a subset
 * of words in `words` in order.
 *
 * Examples that PASS:
 *   - `amf`   -> ["access", "and", "mobility", "management", "function"] (a + m + f)
 *   - `supi`  -> ["subscription", "permanent", "identifier"] (su + p + i)
 *   - `guami` -> ["globally", "unique", "amf", "identifier"] (g + u + am + i)
 *   - `scell` -> ["secondary", "cell"] (s + cell)
 *   - `pkbuf` -> ["packet", "buffer"] (pk via subsequence? handled below; p + kbuf? wait)
 *   - `5gsm`  -> ["5g", "session", "management"] (5g + s + m)
 *   - `3gpp`  -> ["3rd", "generation", "partnership", "project"] (3 + g + p + p)
 *   - `fteid` -> ["fully", "qualified", "tunnel", "endpoint", "identifier"] (f + t + e + id)
 */
function matchesWordPrefixAcronym(stem: string, words: string[]): boolean {
  const memo = new Map<string, boolean>();

  const dfs = (si: number, wi: number, matchedWords: number): boolean => {
    if (si === stem.length) return matchedWords >= 1;
    if (wi >= words.length) return false;
    const key = `${si}:${wi}:${matchedWords}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    const word = words[wi]!;

    // Option 1: skip this word (always allowed for function words; allowed for content
    // words once at least 1 word has been matched, OR skipping a leading qualifier like "5g"/"3gpp")
    if (matchedWords > 0 || FUNCTION_WORDS.has(word) || wi === 0) {
      if (dfs(si, wi + 1, matchedWords)) {
        memo.set(key, true);
        return true;
      }
    }

    // Option 2: match a prefix of `word` of length `take` (1..min(word.length, remaining))
    const maxTake = Math.min(word.length, stem.length - si);
    for (let take = 1; take <= maxTake; take++) {
      if (word.startsWith(stem.slice(si, si + take))) {
        if (dfs(si + take, wi + 1, matchedWords + 1)) {
          memo.set(key, true);
          return true;
        }
      } else {
        break; // Prefix mismatch, longer prefixes also won't match
      }
    }

    // Option 3: match an ordered subsequence INSIDE this single word anchored at word[0]
    // (handles `pk` in `packet` + `buf` in `buffer`, or `cfg` in `configuration` + `mgr` in `manager`)
    if (word[0] === stem[si]) {
      const maxChunk = Math.min(6, stem.length - si);
      for (let take = 2; take <= maxChunk; take++) {
        const chunk = stem.slice(si, si + take);
        if (findMissingSubsequenceChar(chunk, word) === null) {
          if (dfs(si + take, wi + 1, matchedWords + 1)) {
            memo.set(key, true);
            return true;
          }
        }
      }
    }

    memo.set(key, false);
    return false;
  };

  // Must anchor to word 0 (or word 1 if word 0 is a qualifier/function word like "5G" / "EPS")
  return dfs(0, 0, 0);
}

/**
 * Verify that `english` is a structurally valid expansion of abbreviation `stem`.
 */
export function verifyAbbreviationExpansion(
  stem: string,
  english: string,
): VerificationResult {
  const normStem = stem.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normStem) {
    return {
      passed: false,
      status: 'needs_review',
      matchKind: 'mismatch',
      reason: 'Empty stem cannot be verified.',
    };
  }

  const rawEnglish = (english ?? '').trim();
  if (!rawEnglish) {
    return {
      passed: false,
      status: 'needs_review',
      matchKind: 'mismatch',
      reason: 'Empty English expansion.',
    };
  }

  // Check conventional telecom/C aliases first when exact standard form is used
  for (const [stemRe, expRe] of CONVENTIONAL_PAIRS) {
    if (stemRe.test(normStem) && expRe.test(rawEnglish)) {
      return {
        passed: true,
        status: 'conventional',
        matchKind: 'conventional_alias',
        reason: `Recognized standard/telecom convention: "${normStem}" -> "${rawEnglish}".`,
      };
    }
  }

  const sanitized = sanitizeExpansion(normStem, rawEnglish);
  const words = splitExpansionWords(sanitized);

  if (words.length === 0) {
    return {
      passed: false,
      status: 'needs_review',
      matchKind: 'mismatch',
      reason: `Expansion "${rawEnglish}" contains no words after removing echoed stem.`,
    };
  }

  // Guard against LLM returning a full sentence/essay instead of a concise English term
  if (words.length > 10) {
    return {
      passed: false,
      status: 'needs_review',
      matchKind: 'mismatch',
      reason: `Expansion has ${words.length} words (max 10); expected a concise English full name, not a sentence.`,
    };
  }

  // 1. Exact word match (or plural/singular exact match)
  if (words.length === 1) {
    const w = words[0]!;
    if (w === normStem || w === normStem + 's' || w === normStem + 'es' || normStem === w + 's') {
      return {
        passed: true,
        status: 'verified',
        matchKind: 'exact_word',
        reason: `Exact word match ("${normStem}" == "${w}").`,
      };
    }
    // 2. Prefix match of a single word (e.g. `sess` -> `Session`, `diam` -> `Diameter`)
    if (w.startsWith(normStem)) {
      return {
        passed: true,
        status: 'verified',
        matchKind: 'prefix_match',
        reason: `Prefix match ("${normStem}" starts "${w}").`,
      };
    }
    // 3. Single-word ordered subsequence anchored at first character (e.g. `cfg` -> `Configuration`, `pwr` -> `Power`, `ogs` -> `Open5GS`)
    if (w[0] === normStem[0] && findMissingSubsequenceChar(normStem, w) === null) {
      return {
        passed: true,
        status: 'verified',
        matchKind: 'subsequence_single',
        reason: `Ordered single-word subsequence ("${normStem}" in "${w}").`,
      };
    }
    return {
      passed: false,
      status: 'needs_review',
      matchKind: 'mismatch',
      reason: w[0] !== normStem[0]
        ? `First character mismatch: stem "${normStem}" starts with '${normStem[0]}', expansion "${w}" starts with '${w[0]}'.`
        : `Stem "${normStem}" is not an ordered subsequence of "${w}" (missing '${findMissingSubsequenceChar(normStem, w)}').`,
    };
  }

  // Multi-word expansion checks
  // 4. Acronym / initialism / word-prefix composition (handles AMF, PFCP, SUPI, GUAMI, SCELL, FTEID, PKBUF, 5GSM, 3GPP)
  if (matchesWordPrefixAcronym(normStem, words)) {
    // Also verify first character anchors near the beginning (word 0 or word 1)
    const startsNearFront =
      words[0]![0] === normStem[0] ||
      (words.length >= 2 && words[1]![0] === normStem[0]);
    if (startsNearFront) {
      return {
        passed: true,
        status: 'verified',
        matchKind: 'acronym_initialism',
        reason: `Multi-word acronym/prefix match ("${normStem}" -> "${sanitized}").`,
      };
    }
  }

  // 5. Fallback: anchored multi-word supersequence check across concatenated words
  // Require first char of stem == first char of word 0 (or word 1 when word 0 is short qualifier)
  // AND stem length >= 3 AND expansion not overly long (<= 6 words) so random letters can't sneak through.
  const firstMatchesFront =
    words[0]![0] === normStem[0] ||
    (words.length >= 2 && words[0]!.length <= 4 && words[1]![0] === normStem[0]);

  if (firstMatchesFront && words.length <= 6) {
    const joined = words.join('');
    const missing = findMissingSubsequenceChar(normStem, joined);
    if (missing === null) {
      // Extra sanity check: at least 2 distinct words must contribute if stem length >= 3
      // OR the stem must be a subsequence of a single word in the phrase (e.g. "Serving PLMN" for "plmn"? No, handled above)
      const singleWordMatch = words.some(w => w[0] === normStem[0] && findMissingSubsequenceChar(normStem, w) === null);
      if (singleWordMatch || countContributingWords(normStem, words) >= 2) {
        return {
          passed: true,
          status: 'verified',
          matchKind: 'subsequence_multi',
          reason: `Ordered multi-word subsequence ("${normStem}" in "${sanitized}").`,
        };
      }
    }
  }

  const joined = words.join('');
  const missing = findMissingSubsequenceChar(normStem, joined);
  const detail = missing
    ? `character '${missing}' not found in order in "${sanitized}"`
    : !firstMatchesFront
      ? `first character '${normStem[0]}' does not align with start of "${sanitized}"`
      : `characters of "${normStem}" do not align cleanly with word boundaries of "${sanitized}"`;

  return {
    passed: false,
    status: 'needs_review',
    matchKind: 'mismatch',
    reason: `Supersequence check failed for "${normStem}" -> "${rawEnglish}": ${detail}.`,
  };
}

/**
 * Greedy count of how many distinct words in `words` contribute at least one character
 * when matching `stem` left-to-right.
 */
function countContributingWords(stem: string, words: string[]): number {
  let si = 0;
  let usedWords = 0;
  for (const w of words) {
    if (si >= stem.length) break;
    let wi = 0;
    let matchedAny = false;
    while (si < stem.length && wi < w.length) {
      const idx = w.indexOf(stem[si]!, wi);
      if (idx === -1) break;
      matchedAny = true;
      si++;
      wi = idx + 1;
    }
    if (matchedAny) usedWords++;
  }
  return si === stem.length ? usedWords : 0;
}
