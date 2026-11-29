// Live Brain safety net for the D20 live candidate prompt: realtime voice models
// sometimes still say their thinking out loud or reach for dramatic words. This
// swaps those for the plain words a non-native (Indian English) speaker uses.
// Pure and platform-independent. Code spans and control messages are untouched.

const THINKING_OPENER = /^(\s*)(?:(?:so|okay|ok|well),?\s+)?(?:thinking out loud|briefly thinking|let me think(?: about (?:it|that|this))?|let me think out loud)\s*[,:.…-]*\s*/i;

// Realtime voice models sometimes write sound notes ("[laugh]") into their
// transcript and comment on being interrupted. Neither belongs in an answer.
const STAGE_NOTE = /\s*[\[(](?:laugh(?:s|ing|ter)?|chuckles?|sighs?|smiles?|pause[sd]?|clears throat|inhales?|exhales?)[\])]\s*/gi;
const INTERRUPTION_OPENER = /^(\s*)(?:(?:oh,?\s+)?sorry[,.!]?\s+)?(?:you interrupted me[.!]?\s*|let me (?:finish|continue)(?: my (?:point|answer))?[.!]?\s*|I was waiting for you to [^.!?]*[.!?]\s*)+/i;

const REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
    [/\bdove into\b/gi, 'looked into'],
    [/\bdived into\b/gi, 'looked into'],
    [/\bdiving into\b/gi, 'looking into'],
    [/\bskyrocketing\b/gi, 'going up a lot'],
    [/\bskyrocketed\b/gi, 'went up a lot'],
    [/\bdramatically\b/gi, 'a lot'],
    [/\bcrucial\b/gi, 'important'],
    [/\babsolutely necessary\b/gi, 'really needed'],
    [/\bleveraged\b/gi, 'used'],
    [/\bleveraging\b/gi, 'using'],
    [/\bleverage\b/gi, 'use'],
    [/\butilized\b/gi, 'used'],
    [/\butilizing\b/gi, 'using'],
    [/\butilize\b/gi, 'use'],
    [/\bensured\b/gi, 'made sure'],
    [/\bensuring\b/gi, 'making sure'],
    [/\bensures\b/gi, 'makes sure'],
    [/\bensure\b/gi, 'make sure'],
    [/\bspearheaded\b/gi, 'led'],
    [/\bseamless(?:ly)?\b/gi, 'smooth'],
    [/\bin order to\b/gi, 'to'],
    [/\bprior to\b/gi, 'before'],
    [/\bapproximately\b/gi, 'around'],
    [/\bsubsequently\b/gi, 'then'],
    [/\bconsequently\b/gi, 'so'],
    [/\btherefore\b/gi, 'so'],
    [/\badditionally\b/gi, 'also'],
    [/\bfurthermore\b/gi, 'also'],
    [/\bmoreover\b/gi, 'also'],
    [/\bnumerous\b/gi, 'many'],
    [/\bfacilitates\b/gi, 'helps'],
    [/\bfacilitate\b/gi, 'help'],
    [/\brobust\b/gi, 'strong'],
    [/\bmitigated\b/gi, 'reduced'],
    [/\bmitigate\b/gi, 'reduce'],
    [/\bcommenced\b/gi, 'started'],
    [/\bcommence\b/gi, 'start'],
];

// Spoken text never needs typographic quotes; they read as written copy.
const TYPOGRAPHIC: ReadonlyArray<readonly [RegExp, string]> = [[/[\u2018\u2019]/g, "'"], [/[\u201C\u201D]/g, '"']];

// Any short bracketed note a voice model adds ("[relieved]", "[excited tone]",
// "[softly]"), not only the sound words above: a live Gemini run showed
// "[relieved] Okay." on screen. Letters only, one to three words, square
// brackets, at the start of the text or after a space or punctuation, and not
// a markdown link "[text](url)" or a sentinel "[[NO_ACTION]]". Code is skipped.
const BRACKET_NOTE = /(^|[\s.,!?;:…])\[(?!\[)[A-Za-z][A-Za-z'’-]*(?:[ ][A-Za-z'’-]+){0,2}\](?!\()[ \t]*/g;
// An unfinished note at the very end of streaming text ("… [reli").
const OPEN_BRACKET_NOTE = /(^|[\s.,!?;:…])\[(?!\[)[A-Za-z'’ -]{0,30}$/;
const CODE_SPAN = /```[\s\S]*?(?:```|$)|`[^`\n]*`?/g;

/**
 * Removes bracketed stage notes from realtime answer text. Always applied to
 * realtime text before it is shown or recorded, whether or not the optional
 * cleanup is on. With `streaming`, an unfinished note at the end is hidden too.
 */
export function stripStageNotes(text: string, streaming = false): string {
    if (!text.includes('[')) return text;
    const parts: string[] = [];
    let last = 0;
    const clean = (prose: string, isEnd: boolean) => {
        let out = prose.replace(BRACKET_NOTE, (_match, lead: string) => lead);
        if (streaming && isEnd) out = out.replace(OPEN_BRACKET_NOTE, (_match, lead: string) => lead);
        return out;
    };
    for (const match of text.matchAll(CODE_SPAN)) {
        parts.push(clean(text.slice(last, match.index), false), match[0]);
        last = match.index! + match[0].length;
    }
    parts.push(clean(text.slice(last), true));
    const out = parts.join('');
    return out === text ? text : out.replace(/^[ \t]+/, '').replace(/[ \t]{2,}/g, ' ');
}

const CONTROL_MESSAGE =/^\s*(?:(?:\*\*|__)?ask\s*:|\[\[ask\]\]|\[\[no_action\]\]|(?:\*\*|__)?no\s+action\.?(?:\*\*|__)?\s*$)/i;

function matchCase(source: string, replacement: string): string {
    return /^[A-Z]/.test(source) ? replacement[0].toUpperCase() + replacement.slice(1) : replacement;
}

function plainProse(text: string, atStart: boolean): string {
    let out = text.replace(STAGE_NOTE, (match, offset: number, whole: string) =>
        offset === 0 || offset + match.length === whole.length ? match.match(/^\s*/)?.[0] ?? '' : ' ');
    if (atStart) out = out.replace(INTERRUPTION_OPENER, '$1');
    if (atStart) {
        const stripped = out.replace(THINKING_OPENER, '$1');
        if (stripped.trim() && stripped !== out) {
            const lead = stripped.match(/^\s*/)?.[0] ?? '';
            const rest = stripped.slice(lead.length);
            out = lead + rest[0].toUpperCase() + rest.slice(1);
        }
    }
    for (const [pattern, replacement] of REPLACEMENTS) {
        out = out.replace(pattern, match => matchCase(match, replacement));
    }
    for (const [pattern, replacement] of TYPOGRAPHIC) out = out.replace(pattern, replacement);
    return out;
}

/** Plain-word pass for one finished Live Brain sentence or answer. */
export function plainLiveSpeech(text: string): string {
    if (!text || CONTROL_MESSAGE.test(text)) return text;
    // Leave fenced and inline code exactly as written.
    return text
        .split(/(```[\s\S]*?```|`[^`\n]*`)/)
        .map((part, index) => (index % 2 === 1 ? part : plainProse(part, index === 0)))
        .join('');
}
