'use strict';

const { isVipResponseCommand } = require('./vipResponses');
const BOOSTER_RESPONSE_TOKENS = Object.freeze(['user', 'display_name', 'discord_user', 'server']);
const DEFAULT_BOOSTER_RESPONSES = Object.freeze({ enabled: false,
  granted: '{user} now has VIP while boosting the Discord server. Thank you for the support!',
  removed: "{user}'s Booster VIP has ended." });
const invalid = (message) => Object.assign(new Error(message), { status: 400, code: 'BOOSTER_VALIDATION_ERROR' });
const clean = (value) => String(value || '').replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
  .replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, '')
  .replace(/\s+/gu, ' ').trim();
function validateBoosterResponses(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Booster responses must be a JSON object.');
  const out = {};
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(DEFAULT_BOOSTER_RESPONSES, key)) throw invalid('Unknown Booster response setting.');
    if (key === 'enabled') {
      if (typeof input[key] !== 'boolean') throw invalid('Booster responses enabled must be true or false.');
      out[key] = input[key]; continue;
    }
    if (typeof input[key] !== 'string') throw invalid('Booster response templates must be text.');
    const value = clean(input[key]);
    if (Array.from(value).length > 500) throw invalid('Booster responses must be at most 500 characters.');
    if (isVipResponseCommand(value)) throw invalid('Booster responses cannot begin with a Twitch slash or dot command.');
    const rest = value.replace(/\{([^{}]*)\}/gu, (_match, token) => {
      if (!BOOSTER_RESPONSE_TOKENS.includes(token)) throw invalid('Supported placeholders are {user}, {display_name}, {discord_user}, and {server}.');
      return '';
    });
    if (/[{}]/u.test(rest)) throw invalid('Use matching braces for Booster response placeholders.');
    out[key] = value;
  }
  return out;
}
function renderBoosterResponse(config, outcome, values = {}) {
  if (config?.enabled !== true || !['granted', 'removed'].includes(outcome)) return '';
  let template;
  try { template = validateBoosterResponses({ [outcome]: config[outcome] })[outcome]; } catch (_) { return ''; }
  const user = /^[a-z0-9_]{1,25}$/i.test(values.user || '') ? values.user.toLowerCase() : 'viewer';
  const variables = { user, display_name: clean(values.display_name) || user,
    discord_user: clean(values.discord_user) || 'Discord member', server: clean(values.server) || 'the Discord server' };
  const message = clean(template.replace(/\{([^{}]*)\}/gu, (_match, token) => variables[token]));
  if (!message || isVipResponseCommand(message)) return '';
  return Array.from(message).length <= 500 ? message : `${Array.from(message).slice(0, 499).join('').trimEnd()}…`;
}
module.exports = { BOOSTER_RESPONSE_TOKENS, DEFAULT_BOOSTER_RESPONSES, validateBoosterResponses, renderBoosterResponse };
