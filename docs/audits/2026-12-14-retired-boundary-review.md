# Retired boundary review — 14 December 2026

The three retired-boundary entries expired on 25 November, and the complexity
registry test failed from that date as designed. They are retained until
25 January 2027. Their deletion criteria require 30 days without requests, and
no production request-count evidence for that interval was available during
this review. The original exit metrics are unchanged.

| Entry | Current source evidence | Decision |
| --- | --- | --- |
| `isolated-browser-retired-routes` | The seven handlers are still registered and still answer `410 isolated_browser_retired`. | Retain until request evidence covers every route for 30 days with no callers. |
| `isolated-browser-retired-targets` | The agent input schema still accepts `isolated_browser` only to reject it, and saved continuations naming it are still refused. | Retain the caller and saved-state boundaries. |
| `request-bound-migrations-retired` | The migrations POST still authorizes system callers, then answers 410. | Retain until a method-specific request report shows no POST. |

This is the second review without the evidence. Before 25 January the owner
needs to either collect it (a log drain or a request counter covering 30 days)
or decide that the two-account private app can delete these handlers without it,
and record that decision.

This review inspected source only. No production access, telemetry change or
route removal was made.
