import { describe, expect, it } from 'vitest';
import { CONSOLE_JS } from '../../src/services/moderationConsole/client';
import { CONSOLE_HTML } from '../../src/services/moderationConsole/markup';
import { renderConsoleHtml } from '../../src/services/moderationConsole/render';
import { CONSOLE_CSS } from '../../src/services/moderationConsole/styles';
import { CONSOLE_COPY } from '../../src/services/moderationConsoleCopy';

/**
 * The console used to be one module with three asset kinds. These assertions
 * keep the split honest: markup cannot absorb styles or behaviour, and the
 * renderer cannot start looking up a locale more than once per request.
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

  it('looks up the locale copy table exactly once per render', () => {
    const original = Object.getOwnPropertyDescriptor(CONSOLE_COPY, 'en');
    expect(original).toBeTruthy();
    let reads = 0;
    Object.defineProperty(CONSOLE_COPY, 'en', {
      configurable: true,
      enumerable: original!.enumerable,
      get() {
        reads += 1;
        return original!.value;
      },
    });
    try {
      const html = renderConsoleHtml('en');
      expect(html).toContain('Moderation console');
      expect(reads).toBe(1);
    } finally {
      Object.defineProperty(CONSOLE_COPY, 'en', original!);
    }
  });

  it('reads the active locale and builds the formatters only once', () => {
    expect(CONSOLE_JS.match(/getAttribute\('data-locale'\)/g) ?? []).toHaveLength(1);
    expect(CONSOLE_JS.match(/new Intl\.NumberFormat\(/g) ?? []).toHaveLength(1);
    expect(CONSOLE_JS.match(/new Intl\.DateTimeFormat\(/g) ?? []).toHaveLength(1);
    expect(CONSOLE_JS).not.toMatch(/function copy[^}]*data-locale/);
  });
});
