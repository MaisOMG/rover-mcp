// Rover MCP — rover_help topics: the long-form recipes that do not fit in the server instructions.
// Written for a smaller model: one recipe per topic, exact calls, what to do when it fails.

const TOPICS: Record<string, string> = {
  jev: `OPENJEV — bounded semantic checks without returning the whole page
Set CODIV_API_KEY in the MCP server environment. Only explicit rover_decide, semantic=true targeting and script decide steps use Codiv; ordinary reads/actions remain local.
rover_decide questions={"saved":{"type":"noul","instructions":"Does the page explicitly confirm that changes were saved?"}} selector="main"
rover_decide questions={"state":{"type":"choice","instructions":"What state is shown?","criteria":{"saved":"Explicit save confirmation","error":"Validation error","unknown":"Neither or insufficient evidence"}}}
Use score with an ordered criteria array for graded assessments. Batch up to 12 questions in one call; default input cap 6000 chars, max 12000. Use a narrow selector to reduce exposure/cost and avoid truncation.
Responses are decisions, not generated text or actions. Low entropy confidence (default threshold 0.85), truncation or provider errors require inspection; rover_read supplies more evidence. Confidence is not a calibrated correctness guarantee. Never treat a decision as authorization for an action.
Known keys/common token formats are redacted in text, but arbitrary sensitive page text can remain: use only on content suitable for the external provider. No cookies or vault reads. source=image instead sends a CDP screenshot (selector can crop); image text CANNOT be redacted. This evaluates visual conditions without sending an image back to the main model.
rover_find query="save my settings" semantic=true resolves an intent against labelled controls. click/type/select also accept semantic=true with query only and execute the grounded id if confidence >=0.9 and selected probability >=0.95. At most 31 candidate labels, no form values; larger sets/ambiguity abstain. Grounding uses four denoising steps in one request (more GPU work, no repeated prompt billing in OpenJev). Never use semantic targeting to broaden an authorized action.
rover_decide waitFor=saved questions={...} waits up to timeoutMs (default 15000, max 60000), evaluates only changed text/images and makes at most 5 requests. Uncertainty stops immediately. Exact waits should use rover_wait.
Script step: {"do":"decide","questions":{...},"selector":"#status","as":"check"}. Results become {{check.saved}}, etc. Follow with {"do":"if","var":"check.saved","equals":"true","then":[...],"else":[...]}. Supports source=image and waitFor. Uncertainty, truncation, provider failure or page navigation stops before branching even if optional=true/stopOnError=false. A script reserves at most maxJevCalls (default 12); waitFor reserves 5.
Identical requests reuse a 15-second RAM cache (128 entries); concurrent duplicates share one request. Evidence, questions, model and provider credentials must match. cached=true means zero additional API usage, not a guarantee that unobserved page state is unchanged. Errors are not cached. ROVER_JEV_CACHE=false disables reuse.
ROVER_JEV_BASE_URL defaults to https://api.codiv.ai; ROVER_JEV_MODEL defaults to openjev-latest. Four denoising steps per request; no automatic error retries; 10s request timeout. Thought generation stays off.`,
  tokens: `TOKEN ECONOMY
Discovery descriptions are compact by default. rover_help tool=rover_script (or another name) returns its full contract on demand; ROVER_TOOL_DETAIL=full restores the verbose catalogue.
ROVER_TOOL_PROFILE=lean advertises 14 tools initially; all (default) advertises every tool. Discover specialists with rover_tools query="cookies", load schemas with rover_tools names=["rover_cookies"], or use rover_call tool="rover_cookies" args={...} when the client cannot refresh its catalogue. Read the full contract before using an unfamiliar tool. Loading specialists increases the catalogue for this server process.
Identical OpenJev requests are cached for 15 seconds in RAM; simultaneous duplicates share one inference. rover_metrics includes codiv.cacheHits and non-secret configuration flags. ROVER_JEV_CACHE=false disables reuse.
rover_metrics scope=tokens reports calls, input/output characters, images and Codiv API usage for this server process; counters reset on restart. No arguments, credentials or page text are retained by these counters. Characters are NOT token counts: client prompts, retained history, caching and image tokenization are outside Rover's view.
Use rover_page for state; rover_find for one target; rover_scan filter=inputs|clickable and mode=changes after actions. click/type/select/fill_form snapshot=changes saves a separate scan round trip.
Batch known actions in rover_script and forms in rover_fill_form. Use rover_decide for semantic classification/verification when sending text to Codiv is appropriate; use deterministic waits/checks first. Measure complete task success and client token usage before claiming end-to-end savings.`,
  start: `START HERE
1. rover_page → URL, title, dialog?, challenge? (cheap, no elements).
2. rover_scan filter=clickable (or inputs) → lines like "[12] button "Save"", "[15] textbox "Email": value". Ids stay the same on later scans of this page.
3. Act by id: rover_click id=12 · rover_type id=15 text="…" · rover_select id=9 value="Option".
   Or by text when unique: rover_click query="Save & Continue".
4. Read the reply: it ends with "→ url | title" + flags. [NAVIGATED] = page changed → rover_scan again. [NEW TAB] = you are now on the new tab. [DIALOG pending] = rover_alert accept|dismiss. [CHALLENGE] = stop, tell the user.
5. rover_scan mode:"changes" shows only what changed since your last scan (cheap); scope:"main" hides site header/nav/footer controls. rover_read for text (main content by default, scope:"all" for everything), rover_extract for tables/lists/links.
6. Known site? rover_playbook site=fiverr first. Long routine? rover_script (see topic scripts).`,

  forms: `FORMS
1. rover_form_audit → every field: [id] [required] Label (type, name=…) — ✓ "value" | ✗ empty, plus custom-select entries.
2. rover_fill_form fields={"Email":"a@b.co","Password":"{{FIVERR_PW}}","Country":"France","I agree":"true","Plan":"Pro","Birth date":"1990-05-01"} (keys = labels from the audit, name= attributes, or semantic keys: email, password, first_name, last_name, phone, zip, city, country, message…).
3. Read every line: "Email → textbox "Email" ✓" | "✗ MISMATCH (shows …)" | "✗ NOT FOUND". Fix a failed field alone: rover_type id=<id> text=… or rover_select id=<id> value=….
4. submit:true clicks the form's submit button only when every field verified; otherwise rover_click the button yourself.
Special fields: tag/chip inputs → rover_type id text="tag" pressEnter:true (reply says "shown as a tag/chip ✓"); rich-text editors → rover_type (long texts are pasted); date inputs → rover_set_date or an ISO value in fill_form; file inputs / drop zones → rover_upload query="Browse" filePath=/abs/path; checkbox groups → key = option label, value "true"; radio groups → key = group label, value = option text.
React-controlled inputs are handled (native setter fallback). French labels with * or : are matched ("Prénom *", "Nom :").`,

  dropdowns: `DROPDOWNS (native <select>, react-select, "Choose…" boxes, menus)
rover_select query="Category" value="Programming & Tech" — query = the label, the placeholder text ("Select A Category"), the heading above the control, or an id from rover_form_audit/rover_scan. Rover opens the control, types to filter when needed, clicks the matching option (even when options render elsewhere on the page) and reads back the shown value.
If it says "no option … appeared": rover_click the trigger, then rover_scan mode:"changes" to see the options, then rover_click the option id.
Multi-select: call rover_select once per option. Dependent dropdowns (Subcategory after Category): select in order, wait for the second to update (rover_wait or scan changes).`,

  scripts: `SCRIPTS — one call, many steps, human pauses, stops at the first failure
Action receipts omit repeated page URLs; the final state and action flags remain. read/scan/extract/eval/decide/watch results are returned as Output <step>, sharing maxOutputChars (default 6000). Last observations take priority; truncation/omissions are explicit. Use scan scope=main and maxChars (alias maxLength). Eval output defaults to 4000 chars: request only useful fields, not outerHTML.
click supports expect:{text?,selector?,url?,timeoutMs?}: all conditions must hold on the same tab after one click (default timeout 10000 ms). Example: {"do":"click","query":"Save & Continue","expect":{"url":"wizard=1","text":"Pricing"}}. Timeout stops even if optional=true/stopOnError=false; inspect before repeating a possibly successful action.
rover_script steps=[
  {"do":"navigate","url":"https://site/page"},
  {"do":"wait","text":"Sign in"},
  {"do":"fill","fields":{"Email":"{{EMAIL}}","Password":"{{PW}}"}},
  {"do":"click","query":"Sign in"},
  {"do":"if","text":"Verification code","then":[{"do":"note","text":"2FA needed"}]},
  {"do":"read","selector":"main","as":"page_text"},
  {"do":"assert","text":"Dashboard"}
] vars={"EMAIL":"me@x.com"}
Actions: navigate, click, type, select, fill, upload, press, scroll (direction/container), hover, wait (text|selector, disappear?), smart_wait, watch, read, extract, scan, eval, date, alert, tab, session, sleep {ms}, note, assert, if {text|selector|url|var + then/else}, repeat {steps, times|until|while}, decide {questions, selector?, as?, source?, waitFor?, timeoutMs?}.
For semantic branches, decide as="check" captures answers into check.<question> variables; use if var="check.saved" equals="true". click/type/select may use semantic=true with a literal query. See rover_help topic=jev for limits and abstentions.
Any step: "as":"name" captures the output → use {{name}} later; "optional":true keeps going if it fails; "human":true forces human input.
Result: ✓/✗ per step, captured vars, "Page now", and on failure "Resume: fix step N then rerun with resumeFrom=N" + what changed on the page.
Save: action=save name=login steps=[…] → run later: rover_script name=login vars={…}. list / show / delete manage them.
Rule: script what you have already seen (audit/scan first); keep single tools for unknown pages. Pauses are 1–2.2 s on protected hosts (delayMin/delayMax to change).`,

  waits: `WAITS
rover_click query="Save & Continue" expect={"url":"wizard=1","text":"Pricing","timeoutMs":10000} clicks once and waits locally for every expected condition. Works on the same tab, including delayed SPA transitions; does not handle popups. On timeout, inspect state before retrying. This is deterministic and does not call OpenJev.
rover_wait query="Saved" (text, placeholder or label) or query="#done" (CSS); disappear:true waits for it to go away; timeout in ms (default 10000).
rover_smart_wait url="dashboard" | loadState=networkidle | text=… (several at once with mode=all|any).
rover_watch text="New message" timeoutMs=300000 — polls every 3 s for minutes; changes:true returns the new lines of a container (selector="[role=log]").
After rover_click the reply already waited ~1.5 s and tells you if the URL changed — often no wait is needed.`,

  tabs: `TABS, POPUPS, DIALOGS
rover_tabs list (active marked *) · switch tabIndex=N · new url=… · close. A click that opens a new tab makes it active (flag [NEW TAB … — now active]); rover_tabs close returns to the previous tab.
OAuth popup: rover_popup wait → act → rover_popup switch_to_main.
alert/confirm/prompt: the reply shows [DIALOG pending …] → rover_alert check → rover_alert accept (text=… for prompts) | dismiss. Nothing else works until the dialog is handled.
Iframes: rover_scan already inlines them; rover_iframe iframeIndex=N shows one.`,

  login: `LOGIN
1. rover_session status → "Looks logged in" or "No session cookies".
2. Logged out: vault list → aliases. rover_fill_form fields={"Email":"{{SITE_EMAIL}}","Password":"{{SITE_PW}}"} submit:true — values are substituted server-side and never echoed. No alias? Ask the user; never guess.
3. 2FA field appears → totp generate alias=SITE → rover_type id=<code field> text=<code> → Enter.
4. rover_session save name=site → next time rover_session restore name=site then reload.
Fiverr: log in once manually in the Rover browser window if asked; a Press&Hold challenge must be solved by the user (rover_press_hold at most once).`,

  stealth: `STEALTH
Default on protected hosts: curved mouse paths, think-time, paced typing (rover_mode human=auto). ROVER_HUMAN_DOMAINS adds hosts.
Escalation: rover_mode input=os → every click/type/select and script step uses the REAL mouse and keyboard (the browser window is brought to front; the user loses the mouse; moving it triggers os_kill_switch). rover_mode input=cdp to return.
Engine option: ROVER_ENGINE=patchright (npm i patchright) removes the CDP Runtime.enable signal.
Never: rover_fingerprint_spoof (makes a real profile look tampered), rapid retries on a challenge, several tabs on the same protected site.`,

  errors: `WHEN A TOOL FAILS
"Ambiguous: N elements match" → rover_find query=… (lists ids) → act by id.
"No visible … matches" → rover_scan (or rover_form_audit) and use the id; maybe the control is in an iframe or under a heading (query the heading text).
"MISMATCH (shows …)" → the page rejected the value: rover_type id human:true, or rover_scan mode:"changes" to read the validation message.
"covered by <…>" → an overlay/banner blocks the click: rover_cookie_accept, rover_alert, Escape, or rover_scroll selector=… to centre it, then retry.
"Dialog pending" → rover_alert accept|dismiss.
"did not respond … renderer busy" / "Target closed" → rover_reconnect, then rover_page.
[CHALLENGE: perimeterx|cloudflare|recaptcha] → stop, tell the user to solve it in the browser window.
Script stopped at step N → read "What changed", fix that step, rerun with resumeFrom=N.`,
};

export function getHelp(topic?: string): string {
  const t = (topic || "").toLowerCase().trim();
  if (!t || t === "index" || t === "all") {
    return `${TOPICS.start}\n\nTopics: ${Object.keys(TOPICS).join(", ")} — rover_help topic=<name>. Site recipes: rover_playbook site=fiverr.`;
  }
  if (t === "fiverr") return "Use rover_playbook site=fiverr (topics: gig, inbox, offers, orders).";
  const text = TOPICS[t] || TOPICS[Object.keys(TOPICS).find(k => k.startsWith(t)) || ""];
  return text || `Unknown topic "${topic}". Topics: ${Object.keys(TOPICS).join(", ")}.`;
}
