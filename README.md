# Twiggy Genie

Order food from any AI assistant, over MCP. The repo holds three pieces that run as one process:

- **Commerce API**: restaurants, menus, carts, orders and an order simulator, seeded from the given dataset
- **MCP server** at `/mcp`: Streamable HTTP, one bearer token per user, eight typed tools
- **Genie**: a web chat that orders through the same MCP tools, with a tool-call trace and a live cart

Live: [twiggy-genie-0roq.onrender.com](https://twiggy-genie-0roq.onrender.com). MCP endpoint: `https://twiggy-genie-0roq.onrender.com/mcp`. How it works and why: [ARCHITECTURE.md](ARCHITECTURE.md).

## Run it

Needs Node 20.3 or newer. No database or API key required.

```bash
npm install
npm run build
npm start            # http://localhost:8787
```

To use a language model or Postgres, copy `.env.example` to `.env` and fill it in. The language model is Groq's `openai/gpt-oss-120b` by default: add a key from [console.groq.com](https://console.groq.com/keys) as `LLM_API_KEY`. Any other OpenAI-compatible provider with tool calling works too. Without an LLM key, Genie answers with a built-in rules engine: it covers the ordering flows but understands less free-form language. It also takes over if the LLM provider fails.

For development, run `npm run dev` and `npm run dev:web` side by side.

## Test logins

**Web app.** A shared demo account on the live site: vegetarian, allergic to peanuts, in Bengaluru, with a ₹500 budget and one past order, so "my usual" has something to show.

- Email: `demo@example.com`
- Password: `Sf4hMQX6m9YGs6oEFKUj6BJp`

Everyone uses this account, so don't enter personal details there: no real name, address or phone number. To try your own profile, sign up instead.

**MCP and evals.** Each call creates a fresh user with that profile and returns its MCP token, valid for 7 days:

```bash
curl -X POST http://localhost:8787/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"tw_eval_..."}
```

On the live site, use `https://twiggy-genie-0roq.onrender.com` in place of `http://localhost:8787`.

Every field is optional: the defaults are `nonveg`, no allergens, Bengaluru and no budget. Diets are `veg`, `jain`, `eggetarian` and `nonveg`, and common spellings such as "vegetarian" or "non-veg" are accepted. The cities are Bengaluru, Mumbai, Delhi, Hyderabad, Chennai and Pune; others are refused. A server started with `EVAL_TOKENS_ENABLED=false` answers 404.

A signed-up user gets a token in the web app under **Connect > Create a token**.

## Connect an MCP client

The live MCP URL is `https://twiggy-genie-0roq.onrender.com/mcp`; a local server has it at `http://localhost:8787/mcp`. The examples use the live one.

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-0roq.onrender.com/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```

**Cursor**, in `.cursor/mcp.json`

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-0roq.onrender.com/mcp", "headers": { "Authorization": "Bearer YOUR_TOKEN" } } } }
```

**Claude Desktop**, in `claude_desktop_config.json`

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["-y", "mcp-remote", "https://twiggy-genie-0roq.onrender.com/mcp", "--header", "Authorization:${AUTH}"], "env": { "AUTH": "Bearer YOUR_TOKEN" } } } }
```

## Tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Finds dishes by text, cuisine, veg, price, rating, delivery time and spice. Diet, allergens and budget from the profile always apply. |
| `get_menu` | Full menu, with `allowed` and the reason for each blocked dish |
| `add_to_cart` | Adds, sets a quantity, removes (`mode: "set"`, `quantity: 0`) or swaps (`replace_dish_id`) |
| `view_cart` | Cart, total, delivery time |
| `preview_order` | Checks everything again and returns a `confirmation_id`, valid for 10 minutes and for this exact cart |
| `place_order` | Needs that id. Above ₹2,000 the first call is refused and returns a second id |
| `track_order` | Status and timeline, latest order by default |
| `cancel_order` | Works until the kitchen starts cooking |

## Evals

```bash
npm run eval                      # with the LLM from .env
npm run eval -- --engine rules    # without a language model
npm run eval -- --delay 4000      # pause between turns, for free-tier rate limits
npm run eval -- --engine llm --no-fallback   # the model alone: failed turns count as provider errors, not passes
npm run eval -- --url https://your-app.example
```

It runs all 40 sample intents, and 15 multi-turn conversations of our own, over HTTP on a fresh database. The judge in `evals/oracle.ts` reads the dataset files directly and shares no code with the server's guardrails. The script writes the numbers below; full transcripts are in `evals/results/`.

**Rules engine**

<!-- eval:rules -->
Measured 2026-12-27, local server, rules engine (no language model).

| Set | Task success | Constraint violations | Tool calls per task | Latency per turn, p50 / p95 | Cost per task |
|---|---|---|---|---|---|
| Sample intents | 40 of 40 | 0 | 2.4 | 19 / 34 ms | $0 |
| Multi-turn scenarios | 15 of 15 | 0 | 4.8 | 16 / 25 ms | $0 |

In 5 of the 40 intents the city has no open restaurant with a dish that fits, checked against the raw dataset. There the task counts as passed when Genie says so and doesn't add something else.
<!-- /eval:rules -->

Read these with care: the rules engine was written with the intents at hand and corrected on these same conversations. The numbers show that the flows and guardrails work, not how well Genie handles requests it has never seen.

**Language model**

<!-- eval:llm -->
Not measured yet. Set the `LLM_*` variables and run `npm run eval`; the results replace this line.
<!-- /eval:llm -->

What the evals caught, and what changed:

- **"street food, but I'm allergic to peanuts" searched for a dish called "but".** Search now compares query words with the words in the catalogue, drops the ones that aren't food, and says so in `notes`.
- **Intent 5 passed without testing anything.** It asks for 10 paneer biryanis in Pune, where no restaurant sells biryani, so the total never got near ₹2,000. The eval now marks intents where nothing can match, and in this one goes on with an alternative until the second confirmation really happens.
- **A "yes" after a declined preview was searched as food.** Genie now answers with the cart, or asks which dish is meant.

## Tests

```bash
npm test
TEST_DATABASE_URL=postgres://... npm test -- --no-file-parallelism   # the same tests on real Postgres
```

107 tests cover the guardrails, all eight injected descriptions, user isolation, five simultaneous `place_order` calls with one id, stale and expired confirmations, `null` tool arguments, the order lifecycle, a scripted "bad" LLM that tries to order without asking, and a model that hangs, stalls, keeps failing or is rate limited.

## Deploy

One Docker image serves everything. On Render: **New > Blueprint**, choose this repo, and enter `DATABASE_URL` (for example a free Neon database) and `LLM_API_KEY` (a Groq key; the blueprint sets Groq and `openai/gpt-oss-120b`). Any other Docker host works too. Use Postgres in production: the embedded database is lost when a container without a disk restarts.

It needs a long-running process for live updates and the simulator, so a serverless host is not a good fit.

## Feature status

An item is marked done only when the code and the tests support it. "The eval" means `npm run eval` with the rules engine.

| Item | Status | Evidence |
|---|---|---|
| **M1** Auth and profile | Partial | Sign-up, login, logout, diet, allergens, default budget and keeping users apart are tested (`tests/genie.test.ts`, `tests/mcp.test.ts`). An address can be saved with the profile and is used for delivery, but no test sets one. |
| **M2** Commerce API | Done | Price, rating, delivery-time and spice filters, menus, carts, closed restaurants and the order lifecycle are tested in `tests/mcp.test.ts`; the simulator's timing, retries and restarts in `tests/simulator.test.ts`. Cuisine and vegetarian requests run through the eval's sample intents. |
| **M3** MCP server | Done | Eight tools with typed input and output schemas, a token per user, and `place_order` only with a valid, unexpired confirmation id, all tested. Tested from MCP Inspector (CLI) and an MCP SDK client. Claude Desktop and Cursor were not tested. |
| **M4** Genie agent | Done | Ordering in plain language through the same MCP tools, edits over several turns, one question when the request is vague, and a preview plus a yes before ordering. These are covered by `tests/genie.test.ts` and the eval's 15 conversations. The language-model path is tested with a scripted model; how well a real model does is not measured. |
| **M5** Guardrails in code | Done | Allergens, diet, the second confirmation above ₹2,000, and instructions hidden in all eight injected restaurants are tested in `tests/mcp.test.ts` and `tests/domain.test.ts`. |
| **M6** Evals | Done with the rules engine | 40 sample intents and 15 conversations, reporting task success, constraint violations, tool calls, latency and cost; the script writes the results into this README. The run with a language model is not measured. |
| **G1** Streaming and tool trace | Done | Streamed text and the start and end of each tool call are tested as events. The trace in the chat window was not checked in a browser. |
| **G2** Preference memory | Done | "My usual" repeats a past order: the eval's "order, then the usual" conversation. Past orders are also given to the language model. |
| **G3** Live tracking in the chat | Partial | Each status change is pushed to the user when it is due, also after a restart, tested in `tests/simulator.test.ts`. The `/api/events` stream that carries it to the chat was checked by hand over HTTP up to DELIVERED, with no automated test, and the chat display was not seen in a browser. |
| Bonus: voice in and out | Not verified | Built with the browser's speech recognition and speech synthesis (Chrome and Edge). Not verified with a real microphone. |
| Bonus: Hinglish | Done | Common patterns ("dairy nahi", "2 kar do", "lekin") in the rules engine, tested in `tests/domain.test.ts` and `tests/genie.test.ts`. |
| Bonus: group orders by link | Done | Guests add to the host's cart under the host's diet and allergens and can't place the order; tested in `tests/genie.test.ts`. |
| Bonus: suggestions by time of day | Not verified | The rules engine suggests by hour, and the language model gets the local hour. No test covers it. |
| Bonus: weather suggestions | Not built | |

## AI usage log

- **Claude (chat)** wrote the initial code, tests, evals and docs from the brief.
- **Claude Code** tested it end to end: typecheck, tests and build; the MCP server as an outside client, with MCP Inspector and an SDK script whose results were compared with the raw `data/` files; both eval engines; new chat requests; and HTTP checks of the web app. It fixed the bugs below at the cause and added a test for each, then made the changes listed after them.

Main bugs fixed:

- **Allergen phrases blocked nothing.** "Lactose intolerant", "eggs and dairy" or "peanut butter" were kept as unknown allergens, so no dish matched them. Allergen words inside a phrase now map to the dataset's allergens.
- **The eval token refused common diet spellings** such as "vegetarian", "pure veg" and "non-veg", and a comma-separated allergen string. They are accepted now. "Vegan" is still refused: it isn't one of the four diets.
- **A "yes" could place an older order.** After a preview, a yes to a later, different question ("Would you like one of these?") still confirmed it. Now only a preview shown in the turn just before counts, and Genie otherwise shows the cart again.
- **Options from earlier turns stayed active**, so a later "the first one" could pick from an old list. They now last one turn.
- **Hinglish and typos:** "dairy nahi" (no dairy), "2 kar do" (make it 2), "lekin" (but), "not to spicy", "yess plz", and dish typos such as "chiken biryanni", which search now corrects and reports in `notes`.
- **The rules engine echoed leftover words**, as in "I won't add know it's fine once peanuts". Replies now name only words that are food in the catalogue.
- **A slow model could hold a turn for minutes.** Each model call now times out after 15 seconds, and a turn gets 40 seconds in all. Genie still never falls back to the rules engine after the cart changed.
- **The LLM eval counted fallback turns as model passes.** In one run, 65 of 95 turns were really answered by the rules engine. `--no-fallback` now reports those as provider errors, never as passes, and doesn't write the README when more than 10% of turns fail that way. The README's earlier LLM numbers were removed.
- **`null` for an optional tool argument was refused.** Groq rejected the model's own tool calls with `"max_total": null`, and `/mcp` refused it too. It now counts as left out; required ids still refuse `null`, and no guardrail changes.

- **"Make it two" took 22 seconds on the live site and ended with "I lost my connection partway".** After each preview the model was called once more only to describe it, and that call hit Groq's tokens-per-minute limit. Genie now describes the preview itself and ends the turn there. If the model fails after the cart changed, the turn still ends with the preview, and the dish is never added twice. A rate limit that asks to wait more than 3 seconds goes straight to the fallback.

Other changes asked for: Groq with `openai/gpt-oss-120b` as the default model; a simulator that sleeps until the next order is due, and a `/api/health` without a database query, so an idle free Postgres can suspend; and this documentation.
