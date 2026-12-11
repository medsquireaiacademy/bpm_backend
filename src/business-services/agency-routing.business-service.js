const DEFAULT_WEB_API_BASE = 'http://localhost:5286';

const CATEGORY_GROUPS = [
  ['housekeeping and cleaning', 'cleaning', 'cleaning and sanitation', 'sanitation', 'cleanliness', 'housekeeping', 'daily works'],
  ['waste management', 'waste & garbage collection', 'garbage'],
  ['pest control', 'pest'],
  ['plumbing', 'plumbing & civil', 'water supply', 'water pump and motor', 'water pump maintenance', 'water pumps', 'stp / wtp / water treatment', 'water & pump'],
  ['electrical maintenance', 'electrical repairs', 'electrical', 'electrical & ac', 'electricity and lighting'],
  ['hvac / air conditioning', 'ac and appliance repair', 'air conditioning', 'ac maintenance', 'hvac', 'electrical & ac'],
  ['appliance repair', 'washing machine', 'refrigerator', 'ac and appliance repair'],
  ['civil works and carpentry', 'carpentry', 'civil & structural', 'civil', 'civil & repairs', 'plumbing & civil', 'apartment issues', 'common-area repairs'],
  ['painting and waterproofing', 'painting', 'seepage'],
  ['lift / elevator maintenance', 'lift maintenance', 'lift & elevator', 'lift / elevator'],
  ['dg set / generator maintenance', 'generator', 'dg set'],
  ['fire safety and fire protection systems', 'fire safety'],
  ['security services', 'security', 'access control and intercom'],
  ['it, networking and cctv', 'wi-fi and internet', 'internet & cctv', 'television', 'cctv'],
  ['landscaping and gardening', 'gardening and landscaping', 'park and garden', 'garden & common areas', 'fountain and water-feature maintenance'],
  ['swimming pool maintenance', 'swimming pool', 'pool'],
  ['gym / clubhouse equipment maintenance', 'gym equipment', 'indoor sports', 'function hall'],
  ['facility management', 'general maintenance', 'other maintenance', 'other']
];

const BROAD_FACILITY_TOKENS = new Set(['facility management', 'general maintenance']);

function normalizeToken(value = '') {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function getCategoryGroupIndex(value = '') {
  const norm = normalizeToken(value);
  if (!norm) return -1;
  return CATEGORY_GROUPS.findIndex((group) =>
    group.some((item) => item === norm || norm.includes(item) || item.includes(norm))
  );
}

function categoriesMatch(catA = '', catB = '') {
  const a = normalizeToken(catA);
  const b = normalizeToken(catB);
  if (!a || !b) return false;
  if (a === b) return true;
  const gA = getCategoryGroupIndex(a);
  const gB = getCategoryGroupIndex(b);
  return gA !== -1 && gA === gB;
}

function getAgencyTokens(agency = {}) {
  const tokens = new Set();
  if (agency.primaryCategory) tokens.add(agency.primaryCategory);
  if (Array.isArray(agency.categories)) {
    agency.categories.forEach((c) => { if (c) tokens.add(c); });
  }
  if (Array.isArray(agency.services)) {
    agency.services.forEach((s) => {
      if (s?.category) tokens.add(s.category);
      if (s?.specialization) tokens.add(s.specialization);
    });
  }
  if (Array.isArray(agency.propertyAssignments)) {
    agency.propertyAssignments.forEach((pa) => {
      if (Array.isArray(pa?.approvedServices)) {
        pa.approvedServices.forEach((s) => { if (s) tokens.add(s); });
      }
      if (Array.isArray(pa?.requestedServices)) {
        pa.requestedServices.forEach((s) => { if (s) tokens.add(s); });
      }
    });
  }
  return Array.from(tokens).filter(Boolean);
}

function scoreAgencyCategoryMatch(agency, requestedCategory) {
  const reqNorm = normalizeToken(requestedCategory);
  const tokens = getAgencyTokens(agency);

  for (const tok of tokens) {
    if (normalizeToken(tok) === reqNorm) {
      return { matched: true, score: 60, matchedCategory: tok, routingReason: `Exact category match (${tok})` };
    }
  }

  for (const tok of tokens) {
    if (!BROAD_FACILITY_TOKENS.has(normalizeToken(tok)) && categoriesMatch(tok, requestedCategory)) {
      return { matched: true, score: 40, matchedCategory: tok, routingReason: `Service trade match (${tok})` };
    }
  }

  const broadToken = tokens.find((tok) => BROAD_FACILITY_TOKENS.has(normalizeToken(tok)));
  if (broadToken) {
    return { matched: true, score: 15, matchedCategory: broadToken, routingReason: `Property facility coverage (${broadToken})` };
  }

  return { matched: false, score: 0, matchedCategory: null, routingReason: '' };
}

function matchesPropertyAssignment(agency = {}, propertyId = '', apartmentName = '') {
  const assignments = Array.isArray(agency.propertyAssignments) ? agency.propertyAssignments : [];
  if (assignments.length === 0) return false;

  const propIdStr = normalizeToken(propertyId);
  const aptNorm = normalizeToken(apartmentName);

  return assignments.some((pa) => {
    const st = normalizeToken(pa?.status || 'Active');
    if (st === 'rejected' || st === 'inactive' || st === 'suspended') return false;
    const paId = normalizeToken(pa?.propertyId);
    const paName = normalizeToken(pa?.propertyName);
    const paCode = normalizeToken(pa?.propertyCode);

    if (propIdStr && (paId === propIdStr || paCode === propIdStr)) return true;
    if (aptNorm && paName && (paName.includes(aptNorm) || aptNorm.includes(paName))) return true;
    return false;
  });
}

function isAgencyActive(agency = {}) {
  const name = normalizeToken(agency?.name);
  if (!name || name.includes('__pw_e2e') || name.includes('__verify')) return false;
  const st = normalizeToken(agency?.agreementStatus || 'Active');
  if (st.includes('reject') || st.includes('suspend') || st === 'draft' || st === 'inactive') return false;
  return true;
}

class AgencyRoutingBusinessService {
  static getWebApiBase() {
    return (process.env.WEB_API_BASE || DEFAULT_WEB_API_BASE).replace(/\/+$/, '');
  }

  static async fetchActiveAgencies() {
    const base = this.getWebApiBase();
    try {
      const res = await fetch(`${base}/api/Agency`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return [];
      const payload = await res.json();
      const summaries = (Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [])
        .filter(isAgencyActive);

      const detailed = await Promise.all(
        summaries.map(async (ag) => {
          try {
            const detRes = await fetch(`${base}/api/Agency/${encodeURIComponent(ag.id)}`, {
              signal: AbortSignal.timeout(4000)
            });
            if (!detRes.ok) return ag;
            const detPayload = await detRes.json();
            return detPayload?.data || ag;
          } catch {
            return ag;
          }
        })
      );
      return detailed.filter(isAgencyActive);
    } catch {
      return [];
    }
  }

  static async findAgencyForUser({ email, phone } = {}) {
    const agencies = await this.fetchActiveAgencies();
    const emailNorm = normalizeToken(email);
    const phoneDigits = String(phone || '').replace(/\D/g, '').slice(-10);

    return agencies.find((ag) => {
      if (emailNorm && normalizeToken(ag.email) === emailNorm) return true;
      const agDigits = String(ag.phone || '').replace(/\D/g, '').slice(-10);
      if (phoneDigits && agDigits && agDigits === phoneDigits) return true;
      return false;
    }) || null;
  }

  static async resolveAgencyForRequest({ category, propertyId, apartmentName } = {}) {
    if (!category) return null;
    const agencies = await this.fetchActiveAgencies();
    if (!agencies.length) return null;

    let best = null;
    for (const agency of agencies) {
      const catMatch = scoreAgencyCategoryMatch(agency, category);
      if (!catMatch.matched) continue;

      const propMatch = matchesPropertyAssignment(agency, propertyId, apartmentName);
      const totalScore = (propMatch ? 100 : 0) + catMatch.score;

      if (!best || totalScore > best.totalScore) {
        best = { agency, catMatch, propMatch, totalScore };
      }
    }

    if (!best) return null;

    const { agency, catMatch, propMatch } = best;
    return {
      agencyId: String(agency.id || agency.agencyCode || ''),
      agencyName: agency.name || '',
      agencyEmail: agency.email || '',
      agencyPhone: agency.phone || '',
      matchedCategory: catMatch.matchedCategory || category,
      routingReason: propMatch
        ? `${catMatch.routingReason} + Assigned to property`
        : catMatch.routingReason,
      routedAt: new Date()
    };
  }

  static getAgencyTokensForFilter(agency) {
    return getAgencyTokens(agency);
  }

  static categoriesMatch(catA, catB) {
    return categoriesMatch(catA, catB);
  }
}

module.exports = AgencyRoutingBusinessService;
