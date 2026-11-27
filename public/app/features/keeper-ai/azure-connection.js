import { applyFieldValidity, clearFieldValidity, trimAsciiWhitespace } from '../../core/form-validation.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);
const fields = ['resource', 'deployment'];
const field = (ctx, name) => node(ctx, `keeper-azure-${name}`);

export function resetAzureConnection(ctx, saved) {
  for (const name of fields) {
    field(ctx, name).value = saved?.[name] ?? '';
    clearFieldValidity(field(ctx, name));
  }
}

export function azureDraftPresent(ctx) {
  return fields.some(name => Boolean(field(ctx, name)?.value));
}

export function renderKeyEntry(ctx, s) {
  const azure = s.data && s.provider === 'azure_foundry', configured = s.data?.configured === true;
  const connection = s.data?.connection;
  const editing = azure && configured && s.editConnection === true;
  node(ctx, 'keeper-key-entry').hidden = configured && !editing;
  node(ctx, 'keeper-saved-key-actions').hidden = !configured || editing;
  node(ctx, 'keeper-azure-fields').hidden = !azure;
  node(ctx, 'keeper-azure-saved').hidden = !azure || !configured || !connection || editing;
  node(ctx, 'keeper-edit-connection').hidden = !azure;
  node(ctx, 'keeper-cancel-connection').hidden = !editing;
  node(ctx, 'keeper-save-key-label').textContent = editing ? 'Save connection' : 'Save key';
  for (const name of fields) node(ctx, `keeper-azure-saved-${name}`).textContent = azure ? connection?.[name] ?? '' : '';
  node(ctx, 'keeper-key-state').textContent = !s.data ? '' : editing ? 'Editing the Azure connection.'
    : configured ? (azure ? 'An API key is saved for this Azure connection.' : 'A key is saved. Remove it before connecting a different key.') : 'No key is connected.';
}

export function readAzureConnection(ctx) {
  const [resource, deployment] = fields.map(name => field(ctx, name));
  for (const input of [resource, deployment]) input.value = trimAsciiWhitespace(input.value);
  const invalid = [resource, deployment].filter(input => !refreshAzureField(input))[0];
  return { connection: { resource: resource.value, deployment: deployment.value }, invalid };
}

export function refreshAzureField(input, options) {
  const value = trimAsciiWhitespace(input.value);
  const error = input.id === 'keeper-azure-resource'
    ? (/^(?=.{2,63}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])$/.test(value) ? '' : 'Use 2–63 lowercase letters, numbers or hyphens, starting and ending with a letter or number. Do not enter a URL.')
    : (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value) ? '' : 'Use 1–64 letters, numbers, periods, hyphens or underscores. Start with a letter or number.');
  return applyFieldValidity(input, error, options);
}
