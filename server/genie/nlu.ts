import { ALLERGEN_WORDS, canonicalAllergens, isKnownAllergenWord } from "../domain/allergens.js";

/** What a message asks for, as far as patterns can tell. Used by the rules engine and by the confirmation gate. */
export interface Slots {
  dish?: string;
  cuisine?: string;
  restaurant?: string;
  quantity?: number;
  maxPrice?: number;
  maxEta?: number;
  minSpice?: number;
  maxSpice?: number;
  lessSpicy?: boolean;
  avoid?: string[];
  veg?: boolean;
  dietMentioned?: boolean;
  sort?: "price" | "eta" | "rating";
}

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, couple: 2, dozen: 12 };
const NUM = `\\d{1,2}|${Object.keys(NUMBER_WORDS).join("|")}`;
export const toNumber = (s: string) => NUMBER_WORDS[s.toLowerCase()] ?? Number(s);

// ---- Confirmation -------------------------------------------------------------------------------

const YES = /\b(ye+s+|yeah|yep|yup|ya|sure|ok|okay|confirm(ed)?|go ahead|do it|place (it|(the|my) order)|order it|proceed|sounds good|perfect|absolutely|haan?|haa|haanji|ji|theek( hai)?|thik( hai)?|kar ?do|bilkul|done)\b|👍|✅|हाँ|हां/iu;
const NOT_A_PLAIN_YES = /\b(no|not|don'?t|nahi+n?|mat|but|instead|change|swap|replace|remove|add|make|cancel|wait|without|less|more|if|how|what|why|when|which|where|kya|kitna|lekin|hatao?)\b|\?|\d/i;

/**
 * The gate in agent.ts lets place_order through only when this returns true for the user's own message.
 * It is strict on purpose: "yes but make it two" is an edit, and a wrong "no" only costs one more question.
 */
export const isYes = (text: string) => text.trim().split(/\s+/).length <= 10 && YES.test(text) && !NOT_A_PLAIN_YES.test(text);
export const isNo = (text: string) => text.trim().split(/\s+/).length <= 5 && /^\s*(no|nah|nope|nahi+n?|stop|don'?t|cancel( it)?|mat|not now|leave it|rehne do)\b/i.test(text);

// ---- Hinglish -----------------------------------------------------------------------------------

const HINGLISH = /\b(kuch|mujhe|chahiye|teekh[ai]|tikh[ai]|meetha|sasta|bhook|khana|mangwa|manga|bhej|karo?|kar ?do|se kam|ke andar|bina|haan|nahi+n?|mere|mera|aur|hai|wala|wali|hata|kahan|liye|accha|achha|jaldi|theek)\b/i;
export const isHinglish = (t: string) => HINGLISH.test(t);

export function fromHinglish(text: string): string {
  if (!isHinglish(text)) return text;
  const rules: [RegExp, string][] = [
    // Hindi puts the "no" after the thing: "dairy nahi" is "no dairy". Only allergen words, so "kuch nahi" stays a no.
    [new RegExp(`\\b(${ALLERGEN_WORDS.map((w) => `${w}s?`).join("|")})\\s+(?:bilkul\\s+)?(?:nahi+n?|mat)\\b(?:\\s+(?:chahiye|dalna|daalna|dalo|daalo))?`, "gi"), "without $1"],
    // "2 kar do" changes a quantity. It must run before "kar do" turns into "order".
    [/\b(\d{1,2}|ek|do|teen|chaa?r|paa?nch)\s+(?:kar\s*do|kardo|karo|kar dijiye)\b/gi, "make it $1"], [/\blekin\b/gi, "but"],
    [/(\d+)\s*(?:minutes?|mins?)\s*(?:mein|me|ke andar|tak|se kam)/gi, "in $1 minutes"],
    [/(\d+)\s*(?:rupaye|rupees|rs\.?|ka|₹)?\s*(?:se kam|ke andar|ke neeche|tak)/gi, "under $1"],
    [/(\w+)\s+ke bina/gi, "without $1"], [/\bbina\s+(\w+)(\s+ke)?/gi, "without $1"],
    [/\b(kam|thoda kam)\s+(teekh[ai]|tikh[ai]|spicy)/gi, "less spicy"], [/\b(teekh[ai]|tikh[ai]|chatpat[ai])\b/gi, "spicy"],
    [/\b(meetha|mithai)\b/gi, "dessert"], [/\bsasta\b/gi, "cheap"], [/\bjaldi\b/gi, "quick"], [/\bbhook\b.*?\b(hai|lagi)\b/gi, "hungry"],
    [/\b(hamesha wala|wahi wala|roz wala|wahi)\b/gi, "usual"], [/\bek aur\b/gi, "one more"], [/\bkahan\b/gi, "where is"], [/\bhata( ?do|o)?\b/gi, "remove"],
    [/\b(mangwa|manga|bhej|de|dila|khila|laga|kar)\s*(do|dena|dijiye|o)\b/gi, "order"], [/\b(chahiye|mangwao|mangao|bhejo|karo)\b/gi, "order"],
    [/\bkuch\b/gi, "something"], [/\b(ac+h+a|badhiya|mast)\b/gi, "nice"], [/\bkhana\b/gi, "food"], [/\bmera\b/gi, "my"], [/\baur\b/gi, "and"], [/\bnahi+n?\b/gi, "no"],
    [/\bek\b/gi, "1"], [/\bdo\b/gi, "2"], [/\bteen\b/gi, "3"], [/\bchaa?r\b/gi, "4"], [/\bpaa?nch\b/gi, "5"],
    [/\b(mujhe|mere|liye|bhai|yaar|hai|ho|na|ji|ko|ka|ki|ke|se|wala|wali|zara|mein)\b/gi, " "],
  ];
  return rules.reduce((t, [re, to]) => t.replace(re, to), text).replace(/\s+/g, " ").trim();
}

// ---- Slots --------------------------------------------------------------------------------------

const STOP = new Set(
  ("i im i'm am a an the some any me my we us our you your it its is are be was that this these those them they to for of in on at from with and or so just really very please pls kindly hey hi hello " +
    "want wanna need order orders ordering get got give send bring have having eat eating like love would could can will shall should lets let's let do does did thanks thank " +
    "something anything food foods meal meals dish dishes item items restaurant restaurants place hungry starving craving fancy feel feeling " +
    "nice good great best tasty yummy delicious decent top rated highly whatever they recommend recommended suggest suggestion suggestions surprise show find search look looking list options option " +
    "arrive arrives arriving deliver delivered delivery reach reaches time soon now today tonight tomorrow asap budget rupees rs inr price total max maximum about around " +
    "breakfast lunch dinner snack snacks brunch evening morning night office team friends friend family party people person home everyone all " +
    "but so then since because though however ignore my actually right also too another more add extra plate plates portion portions serving servings allergic allergy allergies free only strictly pure make kind type maybe if possible not no without which what where how much there here up one what's").split(" "),
);
const CUISINES: [RegExp, string][] = [
  [/\bsouth[- ]indian\b/i, "South Indian"], [/\b(north[- ]indian|punjabi|mughlai)\b/i, "North Indian"], [/\b(indo[- ])?chinese\b/i, "Chinese"],
  [/\bstreet[- ]food\b/i, "Street Food"], [/\b(healthy|light|diet food|low[- ]cal\w*)\b/i, "Healthy"], [/\bsea ?food\b/i, "Seafood"], [/\b(desserts?|sweets?|sweet dish)\b/i, "Desserts"],
];

export function parseSlots(raw: string): Slots {
  const s: Slots = {};
  let t = ` ${fromHinglish(raw).replace(/[’]/g, "'")} `;
  const take = (re: RegExp, use: (m: RegExpExecArray) => void) => {
    const m = re.exec(t);
    if (!m) return false;
    use(m);
    t = t.replace(m[0], " ");
    return true;
  };

  // Restaurant names end in a number ("Dosa Junction 7"), so they go first, before quantities.
  take(/\b(?:from|at)\s+(?:the\s+)?([A-Z][\w']*(?:\s+[A-Z][\w']*)*(?:\s+\d{1,3})?)(?=\s|[,.!?])/, (m) => (s.restaurant = m[1]!.replace(/'s$/, ""))) ||
    take(/\b(?:from\s+)?((?:chaat|dosa|royal|tadka|sweet|dragon|tiffin|desi|spice|urban|masala|green|biryani|grill|coastal)\s+(?:hub|express|point|corner|junction|house|cafe|darbar|kitchen|co)\s+\d{1,3})\b/i, (m) => (s.restaurant = m[1]!));

  take(/\b(?:in|within|under|less than|max)?\s*(\d{1,3})\s*[- ]?min(?:ute)?s?\b/i, (m) => (s.maxEta = Number(m[1]))) ||
    take(/\b(?:in|within)?\s*half an hour\b/i, () => (s.maxEta = 30)) || take(/\b(?:in|within) an hour\b/i, () => (s.maxEta = 60));
  take(/\b(?:under|below|less than|within|max(?:imum)?|up ?to|at most|not more than|around|about|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})\b/i, (m) => (s.maxPrice = Number(m[1]))) ||
    take(/(?:₹|\brs\.?)\s*(\d{2,5})\b/i, (m) => (s.maxPrice = Number(m[1])));
  take(/\b(cheap(est)?|budget[- ]friendly|affordable)\b/i, () => (s.sort = "price"));
  take(/\b(quick(ly|est)?|fast(est)?|asap)\b/i, () => (s.sort = "eta"));

  if (take(/\bnon[- ]?veg(etarian)?\b/i, () => (s.veg = false))) s.dietMentioned = true;
  if (take(/\bvegan\b/i, () => ((s.veg = true), (s.avoid = ["dairy", "egg"])))) s.dietMentioned = true;
  if (take(/\b(jain|vegetarian|pure veg)\b/i, () => (s.veg = true))) s.dietMentioned = true;
  if (take(/(?<=\s)veg(?=\s+(food|meal|dish|lunch|dinner|biryani|thali|option)|\s*$)/i, () => (s.veg = true))) s.dietMentioned = true;

  const avoid = new Set(s.avoid ?? []);
  const words = [...ALLERGEN_WORDS].map((w) => `${w}s?`).join("|");
  while (take(new RegExp(`\\b(${words})[- ]free\\b`, "i"), (m) => canonicalAllergens([m[1]!]).forEach((a) => avoid.add(a))));
  while (
    take(/\b(?:(?:i'?m |i am )?(?:severely |very )?allergic to|no|without|avoid|free (?:of|from)|(?:can't|cannot|don't) (?:have|eat))\s+(?:any\s+)?([a-z][a-z ,&-]*?)(?=\s+(?:please|that|which|under|below|in|within|for|i|im|i'm|with|but|arriv\w*|from|chahiye|order)\b|[.!?;]|\s*$)/i, (m) => {
      for (const part of m[1]!.split(/,|&|\band\b|\bor\b/)) {
        const p = part.trim().replace(/^(any|no)\s+/, "");
        const known = p.split(" ").find(isKnownAllergenWord);
        if (isKnownAllergenWord(p)) canonicalAllergens([p]).forEach((a) => avoid.add(a));
        else if (known) canonicalAllergens([known]).forEach((a) => avoid.add(a));
        else if (/^(too |very )?spic[ey]+$|^chill?i(es)?$/i.test(p)) s.maxSpice = 1;
        else if (p && p.split(" ").length <= 2) canonicalAllergens([p]).forEach((a) => avoid.add(a));
      }
    })
  );
  if (avoid.size) s.avoid = [...avoid];

  // "not to spicy" is a common typo of "not too spicy"; reading it as "spicy" would invert the request.
  take(/\b(less|not (?:so|too|to|that|very)|lower)[- ]?(?:spicy|spice|hot)\b/i, () => (s.lessSpicy = true)) ||
    take(/\b(mild|non[- ]spicy|not spicy|no spice)\b/i, () => (s.maxSpice = 1)) ||
    take(/\b(very |really |extra |super )?(spicy|fiery)\b/i, () => (s.minSpice = 4));

  for (const [re, cuisine] of CUISINES) if (!s.cuisine) take(re, () => (s.cuisine = cuisine));

  take(new RegExp(`\\bfor (?:the )?(${NUM})(?: of us| people| persons?)?\\b`, "i"), (m) => (s.quantity = toNumber(m[1]!))) ||
    take(new RegExp(`\\b(?:a )?(${NUM})\\s*(?:x|plates? of|portions? of|servings? of|orders? of|of)?\\b`, "i"), (m) => (s.quantity = toNumber(m[1]!)));

  const rest = t.toLowerCase().replace(/[^a-z' -]+/g, " ").split(/[\s-]+/).filter((w) => w.length > 1 && !STOP.has(w));
  if (rest.length) s.dish = [...new Set(rest)].slice(0, 5).join(" ");
  return s;
}

/** Ask or act: act as soon as the user gave one thing that narrows the choice, otherwise ask one question. */
export const isSpecific = (s: Slots) =>
  Boolean(s.dish || s.cuisine || s.restaurant || s.maxPrice || s.maxEta || s.minSpice != null || s.maxSpice != null || s.lessSpicy || s.avoid?.length || s.sort || s.dietMentioned);
