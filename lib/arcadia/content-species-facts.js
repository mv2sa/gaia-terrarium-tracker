'use strict';

// Machine-readable species-fact ledger (the "fact/source ledger" required by the Project Arcadia
// scenario bible). Godofredo is fictional and Arcadia's specific readings/events are synthetic,
// but the underlying *species* biology used to keep those fictional beats credible is grounded in
// general, publicly published crested gecko (Correlophus ciliatus) husbandry care-sheet
// literature, restated in our own words below — never copied verbatim, and never attributed to a
// specific real individual animal or private record.
//
// `hedge_level` lets generated prose distinguish a directly logged observation from an inference
// or a general species reference (Project Arcadia content-safety requirement). The shared review
// metadata records the completed biologist-lens pass that froze this ledger for Arcadia.

const BIOLOGY_REVIEW = Object.freeze({
  reviewed: true,
  reviewed_by: 'Project Arcadia biologist-lens review',
  reviewed_on: '2026-07-12'
});

const SPECIES_FACTS = [
  {
    id: 'crepuscular-nocturnal-activity',
    claim: 'Crested geckos are crepuscular/nocturnal, with peak activity around dusk, after dark, ' +
      'and near dawn rather than at midday.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptile.guide/crested-gecko/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'arboreal-vertical-use',
    claim: 'The species is arboreal and makes heavy use of vertical cork, foliage, and branch ' +
      'structure rather than open floor space.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://www.internetreptile.com/pages/crested-gecko-care-sheet'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'humidity-misting-cycle',
    claim: 'Humidity is commonly targeted around 60-80%, peaking briefly after a misting event and ' +
      'drying back down before the next cycle, with ventilation to avoid stagnant air.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://www.reptiles.swelluk.com/help-guides/crested-gecko-correlophus-ciliatus-care-sheet/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'thermal-sensitivity',
    claim: 'Sustained temperatures above roughly 27-28C (80-82F) are commonly flagged in care ' +
      'literature as a heat-stress risk for this species.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://www.zillarules.com/information/care-sheets/crested-gecko'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'tail-autotomy-no-regrowth',
    claim: 'Crested geckos can voluntarily drop their tail (autotomy) under stress and, unlike many ' +
      'other gecko species, do not regrow it afterward.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptile.guide/crested-gecko/'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'omnivorous-diet-pattern',
    claim: 'Diet is commonly omnivorous: a prepared crested-gecko diet supplemented occasionally ' +
      'with appropriately sized feeder insects and soft fruit.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://jdreptiles.com/pages/crested-gecko-care-sheet'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'solitary-housing-preference',
    claim: 'Cohabitation is commonly discouraged in care literature; adults (especially males) may ' +
      'act aggressively toward enclosure-mates.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://reptilecommunity.com/t/crested-gecko-correlophus-ciliatus-care-sheet/241'
    },
    ...BIOLOGY_REVIEW
  },
  {
    id: 'sticky-toe-pad-climbing',
    claim: 'Adhesive lamellae on the toe pads let the species grip smooth vertical surfaces such as ' +
      'glass, cork, and glossy foliage.',
    hedge_level: 'general_reference',
    source: {
      label: 'Public herpetoculture care-sheet consensus',
      type: 'husbandry_reference',
      url: 'https://www.internetreptile.com/pages/crested-gecko-care-sheet'
    },
    ...BIOLOGY_REVIEW
  }
];

function factById(id) {
  return SPECIES_FACTS.find(fact => fact.id === id) || null;
}

// A shallow-copied, ordering-stable ledger for inclusion in generated scenario content (never the
// live mutable array reference).
function buildSourceLedger() {
  return SPECIES_FACTS.map(fact => ({
    id: fact.id,
    claim: fact.claim,
    hedge_level: fact.hedge_level,
    source: { ...fact.source },
    reviewed: fact.reviewed,
    reviewed_by: fact.reviewed_by,
    reviewed_on: fact.reviewed_on
  }));
}

module.exports = { SPECIES_FACTS, factById, buildSourceLedger };
