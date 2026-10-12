'use strict';

// Encode untrusted punctuation as character references: Markdown cannot turn it into
// links, headings, code or HTML, while rendered text retains every original character.
function escapedInventoryText(text) {
  return text.replace(/[!-/:-@\[-`{-~\r\n\t]/g,
    character => `&#${character.charCodeAt(0)};`);
}

// Ordinary string inventories retain their established wording/grouping. Anything
// structured or unfamiliar is represented as complete JSON, never guessed species or
// count fields. JSON property/array order is retained and no source value is mutated.
function renderInventoryMarkdown(inventory, fields, { bullet, heading, labels }) {
  const simple = inventory !== null && typeof inventory === 'object' && !Array.isArray(inventory)
    && Object.entries(inventory).every(([key, value]) => fields.some(([field]) => field === key)
      && (typeof value === 'string' || (Array.isArray(value) && value.every(item => typeof item === 'string'))));
  if (!simple) return `${bullet}${escapedInventoryText(JSON.stringify(inventory))}\n`;
  return fields.map(([key, title]) => {
    const value = inventory[key];
    if (value === undefined || value === '' || value.length === 0) return '';
    const items = Array.isArray(value) ? value : [value];
    const prefix = heading ? `${heading}${title}${heading}\n\n` : '';
    return prefix + items.map(item => `${bullet}${labels ? `${title}: ` : ''}${escapedInventoryText(item)}\n`).join('') + '\n';
  }).join('');
}

const SOIL_FIELDS = [['leaf_litter', 'Leaf litter'], ['deep_soil', 'Deep soil'], ['drainage', 'Drainage']];
const CREW_FIELDS = [['springtails', 'Springtails'], ['isopods', 'Isopods'], ['other', 'Other']];
const PLANT_FIELDS = [['background', 'Background'], ['cork_mounted', 'Cork-mounted / epiphytes'], ['ground', 'Ground']];

module.exports = { renderInventoryMarkdown, SOIL_FIELDS, CREW_FIELDS, PLANT_FIELDS };
