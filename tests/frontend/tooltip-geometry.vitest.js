import { describe, expect, it } from 'vitest';
import {
  computeTooltipPlacement,
  resolvePlacement,
  PLACEMENTS,
  DEFAULT_GAP,
  DEFAULT_PADDING,
  ARROW_RADIUS
} from '../../public/app/domain/tooltip-geometry.js';

describe('domain/tooltip-geometry', () => {
  it('exports geometry constants', () => {
    expect(PLACEMENTS).toEqual(['top', 'bottom', 'left', 'right']);
    expect(DEFAULT_GAP).toBe(8);
    expect(DEFAULT_PADDING).toBe(8);
    expect(ARROW_RADIUS).toBe(8);
  });

  describe('computeTooltipPlacement', () => {
    const viewport = { top: 0, left: 0, width: 1000, height: 800 };
    const tooltipRect = { width: 200, height: 50 };

    it('defaults to top placement when there is sufficient room above', () => {
      // Trigger in the middle of viewport
      const triggerRect = { top: 300, left: 400, width: 100, height: 40 };
      const res = computeTooltipPlacement({ triggerRect, tooltipRect, viewport });
      expect(res.placement).toBe('top');
      // top = triggerTop - gap - height = 300 - 8 - 50 = 242
      expect(res.top).toBe(242);
      // triggerCenterX = 400 + 50 = 450; left = 450 - 200 / 2 = 350
      expect(res.left).toBe(350);
      // arrowOffset = triggerCenterX - left = 450 - 350 = 100
      expect(res.arrowOffset).toBe(100);
    });

    it('flips to bottom placement when room above is insufficient but below fits', () => {
      // Trigger near top edge (only 20px above, but tooltip needs 50 + 8 = 58px)
      const triggerRect = { top: 20, left: 400, width: 100, height: 40 };
      const res = computeTooltipPlacement({ triggerRect, tooltipRect, viewport });
      expect(res.placement).toBe('bottom');
      // top = triggerBottom + gap = 60 + 8 = 68
      expect(res.top).toBe(68);
      expect(res.left).toBe(350);
      expect(res.arrowOffset).toBe(100);
    });

    it('falls back to right placement when neither top nor bottom fits and right has space', () => {
      // Short viewport where neither top nor bottom fits, trigger near left
      const shortViewport = { top: 0, left: 0, width: 1000, height: 80 };
      const triggerRect = { top: 20, left: 50, width: 50, height: 40 };
      const res = computeTooltipPlacement({
        triggerRect,
        tooltipRect,
        viewport: shortViewport
      });
      expect(res.placement).toBe('right');
      // left = triggerRight + gap = 100 + 8 = 108
      expect(res.left).toBe(108);
      // triggerCenterY = 40; top = 40 - 50 / 2 = 15
      expect(res.top).toBe(15);
      // arrowOffset = triggerCenterY - top = 40 - 15 = 25
      expect(res.arrowOffset).toBe(25);
    });

    it('falls back to left placement when neither top nor bottom fits and left has space', () => {
      const shortViewport = { top: 0, left: 0, width: 1000, height: 80 };
      const triggerRect = { top: 20, left: 800, width: 50, height: 40 };
      const res = computeTooltipPlacement({
        triggerRect,
        tooltipRect,
        viewport: shortViewport
      });
      expect(res.placement).toBe('left');
      // left = triggerLeft - gap - width = 800 - 8 - 200 = 592
      expect(res.left).toBe(592);
      expect(res.top).toBe(15);
      expect(res.arrowOffset).toBe(25);
    });

    it('falls back to bottom when no side fits and space below is greater than space above', () => {
      const tinyViewport = { top: 0, left: 0, width: 100, height: 100 };
      const hugeTooltip = { width: 300, height: 300 };
      const triggerRect = { top: 30, left: 30, width: 40, height: 20 };
      // space.above = 30; space.below = 100 - 50 = 50. below > above.
      const res = computeTooltipPlacement({ triggerRect, tooltipRect: hugeTooltip, viewport: tinyViewport });
      expect(res.placement).toBe('bottom');
    });

    it('falls back to top when no side fits and space above is greater than or equal to below', () => {
      const tinyViewport = { top: 0, left: 0, width: 100, height: 100 };
      const hugeTooltip = { width: 300, height: 300 };
      const triggerRect = { top: 60, left: 30, width: 40, height: 20 };
      // space.above = 60; space.below = 100 - 80 = 20. below <= above.
      const res = computeTooltipPlacement({ triggerRect, tooltipRect: hugeTooltip, viewport: tinyViewport });
      expect(res.placement).toBe('top');
    });

    describe('clamping at all four edges', () => {
      it('clamps to left padding when trigger is close to the left viewport edge', () => {
        const triggerRect = { top: 300, left: 0, width: 40, height: 40 };
        const res = computeTooltipPlacement({ triggerRect, tooltipRect, viewport, padding: 12 });
        expect(res.left).toBe(12); // viewport.left + padding
      });

      it('clamps to right padding when trigger is close to the right viewport edge', () => {
        const triggerRect = { top: 300, left: 980, width: 20, height: 40 };
        const res = computeTooltipPlacement({ triggerRect, tooltipRect, viewport, padding: 10 });
        // max - padding - width = 1000 - 10 - 200 = 790
        expect(res.left).toBe(790);
      });

      it('clamps to top padding when placed tooltip would extend above the viewport', () => {
        // Space above is 60 (fits tooltip height 50 + gap 8 = 58)
        // unconstrained top = 60 - 8 - 50 = 2, which is < padding 15, so it clamps to 15
        const triggerRect = { top: 60, left: 400, width: 40, height: 40 };
        const res = resolvePlacement('top', { triggerRect, tooltipRect, viewport, padding: 15 });
        expect(res.top).toBe(15); // viewport.top + padding
      });

      it('clamps to bottom padding when placed tooltip would extend below the viewport', () => {
        // Space below is 60 (fits tooltip height 50 + gap 8 = 58)
        // triggerBottom = 740 (top: 700, height: 40); unconstrained top = 740 + 8 = 748
        // max - padding - height = 800 - 15 - 50 = 735, so it clamps to 735
        const triggerRect = { top: 700, left: 400, width: 40, height: 40 };
        const res = resolvePlacement('bottom', { triggerRect, tooltipRect, viewport, padding: 15 });
        expect(res.top).toBe(735);
      });

      it('safely handles viewport bounds smaller than tooltip + padding', () => {
        const tinyViewport = { top: 0, left: 0, width: 100, height: 40 };
        const res = computeTooltipPlacement({
          triggerRect: { top: 10, left: 10, width: 20, height: 20 },
          tooltipRect: { width: 200, height: 100 },
          viewport: tinyViewport,
          padding: 8
        });
        expect(res.left).toBe(8);
        expect(res.top).toBe(8);
      });
    });

    describe('arrow inset and clamping', () => {
      it('clamps arrowOffset so caret stays clear of rounded corners on wide tooltips', () => {
        // Trigger is far to the left relative to tooltip
        const triggerRect = { top: 300, left: 0, width: 10, height: 40 };
        const wideTooltip = { width: 300, height: 50 };
        const res = computeTooltipPlacement({ triggerRect, tooltipRect: wideTooltip, viewport, gap: 8 });
        // inset = Math.min(8 + 8, 300 / 2) = 16
        expect(res.arrowOffset).toBe(16);
      });

      it('clamps arrowOffset at the upper boundary when trigger is far to the right', () => {
        const triggerRect = { top: 300, left: 990, width: 10, height: 40 };
        const wideTooltip = { width: 300, height: 50 };
        const res = computeTooltipPlacement({ triggerRect, tooltipRect: wideTooltip, viewport, gap: 8 });
        // upper = 300 - 16 = 284
        expect(res.arrowOffset).toBe(284);
      });

      it('clamps arrowOffset correctly on small tooltips where size/2 is smaller than radius + gap', () => {
        const triggerRect = { top: 300, left: 400, width: 10, height: 40 };
        const tinyTooltip = { width: 20, height: 20 };
        const res = computeTooltipPlacement({ triggerRect, tooltipRect: tinyTooltip, viewport });
        // size / 2 = 10, which is less than ARROW_RADIUS + gap (16)
        expect(res.arrowOffset).toBe(10);
      });
    });

    describe('missing and zero rect handling', () => {
      it('handles empty rects and default arguments gracefully', () => {
        const res = computeTooltipPlacement({ triggerRect: {}, tooltipRect: {}, viewport: {} });
        expect(res.placement).toBeDefined();
        expect(Number.isFinite(res.top)).toBe(true);
        expect(Number.isFinite(res.left)).toBe(true);
        expect(Number.isFinite(res.arrowOffset)).toBe(true);

        const resOpt = resolvePlacement('top', { triggerRect: {}, tooltipRect: {}, viewport: {} });
        expect(resOpt.placement).toBeDefined();
      });

      it('does not throw when called with no arguments or no rects (regression)', () => {
        // Regression: `{}` / undefined must not throw in spaceAround/placeAt.
        expect(() => computeTooltipPlacement()).not.toThrow();
        const empty = computeTooltipPlacement({});
        expect(empty.placement).toBeDefined();
        expect(Number.isFinite(empty.top)).toBe(true);
        expect(Number.isFinite(empty.left)).toBe(true);
        expect(Number.isFinite(empty.arrowOffset)).toBe(true);
        expect(empty.placement).toBe('top');

        // resolvePlacement('top') with no rects.
        expect(() => resolvePlacement('top')).not.toThrow();
        const resolved = resolvePlacement('top', {});
        expect(resolved.placement).toBeDefined();
        expect(Number.isFinite(resolved.top)).toBe(true);
        expect(Number.isFinite(resolved.left)).toBe(true);
        expect(typeof resolved.arrowOffset).toBe('number');
      });

      it('handles rects with missing width/height derived from coordinates', () => {
        const triggerRect = { top: 100, left: 100, bottom: 140, right: 200 };
        const rectNoDimensions = { top: 0, left: 0, bottom: 50, right: 150 };
        const res = computeTooltipPlacement({
          triggerRect,
          tooltipRect: rectNoDimensions,
          viewport: { right: 800, bottom: 600 }
        });
        expect(res.placement).toBe('top');
        expect(res.left).toBeGreaterThanOrEqual(0);
      });

      it('normalizes viewports given with width/height only or right/bottom only', () => {
        const res1 = computeTooltipPlacement({
          triggerRect: { top: 200, left: 200, width: 50, height: 30 },
          tooltipRect: { width: 100, height: 40 },
          viewport: { width: 500, height: 400 }
        });
        expect(res1.placement).toBe('top');

        const res2 = computeTooltipPlacement({
          triggerRect: { top: 200, left: 200, width: 50, height: 30 },
          tooltipRect: { width: 100, height: 40 },
          viewport: { left: 50, top: 50, right: 550, bottom: 450 }
        });
        expect(res2.placement).toBe('top');
      });

      it('handles zero or non-finite values safely', () => {
        const res = computeTooltipPlacement({
          triggerRect: { top: NaN, left: null, width: 0, height: 0 },
          tooltipRect: { width: 0, height: 0 },
          viewport: {}
        });
        expect(Number.isFinite(res.top)).toBe(true);
        expect(Number.isFinite(res.left)).toBe(true);
      });
    });
  });

  describe('resolvePlacement', () => {
    const viewport = { top: 0, left: 0, width: 1000, height: 800 };
    const tooltipRect = { width: 150, height: 40 };

    it('honors preferred placement when it fits', () => {
      const triggerRect = { top: 300, left: 400, width: 100, height: 40 };
      expect(resolvePlacement('top', { triggerRect, tooltipRect, viewport }).placement).toBe('top');
      expect(resolvePlacement('BOTTOM', { triggerRect, tooltipRect, viewport }).placement).toBe('bottom');
      expect(resolvePlacement('Left', { triggerRect, tooltipRect, viewport }).placement).toBe('left');
      expect(resolvePlacement('right', { triggerRect, tooltipRect, viewport }).placement).toBe('right');
    });

    it('flips to automatic placement when preferred placement does not fit', () => {
      // Trigger at top edge: 'top' cannot fit
      const triggerNearTop = { top: 10, left: 400, width: 100, height: 40 };
      const resTop = resolvePlacement('top', { triggerRect: triggerNearTop, tooltipRect, viewport });
      expect(resTop.placement).toBe('bottom');

      // Trigger near bottom edge: 'bottom' cannot fit
      const triggerNearBottom = { top: 760, left: 400, width: 100, height: 40 };
      const resBottom = resolvePlacement('bottom', { triggerRect: triggerNearBottom, tooltipRect, viewport });
      expect(resBottom.placement).toBe('top');

      // Trigger near left edge: 'left' cannot fit
      const triggerNearLeft = { top: 300, left: 10, width: 50, height: 40 };
      const resLeft = resolvePlacement('left', { triggerRect: triggerNearLeft, tooltipRect, viewport });
      expect(resLeft.placement).toBe('top');

      // Trigger near right edge: 'right' cannot fit
      const triggerNearRight = { top: 300, left: 950, width: 40, height: 40 };
      const resRight = resolvePlacement('right', { triggerRect: triggerNearRight, tooltipRect, viewport });
      expect(resRight.placement).toBe('top');
    });

    it('falls back to automatic placement for "auto", invalid, or non-string inputs', () => {
      const triggerRect = { top: 300, left: 400, width: 100, height: 40 };
      expect(resolvePlacement('auto', { triggerRect, tooltipRect, viewport }).placement).toBe('top');
      expect(resolvePlacement('center', { triggerRect, tooltipRect, viewport }).placement).toBe('top');
      expect(resolvePlacement(null, { triggerRect, tooltipRect, viewport }).placement).toBe('top');
      expect(resolvePlacement(undefined, { triggerRect, tooltipRect, viewport }).placement).toBe('top');
      expect(resolvePlacement(123, { triggerRect, tooltipRect, viewport }).placement).toBe('top');
    });

    it('accepts options without gap or padding and uses domain defaults', () => {
      const triggerRect = { top: 300, left: 400, width: 100, height: 40 };
      const res = resolvePlacement('bottom', { triggerRect, tooltipRect, viewport });
      expect(res.top).toBe(340 + DEFAULT_GAP);
    });
  });
});
