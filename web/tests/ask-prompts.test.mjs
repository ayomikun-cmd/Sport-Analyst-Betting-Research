import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  analyseBooks,
  askCodeIn,
  askOddsTarget,
  parseAskConvert,
  parseAskTipster,
  parseAskTrimRequest,
} from '../worker.js';

test('bookmaker margin is one per book, not one per outcome', () => {
  // 1/2.1 + 1/3.4 + 1/3.6 = 1.0481 -> 4.81% margin.
  const result = analyseBooks([{ book: 'A', home: 2.1, draw: 3.4, away: 3.6 }], true);
  assert.ok(Math.abs(result.averageMargin - 0.0481) < 0.0005, String(result.averageMargin));
  const two = analyseBooks([
    { book: 'A', home: 2.1, draw: 3.4, away: 3.6 },
    { book: 'B', home: 2.0, draw: 3.3, away: 3.9 },
  ], true);
  const marginB = 1 / 2.0 + 1 / 3.3 + 1 / 3.9 - 1;
  assert.ok(Math.abs(two.averageMargin - (0.0481 + marginB) / 2) < 0.0005);
});

test('odds targets survive common spellings', () => {
  assert.equal(askOddsTarget('give me 50-0dds soccer today'), 50);
  assert.equal(askOddsTarget('give me 50 odds'), 50);
  assert.equal(askOddsTarget('5odds please'), 5);
  assert.equal(askOddsTarget('trim to 1k odds'), 1000);
  assert.equal(askOddsTarget('safest 2.5 combined odds'), 2.5);
  assert.equal(askOddsTarget('over 2.5 goals'), null);
});

test('codes are not confused with odds, books or tipster handles', () => {
  assert.equal(askCodeIn('convert 23C8KF9F to Bet9ja'), '23C8KF9F');
  assert.equal(askCodeIn('give me 50-0dds soccer'), '');
  assert.equal(askCodeIn('how has SureOdds247 done'), '');
  assert.equal(askCodeIn('put it on 1xbet'), '');
  assert.equal(askCodeIn('trim mag1nm to 10 odds'), 'MAG1NM');
});

test('trim understands limits and "this slip"', () => {
  assert.deepEqual(parseAskTrimRequest('trim this slip below 20 odds'), { needCode: true, target: 20, cap: true });
  assert.deepEqual(parseAskTrimRequest('trim this slip below 20 odds', { lastCode: 'mag1nm' }), { code: 'MAG1NM', target: 20, cap: true });
  assert.deepEqual(parseAskTrimRequest('trim YKHY6X to 100 odds', { lastCode: 'MAG1NM' }), { code: 'YKHY6X', target: 100, cap: false });
  assert.equal(parseAskTrimRequest('give me 10 odds'), null);
});

test('tipster record questions are recognised without catching team questions', () => {
  assert.deepEqual(parseAskTipster('how has SureOdds247 done this month'), { handle: 'SureOdds247' });
  assert.deepEqual(parseAskTipster('is @naijatips legit'), { handle: 'naijatips' });
  assert.ok(parseAskTipster('which tipster has the best record?'));
  assert.equal(parseAskTipster('how has Arsenal done this month'), null);
});

test('convert picks the code and destination, and ignores everyday "move"', () => {
  assert.deepEqual(parseAskConvert('convert 23C8KF9F to Bet9ja'), { code: '23C8KF9F', target: 'bet9ja' });
  assert.deepEqual(parseAskConvert('convert this to sporty', { lastCode: 'MAG1NM' }), { code: 'MAG1NM', target: 'sportybet' });
  assert.equal(parseAskConvert('will the odds move before kickoff?'), null);
});

async function ask(body) {
  const response = await worker.fetch(new Request('https://sa.test/api/ask', {
    method: 'POST',
    headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), {});
  return { status: response.status, data: await response.json() };
}

test('Ask answers the Oddslane-style prompts without the AI', async () => {
  const tip = await ask({ question: 'how has SureOdds247 done this month' });
  assert.equal(tip.status, 200);
  assert.match(tip.data.answer, /SureOdds247's record/);

  const needCode = await ask({ question: 'trim this slip below 20 odds' });
  assert.match(needCode.data.answer, /Which slip\?.*below 20 odds/);

  const bet9ja = await ask({ question: 'convert 23C8KF9F to Bet9ja' });
  assert.match(bet9ja.data.answer, /can't create a Bet9ja code/);
  assert.deepEqual(bet9ja.data.convert, { code: '23C8KF9F', target: 'sportybet', run: false });

  const sporty = await ask({ question: 'convert it to SportyBet', lastCode: 'MAG1NM' });
  assert.deepEqual(sporty.data.convert, { code: 'MAG1NM', target: 'sportybet', run: true });
});
