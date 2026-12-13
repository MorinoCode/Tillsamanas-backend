/** The moderation console browser behaviour, served at /moderation/console.js. */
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
