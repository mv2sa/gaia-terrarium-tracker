'use strict';

// Machine-readable species-fact ledger (the "fact/source ledger" required by the Project Arcadia
// scenario bible). Godofredo is fictional and Arcadia's specific readings/events are synthetic,
// but the underlying *species* biology used to keep those fictional beats credible is grounded in
// general, publicly published Mexican alligator lizard (Abronia graminea) montane cloud-forest
// husbandry literature, restated in our own words below — never copied verbatim, and never
// attributed to a specific real individual animal or private record.
//
// `hedge_level` lets generated prose distinguish a directly logged observation from an inference
// or a general species reference (Project Arcadia content-safety requirement).

const BIOLOGY_REVIEW = Object.freeze({
  reviewed: true,
  reviewed_by: 'Project Arcadia biologist-lens review',
  reviewed_on: '2026-12-09'
});

const SPECIES_FACTS = [
  {
    id: 'diurnal-arboreal-activity',
    claim: 'Abronia graminea is primarily diurnal and arboreal, basking and foraging across elevated ' +
      'branches, moss, and bromeliads during daylight hours rather than after dark.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public montane herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptifiles.com/mexican-alligator-lizard-care/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'arboreal-vertical-use',
    claim: 'The species is strongly arboreal and relies heavily on vertical cork bark, canopy branches, ' +
      'epiphytic bromeliads, and dense foliage rather than open floor space.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public montane herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptifiles.com/mexican-alligator-lizard-care/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'humidity-misting-cycle',
    claim: 'Cloud-forest humidity is commonly cycled around 60-90%, rising after morning and evening ' +
      'misting and dropping back with steady cross-ventilation to avoid stagnant damp air.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public montane herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptifiles.com/mexican-alligator-lizard-care/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'thermal-sensitivity',
    claim: 'As a cool-adapted montane cloud-forest lizard, sustained ambient temperatures above roughly ' +
      '26-27C (79-81F) are commonly flagged as a heat-stress risk, with cool overnight drops preferred.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public montane herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptifiles.com/mexican-alligator-lizard-care/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'prehensile-tail-autotomy',
    claim: 'Abronia graminea uses a prehensile tail for arboreal balance and can drop its tail under ' +
      'severe stress, so calm minimal handling is commonly advised.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public montane herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptifiles.com/mexican-alligator-lizard-care/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'insectivorous-diet-pattern',
    claim: 'Diet is primarily insectivorous: appropriately sized gut-loaded feeder insects such as ' +
      'dubia roaches, crickets, and occasional soft-bodied larvae dusted per general guidance.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public montane herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptifiles.com/mexican-alligator-lizard-care/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'solitary-housing-preference',
    claim: 'Adult cohabitation is commonly approached cautiously or avoided outside dedicated breeding ' +
      'setups because territorial aggression can occur.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public montane herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptifiles.com/mexican-alligator-lizard-care/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'cloud-forest-airflow',
    claim: 'Consistent airflow and mesh ventilation paired with periodic misting help replicate ' +
      'breezy montane cloud-forest microclimates without stagnant humidity.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public montane herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptifiles.com/mexican-alligator-lizard-care/'
    },
    ...BIOLOGY_REVIEW
  }
];

function factById(id) {
  return SPECIES_FACTS.find(fact => fact.id === id) || null;
}

function buildSourceLedger() {
  return SPECIES_FACTS.map(fact => ({ ...fact, source: { ...fact.source } }));
}

module.exports = {
  SPECIES_FACTS,
  factById,
  buildSourceLedger
};
