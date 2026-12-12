const { ROLES, normalizeRole } = require('../config/constants');
const ApiError = require('../utils/ApiError');

/**
 * Checks whether an authenticated resident user is currently privacy-restricted
 * because an RWA-approved tenant actively occupies the flat as temporary owner.
 */
class TenancyPrivacyBusinessService {
  static async resolveResidentPrivacy(req) {
    const user = req?.user;
    if (!user) return { restricted: false, activeTenantName: null, activeTenancyId: null };

    const role = normalizeRole(user.role || user.rawRole);
    if (role !== ROLES.RESIDENT) {
      return { restricted: false, activeTenantName: null, activeTenancyId: null };
    }

    const webApiBase = (process.env.WEB_API_BASE || '').replace(/\/+$/, '');
    const authHeader = req?.headers?.authorization;
    if (webApiBase && authHeader) {
      try {
        const res = await fetch(`${webApiBase}/api/Auth/me`, {
          method: 'GET',
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(2500)
        });
        if (res.ok) {
          const payload = await res.json().catch(() => null);
          const profile = payload?.data ?? payload;
          if (profile && typeof profile === 'object') {
            return {
              restricted: Boolean(profile.isOwnerPrivacyRestricted),
              isTemporaryOwner: Boolean(profile.isTemporaryOwner),
              activeTenantName: profile.activeTenantName || null,
              activeTenancyId: profile.activeTenancyId || null
            };
          }
        }
      } catch {
        // Fallback to JWT claim state if Web API check fails transiently
      }
    }

    const restrictedFromToken =
      user.isOwnerPrivacyRestricted === true || user.isOwnerPrivacyRestricted === 'true';
    const tempOwnerFromToken =
      user.isTemporaryOwner === true || user.isTemporaryOwner === 'true';
    return {
      restricted: restrictedFromToken,
      isTemporaryOwner: tempOwnerFromToken,
      activeTenantName: user.activeTenantName || null,
      activeTenancyId: user.activeTenancyId || null
    };
  }

  static async assertNotPrivacyRestricted(req) {
    const privacy = await this.resolveResidentPrivacy(req);
    if (privacy.restricted) {
      const tenantLabel = privacy.activeTenantName ? ` (${privacy.activeTenantName})` : '';
      throw ApiError.forbidden(
        `Access restricted due to tenant privacy: this flat is currently occupied by an RWA-approved tenant${tenantLabel}.`
      );
    }
    return privacy;
  }
}

module.exports = TenancyPrivacyBusinessService;
