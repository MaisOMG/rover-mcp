// Rover MCP — site playbooks: verified routes, widget patterns and step recipes an agent can follow.
// Served by the rover_playbook tool and as MCP prompts. Keep entries factual: every route/widget marked
// "verified" was observed live; anything else is marked "expected" and must be confirmed with rover_form_audit.

export interface Playbook { site: string; topics: Record<string, string>; overview: string }

const FIVERR_COMMON = `FIVERR — GROUND RULES (verified 2026-09-16 on a real seller account)
• Bot protection: PerimeterX/HUMAN + Cloudflare + Forter. human mode is ON by default on fiverr.com (curved mouse, think-time,
  paced typing). Keep ONE tab, 1–3 s between steps, never call rover_fingerprint_spoof, never retry a challenge in a loop.
  If rover_page shows CHALLENGE or output shows [CHALLENGE: …]: stop and ask the user to solve it in the browser window.
• Login state: rover_session status → if logged out, ask the user to log in inside the Rover Brave window (never type
  credentials you were not given; vault {{ALIAS}} placeholders only). After login: rover_session save name=fiverr.
• Username: the "Switch to Selling" header link href is /users/<username>/seller_dashboard → <username> is the seller handle.
• Buyer vs seller mode: the header link "Switch to Selling" / "Switch to Buying" toggles the mode; seller pages need seller mode.
• Safety: never publish a gig, send a message, send an offer or deliver an order unless the user asked for exactly that.
• Speed: once a page is known, batch the steps in ONE rover_script call (random 1–2.2 s pauses are automatic on fiverr.com);
  keep single tools for the parts you have not seen yet. Stealth escalation: rover_mode input=os makes the real mouse move.

ROUTES (verified)
  /users/<username>/seller_dashboard        seller home (tasks, profile strength)
  /users/<username>/manage_gigs             gig list — link "CREATE A NEW GIG"
  /users/<username>/manage_gigs/new?wizard=0&tab=general   gig wizard step 1 (Overview)
  /inbox                                    messages; /inbox/<username> opens one conversation
  /users/<username>/manage_orders           orders
  /sellers/<username>/edit                  public profile editor
  /earnings                                 earnings
  /seller/levels · /manage_contacts · /kickstart_program   (Growth & Marketing menu)
Header menus "My Business" / "Growth & Marketing" are buttons: rover_click them, then rover_extract links selector=header.`;

const FIVERR_GIG = `${FIVERR_COMMON}

CREATE A GIG — wizard tabs: 1 Overview · 2 Pricing · 3 Description & FAQ · 4 Requirements · 5 Gallery · 6 Publish
Navigation: button "Save & Continue" (bottom) moves to the next tab; button "Save" keeps a draft. Drafts persist in manage_gigs.

STEP 1 OVERVIEW (verified widgets)
  1. Title: rover_type query="Gig title" text="build a fast and secure WordPress website" — the field is a textbox with
     placeholder "do something I'm really good at"; the "I will" prefix is rendered by the page, do NOT type it. 80 chars max.
  2. Category / Subcategory / Service type are react-select dropdowns (no native <select>):
       rover_select query="Select A Category" value="Programming & Tech"
       rover_select query="Select A Subcategory" value="Website Development"   (options depend on the category)
       rover_select query="Select A Service Type" value="WordPress"            (31 options; typeahead works)
     Read-back comes from the control container and the page's live region ("option X, selected").
     "Suggested categories" links appear under the dropdowns after a title is typed — clicking one sets both levels.
  3. Gig metadata: a tab strip (WEBSITE TYPE * / WEBSITE FEATURES * / PLUGINS …) — rover_click query="WEBSITE FEATURES"
     switches tabs; each tab shows a heading like "Select the website type you support*" followed by a "Choose ..." box:
       rover_select query="Select the website type you support" value="Business"   (query = the heading text; Rover
       resolves the control that follows it). Some tabs are multi-select: repeat rover_select per option, then rover_read
       to confirm the chosen values. Required tabs are marked with *.
  4. Search tags: the tag box is a combobox with no label → rover_form_audit shows it as "(no label) (combobox)";
       rover_type id=<that id> text="wordpress" pressEnter=true   → reply says "field cleared, text now shown as a tag/chip ✓"
     Repeat per tag (max 5, letters/numbers only). ONE WORD PER TAG: Fiverr splits on spaces, so "sous titres"
     becomes the two tags "sous" and "titres". Check the chips afterwards (rover_read selector='[class*="tag"]').
  5. Checkbox "I declare that I have obtained all necessary licenses…": rover_fill_form fields={"I declare that I have obtained all necessary licenses": "true"}
  6. rover_click query="Save & Continue" expect={"url":"wizard=1","text":"DELIVERY TIME","timeoutMs":10000}.
     This waits for the Pricing step in the same call. If it times out, inspect errors/state before clicking again:
     the save may already have succeeded. Fix validation errors shown in red first.
  AS ONE SCRIPT (after rover_form_audit gave you the tag input id, here 40):
    rover_script vars={"title":"build a fast WordPress website","cat":"Programming & Tech","sub":"Website Development","svc":"WordPress","tags":"wordpress,elementor,woocommerce"}
      steps=[{"do":"type","query":"Gig title","text":"{{title}}"},
             {"do":"select","query":"Select A Category","value":"{{cat}}"},{"do":"select","query":"Select A Subcategory","value":"{{sub}}"},
             {"do":"select","query":"Select A Service Type","value":"{{svc}}"},
             {"do":"repeat","items":"{{tags}}","as":"tag","steps":[{"do":"type","id":40,"text":"{{tag}}","pressEnter":true}]},
             {"do":"fill","fields":{"I declare that I have obtained all necessary licenses":"true"}},
             {"do":"scan","mode":"changes","filter":"inputs","as":"after"}]
    then rover_click "Save & Continue" once the user confirms.

WIZARD NAVIGATION (verified): steps are gated — you can only open steps up to the furthest one completed ("Complete the
  current step before moving on"). Earlier steps are clickable in the left nav, and URL params work for reached steps:
  /users/<u>/manage_gigs/<gig-slug>/edit?wizard=0&tab=general · wizard=1&tab=pricing · wizard=2&tab=faq_description ·
  wizard=3&tab=requirements · wizard=4&tab=gallery · wizard=5&tab=publish (new gig: manage_gigs/new?wizard=0&tab=general).
  Existing drafts: manage_gigs lists them (a new seller lands on the DRAFT bucket; tabs ACTIVE / PENDING APPROVAL /
  REQUIRES MODIFICATION / DRAFT / DENIED / PAUSED above the table). rover_extract links selector=table gives each gig's /edit
  URL — rover_navigate it (clicking the title link does not navigate). Two gigs can share a title: tell them apart by the URL
  slug. The row actions Pause / Activate / Delete are JS links (href "#") that CHANGE ACCOUNT DATA — never click them
  unless the user asked for exactly that.

STEP 2 PRICING (verified): toggle "Offer packages"; a table with columns BASIC / STANDARD / PREMIUM. Per column, in DOM order:
  textarea "Name your package" (placeholder), textarea "Describe the details of your offering", delivery custom-select
  (shows e.g. "3 DAYS DELIVERY"), feature checkboxes (Functional website, Responsive design, Content upload, E-commerce
  functionality, Payment Integration, Opt-in form, Speed optimization, Hosting setup, Social media icons…), custom-selects
  "Number of pages", "Plugins/extensions installation", "Number of products", price input "$" (number; this category enforces
  a minimum, e.g. $80). Same-named controls repeat ×3 → rover_form_audit then act by id in Basic, Standard, Premium order
  (audit lists them in that order). "Add extra services" → "Add Gig Extra" (Extra fast delivery, Additional page, …).
  Buttons: Back · Save & Continue (top: Save · Save & Preview).
  Packages start OFF: the table is greyed out behind a "Create Packages" button (or the "Offer packages" switch) — click it
  first, everything else stays disabled. The delivery, revisions and extras dropdowns are penta-design selects that render
  their options in a portal: rover_select finds nothing, so rover_click the trigger (CSS
  "td:nth-child(2|3|4) .pkg-duration-container .select-penta-design", nth-child 2 = Basic) then rover_find "2 DAYS DELIVERY"
  and click the option id. Feature checkboxes are zero-size inputs behind "label.checkbox-wrapper": click the label
  ("table.packages-pricing-factors > tbody > tr:nth-child(N) > td:nth-child(M) label.checkbox-wrapper"), never the input id.
STEP 3 DESCRIPTION & FAQ (verified): the description is a contenteditable rich-text editor (1200 chars) labelled
  "Description Briefly Describe Your Gig" → rover_type query="Description" text="…" (pasted, verified). FAQ: button "+ Add FAQ"
  (two of them: CSS "button.add-faq" is the one in the header) reveals a Question field, an Answer field (300 chars) and the
  "Add" button (CSS "button.m-l-12"); an added FAQ collapses, so the next + Add FAQ reopens empty fields and
  rover_type query="Add a Question…" / "Add an Answer…" hits them. Optional "Milestone workflow" block.
STEP 4 REQUIREMENTS (verified): two fixed Fiverr questions (industry, bigger project) + "YOUR QUESTIONS". Button
  "+ Add New Question" reveals a textarea (placeholder "Request necessary details such…") and a custom-select
  "Get it in a form of:" (Free text | Multiple choice | Attachment) → confirm with the Add button; existing questions show
  their type (FREE TEXT…). Save & Continue.
STEP 5 GALLERY (verified): three drop zones with hidden file inputs — Video (one, < 75 s, < 50 MB), Images (up to 3, first =
  Primary), Documents (up to 2 PDFs). "Browse" is ambiguous (3 buttons): rover_form_audit lists the hidden drop-zone inputs
  with ids → rover_upload id=<id> filePath=/abs/path (or query="Photo" / "Video" / "PDF"); the images input takes several
  files at once (comma-separated paths). Fiverr empties the input once the file is sent, so a video upload answers "could
  not confirm files" while it worked: check the tile on the page (it shows the file name and "Under review by our Trust &
  Safety team"), not the read-back. A declaration checkbox ("these materials were created by myself or by my team…") must
  be ticked before Save & Continue — it is the seller's own statement, so ask the user first.
  REPLACING an existing item (verified 2026-09-18): there is no replace, only delete then upload. Every tile is a
  "li.gallery-item-placeholder" whose only control is a trash icon in its own "nav > span.icon-btn"
  (svg data-track-tag="trash_bin_icon"), shown on CSS :hover. rover_hover/rover_find do NOT resolve those li elements
  (they are reported "not visible"), so drive the delete from the DOM: rover_eval
  code="document.querySelectorAll('li.gallery-item-placeholder')[N].querySelector('nav .icon-btn').click()" — React handles
  the dispatched click and a modal "Delete This File?" opens — then rover_click "Delete". Identify a tile before deleting it
  by the CSS background-image of its inner div (…/images/<transform>/gigs/<gigId>/… for image 1, gigs2/ for 2, gigs3/ for 3;
  the video tile is index 0 and uses a real <img>, the document tiles are the last two and also use <img>). A pending upload
  shows a data: URI instead, so it is safe to delete and re-upload before saving.
  ORDER is upload order and there is no drag handle in the DOM: to put a new image in slot 2 of 3, delete slots 2 and 3, then
  upload the new one and re-upload the old slot-3 file. Nothing is sent to Fiverr until Save & Continue, so this costs one
  round trip, not three.
  The PRIMARY image (slot 1) cannot be deleted while it is the only image left: the trash click is simply ignored and no
  modal opens. To change the cover, upload the new one first (it lands in slot 2), delete the old slot 1, which leaves the
  new file alone and therefore Primary, then upload the remaining images in the order you want.
  SEARCH-CARD THUMBNAIL (verified 2026-09-22 on two live gigs): when a gig has a video, the card in search results shows
  the VIDEO's poster, not the Primary image — the card <img> src is .../video-attachments/gig/videos/<id>/<name>.png. And
  that poster is the frame at the MIDPOINT of the video, not frame 0: a 15 s video built as 3 slides of 5 s produced a
  poster of slide 2 on both gigs. So the slide that must sell the gig belongs at the middle of the timeline (e.g. 9 s +
  3 s + 3 s keeps slide 1 on screen at 7.5 s while still opening on it). To change the card at all you must replace the
  video; there is no way to pick the poster, and the video slot is "one only" so it must be deleted before a new upload.
  Uploading the new video takes the drop-zone label as the query (rover_upload query="Drag & drop a Video or"): the query
  "Video" matches the site-wide "Video & Animation" nav LINK instead, which navigates away and silently discards every
  unsaved gallery change. Save & Continue before touching the video, and after a replacement the new video sits in Trust
  & Safety review, during which the gig page falls back to the Primary image.
STEP 6 PUBLISH (verified on a new seller account): page says "Your service was created" and, until identity verification
  (and Form W-9 where required) is done, "You aren't visible to clients yet" with buttons Back / Go to dashboard. Only click a
  Publish button when the user explicitly asked to publish.`;

const FIVERR_INBOX = `${FIVERR_COMMON}

INBOX / MESSAGES (verified 2026-09-16)
  1. rover_navigate url=https://www.fiverr.com/inbox → rover_page. Opening a conversation navigates to /inbox/<buyer_username>.
  2. Conversations are buttons named "Avatar <name> <last message snippet>" (rover_scan filter=clickable); "Me:" prefixes
     your own last message. A filter button "All messages" (custom dropdown) sits above the list. Each row CONTAINS nested
     "Avatar" and "Star" buttons (Star = favourite toggle, Avatar = contact panel): open a conversation with
     rover_click query="<buyer name>" (Rover clicks the row's own text, away from the nested buttons) and confirm the reply
     shows [NAVIGATED] to /inbox/<username>; if not, rover_find "<name>" and click the row id again.
  3. Messages are buttons "<initial> <name> <role> <date, time> <text> Actions" — rover_read gives the whole thread; rover_extract
     links/list for attachments. Tabs "Messages" / "Saved" above the thread.
  4. Reply: the composer is a textarea "Type a message..." (id send-message-text-area, rover_form_audit lists it) →
     rover_type query="Type a message" text="…" (long messages are pasted, not hand-typed) → attachments: rover_click
     query="attachments" opens the native file chooser, so prefer rover_upload query="attachments" filePath=… →
     button "Send" is disabled until text is present; rover_click query="Send" ONLY if the user asked to send.
  5. As ONE script: rover_script steps=[{"do":"navigate","url":"https://www.fiverr.com/inbox"},{"do":"click","query":"Avatar {{buyer}}"},
     {"do":"read","as":"thread"},{"do":"type","query":"Type a message","text":"{{reply}}"},{"do":"assert","if":{"not":{"text":"Send"}},"optional":true}]
     then rover_click "Send" after the user confirms the reply text.
  6. Wait for a reply: rover_watch text="<buyer name>" or rover_watch changes=true (polls every 3–5 s, minutes-long).
  Pitfalls: the header "Messages" button opens a mini panel, not the inbox page; the search box "What service are you looking
  for today?" is the marketplace search, not the inbox filter.`;

const FIVERR_OFFERS = `${FIVERR_COMMON}

BRIEFS / CUSTOM OFFERS (expected — confirm live)
  • Project briefs arrive in the inbox and under the seller dashboard tasks ("Today's agenda"). Open the brief → button
    "Create an offer"/"Send offer" opens a modal (role=dialog): description textarea, price, delivery time (custom select),
    revisions, extras checkboxes. Fill with rover_fill_form using rover_form_audit labels; the modal traps focus, Escape closes.
  • From a conversation: button "Create an offer" in the composer toolbar → pick a gig → same modal.
  • Never click the final "Send offer" unless the user asked for that exact offer (price + delivery + revisions).

ORDERS (expected)
  /users/<username>/manage_orders → table/list with status filters (Active, Late, Delivered, Completed, Cancelled).
  Open an order → "Deliver now" opens a modal with a file drop zone (rover_upload) + message → "Deliver Work".
  "Request extension" / "Resolution center" open dialogs (confirm/prompt) → rover_alert check → accept|dismiss.`;

const CRYPTO_COMMON = `CRYPTO LISTING SITES — GROUND RULES (verified 2026-09-16)
• coingecko.com loads normally over CDP (no challenge). The coin/token listing request lives behind a login:
  https://www.coingecko.com/request-form redirects to /account/sign_in ("Continue with Google / Apple / email"). Ask the user to
  log in inside the Rover window (never type their credentials unless they are in the vault), then rover_session save name=coingecko.
  After login: rover_navigate the request form → rover_form_audit (expect many fields: project name, symbol, contract address per
  chain, website, block explorer, socials, logo upload…) → rover_fill_form with the audit labels → review with the user → submit only
  when they say so. Requests are reviewed manually by CoinGecko; duplicates get rejected, so never re-submit blindly.
• etherscan.io: /verifyContract (public) and /tokenupdate (login) sit behind a Cloudflare MANAGED CHALLENGE. It is INTERMITTENT:
  sometimes a JS-only check that passes by itself (then a cf_clearance cookie valid for months is stored in the Rover profile and
  every later visit works), sometimes an interactive Turnstile box that does NOT render under a CDP-attached browser (challenge
  script → HTTP 403, page stuck on "Un instant… / Just a moment…"; measured with playwright-core, patchright and a fresh profile).
  Rover reports it as [CHALLENGE: cloudflare]. Never retry in a loop: wait 10–30 min and rover_navigate again (or rover_watch
  text="Compiler" for a few minutes); once cleared, rover_session save name=etherscan. If it never clears, hand the user the values
  to paste, or use Etherscan's API (etherscan.io/apis, "verifysourcecode").
  VERIFY CONTRACT FORM (verified 2026-09-17, rover_form_audit): "Please enter the Contract Address you would like to verify" (search
  input, placeholder 0x…) · "Please select Compiler Type" (native select: Solidity (Single file) | Solidity (Multi-Part files) |
  Solidity (Standard-Json-Input) | Vyper (Single File) | Vyper-Json | Cross-chain Similar Match) · "Please select Compiler Version"
  (native select, ~1850 options, enabled after the type is chosen; checkbox "Uncheck to show all nightly commits") · "Please select
  Open Source License Type" (native select, 15 options) · checkbox "I agree to the terms of service" · button "Continue" → step 2
  (source code textarea / JSON input, optimization, constructor arguments, libraries) → "Verify and Publish". Use rover_fill_form
  with those labels; a fake address is rejected server-side, so only proceed with the user's real contract.
• coinmarketcap.com, dexscreener.com, dextools.io: check rover_page for a challenge first; treat their listing/update forms like
  CoinGecko's (login, audit, fill, confirm with the user before submitting).
• Never submit a listing/verification form without the user's explicit go: these are one-shot, reviewed submissions.`;

export const PLAYBOOKS: Record<string, Playbook> = {
  fiverr: {
    site: "fiverr.com",
    overview: FIVERR_COMMON,
    topics: { gig: FIVERR_GIG, inbox: FIVERR_INBOX, offers: FIVERR_OFFERS, orders: FIVERR_OFFERS },
  },
  crypto: {
    site: "coingecko.com / etherscan.io / coinmarketcap.com",
    overview: CRYPTO_COMMON,
    topics: { coingecko: CRYPTO_COMMON, etherscan: CRYPTO_COMMON, listing: CRYPTO_COMMON },
  },
};

/** Text returned by rover_playbook. Unknown site/topic → the list of available ones. */
export function getPlaybook(site?: string, topic?: string): string {
  let key = (site || "").toLowerCase().replace(/^www\./, "").replace(/\.(com|io)$/, "").trim();
  if (/coingecko|etherscan|coinmarketcap|dexscreener|dextools|listing/.test(key)) key = "crypto";
  const pb = PLAYBOOKS[key];
  if (!pb) {
    const sites = Object.entries(PLAYBOOKS).map(([k, v]) => `${k} (${Object.keys(v.topics).join(", ")})`).join("; ");
    return `No playbook for "${site || ""}". Available: ${sites}. For other sites use the generic recipe: rover_page → rover_form_audit → rover_fill_form → rover_scan (mode: changes).`;
  }
  const t = (topic || "").toLowerCase().trim();
  if (!t || t === "overview" || t === "all") return `${pb.overview}\n\nTopics: ${Object.keys(pb.topics).join(", ")} — call rover_playbook site=${key} topic=<name> for the step recipe.`;
  const text = pb.topics[t];
  if (!text) return `Unknown topic "${topic}" for ${key}. Topics: ${Object.keys(pb.topics).join(", ")}.\n\n${pb.overview}`;
  return text;
}
