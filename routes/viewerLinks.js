'use strict';

const path = require('node:path');

const CALLBACK_ERRORS = new Set(['denied', 'session_expired', 'state_invalid', 'identity_invalid',
  'provider_unavailable', 'configuration_missing', 'unavailable', 'stale_review']);
const DIAGNOSTIC_STAGES = new Set(['callback', 'token_exchange', 'token_validation', 'account_lookup']);
const DIAGNOSTIC_REASONS = new Set(['network_error', 'http_error', 'invalid_json', 'invalid_token', 'client_mismatch', 'invalid_expiry', 'invalid_scopes', 'invalid_identity', 'identity_mismatch', 'issuer_mismatch', 'invalid_code']);
const PUBLIC_ERRORS = new Set([...CALLBACK_ERRORS, 'provider_invalid', 'csrf_invalid', 'origin_invalid',
  'request_invalid', 'link_conflict', 'link_invalid', 'link_missing', 'link_forbidden']);
function problem(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }

function registerViewerLinkRoutes(app, { service, getDatabaseConnected, viewsDir,
  canMutate = () => true, logWarning = console.warn } = {}) {
  if (!service || typeof getDatabaseConnected !== 'function' || !viewsDir) throw new Error('Viewer link routes require a service, database status, and views directory.');
  function headers(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  }
  function cookie(req) {
    const raw = req.headers?.cookie;
    if (typeof raw !== 'string' || raw.length > 8192) return '';
    const values = raw.split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${service.cookieName}=`));
    if (values.length !== 1) return '';
    const value = values[0].slice(service.cookieName.length + 1);
    return /^[a-f0-9]{64}$/.test(value) ? value : '';
  }
  function writeCookie(res, token, clear = false) {
    const attributes = [`${service.cookieName}=${clear ? '' : token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax',
      `Max-Age=${clear ? 0 : Math.floor(service.sessionLifetimeMs / 1000)}`];
    if (service.secureCookie) attributes.push('Secure');
    res.setHeader('Set-Cookie', attributes.join('; '));
  }
  async function available() {
    if (!getDatabaseConnected() || !await canMutate()) throw problem('unavailable', 'Account linking is temporarily unavailable. Please try again shortly.', 503);
  }
  function sameOrigin(req) {
    if (!service.publicOrigin) throw problem('configuration_missing', 'Account linking is not configured yet.', 503);
    if (req.headers?.['sec-fetch-site'] === 'cross-site') throw problem('origin_invalid', 'Open the account-link page directly before continuing.', 403);
    const origin = req.headers?.origin;
    if (origin !== undefined) {
      if (typeof origin !== 'string' || origin !== service.publicOrigin) throw problem('origin_invalid', 'Open the account-link page directly before continuing.', 403);
      return;
    }
    const referer = req.headers?.referer;
    try {
      if (typeof referer === 'string' && new URL(referer).origin === service.publicOrigin) return;
    } catch (_) {}
    throw problem('origin_invalid', 'Open the account-link page directly before continuing.', 403);
  }
  function body(req, allowed = []) {
    if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers?.['content-type'] || ''))) {
      throw problem('request_invalid', 'Send this action from the account-link page.');
    }
    const input = req.body;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
      throw problem('request_invalid', 'This account-link request contains unsupported fields.');
    }
    if (JSON.stringify(input).length > 2048) throw problem('request_invalid', 'This account-link request is too large.');
    return input;
  }
  function failure(res, error) {
    const known = typeof error?.code === 'string' && PUBLIC_ERRORS.has(error.code);
    const status = known && Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 503;
    return res.status(status).json({ success: false, code: known ? error.code : 'unavailable',
      error: known ? error.message : 'Account linking is temporarily unavailable. Please try again shortly.',
      ...(status === 503 ? { configuration: service.configuration() } : {}) });
  }
  function mutation(allowed, action) {
    return async (req, res) => {
      headers(res);
      try {
        await available(); sameOrigin(req);
        const input = body(req, allowed); const token = cookie(req);
        await service.validateCsrf(token, req.headers?.['x-csrf-token']);
        const result = await action(token, input, req, res);
        return res.json({ success: true, ...result });
      } catch (error) { return failure(res, error); }
    };
  }
  app.get('/link-accounts', (_req, res) => {
    headers(res);
    return res.sendFile(path.resolve(viewsDir, 'link-accounts.html'));
  });
  app.get('/account-link/status', async (req, res) => {
    headers(res);
    try {
      await available();
      const session = await service.getSession(cookie(req), { create: true });
      if (session.created) writeCookie(res, session.token);
      return res.json({ success: true, ...await service.status(session.token) });
    } catch (error) { return failure(res, error); }
  });
  app.post('/account-link/start/:provider', mutation([], async (token, _input, req) => service.startOAuth(token, req.params?.provider)));
  for (const provider of ['twitch', 'discord']) {
    app.get(`/auth/viewer/${provider}/callback`, async (req, res) => {
      headers(res);
      try {
        await available();
        const query = {};
        for (const field of ['state', 'code', 'error', 'iss']) {
          if (req.query?.[field] !== undefined) {
            if (typeof req.query[field] !== 'string' || req.query[field].length > 4096) throw problem('state_invalid', 'Invalid callback.');
            query[field] = req.query[field];
          }
        }
        await service.completeOAuth(cookie(req), provider, query);
        return res.redirect(303, `/link-accounts?linked_provider=${provider}`);
      } catch (error) {
        const code = CALLBACK_ERRORS.has(error?.code) ? error.code : 'unavailable';
        // Only allowlisted values, never raw provider messages or callback URLs.
        // Public messages remain generic; Render logs show the exact failing stage.
        if (code === 'identity_invalid' || code === 'provider_unavailable') {
          const diagnostic = error?.oauthDiagnostic;
          const stage = DIAGNOSTIC_STAGES.has(diagnostic?.stage) ? diagnostic.stage : 'unknown';
          const reason = DIAGNOSTIC_REASONS.has(diagnostic?.reason) ? diagnostic.reason : 'unknown';
          const status = Number.isInteger(diagnostic?.httpStatus) && diagnostic.httpStatus >= 100 && diagnostic.httpStatus <= 599 ? ` http=${diagnostic.httpStatus}` : '';
          try { logWarning(`[Viewer OAuth] provider=${provider} stage=${stage} reason=${reason} error=${code}${status}`); } catch (_) { /* Logging cannot affect the callback. */ }
        }
        return res.redirect(303, `/link-accounts?link_error=${code}`);
      }
    });
  }
  app.post('/account-link/confirm', mutation(['confirmed', 'reviewToken'], async (token, input) => ({
    link: await service.confirm(token, input), message: 'Accounts linked. Booster VIP eligibility is checked separately; linking alone does not assign VIP.'
  })));
  app.post('/account-link/unlink', mutation(['confirmed', 'linkId'], async (token, input) => ({
    link: await service.unlink(token, input), message: 'Accounts unlinked. Any Booster VIP removal is tracked until Twitch confirms it; other VIP entitlements remain protected.'
  })));
  app.post('/account-link/logout', mutation([], async (token, _input, _req, res) => {
    await service.logout(token); writeCookie(res, '', true);
    return { message: 'Signed out of this browser. Your saved account link remains unchanged.' };
  }));
}

module.exports = { registerViewerLinkRoutes };
