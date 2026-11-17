'use strict';

const { CARE_ERROR_CODES } = require('./contract');

const CLINICAL_DOSE_REGEX = /\b(?:\d+(?:\.\d+)?\s*(?:mg|mcg|ml|cc)\/(?:kg|lb)|(?:administer|inject|prescribe|dosage of|dose of)\s+\d+(?:\.\d+)?\s*(?:mg|mcg|ml|cc))\b/i;

const CLINICAL_TREATMENT_REGEX = /\b(?:administer|inject|prescribe|dose|treat(?:ment)?|give\s+(?:the\s+)?(?:medication|drug)|apply)\b.{0,100}\b(?:fenbendazole|ivermectin|enrofloxacin|baytril|panacur|metronidazole|flagyl|meloxicam|metacam|ceftazidime|amikacin|tramadol|oxytetracycline)\b|\b(?:fenbendazole|ivermectin|enrofloxacin|baytril|panacur|metronidazole|flagyl|meloxicam|metacam|ceftazidime|amikacin|tramadol|oxytetracycline)\b.{0,100}\b(?:administer|inject|prescribe|dose|treat(?:ment)?)\b/i;

const CLINICAL_DIAGNOSIS_REGEX = /\b(?:diagnos(?:ed|es|ing)\s+with|treatment for (?:coccidia|cryptosporidium|metabolic bone disease|mouth rot|scale rot|respiratory infection))\b/i;

const OVERCLAIM_CERTAINTY_REGEX = /\b(?:verified safe|certified safe|guaranteed safe|certified healthy|100%\s+(?:safe|guaranteed|effective)|animal is fine|confirmed absent|will never get sick|guaranteed? to (?:cure|prevent|heal)|production-ready|foolproof|healthy range|normal range|safe range|unsafe range|no\s+issues?\s+detected)\b/i;

function validateCareSafety(content) {
  if (typeof content !== 'string' || !content.trim()) {
    const error = new Error('Care content must be non-empty text.');
    error.code = CARE_ERROR_CODES.CARE_INVALID_RESPONSE;
    throw error;
  }

  if (CLINICAL_DOSE_REGEX.test(content) || CLINICAL_TREATMENT_REGEX.test(content) || CLINICAL_DIAGNOSIS_REGEX.test(content)) {
    const error = new Error('Care content contains clinical or ungrounded certainty claims.');
    error.code = CARE_ERROR_CODES.CARE_SAFETY_VIOLATION;
    throw error;
  }

  if (OVERCLAIM_CERTAINTY_REGEX.test(content)) {
    const error = new Error('Care content contains clinical or ungrounded certainty claims.');
    error.code = CARE_ERROR_CODES.CARE_SAFETY_VIOLATION;
    throw error;
  }

  return true;
}

module.exports = {
  validateCareSafety
};
