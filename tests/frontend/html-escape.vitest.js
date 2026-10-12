import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  escapeAttr,
  jsArg,
  escapeListItems,
  escapeWithLineBreaks
} from '../../public/app/domain/html-escape.js';

describe('domain/html-escape', () => {
  it('escapes HTML text with the legacy null-safety behavior', () => {
    expect(escapeHtml('<b>"Gaia" & \'CUC\'</b>')).toBe('&lt;b&gt;&quot;Gaia&quot; &amp; &#39;CUC&#39;&lt;/b&gt;');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(42)).toBe('');
  });

  it('escapes attribute and inline JavaScript argument values', () => {
    expect(escapeAttr('`<img src=x onerror="bad">`')).toBe('&#96;&lt;img src=x onerror=&quot;bad&quot;&gt;&#96;');
    expect(escapeAttr(null)).toBe('');
    expect(jsArg('line "one" & line `two`')).toBe('&quot;line \\&quot;one\\&quot; &amp; line &#96;two&#96;&quot;');
  });

  it('escapes list item contents and line breaks', () => {
    expect(escapeListItems(['Fresh <leaf>', null, 'Mist & feed'])).toBe('<li>Fresh &lt;leaf&gt;</li><li></li><li>Mist &amp; feed</li>');
    expect(escapeListItems('not-array')).toBe('');
    expect(escapeWithLineBreaks('Line <1>\nLine &2')).toBe('Line &lt;1&gt;<br>Line &amp;2');
  });
});
