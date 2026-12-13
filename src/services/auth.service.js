const jwt = require('jsonwebtoken');
const { JWT_SECRET, JWT_EXPIRES_IN, JWT_REFRESH_SECRET, JWT_REFRESH_EXPIRES_IN } = require('../config/env');
const ApiError = require('../utils/ApiError');

class AuthService {
  /**
   * REST credential login is permanently disabled.
   * All authentication must go through the SQL Web API (/api/Auth/login or /api/Auth/otp-login).
   */
  static async login() {
    throw new ApiError(
      410,
      'REST credential login is disabled. Authenticate exclusively against SQL Auth API (/api/Auth/login).',
      'SQL_AUTH_ONLY'
    );
  }

  /**
   * Refresh an access token using a SQL-issued refresh JWT (stateless, no MongoDB user lookup)
   */
  static async refreshAccessToken(refreshToken) {
    try {
      const decoded = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
      const tokenPayload = {
        userId: decoded.userId || decoded.id,
        id: decoded.id || decoded.userId,
        username: decoded.username,
        email: decoded.email,
        name: decoded.name,
        phone: decoded.phone,
        role: decoded.role,
        propertyId: decoded.propertyId || '1',
        householdId: decoded.householdId,
        flatId: decoded.flatId,
        flatNumber: decoded.flatNumber,
        apartmentName: decoded.apartmentName
      };

      const accessToken = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
      const newRefreshToken = jwt.sign(
        { ...tokenPayload, type: 'refresh' },
        JWT_REFRESH_SECRET,
        { expiresIn: JWT_REFRESH_EXPIRES_IN }
      );
      return { accessToken, refreshToken: newRefreshToken };
    } catch {
      throw ApiError.unauthorized('Invalid or expired refresh token', 'INVALID_REFRESH_TOKEN');
    }
  }

  /**
   * Return profile directly from verified SQL JWT claims (no MongoDB user collection)
   */
  static async getProfile(userClaims) {
    if (!userClaims) {
      throw ApiError.unauthorized('Authentication claims missing', 'UNAUTHENTICATED');
    }

    return {
      userId: userClaims.userId || userClaims.id,
      email: userClaims.email,
      name: userClaims.name,
      role: userClaims.role,
      propertyId: userClaims.propertyId || '1',
      householdId: userClaims.householdId || null,
      flatNumber: userClaims.flatNumber || null,
      apartmentName: userClaims.apartmentName || null
    };
  }
}

module.exports = AuthService;

