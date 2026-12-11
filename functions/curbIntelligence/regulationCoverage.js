'use strict';
// Interpretation coverage is independent of retrieval completeness and curb identity.
const CATEGORIES = ['cleaning', 'restrictions', 'timeLimits', 'meters'];
const STATES = new Set(['verified', 'verified_empty', 'incomplete', 'unknown', 'conflict']);
const COVERAGE_VERSION = 'regulation-interpretation-2';
const validCoverage = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && CATEGORIES.every(key => STATES.has(value[key]));
function categoryOf(rule) {
  if (rule?.category === 'cleaning' || rule?.type === 'streetCleaning') return 'cleaning';
  if (rule?.category === 'timeLimit' || rule?.type === 'timeLimited') return 'timeLimits';
  if (rule?.category === 'meter' || rule?.type === 'meter') return 'meters';
  return 'restrictions';
}
function categoriesForSign(description) {
  const text = String(description || '').trim().toUpperCase();
  // Narrow traffic-only identities. Unrecognized text is never proof of irrelevance.
  if (/^(ONE WAY|STOP|YIELD|DO NOT ENTER|SPEED LIMIT \d+)(?:\s*(?:<-+>|-+>|<-+))?$/.test(text)) return [];
  const categories = new Set();
  const cleaning = /BROOM|SANITATION|STREET CLEANING/.test(text);
  if (cleaning) categories.add('cleaning');
  // The ordinary cleaning sign's NO PARKING heading is part of that one
  // regulation; additional prohibitions and other terms are separate categories.
  const prohibitions = cleaning ? text.replace(/NO PARKING/, '') : text;
  if (/NO PARKING|NO STANDING|NO STOPPING|BUS STOP|LOADING ZONE/.test(prohibitions)) categories.add('restrictions');
  if (/\b(?:HOUR|HR|MINUTE|MIN)\b.*PARKING|TIME LIMIT/.test(text)) categories.add('timeLimits');
  if (/METER/.test(text)) { categories.add('meters'); categories.add('timeLimits'); }
  return categories.size ? CATEGORIES.filter(category => categories.has(category)) : CATEGORIES;
}
function classifyRegulationCoverage(sources = {}, selected = {}) {
  const dot = sources?.dot, park = sources?.parkNyc;
  const coverage = Object.fromEntries(CATEGORIES.map(key => [key,
    dot?.state === 'complete' && STATES.has(dot?.regulationCoverage?.[key]) ? dot.regulationCoverage[key]
      : dot?.state === 'unavailable' && /incomplete|truncated/.test(dot.reason || '') ? 'incomplete' : 'unknown']));
  coverage.meters = coverage.meters === 'incomplete' ? 'incomplete'
    : park?.state === 'supported' && park.product ? 'verified'
    : park?.event === 'meter_no_match' && ['official_meter_missing', 'no_passenger_meter_rule'].includes(park.reason) ? 'verified_empty' : 'unknown';
  for (const rule of selected.rules || []) {
    const category = categoryOf(rule);
    if (coverage[category] === 'verified_empty') coverage[category] = 'verified';
    if (category === 'timeLimits' && (!Number.isSafeInteger(rule.maxStayMinutes) || rule.maxStayMinutes <= 0)) coverage[category] = 'incomplete';
  }
  for (const conflict of selected.conflicts || []) {
    const category = { cleaning: 'cleaning', restriction: 'restrictions', timeLimit: 'timeLimits', meter: 'meters' }[conflict?.category];
    for (const key of category ? [category] : CATEGORIES) coverage[key] = 'conflict';
  }
  return coverage;
}
function summarizeCoverage(coverage, hasRules = false) {
  const values = CATEGORIES.map(key => coverage[key]);
  if (values.includes('conflict')) return { regulationStatus: 'unknown', regulationCompleteness: 'unknown', regulationAvailability: 'conflict' };
  const complete = values.every(value => value === 'verified' || value === 'verified_empty');
  const present = values.includes('verified') || hasRules;
  return { regulationStatus: complete ? (present ? 'verified' : 'verified_empty') : present ? 'partial' : 'unknown',
    regulationCompleteness: complete ? 'complete' : 'incomplete', regulationAvailability: complete ? 'available' : 'unavailable' };
}
module.exports = { CATEGORIES, COVERAGE_VERSION, validCoverage, categoryOf, categoriesForSign, classifyRegulationCoverage, summarizeCoverage };
