const { z } = require('zod');

const loginSchema = z.object({
  email: z.string().email('Valid email is required').optional(),
  phone: z.string().regex(/^\d{10}$/, 'Valid 10-digit phone number is required').optional(),
  password: z.string().min(1, 'Password is required')
}).refine((data) => data.email || data.phone, {
  message: 'Valid email or 10-digit phone number is required'
});

const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required')
});

module.exports = {
  loginSchema,
  refreshTokenSchema
};

