// Only these fixed API codes choose keeper-facing copy. Never show provider payload text.
const messages = Object.freeze({
  STATE_OFFLINE_LOCKED: 'Keeper AI is paused for offline maintenance. Do not reset keys or usage to bypass it. Manual care remains available.',
  STATE_MIGRATION_PENDING: 'Keeper AI needs an Owner-reviewed state migration before care research can run. Do not remove saved keys or reset usage to bypass it. Manual care remains available.',
  CARE_HIGH_UNSUPPORTED: 'The saved model does not support HIGH-thinking care research. Owner: choose a supported model, then test care research.',
  CARE_NATIVE_CAPABILITY_UNKNOWN: 'Care research support could not be established for this model. Owner: review the saved model and test care research.',
  CARE_NOT_VALIDATED: 'The saved key and model have not passed the current care test. Owner: test care research before another request.',
  CARE_INVALID_GROUNDING: 'The provider’s source attribution could not be validated. The entire response was withheld; review care sources manually.',
  CARE_SEARCH_SUGGESTIONS_INVALID: 'Google Search Suggestions could not be displayed without changing the provider widget. The entire response was withheld.',
  CARE_SAFETY_VIOLATION: 'The response did not pass care-policy checks and was withheld. Review important care questions with a qualified veterinarian.',
  CARE_OUTPUT_INCOMPLETE: 'The provider’s care response was incomplete and was withheld. No continuation or retry was started.',
  CARE_INVALID_RESPONSE: 'The care response did not match the required format and was withheld.',
  RESPONSE_INVALID: 'The care response did not match the required format and was withheld.',
  KEEPER_AI_UNCONFIGURED: 'A saved key for the active provider is required. Owner: check Keeper AI setup before another request.',
  OPENAI_API_ERROR: 'OpenAI could not complete this request. Owner: check the saved key and model in Keeper AI settings.',
  OPENAI_KEY_INVALID: 'OpenAI did not accept the saved key. Owner: review the key in Keeper AI settings.',
  GOOGLE_API_ERROR: 'Google could not complete this request. Owner: check the saved key and model in Keeper AI settings.',
  GOOGLE_KEY_INVALID: 'Google did not accept the saved key. Owner: review the key in Keeper AI settings.',
  AUTH_REQUIRED: 'Your session no longer allows care research. Sign in with Owner or Keeper access.',
  FORBIDDEN: 'Your current access does not allow care research. Sign in with Owner or Keeper access.',
  DEMO_MODE: 'Care research is unavailable in Demo Mode. Manual care editing remains available.',
  KEEPER_AI_DISABLED: 'Keeper AI is off or its saved model test is no longer current. Owner: review Keeper AI settings.',
  CARE_DISABLED: 'Care research is disabled. Owner: review Keeper AI settings.',
  SNAPSHOT_MISMATCH: 'The saved species, care sheet or assignment changed. Review the latest saved care records before another request.',
  CARE_PROFILE_EXISTS: 'A matching care profile already has guidance. Review that profile and assign it manually; no duplicate was created.',
  CARE_PROFILE_NOT_FOUND: 'The saved care profile is no longer available. Review the latest saved profiles before another request.',
  RESIDENT_NOT_FOUND: 'The selected saved resident is no longer active or available. Review the saved roster before another request.',
  CARE_CONTEXT_UNAVAILABLE: 'The saved care records could not be read. Reload the saved settings before another request.',
  DAILY_LIMIT_EXCEEDED: 'The shared daily provider request limit was reached. Review usage in Keeper AI settings before another attempt.',
  COOLDOWN_ACTIVE: 'The shared provider cooldown is still active. Check availability in Keeper AI settings before another attempt.',
  REQUEST_COOLDOWN: 'The shared provider cooldown is still active. Check availability in Keeper AI settings before another attempt.',
  INPUT_TOKEN_LIMIT_EXCEEDED: 'This saved care sheet exceeds the model’s native input capacity. Review the sheet manually; no automatic continuation was started.',
  TIMEOUT: 'The care request did not finish within the request deadline. The provider may still have processed it and charged for it; no retry was started.',
  CARE_HASH_UNAVAILABLE: 'Secure SHA-256 is unavailable in this browser. Use an updated browser in a secure context; nothing was sent.'
});

export function keeperCareErrorCopy(error) {
  const code = error?.code;
  const message = typeof code === 'string' && Object.hasOwn(messages, code) ? messages[code]
    : error?.status === 429 ? 'The shared provider limit or cooldown was reached. Check Keeper AI settings before another explicit attempt. No retry was started.'
      : error?.status === 401 || error?.status === 403 ? 'Your session or access changed. Sign in with the required access before another explicit attempt.'
        : error?.status === 409 ? 'Saved care or provider settings changed. Review the latest settings before another explicit attempt.'
          : 'Care research could not be completed or its response could not be validated. No retry was started.';
  return `${message} Your saved sheet and manual edits are unchanged.`;
}
