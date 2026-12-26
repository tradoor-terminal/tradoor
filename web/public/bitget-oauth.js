// Where Bitget's consent page comes back to (Connect with Bitget): its word,
// sealed to tradoor's server, told there. The key went to the server by itself,
// which gives it to the tradoor page that began only once this browser is seen
// to be the same one (bins/server/src/bitget_oauth.rs).
'use strict';
(async () => {
  const q = new URLSearchParams(location.search);
  const sign = q.get('sign');
  const state = q.get('state');
  const said = document.querySelector('.said');
  const no = (words) => {
    said.textContent = words;
    said.classList.add('no');
  };
  // The answer leaves the address bar and the history at once.
  history.replaceState(null, '', location.pathname);
  if (!sign || !state) return no('Bitget sent nothing back');
  const body = JSON.stringify({ sign, state });
  const tell = (headers) => fetch('/api/oauth/bitget/landed', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }).catch(() => null);
  // By the session's cookie; a browser signed out is told of without one.
  let res = await tell({ 'x-tradoor-session': 'cookie' });
  if (res && res.status === 401) res = await tell({});
  if (!res) return no("tradoor's server could not be reached");
  if (!res.ok) {
    const j = await res.json().catch(() => null);
    return no((j && j.error) || 'Bitget did not connect the account');
  }
  said.textContent = 'Bitget agreed: tradoor is adding the account';
  // A window this page did not open stays: its owner closes it.
  setTimeout(() => window.close(), 1200);
})();
