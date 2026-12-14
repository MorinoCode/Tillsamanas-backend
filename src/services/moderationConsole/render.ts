import { escapeHtml } from '../moderationPages';
import {
  CONSOLE_COPY,
  type ConsoleCopyKey,
  type ConsoleLocale,
} from '../moderationConsoleCopy';
import { CONSOLE_HTML } from './markup';

/**
 * Replace every `{{key}}` with an escaped copy string. The locale is looked up
 * once for the render; the per-key loop only reads that one copy table. A
 * missing key would leak a token into the shell, so the renderer fails closed.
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
