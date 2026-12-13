/**
 * Unified Case Order (CO), Work Order (WO), and Service Order (SO) ID utilities.
 *
 * Hierarchy:
 * - Case Order:    CO-{YY}-{O|R}{NNNNN}           (e.g. CO-26-O12345, CO-26-R12345)
 * - Work Order:    WO-{YY}-{O|R}{NNNNN}[A|B|C...]  (single: WO-26-R12345; multi: WO-26-R12345A, WO-26-R12345B)
 * - Service Order: SO-{YY}-{O|R}{NNNNN}[A|B...]T{N} (e.g. SO-26-R12345T1, SO-26-R12345BT2)
 */

const NEW_ID_REGEX = /^(CO|WO|SO)-(\d{2})-([OR])(\d{5})([A-Z]+)?(?:T(\d+))?$/i;

function getTwoDigitYear(yearOrDate) {
  if (typeof yearOrDate === 'number' && yearOrDate >= 2000) {
    return String(yearOrDate).slice(-2);
  }
  const str = String(yearOrDate || '').trim();
  const fourDigitMatch = str.match(/\b(20\d{2})\b/);
  if (fourDigitMatch) return fourDigitMatch[1].slice(-2);
  if (/^\d{2}$/.test(str)) return str;
  const parsed = Date.parse(str);
  if (!Number.isNaN(parsed)) {
    return String(new Date(parsed).getFullYear()).slice(-2);
  }
  return String(new Date().getFullYear()).slice(-2);
}

function resolveSourceCode({ raisedBy = '', sourceApp = '', isCommonArea = false, complaintScope = '', apartment = '' } = {}) {
  const rb = String(raisedBy || '').toUpperCase();
  const src = String(sourceApp || '').toUpperCase();
  if (rb.includes('RWA') || src === 'RWA') return 'R';
  if (rb.includes('RESID') || src === 'RESIDENCE' || src === 'RESIDENT') return 'O';
  const scope = String(complaintScope || '').toLowerCase();
  const apt = String(apartment || '').toLowerCase();
  if (isCommonArea || scope.includes('common') || apt === 'common area' || apt === 'outside area') {
    return 'R';
  }
  return 'O';
}

function extractNumericSerial(rawId, fallbackSeed = 1) {
  const s = String(rawId || '').trim();
  if (!s) return Math.max(1, Number(fallbackSeed) || 1);
  if (/^\d+$/.test(s)) return Math.max(1, parseInt(s, 10) % 100000 || 1);
  const tailMatch = s.match(/(\d+)(?!.*\d)/);
  if (tailMatch) {
    const parsed = parseInt(tailMatch[1], 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed % 100000 || 1;
  }
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) % 99999;
  }
  return hash + 1;
}

function formatSerial5(num) {
  const clean = Math.max(1, Math.abs(parseInt(num, 10) || 1)) % 100000;
  return String(clean || 1).padStart(5, '0');
}

function parseOrderId(id) {
  const match = String(id || '').trim().match(NEW_ID_REGEX);
  if (!match) return null;
  return {
    type: match[1].toUpperCase(),
    yy: match[2],
    sourceCode: match[3].toUpperCase(),
    serial: match[4],
    workLetter: (match[5] || '').toUpperCase(),
    techNumber: match[6] ? parseInt(match[6], 10) : null,
    core: `${match[2]}-${match[3].toUpperCase()}${match[4]}`,
  };
}

function extractCaseCore(idOrContext, fallbackOpts = {}) {
  const parsed = parseOrderId(idOrContext);
  if (parsed) return parsed.core;

  const yy = getTwoDigitYear(fallbackOpts.createdAt || fallbackOpts.year || fallbackOpts.caseOrderId);
  const sourceCode = resolveSourceCode(fallbackOpts);
  const serial = formatSerial5(
    extractNumericSerial(fallbackOpts.serialSource ?? idOrContext ?? fallbackOpts.caseOrderId, fallbackOpts.fallbackSeq || 1)
  );
  return `${yy}-${sourceCode}${serial}`;
}

function buildCaseOrderId(idOrContext, fallbackOpts = {}) {
  const parsed = parseOrderId(idOrContext);
  if (parsed) return `CO-${parsed.core}`;
  return `CO-${extractCaseCore(idOrContext, fallbackOpts)}`;
}

function getWorkOrderLetter(index = 0) {
  const idx = Math.max(0, Number(index) || 0);
  return String.fromCharCode(65 + (idx % 26));
}

function buildWorkOrderId(caseOrderOrCore, workOrderIndex = 0, totalWorkOrders = 1, fallbackOpts = {}) {
  const parsed = parseOrderId(caseOrderOrCore);
  if (parsed && parsed.type === 'WO' && totalWorkOrders <= 1 && workOrderIndex === 0) {
    return `WO-${parsed.core}${parsed.workLetter || ''}`;
  }
  const core = parsed ? parsed.core : extractCaseCore(caseOrderOrCore, fallbackOpts);
  const suffix = totalWorkOrders > 1 || workOrderIndex > 0 ? getWorkOrderLetter(workOrderIndex) : '';
  return `WO-${core}${suffix}`;
}

function buildServiceOrderId(workOrderOrCaseId, techIndex = 0, workOrderIndex = 0, totalWorkOrders = 1, fallbackOpts = {}) {
  const parsed = parseOrderId(workOrderOrCaseId);
  if (parsed) {
    const letter = parsed.workLetter || (totalWorkOrders > 1 || workOrderIndex > 0 ? getWorkOrderLetter(workOrderIndex) : '');
    return `SO-${parsed.core}${letter}T${Math.max(1, Number(techIndex) + 1)}`;
  }
  const woId = buildWorkOrderId(workOrderOrCaseId, workOrderIndex, totalWorkOrders, fallbackOpts);
  return `SO-${woId.replace(/^WO-/i, '')}T${Math.max(1, Number(techIndex) + 1)}`;
}

module.exports = {
  NEW_ID_REGEX,
  getTwoDigitYear,
  resolveSourceCode,
  extractNumericSerial,
  formatSerial5,
  parseOrderId,
  extractCaseCore,
  buildCaseOrderId,
  getWorkOrderLetter,
  buildWorkOrderId,
  buildServiceOrderId,
};
