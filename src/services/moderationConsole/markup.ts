/** The moderation console markup: structure only, no styles or behaviour. */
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
    <p id="readonly" class="muted">{{readOnlyNote}}</p>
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

    <section id="detail" class="card" hidden>
      <div class="detail-head">
        <h2 id="detail-title"></h2>
        <button type="button" id="detail-close">{{close}}</button>
      </div>
      <dl id="detail-meta" class="meta"></dl>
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
