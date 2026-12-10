const CALLBACK_ERRORS = {
  denied: 'The connection was canceled. Your saved account link was not changed.',
  session_expired: 'This verification session expired. Connect your accounts again.',
  state_invalid: 'This connection could not be verified. Start again from this page.',
  identity_invalid: 'The provider could not verify your account. Try connecting again.',
  provider_unavailable: 'The account provider is temporarily unavailable. Try again shortly.',
  configuration_missing: 'This account connection is not available yet. Please try again later.',
  unavailable: 'Account linking is temporarily unavailable. Please try again later.',
  stale_review: 'The accounts changed before confirmation. Review the current accounts and confirm again.'
};

export function initViewerLinksPage({ document: doc = document, fetch: fetcher = fetch,
  location: navigation = window.location, history = window.history, confirm = window.confirm.bind(window) } = {}) {
  const $ = (id) => doc.getElementById(id);
  let state = null;
  let statusFresh = false;
  let busy = false;
  let loading = null;
  let navigating = false;

  function message(text = '', error = false) {
    $('linkPageMessage').textContent = text;
    $('linkPageMessage').classList.toggle('error', error);
  }
  function identityName(identity, provider) {
    if (!identity) return '';
    const login = provider === 'twitch' ? identity.login : identity.username;
    return identity.displayName && identity.displayName !== login ? `${identity.displayName}${login ? ` (@${login})` : ''}` : login ? `@${login}` : identity.displayName || 'Verified account';
  }
  function activeLink() { return state?.link?.status === 'active' ? state.link : null; }
  function samePair() {
    const link = activeLink();
    return Boolean(link && state?.twitch?.id && state?.discord?.id && String(link.twitch?.id) === String(state.twitch.id) && String(link.discord?.id) === String(state.discord.id));
  }
  function canUnlink() {
    const link = activeLink();
    return Boolean(link && ((state?.twitch?.id && String(state.twitch.id) === String(link.twitch?.id)) || (state?.discord?.id && String(state.discord.id) === String(link.discord?.id))));
  }
  function canConfirm() {
    return Boolean(statusFresh && !loading && state?.configuration?.ready && state?.twitch && state?.discord && state?.reviewToken && !state?.conflict && !samePair() && $('linkConfirmCheck').checked);
  }
  function render() {
    const configuration = state?.configuration || {};
    const unavailable = state && !configuration.ready;
    $('linkSetupNotice').hidden = !unavailable;
    $('linkSetupNotice').textContent = unavailable ? 'Linking new accounts is currently unavailable. An available connection can still be used to view or unlink an existing account link.' : '';
    for (const provider of ['twitch', 'discord']) {
      const title = provider === 'twitch' ? 'Twitch' : 'Discord';
      const identity = state?.[provider];
      $(`link${title}Status`).textContent = identity ? 'Verified in this browser' : 'Not connected';
      $(`link${title}Status`).classList.toggle('verified', Boolean(identity));
      $(`link${title}Account`).textContent = identity ? identityName(identity, provider)
        : provider === 'twitch' ? 'Sign in to the Twitch account you use to watch Qwert.' : 'Sign in to the Discord account that boosts the server.';
      $(`link${title}Connect`).textContent = identity ? `Reconnect ${title}` : `Connect ${title}`;
      $(`link${title}Connect`).disabled = busy || Boolean(loading) || !statusFresh || !configuration[`${provider}Ready`];
    }
    const both = Boolean(state?.twitch && state?.discord);
    const linked = samePair();
    $('linkReviewAccounts').hidden = !both;
    $('linkReviewAccounts').textContent = both ? `Twitch: ${identityName(state.twitch, 'twitch')}\nDiscord: ${identityName(state.discord, 'discord')}` : '';
    $('linkReviewHint').textContent = state?.conflict
      ? `${state.message || 'These accounts are linked to different accounts.'} To unlink an existing match, sign out of this page and reconnect one account first.`
      : linked ? 'These accounts are already linked. You can view or unlink the saved match below.'
        : both ? 'Check both names before confirming. If either account is wrong, reconnect it first.'
          : 'Connect both accounts to review the link. If either account is wrong, reconnect it before confirming.';
    $('linkConfirmCheckField').hidden = !both || linked || Boolean(state?.conflict);
    $('linkConfirmCheck').disabled = busy || !statusFresh;
    $('linkConfirmBtn').textContent = linked ? 'Accounts linked' : 'Confirm account link';
    $('linkConfirmBtn').disabled = busy || !canConfirm();
    const link = activeLink();
    $('linkSavedSection').hidden = !link;
    $('linkSavedTwitch').textContent = identityName(link?.twitch, 'twitch');
    $('linkSavedDiscord').textContent = identityName(link?.discord, 'discord');
    $('linkSavedStatus').textContent = link ? link.source === 'manual' ? 'Linked · verified by a moderator' : 'Linked' : '';
    $('linkUnlinkBtn').disabled = busy || Boolean(loading) || !statusFresh || !canUnlink();
    $('linkRefreshBtn').disabled = busy || Boolean(loading);
    $('linkLogoutBtn').disabled = busy || Boolean(loading) || !statusFresh || !state?.csrfToken;
  }
  async function request(path, body) {
    const options = { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) {
      if (!state?.csrfToken) throw new Error('Refresh this page before continuing.');
      options.headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken };
      options.body = JSON.stringify(body);
    }
    let response;
    try { response = await fetcher(path, { ...options, signal: AbortSignal.timeout(30000) }); }
    catch (_) { throw new Error('The result could not be confirmed. Refresh status before trying again.'); }
    let data;
    try { data = await response.json(); } catch (_) { throw new Error('The account-link status could not be read. Refresh before continuing.'); }
    if (!response.ok || data?.success !== true) throw new Error(data?.error || 'This account action could not be completed. Refresh status and try again.');
    return data;
  }
  async function refresh({ announce = false } = {}) {
    if (loading) return loading;
    if (announce) message('Checking your account-link status...');
    loading = (async () => {
      try {
        const data = await request('/account-link/status');
        if (state?.reviewToken !== data.reviewToken || state?.twitch?.id !== data.twitch?.id || state?.discord?.id !== data.discord?.id) $('linkConfirmCheck').checked = false;
        state = data;
        statusFresh = true;
        if (announce) message('Account-link status refreshed.');
      } catch (err) {
        statusFresh = false;
        message(err.message, true);
        throw err;
      } finally {
        loading = null;
        render();
      }
    })();
    render();
    return loading;
  }
  async function start(provider) {
    if (busy || !statusFresh || !state?.configuration?.[`${provider}Ready`]) return;
    busy = true; render();
    try {
      const result = await request(`/account-link/start/${provider}`, {});
      const target = new URL(result.authorizationUrl);
      const allowed = provider === 'twitch' ? ['id.twitch.tv'] : ['discord.com', 'www.discord.com'];
      if (target.protocol !== 'https:' || !allowed.includes(target.hostname)) throw new Error('The provider connection URL could not be verified. Refresh and try again.');
      navigation.assign(target.href);
      navigating = true;
    } catch (err) {
      await refresh().catch(() => {});
      message(err.message, true);
    } finally {
      if (!navigating) busy = false;
      render();
    }
  }
  async function mutate(path, body, fallback) {
    if (busy || !statusFresh) return;
    busy = true; render();
    try {
      const result = await request(path, body);
      $('linkConfirmCheck').checked = false;
      let refreshError = '';
      await refresh().catch((err) => { refreshError = err.message; });
      message(`${result.message || fallback}${refreshError ? ` ${refreshError}` : ''}`, Boolean(refreshError));
    } catch (err) {
      await refresh().catch(() => {});
      message(err.message, true);
    } finally {
      busy = false; render();
    }
  }
  $('linkTwitchConnect').onclick = () => start('twitch');
  $('linkDiscordConnect').onclick = () => start('discord');
  $('linkConfirmCheck').onchange = render;
  $('linkConfirmBtn').onclick = () => canConfirm() ? mutate('/account-link/confirm', { confirmed: true, reviewToken: state.reviewToken }, 'Your accounts are linked.') : undefined;
  $('linkUnlinkBtn').onclick = () => {
    const link = activeLink();
    if (busy || !statusFresh || !canUnlink()) return;
    if (confirm('Unlink these Twitch and Discord accounts? Booster VIP benefits will end after the channel’s removal grace period. Other VIP benefits remain.')) {
      return mutate('/account-link/unlink', { confirmed: true, linkId: link.id }, 'Your accounts have been unlinked.');
    }
  };
  $('linkLogoutBtn').onclick = () => mutate('/account-link/logout', {}, 'Signed out of this page. Your saved account link is unchanged.');
  $('linkRefreshBtn').onclick = () => refresh({ announce: true }).catch(() => {});
  const onVisibility = () => { if (!doc.hidden && !busy) void refresh().catch(() => {}); };
  doc.addEventListener?.('visibilitychange', onVisibility);
  const query = new URLSearchParams(navigation.search || '');
  const callbackError = query.get('link_error');
  const provider = query.get('linked_provider');
  if (callbackError) message(CALLBACK_ERRORS[callbackError] || 'The connection could not be completed. Please try connecting again.', true);
  else if (['twitch', 'discord'].includes(provider)) message(`${provider === 'twitch' ? 'Twitch' : 'Discord'} verified. Review your accounts before confirming the link.`);
  if (callbackError || provider) history?.replaceState?.(null, '', navigation.pathname || '/link-accounts');
  render();
  const ready = refresh().catch(() => {});
  return { ready, refresh, dispose: () => doc.removeEventListener?.('visibilitychange', onVisibility) };
}

if (globalThis.document?.getElementById?.('viewerLinkPage')) initViewerLinksPage();
