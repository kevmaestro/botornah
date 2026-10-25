# botornah.com conversion copy (branch marketing-psych-oct25)

Important: the botornah.com pages are rendered by the Cloudflare Worker `botornah`, not by this repo. This repo is only the app data the Worker syncs. The Worker source is not in git and was not found on the Mac mini. These are exact text swaps for that Worker. The line numbers come from the deployed bundle, read only on Oct 25, 2026. Nothing was deployed or changed in Cloudflare.

The after-preview screenshots show the live page with only these swaps applied in the browser:
- `before-home-desktop.png`
- `before-home-mobile.png`
- `after-preview-home-desktop.png`
- `after-preview-home-mobile.png`

| # | Where (bundle line) | Before | After | Why (principle) |
|---|---|---|---|---|
| 1 | Home `p.lede` (~1384) | Plain answers on whether ChatGPT, Claude or Gemini can handle a real task in your life, and which paid apps AI can replace. Every answer comes with the exact prompt to copy and what can go wrong. | Ask before you pay. Plain answers on whether ChatGPT, Claude or Gemini can do a real task for you, and which paid apps AI can replace, each with the exact prompt to copy and the catch to watch for. | Leads with the job to be done and loss aversion ("before you pay"), and is one sentence shorter. |
| 2 | Home, right after the `.try` "Popular" row (~1386) | (nothing) | `<p class="save-hook">Paying for apps every month? <a href="/savings">See what AI could save you</a></p>` | Mental accounting and loss aversion. Gives the savings calculator, the most concrete money hook, a path from the hero. |
| 3 | Header nav CTA `a.cta` (~1345) | Suggest a task | Ask about a task | Visitors come with a question. "Ask" fits their intent better than "Suggest", which reads like work. |

Not changed: the rotating "Can AI ...? Bot or Nah." headline, which already does the job. The task and app counts, which work as social proof. No invented numbers or testimonials.

To ship it, Kevin first points Claude to the Worker source, or approves pulling the bundle into this repo as `worker/`. Then the swaps get applied on this branch and the dry-run deploy gets checked. Kevin approves the deploy.

## Offer changes (Offer Master run, proposal for Kevin)

Full reasoning: `~/Downloads/01 LoonStack/Marketing and ads/OFFER-BOTORNAH.md`. No prices change. Items in [brackets] need Kevin's real numbers before they can ship; do not ship them with the brackets in.

| # | Where | Before | After | Why |
|---|---|---|---|---|
| 4 | `/sponsor` intro, after "No calls, no emails back and forth, no contracts." | (nothing) | `Last 30 days: [visitors] visitors and [page views] page views, from our own analytics.` | Advertisers buy reach, and the page shows none. Real numbers only |
| 5 | `/sponsor` How it works, after "If we can't accept it, you get a full refund the same day." | (nothing) | `If your placement gets fewer than [N] clicks in its 30 days, your next 30 days in the same spot are free. Clicks are counted on our own sponsored link.` | Puts the "nobody clicks" risk on us, capped at one extra term, no cash refund. Needs click counting confirmed on the live Worker |
| 6 | `/sponsor` Newsletter sponsor card | Card shown, "list today: 1 subscriber" | Hide the card until the list has [N] subscribers | Honest but unsellable, and it makes the site look small |
| 7 | `/packs` All-Access card, line under the price | All 26 packs (260 prompts), plus every pack we add later. Your download link updates automatically. | All 26 packs one by one: $325. All-Access: $49, plus every pack we add later. Your download link updates automatically. | Real comparison: $325 is the sum of the 26 live pack prices (recheck if a pack price changes) |
| 8 | `/packs` (under the pack grid) and `/refunds` Prompt packs section, after "we don't refund packs for a change of mind." | (nothing) | `If a prompt in your pack doesn't do the job it says, email us the task and we'll send a rewritten prompt. One rewrite per prompt.` | Answers "what if it doesn't fit my case" while sales stay final |
