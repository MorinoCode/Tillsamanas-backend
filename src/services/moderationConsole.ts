/**
 * A thin, same-origin operations console.
 *
 * It is deliberately static HTML/CSS/JS served by this API rather than a page
 * rendered by the web app: the browser then talks to the moderation API
 * directly, so `MODERATION_IP_ALLOWLIST` sees the operator's IP instead of a
 * Next.js server's IP. The shell holds no data and no credentials; the
 * moderator session lives in an HttpOnly, SameSite=Strict cookie and every
 * data call is authorised server-side.
 *
 * The three assets live in `./moderationConsole/`: `markup.ts` holds the HTML,
 * `styles.ts` holds the CSS and `client.ts` holds the browser behaviour. This
 * module is the stable import surface and the renderer lives next to them.
 */
export { CONSOLE_HTML } from './moderationConsole/markup';
export { CONSOLE_CSS } from './moderationConsole/styles';
export { CONSOLE_JS } from './moderationConsole/client';
export { renderConsoleHtml } from './moderationConsole/render';
export {
  CONSOLE_COPY,
  CONSOLE_LOCALE_COOKIE,
  consoleLocaleFrom,
  resolveConsoleLocale,
} from './moderationConsoleCopy';
export type { ConsoleCopy, ConsoleLocale } from './moderationConsoleCopy';
