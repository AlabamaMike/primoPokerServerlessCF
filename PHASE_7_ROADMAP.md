# Phase 7 backend roadmap

Primo Poker is moving from controlled beta access toward public launch. Use this page to check the current milestone, find the integration guides and plan the next release.

| Phase | Milestone | Status | Reference |
| --- | --- | --- | --- |
| 7A | Launch controls and beta access | Complete | [Guide](apps/poker-server/release/phase-7a.md) · [#231](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/231) |
| 7A.1 | Frontend integration stabilization | Complete | [Guide](apps/poker-server/release/phase-7a1.md) · [#232](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/232) |
| 7B | Player analytics and beta operations | Complete | [Guide](apps/poker-server/release/phase-7b.md) · [#233](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/233) |
| 7C | Matchmaking and table liquidity | Complete | [Guide](apps/poker-server/release/phase-7c.md) · [#234](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/234) |
| 7D | Engagement and player retention | Complete | [Guide](apps/poker-server/release/phase-7d.md) · [#235](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/235) |
| 7E | Competitive rankings and seasons | Complete | [Guide](apps/poker-server/release/phase-7e.md) · [#236](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/236) |
| 7F | Public launch preparation | Complete | [Guide](apps/poker-server/release/phase-7f.md) · [#237](https://github.com/AlabamaMike/primoPokerServerlessCF/pull/237) |

## Release history

The original plan marked 7A and 7A.1 complete, 7B next and 7C through 7F planned. The table tracks subsequent backend releases. Frontend rollout is tracked separately.

[Phase 7D release verification](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/52777740937/attempts/2) passed on December 30, 2026. Worker `7cc7b92431fc` includes a private activity calendar, personal weekly goals, streaks and opt-in inbox recaps.

[Phase 7E release verification](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/52795880499) passed on December 30, 2026. Worker `a4df6b490988` adds quarterly cash and tournament rankings, opt-in visibility and private rating history. Scoring starts with the release. The next full season begins January 1, 2027 UTC.

[Phase 7F release verification](https://github.com/AlabamaMike/primoPokerServerlessCF/actions/runs/52818496504) passed on December 30, 2026. Worker `fcb515feaebb` adds an administrator launch review and addresses nine frontend observations. Staging passed 420 funded hands across two load tests and a separate 200-socket test. Phase 7 backend delivery is complete. Public rollout still requires operator review. The release preserved the existing access policy.

Update the status and link the release guide when each phase ships. Test in staging before upgrading production and verify the live release before marking a phase complete.

[Backend release documentation](apps/poker-server/release/README.md) · [Frontend integration](apps/poker-server/release/frontend.md)
