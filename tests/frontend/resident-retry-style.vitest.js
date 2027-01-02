import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderErrorState } from '../../public/components.js';

it('gives wrapped fault text and the Retry focus outline separate space', () => {
  const sheet = document.createElement('style');
  sheet.textContent = readFileSync('public/css/11-settings-residents-care.css', 'utf8');
  document.body.append(sheet);
  const roster = document.createElement('div');
  document.body.append(roster);
  roster.className = 'resident-roster';
  roster.innerHTML = renderErrorState({ title: 'Unavailable', message: 'Retry before editing.', retry: { label: 'Retry' } });
  const retry = roster.querySelector('button');
  retry.focus();
  const style = getComputedStyle(retry);
  expect(document.activeElement).toBe(retry);
  const spacing = [...sheet.sheet.cssRules].find(rule => rule.selectorText && retry.matches(rule.selectorText));
  expect(spacing?.style.getPropertyValue('margin-block-start')).toBe('var(--space-4)');
  expect(spacing.style.getPropertyValue('min-block-size')).toBe('var(--touch-target-min)');
  expect(spacing.style.getPropertyValue('min-inline-size')).toBe('var(--touch-target-min)');
  expect(readFileSync('public/css/01-tokens-reset-base.css', 'utf8')).toMatch(/--touch-target-min:\s*44px;/);
  expect(style.whiteSpace).toBe('normal');
  expect(getComputedStyle(roster.querySelector('.error-state')).overflowWrap).toBe('anywhere');
});
