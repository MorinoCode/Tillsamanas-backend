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

export const CONSOLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Moderation console</title>
<link rel="stylesheet" href="/api/v1/moderation/console.css">
</head>
<body>
<header class="top">
  <h1>Moderation console</h1>
  <div id="who" class="muted"></div>
</header>

<main>
  <section id="login" class="card" hidden>
    <h2>Moderator sign-in</h2>
    <p class="muted">Internal tool. Access is restricted by network allowlist.</p>
    <form id="login-form">
      <label>Email <input id="email" type="email" autocomplete="username" required></label>
      <label>Password <input id="password" type="password" autocomplete="current-password" required></label>
      <button type="submit">Continue</button>
      <div id="mfa-step" hidden>
        <label>Authenticator or recovery code <input id="mfa-code" inputmode="numeric" autocomplete="one-time-code" maxlength="32"></label>
        <button type="button" id="mfa-submit">Verify and sign in</button>
      </div>
      <p id="login-status" class="muted" role="status"></p>
    </form>
  </section>

  <section id="app" hidden>
    <div id="sla" class="banner"></div>
    <div class="stats" id="stats"></div>

    <nav class="tabs" id="tabs">
      <button type="button" data-tab="newest">Newest</button>
      <button type="button" data-tab="unread">Unread</button>
      <button type="button" data-tab="urgent">Urgent</button>
      <button type="button" data-tab="overdue">Overdue</button>
      <button type="button" data-tab="host">Host reviews</button>
      <button type="button" data-tab="appeals">Appeals</button>
      <button type="button" data-tab="auth">Sign-ins</button>
      <button type="button" data-tab="sessions">Sessions</button>
    </nav>

    <div class="toolbar">
      <span id="status" class="muted" role="status"></span>
      <button type="button" id="load-more" hidden>Load more</button>
    </div>

    <table id="list">
      <thead id="list-head"></thead>
      <tbody id="list-body"></tbody>
    </table>

    <div id="reauth" class="reauth">
      <p class="muted">High-risk actions need a fresh password + authenticator code.</p>
      <input id="reauth-password" type="password" autocomplete="current-password" placeholder="Password">
      <input id="reauth-code" inputmode="numeric" autocomplete="one-time-code" maxlength="32" placeholder="Authenticator or recovery code">
      <button type="button" id="reauth-button" class="secondary">Re-authenticate</button>
      <span id="reauth-status" class="muted" role="status"></span>
    </div>

    <section id="detail" class="card" hidden>
      <div class="detail-head">
        <h2 id="detail-title"></h2>
        <button type="button" id="detail-close">Close</button>
      </div>
      <div id="detail-meta" class="meta"></div>
      <div class="detail-controls">
        <input id="detail-note" type="text" maxlength="2000" placeholder="Decision note (optional)">
        <label class="check"><input id="detail-hide" type="checkbox"> Hide reported target</label>
      </div>
      <div id="detail-actions" class="actions"></div>
      <pre id="detail-json" hidden></pre>
      <p id="detail-status" class="muted" role="status"></p>
    </section>
  </section>
</main>
<script src="/api/v1/moderation/console.js"></script>
</body>
</html>
`;

export const CONSOLE_CSS = `:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 system-ui,sans-serif;background:#f6f5f2;color:#1c1b19}
.top{display:flex;justify-content:space-between;align-items:baseline;gap:16px;padding:16px 24px;background:#1c1b19;color:#fff}
.top h1{font-size:18px;margin:0}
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
.stats{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
.stat{background:#fff;border:1px solid #e2ded4;border-radius:10px;padding:8px 12px;font-size:13px}
.stat b{display:block;font-size:18px}
.tabs{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0}
.tabs button{background:#fff;color:#1c1b19;border-color:#cfc9bc}
.tabs button[aria-current='page']{background:#1c1b19;color:#fff;border-color:#1c1b19}
.toolbar{display:flex;justify-content:space-between;align-items:center;min-height:34px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e2ded4;border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #efece4;vertical-align:top}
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
.reauth input{min-width:180px;flex:1 1 180px}
.check{display:flex;align-items:center;gap:6px;font-weight:400}
.meta dt{font-weight:600;color:#6b675f}
.meta dd{margin:0;overflow-wrap:anywhere}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}
.detail-head{display:flex;justify-content:space-between;align-items:center;gap:12px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#faf9f6;border:1px solid #efece4;border-radius:8px;padding:10px;max-height:420px;overflow:auto}
`;

export const CONSOLE_JS = `(function () {
  'use strict';
  var API = '/api/v1/moderation';
  var challengeToken = '';
  var sessionEpoch = 0;
  var state = { tab: 'newest', rows: [], cursor: null, detailId: null, detailKind: null, focusHostReview: null };
  var loadSeq = 0;
  var statsSeq = 0;

  function el(id) { return document.getElementById(id); }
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
    return fetch(API + path, {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (json) {
        // A stale 401 from the previous session must not sign out a newer
        // sign-in that has already replaced the cookie.
        if (response.status === 401 && epoch === sessionEpoch && path.indexOf('/auth/reauth') !== 0) { signOut(); }
        if (response.status === 403 && json.code === 'REAUTH_REQUIRED') {
          status('Re-authentication required. Use the confirmation fields above, then retry.');
          var reauthStatus = el('reauth-status');
          if (reauthStatus) reauthStatus.textContent = 'Password + authenticator code required.';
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
    });
  }

  function signOut() {
    sessionEpoch += 1;
    challengeToken = '';
    el('app').hidden = true;
    el('login').hidden = false;
    el('mfa-step').hidden = true;
    el('mfa-code').value = '';
    el('who').textContent = '';
  }

  function boot() {
    el('login').hidden = true;
    api('/me').then(function (me) {
      if (!me.ok) { signOut(); return; }
      el('who').textContent = me.json.data.name + ' <' + me.json.data.email + '>';
      el('app').hidden = false;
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
        ['Pending', data.pendingReports],
        ['Unread', data.unreadReports],
        ['Urgent', data.urgentReports],
        ['Overdue', data.overdueReports],
        ['Appeals', data.pendingAppeals],
        ['Host reviews', data.pendingHostReviews]
      ].forEach(function (pair) {
        var box = document.createElement('div');
        box.className = 'stat';
        var value = document.createElement('b');
        value.appendChild(txt(pair[1]));
        box.appendChild(value);
        box.appendChild(txt(pair[0]));
        stats.appendChild(box);
      });
      var sla = data.sla || {};
      el('sla').textContent =
        'SLA: first response ' + sla.firstResponseHours + 'h, urgent ' + sla.urgentHours + 'h. ' +
        'Owner: ' + (sla.owner || 'unassigned') +
        (sla.backup ? ' (backup: ' + sla.backup + ')' : '') +
        '. Escalation: ' + (sla.escalationEmail || 'not configured') +
        '. Console: ' + (sla.consoleUrl || location.origin);
    }).catch(function () {
      if (seq !== statsSeq) return;
      showStatsUnavailable();
    });
  }

  function showStatsUnavailable() {
    var stats = el('stats');
    // Never leave the previous counts looking current after a failed refresh.
    clear(stats);
    stats.textContent = 'Summary unavailable.';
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
    head(['When', 'Reason', 'Target', 'Read', 'Status']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(new Date(row.createdAt).toLocaleString(), 'nowrap'));
      tr.appendChild(cell(row.reason));
      tr.appendChild(cell(row.targetType + ' ' + row.targetId));
      tr.appendChild(cell(row.readAt ? 'yes' : 'no'));
      tr.appendChild(cell(row.status));
      tr.addEventListener('click', function () { openReport(row.id); });
      body.appendChild(tr);
    });
  }

  function renderHostRows(rows) {
    head(['When', 'Member', 'Note', 'Status', '']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      if (state.focusHostReview && row.id === state.focusHostReview) {
        tr.className = 'focus';
        setTimeout(function () { tr.scrollIntoView({ block: 'center' }); }, 0);
      }
      tr.appendChild(cell(new Date(row.createdAt).toLocaleString(), 'nowrap'));
      tr.appendChild(cell((row.user && row.user.name) || row.userId));
      tr.appendChild(cell(row.note || ''));
      tr.appendChild(cell(row.status));
      var actions = document.createElement('td');
      if (row.status === 'PENDING') {
        actions.appendChild(button('Approve', function (event) {
          event.stopPropagation();
          decideHost(row.id, 'approve');
        }));
        actions.appendChild(button('Reject', function (event) {
          event.stopPropagation();
          decideHost(row.id, 'reject');
        }, true));
      }
      tr.appendChild(actions);
      body.appendChild(tr);
    });
  }

  function renderAppealRows(rows) {
    head(['When', 'Member', 'Reason', 'Status', '']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(new Date(row.createdAt).toLocaleString(), 'nowrap'));
      tr.appendChild(cell((row.user && row.user.name) || row.userId));
      tr.appendChild(cell(row.suspensionReason));
      tr.appendChild(cell(row.status));
      var actions = document.createElement('td');
      if (row.status === 'PENDING') {
        actions.appendChild(button('Open', function (event) {
          event.stopPropagation();
          openAppeal(row.id);
        }));
        actions.appendChild(button('Accept', function (event) {
          event.stopPropagation();
          decideAppeal(row.id, 'accept');
        }));
        actions.appendChild(button('Reject', function (event) {
          event.stopPropagation();
          decideAppeal(row.id, 'reject');
        }, true));
      }
      tr.appendChild(actions);
      body.appendChild(tr);
    });
  }

  function renderAuthRows(rows) {
    head(['When', 'Email', 'Event', 'IP', 'Detail']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(new Date(row.createdAt).toLocaleString(), 'nowrap'));
      tr.appendChild(cell(row.email));
      tr.appendChild(cell(row.event));
      tr.appendChild(cell(row.ip || ''));
      tr.appendChild(cell(row.reason || ''));
      body.appendChild(tr);
    });
  }

  function renderSessionRows(rows) {
    head(['Created', 'IP', 'Device', 'Idle expires', 'Absolute expires', 'Current', '']);
    var body = el('list-body');
    clear(body);
    rows.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(new Date(row.createdAt).toLocaleString(), 'nowrap'));
      tr.appendChild(cell(row.ip || ''));
      tr.appendChild(cell(row.userAgent || ''));
      tr.appendChild(cell(new Date(row.idleExpiresAt).toLocaleString(), 'nowrap'));
      tr.appendChild(cell(new Date(row.absoluteExpiresAt).toLocaleString(), 'nowrap'));
      tr.appendChild(cell(row.current ? 'yes' : (row.revokedAt ? 'revoked' : 'no')));
      var actions = document.createElement('td');
      if (!row.current && !row.revokedAt) {
        actions.appendChild(button('Revoke', function (event) {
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
    setStatus('Loading…');
    return api(path).then(function (result) {
      // A tab switch while the previous request was in flight must not let the
      // older response repaint the newer queue.
      if (seq !== loadSeq || tab !== state.tab) return;
      if (!result.ok) { setStatus('Could not load: ' + (result.json.message || result.status)); return; }
      var rows = result.json.data || [];
      state.rows = state.rows.concat(rows);
      state.cursor = result.json.nextCursor || null;
      el('load-more').hidden = !state.cursor;
      if (state.tab === 'host') renderHostRows(state.rows);
      else if (state.tab === 'appeals') renderAppealRows(state.rows);
      else if (state.tab === 'auth') renderAuthRows(state.rows);
      else if (state.tab === 'sessions') renderSessionRows(state.rows);
      else renderReportRows(state.rows);
      setStatus(rows.length + ' row(s)');
    });
  }

  function openReport(id) {
    state.detailId = id;
    state.detailKind = 'report';
    el('detail').hidden = false;
    status('Loading…');
    return api('/reports/' + encodeURIComponent(id)).then(function (result) {
      if (!result.ok) { status('Could not load: ' + (result.json.message || result.status)); return; }
      var row = result.json.data;
      el('detail-title').textContent = 'Report ' + row.id;
      el('detail-note').value = '';
      el('detail-hide').checked = false;
      var meta = el('detail-meta');
      clear(meta);
      [
        ['Created', new Date(row.createdAt).toLocaleString()],
        ['Status', row.status],
        ['Reason', row.reason],
        ['Details', row.details || ''],
        ['Target', row.targetType + ' ' + row.targetId],
        ['Target user', row.targetUserId || ''],
        ['Reporter', (row.reporter && (row.reporter.name + ' <' + (row.reporter.email || '') + '>')) || row.reporterId],
        ['Read at', row.readAt ? new Date(row.readAt).toLocaleString() : 'unread'],
        ['Resolution', row.resolutionNote || '']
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
      actions.appendChild(button('Mark read', function () { markRead(row.id); }, true));
      actions.appendChild(button('View evidence', function () { viewEvidence(row.id); }, true));
      if (row.status === 'PENDING') {
        actions.appendChild(button('Resolve', function () { resolveReport(row.id); }));
        actions.appendChild(button('Dismiss', function () { dismissReport(row.id); }, true));
      }
      el('detail-json').hidden = true;
      status('');
    });
  }

  function markRead(id) {
    return api('/reports/' + encodeURIComponent(id) + '/read', { method: 'POST' }).then(function (result) {
      status(result.ok ? 'Marked read.' : 'Could not mark read.');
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
      if (terms[i].textContent !== 'Read at') continue;
      var value = terms[i].nextElementSibling;
      if (value) value.textContent = new Date(readAt || Date.now()).toLocaleString();
      return;
    }
  }

  function viewEvidence(id) {
    return api('/reports/' + encodeURIComponent(id) + '/evidence').then(function (result) {
      var pre = el('detail-json');
      pre.hidden = false;
      if (!result.ok) { pre.textContent = 'Could not load evidence: ' + (result.json.message || result.status); return; }
      pre.textContent = JSON.stringify(result.json.data.evidence, null, 2);
      status('Evidence view recorded.');
    });
  }

  function decisionNote() {
    return el('detail-note').value.trim();
  }

  function resolveReport(id) {
    var note = decisionNote();
    var hideTarget = el('detail-hide').checked;
    return api('/reports/' + encodeURIComponent(id) + '/resolve', {
      method: 'POST',
      body: { note: note || undefined, hideTarget: hideTarget }
    }).then(function (result) {
      status(result.ok ? 'Report resolved.' : 'Could not resolve: ' + (result.json.message || result.status));
      if (result.ok) {
        el('detail').hidden = true;
        loadList(true);
        loadStats();
      }
    });
  }

  function dismissReport(id) {
    var note = decisionNote();
    return api('/reports/' + encodeURIComponent(id) + '/dismiss', {
      method: 'POST',
      body: { note: note || undefined }
    }).then(function (result) {
      status(result.ok ? 'Report dismissed.' : 'Could not dismiss: ' + (result.json.message || result.status));
      if (result.ok) {
        el('detail').hidden = true;
        loadList(true);
        loadStats();
      }
    });
  }

  function decideHost(id, decision) {
    return api('/host-reviews/' + encodeURIComponent(id) + '/' + decision, { method: 'POST' }).then(function (result) {
      setStatus(result.ok ? 'Host review ' + decision + 'd.' : 'Could not decide: ' + (result.json.message || result.status));
      if (result.ok) {
        loadList(true);
        loadStats();
      }
    });
  }

  function openAppeal(id) {
    state.detailId = id;
    state.detailKind = 'appeal';
    el('detail').hidden = false;
    status('Loading…');
    return api('/appeals/' + encodeURIComponent(id)).then(function (result) {
      if (!result.ok) { status('Could not load: ' + (result.json.message || result.status)); return; }
      var row = result.json.data;
      el('detail-title').textContent = 'Appeal ' + row.id;
      el('detail-note').value = '';
      el('detail-hide').checked = false;
      var meta = el('detail-meta');
      clear(meta);
      [
        ['Filed', new Date(row.createdAt).toLocaleString()],
        ['Status', row.status],
        ['Member', (row.user && (row.user.name + ' <' + (row.user.email || '') + '>')) || row.userId],
        ['Suspension reason', row.suspensionReason],
        ['Suspended until', row.suspendedUntil ? new Date(row.suspendedUntil).toLocaleString() : 'review'],
        ['Message', row.message],
        ['Decision', row.decisionNote || '']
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
        actions.appendChild(button('Accept and lift', function () { decideAppeal(row.id, 'accept'); }));
        actions.appendChild(button('Reject', function () { decideAppeal(row.id, 'reject'); }, true));
      }
      el('detail-json').hidden = true;
      status('');
    });
  }

  function decideAppeal(id, decision) {
    var note = decisionNote();
    return api('/appeals/' + encodeURIComponent(id) + '/' + decision, {
      method: 'POST',
      body: { note: note || undefined }
    }).then(function (result) {
      status(result.ok ? 'Appeal ' + decision + 'ed.' : 'Could not decide: ' + (result.json.message || result.status));
      if (result.ok) { loadList(true); loadStats(); openAppeal(id); }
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
    el('login-status').textContent = 'Checking…';
    fetch(API + '/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ email: email, password: password })
    }).then(function (response) {
      return response.json().then(function (json) {
        if (!response.ok) {
          el('login-status').textContent = json.code === 'MFA_ENROLLMENT_REQUIRED'
            ? 'MFA is not enrolled for this account. Ask an operator to enroll it.'
            : (json.message || 'Sign-in failed');
          return;
        }
        if (json.data.mfaRequired) {
          challengeToken = json.data.challengeToken;
          el('password').value = '';
          el('mfa-step').hidden = false;
          el('login-status').textContent = 'Enter the code from your authenticator app.';
          el('mfa-code').focus();
          return;
        }
        completeSignIn();
      });
    });
  });

  el('mfa-submit').addEventListener('click', function () {
    if (!challengeToken) return;
    var code = el('mfa-code').value.trim();
    if (!code) { el('login-status').textContent = 'Enter an authenticator or recovery code.'; return; }
    // Clear the previous failure before the request so a retry cannot look
    // like a failure while a slower success is still in flight.
    el('login-status').textContent = 'Verifying…';
    fetch(API + '/auth/mfa', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-requested-with': 'fetch' },
      body: JSON.stringify({ challengeToken: challengeToken, code: code })
    }).then(function (response) {
      return response.json().then(function (json) {
        if (!response.ok) { el('login-status').textContent = json.message || 'Verification failed'; return; }
        completeSignIn();
      });
    });
  });

  function reauthenticate() {
    var password = el('reauth-password').value;
    var code = el('reauth-code').value.trim();
    if (!password || !code) { el('reauth-status').textContent = 'Password and code are required.'; return; }
    el('reauth-status').textContent = 'Checking…';
    api('/auth/reauth', { method: 'POST', body: { password: password, code: code } }).then(function (result) {
      el('reauth-status').textContent = result.ok
        ? 'Re-authenticated. Retry the action.'
        : ('Could not re-authenticate: ' + (result.json.message || result.status));
      if (result.ok) {
        el('reauth-password').value = '';
        el('reauth-code').value = '';
      }
    });
  }

  function revokeSession(id) {
    api('/auth/sessions/' + encodeURIComponent(id) + '/revoke', { method: 'POST' }).then(function (result) {
      setStatus(result.ok ? 'Session revoked.' : 'Could not revoke: ' + (result.json.message || result.status));
      if (result.ok) loadList(true);
    });
  }

  el('reauth-button').addEventListener('click', reauthenticate);

  el('tabs').addEventListener('click', function (event) {
    var target = event.target;
    if (!target || target.tagName !== 'BUTTON') return;
    setTab(target.getAttribute('data-tab'));
  });
  el('load-more').addEventListener('click', function () { loadList(false); });
  el('detail-close').addEventListener('click', function () {
    el('detail').hidden = true;
    state.detailId = null;
    state.detailKind = null;
  });

  boot();
})();
`;
