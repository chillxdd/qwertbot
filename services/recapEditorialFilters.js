'use strict';

const { splitSentences } = require('./sourceRecords');

function hasDistinctivePredictionReactionDetail(sentence = '') {
  const text = String(sentence || '');
  return (
    /["“”]/.test(text) ||
    /\B@[a-z0-9_]{2,25}\b/i.test(text) ||
    /\b\d[\d,]*(?:\.\d+)?\s*(?:channel\s+)?points?\b/i.test(text) ||
    /\b(?:jok\w*|meme\w*|callback\w*|blam\w*|nicknam\w*|swor\w*|vow\w*|threaten\w*|demand\w*|dare\w*|challenge\w*|strategy|strategiz\w*|argu\w*|debat\w*)\b/i.test(text)
  );
}

function isRoutinePredictionReactionFiller(sentence = '') {
  const text = String(sentence || '').replace(/\s+/g, ' ').trim();
  if (!text || hasDistinctivePredictionReactionDetail(text)) return false;

  const genericAudience = /^(?:(?:also|additionally|meanwhile|and|but)\s*,?\s*)?(?:chat(?:\s+members?)?|the\s+chat|viewers?|participants?|people|the\s+community|everyone)\b/i;
  if (!genericAudience.test(text)) return false;

  const predictionContext = /\b(?:gamba|gambl\w*|channel\s+points?|prediction|bet(?:s|ting)?|wager(?:s|ing)?)\b/i;
  if (!predictionContext.test(text)) return false;

  const routinePointOutcome = /\b(?:lost|losing|lose|won|winning|win|gained|gaining|earned|earning|got|getting|received|receiving|recovered|recovering|wiped|drained)\b[^.!?]{0,70}\b(?:their\s+|the\s+|some\s+|all\s+)?(?:gamba\s+|channel\s+)?points?\b/i;
  const routineEmotion = /\b(?:complain\w*|express\w+\s+(?:their\s+)?frustration|frustrat\w*|upset|annoy\w*|disappoint\w*|lament\w*|bemoan\w*|mourn\w*|regret\w*|celebrat\w*|cheer\w*|rejoic\w*|happy|pleased|relieved)\b[^.!?]{0,100}\b(?:gamba|gambl\w*|channel\s+points?|points?|prediction|bet(?:s|ting)?|wager(?:s|ing)?)\b/i;
  const obviousPredictionFallout = /\b(?:prediction|gamba|gambl\w*)\b[^.!?]{0,70}\b(?:cost|lost|lose|losing|won|win|winning)\b[^.!?]{0,50}\bpoints?\b/i;

  return routinePointOutcome.test(text) || routineEmotion.test(text) || obviousPredictionFallout.test(text);
}

function stripRoutinePredictionReactionClause(sentence = '') {
  let text = String(sentence || '').replace(/\s+/g, ' ').trim();
  if (!text || isRoutinePredictionReactionFiller(text)) return '';

  // Preserve a meaningful result such as a verified gym streak, but remove an
  // appended obvious consequence such as "while viewers lost gamba points."
  const trailingClause = text.match(/^(.*?)(?:,\s*|\s+)(?:while|with|leaving|and)\s+(.+)$/i);
  if (trailingClause && isRoutinePredictionReactionFiller(trailingClause[2])) {
    const punctuation = /[.!?]$/.test(text) ? text.slice(-1) : '.';
    text = trailingClause[1].replace(/[,:;\s]+$/, '').trim();
    if (text && !/[.!?]$/.test(text)) text += punctuation;
  }

  return text;
}

function removeRoutinePredictionReactionFiller(summary = '') {
  return splitSentences(String(summary || ''))
    .map((sentence) => stripRoutinePredictionReactionClause(sentence))
    .filter(Boolean)
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

module.exports = {
  hasDistinctivePredictionReactionDetail,
  isRoutinePredictionReactionFiller,
  stripRoutinePredictionReactionClause,
  removeRoutinePredictionReactionFiller
};
