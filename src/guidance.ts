// Rover MCP — server-level instructions (sent to the client in the initialize response).
// Clients truncate long instructions: keep this under ~2,500 chars and front-load the essentials.
// Everything longer lives in rover_help (topics) and rover_playbook (sites).

export const SERVER_INSTRUCTIONS = `Rover controls a REAL Brave/Chrome profile; logins persist. Browser tools target the ACTIVE tab. Actions return target/readback/state with NAVIGATED, NEW TAB, DIALOG or CHALLENGE flags.

LOOP: rover_page for state → rover_find for a known target, or filtered rover_scan for unknown controls → act by id → use returned state. snapshot:"changes" on click/type/select/fill saves a separate scan; otherwise scan mode:"changes" only when needed. Ids are stable within a page. rover_read defaults to main content.
FORMS: rover_form_audit → rover_fill_form fields={"Label":"value","Checkbox":"true","Dropdown":"Option"} → check every ✓/✗ → fix with rover_type/rover_select id. Tags: type pressEnter:true; files: rover_upload.
FAST PATH: once the page is known, rover_script steps=[{"do":"click","query":"…"},{"do":"fill","fields":{…}},{"do":"wait","text":"Saved"}] runs everything in one call with human pauses, stops at the first failure and tells you where to resume. Keep single tools for what you have not seen yet.
WAITS: click expect:{text|selector|url} waits after one click; timeout means inspect, not retry. rover_wait for exact targets; rover_watch for minutes. Never poll rover_page.
PROTECTED SITES (Fiverr, Upwork, LinkedIn, Amazon…): human timing is automatic; never call rover_fingerprint_spoof; one tab; if [CHALLENGE] appears stop and ask the user. Stealth escalation: rover_mode input=os (real mouse/keyboard).
KNOWN SITES: rover_playbook site="fiverr" topic=gig|inbox|offers|orders BEFORE a multi-step task there.
TOOLS: if a tool is absent, rover_call tool=<name> args={...} executes it. rover_tools query=<keyword> finds tools; names=[...] loads schemas. rover_help tool=<name> or topic=scripts|jev|forms|errors gives details.
OPENJEV (CODIV_API_KEY): rover_decide classifies page text or source:image; waitFor waits on changed evidence. Script decide captures as.question for local if branches. find/click/type/select semantic:true resolves query intent. Explicit semantic calls send data to Codiv; uncertainty stops. Decisions never authorize actions; exact waits use rover_wait. Metrics scope=tokens measures traffic.
LOGIN: rover_session status → vault list → rover_fill_form with {{ALIAS}} placeholders (never echoed) → totp generate for 2FA → rover_session save. Never guess credentials.
SAFETY: do not submit payments, delete data, publish or send messages unless the user asked for exactly that. Never echo passwords, tokens or httpOnly cookies. One tool call at a time per tab.`;
