// These rules mirror scripts/next-day/fit.py: the fitted earnings effect only holds for stories selected the same way.
export const EARNINGS = /\b(earnings|EPS|revenue|results|quarter|Q[1-4]|guidance|forecast)\b/i;
const GENERIC = new Set('inc corp corporation company co the group holdings holding ltd plc limited class common stock ordinary shares sa nv ag and of technologies technology international american global first new financial energy bancorp trust systems platforms industries services partners resources capital united national general home health motors communications'.split(' '));
const WORDS = new Set(['NOV', 'DOW', 'ANT', 'ALL', 'ARE', 'NOW', 'KEY', 'CAT', 'LOW', 'DAY', 'FOR', 'ONE', 'CAN', 'GPT', 'IPO', 'CEO', 'API', 'GDP', 'CPI', 'APG']);
const POSITIVE = /\b(beat|beats|tops|topped|surge[sd]?|soar(?:s|ed)?|jump(?:s|ed)?|rall(?:y|ies|ied)|climb(?:s|ed)?|upgrade[sd]?|raise[sd]?|record|wins?|approv(?:al|ed|es)|buyback|strong|outperform|gains?|rises?|higher|boost(?:s|ed)?|above)\b/gi;
const NEGATIVE = /\b(miss(?:es|ed)?|plunge[sd]?|sinks?|drop(?:s|ped)?|falls?|fell|slump(?:s|ed)?|slide[sd]?|tumble[sd]?|downgrade[sd]?|cuts?|probe|investigation|lawsuit|sue[sd]?|recall|tariffs?|layoffs?|default|warn(?:s|ing|ed)?|weak|antitrust|lower|loss(?:es)?|below|decline[sd]?|delay(?:s|ed)?|resign(?:s|ed)?)\b/gi;
const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const decode = (value: string) => value.replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// Ticker tags in the archive include false matches ("Q2" as QTWO, "Nov." as NOV), so the text has to name the company.
export function storyIsAbout(symbol: string, name: string | null, text: string): boolean {
  const s = literal(symbol);
  if (new RegExp(`\\$${s}\\b`).test(text) || new RegExp(`\\((?:NYSE|NASDAQ|Nasdaq)?[:\\s]*${s}\\)`).test(text)) return true;
  const token = (name ?? '').match(/[A-Za-z][A-Za-z0-9&'-]+/g)?.find((w) => w.length > 2 && !GENERIC.has(w.toLowerCase()));
  if (token && new RegExp(`\\b${literal(token.toLowerCase())}`).test(text.toLowerCase())) return true;
  return symbol.length >= 3 && !WORDS.has(symbol) && new RegExp(`\\b${s}\\b`).test(text);
}

/** 1 for a headline worded positively, -1 negatively, 0 for neither. */
export const storyTone = (title: string) => { const text = decode(title); return Math.sign((text.match(POSITIVE)?.length ?? 0) - (text.match(NEGATIVE)?.length ?? 0)); };
