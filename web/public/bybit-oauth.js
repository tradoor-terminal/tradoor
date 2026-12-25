// Where Bybit's consent page comes back to (Connect with Bybit): its code,
// or its refusal, handed to the tradoor page that opened the consent, by this
// origin's storage and a broadcast channel (src/trade/bybit-oauth.ts). The
// code is good once, and only with tradoor's server's secret.
'use strict';
(() => {
  const KEY = 'tradoor.bybit-oauth';
  const q = new URLSearchParams(location.search);
  const state = q.get('state') || '';
  const code = q.get('code');
  const error = q.get('error_description') || q.get('error');
  const said = document.querySelector('.said');
  // The code leaves the address bar and the history at once.
  history.replaceState(null, '', location.pathname);
  if (!code && !error) {
    said.textContent = 'Bybit sent nothing back';
    said.classList.add('no');
    return;
  }
  const back = code ? { code, state } : { error, state };
  try {
    localStorage.setItem(KEY, JSON.stringify(back));
  } catch {}
  try {
    const ch = new BroadcastChannel(KEY);
    ch.postMessage(back);
    ch.close();
  } catch {}
  said.textContent = code ? 'Bybit agreed: tradoor is adding the account' : 'Bybit did not connect the account';
  if (!code) said.classList.add('no');
  // A window this page did not open stays: its owner closes it.
  setTimeout(() => window.close(), 1200);
})();
