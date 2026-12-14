/** The moderation console stylesheet, served at /moderation/console.css. */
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
