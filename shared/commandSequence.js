// Ordered custom-command responses. Keep initial delay independent of the
// inter-response delay. A nonzero minimum prevents instant chat bursts.
const DEFAULT_INTER_RESPONSE_DELAY_SECONDS = 1;
const MAX_INTER_RESPONSE_DELAY_SECONDS = 30;
const MAX_SEQUENCE_ACTIONS = 100;

function normalizeInterResponseDelay(value = DEFAULT_INTER_RESPONSE_DELAY_SECONDS) {
  const seconds = Number(value ?? DEFAULT_INTER_RESPONSE_DELAY_SECONDS);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > MAX_INTER_RESPONSE_DELAY_SECONDS) {
    throw new Error('Delay between responses must be between 1 and 30 seconds.');
  }
  return Math.round(seconds * 1000) / 1000;
}

function sequenceDelayMs(command) {
  const value = Number(command?.interResponseDelaySeconds ?? DEFAULT_INTER_RESPONSE_DELAY_SECONDS);
  return Math.round(Math.max(1, Math.min(MAX_INTER_RESPONSE_DELAY_SECONDS, Number.isFinite(value) ? value : DEFAULT_INTER_RESPONSE_DELAY_SECONDS)) * 1000);
}

module.exports = { DEFAULT_INTER_RESPONSE_DELAY_SECONDS, MAX_INTER_RESPONSE_DELAY_SECONDS, MAX_SEQUENCE_ACTIONS, normalizeInterResponseDelay, sequenceDelayMs };
