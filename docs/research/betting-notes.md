# Betting research notes

What we have checked, with the evidence, so later slips and features start from
it. Last updated 30 December 2026.

## Rules for building a slip

1. **Every pick should be more likely than not.** A pick can look good value and
   still lose most of the time. A slip built for value alone backed Under 2.5 in
   Coventry v Chelsea at about 40%, which nobody would call a sensible pick.
   Use 55% or better unless the user asks for something riskier.
2. **Check it against recent results.** Not to find an edge (see the NBA test),
   but to catch picks that look wrong, such as unders in open games.
3. **Compare two bookmakers.** Use the lower of the two chances.
4. **Do not reuse a match across codes.** One result should not sink both.
5. **Fewer legs cost less.** The book takes its cut on every leg.
6. **Say what it costs.** For the same total odds, likelier picks mean more legs,
   so the whole slip is usually no more likely to win, and often less.

## Tests on this season's results

Prices are DraftKings, from ESPN. "Implied" is the price with the margin removed.

**NBA, 334 games:** picking sides by season and last-10 scoring went 150-182 on
totals and 177-157 on spreads. It missed by more than the bookmaker's own line
did, so it has no use as a signal. Overtime was played in 18 of 458 games.

**Football, 1,548 matches in 11 competitions, 8 August to 25 December:**

| Group                                  | Matches | Draws | Implied | Return per 100 |
| -------------------------------------- | ------- | ----- | ------- | -------------- |
| All                                    | 1,548   | 26.6% | 24.9%   | 99.5           |
| Even teams (win prices within 0.4)     | 217     | 32.3% | 27.7%   | 109.6          |
| Goal line 2.5, under the favourite     | 356     | 33.1% | 28.5%   | 110.9          |
| Close teams and under not the outsider | 116     | 34.5% | 29.2%   | 111.9          |
| Goal line 3 or more                    | 313     | 19.8% | 20.0%   | 89.8           |

Draws did better than their price in close, low-scoring games. The groups are
small and were compared after the fact, so this is a lead to keep testing, not a
proven edge. Even at 34.5%, six draws in a row is about 1 in 590.

Teams priced at 55-65% won 62.0% (271 cases) and at 65% or more won 81.4% (167).
Teams priced at 45-55% won only 44.9% (472).

## Learning from lost picks

`web/lessons.js` asks one question of every lost pick: was there a warning
before kickoff? A sign counts as learned only when picks with it land clearly
less often than their price said, counting winners too. Each sign starts from
five seasons of results and our own record takes over as it grows.

Tested on 38,733 matches in 22 leagues, 2021 to 2026 (football-data.co.uk
average prices, margin removed in proportion). "Gap" is how often the picks
landed against what their price said, in points.

| Picks                                       | Bets   | Gap  | Back per 100 | Sure? |
| ------------------------------------------- | ------ | ---- | ------------ | ----- |
| Odds rose 5% or more by kickoff (50%+ pick) | 7,136  | -4.8 | 86           | Yes   |
| Team to win priced under 30%                | 27,255 | -1.8 | 84           | Yes   |
| Draw when one side is 60% or more           | 6,524  | -1.2 | 88           | Not quite |
| Draw when over 2.5 is 50% or more           | 19,433 | -0.1 | 93           | No gap |
| Away team to win, 55% or more               | 2,377  | +4.3 | 101          | Fine  |
| Team to win, 55% or more, in worse form     | 910    | +1.9 | 97           | Fine  |

- The first two held in each of the five seasons on their own.
- Our own away picks lost far more than they should have in December 2026 (55%
  won, 69% expected, 33 matches). The five seasons say that was luck, so it is
  not learned.
- The odds at kickoff already include why they rose. The use of the first sign is
  to drop the pick before betting, not to bet the other side.
- Removing the margin in proportion makes favourites look slightly too unlikely
  and long shots slightly too likely, so part of the long-shot gap is the method.
  The money back per 100 does not depend on it.

**29 December 2026.** Six first-half draws won together at 53.86. Over the five
seasons a first half is level 47.5% of the time in close, low-scoring games
(under 2.5 at 55% or more, favourite under 45%) against 31.6% in open games with
a big favourite. Six in six was still about a 1 in 60 to 70 result.

## Finding draws

Tested on 38,733 matches in 22 leagues, 2021 to 2026 (football-data.co.uk).

- **The bookmaker's draw price is the best guide,** and it is right on average at
  every level. The five likeliest a day by price drew 32% of the time against
  31% expected.
- **Recent draws add nothing.** Picking the teams with the most draws lately hit
  26-27%, which is worse than going by price. A team's or league's draw rate did
  not help either once the price was known.
- So the lead in the table above did not hold on the larger set: close,
  low-scoring games draw more often, and the price already says so.
- The likeliest draws are mostly in small leagues: Egypt, Iraq, Algeria, Tanzania
  and Gambia. The finder reads all of them and shows recent results only as
  background.
- Five likely draws together land about 1 time in 330.

**Sources.** FotMob's terms forbid automated use, SofaScore refuses it, and
Flashscore's robots file rules out its results pages, so none is used. Results
come from SportyBet's own results list, which covers every league it sells.

## NBA

Recent form has no use (see above). Each pick is priced by SportyBet and
DraftKings, the lower chance counts, and players listed out are shown.

## Both teams to receive a card, and the first five minutes

Checked by hand on 29 December 2026, 30 matches in ten leagues.

- **SportyBet sells neither.** It used to sell both teams carded. It still
  prices each team to get one card (markets 900304 and 900305), so the chance
  of both can be worked out: 67% to 86% in the matches it covers, mostly the
  Premier League and Championship.
- **Bet9ja sells both.** "Both teams least Cards", pick 1, paid 1.12 to 1.30.
  Tottenham v Brighton paid 1.12 where a fair price was about 1.20.
- **A first-five-minutes draw is worth nothing at Bet9ja.** "1X2 - 5 Minutes"
  paid 1.00 to 1.04 on the draw, and often was not offered. In 1,723 matches
  this season (11 leagues, goal times from ESPN) the teams were level after five
  minutes 89.4% of the time, so a fair price is 1.12. Ten such picks at 1.02 pay
  1.22 and win about one time in three. Ten minutes is no better: level 78.1% of
  the time, fair price 1.28, and Bet9ja paid 1.04 to 1.19.
- **No automation there.** Bet9ja's terms forbid software that copies its odds
  or fixtures and let it void bets and close accounts. GOKAbet's forbid bots,
  automated software and AI tools. Slips on either are made by hand.

## 3 goals in a row: No

SportyBet markets 60020 (any team), 60021 (home) and 60022 (away). It loses when
one side scores three times without the other scoring in between, so 3-1 can
still win.

**How we play it**

- Any-team No is the default. It pays about 1.20 a game against about 1.05 for
  one team, and lands about 80% of the time against about 93%.
- Leave out two big attacking clubs meeting (Liverpool v Chelsea, PSG v Bayern).
- A big club that is struggling to score is a risk worth taking.
- Two smaller clubs meeting in La Liga or Serie A suit it.
- Use the one-team No when the news points one way, for example when a side has
  several defenders or its goalkeeper out.
- Check team news for every game before making the code.
- Prefer low-scoring games. On 28 and 29 December, picks with under 2.5 at 55% or
  more won 16 of 18, the rest 27 of 40, a little below their price. When neither
  side scored three, the bet won 44 of 44. A small sample, and the price already
  knows most of it.
- Fewer games: 20 picks at 30 to 50 odds in place of 50 at thousands.

**Checked on 2026-27 league matches to 28 December, using the order of goals**

| League         | All matches    | Two smaller clubs | One big club | Two big clubs |
| -------------- | -------------- | ----------------- | ------------ | ------------- |
| La Liga        | 83 of 112 74%  | 60 of 73 82%      | 21 of 36 58% | 2 of 3        |
| Serie A        | 116 of 160 73% | 61 of 77 79%      | 45 of 70 64% | 10 of 13      |
| Premier League | 135 of 170 79% | 65 of 82 79%      | 59 of 74 80% | 11 of 14      |
| Bundesliga     | 81 of 126 64%  | 51 of 75 68%      | 26 of 46 57% | 4 of 5        |
| Ligue 1        | 47 of 71 66%   | 30 of 48 63%      | 16 of 22 73% | 1 of 1        |

Championship 80% (220 of 276), League One 79% (193 of 244), League Two 81%
(203 of 250).

- The small-club rule holds in Spain and Italy. It does not hold in England,
  Germany or France, so it is not applied there.
- There are too few games between two big clubs to test the first rule. Leaving
  them out is a judgement about open games, not a measured edge.
- SportyBet's price already covers much of this. The rules pick better games;
  they do not make the market profitable on their own. It keeps about 3% a pick.
- Big clubs were chosen by hand in the table and in `web/streak.js`.

## Moore Tips (@officialmoore7, t.me/s/mooretips)

- No published explanation of the method was found. What follows is read from
  the codes and posts themselves.
- Five Bet9ja codes from 25-26 December could still be opened: 27 legs, all
  full-time draws. Bet9ja drops codes once matches are over.
- Apart from one match showing 9.00, prices were 2.44 to 3.00. Posted slip odds
  from other days work out at about 2.7 to 3.2 a leg.
- Leagues were mostly small: Iraq, Morocco, Senegal, Mali, Ethiopia, Tunisia,
  Congo. Low draw prices point to close games with few goals expected.
- Several codes are posted most days, usually 5 to 8 draws each, with some
  matches repeated across codes.
- The Telegram channel has 110 posts about draws from 26 March to 26 December
  and announces two 6/6 wins (23 October and 25 December). Losing slips are not
  tallied there, so the win rate is unknown. Wins on X only are not counted.
- Many posts carry bookmaker sign-up links.
- Two codes from 28 December were checked: 3 of the 8 games with a result drew,
  about what the prices expect, and both codes lost. Two results were not found.
- Of 122 games on Bet9ja checked against SportyBet, the converter now carries 121.

**What to reuse:** the type of match (close teams, low goal line, draw at about
2.4 to 3.2). **What not to copy:** treating a 6/6 as proof the method pays.

## SportyClaw AI (sportyclawai.site, @sportyclaw_ai)

A chat and Telegram betting assistant. Its claims are its own; no independent
record of its picks was found. Prices seen: free (2 requests), 200 naira a day
to edit codes, 2,000 naira a day for researched picks.

| It offers                                | Here                                                      |
| ---------------------------------------- | --------------------------------------------------------- |
| Edit, trim, split and combine codes      | Yes                                                       |
| Trim by removing the riskiest games      | Yes                                                       |
| Convert codes between 20+ bookmakers     | Partly: reads SportyBet and Bet9ja, writes SportyBet only |
| Book a league and market in one sentence | Partly, through Ask                                       |
| Pick chances on a slip                   | Yes, and settled results are published                    |
| "8+ of the last 10" streak lists         | No. Streaks picked after the fact mislead unless tested   |

## Ideas not built

- Read Bet9ja codes in Tipsters, so a Bet9ja tipster gets a fair record.
- Making Bet9ja codes. They can be read, but not created.
