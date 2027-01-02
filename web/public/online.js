// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

// The owner's status page: reads /api/admin/status with the admin key every
// fifteen seconds while shown. The key stays in this tab (sessionStorage) and
// goes only in the Authorization header. Everything is written as text.
// Two locks: the server first wants this browser's tradoor session to be the
// admin account's (signed in with Telegram), and only then the key. The key's
// form is not even shown to another account.
'use strict';
(() => {
  const STORE = 'tradoor-admin-key';
  const EVERY_MS = 15_000;
  const $ = (id) => document.getElementById(id);
  /** Its text, and its colour: ok, bad, warn or none. */
  const set = (id, text, tone) => {
    const el = $(id);
    el.textContent = text;
    el.classList.remove('ok', 'bad', 'warn');
    if (tone) el.classList.add(tone);
  };
  const stored = () => {
    try {
      return sessionStorage.getItem(STORE) ?? '';
    } catch {
      return '';
    }
  };
  let key = stored();
  let timer = 0;
  /** This browser's tradoor session, as the app sends it: from the httpOnly cookie, or a token from before. */
  const session = () => {
    try {
      const s = localStorage.getItem('tradoor:session') ?? '';
      return /^[0-9a-f]{64}$/.test(s) ? s : /^[0-9a-f]{16}$/.test(s) ? 'cookie' : '';
    } catch {
      return '';
    }
  };
  /** The headers every admin request carries: the session, and the key once given. */
  const auth = () => ({ ...(session() ? { 'x-tradoor-session': session() } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) });
  /** Whether the server knows this browser as the admin account: null when it could not say. */
  let admitted = false;

  const remember = (value) => {
    key = value;
    try {
      if (value) sessionStorage.setItem(STORE, value);
      else sessionStorage.removeItem(STORE);
    } catch {
      /* a private window: kept for this page alone */
    }
  };
  const n = (v) => (typeof v === 'number' ? v.toLocaleString('en-US') : '–');
  const clock = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const span = (secs) => {
    const d = Math.floor(secs / 86400), h = Math.floor((secs % 86400) / 3600), m = Math.floor((secs % 3600) / 60);
    return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  };
  const pool = (p) => (p ? `${p.inUse} / ${p.max} in use${p.waiting ? ` · ${p.waiting} waiting` : ''}` : '–');

  function locked(note, bad) {
    clearTimeout(timer);
    $('gate').hidden = false;
    $('view').hidden = true;
    $('lock').hidden = true;
    $('form').hidden = !admitted;
    set('gate-note', note, bad ? 'bad' : '');
    if (admitted) $('key').focus();
  }

  /** Not the admin account: no key form, and the key this tab held let go. */
  function refused(note) {
    admitted = false;
    remember('');
    $('key').value = '';
    locked(note, true);
  }

  /** No admin session here: off to the app's home, with nothing said. */
  function away() {
    admitted = false;
    remember('');
    location.replace('/');
  }

  /** The first lock: is this browser signed in as the admin account? */
  async function gate() {
    if (!session()) return away();
    let res;
    try {
      res = await fetch('/api/admin/gate', { headers: auth(), cache: 'no-store' });
    } catch {
      res = null;
    }
    if (res?.status === 404) return refused('The status page is off on this server: set TRADOOR_ADMIN_KEY and restart it.');
    if (res?.status === 429) return refused('Too many refused requests from here: wait a minute.');
    if (res?.status === 403 || res?.status === 401) return away();
    if (!res?.ok) return refused('No answer from the server.');
    admitted = true;
    return true;
  }

  function show(s) {
    document.body.classList.remove('stale');
    $('gate').hidden = true;
    $('view').hidden = false;
    $('lock').hidden = false;
    const u = s.users ?? {};
    set('online', n(u.online));
    set('online-of', `${n(u.signedIn)} signed in`);
    set('recent', n(u.last15m));
    set('today', n(u.today));
    set('peak', typeof u.peakToday === 'number' ? `${n(u.peakToday)} at ${clock(u.peakAt)}` : '–');
    const t = s.telegram ?? {};
    set('bot', t.bot ? '● bot on' : '● no bot set up', t.bot ? 'ok' : 'warn');
    set('accounts', n(t.accounts));
    set('new-today', n(t.newToday));
    set('seen', n(t.seen24h));
    set('chats', n(t.alertChats));
    set('alerts-active', n(t.activeAlerts));
    set('alerts-sent', typeof t.alertsSent === 'number' ? `${n(t.alertsSent)} · ${n(t.alertsSentToday)}` : '–');
    const d = s.discord ?? {};
    set('dc-bot', d.bot ? '● bot on' : '● no bot set up', d.bot ? 'ok' : 'warn');
    set('dc-accounts', typeof d.accounts === 'number' ? `${n(d.accounts)} · ${n(d.browsers)}` : '–');
    set('dc-signins', n(d.signIns));
    set('dc-on', n(d.on));
    set('dc-new', n(d.newToday));
    set('dc-sent', typeof d.sent === 'number' ? `${n(d.sent)} · ${n(d.sentToday)}` : '–');
    set('dc-failed', n(d.failedToday), d.failedToday ? 'warn' : '');
    const w = s.push ?? {};
    set('wp-state', w.running ? '● running' : '● not running', w.running ? 'ok' : 'warn');
    set('wp-devices', typeof w.devices === 'number' ? `${n(w.devices)} · ${n(w.browsers)}` : '–');
    set('wp-kinds', typeof w.devices === 'number' ? `${n(w.apple)} · ${n(w.android)} · ${n(w.desktop)}` : '–');
    set('wp-on', n(w.on));
    set('wp-new', n(w.newToday));
    set('wp-sent', typeof w.sent === 'number' ? `${n(w.sent)} · ${n(w.sentToday)}` : '–');
    set('wp-failed', typeof w.failedToday === 'number' ? `${n(w.failedToday)} · ${n(w.expiredToday)}` : '–', w.failedToday ? 'warn' : '');
    const v = s.server ?? {};
    const db = v.db ?? {};
    set('state', db.ok ? '● ok' : '● database not answering', db.ok ? 'ok' : 'bad');
    set('up', `${v.version ?? '?'} · ${span(v.upSecs ?? 0)}`);
    set('db', db.ok ? `${db.ms} ms` : 'no answer', db.ok ? (db.ms > 200 ? 'warn' : '') : 'bad');
    set('requests', pool(v.requests), v.requests?.waiting ? 'warn' : '');
    set('work', pool(v.work), v.work?.waiting ? 'warn' : '');
    set('memory', typeof v.memoryMb === 'number' ? `${v.memoryMb} MB` : '–');
    set('load', Array.isArray(v.load) ? v.load.map((x) => x.toFixed(2)).join('  ') : '–');
    set('when', `updated ${new Date().toLocaleTimeString('en-GB')}`);
    const fx = s.scripts ?? {};
    set('fx-total', n(fx.total));
    set('fx-authors', n(fx.authors));
    set('fx-public', n(fx.public));
    set('fx-new', n(fx.newToday));
    set('fx-removed', n(fx.removed), fx.removed ? 'warn' : '');
    graph(u.history ?? [], u.sampleMs ?? 300_000, s.now ?? Date.now());
    days(s.notifyDays);
    if (!announced) void announcement();
  }

  // ---- the graph: the most online in each five minutes, the last day.
  const SVG = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs) => {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
  };
  let points = [];
  function graph(history, step, now) {
    const box = $('graph');
    const W = 700, H = 150, top = 8, bottom = 18, left = 30;
    const from = now - 86_400_000;
    points = history.filter((p) => p[0] >= from - step);
    const most = Math.max(4, ...points.map((p) => p[1]));
    // A round top for the scale: 4, 5, 10, 20, 25, 50…
    const nice = [1, 2, 2.5, 5, 10].map((m) => m * 10 ** Math.floor(Math.log10(most))).find((v) => v >= most) ?? most;
    const x = (at) => left + ((at - from) / 86_400_000) * (W - left);
    const y = (v) => top + (1 - v / nice) * (H - top - bottom);
    const parts = [];
    for (let i = 0; i <= 4; i++) {
      const v = (nice * i) / 4;
      parts.push(svg('line', { class: 'grid', x1: left, x2: W, y1: y(v), y2: y(v) }));
      const t = svg('text', { x: left - 6, y: y(v) + 3, 'text-anchor': 'end' });
      t.textContent = Number.isInteger(v) ? String(v) : v.toFixed(1);
      parts.push(t);
    }
    // An hour mark every six hours, on the hour.
    const hour = 3_600_000;
    for (let at = Math.ceil(from / (6 * hour)) * 6 * hour; at <= now; at += 6 * hour) {
      parts.push(svg('line', { class: 'grid', x1: x(at), x2: x(at), y1: top, y2: H - bottom }));
      const t = svg('text', { x: x(at), y: H - 4, 'text-anchor': 'middle' });
      t.textContent = clock(at);
      parts.push(t);
    }
    if (points.length) {
      // Gaps of more than a sample (a restart) are left as gaps.
      let d = '';
      let area = '';
      let run = [];
      const flush = () => {
        if (!run.length) return;
        d += run.map((p, i) => `${i ? 'L' : 'M'}${x(Math.max(p[0], from)).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
        area += `M${x(Math.max(run[0][0], from)).toFixed(1)},${y(0)}` + run.map((p) => `L${x(Math.max(p[0], from)).toFixed(1)},${y(p[1]).toFixed(1)}`).join('') + `L${x(Math.max(run[run.length - 1][0], from)).toFixed(1)},${y(0)}Z`;
        run = [];
      };
      for (const p of points) {
        if (run.length && p[0] - run[run.length - 1][0] > step * 1.5) flush();
        run.push(p);
      }
      flush();
      parts.push(svg('path', { class: 'area', d: area }), svg('path', { class: 'line', d, 'vector-effect': 'non-scaling-stroke' }));
      const last = points[points.length - 1];
      parts.push(svg('circle', { class: 'dot', cx: x(last[0]), cy: y(last[1]), r: 2.5 }));
    } else {
      const t = svg('text', { x: (W + left) / 2, y: H / 2, 'text-anchor': 'middle' });
      t.textContent = 'No samples yet: one is kept every five minutes.';
      parts.push(t);
    }
    box.replaceChildren(...parts);
  }
  $('graph').addEventListener('mousemove', (e) => {
    if (!points.length) return;
    const r = $('graph').getBoundingClientRect();
    const frac = (e.clientX - r.left) / r.width;
    const left = 30 / 700;
    const at = Date.now() - 86_400_000 + ((frac - left) / (1 - left)) * 86_400_000;
    const near = points.reduce((a, p) => (Math.abs(p[0] - at) < Math.abs(a[0] - at) ? p : a));
    set('graph-tip', `${clock(near[0])}: ${n(near[1])} online at most`);
  });
  $('graph').addEventListener('mouseleave', () => set('graph-tip', 'The most online in each five minutes, the last 24 hours.'));

  // ---- alert messages a day, per channel.
  function days(rows) {
    const body = $('nd-rows');
    if (!Array.isArray(rows)) return body.replaceChildren(tr([['Not read.', 'zero', 4]]));
    if (!rows.length) return body.replaceChildren(tr([['None sent this week.', 'zero', 4]]));
    const label = (ms) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' });
    const by = new Map();
    for (const r of rows) {
      if (!by.has(r.day)) by.set(r.day, {});
      by.get(r.day)[r.channel] = r;
    }
    // Sent plain, refused and expired in yellow when there are any, nothing dim.
    const of = (r, keys) => {
      const vs = keys.map((k) => r?.[k] ?? 0);
      const parts = vs.flatMap((v, i) => [...(i ? [el('span', 'zero', ' · ')] : []), el('span', !v ? 'zero' : i ? 'warn' : '', n(v))]);
      return [parts];
    };
    body.replaceChildren(...[...by].sort((a, b) => b[0] - a[0]).map(([day, c]) => tr([[label(day)], of(c.telegram, ['sent']), of(c.discord, ['sent', 'failed']), of(c.push, ['sent', 'failed', 'expired'])])));
  }
  function tr(cells) {
    const row = document.createElement('tr');
    for (const [text, cls, span] of cells) {
      const td = el('td', cls || '', Array.isArray(text) ? undefined : text);
      if (Array.isArray(text)) td.append(...text);
      if (span) td.colSpan = span;
      row.append(td);
    }
    return row;
  }

  // ---- Frost Script moderation: private or public, the last changed first.
  let showing = 'all';
  let kind = 'private';
  let scriptsRead = 0;
  let scriptsAsked = 0;
  const admin = (path, init = {}) => fetch(path, { ...init, cache: 'no-store', headers: { ...auth(), ...(init.body ? { 'content-type': 'application/json' } : {}) } });
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const when = (ms) => new Date(ms).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

  async function scripts() {
    scriptsRead = Date.now();
    // Switched again before this answers: only the last asked is shown.
    const asked = ++scriptsAsked;
    const list = $('fx-list');
    const q = `?public=${kind === 'public'}${showing === 'flagged' ? '&flagged=true' : `&removed=${showing === 'removed'}`}`;
    let res;
    try {
      res = await admin(`/api/admin/scripts${q}`);
    } catch {
      res = null;
    }
    if (asked !== scriptsAsked) return;
    if (!res?.ok) {
      list.replaceChildren(el('div', 'empty', res ? `The server answered ${res.status}.` : 'No answer from the server.'));
      return;
    }
    const { scripts: rows } = await res.json();
    if (asked !== scriptsAsked) return;
    const which = `${showing === 'all' ? '' : `${showing} `}${kind} scripts`;
    // The server gives the newest 300 at most.
    set('fx-summary', rows.length ? `${n(rows.length)} ${which}${rows.length >= 300 ? ', the newest 300' : ''}` : `No ${which}`);
    if (!rows.length) {
      list.replaceChildren(el('div', 'empty', `No ${which}.`));
      return;
    }
    list.replaceChildren(...rows.map(row));
    find();
  }

  /** Only the rows whose name or author holds what is typed. */
  function find() {
    const q = $('fx-find').value.trim().toLowerCase();
    let shown = 0;
    for (const box of $('fx-list').querySelectorAll('.script')) {
      box.hidden = q !== '' && !box.dataset.find.includes(q);
      if (!box.hidden) shown += 1;
    }
    const none = $('fx-list').querySelector('.none');
    if (q && shown === 0 && !none) $('fx-list').append(el('div', 'empty none', 'Nothing matches.'));
    else if ((!q || shown > 0) && none) none.remove();
  }

  function row(s) {
    const box = el('div', 'script');
    box.dataset.find = `${s.name} ${s.author} ${s.authorId} ${s.username ?? ''} ${s.about ?? ''}`.toLowerCase();
    const head = el('div', 'head');
    head.append(el('span', 'name', s.name), el('span', s.public ? 'pub' : 'meta', s.public ? `public as @${s.username ?? '?'}` : 'private'), el('span', 'meta', `by ${s.author} · ${s.authorId} · ${when(s.updated)} · ${(s.size / 1024).toFixed(1)} kB${s.checks ? ' · no mistakes' : ''}`));
    if (!s.checks) head.append(el('span', 'mistake', 'has a mistake'));
    if (s.removed) head.append(el('span', 'gone', `removed${s.why ? `: ${s.why}` : ''}`));
    if (s.public) {
      const shown = el('a', 'meta', 'on the showcase ↗');
      shown.href = `/community.html#${encodeURIComponent(s.id)}`;
      shown.target = '_blank';
      shown.rel = 'noopener';
      head.append(shown);
    }
    const acts = el('span', 'acts');
    const view = el('button', '', 'Source');
    let pre = null;
    view.onclick = async () => {
      if (pre) {
        pre.remove();
        pre = null;
        return;
      }
      const r = await admin(`/api/admin/scripts/${encodeURIComponent(s.id)}`).catch(() => null);
      pre = el('pre', '', r?.ok ? (await r.json()).source : 'Not read.');
      box.append(pre);
    };
    acts.append(view);
    const act = async (action, why) => {
      const r = await admin(`/api/admin/scripts/${encodeURIComponent(s.id)}`, { method: 'POST', body: JSON.stringify({ action, why }) }).catch(() => null);
      if (!r?.ok) alert(`Not done: the server answered ${r ? r.status : 'nothing'}.`);
      void scripts();
      void read();
    };
    if (s.removed) {
      const back = el('button', '', 'Restore');
      back.onclick = () => act('restore');
      acts.append(back);
    } else {
      const off = el('button', 'danger', 'Remove');
      off.title = 'Hidden and run for no one, kept: its author sees why, and Restore brings it back';
      off.onclick = () => {
        const why = prompt(`Remove "${s.name}"? It is kept, and runs for no one. Why, for its author:`, '');
        if (why !== null) void act('remove', why);
      };
      acts.append(off);
    }
    const del = el('button', 'danger', 'Delete');
    del.title = 'Gone for good, for its author too: cannot be undone';
    del.onclick = () => {
      if (confirm(`Delete "${s.name}" for good? This cannot be undone.`)) void act('delete');
    };
    acts.append(del);
    head.append(acts);
    box.append(head);
    if (s.flags?.length) {
      const flags = el('div', 'flags');
      for (const f of s.flags) {
        const tag = el('span', 'flag');
        tag.title = f.text;
        tag.append(el('b', '', f.kind), el('span', '', f.text));
        flags.append(tag);
      }
      box.append(flags);
    }
    if (s.about) box.append(el('p', 'about', s.about));
    return box;
  }

  // ---- script alerts: which script, where, whether the server weighs it, how often it fired.
  async function scriptAlerts() {
    const list = $('sa-list');
    const res = await admin('/api/admin/script-alerts').catch(() => null);
    if (!res?.ok) {
      list.replaceChildren(el('div', 'empty', res ? `The server answered ${res.status}.` : 'No answer from the server.'));
      return;
    }
    const { alerts } = await res.json();
    const on = alerts.filter((a) => a.active).length;
    set('sa-summary', alerts.length ? `Script alerts: ${n(alerts.length)}, ${n(on)} on${alerts.length >= 300 ? ', the newest 300' : ''}` : 'No script alerts');
    if (!alerts.length) {
      list.replaceChildren(el('div', 'empty', 'No script alerts yet.'));
      return;
    }
    list.replaceChildren(
      ...alerts.map((a) => {
        const box = el('div', 'script');
        const where = a.markets > 1 ? `${a.market} and ${a.markets - 1} more` : a.market;
        box.dataset.find = `${a.name ?? ''} ${a.market} ${a.author}`.toLowerCase();
        const head = el('div', 'head');
        head.append(el('span', 'name', a.name || 'A script'), el('span', 'meta', `${where} · ${a.timeframe ?? '?'}`), el('span', a.server ? 'pub' : 'meta', a.server ? 'Server' : 'Browser'));
        if (a.error) head.append(el('span', 'mistake', `stopped: ${a.error}`));
        else if (!a.active) head.append(el('span', 'gone', 'stopped'));
        head.append(el('span', 'meta', `fired ${n(a.fires)}×${a.lastFired ? ` · last ${when(a.lastFired)}` : ''} · by ${a.author} · made ${when(a.created)}`));
        box.append(head);
        return box;
      }),
    );
    findAlerts();
  }

  /** Only the script alerts whose script, market or author holds what is typed. */
  function findAlerts() {
    const q = $('sa-find').value.trim().toLowerCase();
    for (const box of $('sa-list').querySelectorAll('.script')) box.hidden = q !== '' && !box.dataset.find.includes(q);
  }
  $('sa-refresh').addEventListener('click', () => void scriptAlerts());
  $('sa-find').addEventListener('input', findAlerts);

  // ---- indicator alerts: how many, whose, where weighed, the rules most set, and the newest 300.
  let alertsRead = 0;
  let raShow = 'all';
  async function alerts() {
    alertsRead = Date.now();
    void scriptAlerts();
    const list = $('ra-list');
    const res = await admin('/api/admin/rule-alerts').catch(() => null);
    if (!res?.ok) {
      list.replaceChildren(el('div', 'empty', res ? `The server answered ${res.status}.` : 'No answer from the server.'));
      return;
    }
    const { alerts: rows, totals: t, top } = await res.json();
    set('ra-active', n(t.active));
    set('ra-people', n(t.people));
    set('ra-server', `${n(t.server)} · ${n(t.active - t.server)}`);
    set('ra-today', `${n(t.firedToday)} · ${n(t.peopleToday)}`);
    set('ra-ever', `${n(t.all)} · ${n(t.everPeople)}`);
    $('ra-top').replaceChildren(
      ...(top.length
        ? top.map((r) => {
            const row = el('div', 'script');
            const head = el('div', 'head');
            head.append(el('span', 'name', r.rule || 'A rule'), el('span', 'meta', `${n(r.alerts)} on`));
            row.append(head);
            return row;
          })
        : [el('div', 'empty', 'No indicator alerts on.')]),
    );
    set('ra-summary', rows.length ? `Indicator alerts: ${n(t.all)}, ${n(t.active)} on${t.all > rows.length ? `, the newest ${n(rows.length)}` : ''}` : 'No indicator alerts');
    if (!rows.length) {
      list.replaceChildren(el('div', 'empty', 'No indicator alerts yet.'));
      return;
    }
    list.replaceChildren(
      ...rows.map((a) => {
        const box = el('div', 'script');
        const where = a.markets > 1 ? `${a.market} and ${a.markets - 1} more` : a.market;
        box.dataset.find = `${a.name ?? ''} ${a.market} ${a.author}`.toLowerCase();
        box.dataset.state = `${a.active ? 'on' : 'off'} ${a.active ? (a.server ? 'server' : 'browser') : ''}`;
        const head = el('div', 'head');
        head.append(el('span', 'name', a.name || 'A rule'), el('span', 'meta', `${where} · ${a.timeframe ?? '?'}${a.repeat ? ' · every time' : ''}`));
        if (a.active) head.append(el('span', a.server ? 'pub' : 'meta', a.server ? 'Server' : 'Browser'));
        if (a.error) head.append(el('span', 'mistake', `stopped: ${a.error}`));
        else if (!a.active) head.append(el('span', 'gone', a.lastFired ? 'fired, off' : 'off'));
        head.append(el('span', 'meta', `fired ${n(a.fires)}×${a.lastFired ? ` · last ${when(a.lastFired)}` : ''} · by ${a.author}${a.account ? '' : ' (no account)'} · made ${when(a.created)}`));
        box.append(head);
        return box;
      }),
    );
    findRules();
  }

  /** Only the indicator alerts shown by the buttons whose rule, market or author holds what is typed. */
  function findRules() {
    const q = $('ra-find').value.trim().toLowerCase();
    for (const box of $('ra-list').querySelectorAll('.script')) {
      box.hidden = (q !== '' && !box.dataset.find.includes(q)) || (raShow !== 'all' && !box.dataset.state.split(' ').includes(raShow));
    }
  }
  for (const b of document.querySelectorAll('[data-ra]')) {
    b.addEventListener('click', () => {
      raShow = b.dataset.ra;
      for (const o of document.querySelectorAll('[data-ra]')) o.classList.toggle('on', o === b);
      findRules();
    });
  }
  $('ra-refresh').addEventListener('click', () => void alerts());
  $('ra-find').addEventListener('input', findRules);

  // ---- tradoor messenger: the newest messages, each taken down, or all its sender's with a mute.
  let messagesRead = 0;
  async function messages() {
    messagesRead = Date.now();
    const list = $('ms-list');
    const res = await admin('/api/admin/messenger').catch(() => null);
    if (!res?.ok) {
      list.replaceChildren(el('div', 'empty', res ? `The server answered ${res.status}.` : 'No answer from the server.'));
      return;
    }
    const { messages: rows, accountsOnly } = await res.json();
    brake(accountsOnly === true);
    set('ms-summary', rows.length ? `${n(rows.length)} ${rows.length === 1 ? 'message' : 'messages'}` : 'No messages');
    if (!rows.length) {
      list.replaceChildren(el('div', 'empty', 'No messages yet.'));
      return;
    }
    list.replaceChildren(
      ...rows.map((m) => {
        const box = el('div', 'script');
        const head = el('div', 'head');
        head.append(el('span', m.signed ? 'pub' : 'name', m.name), el('span', 'meta', `${m.sender} · ${when(m.at)}`));
        if (m.reports) head.append(el('span', 'gone', `⚑ ${n(m.reports)} ${m.reports === 1 ? 'report' : 'reports'}`));
        const acts = el('span', 'acts');
        const act = async (body, ask) => {
          if (ask && !confirm(ask)) return;
          const r = await admin(`/api/admin/messenger/${m.id}`, { method: 'POST', body: JSON.stringify(body) }).catch(() => null);
          if (!r?.ok) alert(`Not done: the server answered ${r ? r.status : 'nothing'}.`);
          void messages();
        };
        const down = el('button', 'danger', 'Take down');
        down.onclick = () => act({});
        const day = el('button', 'danger', 'All + mute a day');
        day.onclick = () => act({ all: true, hours: 24 }, `Take down every message of ${m.name} and mute them for a day?`);
        const week = el('button', 'danger', 'All + mute a week');
        week.onclick = () => act({ all: true, hours: 168 }, `Take down every message of ${m.name} and mute them for a week?`);
        acts.append(down, day, week);
        head.append(acts);
        box.append(head, el('p', 'about', m.text));
        return box;
      }),
    );
  }
  /** The brake: only signed-in accounts with a username write while it is on. */
  function brake(on) {
    const b = $('ms-brake');
    b.textContent = on ? 'Accounts only: on' : 'Accounts only: off';
    b.setAttribute('aria-pressed', String(on));
    b.classList.toggle('on', on);
  }
  $('ms-brake').addEventListener('click', async () => {
    const on = $('ms-brake').getAttribute('aria-pressed') !== 'true';
    if (on && !confirm('Let only signed-in accounts with a username write? Guests can still read.')) return;
    const r = await admin('/api/admin/messenger-mode', { method: 'POST', body: JSON.stringify({ accountsOnly: on }) }).catch(() => null);
    if (!r?.ok) alert(`Not done: the server answered ${r ? r.status : 'nothing'}.`);
    else brake((await r.json()).accountsOnly === true);
  });
  $('ms-refresh').addEventListener('click', () => void messages());
  $('ms-fold').addEventListener('toggle', () => {
    if ($('ms-fold').open && Date.now() - messagesRead > 5_000) void messages();
  });

  // ---- pictures of charts shared by link: the newest, each taken down.
  let picturesRead = 0;
  async function pictures() {
    picturesRead = Date.now();
    const list = $('pc-list');
    const res = await admin('/api/admin/snapshots').catch(() => null);
    if (!res?.ok) {
      list.replaceChildren(el('div', 'empty', res ? `The server answered ${res.status}.` : 'No answer from the server.'));
      return;
    }
    const { snapshots: rows, count, bytes } = await res.json();
    set('pc-summary', `${n(count)} ${count === 1 ? 'picture' : 'pictures'} shared by link · ${(bytes / 1e6).toFixed(1)} MB`);
    if (!rows.length) {
      list.replaceChildren(el('div', 'empty', 'No pictures yet.'));
      return;
    }
    list.replaceChildren(
      ...rows.map((s) => {
        const box = el('div', 'pr-card');
        const link = el('a');
        link.href = s.path;
        link.target = '_blank';
        link.rel = 'noopener';
        const img = el('img');
        img.src = s.image;
        img.alt = '';
        img.loading = 'lazy';
        link.append(img);
        const what = el('div', 'what');
        what.append(el('div', 'name', s.name), el('div', 'nums', `${s.by ? `@${s.by}` : 'no username'} · ${when(s.at)}`));
        const acts = el('div', 'acts');
        const down = el('button', 'danger');
        down.append(el('span', '', 'Take down'));
        down.onclick = async () => {
          if (!confirm(`Take down ${s.name}? Its link will show nothing.`)) return;
          const r = await admin(`/api/admin/snapshots/${encodeURIComponent(s.id)}`, { method: 'DELETE' }).catch(() => null);
          if (!r?.ok) alert(`Not done: the server answered ${r ? r.status : 'nothing'}.`);
          void pictures();
        };
        acts.append(down);
        box.append(link, what, acts);
        return box;
      }),
    );
  }
  $('pc-refresh').addEventListener('click', () => void pictures());

  // ---- the announcement atop the app: what is up, put up anew, or taken down.
  let announced = false;
  async function announcement() {
    announced = true;
    const r = await admin('/api/admin/announcement').catch(() => null);
    if (!r?.ok) return set('an-state', '● not read', 'bad');
    const { current } = await r.json();
    if (current) {
      $('an-title').value = current.title;
      $('an-body').value = current.body;
      $('an-link').value = current.link ?? '';
      $('an-tone').value = current.tone;
      $('an-place').value = current.place ?? 'bar';
      $('an-image').value = current.image ?? '';
      const ends = current.ends ? `, ends ${when(current.ends)}` : '';
      set('an-state', current.ends && current.ends <= Date.now() ? `● ended ${when(current.ends)}` : `● up since ${when(current.id)}${ends}`, current.ends && current.ends <= Date.now() ? 'warn' : 'ok');
    } else {
      set('an-state', '● none up', 'warn');
    }
  }
  $('an-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { title: $('an-title').value, body: $('an-body').value, link: $('an-link').value || null, tone: $('an-tone').value, place: $('an-place').value, image: $('an-place').value === 'centre' ? $('an-image').value || null : null, days: Number($('an-days').value) };
    const r = await admin('/api/admin/announcement', { method: 'PUT', body: JSON.stringify(body) }).catch(() => null);
    if (r?.ok) {
      set('an-note', 'Published: every reader sees it within a few minutes.');
      void announcement();
    } else {
      const why = r ? (await r.json().catch(() => ({}))).error : null;
      set('an-note', `Not published: ${why ?? 'no answer from the server'}.`, 'bad');
    }
  });
  $('an-down').addEventListener('click', async () => {
    if (!confirm('Take the announcement down for everyone?')) return;
    const r = await admin('/api/admin/announcement', { method: 'DELETE' }).catch(() => null);
    set('an-note', r?.ok ? 'Taken down.' : 'Not taken down: no answer from the server.', r?.ok ? '' : 'bad');
    void announcement();
  });

  // ---- the sponsors' cards: a list with counts, and one form to add or change one.
  let sponsorsRead = 0;
  let editing = null;
  let cards = [];
  const localTime = (ms) => {
    if (!ms) return '';
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
    return d.toISOString().slice(0, 16);
  };
  const fromLocal = (v) => (v ? new Date(v).getTime() : null);
  const day = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  async function sponsors() {
    sponsorsRead = Date.now();
    const r = await admin('/api/admin/promos').catch(() => null);
    if (!r?.ok) return set('pr-summary', 'Sponsor cards: not read', 'bad');
    cards = (await r.json()).promos ?? [];
    drawCards();
  }
  function drawCards() {
    const list = $('pr-list');
    list.replaceChildren();
    const live = cards.filter((c) => c.running).length;
    set('pr-summary', `Sponsor cards · ${cards.length} · ${live} showing`);
    if (!cards.length) {
      const e = document.createElement('div');
      e.className = 'empty';
      e.textContent = 'None yet.';
      list.append(e);
    }
    for (const [i, c] of cards.entries()) {
      const row = document.createElement('div');
      row.className = 'pr-card';
      // Its turn, and arrows to move it up or down the list.
      const place = document.createElement('div');
      place.className = 'place';
      const num = document.createElement('b');
      num.textContent = `#${i + 1}`;
      const move = (by, label) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = by < 0 ? '▲' : '▼';
        b.title = label;
        b.disabled = !cards[i + by];
        b.addEventListener('click', () => void reorder(i, i + by));
        return b;
      };
      place.append(move(-1, 'Show it earlier'), num, move(1, 'Show it later'));
      row.append(place);
      if (c.image) {
        const img = document.createElement('img');
        img.src = c.image;
        img.alt = '';
        row.append(img);
      } else {
        const none = document.createElement('div');
        none.className = 'noimg';
        none.textContent = 'no picture';
        row.append(none);
      }
      const what = document.createElement('div');
      what.className = 'what';
      const head = document.createElement('div');
      head.className = 'head';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = c.title;
      const meta = document.createElement('span');
      meta.className = 'meta';
      const dates = [c.starts ? `from ${day(c.starts)}` : '', c.ends ? `to ${day(c.ends)}` : ''].filter(Boolean).join(' ');
      meta.textContent = [c.sponsor, dates, c.hideIn ? `hidden in ${c.hideIn}` : '', `close after ${c.closeAfter ?? 5} s`].filter(Boolean).join(' · ');
      const state = document.createElement('span');
      state.className = c.running ? 'pub' : 'gone';
      state.textContent = c.running ? 'showing' : !c.onAir ? 'off' : c.ends && c.ends <= Date.now() ? 'ended' : 'not started';
      const acts = document.createElement('span');
      acts.className = 'acts';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => startEdit(c));
      const flip = document.createElement('button');
      flip.type = 'button';
      flip.textContent = c.onAir ? 'Turn off' : 'Turn on';
      flip.addEventListener('click', async () => {
        if (await save(c.id, { ...draftOf(c), onAir: !c.onAir })) drawCards();
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger';
      del.textContent = 'Delete';
      del.addEventListener('click', async () => {
        if (!confirm(`Delete "${c.title}" and its counts?`)) return;
        const r = await admin(`/api/admin/promos/${c.id}`, { method: 'DELETE' }).catch(() => null);
        if (r?.ok) {
          cards = (await r.json()).promos ?? [];
          if (editing === c.id) resetForm();
          drawCards();
        } else set('pr-note', 'Not deleted: no answer from the server.', 'bad');
      });
      acts.append(edit, flip, del);
      head.append(name, state, acts);
      const about = document.createElement('p');
      about.className = 'about';
      about.textContent = c.body;
      const nums = document.createElement('div');
      nums.className = 'nums';
      const rate = c.views ? ` · ${((c.clicks / c.views) * 100).toFixed(1)}% clicked` : '';
      nums.textContent = `${n(c.views)} views · ${n(c.clicks)} clicks${rate}`;
      const meta2 = document.createElement('div');
      meta2.append(meta);
      what.append(head, meta2, about, nums);
      row.append(what);
      list.append(row);
    }
  }
  const draftOf = (c) => ({ sponsor: c.sponsor, title: c.title, body: c.body, link: c.link, cta: c.cta, starts: c.starts, ends: c.ends, hideIn: c.hideIn, onAir: c.onAir, closeAfter: c.closeAfter ?? 5 });
  /** Card `from` moved to `to` in the turn, and the new turn saved. */
  async function reorder(from, to) {
    const ids = cards.map((c) => c.id);
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    const r = await admin('/api/admin/promos/order', { method: 'PUT', body: JSON.stringify({ ids }) }).catch(() => null);
    if (!r?.ok) return set('pr-note', `Order not saved: ${await why(r)}.`, 'bad');
    cards = (await r.json()).promos ?? [];
    set('pr-note', 'Order saved: readers get it within five minutes.');
    drawCards();
  }
  function startEdit(c) {
    editing = c.id;
    $('pr-sponsor').value = c.sponsor;
    $('pr-cta').value = c.cta;
    $('pr-title').value = c.title;
    $('pr-body').value = c.body;
    $('pr-link').value = c.link;
    $('pr-starts').value = localTime(c.starts);
    $('pr-ends').value = localTime(c.ends);
    $('pr-hide').value = c.hideIn;
    $('pr-on').checked = c.onAir;
    $('pr-wait').value = `${c.closeAfter ?? 5}`;
    $('pr-file').value = '';
    $('pr-preview').hidden = !c.image;
    if (c.image) $('pr-preview').src = c.image;
    $('pr-head').textContent = `Change: ${c.title}`;
    $('pr-save').textContent = 'Save';
    $('pr-cancel').hidden = false;
    $('pr-form').scrollIntoView({ behavior: 'smooth' });
  }
  function resetForm() {
    editing = null;
    $('pr-form').reset();
    $('pr-preview').hidden = true;
    $('pr-head').textContent = 'New sponsor card';
    $('pr-save').textContent = 'Add card';
    $('pr-cancel').hidden = true;
  }
  const why = async (r) => (r ? (await r.json().catch(() => ({}))).error ?? `the server answered ${r.status}` : 'no answer from the server');
  /** A card's words saved; a new one first made. True when saved. */
  async function save(id, body) {
    const r = await admin(id ? `/api/admin/promos/${id}` : '/api/admin/promos', { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) }).catch(() => null);
    if (!r?.ok) {
      set('pr-note', `Not saved: ${await why(r)}.`, 'bad');
      return null;
    }
    const answer = await r.json();
    if (answer.promos) cards = answer.promos;
    return id ?? answer.id;
  }
  $('pr-file').addEventListener('change', () => {
    const f = $('pr-file').files[0];
    $('pr-preview').hidden = !f;
    if (f) $('pr-preview').src = URL.createObjectURL(f);
  });
  $('pr-cancel').addEventListener('click', resetForm);
  $('pr-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const file = $('pr-file').files[0];
    if (file && file.size > 1 << 20) return set('pr-note', 'That picture is over a megabyte: shrink it first.', 'bad');
    const body = { sponsor: $('pr-sponsor').value, title: $('pr-title').value, body: $('pr-body').value, link: $('pr-link').value, cta: $('pr-cta').value, starts: fromLocal($('pr-starts').value), ends: fromLocal($('pr-ends').value), hideIn: $('pr-hide').value, onAir: $('pr-on').checked, closeAfter: Number($('pr-wait').value) || 0 };
    const id = await save(editing, body);
    if (!id) return;
    if (file) {
      const r = await fetch(`/api/admin/promos/${id}/image`, { method: 'PUT', cache: 'no-store', headers: { ...auth(), 'content-type': file.type || 'application/octet-stream' }, body: file }).catch(() => null);
      if (!r?.ok) {
        set('pr-note', `Saved, but the picture was not: ${await why(r)}.`, 'bad');
        return void sponsors();
      }
    }
    set('pr-note', 'Saved: readers get it within five minutes.');
    resetForm();
    void sponsors();
  });

  for (const b of document.querySelectorAll('[data-show]')) {
    b.addEventListener('click', () => {
      showing = b.dataset.show;
      for (const x of document.querySelectorAll('[data-show]')) x.classList.toggle('on', x === b);
      void scripts();
    });
  }
  for (const b of document.querySelectorAll('[data-kind]')) {
    b.addEventListener('click', () => {
      kind = b.dataset.kind;
      for (const x of document.querySelectorAll('[data-kind]')) x.classList.toggle('on', x === b);
      void scripts();
    });
  }
  $('fx-refresh').addEventListener('click', () => void scripts());
  $('fx-find').addEventListener('input', find);

  // ---- the order system's use: accounts, and what tradoor's own orders filled.
  let tradingRead = 0;
  const NAMES = { hyperliquid: 'Hyperliquid', lighter: 'Lighter', bitget: 'Bitget', gate: 'Gate', binance: 'Binance', bybit: 'Bybit', okx: 'OKX', bingx: 'BingX', bitunix: 'Bitunix' };
  const usd = (v) => (typeof v !== 'number' ? '–' : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${v.toLocaleString('en-US', { maximumFractionDigits: v < 100 ? 2 : 0, minimumFractionDigits: v > 0 && v < 100 ? 2 : 0 })}`);
  const live = (r) => r.network === 'mainnet';
  /** Said of test money alone: what has no tag is real. */
  const tag = (r) => {
    const t = el('span', 'tag test');
    t.append(el('span', '', r.venue === 'bitget' ? 'demo' : 'test'));
    return t;
  };
  const place = (r) => {
    const s = el('span', 'ex');
    if (NAMES[r.venue]) {
      const logo = el('img');
      logo.alt = '';
      logo.src = `/exchanges/${r.venue}.svg`;
      s.append(logo);
    }
    s.append(el('span', '', NAMES[r.venue] ?? r.venue));
    if (!live(r)) s.append(tag(r));
    return [s];
  };
  // The days counted: a preset (days back from today, 0 for all), or the two dates typed; UTC days, both ends counted.
  let tcDays = 30;
  let tcAll = false;
  const DAY = 86_400_000;
  /** Today's start, UTC, off one look at the clock: two looks a millisecond apart could say yesterday. */
  const today0 = () => Math.floor(Date.now() / DAY) * DAY;
  const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
  const tcQuery = () => {
    const today = today0();
    if (tcDays > 0) return `?from=${today - (tcDays - 1) * DAY}&to=${today}`;
    if (tcDays === 0) return `?from=0&to=${today}`;
    const from = Date.parse($('tc-from').value);
    const to = Date.parse($('tc-to').value);
    return `?from=${Number.isFinite(from) ? from : 0}&to=${Number.isFinite(to) ? to : today}`;
  };
  const tcPick = (days) => {
    tcDays = days;
    for (const b of document.querySelectorAll('.tc-range [data-days]')) b.classList.toggle('on', Number(b.dataset.days) === days);
    void trading();
  };
  for (const b of document.querySelectorAll('.tc-range [data-days]')) b.addEventListener('click', () => tcPick(Number(b.dataset.days)));
  for (const id of ['tc-from', 'tc-to']) $(id).addEventListener('change', () => tcPick(-1));
  async function trading() {
    tradingRead = Date.now();
    void gateCount();
    const res = await admin(`/api/admin/trade-counts${tcQuery()}`).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) : null;
    if (!body) {
      set('tc-state', res ? `● the server answered ${res.status}` : '● no answer', 'bad');
      return;
    }
    set('tc-state', '');
    const rows = body.exchanges ?? [];
    // The dates shown are the range read: for All, from the first fill.
    const first = Math.min(...rows.map((r) => r.since ?? Infinity));
    const from = tcDays === 0 && Number.isFinite(first) ? first - (first % DAY) : body.from;
    $('tc-from').value = ymd(from ?? Date.now());
    $('tc-to').value = ymd(body.to ?? Date.now());
    const span = Math.round(((body.to ?? 0) - (from ?? 0)) / DAY) + 1;
    const inRange = tcDays === 1 ? 'today' : `in ${n(span)} ${span === 1 ? 'day' : 'days'}`;
    set('tc-span', `${n(span)} ${span === 1 ? 'day' : 'days'}, UTC`);
    // Today's part said only when the range reaches today.
    const withToday = (body.to ?? 0) >= today0();
    const plus = (text) => (withToday ? ` · ${text} today` : '');
    const sum = (list, k) => list.reduce((a, r) => a + (r[k] ?? 0), 0);
    // Real money alone: testnets and demo accounts are not counted.
    for (const [key, list] of [['r', rows.filter(live)]]) {
      const stat = (id, value, text, sub) => {
        set(`tc-${key}-${id}`, text);
        $(`tc-${key}-${id}`).classList.toggle('none', !value);
        if (sub !== undefined) set(`tc-${key}-${id}-sub`, sub);
      };
      const accounts = sum(list, 'accounts');
      stat('accounts', accounts, n(accounts), `${n(sum(list, 'tradedMonth'))} active · ${n(sum(list, 'newMonth'))} new ${inRange}`);
      stat('fills', sum(list, 'fillsMonth'), n(sum(list, 'fillsMonth')), tcDays === 1 ? 'today' : `${inRange}${plus(n(sum(list, 'fillsToday')))}`);
      stat('volume', sum(list, 'volumeMonth'), usd(sum(list, 'volumeMonth')), tcDays === 1 ? 'today' : `${inRange}${plus(usd(sum(list, 'volumeToday')))}`);
      stat('fees', sum(list, 'feesRange'), usd(sum(list, 'feesRange')), `${inRange} · ${usd(sum(list, 'fees'))} since the start`);
    }
    const users = Math.max(0, ...rows.map((r) => r.users ?? 0));
    set('tc-users', `${n(users)} tradoor ${users === 1 ? 'account has' : 'accounts have'} connected an exchange.`);
    const date = (ms) => (ms ? new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '–');
    const dim = (v, text) => [text ?? n(v), v ? '' : 'zero'];
    $('tc-rows').replaceChildren(
      ...(rows.length
        ? rows.map((r) => tr([[place(r)], dim(r.accounts), dim(r.tradedMonth), dim(r.fillsMonth), dim(r.volumeMonth, usd(r.volumeMonth)), dim(r.feesRange, usd(r.feesRange)), [r.fillsMonth ? `${Math.round((100 * r.takerRange) / r.fillsMonth)}%` : '–', r.fillsMonth ? '' : 'zero'], [date(r.since), r.since ? 'sub' : 'zero']]))
        : [tr([['No accounts connected yet.', 'zero', 8]])]),
    );
    const label = (ms) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' });
    const days = body.days ?? [];
    // A column an exchange that filled in these days, in the order of the table above, and a row a day, those without a fill too.
    const at = (r) => `${r.venue} ${r.network}`;
    const filled = new Set(days.map(at));
    const columns = [...rows.filter((r) => filled.has(at(r)) && live(r)), ...rows.filter((r) => filled.has(at(r)) && !live(r))];
    const byDay = new Map();
    for (const d of days) byDay.set(d.day, (byDay.get(d.day) ?? new Map()).set(at(d), d));
    const list = [];
    for (let day = Math.max(...byDay.keys()), last = Math.min(...byDay.keys()); day >= last; day -= DAY) {
      const cells = byDay.get(day) ?? new Map();
      const real = [...cells.values()].filter(live);
      list.push({ day, cells, fills: sum(real, 'fills'), volume: sum(real, 'volume') });
    }
    const top = Math.max(1, ...list.map((d) => d.volume));
    const most = Math.max(1, ...days.map((d) => d.volume));
    const named = (r) => `${NAMES[r.venue] ?? r.venue}${live(r) ? '' : ', test money'}`;
    const head = columns.map((r) => {
      const th = el('th', live(r) ? 'of' : 'of test');
      const logo = el('img');
      logo.alt = logo.title = named(r);
      logo.src = `/exchanges/${r.venue}.svg`;
      th.append(logo);
      return th;
    });
    $('tc-days-head').replaceChildren(el('th', '', 'day'), el('th', '', 'fills'), el('th', 'all', 'volume'), ...head);
    const total = (d) => {
      const [line, track, i] = [el('span'), el('span', 'track'), el('i')];
      i.style.width = `${Math.round((100 * d.volume) / top)}%`;
      if (d.volume) track.append(i);
      line.append(track, el('b', d.volume ? '' : 'zero', d.volume ? usd(d.volume) : '–'));
      return [[line], 'all'];
    };
    const row = (d) => {
      const line = tr([[label(d.day), d.cells.size ? '' : 'zero'], dim(d.fills, d.fills ? n(d.fills) : '–'), total(d), ...columns.map((r) => [[], live(r) ? 'of' : 'of test'])]);
      columns.forEach((r, i) => {
        const c = d.cells.get(at(r));
        if (!c) return;
        const box = el('span');
        box.style.setProperty('--part', String(Math.round(8 + (42 * c.volume) / most)));
        box.append(el('b', '', c.volume.toLocaleString('en-US', { style: 'currency', currency: 'USD', notation: 'compact' })));
        line.children[i + 3].append(box);
        line.children[i + 3].title = `${named(r)}, ${label(d.day)}: ${usd(c.volume)}, ${n(c.fills)} ${c.fills === 1 ? 'fill' : 'fills'}`;
      });
      return line;
    };
    // A month of rows at first; the rest at a press, and then for as long as the page is open.
    const shown = tcAll ? list : list.slice(0, 31);
    $('tc-days').replaceChildren(...(list.length ? shown.map(row) : [tr([['No fills in these days.', 'zero', 3]])]));
    $('tc-days-all').hidden = shown.length === list.length;
    $('tc-days-all').firstElementChild.textContent = `Show all ${n(list.length)} days`;
    $('tc-days-all').onclick = () => {
      tcAll = true;
      $('tc-days').replaceChildren(...list.map(row));
      $('tc-days-all').hidden = true;
    };
  }

  // ---- Gate's own count of what came in under tradoor's channel id, for the same days.
  let gateAsked = 0;
  let gateAgain = 0;
  async function gateCount() {
    clearTimeout(gateAgain);
    const asked = ++gateAsked;
    const res = await admin(`/api/admin/gate-channel${tcQuery()}`).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) : null;
    // Other days were asked for since.
    if (asked !== gateAsked) return;
    if (!body) return set('gc-state', res ? `● the server answered ${res.status}` : '● no answer', 'bad');
    // Before Gate has answered once there is nothing to show, not noughts.
    $('gc-on').hidden = !body.configured || !body.readAt;
    $('gc-off').hidden = body.configured;
    if (!body.configured) return set('gc-state', '');
    if (body.reading) set('gc-state', '● reading Gate…', 'warn');
    else if (body.error) set('gc-state', `● ${body.error}`, 'bad');
    else set('gc-state', body.readAt ? `● read ${clock(body.readAt)}` : '', 'ok');
    // Shown again once Gate has been read, while this section is on screen.
    if (body.reading && tab === 'trading') gateAgain = setTimeout(() => void gateCount(), 3_000);

    const rows = body.sources ?? [];
    const days = body.days ?? [];
    const sum = (list, k) => list.reduce((a, r) => a + (r[k] ?? 0), 0);
    const [volume, fees, rebate, own] = [sum(rows, 'volume'), sum(rows, 'fees'), sum(rows, 'rebate'), sum(days, 'ownVolume')];
    const share = (a, b) => (b > 0 ? `${((100 * a) / b).toFixed(1)}%` : '–');
    const stat = (id, value, text, sub) => {
      set(`gc-${id}`, text);
      $(`gc-${id}`).classList.toggle('none', !value);
      set(`gc-${id}-sub`, sub);
    };
    const withToday = tcDays !== 1 && (body.to ?? 0) >= today0();
    stat('rebate', rebate, usd(rebate), `${withToday ? `${usd(body.rebateToday)} today · ` : ''}${usd(body.rebateEver)} since the start`);
    stat('volume', volume, usd(volume), withToday ? `${usd(body.volumeToday)} today` : '');
    stat('fees', fees, usd(fees), fees > 0 ? `${share(rebate, fees)} of them paid back` : '');
    stat('traders', body.traders, n(body.traders), `${n(sum(rows, 'trades'))} trades`);
    set('gc-check', own > 0 ? `tradoor counted ${usd(own)} on Gate in these days; Gate’s own count is ${share(volume, own)} of that.` : 'tradoor counted no volume on Gate in these days.');
    const dim = (v, text) => [text ?? n(v), v ? '' : 'zero'];
    const name = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    $('gc-rows').replaceChildren(
      ...(rows.length ? rows.map((r) => tr([[name(r.source)], dim(r.traders), dim(r.trades), dim(r.volume, usd(r.volume)), dim(r.fees, usd(r.fees)), dim(r.rebate, usd(r.rebate))])) : [tr([['Gate has no trades in these days.', 'zero', 6]])]),
    );
    const label = (ms) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' });
    $('gc-days').replaceChildren(
      ...(days.length ? days.map((d) => tr([[label(d.day)], dim(d.trades), dim(d.volume, usd(d.volume)), dim(d.ownVolume, usd(d.ownVolume)), dim(d.fees, usd(d.fees)), dim(d.rebate, usd(d.rebate))])) : [tr([['No trades in these days.', 'zero', 6]])]),
    );
  }

  // ---- the sections, one shown at a time, kept in the address's #.
  const TABS = ['dashboard', 'scripts', 'alerts', 'messenger', 'pictures', 'sponsors', 'trading'];
  let tab = 'dashboard';
  function open(name) {
    tab = TABS.includes(name) ? name : 'dashboard';
    for (const t of TABS) $(`tab-${t}`).hidden = t !== tab;
    for (const b of document.querySelectorAll('[data-tab]')) {
      b.classList.toggle('on', b.dataset.tab === tab);
      b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    }
    // A list is read only when its section is shown.
    if (key && tab === 'scripts' && Date.now() - scriptsRead > 5_000) void scripts();
    if (key && tab === 'alerts' && Date.now() - alertsRead > 5_000) void alerts();
    if (key && tab === 'pictures' && Date.now() - picturesRead > 5_000) void pictures();
    if (key && tab === 'sponsors' && Date.now() - sponsorsRead > 5_000) void sponsors();
    if (key && tab === 'trading' && Date.now() - tradingRead > 5_000) void trading();
  }
  for (const b of document.querySelectorAll('[data-tab]')) {
    b.addEventListener('click', () => {
      history.replaceState(null, '', b.dataset.tab === 'dashboard' ? location.pathname : `#${b.dataset.tab}`);
      open(b.dataset.tab);
    });
  }
  open(location.hash.slice(1));

  async function read() {
    clearTimeout(timer);
    if (!admitted && !(await gate())) return;
    if (!key) return locked('Admin account confirmed. The key is kept in this tab only, until it is closed.');
    let res;
    try {
      res = await fetch('/api/admin/status', { headers: auth(), cache: 'no-store' });
    } catch {
      res = null;
    }
    if (res?.status === 403) return away();
    if (res?.status === 401 && (await res.clone().json().catch(() => ({}))).signedOut) return away();
    if (res?.status === 401) {
      remember('');
      return locked('That key is not the one the server holds.', true);
    }
    if (res?.status === 404) return locked('The status page is off on this server: set TRADOOR_ADMIN_KEY and restart it.', true);
    if (res?.status === 429) return locked('Too many wrong keys from here: wait a minute.', true);
    if (res?.ok) {
      show(await res.json());
    } else {
      // Kept on screen, faded, with when it was last read.
      document.body.classList.add('stale');
      set('state', res ? `● the server answered ${res.status}` : '● no answer', 'bad');
    }
    if (key && tab === 'scripts' && Date.now() - scriptsRead > 60_000) void scripts();
    if (key && tab === 'alerts' && Date.now() - alertsRead > 60_000) void alerts();
    if (key && tab === 'trading' && Date.now() - tradingRead > 60_000) void trading();
    if (key && tab === 'pictures' && Date.now() - picturesRead > 60_000) void pictures();
    if (key && $('ms-fold').open && Date.now() - messagesRead > 15_000) void messages();
    if (document.visibilityState === 'visible') timer = setTimeout(read, EVERY_MS);
  }

  $('form').addEventListener('submit', (e) => {
    e.preventDefault();
    // Left in the field, so a password manager can offer to keep it.
    if (!admitted) return;
    remember($('key').value.trim());
    void read();
  });
  $('lock').addEventListener('click', () => {
    remember('');
    $('key').value = '';
    locked('Locked. The key is gone from this tab.');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && key) void read();
    else clearTimeout(timer);
  });
  void read();
})();
