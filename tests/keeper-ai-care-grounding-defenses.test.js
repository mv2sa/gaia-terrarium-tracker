'use strict';

const parse5 = require('parse5');
const { validateAndExtractGrounding } = require('../lib/keeper-ai/care/grounding');
const { CARE_ERROR_CODES } = require('../lib/keeper-ai/care/contract');

function makeValidMetadata(overrides = {}) {
  return {
    searchEntryPoint: {
      renderedContent: '<div class="suggestions"><a href="https://example.com/care" target="_blank">Example Source</a></div>',
      ...(overrides.searchEntryPoint || {})
    },
    groundingChunks: overrides.groundingChunks !== undefined
      ? overrides.groundingChunks
      : [
        {
          web: {
            uri: 'https://example.com/care',
            title: 'Example Care'
          }
        }
      ],
    groundingSupports: overrides.groundingSupports !== undefined
      ? overrides.groundingSupports
      : [
        {
          segment: {
            startIndex: 0,
            endIndex: 14,
            text: 'Care guidance.'
          },
          groundingChunkIndices: [0]
        }
      ]
  };
}

describe('Keeper AI Care Grounding Defenses', () => {
  const visibleContent = 'Care guidance. Additional detail here.';

  describe('Grounding Metadata Structure Validation', () => {
    test('rejects missing or non-object groundingMetadata', () => {
      expect(() => validateAndExtractGrounding(null, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding([], visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding('invalid', visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects missing or invalid searchEntryPoint', () => {
      expect(() => validateAndExtractGrounding({}, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding({ searchEntryPoint: null }, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding({ searchEntryPoint: [] }, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects missing, empty, or whitespace search suggestions', () => {
      expect(() => validateAndExtractGrounding({
        searchEntryPoint: { renderedContent: '' }
      }, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding({
        searchEntryPoint: { renderedContent: '   \n  ' }
      }, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding({
        searchEntryPoint: { renderedContent: 12345 }
      }, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });
  });

  describe('Search Suggestions HTML Policy Defenses', () => {
    test('rejects active script tags and dangerous URL schemes in HTML', () => {
      const dangerousPatterns = [
        '<script>alert(1)</script><a href="https://example.com" target="_blank">link</a>',
        '<div style="background: url(https://evil.com/bg.png)"><a href="https://example.com" target="_blank">link</a></div>',
        '<style>@import "https://evil.com/style.css";</style><a href="https://example.com" target="_blank">link</a>',
        '<a href="javascript:alert(1)" target="_blank">link</a>',
        '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==" target="_blank">link</a>',
        '<div style="behavior: url(evil.htc)"><a href="https://example.com" target="_blank">link</a></div>',
        '<div style="color: expression(alert(1))"><a href="https://example.com" target="_blank">link</a></div>'
      ];

      for (const dangerous of dangerousPatterns) {
        const metadata = makeValidMetadata();
        metadata.searchEntryPoint.renderedContent = dangerous;
        expect(() => validateAndExtractGrounding(metadata, visibleContent)).toThrow(expect.objectContaining({
          code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
        }));
      }
    });

    test('handles HTML comments and skips them safely', () => {
      const metadata = makeValidMetadata();
      metadata.searchEntryPoint.renderedContent = '<div><!-- benign comment --><a href="https://example.com/care" target="_blank">Link</a></div>';
      const extracted = validateAndExtractGrounding(metadata, visibleContent);
      expect(extracted.sources.length).toBe(1);
    });

    test('handles consecutive lone low surrogates without crashing parse5 v8', () => {
      const metadata = makeValidMetadata();
      metadata.searchEntryPoint.renderedContent = '<div>\uDC00\uDC00<a href="https://example.com/care" target="_blank">Link</a></div>';
      const extracted = validateAndExtractGrounding(metadata, visibleContent);
      expect(extracted.sources.length).toBe(1);
    });

    test('handles dependency parser failure gracefully without leaking DTO', () => {
      const spy = jest.spyOn(parse5, 'parseFragment').mockImplementationOnce(() => {
        throw new Error('synthetic parser failure');
      });
      try {
        const metadata = makeValidMetadata();
        expect(() => validateAndExtractGrounding(metadata, visibleContent)).toThrow(expect.objectContaining({
          code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
        }));
      } finally {
        spy.mockRestore();
      }
    });

    test('rejects unadmitted tag names caught by AST traversal', () => {
      const metadata = makeValidMetadata();
      metadata.searchEntryPoint.renderedContent = '<a.bar><a href="https://example.com/care" target="_blank">Link</a></a.bar>';
      expect(() => validateAndExtractGrounding(metadata, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects unadmitted HTML attributes', () => {
      const metadata = makeValidMetadata();
      metadata.searchEntryPoint.renderedContent = '<div><a href="https://example.com/care" target="_blank" onclick="evil()">Link</a></div>';
      expect(() => validateAndExtractGrounding(metadata, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      const metadataDataAttr = makeValidMetadata();
      metadataDataAttr.searchEntryPoint.renderedContent = '<div><a href="https://example.com/care" target="_blank" data-unadmitted="val">Link</a></div>';
      expect(() => validateAndExtractGrounding(metadataDataAttr, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects backslash escapes inside style attributes', () => {
      const metadata = makeValidMetadata();
      metadata.searchEntryPoint.renderedContent = '<div><a href="https://example.com/care" target="_blank" style="color: \\blue">Link</a></div>';
      expect(() => validateAndExtractGrounding(metadata, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects backslash escapes inside style tags', () => {
      const metadata = makeValidMetadata();
      metadata.searchEntryPoint.renderedContent = '<div><style>.cls { color: \\blue; }</style><a href="https://example.com/care" target="_blank">Link</a></div>';
      expect(() => validateAndExtractGrounding(metadata, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('accepts safe inline style tags and admitted SVG elements', () => {
      const metadata = makeValidMetadata();
      metadata.searchEntryPoint.renderedContent = [
        '<div>',
        '<style>.suggestions { font-weight: normal; }</style>',
        '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" xmlns="http://www.w3.org/2000/svg">',
        '<path d="M0 0 L16 16"></path>',
        '</svg>',
        '<a href="https://example.com/care" target="_blank" rel="noopener noreferrer">Valid Link</a>',
        '</div>'
      ].join('');
      const extracted = validateAndExtractGrounding(metadata, visibleContent);
      expect(extracted.sources.length).toBe(1);
    });

    test('rejects suggestions containing no links or non-_blank targets', () => {
      const metadataNoLinks = makeValidMetadata();
      metadataNoLinks.searchEntryPoint.renderedContent = '<div><p>No links present here.</p></div>';
      expect(() => validateAndExtractGrounding(metadataNoLinks, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      const metadataSelf = makeValidMetadata();
      metadataSelf.searchEntryPoint.renderedContent = '<div><a href="https://example.com/care" target="_self">Link</a></div>';
      expect(() => validateAndExtractGrounding(metadataSelf, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      const metadataInsecure = makeValidMetadata();
      metadataInsecure.searchEntryPoint.renderedContent = '<div><a href="http://example.com/care" target="_blank">Insecure Link</a></div>';
      expect(() => validateAndExtractGrounding(metadataInsecure, visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });
  });

  describe('Source URI and Domain Validation', () => {
    test('rejects source URIs with credentials in search parameters', () => {
      const credentialParams = [
        'https://example.com/care?key=secret123',
        'https://example.com/care?api_key=secret123',
        'https://example.com/care?apiKey=secret123',
        'https://example.com/care?access_token=secret123',
        'https://example.com/care?token=secret123',
        'https://example.com/care?auth=secret123',
        'https://example.com/care?authorization=secret123',
        'https://example.com/care?secret=secret123',
        'https://example.com/care?password=secret123',
        'https://example.com/care?credential=secret123',
        'https://example.com/care?credentials=secret123',
        'https://example.com/care?signature=secret123'
      ];

      for (const uri of credentialParams) {
        const metadata = makeValidMetadata({
          groundingChunks: [{ web: { uri, title: 'Test' } }]
        });
        expect(() => validateAndExtractGrounding(metadata, visibleContent)).toThrow(expect.objectContaining({
          code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
        }));
      }
    });

    test('rejects private, local, numeric TLD, or malformed domain hosts', () => {
      const badUris = [
        'https://192.168.1.1/care',
        'https://[2001:db8::1]/care',
        'https://localhost/care',
        'https://myserver.local/care',
        'https://internal.lan/care',
        'https://domain.test/care',
        'https://domain.invalid/care',
        `https://${'a'.repeat(64)}.example.com/care`,
        'https://foo_bar.example.com/care',
        'https://example.123/care',
        'https://example.com:8080/care',
        'https://user:pass@example.com/care',
        'https://example.com/path with spaces',
        'not-a-url'
      ];

      for (const uri of badUris) {
        const metadata = makeValidMetadata({
          groundingChunks: [{ web: { uri, title: 'Test' } }]
        });
        expect(() => validateAndExtractGrounding(metadata, visibleContent)).toThrow(expect.objectContaining({
          code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
        }));
      }
    });

    test('falls back to URI when chunk title is absent or whitespace', () => {
      const metadata = makeValidMetadata({
        groundingChunks: [{ web: { uri: 'https://example.com/care', title: '   ' } }]
      });
      const result = validateAndExtractGrounding(metadata, visibleContent);
      expect(result.sources[0].title).toBe('https://example.com/care');
    });

    test('rejects chunk without web object or with invalid web properties', () => {
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingChunks: [{ web: null }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingChunks: [{ web: [] }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingChunks: [null]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingChunks: []
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });
  });

  describe('Grounding Supports and Byte Boundary Defenses', () => {
    test('rejects missing or empty groundingSupports array', () => {
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: []
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: null
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects invalid support item structure or missing segment', () => {
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [null]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{ segment: null, groundingChunkIndices: [0] }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects non-zero partIndex in support segment', () => {
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { partIndex: 1, startIndex: 0, endIndex: 4 },
          groundingChunkIndices: [0]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      const withZeroPart = makeValidMetadata({
        groundingSupports: [{
          segment: { partIndex: 0, startIndex: 0, endIndex: 14, text: 'Care guidance.' },
          groundingChunkIndices: [0]
        }]
      });
      const extracted = validateAndExtractGrounding(withZeroPart, visibleContent);
      expect(extracted.supports.length).toBe(1);
    });

    test('rejects invalid or non-integer start and end indices', () => {
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: '0', endIndex: 4 },
          groundingChunkIndices: [0]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 0, endIndex: '4' },
          groundingChunkIndices: [0]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects out of bounds or inverted byte ranges', () => {
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: -1, endIndex: 4 },
          groundingChunkIndices: [0]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 10, endIndex: 10 },
          groundingChunkIndices: [0]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 10, endIndex: 5 },
          groundingChunkIndices: [0]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 0, endIndex: 99999 },
          groundingChunkIndices: [0]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects byte offsets not aligned to UTF-8 codepoint boundaries', () => {
      const multiByteText = 'Reptile: 🦎 (lizard)';
      // 'Reptile: ' is 9 bytes. 🦎 is 4 bytes (indices 9, 10, 11, 12). ' (lizard)' follows.
      // Byte offset 10 is inside 🦎.
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 10, endIndex: 13 },
          groundingChunkIndices: [0]
        }]
      }), multiByteText)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 0, endIndex: 11 },
          groundingChunkIndices: [0]
        }]
      }), multiByteText)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects segment text mismatch against visible content slice', () => {
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 0, endIndex: 14, text: 'Wrong text here' },
          groundingChunkIndices: [0]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('rejects empty or out-of-range groundingChunkIndices', () => {
      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 0, endIndex: 14 },
          groundingChunkIndices: []
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 0, endIndex: 14 },
          groundingChunkIndices: [99]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 0, endIndex: 14 },
          groundingChunkIndices: [-1]
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));

      expect(() => validateAndExtractGrounding(makeValidMetadata({
        groundingSupports: [{
          segment: { startIndex: 0, endIndex: 14 },
          groundingChunkIndices: ['invalid']
        }]
      }), visibleContent)).toThrow(expect.objectContaining({
        code: CARE_ERROR_CODES.CARE_INVALID_GROUNDING
      }));
    });

    test('supports segments without explicit text property and maps multiple sources', () => {
      const metadata = makeValidMetadata({
        groundingChunks: [
          { web: { uri: 'https://example1.com/care', title: 'Source 1' } },
          { web: { uri: 'https://example2.com/care', title: 'Source 2' } }
        ],
        groundingSupports: [
          {
            segment: { startIndex: 0, endIndex: 14 },
            groundingChunkIndices: [0, 1]
          }
        ]
      });

      const result = validateAndExtractGrounding(metadata, visibleContent);
      expect(result.supports[0].source_ids).toEqual(['G1', 'G2']);
      expect(result.supports[0].start_byte).toBe(0);
      expect(result.supports[0].end_byte).toBe(14);
    });
  });
});
