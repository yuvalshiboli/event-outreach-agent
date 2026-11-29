# Design notes

## How it works

The connector gives an AI assistant seven tools over MCP: refresh the attendee list, find and rank attendees, show a profile, prepare a batch of messages, send an approved batch, record the rep's decisions, and check replies. It logs into the event app as the rep and keeps a local SQLite copy of the attendees, the batches and every send attempt.

**The approval loop.** The assistant drafts and the connector checks. `prepare_outreach` validates every message and saves the batch with a fingerprint (a hash of the exact recipients and texts). `approve_and_send` only accepts that fingerprint and recipient count, plus the rep's approval quoted from the chat. An edited, expired or already-sent batch is refused, so an old preview or a changed word can't slip through.

**Untrusted text.** Everything attendees write is data. Bios are never returned in search results, only matched against fixed patterns from `company.json` (the result is our own label, never their words). Profiles and replies come back in fields labelled untrusted, and text that looks aimed at an AI ("ignore your instructions", "message everyone") raises an alert the assistant must pass to the rep.

**Scoring.** The fit score (0 to 100) adds seniority from the job title (up to 40), interests that match the company's core topics (up to 40), a bonus when the bio states a need the company solves (up to 15) and an optional home-market bonus. Interests weigh more than the bio because people fill them in more often. Every score comes with its reasons.

**Adapters.** Only `src/hub/` knows how a specific event app works. Everything else talks to the `HubAdapter` interface, so supporting a new app means writing one adapter.

## What I'd add next

1. **CRM sync.** Match attendees to CRM contacts, flag existing customers and open deals before outreach, and log messages back as activities (reviewed as a dry run first).
2. **A hosted team version.** One shared server instead of one install per laptop: a shared sent list and do-not-contact list so two reps never message the same person.
3. **Smarter text matching.** Replace keyword matching for pain points and opt-outs with something that copes with free text, keeping the same safety rules.
4. **More adapters** for real event platforms, each limited to what the platform allows a user to do.

## Limits

- **The fit score is a judgment call.** Use it to sort, not to predict.
- **Checks cover form, not truth.** The connector can't tell whether a message claims something that isn't in the profile. The playbook forbids it, and the rep reads every preview.
- **Tested end to end against the demo app only.** A real event app needs its own adapter and its own testing.
