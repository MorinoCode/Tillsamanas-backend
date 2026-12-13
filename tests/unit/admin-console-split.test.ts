import { describe, expect, it } from 'vitest';
import { CONSOLE_JS } from '../../src/services/moderationConsole/client';
import { CONSOLE_HTML } from '../../src/services/moderationConsole/markup';
import { renderConsoleHtml } from '../../src/services/moderationConsole/render';
import { CONSOLE_CSS } from '../../src/services/moderationConsole/styles';
import { CONSOLE_COPY } from '../../src/services/moderationConsoleCopy';

/**
 * The console used to be one module with three asset kinds. These assertions
 * keep the split honest: markup cannot absorb styles or behaviour, and the
 * client cannot start resolving a locale per item again.
 */
describe('moderation console assets', () => {
  it('keeps markup, styles and behaviour in separate files', () => {
    expect(CONSOLE_HTML).toContain('<!doctype html>');
    expect(CONSOLE_HTML).not.toContain('<style');
    expect(CONSOLE_HTML).not.toContain('function el(');
    expect(CONSOLE_HTML).not.toContain('color-scheme:light');

    expect(CONSOLE_CSS).toContain(':root{color-scheme:light}');
    expect(CONSOLE_CSS).not.toMatch(/<!doctype|<html|<body|<\/style/);
    expect(CONSOLE_CSS).not.toContain('function el(');

    expect(CONSOLE_JS).toContain('(function () {');
    expect(CONSOLE_JS).not.toMatch(/<!doctype|<html|<body|<section/);
    expect(CONSOLE_JS).not.toContain('color-scheme:light');
  });

  it('resolves the locale once and reuses that copy table for the render', () => {
    for (const locale of ['fa', 'sv', 'en'] as const) {
      const copy = CONSOLE_COPY[locale];
      const html = renderConsoleHtml(locale);
      expect(html).toContain(`<html lang="${locale}" dir="${copy.dir}">`);
      const attribute = /data-copy='([^']*)'/.exec(html)?.[1];
      expect(attribute, `${locale} ships its copy JSON`).toBeTruthy();
      const decoded = attribute!
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      expect(JSON.parse(decoded)).toEqual(copy.strings);
      expect(html).toContain(`>${copy.strings.retry}</button>`);
    }
  });

  it('reads the active locale and builds the formatters only once', () => {
    expect(CONSOLE_JS.match(/getAttribute\('data-locale'\)/g) ?? []).toHaveLength(1);
    expect(CONSOLE_JS.match(/new Intl\.NumberFormat\(/g) ?? []).toHaveLength(1);
    expect(CONSOLE_JS.match(/new Intl\.DateTimeFormat\(/g) ?? []).toHaveLength(1);
    expect(CONSOLE_JS).not.toMatch(/function copy[^}]*data-locale/);
  });
});
