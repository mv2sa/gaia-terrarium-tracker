import fs from 'node:fs';
import { HtmlValidate } from 'html-validate/node';
import { describe, expect, it } from 'vitest';
import htmlValidateConfig from '../../.htmlvalidate.mjs';

const fragmentPath = 'public/html/14-tab-settings-data-protection-support-manage.html';
const servedPath = 'public/index.html';
const passphraseException = '<!-- html-validate-disable-next autocomplete-password -- Owner-approved one-element exception: an existing archive passphrase is not a site credential; retain autocomplete="off" without claiming every password manager honors it. -->';

function htmlValidationMessages(report) {
  return report.results.flatMap(result => result.messages);
}

describe('Backup Owner credential and archive-passphrase HTML contract', () => {
  it('limits the validator exception to the exact restore passphrase and keeps credential validation active', async () => {
    const fragmentHtml = fs.readFileSync(fragmentPath, 'utf8');
    const servedHtml = fs.readFileSync(servedPath, 'utf8');
    const fragment = document.createElement('div');
    fragment.innerHTML = fragmentHtml;

    const ownerPassword = fragment.querySelector('#backup-key-password');
    expect(ownerPassword.type).toBe('password');
    expect(ownerPassword.autocomplete).toBe('current-password');
    expect(ownerPassword.labels[0].textContent).toBe('Owner password');
    expect(ownerPassword.dataset.dirtyIgnore).toBe('true');
    expect(ownerPassword.dataset.preserveWhitespace).toBe('true');

    const passphrase = fragment.querySelector('#restore-passphrase');
    expect(passphrase.type).toBe('password');
    expect(passphrase.autocomplete).toBe('off');
    expect(passphrase.labels[0].textContent).toBe('Backup passphrase');
    expect(passphrase.parentElement.textContent).toContain('not your Owner password');
    expect(passphrase.dataset.dirtyIgnore).toBe('true');
    expect(passphrase.dataset.preserveWhitespace).toBe('true');

    expect(fragmentHtml.split(passphraseException)).toHaveLength(2);
    expect(servedHtml.split(passphraseException)).toHaveLength(2);
    for (const source of [fragmentHtml, servedHtml]) {
      const ruleExceptions = (source.match(/<!--[\s\S]*?-->/g) || [])
        .filter(comment => /\bhtml-validate-disable(?:-next|-block)?\s+[\s\S]*\bautocomplete-password\b/.test(comment));
      expect(ruleExceptions).toEqual([passphraseException]);
      const exceptionAt = source.indexOf(passphraseException);
      const nextTag = /^\s*<([a-z][a-z0-9-]*)([^>]*)>/i.exec(source.slice(exceptionAt + passphraseException.length));
      expect(nextTag?.[1].toLowerCase()).toBe('input');
      expect(nextTag?.[2]).toContain('id="restore-passphrase"');
      expect(nextTag?.[2]).toContain('type="password"');
      expect(nextTag?.[2]).toContain('autocomplete="off"');
    }

    const validator = new HtmlValidate(htmlValidateConfig);
    const servedReport = await validator.validateString(servedHtml, servedPath);
    expect(servedReport.valid).toBe(true);
    expect(htmlValidationMessages(servedReport).filter(message => message.ruleId === 'autocomplete-password')).toHaveLength(0);

    const withoutException = servedHtml.replace(passphraseException, '');
    expect(withoutException).not.toBe(servedHtml);
    const missingExceptionReport = await validator.validateString(withoutException, servedPath);
    const passphraseFinding = htmlValidationMessages(missingExceptionReport)
      .filter(message => message.ruleId === 'autocomplete-password');
    expect(passphraseFinding).toHaveLength(1);
    expect(passphraseFinding[0]).toMatchObject({ selector: '#restore-passphrase', context: { kind: 'off' } });

    const forbiddenCredential = '<label for="other-password">Other password</label><input id="other-password" type="password" autocomplete="off">';
    const withForbiddenCredential = servedHtml.replace('</body>', `${forbiddenCredential}</body>`);
    const forbiddenCredentialReport = await validator.validateString(withForbiddenCredential, servedPath);
    const forbiddenCredentialFindings = htmlValidationMessages(forbiddenCredentialReport)
      .filter(message => message.ruleId === 'autocomplete-password');
    expect(forbiddenCredentialFindings).toHaveLength(1);
    expect(forbiddenCredentialFindings[0]).toMatchObject({ selector: '#other-password', context: { kind: 'off' } });
  });
});
