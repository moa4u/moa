import { describe, expect, it } from 'vitest';
import { classifyTag, DROP_TAGS, FORMAT_TAGS, HEAD_FRAMINGS, ReplyArtifactFilter, stripReplyArtifacts, VOICE_TAGS } from './reply-filter.js';

/** Feed chunks, then finish; returns joined display, tts, and per-feed emissions. */
function runChunks(chunks: string[]): { display: string; tts: string; emissions: string[] } {
  const filter = new ReplyArtifactFilter();
  const emissions = chunks.map((c) => filter.feed(c));
  const [rest, tts] = filter.finish();
  return { display: emissions.join('') + rest, tts, emissions };
}

describe('tag sets and classify', () => {
  it('exposes the upstream tag sets', () => {
    expect(VOICE_TAGS.has('tts')).toBe(true);
    expect(VOICE_TAGS.has('welcome_tts')).toBe(true);
    expect(FORMAT_TAGS.has('text')).toBe(true);
    expect(FORMAT_TAGS.has('response')).toBe(true);
    expect(DROP_TAGS.has('tool_call')).toBe(true);
    expect(DROP_TAGS.has('think')).toBe(true);
  });

  it('classifies case-insensitively, defaulting to format', () => {
    expect(classifyTag('TTS')).toBe('voice');
    expect(classifyTag('Think')).toBe('drop');
    expect(classifyTag('text')).toBe('format');
    expect(classifyTag('whatever-new')).toBe('format');
  });
});

describe('stripReplyArtifacts (non-streaming)', () => {
  it('strips FORMAT tags and keeps the content', () => {
    expect(stripReplyArtifacts('hello <text>world</text> !').display).toBe('hello world !');
  });

  it('drops think blocks wholesale', () => {
    expect(stripReplyArtifacts('a<think>secret</think>b').display).toBe('ab');
  });

  it('drops tool_call syntax blocks with attributes', () => {
    expect(stripReplyArtifacts('x<tool_call foo=bar>{...}</tool_call>y').display).toBe('xy');
  });

  it('captures angle voice tags into the tts text', () => {
    const { display, tts } = stripReplyArtifacts('a<tts>read me</tts>b');
    expect(display).toBe('aread meb');
    expect(tts).toBe('read me');
  });

  it('captures the square-bracket voice form', () => {
    const { display, tts } = stripReplyArtifacts('a[tts]hi[/tts]b');
    expect(display).toBe('ahib');
    expect(tts).toBe('hi');
  });

  it('captures the 【】 voice form', () => {
    const { display, tts } = stripReplyArtifacts('a【tts】hi【/tts】b');
    expect(display).toBe('ahib');
    expect(tts).toBe('hi');
  });

  it('captures the paren voice form, where a second marker toggles the span shut', () => {
    const { display, tts } = stripReplyArtifacts('a(tts)hi(tts)b');
    expect(display).toBe('ahib');
    expect(tts).toBe('hi');
  });

  it('treats unknown angle tags as FORMAT (self-heal)', () => {
    expect(stripReplyArtifacts('a<newtag>x</newtag>b').display).toBe('axb');
  });

  it('leaves comparison operators alone', () => {
    expect(stripReplyArtifacts('a < b && c > d').display).toBe('a < b && c > d');
    expect(stripReplyArtifacts('1 < 2 > 0').display).toBe('1 < 2 > 0');
  });

  it('is word-boundary safe around tts lookalikes', () => {
    // unknown angle tags self-heal as format: tag stripped, content kept
    expect(stripReplyArtifacts('<ttsx>keep</ttsx>').display).toBe('keep');
    expect(stripReplyArtifacts('<tts2>keep</tts2>').display).toBe('keep');
    // bracket families only react to exact voice aliases: left untouched
    expect(stripReplyArtifacts('[ttsx]keep[/ttsx]').display).toBe('[ttsx]keep[/ttsx]');
  });

  it('handles upper-case angle VOICE tags (name classes match A-Z, classify lowercases)', () => {
    const { display, tts } = stripReplyArtifacts('<TTS>hi</TTS>');
    expect(display).toBe('hi');
    expect(tts).toBe('hi');
  });

  it('drops upper-case angle DROP tags (drop regex is case-insensitive)', () => {
    expect(stripReplyArtifacts('<THINK>secret</THINK>').display).toBe('');
  });

  it('runs unterminated voice to the end and reads it', () => {
    const { display, tts } = stripReplyArtifacts('a<tts>forgot to close');
    expect(display).toBe('aforgot to close');
    expect(tts).toBe('forgot to close');
  });

  it('discards an unterminated drop block to the end', () => {
    expect(stripReplyArtifacts('a<tool_call>leak').display).toBe('a');
  });

  it('handles nested drop blocks', () => {
    expect(stripReplyArtifacts('a<think>x<think>y</think>z</think>b').display).toBe('ab');
  });

  it('salvages an oversized unterminated tool-syntax block as body text', () => {
    const filler = 'x'.repeat(2100);
    const { display } = stripReplyArtifacts(`a<tool_call>${filler}`);
    expect(display).toBe(`a${filler}`);
  });

  it('does not salvage oversized think blocks (they stay dropped)', () => {
    const filler = 'x'.repeat(2100);
    expect(stripReplyArtifacts(`a<think>${filler}`).display).toBe('a');
  });

  it('keeps attributes on known tags', () => {
    const { display, tts } = stripReplyArtifacts('<tts lang="en">hi</tts>');
    expect(display).toBe('hi');
    expect(tts).toBe('hi');
  });

  it('handles > inside quoted attribute values', () => {
    expect(stripReplyArtifacts('a<think data="a>b">s</think>x').display).toBe('ax');
  });

  it('strips self-closing tags', () => {
    expect(stripReplyArtifacts('a<br/>b').display).toBe('ab');
    expect(stripReplyArtifacts('a<tts/>b').display).toBe('ab');
  });

  it('omits empty voice spans from the tts text', () => {
    const { display, tts } = stripReplyArtifacts('a<tts></tts>b');
    expect(display).toBe('ab');
    expect(tts).toBe('');
  });

  it('resumes voice capture after a drop block inside a voice span', () => {
    const { display, tts } = stripReplyArtifacts('<tts>hi<think>x</think>there</tts>');
    expect(display).toBe('hithere');
    expect(tts).toBe('hithere');
  });
});

describe('ReplyArtifactFilter streaming', () => {
  it('never leaks a partial drop tag across chunk boundaries', () => {
    const filter = new ReplyArtifactFilter();
    expect(filter.feed('a<th')).toBe('a');
    expect(filter.feed('ink>x</thi')).toBe('');
    expect(filter.feed('nk>b')).toBe('b');
    const [rest, tts] = filter.finish();
    expect(rest).toBe('');
    expect(tts).toBe('');
  });

  it('matches the non-streaming result when fed char by char', () => {
    const text = 'Hi <tts>read this</tts> mid <think>gone</think>end < b && <newtag>ok</newtag> [tts]bye[/tts]';
    const expected = stripReplyArtifacts(text);
    const { display, tts, emissions } = runChunks([...text]);
    expect(display).toBe(expected.display);
    expect(tts).toBe(expected.tts);
    // no partial tag ever leaks mid-stream (the '< b &&' comparison text is
    // released verbatim once it is judged not to be a tag, and that is fine)
    expect(emissions.every((e) => !/<\/?[a-zA-Z]/.test(e) && !e.includes('[tts'))).toBe(true);
  });

  it('holds a bracket voice prefix at the stream boundary without leaking it', () => {
    const filter = new ReplyArtifactFilter();
    expect(filter.feed('a[tt')).toBe('a');
    expect(filter.feed('s]hi[/tts]b')).toBe('hib');
    const [rest] = filter.finish();
    expect(rest).toBe('');
  });

  it('releases a held tail verbatim when it turns out not to be a tag', () => {
    const filter = new ReplyArtifactFilter();
    expect(filter.feed('a <t')).toBe('a ');
    expect(filter.feed(' not a tag')).toBe('');
    const [rest] = filter.finish();
    expect(rest).toBe('<t not a tag');
  });

  it('accumulates multiple voice spans in order at finish()', () => {
    const filter = new ReplyArtifactFilter();
    filter.feed('x<tts>one</tts>y[tts]two[/tts]z');
    const [rest, tts] = filter.finish();
    expect(rest).toBe('');
    expect(tts).toBe('one\ntwo');
  });
});

describe('stripReplyArtifacts matches the class', () => {
  it('equals feed()+finish() for a mixed string', () => {
    const text = 'pre <tts>say it</tts> <think>hide</think> mid <newtag>fmt</newtag> [tts]tail[/tts] end';
    const filter = new ReplyArtifactFilter();
    const head = filter.feed(text);
    const [rest, tts] = filter.finish();
    expect(stripReplyArtifacts(text)).toEqual({ display: head + rest, tts });
    expect(stripReplyArtifacts(text).display).toBe('pre say it  mid fmt tail end');
    expect(stripReplyArtifacts(text).tts).toBe('say it\ntail');
  });
});

describe('unlabeled-leak head guard (thinking framings)', () => {
  it('strips a Chinese thinking framing and keeps the content', () => {
    expect(stripReplyArtifacts('分析：这首歌的节奏感很棒').display).toBe('这首歌的节奏感很棒');
    expect(stripReplyArtifacts('思考：先确认他的情绪再回应').display).toBe('先确认他的情绪再回应');
    expect(stripReplyArtifacts('内心独白：他今天好像有点低落').display).toBe('他今天好像有点低落');
    expect(stripReplyArtifacts('分析：\n这首歌的节奏感很棒').display).toBe('这首歌的节奏感很棒');
  });

  it('strips the 一下 step variant before the colon', () => {
    expect(stripReplyArtifacts('分析一下：这首歌词写得真好').display).toBe('这首歌词写得真好');
  });

  it('strips English lead framings with a terminator', () => {
    expect(stripReplyArtifacts('Let me think...这首歌不错').display).toBe('这首歌不错');
    expect(stripReplyArtifacts('Let me think about this: the bassline is nice').display).toBe('the bassline is nice');
    expect(stripReplyArtifacts('Okay, let me analyze: user wants the chords').display).toBe('user wants the chords');
    expect(stripReplyArtifacts('LET ME THINK…好了').display).toBe('好了');
  });

  it('drops a bare English lead framing that is the whole reply', () => {
    expect(stripReplyArtifacts('Let me think').display).toBe('');
    expect(stripReplyArtifacts('Okay, let me think about it').display).toBe('');
  });

  it('strips a bare English lead framing that ends its line', () => {
    expect(stripReplyArtifacts('Let me think\n这首歌不错').display).toBe('这首歌不错');
    expect(stripReplyArtifacts('Okay, let me think... \n好的呀').display).toBe('好的呀');
  });

  it('strips bare English thinking labels with a colon', () => {
    expect(stripReplyArtifacts('Thinking: the reply plan wants a quote first').display).toBe('the reply plan wants a quote first');
  });

  it('strips bracket thinking markers', () => {
    expect(stripReplyArtifacts('[thinking]这首歌的编曲很讲究').display).toBe('这首歌的编曲很讲究');
    expect(stripReplyArtifacts('【思考】这首歌的编曲很讲究').display).toBe('这首歌的编曲很讲究');
    expect(stripReplyArtifacts('[thinking]: 这首歌不错').display).toBe('这首歌不错');
  });

  it('strips a framing ahead of a plan-JSON leak and keeps what follows', () => {
    const leak = '分析：{"action":"reply","style":"chat","quote":true,"segments":[{"text":"你好呀"}]}\n好的呀';
    expect(stripReplyArtifacts(leak).display).toBe('好的呀');
  });
});

describe('unlabeled-leak head guard (reply-plan JSON)', () => {
  it('drops a raw reply-plan JSON pasted as the whole reply', () => {
    expect(stripReplyArtifacts('{"action":"reply","style":"chat","quote":true,"segments":[{"text":"你好呀"}]}').display).toBe('');
    expect(stripReplyArtifacts('{"segments":[{"text":"只有段落"}]}').display).toBe('');
  });

  it('keeps real content that follows the leaked plan JSON', () => {
    expect(stripReplyArtifacts('{"action":"reply","segments":[{"text":"hi"}]}\n大家好呀').display).toBe('大家好呀');
  });

  it('drops a fenced reply-plan block that failed to decode', () => {
    expect(stripReplyArtifacts('```reply-plan\n{"action":"reply","segments":[{"text":"hi"} oops}\n```').display).toBe('');
  });

  it('keeps content that follows a fenced plan leak', () => {
    expect(stripReplyArtifacts('```json\n{"action":"reply","segments":[]}\n```\n晚安啦').display).toBe('晚安啦');
  });

  it('drops an unterminated plan JSON to the end at finish', () => {
    expect(stripReplyArtifacts('{"action":"reply","segments":[{"text":"hi"}').display).toBe('');
  });

  it('drops tagged <thinking> blocks so no tag or reasoning reaches the user', () => {
    expect(stripReplyArtifacts('<thinking>分析：他想要歌单</thinking>好的').display).toBe('好的');
  });

  it('leaves a normal code fence or JSON example alone', () => {
    expect(stripReplyArtifacts('```python\nprint("hi")\n```').display).toBe('```python\nprint("hi")\n```');
    expect(stripReplyArtifacts('{"answer":"hi"} 这种格式').display).toBe('{"answer":"hi"} 这种格式');
  });
});

describe('unlabeled-leak head guard (normal chat survives)', () => {
  it('does not touch casual Chinese chat', () => {
    expect(stripReplyArtifacts('分析一下这首歌的编曲').display).toBe('分析一下这首歌的编曲');
    expect(stripReplyArtifacts('我觉得这首歌不错').display).toBe('我觉得这首歌不错');
    expect(stripReplyArtifacts('让我想想…').display).toBe('让我想想…');
    expect(stripReplyArtifacts('这个分析很有意思').display).toBe('这个分析很有意思');
    expect(stripReplyArtifacts('分析 < b && c > d').display).toBe('分析 < b && c > d');
  });

  it('does not touch English sentences that merely start alike', () => {
    expect(stripReplyArtifacts('Let me think about pizza tonight').display).toBe('Let me think about pizza tonight');
    expect(stripReplyArtifacts('Let me think. I like it.').display).toBe('Let me think. I like it.');
    expect(stripReplyArtifacts('Analysis of the song shows its charm').display).toBe('Analysis of the song shows its charm');
    expect(stripReplyArtifacts('Thinking out loud is my hobby').display).toBe('Thinking out loud is my hobby');
  });

  it('does not touch quoted brackets or plan-shaped JSON mid-text', () => {
    expect(stripReplyArtifacts('[assistant] 你好呀').display).toBe('[assistant] 你好呀');
    expect(stripReplyArtifacts('这个 {"action":"reply"} 不是我要的').display).toBe('这个 {"action":"reply"} 不是我要的');
  });

  it('exposes the framing rule set for audit', () => {
    expect(HEAD_FRAMINGS.some((f) => f.text === '分析' && f.family === 'colon')).toBe(true);
    expect(HEAD_FRAMINGS.some((f) => f.text === 'let me think' && f.family === 'phrase')).toBe(true);
    expect(HEAD_FRAMINGS.some((f) => f.text === '[thinking]' && f.family === 'br')).toBe(true);
    expect(HEAD_FRAMINGS.every((f) => !f.text.includes('我觉得'))).toBe(true);
  });
});

describe('unlabeled-leak head guard (streaming)', () => {
  it('holds a suspected framing across chunks without leaking it', () => {
    const filter = new ReplyArtifactFilter();
    expect(filter.feed('分析')).toBe('');
    expect(filter.feed('：这首歌')).toBe('这首歌');
    const [rest] = filter.finish();
    expect(rest).toBe('');
  });

  it('releases a held head verbatim when the framing never completes', () => {
    const filter = new ReplyArtifactFilter();
    expect(filter.feed('分析一下')).toBe('');
    expect(filter.feed('这首歌的编曲不错')).toBe('分析一下这首歌的编曲不错');
    const [rest] = filter.finish();
    expect(rest).toBe('');
  });

  it('matches the non-streaming result when a leaky reply is fed char by char', () => {
    const text = '分析：{"action":"reply","segments":[{"text":"hi"}]}\n好的呀 <tts>哼歌</tts>';
    const expected = stripReplyArtifacts(text);
    const { display, tts } = runChunks([...text]);
    expect(display).toBe(expected.display);
    expect(tts).toBe(expected.tts);
  });

  it('never emits framing or plan fragments mid-stream', () => {
    const { emissions } = runChunks([...'分析：先想想他想要什么，再回这首歌']);
    expect(emissions.some((e) => e.includes('分析：'))).toBe(false);
    const plan = runChunks([...'{"action":"reply","segments":[{"text":"hi"}]}\n好的呀']);
    expect(plan.display).toBe('好的呀');
  });
});
