/**
 * Reply artifact filter — strips markup artifacts from LLM replies that should
 * not be sent. Faithful port of upstream `mohobot/utils/reply_filter.py`
 * (behaviour design based on the 2026-10 production census: 7 days, 41,565
 * LLM-sent messages, ~6.4% affected). Three confirmed policies:
 *
 *  - VOICE (tts family incl. spelling variants and the （tts）paren form):
 *    strip the tag; the content is shown AND counted into the read-aloud text.
 *  - FORMAT (model-invented formatting/decoration tags: text/response/caps/
 *    b/call/p/q ...): strip the tag; the content is shown.
 *  - DROP (tool-call syntax blocks, think blocks, emoji/bbox code-ish tags):
 *    tag and inner content are discarded as a whole block.
 *
 * Recognition tolerance: case-insensitive classify; angle / square / 【】 /
 * paren tag families; optional leading `/`; known tag names may carry
 * attributes; an unknown pure angle tag is treated as FORMAT (strip tag, keep
 * content) so future artifacts self-heal; the square/【】/paren families only
 * react to VOICE aliases to avoid mangling quoted text like `[assistant]`;
 * word-boundary safe: `<ttsx>`/`<tts2>` are not misread as `<tts>`.
 *
 * Stream safety: a suspected tag start is held back for judgement (bounded
 * hold) and released verbatim when the judgement fails; unterminated voice
 * runs to the end (forgiving a forgotten close tag); unterminated drop runs to
 * the end (the leak is not shown); a tool-syntax block past the salvage cap is
 * released as body text so a malformed block cannot swallow the whole reply.
 *
 * Unlabeled-leak head guard: the tag rules only catch tagged artifacts, but
 * models also leak chain-of-thought as plain chat text. The guard judges the
 * head of a reply (before anything is emitted), once, against a small fixed
 * framing set and only on bounded evidence — see the "Unlabeled-leak head
 * guard" section below.
 */

export const VOICE_TAGS: ReadonlySet<string> = new Set([
  'tts', 'ts', 'voice', 'speech', 'say',
  'tt', 'ttt', 'tss', 'tgs', 'mts', 'is_tts', 'welcome_tts',
]);

export const FORMAT_TAGS: ReadonlySet<string> = new Set([
  'text', 'txt', 'response', 'caps', 'b', 'i', 's', 'e', 'em', 'u',
  'strong', 'bold', 'call', 'p', 'q', 'span', 'div', 'td', 'tr', 'th',
  'table', 'button', 'br', 'hr', 'font', 'snoring', 'cough', 'sigh',
  'envelope', 'message', 'tags',
]);

export const DROP_TAGS: ReadonlySet<string> = new Set([
  'tool_call', 'function', 'parameter', 'arg_key', 'arg_value',
  'description', 'search_meme', 'steal_meme', 'send_meme',
  'think', 'thinking', 'reasoning', 'consumed', 'eot',
  'emoji', 'bbox', 'ratio',
]);

export type TagKind = 'voice' | 'format' | 'drop';

/** Lowercase classify: voice alias → voice, drop name → drop, else format. */
export function classifyTag(name: string): TagKind {
  const n = name.toLowerCase();
  if (VOICE_TAGS.has(n)) return 'voice';
  if (DROP_TAGS.has(n)) return 'drop';
  return 'format';
}

/** Past this many buffered chars a tool-syntax drop block is released as text. */
const DROP_SALVAGE_CHARS = 2000;
/** Bounded streaming holds: long cap for `<...`, short cap for bracket/paren. */
const HOLD_CAP_ANGLE = 80;
const HOLD_CAP_SHORT = 14;

/** Drop names that are tool-call syntax; only those are salvage-eligible. */
const TOOL_SYNTAX_TAGS: ReadonlySet<string> = new Set([
  'tool_call', 'function', 'parameter', 'arg_key', 'arg_value',
  'description', 'search_meme', 'steal_meme', 'send_meme',
]);

const byLengthDesc = (a: string, b: string): number => b.length - a.length;
/** Longest-first so regex alternation prefers the longest alias. */
const VOICE_ALIAS_ALT = [...VOICE_TAGS].sort(byLengthDesc).join('|');
const DROP_TAG_ALT = [...DROP_TAGS].sort(byLengthDesc).join('|');

const ANGLE_ATTR_NAME = '[a-zA-Z_:][a-zA-Z0-9_.:-]*';
const ANGLE_ATTR_VALUE = '(?:"[^"]*"|\'[^\']*\'|[^\\s"\'<>]+)';
// Case-SENSITIVE like the Python original (compiled without re.IGNORECASE);
// the explicit [a-zA-Z] classes still match upper-case tag names and
// classifyTag() lowercases them, so `<TTS>` is still recognised as voice.
const ANGLE_TAG_RE = new RegExp(
  '<\\s*(/?)\\s*([a-zA-Z][a-zA-Z0-9_-]{0,18})' +
  '(?:\\s+' + ANGLE_ATTR_NAME + '\\s*=\\s*' + ANGLE_ATTR_VALUE + ')*\\s*/?>',
);
const ANGLE_DROP_TOKEN = '(?:' + ANGLE_ATTR_NAME + '\\s*=\\s*' + ANGLE_ATTR_VALUE + '|[^\\s"\'<>]+)';
// Lenient twin for drop tags (tolerates malformed/bare attribute tokens and a
// stray `=value` right after the name), case-insensitive like the original.
const ANGLE_DROP_ATTR_RE = new RegExp(
  '<\\s*(/?)\\s*(' + DROP_TAG_ALT + ')' +
  '(?=[\\s/>=])(?:\\s*=\\s*' + ANGLE_ATTR_VALUE + ')?' +
  '(?:\\s+' + ANGLE_DROP_TOKEN + ')*\\s*/?>',
  'i',
);
const BR_VOICE_RE = new RegExp('[\\[【]\\s*(/?)\\s*(' + VOICE_ALIAS_ALT + ')\\s*[\\]】]', 'i');
const PAR_VOICE_RE = new RegExp('[(（]\\s*(/?)\\s*(' + VOICE_ALIAS_ALT + ')\\s*[)）]', 'i');

// ---------------------------------------------------------------------------
// Unlabeled-leak head guard
//
// A reply that opens with a thinking framing (分析：… / Let me think… /
// [thinking] …) or restates the reply-plan JSON it was told to emit is an
// out-of-character leak even though no tag marks it. The guard judges the
// reply head once, before anything is emitted, and only on bounded evidence:
//
//  - plan-JSON leak: the head opens a bare {"action":…} / {"segments":…}
//    object — or a ``` fence whose body opens the same way (a fenced plan
//    that failed to decode upstream is delivered with its fences intact) —
//    so the control object (balanced-brace scan, or through the closing
//    fence) is stripped and any remainder after it is kept verbatim. An
//    object that never closes is dropped to the end.
//  - thinking framings: 分析：/思考一下：-style labelled openers, Let me
//    think…-style English openers and [thinking]/【思考】 markers strip only
//    the framing prefix; what follows is delivered verbatim. A bare English
//    opener is confirmed only at finish(); bare Chinese verbs without the
//    colon terminator are normal chat and are never touched.
//  - everything else — casual chat like 我觉得/分析一下这首歌, comparisons
//    like a < b, quoted [assistant] tags — diverges from every framing
//    within a bounded window and is released untouched.
//
// Stream-safe: an unresolved head is held back (bounded window) until it
// resolves, exactly like a suspected partial tag.
// ---------------------------------------------------------------------------

/** Bounded judgement windows for the head guard (chars). */
const HEAD_VERB_WINDOW = 64;
const HEAD_PLAN_WINDOW = 160;
/** Cap for scanning a leaked plan object/fence before dropping the rest. */
const HEAD_PLAN_STRIP_BOUND = 4000;
/** A leading whitespace run longer than this is judged unguardable. */
const HEAD_WS_CAP = 64;

const THINK_VERBS_CN: ReadonlyArray<string> = [
  '分析', '思考', '推理', '思路', '内心', '独白', '想法', '内心独白', '心理分析', '自我分析', '复盘',
];
/** Verbs that may carry the 一下 step before the colon (分析一下：…). */
const THINK_STEP_VERBS: ReadonlySet<string> = new Set(['分析', '思考', '推理']);
const THINK_MARKERS: ReadonlyArray<string> = ['thinking', '思考', '推理', '内心独白'];
/** Bare English labels that leak only when labelled with a colon (Thinking: …). */
const THINK_LABELS_EN: ReadonlyArray<string> = ['thinking', 'reasoning', 'analysis'];
const EN_LEADS: ReadonlyArray<string> = ['let me', 'okay, let me', 'alright, let me', 'okay let me', 'alright let me'];
const EN_VERBS: ReadonlyArray<string> = ['think', 'analyze', 'reason'];
const EN_ABOUTS: ReadonlyArray<string> = ['about this', 'about it', 'about that'];

export interface HeadFraming {
  /** Lowercase literal that must sit at the very start of the reply. */
  text: string;
  /** 'colon' needs a ：/: terminator, 'phrase' needs …/.../: or end-of-reply, 'br' is self-terminating. */
  family: 'colon' | 'phrase' | 'br';
}

/**
 * The fixed unlabeled-leak framings. CN needs a ：/: terminator, EN needs
 * …/.../: (or end-of-reply), BR markers are self-terminating.
 */
export const HEAD_FRAMINGS: ReadonlyArray<HeadFraming> = [
  ...[...THINK_VERBS_CN, ...THINK_LABELS_EN]
    .flatMap((verb) => (THINK_STEP_VERBS.has(verb) ? [verb, `${verb}一下`] : [verb]))
    .map((text) => ({ text, family: 'colon' as const })),
  ...THINK_MARKERS
    .flatMap((marker) => [`[${marker}]`, `【${marker}】`])
    .map((text) => ({ text: text.toLowerCase(), family: 'br' as const })),
  ...EN_LEADS
    .flatMap((lead) => EN_VERBS.map((verb) => `${lead} ${verb}`))
    .flatMap((base) => [...EN_ABOUTS.map((about) => `${base} ${about}`), base])
    .map((text) => ({ text, family: 'phrase' as const })),
];

const PLAN_KEYS: ReadonlyArray<string> = ['"action"', '"segments"'];

/** Lowercase only A-Z so match offsets stay length-aligned with the raw text. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** Skip a whitespace run from `at`, capped at `cap` chars; returns the new index. */
function skipWs(s: string, at: number, cap: number): number {
  const m = s.slice(at, at + cap).match(/^\s*/);
  return at + (m ? m[0].length : 0);
}

/** Match `literal` at `at`: full / still-forming (ran out of text) / no. */
function literalStart(s: string, at: number, literal: string): 'full' | 'partial' | 'no' {
  for (let p = 0; p < literal.length; p += 1) {
    if (at + p >= s.length) return 'partial';
    if (s[at + p] !== literal[p]) return 'no';
  }
  return 'full';
}

type PlanAnchor =
  | { confirmed: true; jsonStart: number; openEnd: number; fenced: boolean }
  | 'possible'
  | 'no';

/**
 * Judge the reply head for a pasted reply-plan JSON (raw object, or a fenced
 * block that failed to decode upstream). Returns the opening-`{` position of
 * the control object when the `{"action":`/`{"segments":` shape is confirmed,
 * `'possible'` while the head could still become one (stream boundary), or
 * `'no'`.
 */
function planAnchor(buf: string): PlanAnchor {
  const w = asciiLower(buf).slice(0, HEAD_PLAN_WINDOW);
  const windowFull = w.length >= HEAD_PLAN_WINDOW;
  const at = (state: 'possible' | 'no'): 'possible' | 'no' => (state === 'possible' && windowFull ? 'no' : state);
  const i = skipWs(w, 0, HEAD_WS_CAP);
  if (i >= w.length) return at('possible');
  if (w[i] === '{') return planKeyAnchor(w, i, i, false, at);
  if (w[i] === '`') {
    for (let k = i; k < i + 3; k += 1) {
      if (k >= w.length) return at('possible');
      if (w[k] !== '`') return 'no';
    }
    const lineEnd = w.indexOf('\n', i + 3);
    if (lineEnd < 0) return at('possible');
    const j = skipWs(w, lineEnd + 1, HEAD_WS_CAP);
    if (j >= w.length) return at('possible');
    if (w[j] !== '{') return 'no';
    return planKeyAnchor(w, j, lineEnd + 1, true, at);
  }
  return 'no';
}

function planKeyAnchor(
  w: string,
  brace: number,
  openEnd: number,
  fenced: boolean,
  at: (state: 'possible' | 'no') => 'possible' | 'no',
): PlanAnchor {
  let j = skipWs(w, brace + 1, HEAD_WS_CAP);
  if (j >= w.length) return at('possible');
  let partial = false;
  for (const key of PLAN_KEYS) {
    const s = literalStart(w, j, key);
    if (s === 'no') continue;
    if (s === 'full') {
      const k = skipWs(w, j + key.length, HEAD_WS_CAP);
      if (k >= w.length) return at('possible');
      return w[k] === ':' ? { confirmed: true, jsonStart: brace, openEnd, fenced } : 'no';
    }
    partial = true;
  }
  return at(partial ? 'possible' : 'no');
}

/** End index (exclusive) of the closing ``` fence after the opener, or null. */
function fenceEnd(buf: string, openEnd: number, bound: number): number | null {
  const idx = buf.indexOf('```', openEnd);
  if (idx < 0 || idx >= bound) return null;
  return idx + 3;
}

/** End index (exclusive) of the balanced {...} object opening at `start`, or null within `bound`. */
function balancedBraceEnd(buf: string, start: number, bound: number): number | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < bound; i += 1) {
    const ch = buf[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

type HeadPlanJudge = { kind: 'strip'; chars: number } | { kind: 'dropAll' } | { kind: 'keep' } | { kind: 'hold' };

function judgePlanHead(buf: string, final: boolean): HeadPlanJudge {
  const anchor = planAnchor(buf);
  if (anchor === 'no') return { kind: 'keep' };
  if (anchor === 'possible') return final ? { kind: 'keep' } : { kind: 'hold' };
  const scanEnd = Math.min(buf.length, HEAD_PLAN_STRIP_BOUND);
  const end = anchor.fenced
    ? fenceEnd(buf, anchor.openEnd, scanEnd)
    : balancedBraceEnd(buf, anchor.jsonStart, scanEnd);
  if (end === null) {
    if (final || buf.length >= HEAD_PLAN_STRIP_BOUND) return { kind: 'dropAll' };
    return { kind: 'hold' };
  }
  const ws = buf.slice(end).match(/^\s*/);
  return { kind: 'strip', chars: end + (ws ? ws[0].length : 0) };
}

type HeadThinkJudge = { kind: 'strip'; chars: number } | { kind: 'keep' } | { kind: 'hold' };

function judgeThinkHead(buf: string, final: boolean): HeadThinkJudge {
  const lead = buf.slice(0, HEAD_WS_CAP).match(/^\s*/);
  const ws = lead ? lead[0].length : 0;
  const low = asciiLower(buf).slice(ws, ws + HEAD_VERB_WINDOW);
  if (low.length === 0) return final ? { kind: 'keep' } : { kind: 'hold' };
  let best: HeadFraming | null = null;
  for (const f of HEAD_FRAMINGS) {
    if (low.startsWith(f.text) && (best === null || f.text.length > best.text.length)) best = f;
  }
  // a framing may still be forming at the stream boundary
  const couldExtend = !final && HEAD_FRAMINGS.some((f) => f.text.startsWith(low));
  if (best === null) return couldExtend ? { kind: 'hold' } : { kind: 'keep' };
  const offset = ws + best.text.length;
  const after = buf.slice(offset);
  if (best.family === 'br') {
    const tail = after.match(/^(?:[:：])?\s*/);
    return { kind: 'strip', chars: offset + (tail ? tail[0].length : 0) };
  }
  if (best.family === 'colon') {
    const tail = after.match(/^[:：]\s*/);
    if (tail) return { kind: 'strip', chars: offset + tail[0].length };
    return couldExtend ? { kind: 'hold' } : { kind: 'keep' };
  }
  const term = after.match(/^\s*(?:\.\.\.|…|[:：])\s*/);
  if (term) return { kind: 'strip', chars: offset + term[0].length };
  const lineEnd = after.match(/^\s*\n/);
  if (lineEnd) return { kind: 'strip', chars: offset + lineEnd[0].length };
  if (final && /^\s*$/.test(after)) return { kind: 'strip', chars: buf.length };
  if (!final && (/^\s*(?:\.\.?)?$/.test(after) || couldExtend)) return { kind: 'hold' };
  return { kind: 'keep' };
}

/** Partial angle-tag tail worth holding at a stream boundary. */
const PARTIAL_ANGLE_TAIL_RE = /^<\s*\/?\s*[a-zA-Z]?[a-zA-Z0-9_-]{0,18}[\x20-\x7e]{0,80}$/;

/** True if `tail` holds a `>` outside quotes (attribute values may contain `>`). */
function hasUnquotedAngleClose(tail: string): boolean {
  let quote: string | null = null;
  for (const ch of tail) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return true;
  }
  return false;
}

type Mode = 'voice' | 'drop' | null;

interface TagMatch {
  index: number;
  end: number;
  closing: boolean;
  selfClosing: boolean;
  /** Raw tag name as written (case preserved); classifyTag() lowercases. */
  name: string;
  /** Bracket/paren matches are always voice aliases. */
  voiceForm: boolean;
}

export class ReplyArtifactFilter {
  private _buf = '';
  private _mode: Mode = null;
  /** Unlabeled-leak head guard: 'pending' until the reply head is judged once. */
  private _guard: 'pending' | 'off' = 'pending';
  /** Set once a guard strip happened; the ws after it may still stream in. */
  private _guardStripped = false;
  private _guardWsTail = false;
  private _dropName = '';
  private _dropStack: string[] = [];
  private _dropReturnMode: 'voice' | null = null;
  private _dropScanPos = 0;
  /** Closed voice spans, in order. */
  private _spans: string[] = [];
  /** Fragments of the currently open voice span. */
  private _curSpan: string[] = [];

  /** Append a stream chunk; returns the display text that is now safe to send. */
  feed(chunk: string): string {
    this._buf += chunk;
    return this._drain(false);
  }

  /** Flush the stream; returns [remaining display text, accumulated tts text]. */
  finish(): [display: string, tts: string] {
    const display = this._drain(true);
    const tts = this._spans.filter((s) => s.length > 0).join('\n');
    return [display, tts];
  }

  private _emit(text: string, out: string[]): void {
    out.push(text);
    if (this._mode === 'voice') this._curSpan.push(text);
  }

  private _closeSpan(): void {
    this._spans.push(this._curSpan.join(''));
    this._curSpan = [];
    this._mode = null;
  }

  private _enterDrop(name: string, returnMode: 'voice' | null): void {
    this._mode = 'drop';
    this._dropName = name;
    this._dropStack = [name];
    this._dropReturnMode = returnMode;
    this._dropScanPos = 0;
  }

  private _exitDrop(): void {
    this._mode = this._dropReturnMode;
    this._dropReturnMode = null;
    this._dropName = '';
    this._dropStack = [];
    this._dropScanPos = 0;
  }

  /**
   * Release an oversized tool-syntax block as body text instead of letting a
   * malformed block swallow the whole reply. Returns true when salvaged.
   */
  private _salvageIfOversized(out: string[]): boolean {
    if (this._buf.length <= DROP_SALVAGE_CHARS || !TOOL_SYNTAX_TAGS.has(this._dropName)) return false;
    out.push(this._buf);
    if (this._dropReturnMode === 'voice') this._curSpan.push(this._buf);
    this._buf = '';
    this._exitDrop();
    return true;
  }

  /**
   * Consume buffer content while inside a drop block. Returns true when the
   * main loop should continue (mode changed or the scan advanced), false when
   * the block is still open and we are waiting for more input.
   */
  private _drainDrop(final: boolean, out: string[]): boolean {
    const m = ANGLE_DROP_ATTR_RE.exec(this._buf.slice(this._dropScanPos));
    if (m) {
      const raw = m[0];
      const closing = m[1] === '/';
      const name = m[2]!.toLowerCase();
      const selfClosing = raw.endsWith('/>');
      const end = this._dropScanPos + m.index + raw.length;
      if (!closing && !selfClosing) {
        // nested drop tag opens one more level
        this._dropStack.push(name);
      } else if (closing) {
        // pop to the nearest same-name opener, inclusive; stray closers are ignored
        const idx = this._dropStack.lastIndexOf(name);
        if (idx >= 0) this._dropStack.length = idx;
      }
      this._dropScanPos = end;
      if (this._dropStack.length === 0) {
        // outermost drop block closed: discard everything up to here
        this._buf = this._buf.slice(end);
        this._exitDrop();
        return true;
      }
      this._salvageIfOversized(out);
      return true;
    }
    // no further drop token in the buffer
    if (this._salvageIfOversized(out)) return true;
    if (final) {
      // unterminated drop: discard to the end, the leak is not shown
      this._buf = '';
      this._exitDrop();
      return true;
    }
    return false;
  }

  /** Earliest tag match among the four families; angle wins on a tie. */
  private _nextTag(buf: string): TagMatch | null {
    let best: TagMatch | null = null;
    const consider = (re: RegExp, voiceForm: boolean): void => {
      const m = re.exec(buf);
      if (m === null) return;
      if (best !== null && m.index >= best.index) return;
      best = {
        index: m.index,
        end: m.index + m[0].length,
        closing: m[1] === '/',
        selfClosing: m[0].endsWith('/>'),
        name: m[2]!,
        voiceForm,
      };
    };
    consider(ANGLE_TAG_RE, false);
    consider(ANGLE_DROP_ATTR_RE, false);
    consider(BR_VOICE_RE, true);
    consider(PAR_VOICE_RE, true);
    return best;
  }

  private _handleTag(tag: TagMatch): void {
    const kind: TagKind = tag.voiceForm ? 'voice' : classifyTag(tag.name);

    if (this._mode === 'voice') {
      if (tag.voiceForm) {
        // Bracket/paren voice forms have no distinct close syntax; a second
        // marker toggles the current span shut (e.g. `(tts)hi(tts)`).
        this._closeSpan();
        return;
      }
      if (tag.closing) {
        // any voice close ends the span; stray format/drop closers are stripped
        if (kind === 'voice') this._closeSpan();
        return;
      }
      if (tag.selfClosing) return;
      if (kind === 'drop') {
        // a drop block inside a voice span: resume capturing when it ends
        this._enterDrop(tag.name.toLowerCase(), 'voice');
      }
      // nested voice/format openers inside voice are stripped, span stays open
      return;
    }

    // normal mode
    if (tag.closing || tag.selfClosing) return; // stray closer / self-contained: strip
    if (kind === 'voice') {
      this._mode = 'voice';
      this._curSpan = [];
    } else if (kind === 'drop') {
      this._enterDrop(tag.name.toLowerCase(), null);
    }
    // format (incl. unknown angle tags): strip the tag, keep the content
  }

  /**
   * Hold index for a suspected unfinished tag at the buffer tail, or null.
   * Scans right-to-left so the rightmost candidate holds; held text is
   * bounded by HOLD_CAP_ANGLE / HOLD_CAP_SHORT.
   */
  private _partialTailHold(buf: string, mode: Mode): number | null {
    if (mode === 'drop') return null;
    for (let i = buf.length - 1; i >= 0; i--) {
      const ch = buf[i];
      if (ch === '<') {
        const tail = buf.slice(i);
        if (tail.length > HOLD_CAP_ANGLE) continue;
        if (hasUnquotedAngleClose(tail.slice(1))) continue;
        if (PARTIAL_ANGLE_TAIL_RE.test(tail)) return i;
      } else if (ch === '[' || ch === '【' || ch === '(' || ch === '（') {
        const tail = buf.slice(i);
        if (tail.length > HOLD_CAP_SHORT) continue;
        let inner = tail.slice(1).replace(/\s+/g, '');
        if (inner.startsWith('/')) inner = inner.slice(1);
        const lowered = inner.toLowerCase();
        if (lowered === '' || [...VOICE_TAGS].some((alias) => alias.startsWith(lowered))) return i;
      }
    }
    return null;
  }

  /**
   * Judge the reply head once: an unlabeled leak is stripped here, a normal
   * head is released untouched, an unresolved head is held (returns true so
   * the caller emits nothing this round). After a strip, a trailing
   * whitespace run is consumed across chunk boundaries so a streaming feed
   * matches the whole-text feed.
   */
  private _runHeadGuard(final: boolean): boolean {
    for (;;) {
      if (this._guardWsTail) {
        const m = this._buf.slice(0, 256).match(/^\s*/);
        const len = m ? m[0].length : 0;
        if (len >= this._buf.length) {
          this._buf = '';
          if (final) {
            this._guardWsTail = false;
            this._guard = 'off';
            return false;
          }
          return true;
        }
        this._buf = this._buf.slice(len);
        this._guardWsTail = false;
        continue;
      }
      if (this._buf.length === 0) {
        if (this._guardStripped && !final) {
          this._guardWsTail = true;
          return true;
        }
        this._guard = 'off';
        return false;
      }
      const plan = judgePlanHead(this._buf, final);
      if (plan.kind === 'strip') {
        this._buf = this._buf.slice(plan.chars);
        this._guardStripped = true;
        continue;
      }
      if (plan.kind === 'dropAll') {
        this._buf = '';
        this._guardStripped = true;
        continue;
      }
      if (plan.kind === 'hold') return true;
      const think = judgeThinkHead(this._buf, final);
      if (think.kind === 'strip') {
        this._buf = this._buf.slice(think.chars);
        this._guardStripped = true;
        continue;
      }
      if (think.kind === 'hold') return true;
      this._guard = 'off';
      return false;
    }
  }

  private _drain(final: boolean): string {
    const out: string[] = [];
    for (;;) {
      if (this._guard === 'pending' && this._buf.length > 0 && this._runHeadGuard(final)) {
        // unresolved head guard: hold everything until it resolves
        return out.join('');
      }
      if (this._mode === 'drop') {
        if (this._drainDrop(final, out)) continue;
        break;
      }
      const tag = this._nextTag(this._buf);
      if (tag !== null) {
        this._emit(this._buf.slice(0, tag.index), out);
        this._buf = this._buf.slice(tag.end);
        this._handleTag(tag);
        continue;
      }
      // no complete tag in the buffer
      if (final) {
        this._emit(this._buf, out);
        this._buf = '';
        // unterminated voice runs to the end: its content is shown and read
        if (this._mode === 'voice') this._closeSpan();
        break;
      }
      const hold = this._partialTailHold(this._buf, this._mode);
      if (hold !== null) {
        this._emit(this._buf.slice(0, hold), out);
        this._buf = this._buf.slice(hold);
      } else {
        this._emit(this._buf, out);
        this._buf = '';
      }
      break;
    }
    return out.join('');
  }
}

/** Non-streaming convenience: feed the whole text, then finish. */
export function stripReplyArtifacts(text: string): { display: string; tts: string } {
  const filter = new ReplyArtifactFilter();
  const head = filter.feed(text);
  const [rest, tts] = filter.finish();
  return { display: head + rest, tts };
}
