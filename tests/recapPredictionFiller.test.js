'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isRoutinePredictionReactionFiller,
  removeRoutinePredictionReactionFiller
} = require('../services/recapEditorialFilters');

test('removes the generic lost-gamba sentence shown in the recap examples', () => {
  const input = 'Chat reacted to another gym prediction loss, extending the losing streak to four. Viewers lost their gamba points. Chat also discussed Eeveelution designs.';
  const output = removeRoutinePredictionReactionFiller(input);

  assert.equal(output, 'Chat reacted to another gym prediction loss, extending the losing streak to four. Chat also discussed Eeveelution designs.');
});

test('removes generic frustration over prediction point losses', () => {
  const input = 'A gym prediction loss extended the streak to two. Chat members expressed frustration over losing their points in gambling. Viewers also discussed Heatmor.';
  const output = removeRoutinePredictionReactionFiller(input);

  assert.equal(output, 'A gym prediction loss extended the streak to two. Viewers also discussed Heatmor.');
});

test('removes multiple routine point-loss reaction sentences without removing the next real topic', () => {
  const input = 'Chat lost points when a gym prediction resolved as a loss. Viewers also complained about losing their gamba points. Viewers discussed Heatmor movesets.';
  const output = removeRoutinePredictionReactionFiller(input);

  assert.equal(output, 'Viewers discussed Heatmor movesets.');
});

test('keeps the streak result but strips an appended obvious gamba consequence', () => {
  const input = 'The gym loss extended the streak to four, while viewers lost their gamba points. Chat debated cereal preferences.';
  const output = removeRoutinePredictionReactionFiller(input);

  assert.equal(output, 'The gym loss extended the streak to four. Chat debated cereal preferences.');
});

test('does not remove a concrete non-obvious prediction joke', () => {
  const input = 'Viewers joked that Heatmor should be banned after everyone lost their gamba points.';

  assert.equal(isRoutinePredictionReactionFiller(input), false);
  assert.equal(removeRoutinePredictionReactionFiller(input), input);
});

test('does not remove a specific unusually large point detail', () => {
  const input = 'Viewers lost 250,000 Channel Points on the prediction.';

  assert.equal(isRoutinePredictionReactionFiller(input), false);
  assert.equal(removeRoutinePredictionReactionFiller(input), input);
});
