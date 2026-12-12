/**
 * A thin, same-origin operations console.
 *
 * It is deliberately static HTML/CSS/JS served by this API rather than a page
 * rendered by the web app: the browser then talks to the moderation API
 * directly, so `MODERATION_IP_ALLOWLIST` sees the operator's IP instead of a
 * Next.js server's IP. The shell holds no data and no credentials; the
 * moderator session lives in an HttpOnly, SameSite=Strict cookie and every
 * data call is authorised server-side.
 */

import { escapeHtml } from './moderationPages';
import {
  CONSOLE_COPY,
  consoleLocaleFrom,
  resolveConsoleLocale,
  type ConsoleLocale,
  type ConsoleCopyKey,
} from './moderationConsoleCopy';

export {
  CONSOLE_COPY,
  CONSOLE_LOCALE_COOKIE,
  consoleLocaleFrom,
  resolveConsoleLocale,
} from './moderationConsoleCopy';
export type { ConsoleCopy, ConsoleLocale } from './moderationConsoleCopy';

/**
 * Replace every `{{key}}` with an escaped copy string. A missing key would leak
 * a token into the shell, so the renderer fails closed instead.
 */
export function renderConsoleHtml(locale: ConsoleLocale): string {
  const copy = CONSOLE_COPY[locale];
  let html = CONSOLE_HTML.replaceAll('{{lang}}', locale)
    .replaceAll('{{dir}}', copy.dir)
    .replaceAll('{{copyJson}}', escapeHtml(JSON.stringify(copy.strings)))
    .replaceAll('{{current-fa}}', locale === 'fa' ? 'aria-current="page"' : '')
    .replaceAll('{{current-sv}}', locale === 'sv' ? 'aria-current="page"' : '')
    .replaceAll('{{current-en}}', locale === 'en' ? 'aria-current="page"' : '');
  for (const [key, value] of Object.entries(copy.strings) as [ConsoleCopyKey, string][]) {
    html = html.replaceAll(`{{${key}}}`, escapeHtml(value));
  }
  if (/\{\{[a-z][a-zA-Z]*\}\}/.test(html)) {
    throw new Error(`Console shell has an unresolved copy token for ${locale}`);
  }
  return html;
}

export const CONSOLE_HTML = `<!doctype html>
<html lang="{{lang}}" dir="{{dir}}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>{{title}}</title>
<link rel="stylesheet" href="/api/v1/moderation/console.css">
</head>
<body data-locale="{{lang}}" data-dir="{{dir}}" data-copy='{{copyJson}}'>
<a class="skip" href="#main">{{skipToContent}}</a>
<header class="top">
  <h1>{{title}}</h1>
  <nav class="langs" aria-label="{{language}}">
    <a href="?lang=fa" data-lang="fa" lang="fa" hreflang="fa" {{current-fa}}>فارسی</a>
    <a href="?lang=sv" data-lang="sv" lang="sv" hreflang="sv" {{current-sv}}>Svenska</a>
    <a href="?lang=en" data-lang="en" lang="en" hreflang="en" {{current-en}}>English</a>
  </nav>
  <div class="session">
    <div id="who" class="muted"></div>
    <button type="button" id="signout" class="secondary" hidden>{{signOut}}</button>
  </div>
</header>

<main id="main">
  <div id="connection" class="connection" role="status" aria-live="polite" aria-atomic="true" lang="{{lang}}" dir="{{dir}}" hidden>
    <span id="connection-text"></span>
    <button type="button" id="connection-retry" class="secondary">{{retry}}</button>
  </div>

  <section id="login" class="card" hidden>
    <h2>{{signInTitle}}</h2>
    <p class="muted">{{internalNote}}</p>
    <form id="login-form">
      <label>{{email}} <input id="email" type="email" autocomplete="username" required></label>
      <label>{{password}} <input id="password" type="password" autocomplete="current-password" required></label>
      <button type="submit">{{continue}}</button>
      <div id="mfa-step" hidden>
        <label>{{mfaLabel}} <input id="mfa-code" inputmode="text" autocapitalize="characters" spellcheck="false" autocomplete="one-time-code" maxlength="32"></label>
        <button type="button" id="mfa-submit">{{verifySignIn}}</button>
      </div>
      <p id="login-status" class="muted" role="status"></p>
    </form>
  </section>

  <section id="app" hidden>
    <div id="sla" class="banner"></div>
    <div class="stats" id="stats"></div>

    <nav class="tabs" id="tabs">
      <button type="button" data-tab="newest">{{tabsNewest}}</button>
      <button type="button" data-tab="unread">{{tabsUnread}}</button>
      <button type="button" data-tab="urgent">{{tabsUrgent}}</button>
      <button type="button" data-tab="overdue">{{tabsOverdue}}</button>
      <button type="button" data-tab="host">{{tabsHost}}</button>
      <button type="button" data-tab="appeals">{{tabsAppeals}}</button>
      <button type="button" data-tab="auth">{{tabsAuth}}</button>
      <button type="button" data-tab="sessions">{{tabsSessions}}</button>
    </nav>

    <div class="toolbar">
      <span id="status" class="muted" role="status"></span>
      <button type="button" id="load-more" hidden>{{loadMore}}</button>
    </div>

    <div class="table-wrap">
      <table id="list">
        <thead id="list-head"></thead>
        <tbody id="list-body"></tbody>
      </table>
    </div>

    <div id="reauth" class="reauth">
      <p class="muted">{{reauthNote}}</p>
      <label class="reauth-field">{{reauthPassword}}
        <input id="reauth-password" type="password" autocomplete="current-password" placeholder="{{password}}">
      </label>
      <label class="reauth-field">{{reauthCode}}
        <input id="reauth-code" inputmode="text" autocapitalize="characters" spellcheck="false" autocomplete="one-time-code" maxlength="32" placeholder="MFA">
      </label>
      <button type="button" id="reauth-button" class="secondary">{{reauthButton}}</button>
      <span id="reauth-status" class="muted" role="status"></span>
    </div>

    <section id="detail" class="card" hidden>
      <div class="detail-head">
        <h2 id="detail-title"></h2>
        <button type="button" id="detail-close">{{close}}</button>
      </div>
      <dl id="detail-meta" class="meta"></dl>
      <div class="detail-controls">
        <input id="detail-note" type="text" maxlength="2000" placeholder="{{decisionNote}}">
        <label class="check"><input id="detail-hide" type="checkbox"> {{hideTarget}}</label>
      </div>
      <div id="detail-actions" class="actions"></div>
      <pre id="detail-json" hidden></pre>
      <p id="detail-status" class="muted" role="status"></p>
    </section>
  </section>
</main>
<dialog id="confirm" aria-labelledby="confirm-title" aria-describedby="confirm-text">
  <form method="dialog">
    <h2 id="confirm-title">{{confirmTitle}}</h2>
    <p id="confirm-text"></p>
    <div class="actions">
      <button value="cancel" class="secondary" id="confirm-cancel">{{confirmCancel}}</button>
      <button value="confirm" id="confirm-ok">{{confirmAction}}</button>
    </div>
  </form>
</dialog>
<script src="/api/v1/moderation/console.js"></script>
</body>
</html>
`;

export const CONSOLE_CSS = `:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 system-ui,sans-serif;background:#f6f5f2;color:#1c1b19}
.top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px 16px;padding:16px 24px;background:#1c1b19;color:#fff}
.top h1{font-size:18px;margin:0}
.langs{display:flex;gap:2px;margin-inline-start:auto}
.langs a{display:inline-flex;align-items:center;min-height:44px;padding:8px 10px;border-radius:8px;color:#fff;text-decoration:none;font-size:13px;touch-action:manipulation}
.langs a:hover{background:rgba(255,255,255,.16)}
.langs a[aria-current='page']{background:#fff;color:#1c1b19}
.langs a[aria-current='page']:hover{background:#f0ece4}
.skip{position:absolute;inset-inline-start:12px;top:-100px;z-index:10;background:#fff;color:#1c1b19;padding:10px 14px;border-radius:8px;font-weight:700}
.skip:focus{top:12px}
button:focus-visible,input:focus-visible,textarea:focus-visible,a:focus-visible{outline:3px solid #b42318;outline-offset:2px}
.top a:focus-visible{outline-color:#ffd166}
.session{display:flex;align-items:center;gap:10px;min-width:0;max-width:60%}
#who{min-width:0;flex:1;overflow-wrap:anywhere;text-align:end}
#signout{min-height:44px;white-space:nowrap}
.muted{color:#6b675f}
.top .muted{color:#c9c4b8}
main{max-width:1100px;margin:24px auto;padding:0 16px 64px}
.card{background:#fff;border:1px solid #e2ded4;border-radius:12px;padding:16px;margin:16px 0}
h2{font-size:16px;margin:0 0 8px}
form{display:grid;gap:10px;max-width:340px}
label{display:grid;gap:4px;font-weight:600}
input,textarea,button{font:inherit}
input,textarea{padding:8px;border:1px solid #cfc9bc;border-radius:8px}
button{padding:7px 12px;border:1px solid #1c1b19;background:#1c1b19;color:#fff;border-radius:8px;cursor:pointer}
button.secondary{background:#fff;color:#1c1b19}
button:disabled{opacity:.5;cursor:default}
.banner{background:#fff4d6;border:1px solid #e6c66a;border-radius:10px;padding:10px 12px;margin-bottom:12px;font-size:13px}
.connection{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;background:#fff4d6;border:1px solid #e6c66a;border-radius:10px;padding:10px 12px;margin:0 0 16px;font-size:13px}
.connection[hidden]{display:none}
#connection-text{min-width:0;flex:1 1 16rem}
#connection-retry{min-height:44px;min-width:44px}
.stats{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
.stat{background:#fff;border:1px solid #e2ded4;border-radius:10px;padding:8px 12px;font-size:13px}
.stat b{display:block;font-size:18px}
.tabs{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0}
.tabs button{background:#fff;color:#1c1b19;border-color:#cfc9bc}
.tabs button[aria-current='page']{background:#1c1b19;color:#fff;border-color:#1c1b19}
.toolbar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;min-height:34px}
.table-wrap{overflow-x:auto;border:1px solid #e2ded4;border-radius:10px;background:#fff}
table{width:100%;border-collapse:collapse;background:#fff}
th,td{text-align:start;padding:8px 10px;border-bottom:1px solid #efece4;vertical-align:top}
td{overflow-wrap:anywhere}
th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:#6b675f;background:#faf9f6}
tbody tr{cursor:pointer}
tbody tr:hover{background:#faf9f6}
tbody tr.focus{background:#fff6f5;outline:2px solid #b42318;outline-offset:-2px}
td.nowrap{white-space:nowrap}
.meta{display:grid;grid-template-columns:160px 1fr;gap:4px 12px;margin:8px 0 12px}
.detail-controls{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:8px 0}
.detail-controls input[type=text]{flex:1 1 320px}
.reauth{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:8px 0;padding:8px;background:#faf9f6;border:1px solid #efece4;border-radius:8px}
.reauth p{flex:1 0 100%;margin:0}
.reauth label{flex:1 1 180px;min-width:180px;font-weight:600}
.reauth label input{width:100%;min-width:0}
.check{display:flex;align-items:center;gap:8px;font-weight:400;min-height:44px;cursor:pointer}
.meta dt{font-weight:600;color:#6b675f}
.meta dd{margin:0;overflow-wrap:anywhere}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}
.detail-head{display:flex;justify-content:space-between;align-items:center;gap:12px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#faf9f6;border:1px solid #efece4;border-radius:8px;padding:10px;max-height:420px;overflow:auto}
@media (max-width:768px){
  main{margin:16px auto;padding:0 12px 48px}
  .top{padding:12px 16px}
  .session{width:100%;max-width:none;justify-content:space-between;flex-wrap:wrap}
  #who{text-align:start;width:auto;flex:1 1 180px}
  .card{padding:12px;margin:12px 0}
  .meta{grid-template-columns:1fr;gap:2px}
  .meta dt{margin-top:8px}
  .detail-head{align-items:flex-start}
  .detail-controls input[type=text]{flex-basis:100%;width:100%}
  .reauth label{min-width:0;width:100%}
  button,input{min-height:44px}
  button{padding:9px 14px}
  .check input{min-height:0;width:20px;height:20px}
  .table-wrap{overflow:visible;border:0;background:transparent}
  table,thead,tbody,tr,td{display:block;width:100%}
  thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap}
  #list tr{background:#fff;border:1px solid #e2ded4;border-radius:10px;padding:10px 12px;margin-bottom:10px}
  #list td{border:0;padding:4px 0}
  #list td:empty{display:none}
  #list td[data-label]::before{content:attr(data-label);display:block;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#6b675f}
  #list td.nowrap{white-space:normal}
  #list td button{margin-right:6px;margin-top:4px}
}
dialog{border:0;border-radius:12px;padding:0;width:min(440px,calc(100vw - 32px));max-width:calc(100vw - 32px);box-shadow:0 20px 60px rgba(0,0,0,.35)}
dialog::backdrop{background:rgba(0,0,0,.45)}
dialog form{display:grid;gap:12px;padding:20px;background:#fff}
dialog h2{margin:0}
dialog p{margin:0;color:#4a463f;overflow-wrap:anywhere}
dialog .actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin:4px 0 0}
dialog .actions button{min-height:44px}
@media (max-width:480px){
  .reauth label,.reauth button{flex:1 0 100%;width:100%}
  #reauth-status{flex:1 0 100%}
  dialog .actions button{flex:1 1 100%}
}
`;

export const CONSOLE_JS = `(function () {
  'use strict';
  var API = '/api/v1/moderation';
  var challengeToken = '';
  var sessionEpoch = 0;
  var state = { tab: 'newest', rows: [], cursor: null, detailId: null, detailKind: null, focusHostReview: null };
  var loadSeq = 0;
  var statsSeq = 0;
  var rateUrl = '';

  function el(id) { return document.getElementById(id); }
  var strings = {};
  try { strings = JSON.parse(document.body.getAttribute('data-copy') || '{}'); } catch (error) { strings = {}; }
  var locale = document.body.getAttribute('data-locale') || 'en';
  var numberFormat = new Intl.NumberFormat(locale);
  var dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' });
  function copy(name) { return strings[name] || ''; }
  function format(name, vars) {
    return copy(name).replace(/\\{(\\w+)\\}/g, function (match, key) {
      return vars && vars[key] !== undefined ? String(vars[key]) : match;
    });
  }
  function failure(name, status) {
    return Number(status) === 0 ? copy('offline') : format(name, { status: status });
  }
  function number(value) { return numberFormat.format(value || 0); }
  function date(value) { return value ? dateFormat.format(new Date(value)) : ''; }
  function enumKey(prefix, value) {
    return prefix + String(value || '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
  }
  function valueLabel(value) {
    return copy(enumKey('value', value)) || String(value || '');
  }
  function targetLabel(value) {
    return copy(enumKey('target', value)) || String(value || '');
  }
  function reasonLabel(value) {
    return copy(enumKey('reason', value)) || String(value || '');
  }
  function askConfirm(actionKey) {
    var dialog = el('confirm');
    var text = el('confirm-text');
    var cancel = el('confirm-cancel');
    var ok = el('confirm-ok');
    var action = copy(actionKey);
    var message = format('confirmMessage', { action: action });
    if (!dialog || !text || typeof dialog.showModal !== 'function') {
      return Promise.resolve(window.confirm(message));
    }
    text.textContent = message;
    if (ok) ok.textContent = action || copy('confirmAction');
    dialog.returnValue = '';
    dialog.showModal();
    if (cancel) cancel.focus();
    return new Promise(function (resolve) {
      dialog.addEventListener('close', function onClose() {
        resolve(dialog.returnValue === 'confirm');
      }, { once: true });
    });
  }
  function clearConnection() {
    var banner = el('connection');
    rateUrl = '';
    if (banner) banner.hidden = true;
  }
  function showConnection(kind, url) {
    var banner = el('connection');
    var text = el('connection-text');
    if (!banner || !text) return;
    if (kind === 'rate') rateUrl = url || '';
    else rateUrl = '';
    text.textContent = copy(kind === 'rate' ? 'rate' : 'offline');
    banner.hidden = false;
  }
  function connectionFromResponse(response, url) {
    if (response.status === 429) {
      showConnection('rate', url);
    } else if (rateUrl) {
      // A different successful request must not hide the endpoint that is
      // still rate-limited; only a success on that same URL clears it.
      if (url === rateUrl) clearConnection();
    } else if (response.ok) {
      clearConnection();
    }
  }
  function apiFetch(url, init) {
    return fetch(url, init).then(function (response) {
      connectionFromResponse(response, url);
      return response;
    }).catch(function (error) {
      showConnection('offline');
      throw error;
    });
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function txt(value) { return document.createTextNode(value === null || value === undefined ? '' : String(value)); }
  function cell(text, className) {
    var td = document.createElement('td');
    if (className) td.className = className;
    td.appendChild(txt(text));
    return td;
  }
  function button(label, handler, secondary) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (secondary) b.className = 'secondary';
    b.addEventListener('click', handler);
    return b;
  }
  function status(message) { el('detail-status').textContent = message || ''; }
  function setStatus(message) { el('status').textContent = message || ''; }

  function api(path, options) {
    options = options || {};
    var headers = { accept: 'application/json', 'x-requested-with': 'fetch' };
    var epoch = sessionEpoch;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    return apiFetch(API + path, {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (json) {
        // A stale 401 from the previous session must not sign out a newer
        // sign-in that has already replaced the cookie.
        if (response.status === 401 && epoch === sessionEpoch && path.indexOf('/auth/reauth') !== 0) { showSignIn(); }
        if (response.status === 403 && json.code === 'REAUTH_REQUIRED') {
          status(copy('reauthRequired'));
          var reauthStatus = el('reauth-status');
          if (reauthStatus) reauthStatus.textContent = copy('reauthStatusRequired');
          // The queue-level form is outside the detail panel so a host-review
          // row action can recover without opening a report or appeal first.
          var reauth = el('reauth');
          if (reauth) {
            reauth.scrollIntoView({ block: 'nearest' });
            el('reauth-password').focus();
          }
        }
        return { ok: response.ok, status: response.status, json: json };
      });
    }).catch(function () {
      return { ok: false, status: 0, json: {} };
    });
  }

  function showSignIn() {
    sessionEpoch += 1;
    challengeToken = '';
    el('app').hidden = true;
    el('login').hidden = false;
    el('mfa-step').hidden = true;
    el('mfa-code').value = '';
    el('who').textContent = '';
    el('signout').hidden = true;
    el('signout').disabled = false;
  }

  function logOut() {
    var button = el('signout');
    button.disabled = true;
    api('/auth/logout', { method: 'POST' }).then(function (result) {
      button.disabled = false;
      if (result.ok || result.status === 401) {
        showSignIn();
      } else {
        setStatus(failure('couldNotSignOut', result.status));
      }
    });
  }

  function boot() {
    el('login').hidden = true;
    api('/me').then(function (me) {
      if (!me.ok) { showSignIn(); return; }
      el('who').textContent = me.json.data.name + ' <' + me.json.data.email + '>';
      el('app').hidden = false;
      el('signout').hidden = false;
      // The summary and the queue/deep link are independent. A slow or failed
      // stats request must not delay opening an alert-email report link.
      loadStats();
      var params = new URLSearchParams(location.search);
      var report = params.get('report');
      var appeal = params.get('appeal');
      var hostReview = params.get('hostReview');
      if (report) return openReport(report);
      if (appeal) return openAppeal(appeal);
      if (hostReview) {
        state.focusHostReview = hostReview;
        return setTab('host');
      }
      var queue = params.get('queue') || state.tab;
      if (['newest', 'unread', 'urgent', 'overdue'].indexOf(queue) < 0) queue = state.tab;
      return setTab(queue);
    });
  }

  function loadStats() {
    var seq = ++statsSeq;
    return api('/stats').then(function (result) {
      // Two overlapping stats loads can finish out of order; only the latest
      // response may paint the Pending/Unread boxes.
      if (seq !== statsSeq) return;
      if (!result.ok) { showStatsUnavailable(); return; }
      var data = result.json.data;
      var stats = el('stats');
      clear(stats);
      [
        ['statPending', data.pendingReports],
        ['statUnread', data.unreadReports],
        ['statUrgent', data.urgentReports],
        ['statOverdue', data.overdueReports],
        ['statAppeals', data.pendingAppeals],
        ['statHost', data.pendingHostReviews]
      ].forEach(function (pair) {
        var box = document.createElement('div');
        box.className = 'stat';
        var value = document.createElement('b');
        value.appendChild(txt(number(pair[1])));
        box.appendChild(value);
        box.appendChild(txt(copy(pair[0])));
        stats.appendChild(box);
      });
      var sla = data.sla || {};
      el('sla').textContent = format('sla', {
        first: number(sla.firstResponseHours),
        urgent: number(sla.urgentHours),
        owner: sla.owner || copy('unassigned'),
        backup: sla.backup ? format('slaBackup', { name: sla.backup }) : '',
        escalation: sla.escalationEmail || copy('notConfigured'),
        console: sla.consoleUrl || location.origin
      });
    }).catch(function () {
      if (seq !== statsSeq) return;
      showStatsUnavailable();
    });
  }

  function showStatsUnavailable() {
    var stats = el('stats');
    // Never leave the previous counts looking current after a failed refresh.
    clear(stats);
    stats.textContent = copy('summaryUnavailable');
  }

  function setTab(tab) {
    state.tab = tab;
    state.cursor = null;
    var buttons = el('tabs').querySelectorAll('button');
    for (var i = 0; i < buttons.length; i += 1) {
      if (buttons[i].getAttribute('data-tab') === tab) buttons[i].setAttribute('aria-current', 'page');
      else buttons[i].removeAttribute('aria-current');
    }
    return loadList(true);
  }

  function head(columns) {
    var tr = document.createElement('tr');
    columns.forEach(function (name) {
      var th = document.createElement('th');
      th.appendChild(txt(name));
      tr.appendChild(th);
    });
    var thead = el('list-head');
    clear(thead);
    thead.appendChild(tr);
  }

  function renderReportRows(rows) {
    head([copy('colWhen'), copy('colReason'), copy('colTarget'), copy('colRead'), copy('colStatus'), '']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(date(row.createdAt), 'nowrap'));
      tr.appendChild(cell(reasonLabel(row.reason)));
      tr.appendChild(cell(targetLabel(row.targetType) + ' ' + row.targetId));
      tr.appendChild(cell(copy(row.readAt ? 'valueYes' : 'valueNo')));
      tr.appendChild(cell(valueLabel(row.status)));
      var actions = document.createElement('td');
      actions.appendChild(button(copy('open'), function (event) {
        event.stopPropagation();
        openReport(row.id);
      }, true));
      tr.appendChild(actions);
      tr.addEventListener('click', function () { openReport(row.id); });
      body.appendChild(tr);
    });
  }

  /** Give every body cell its column name so the phone card layout can label it. */
  function labelCells() {
    var heads = Array.prototype.map.call(
      el('list-head').querySelectorAll('th'),
      function (th) { return th.textContent; }
    );
    Array.prototype.forEach.call(el('list-body').querySelectorAll('tr'), function (tr) {
      Array.prototype.forEach.call(tr.children, function (td, index) {
        if (heads[index]) td.setAttribute('data-label', heads[index]);
      });
    });
  }

  function renderHostRows(rows) {
    head([copy('colWhen'), copy('colMember'), copy('colNote'), copy('colStatus'), '']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      if (state.focusHostReview && row.id === state.focusHostReview) {
        tr.className = 'focus';
        setTimeout(function () { tr.scrollIntoView({ block: 'center' }); }, 0);
      }
      tr.appendChild(cell(date(row.createdAt), 'nowrap'));
      tr.appendChild(cell((row.user && row.user.name) || row.userId));
      tr.appendChild(cell(row.note || ''));
      tr.appendChild(cell(valueLabel(row.status)));
      var actions = document.createElement('td');
      if (row.status === 'PENDING') {
        actions.appendChild(button(copy('approve'), function (event) {
          event.stopPropagation();
          decideHost(row.id, 'approve');
        }));
        actions.appendChild(button(copy('reject'), function (event) {
          event.stopPropagation();
          decideHost(row.id, 'reject');
        }, true));
      }
      tr.appendChild(actions);
      body.appendChild(tr);
    });
  }

  function renderAppealRows(rows) {
    head([copy('colWhen'), copy('colMember'), copy('colReason'), copy('colStatus'), '']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(date(row.createdAt), 'nowrap'));
      tr.appendChild(cell((row.user && row.user.name) || row.userId));
      tr.appendChild(cell(row.suspensionReason));
      tr.appendChild(cell(valueLabel(row.status)));
      var actions = document.createElement('td');
      if (row.status === 'PENDING') {
        actions.appendChild(button(copy('open'), function (event) {
          event.stopPropagation();
          openAppeal(row.id);
        }));
        actions.appendChild(button(copy('accept'), function (event) {
          event.stopPropagation();
          decideAppeal(row.id, 'accept');
        }));
        actions.appendChild(button(copy('reject'), function (event) {
          event.stopPropagation();
          decideAppeal(row.id, 'reject');
        }, true));
      }
      tr.appendChild(actions);
      body.appendChild(tr);
    });
  }

  function renderAuthRows(rows) {
    head([copy('colWhen'), copy('colEmail'), copy('colEvent'), copy('colIp'), copy('colDetail')]);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(date(row.createdAt), 'nowrap'));
      tr.appendChild(cell(row.email));
      tr.appendChild(cell(row.event));
      tr.appendChild(cell(row.ip || ''));
      tr.appendChild(cell(row.reason || ''));
      body.appendChild(tr);
    });
  }

  function renderSessionRows(rows) {
    head([copy('colCreated'), copy('colIp'), copy('colDevice'), copy('colIdle'), copy('colAbsolute'), copy('colCurrent'), '']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(date(row.createdAt), 'nowrap'));
      tr.appendChild(cell(row.ip || ''));
      tr.appendChild(cell(row.userAgent || ''));
      tr.appendChild(cell(date(row.idleExpiresAt), 'nowrap'));
      tr.appendChild(cell(date(row.absoluteExpiresAt), 'nowrap'));
      tr.appendChild(cell(copy(row.current ? 'valueYes' : (row.revokedAt ? 'valueRevoked' : 'valueNo'))));
      var actions = document.createElement('td');
      if (!row.current && !row.revokedAt) {
        actions.appendChild(button(copy('revoke'), function (event) {
          event.stopPropagation();
          revokeSession(row.id);
        }, true));
      }
      tr.appendChild(actions);
      body.appendChild(tr);
    });
  }

  function loadList(reset) {
    if (reset) { state.rows = []; state.cursor = null; }
    var tab = state.tab;
    var seq = ++loadSeq;
    var path;
    if (state.tab === 'host') path = '/host-reviews';
    else if (state.tab === 'appeals') path = '/appeals?limit=50' + (state.cursor ? '&cursor=' + encodeURIComponent(state.cursor) : '');
    else if (state.tab === 'auth') path = '/auth-events?limit=50';
    else if (state.tab === 'sessions') path = '/auth/sessions';
    else path = '/reports?queue=' + state.tab + '&limit=20' + (state.cursor ? '&cursor=' + encodeURIComponent(state.cursor) : '');
    setStatus(copy('loading'));
    return api(path).then(function (result) {
      // A tab switch while the previous request was in flight must not let the
      // older response repaint the newer queue.
      if (seq !== loadSeq || tab !== state.tab) return;
      if (!result.ok) { setStatus(failure('loadFailed', result.status)); return; }
      var rows = result.json.data || [];
      state.rows = state.rows.concat(rows);
      state.cursor = result.json.nextCursor || null;
      el('load-more').hidden = !state.cursor;
      if (state.tab === 'host') renderHostRows(state.rows);
      else if (state.tab === 'appeals') renderAppealRows(state.rows);
      else if (state.tab === 'auth') renderAuthRows(state.rows);
      else if (state.tab === 'sessions') renderSessionRows(state.rows);
      else renderReportRows(state.rows);
      labelCells();
      setStatus(rows.length === 0 ? copy('empty') : format('rowCount', { count: number(rows.length) }));
    });
  }

  function openReport(id) {
    state.detailId = id;
    state.detailKind = 'report';
    el('detail').hidden = false;
    status(copy('loading'));
    return api('/reports/' + encodeURIComponent(id)).then(function (result) {
      if (!result.ok) { status(failure('loadFailed', result.status)); return; }
      var row = result.json.data;
      el('detail-title').textContent = format('reportTitle', { id: row.id });
      el('detail-note').value = '';
      el('detail-hide').checked = false;
      var meta = el('detail-meta');
      clear(meta);
      [
        [copy('metaCreated'), date(row.createdAt)],
        [copy('metaStatus'), valueLabel(row.status)],
        [copy('metaReason'), reasonLabel(row.reason)],
        [copy('metaDetails'), row.details || ''],
        [copy('metaTarget'), targetLabel(row.targetType) + ' ' + row.targetId],
        [copy('metaTargetUser'), row.targetUserId || ''],
        [copy('metaReporter'), (row.reporter && (row.reporter.name + ' <' + (row.reporter.email || '') + '>')) || row.reporterId],
        [copy('metaReadAt'), row.readAt ? date(row.readAt) : copy('valueUnread')],
        [copy('metaResolution'), row.resolutionNote || '']
      ].forEach(function (pair) {
        var dt = document.createElement('dt');
        dt.appendChild(txt(pair[0]));
        var dd = document.createElement('dd');
        dd.appendChild(txt(pair[1]));
        meta.appendChild(dt);
        meta.appendChild(dd);
      });
      var actions = el('detail-actions');
      clear(actions);
      actions.appendChild(button(copy('markRead'), function () { markRead(row.id); }, true));
      actions.appendChild(button(copy('viewEvidence'), function () { viewEvidence(row.id); }, true));
      if (row.status === 'PENDING') {
        actions.appendChild(button(copy('resolve'), function () { resolveReport(row.id); }));
        actions.appendChild(button(copy('dismiss'), function () { dismissReport(row.id); }, true));
      }
      el('detail-json').hidden = true;
      status('');
    });
  }

  function markRead(id) {
    return api('/reports/' + encodeURIComponent(id) + '/read', { method: 'POST' }).then(function (result) {
      status(result.ok ? copy('markedRead') : copy('couldNotMarkRead'));
      if (result.ok) {
        loadList(true);
        loadStats();
        if (state.detailId === id) {
          refreshDetailReadAt(result.json.data && result.json.data.readAt);
        }
      }
    });
  }

  function refreshDetailReadAt(readAt) {
    var terms = el('detail-meta').querySelectorAll('dt');
    for (var i = 0; i < terms.length; i += 1) {
      if (terms[i].textContent !== copy('metaReadAt')) continue;
      var value = terms[i].nextElementSibling;
      if (value) value.textContent = date(readAt || Date.now());
      return;
    }
  }

  function viewEvidence(id) {
    return api('/reports/' + encodeURIComponent(id) + '/evidence').then(function (result) {
      var pre = el('detail-json');
      pre.hidden = false;
      if (!result.ok) { pre.textContent = failure('couldNotLoadEvidence', result.status); return; }
      pre.textContent = JSON.stringify(result.json.data.evidence, null, 2);
      status(copy('evidenceRecorded'));
    });
  }

  function decisionNote() {
    return el('detail-note').value.trim();
  }

  function resolveReport(id) {
    var note = decisionNote();
    var hideTarget = el('detail-hide').checked;
    return askConfirm('resolve').then(function (confirmed) {
      if (!confirmed) return;
      return api('/reports/' + encodeURIComponent(id) + '/resolve', {
        method: 'POST',
        body: { note: note || undefined, hideTarget: hideTarget }
      }).then(function (result) {
        status(result.ok ? copy('reportResolved') : failure('couldNotResolve', result.status));
        if (result.ok) {
          el('detail').hidden = true;
          loadList(true);
          loadStats();
        }
      });
    });
  }

  function dismissReport(id) {
    var note = decisionNote();
    return askConfirm('dismiss').then(function (confirmed) {
      if (!confirmed) return;
      return api('/reports/' + encodeURIComponent(id) + '/dismiss', {
        method: 'POST',
        body: { note: note || undefined }
      }).then(function (result) {
        status(result.ok ? copy('reportDismissed') : failure('couldNotDismiss', result.status));
        if (result.ok) {
          el('detail').hidden = true;
          loadList(true);
          loadStats();
        }
      });
    });
  }

  function decideHost(id, decision) {
    var action = decision === 'approve' ? 'approve' : 'reject';
    return askConfirm(action).then(function (confirmed) {
      if (!confirmed) return;
      return api('/host-reviews/' + encodeURIComponent(id) + '/' + decision, { method: 'POST' }).then(function (result) {
        setStatus(result.ok ? copy(decision === 'approve' ? 'hostApproved' : 'hostRejected') : failure('couldNotDecide', result.status));
        if (result.ok) {
          loadList(true);
          loadStats();
        }
      });
    });
  }

  function openAppeal(id) {
    state.detailId = id;
    state.detailKind = 'appeal';
    el('detail').hidden = false;
    status(copy('loading'));
    return api('/appeals/' + encodeURIComponent(id)).then(function (result) {
      if (!result.ok) { status(failure('loadFailed', result.status)); return; }
      var row = result.json.data;
      el('detail-title').textContent = format('appealTitle', { id: row.id });
      el('detail-note').value = '';
      el('detail-hide').checked = false;
      var meta = el('detail-meta');
      clear(meta);
      [
        [copy('metaFiled'), date(row.createdAt)],
        [copy('metaStatus'), valueLabel(row.status)],
        [copy('metaMember'), (row.user && (row.user.name + ' <' + (row.user.email || '') + '>')) || row.userId],
        [copy('metaSuspension'), row.suspensionReason],
        [copy('metaSuspendedUntil'), row.suspendedUntil ? date(row.suspendedUntil) : copy('valueReview')],
        [copy('metaMessage'), row.message],
        [copy('metaDecision'), row.decisionNote || '']
      ].forEach(function (pair) {
        var dt = document.createElement('dt');
        dt.appendChild(txt(pair[0]));
        var dd = document.createElement('dd');
        dd.appendChild(txt(pair[1]));
        meta.appendChild(dt);
        meta.appendChild(dd);
      });
      var actions = el('detail-actions');
      clear(actions);
      if (row.status === 'PENDING') {
        actions.appendChild(button(copy('acceptLift'), function () { decideAppeal(row.id, 'accept'); }));
        actions.appendChild(button(copy('reject'), function () { decideAppeal(row.id, 'reject'); }, true));
      }
      el('detail-json').hidden = true;
      status('');
    });
  }

  function decideAppeal(id, decision) {
    var note = decisionNote();
    var action = decision === 'accept' ? 'acceptLift' : 'reject';
    return askConfirm(action).then(function (confirmed) {
      if (!confirmed) return;
      return api('/appeals/' + encodeURIComponent(id) + '/' + decision, {
        method: 'POST',
        body: { note: note || undefined }
      }).then(function (result) {
        status(result.ok ? copy(decision === 'accept' ? 'appealAccepted' : 'appealRejected') : failure('couldNotDecide', result.status));
        if (result.ok) { loadList(true); loadStats(); openAppeal(id); }
      });
    });
  }

  function completeSignIn() {
    sessionEpoch += 1;
    challengeToken = '';
    el('password').value = '';
    el('mfa-code').value = '';
    el('mfa-step').hidden = true;
    el('login-status').textContent = '';
    boot();
  }

  el('login-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var email = el('email').value.trim();
    var password = el('password').value;
    el('login-status').textContent = copy('loginChecking');
    apiFetch(API + '/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ email: email, password: password })
    }).then(function (response) {
      return response.json().then(function (json) {
        if (!response.ok) {
          el('login-status').textContent = json.code === 'MFA_ENROLLMENT_REQUIRED'
            ? copy('mfaNotEnrolled')
            : copy('signInFailed');
          return;
        }
        if (json.data.mfaRequired) {
          challengeToken = json.data.challengeToken;
          el('password').value = '';
          el('mfa-step').hidden = false;
          el('login-status').textContent = copy('enterCode');
          el('mfa-code').focus();
          return;
        }
        completeSignIn();
      });
    }).catch(function () {
      el('login-status').textContent = copy('unreachable');
    });
  });

  el('mfa-submit').addEventListener('click', function () {
    if (!challengeToken) return;
    var code = el('mfa-code').value.trim();
    if (!code) { el('login-status').textContent = copy('enterCode'); return; }
    // Clear the previous failure before the request so a retry cannot look
    // like a failure while a slower success is still in flight.
    el('login-status').textContent = copy('verifying');
    apiFetch(API + '/auth/mfa', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ challengeToken: challengeToken, code: code })
    }).then(function (response) {
      return response.json().then(function (json) {
        if (!response.ok) { el('login-status').textContent = copy('verificationFailed'); return; }
        completeSignIn();
      });
    }).catch(function () {
      el('login-status').textContent = copy('unreachable');
    });
  });

  function reauthenticate() {
    var password = el('reauth-password').value;
    var code = el('reauth-code').value.trim();
    if (!password || !code) { el('reauth-status').textContent = copy('reauthPasswordCode'); return; }
    el('reauth-status').textContent = copy('checking');
    api('/auth/reauth', { method: 'POST', body: { password: password, code: code } }).then(function (result) {
      el('reauth-status').textContent = result.ok
        ? copy('reauthenticated')
        : failure('couldNotReauth', result.status);
      if (result.ok) {
        el('reauth-password').value = '';
        el('reauth-code').value = '';
      }
    });
  }

  function revokeSession(id) {
    askConfirm('revoke').then(function (confirmed) {
      if (!confirmed) return;
      api('/auth/sessions/' + encodeURIComponent(id) + '/revoke', { method: 'POST' }).then(function (result) {
        setStatus(result.ok ? copy('sessionRevoked') : failure('couldNotRevoke', result.status));
        if (result.ok) loadList(true);
      });
    });
  }

  el('reauth-button').addEventListener('click', reauthenticate);
  el('signout').addEventListener('click', logOut);

  el('tabs').addEventListener('click', function (event) {
    var target = event.target;
    if (!target || target.tagName !== 'BUTTON') return;
    setTab(target.getAttribute('data-tab'));
  });
  el('load-more').addEventListener('click', function () { loadList(false); });
  el('connection-retry').addEventListener('click', function () {
    clearConnection();
    if (el('app').hidden) { boot(); return; }
    loadStats();
    loadList(true);
    if (state.detailId && state.detailKind === 'report') openReport(state.detailId);
    else if (state.detailId && state.detailKind === 'appeal') openAppeal(state.detailId);
  });
  window.addEventListener('offline', function () { showConnection('offline'); });
  if (navigator.onLine === false) showConnection('offline');
  el('detail-close').addEventListener('click', function () {
    el('detail').hidden = true;
    state.detailId = null;
    state.detailKind = null;
  });

  // Keep the current report/appeal/queue deep link when the language changes.
  Array.prototype.forEach.call(document.querySelectorAll('.langs a'), function (link) {
    link.addEventListener('click', function (event) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      var url = new URL(location.href);
      url.searchParams.set('lang', link.getAttribute('data-lang'));
      location.assign(url.pathname + url.search + url.hash);
    });
  });

  boot();
})();
`;
