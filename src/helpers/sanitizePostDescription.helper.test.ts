import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../lib/httpErrors';
import {
  articleHtmlHasContent,
  plainTextFromHtml,
  sanitizePostArticleHtml,
  sanitizePostDescriptionHtml,
} from './sanitizePostDescription.helper';

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

function expectValidationError(fn: () => unknown, message: string) {
  const err = captureError(fn);
  expect(err).toBeInstanceOf(HttpError);
  const http = err as HttpError;
  expect(http.statusCode).toBe(400);
  expect(http.code).toBe('VALIDATION_ERROR');
  expect(http.message).toBe(message);
}

/** Anchors produced by the sanitizer, as [href, target, rel] tuples. */
function anchorsOf(html: string) {
  const $ = cheerio.load(html);
  return $('a')
    .toArray()
    .map((el) => ({
      href: $(el).attr('href'),
      target: $(el).attr('target'),
      rel: $(el).attr('rel'),
      text: $(el).text(),
    }));
}

describe('sanitizePostDescriptionHtml (H2) — short-post description', () => {
  describe('allowlist behaviour', () => {
    it('keeps allowed formatting tags untouched', () => {
      const html =
        '<p>Olá <strong>mundo</strong> <b>b</b> <em>e</em> <i>i</i> <u>u</u><br>fim</p>' +
        '<ul><li>um</li></ul><ol><li>dois</li></ol>';
      expect(sanitizePostDescriptionHtml(html)).toBe(html);
    });

    it('unwraps tags outside the allowlist but keeps their text', () => {
      expect(sanitizePostDescriptionHtml('<div><span><p>n<b>b</b></p></span></div>')).toBe(
        '<p>n<b>b</b></p>'
      );
      expect(sanitizePostDescriptionHtml('<h2>Título</h2><blockquote>citação</blockquote>')).toBe(
        'Títulocitação'
      );
    });

    it('drops every attribute on non-anchor tags (style, class, id, on*)', () => {
      expect(
        sanitizePostDescriptionHtml('<p style="color:red" class="x" id="y" onclick="alert(1)">s</p>')
      ).toBe('<p>s</p>');
    });

    it('removes media/embeds that are not allowed in a description', () => {
      expect(sanitizePostDescriptionHtml('<img src=x onerror=alert(1)>')).toBe('');
      expect(sanitizePostDescriptionHtml('<p>a</p><img src="https://ok.example/a.png">')).toBe(
        '<p>a</p>'
      );
      expect(
        sanitizePostDescriptionHtml('<p>a</p><iframe src="https://www.youtube.com/embed/x"></iframe>')
      ).toBe('<p>a</p>');
      expect(sanitizePostDescriptionHtml('<p>a</p><video src="https://ok.example/a.mp4"></video>')).toBe(
        '<p>a</p>'
      );
    });

    it('removes svg, math, form, object and embed payloads without executable attributes', () => {
      expect(sanitizePostDescriptionHtml('<svg onload=alert(1)><circle/></svg>')).toBe('');
      expect(
        sanitizePostDescriptionHtml(
          '<p>a</p><object data="//evil"></object><embed src="//evil"><form action="//evil"><input name=x></form>'
        )
      ).toBe('<p>a</p>');
      expect(sanitizePostDescriptionHtml('<p>x</p><button onclick=alert(1)>b</button>')).toBe(
        '<p>x</p>b'
      );
    });

    it('drops comments, <template> contents and head-level meta/link/base elements', () => {
      expect(sanitizePostDescriptionHtml('<!-- c --><p>x</p>')).toBe('<p>x</p>');
      expect(
        sanitizePostDescriptionHtml('<p>a</p><template><img src=x onerror=alert(1)></template>')
      ).toBe('<p>a</p>');
      expect(
        sanitizePostDescriptionHtml('<meta http-equiv="refresh" content="0;url=//evil"><p>x</p>')
      ).toBe('<p>x</p>');
      expect(sanitizePostDescriptionHtml('<p>x</p><link rel=stylesheet href="//evil">')).toBe('<p>x</p>');
    });

    it('closes unbalanced markup instead of leaking it', () => {
      expect(sanitizePostDescriptionHtml('<p>unclosed <b>bold')).toBe('<p>unclosed <b>bold</b></p>');
    });

    it('returns an empty string for non-string input', () => {
      expect(sanitizePostDescriptionHtml(undefined as never)).toBe('');
      expect(sanitizePostDescriptionHtml(null as never)).toBe('');
      expect(sanitizePostDescriptionHtml(42 as never)).toBe('');
    });
  });

  describe('<a href> safety', () => {
    it.each([
      ['plain javascript:', '<a href="javascript:alert(1)">x</a>'],
      ['mixed case + leading spaces', '<a href="  JaVaScRiPt:alert(1)">x</a>'],
      ['entity-encoded scheme', '<a href="jav&#x61;script:alert(1)">x</a>'],
      ['entity-encoded leading tab', '<a href="&#x09;javascript:alert(1)">x</a>'],
      ['vbscript:', '<a href="vbscript:msgbox(1)">x</a>'],
      ['data: URL', '<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>'],
      ['mailto:', '<a href="mailto:a@b.c">x</a>'],
      ['bare relative path', '<a href="evil.html">x</a>'],
    ])('removes the href but keeps the link text: %s', (_label, html) => {
      expect(sanitizePostDescriptionHtml(html)).toBe('<a>x</a>');
    });

    it('keeps http, https and site-relative hrefs', () => {
      expect(sanitizePostDescriptionHtml('<a href="https://ok.example/p?q=1">a</a>')).toBe(
        '<a href="https://ok.example/p?q=1">a</a>'
      );
      expect(sanitizePostDescriptionHtml('<a href="http://ok.example">a</a>')).toBe(
        '<a href="http://ok.example">a</a>'
      );
      expect(sanitizePostDescriptionHtml('<a href="/post/slug">a</a>')).toBe('<a href="/post/slug">a</a>');
    });

    it('strips on* handlers from anchors', () => {
      expect(
        sanitizePostDescriptionHtml('<a href="https://ok.example" onclick="x()" onmouseover="y()">x</a>')
      ).toBe('<a href="https://ok.example">x</a>');
    });

    // R8 — isSafeHref accepts anything starting with "/", including protocol-relative "//host".
    describe('protocol-relative / backslash URLs are off-site, not "site-relative"', () => {
      it.each([
        ['//attacker.example', '<a href="//attacker.example">x</a>'],
        ['//attacker.example/path?x=1', '<a href="//attacker.example/path?x=1">x</a>'],
        ['/\\attacker.example (browsers treat \\ as /)', '<a href="/\\attacker.example">x</a>'],
        ['/<TAB>/attacker.example (browsers strip tabs)', '<a href="/\t/attacker.example">x</a>'],
      ])('removes href %s', (_label, html) => {
        expect(sanitizePostDescriptionHtml(html)).toBe('<a>x</a>');
      });
    });

    // R8 — `target` passes through unfiltered and `rel` is never enforced.
    describe('target=_blank must not allow reverse tabnabbing', () => {
      it.each([
        '<a href="https://ok.example" target="_blank">x</a>',
        '<a href="https://ok.example" target="_blank" rel="">x</a>',
        '<a href="https://ok.example" target="_blank" rel="opener">x</a>',
      ])('either drops target=_blank or forces rel=noopener: %s', (html) => {
        const [anchor] = anchorsOf(sanitizePostDescriptionHtml(html));
        expect(anchor?.href).toBe('https://ok.example');
        expect(anchor?.text).toBe('x');
        if (anchor?.target === '_blank') {
          expect(anchor.rel ?? '').toMatch(/\bnoopener\b/);
        } else {
          expect(anchor?.target).toBeUndefined();
        }
      });
    });
  });

  describe('script / style elements', () => {
    it('drops a <script> placed first (parser moves it to <head>, which is not serialized)', () => {
      expect(sanitizePostDescriptionHtml('<script>alert(1)</script><p>x</p>')).toBe('<p>x</p>');
      expect(sanitizePostDescriptionHtml('<style>body{display:none}</style><p>x</p>')).toBe('<p>x</p>');
    });

    // Cheerio/domhandler reports <script>/<style> with type "script"/"style" (not "tag"), so the
    // `el.type !== 'tag'` early-return skips them and they survive in <body>. Confirmed by probe:
    //   '<p>hi<script>alert(1)</script></p>' → '<p>hi<script>alert(1)</script></p>'
    describe('executable/stylesheet elements in <body> are removed', () => {
      it.each([
        ['inline script inside <p>', '<p>hi<script>alert(1)</script></p>'],
        ['script after a paragraph', '<p>x</p><script>alert(1)</script>'],
        ['upper-case SCRIPT tag', '<p>x</p><SCRIPT>alert(1)</SCRIPT>'],
        ['external script with handlers', '<p>x</p><script src="//evil/x.js" onerror="x()"></script>'],
        ['style after a paragraph', '<p>x</p><style>@import url(//evil/x.css)</style>'],
      ])('%s', (_label, html) => {
        const out = sanitizePostDescriptionHtml(html);
        expect(out).not.toMatch(/<\s*script/i);
        expect(out).not.toMatch(/<\s*style/i);
        expect(out).not.toMatch(/onerror|src="\/\/evil/i);
        expect(out).toContain('<p>');
      });
    });
  });

  describe('plain-text length limit (2000)', () => {
    it('accepts exactly 2000 plain characters', () => {
      const out = sanitizePostDescriptionHtml(`<p>${'a'.repeat(2000)}</p>`);
      expect(out).toBe(`<p>${'a'.repeat(2000)}</p>`);
    });

    it('rejects 2001 plain characters with the exact VALIDATION_ERROR', () => {
      expectValidationError(
        () => sanitizePostDescriptionHtml(`<p>${'a'.repeat(2001)}</p>`),
        'Description plain text exceeds the maximum of 2000 characters'
      );
    });

    it('does not count markup or disallowed-tag wrappers, only text', () => {
      const html = `<p><strong><em>${'a'.repeat(2000)}</em></strong></p>`;
      expect(() => sanitizePostDescriptionHtml(html)).not.toThrow();
      const wrapped = `<div class="x"><span>${'b'.repeat(2000)}</span></div>`;
      expect(() => sanitizePostDescriptionHtml(wrapped)).not.toThrow();
    });

    it('collapses whitespace runs before measuring', () => {
      const html = `<p>a${' \n\t '.repeat(3000)}b</p>`;
      expect(() => sanitizePostDescriptionHtml(html)).not.toThrow();
    });

    it('measures text of unwrapped tags (cannot hide text in disallowed elements)', () => {
      expectValidationError(
        () => sanitizePostDescriptionHtml(`<div>${'a'.repeat(2001)}</div>`),
        'Description plain text exceeds the maximum of 2000 characters'
      );
    });
  });
});

describe('sanitizePostArticleHtml (H2) — in-app article', () => {
  describe('allowlist behaviour', () => {
    it('keeps headings h2/h3, quotes, hr, lists and inline formatting', () => {
      const html =
        '<h2>Título</h2><h3>Sub</h3><p>texto <strong>forte</strong></p>' +
        '<blockquote>cita</blockquote><hr><ul><li>x</li></ul>';
      expect(sanitizePostArticleHtml(html)).toBe(html);
    });

    it('unwraps h1 and other unknown tags, keeping the text', () => {
      expect(sanitizePostArticleHtml('<h1>t</h1><h2>h2</h2>')).toBe('t<h2>h2</h2>');
    });

    it('keeps the class on <figure> only and drops figcaption markup', () => {
      expect(
        sanitizePostArticleHtml(
          '<figure class="x" style="x:y"><img src="https://ok.example/a.png"><figcaption>cap</figcaption></figure>'
        )
      ).toBe('<figure class="x"><img src="https://ok.example/a.png">cap</figure>');
    });
  });

  describe('<img>', () => {
    it('keeps only src/alt/loading/class and drops onerror, srcset, width, style', () => {
      expect(
        sanitizePostArticleHtml(
          '<img src="https://ok.example/a.png" alt="x" loading="lazy" class="c" onerror="x()" srcset="a 1x" width="3" style="y:z">'
        )
      ).toBe('<img src="https://ok.example/a.png" alt="x" loading="lazy" class="c">');
    });

    it('accepts http (local WP media) and site-relative src', () => {
      expect(sanitizePostArticleHtml('<img src="http://localhost/wp-content/uploads/a.png">')).toBe(
        '<img src="http://localhost/wp-content/uploads/a.png">'
      );
      expect(sanitizePostArticleHtml('<img src="/wp-content/uploads/a.png">')).toBe(
        '<img src="/wp-content/uploads/a.png">'
      );
    });

    it.each([
      ['javascript:', '<img src="javascript:alert(1)">'],
      ['data: svg', '<img src="data:image/svg+xml;base64,AAA">'],
      ['no src', '<img alt="x">'],
      ['empty src', '<img src="">'],
    ])('removes the whole element when src is unsafe: %s', (_label, html) => {
      expect(sanitizePostArticleHtml(html)).toBe('');
    });

    it('removes an image whose src is protocol-relative (//host)', () => {
      expect(sanitizePostArticleHtml('<img src="//attacker.example/p.png">')).toBe('');
    });
  });

  describe('<video>', () => {
    it('forces controls on a safe video and drops autoplay/on* attributes', () => {
      expect(sanitizePostArticleHtml('<video src="https://ok.example/a.mp4"></video>')).toBe(
        '<video src="https://ok.example/a.mp4" controls=""></video>'
      );
      expect(
        sanitizePostArticleHtml(
          '<video src="https://ok.example/a.mp4" controls autoplay onplay="x()" loop></video>'
        )
      ).toBe('<video src="https://ok.example/a.mp4" controls=""></video>');
    });

    it('keeps safe poster/preload/width/height and removes an unsafe poster only', () => {
      expect(
        sanitizePostArticleHtml(
          '<video src="https://ok.example/a.mp4" poster="https://ok.example/p.jpg" preload="none" width="640" height="360"></video>'
        )
      ).toBe(
        '<video src="https://ok.example/a.mp4" poster="https://ok.example/p.jpg" preload="none" width="640" height="360" controls=""></video>'
      );
      expect(
        sanitizePostArticleHtml('<video src="https://ok.example/a.mp4" poster="javascript:alert(1)"></video>')
      ).toBe('<video src="https://ok.example/a.mp4" controls=""></video>');
    });

    it.each([
      ['data: src', '<video src="data:video/mp4;base64,AA"></video>'],
      ['javascript: src', '<video src="javascript:alert(1)"></video>'],
      ['no src (only <source> child, which is not allowed)', '<video><source src="https://ok.example/a.mp4"></video>'],
    ])('removes the element: %s', (_label, html) => {
      expect(sanitizePostArticleHtml(html)).toBe('');
    });

    it('removes a video whose src is protocol-relative (//host)', () => {
      expect(sanitizePostArticleHtml('<video src="//attacker.example/a.mp4"></video>')).toBe('');
    });
  });

  describe('<iframe> embeds', () => {
    it.each([
      ['youtube.com', 'https://www.youtube.com/embed/abc'],
      ['youtube.com (no www)', 'https://youtube.com/embed/abc'],
      ['youtube-nocookie.com', 'https://www.youtube-nocookie.com/embed/abc'],
      ['vimeo player', 'https://player.vimeo.com/video/1'],
    ])('keeps an https embed from %s', (_label, src) => {
      expect(sanitizePostArticleHtml(`<iframe src="${src}"></iframe>`)).toBe(`<iframe src="${src}"></iframe>`);
    });

    it.each([
      ['look-alike suffix host', 'https://youtube.com.evil/embed/x'],
      ['allowed name as subdomain of attacker', 'https://www.youtube.com.evil.com/embed/x'],
      ['userinfo confusion', 'https://youtube.com@evil.com/x'],
      ['unrelated host', 'https://evil.com/'],
      ['plain http YouTube', 'http://www.youtube.com/embed/abc'],
      ['vimeo.com (not the player host)', 'https://vimeo.com/1'],
      ['javascript:', 'javascript:alert(1)'],
      ['data: html', 'data:text/html,<script>alert(1)</script>'],
      ['protocol-relative', '//www.youtube.com/embed/abc'],
    ])('removes the whole iframe: %s', (_label, src) => {
      expect(sanitizePostArticleHtml(`<p>t</p><iframe src="${src}"></iframe>`)).toBe('<p>t</p>');
    });

    it('removes an iframe without src', () => {
      expect(sanitizePostArticleHtml('<p>t</p><iframe></iframe>')).toBe('<p>t</p>');
    });

    it('drops srcdoc and on* attributes on an otherwise valid embed', () => {
      expect(
        sanitizePostArticleHtml(
          '<iframe src="https://www.youtube.com/embed/abc" srcdoc="<script>1</script>" onload="x()" allowfullscreen></iframe>'
        )
      ).toBe('<iframe src="https://www.youtube.com/embed/abc" allowfullscreen=""></iframe>');
    });
  });

  describe('links', () => {
    it('applies the same href rules as descriptions', () => {
      expect(sanitizePostArticleHtml('<a href="javascript:alert(1)">x</a>')).toBe('<a>x</a>');
      expect(sanitizePostArticleHtml('<a href="https://ok.example">x</a>')).toBe(
        '<a href="https://ok.example">x</a>'
      );
    });

    it('removes protocol-relative hrefs', () => {
      expect(sanitizePostArticleHtml('<a href="//attacker.example">x</a>')).toBe('<a>x</a>');
    });

    it('target=_blank either dropped or paired with rel=noopener', () => {
      const [anchor] = anchorsOf(
        sanitizePostArticleHtml('<a href="https://ok.example" target="_blank">x</a>')
      );
      expect(anchor?.href).toBe('https://ok.example');
      if (anchor?.target === '_blank') {
        expect(anchor.rel ?? '').toMatch(/\bnoopener\b/);
      } else {
        expect(anchor?.target).toBeUndefined();
      }
    });
  });

  describe('script / style elements', () => {
    it('drops a leading <script> (moved to <head> by the parser)', () => {
      expect(sanitizePostArticleHtml('<script>alert(1)</script><p>x</p>')).toBe('<p>x</p>');
    });

    describe('executable/stylesheet elements in <body> are removed', () => {
      it.each([
        ['script after a heading', '<h2>t</h2><script>alert(1)</script>'],
        ['inline script in a paragraph', '<p>hi<script>alert(1)</script></p>'],
        ['upper-case SCRIPT', '<p>x</p><SCRIPT>alert(1)</SCRIPT>'],
        ['script with src + onerror', '<p>x</p><script src="//evil/x.js" onerror="x()"></script>'],
        ['style with @import', '<p>x</p><style>@import url(//evil/x.css)</style>'],
      ])('%s', (_label, html) => {
        const out = sanitizePostArticleHtml(html);
        expect(out).not.toMatch(/<\s*script/i);
        expect(out).not.toMatch(/<\s*style/i);
        expect(out).not.toMatch(/onerror|src="\/\/evil/i);
      });
    });
  });

  describe('plain-text length limit (50 000)', () => {
    it('accepts exactly 50 000 plain characters', () => {
      expect(() => sanitizePostArticleHtml(`<p>${'a'.repeat(50_000)}</p>`)).not.toThrow();
    });

    it('rejects 50 001 plain characters with the exact VALIDATION_ERROR', () => {
      expectValidationError(
        () => sanitizePostArticleHtml(`<p>${'a'.repeat(50_001)}</p>`),
        'Article plain text exceeds the maximum of 50000 characters'
      );
    });

    it('does not apply the 2000-character description limit to articles', () => {
      expect(() => sanitizePostArticleHtml(`<p>${'a'.repeat(2001)}</p>`)).not.toThrow();
    });
  });
});

describe('articleHtmlHasContent (H2)', () => {
  it.each([
    ['empty string', ''],
    ['whitespace only', '   \n\t '],
    ['empty paragraph', '<p> </p>'],
    ['structural tags without text', '<hr><p></p>'],
    ['paragraphs with only whitespace/newlines', '<p>   </p><p>\n</p>'],
  ])('is false for %s', (_label, html) => {
    expect(articleHtmlHasContent(html)).toBe(false);
  });

  it('is false for nullish input', () => {
    expect(articleHtmlHasContent(undefined as never)).toBe(false);
    expect(articleHtmlHasContent(null as never)).toBe(false);
  });

  it('is true when there is visible text', () => {
    expect(articleHtmlHasContent('<p>x</p>')).toBe(true);
  });

  it.each([
    ['image only', '<img src="https://ok.example/a.png">'],
    ['video only', '<video src="https://ok.example/a.mp4"></video>'],
    ['embed only', '<iframe src="https://www.youtube.com/embed/x"></iframe>'],
  ])('is true for media-only content: %s', (_label, html) => {
    expect(articleHtmlHasContent(html)).toBe(true);
  });

  it('is false for an article whose only media was stripped by the sanitizer (pipeline check)', () => {
    const sanitized = sanitizePostArticleHtml(
      '<img src="javascript:alert(1)"><iframe src="https://youtube.com.evil/x"></iframe><p> </p>'
    );
    expect(sanitized).toBe('<p> </p>');
    expect(articleHtmlHasContent(sanitized)).toBe(false);
  });
});

describe('plainTextFromHtml (H2)', () => {
  it('returns an empty string for empty input', () => {
    expect(plainTextFromHtml('')).toBe('');
  });

  it('strips tags, decodes entities and collapses whitespace', () => {
    expect(plainTextFromHtml('<p>a&nbsp;b</p>\n<p>c &amp; d</p>')).toBe('a b c & d');
  });

  it('does not execute or expose markup: text of <b> only', () => {
    expect(plainTextFromHtml('<p>Hi <b>there</b></p>')).toBe('Hi there');
  });
});
