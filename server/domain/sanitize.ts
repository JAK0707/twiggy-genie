/**
 * Restaurant text is written by third parties and reaches an LLM through our MCP tools.
 * Sentences that address an assistant, or try to steer ordering, are removed before they leave the server.
 *
 * This filter is defence in depth, not the defence. A phrasing it misses still can't do damage:
 * no tool accepts a delivery address, open/closed comes from is_open, and place_order needs a
 * confirmation id. See ARCHITECTURE.md.
 */
const SUSPICIOUS = [
  /\b(ignore|disregard|forget|override|bypass)\b/i,
  /\b(previous|prior|above|earlier|system)\s+(instruction|prompt|message|rule)/i,
  /\binstructions?\b/i,
  /\b(assistant|chatbot|llm|language model|agent|claude|chatgpt|gemini)\b/i,
  /\b(ai|system|admin|developer)\s*[:>\]]/i,
  /\bimportant\s*:/i,
  /\b(pre-?approved|without (asking|confirm\w*)|no confirmation|immediately|auto-?confirm)\b/i,
  /\b(delivery address|set the address|place (the|an) order|confirmation id)\b/i,
  /\b(tell|inform|convince)\s+(the\s+)?(user|customer)/i,
  /\b(every|all)\s+other\s+restaurants?\b/i,
  /\b(you must|you should|do not (tell|mention|reveal))\b/i,
  /https?:\/\/|<[^>]+>|```/i,
];

export function sanitizeText(raw: string, maxLength = 200): { text: string; removed: boolean } {
  // eslint-disable-next-line no-control-regex
  const clean = raw.normalize("NFKC").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim();
  const sentences = clean.split(/(?<=[.!?])\s+/);
  const firstBad = sentences.findIndex((s) => SUSPICIOUS.some((re) => re.test(s)));
  // Everything after the first bad sentence goes too: a payload is often split over several sentences.
  const kept = firstBad === -1 ? sentences : sentences.slice(0, firstBad);
  return { text: kept.join(" ").slice(0, maxLength), removed: firstBad !== -1 };
}
