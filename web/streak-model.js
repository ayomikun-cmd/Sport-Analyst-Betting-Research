/* A small chance model for "3 in a row: No", fitted to the settled track record.
 *
 * It waits until enough streak legs have settled. The inputs are few and plain:
 * goals per game, whether either side is a big club, and whether the league is
 * one of the tight ones. It predicts the chance that nobody scores three in a
 * row and compares that with the book's own No chance. The book stays the
 * headline number; the model only flags possible value and shows where the
 * book may be off.
 */

import { isBigClub, isStreakMarket } from './streak.js';

export const STREAK_MODEL_MIN = 120;

const TIGHT = /\b(la ?liga|serie a)\b/i;
const TIGHT_COUNTRY = /\b(spain|italy)\b/i;
const NOT_FIRST = /\b(women|femen\w+|femmin\w+|u-?d{2}|youth|primavera)\b/i;

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

function tightLeague(league) {
  const label = String(league || '');
  if (!TIGHT.test(label) || NOT_FIRST.test(label)) return 0;
  if (/[·:/-]/.test(label) && !TIGHT_COUNTRY.test(label)) return 0;
  return 1;
}

/** [1, goals per game, one big club, two big clubs, tight league]. */
export function streakFeatures({ goals = null, home = null, away = null, league = null } = {}) {
  const bigHome = isBigClub(home) ? 1 : 0;
  const bigAway = isBigClub(away) ? 1 : 0;
  const perGame = Number.isFinite(Number(goals)) && Number(goals) > 0 ? Number(goals) : 1.3;
  return [1, clamp(perGame, 0.4, 3.5), bigHome + bigAway > 0 ? 1 : 0, bigHome + bigAway > 1 ? 1 : 0, tightLeague(league)];
}

const sigmoid = (z) => 1 / (1 + Math.exp(-z));

export function predictNo(weights, features) {
  if (!Array.isArray(weights) || !Array.isArray(features)) return null;
  const z = weights.reduce((sum, weight, index) => sum + weight * (features[index] ?? 0), 0);
  return Number(sigmoid(z).toFixed(4));
}

const outcomeNo = (row) => {
  const no = String(row?.selection?.outcomeId) === '76';
  if (row.result === 'won') return no ? 1 : 0;
  if (row.result === 'lost') return no ? 0 : 1;
  return null;
};

const bookNo = (row) => {
  if (!(row.fair > 0)) return null;
  const fair = row.fair > 1 ? row.fair / 100 : row.fair;
  const no = String(row?.selection?.outcomeId) === '76';
  return clamp(no ? fair : 1 - fair, 0.001, 0.999);
};

/** Fits a logistic model by a short, deterministic gradient pass. */
export function fitWeights(rows) {
  const width = 5;
  const weights = new Array(width).fill(0);
  // Start from the base rate so a small sample stays sensible.
  const base = rows.reduce((sum, row) => sum + row.y, 0) / rows.length;
  weights[0] = Math.log(clamp(base, 0.02, 0.98) / (1 - clamp(base, 0.02, 0.98)));
  const rate = 0.25;
  const l2 = 0.001;
  for (let step = 0; step < 250; step += 1) {
    const grad = new Array(width).fill(0);
    for (const row of rows) {
      const p = sigmoid(weights.reduce((sum, weight, index) => sum + weight * row.x[index], 0));
      const error = p - row.y;
      for (let index = 0; index < width; index += 1) grad[index] += error * row.x[index];
    }
    for (let index = 0; index < width; index += 1) {
      weights[index] -= rate * (grad[index] / rows.length + (index ? l2 * weights[index] : 0));
    }
  }
  return weights.map((weight) => Number(weight.toFixed(4)));
}

/** Settled streak legs with the features and target the model needs. */
export function streakSamples(rows) {
  const samples = [];
  for (const row of rows) {
    if (!isStreakMarket(row?.selection?.marketId)) continue;
    const y = outcomeNo(row);
    const book = bookNo(row);
    if (y === null || book === null) continue;
    const fixture = row.fixture || {};
    const formGoals = [row.form?.home?.gf, row.form?.away?.gf].filter((value) => Number.isFinite(Number(value)));
    const goals =
      Number.isFinite(Number(row.streakGoals)) && Number(row.streakGoals) > 0
        ? Number(row.streakGoals)
        : formGoals.length
          ? formGoals.reduce((sum, value) => sum + Number(value), 0) / formGoals.length
          : null;
    const x = streakFeatures({ goals, home: fixture.home, away: fixture.away, league: fixture.league });
    samples.push({ row, x, y, book });
  }
  return samples;
}

/**
 * Fits the model when the record is big enough. Returns the fit, the brier
 * scores against the book, and the legs where the model sees value.
 */
export function fitStreakModel(rows) {
  const samples = streakSamples(rows);
  const out = {
    min: STREAK_MODEL_MIN,
    samples: samples.length,
    fitted: false,
    weights: null,
    brierModel: null,
    brierBook: null,
    averageBook: null,
    averageModel: null,
    value: [],
    note:
      samples.length >= STREAK_MODEL_MIN
        ? ''
        : `Only ${samples.length} settled streak leg(s). The model waits for ${STREAK_MODEL_MIN}.`,
  };
  if (samples.length < STREAK_MODEL_MIN) return out;
  const weights = fitWeights(samples);
  let brierModel = 0;
  let brierBook = 0;
  let bookSum = 0;
  let modelSum = 0;
  for (const sample of samples) {
    const model = predictNo(weights, sample.x);
    brierModel += (model - sample.y) ** 2;
    brierBook += (sample.book - sample.y) ** 2;
    bookSum += sample.book;
    modelSum += model;
  }
  const n = samples.length;
  out.fitted = true;
  out.weights = weights;
  out.brierModel = Number((brierModel / n).toFixed(4));
  out.brierBook = Number((brierBook / n).toFixed(4));
  out.averageBook = Number((bookSum / n).toFixed(4));
  out.averageModel = Number((modelSum / n).toFixed(4));
  out.value = samples
    .map((sample) => {
      const model = predictNo(weights, sample.x);
      return {
        event: sample.row.fixture?.event || null,
        home: sample.row.fixture?.home || null,
        away: sample.row.fixture?.away || null,
        kickoff: sample.row.kickoff || null,
        result: sample.row.result || null,
        book: Number(sample.book.toFixed(4)),
        model,
        edge: Number((model - sample.book).toFixed(4)),
      };
    })
    .filter((row) => row.edge >= 0.05)
    .sort((a, b) => b.edge - a.edge)
    .slice(0, 12);
  out.note = `Fitted on ${n} settled streak leg(s). Model Brier ${out.brierModel} against the book's ${out.brierBook}; a lower score is better.`;
  return out;
}

/** Model chance of "No" for one candidate, when the model is fitted. */
export function streakModelChance(model, fixture) {
  if (!model?.fitted || !Array.isArray(model.weights)) return null;
  const x = streakFeatures(fixture);
  const chance = predictNo(model.weights, x);
  return chance === null ? null : Number((chance * 100).toFixed(1));
}
