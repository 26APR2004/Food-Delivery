import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '../../config.js';
import { Errors } from '../../common/errors.js';
import type { AuthUser, UserRole } from '../../common/types.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
    rawBody?: Buffer;
  }
}

interface JwtPayload {
  sub: string;
  role: UserRole;
  name?: string;
}

export function signToken(user: AuthUser, expiresIn?: string): string {
  const config = getConfig();
  const payload: JwtPayload = {
    sub: user.id,
    role: user.role,
    ...(user.name ? { name: user.name } : {}),
  };
  return jwt.sign(payload, config.JWT_SECRET, {
    expiresIn: (expiresIn ?? config.JWT_EXPIRES_IN) as jwt.SignOptions['expiresIn'],
  });
}

export function verifyToken(token: string): AuthUser {
  const config = getConfig();
  try {
    const decoded = jwt.verify(token, config.JWT_SECRET) as JwtPayload;
    if (!decoded || typeof decoded.sub !== 'string' || !decoded.role) {
      throw Errors.unauthorized('Invalid token payload', 'INVALID_TOKEN');
    }
    return {
      id: decoded.sub,
      role: decoded.role,
      name: decoded.name,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'TokenExpiredError') {
      throw Errors.unauthorized('Token expired', 'TOKEN_EXPIRED');
    }
    throw Errors.unauthorized('Invalid authentication token', 'INVALID_TOKEN');
  }
}

export function extractBearerToken(req: FastifyRequest): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }
  return null;
}

export async function authenticate(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = extractBearerToken(req);
  if (!token) {
    throw Errors.unauthorized('Missing Bearer token', 'MISSING_TOKEN');
  }
  req.user = verifyToken(token);
}

export async function authenticateSse(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  let token = extractBearerToken(req);
  if (!token && req.query && typeof (req.query as Record<string, unknown>).token === 'string') {
    token = (req.query as Record<string, string>).token.trim();
  }
  if (!token) {
    throw Errors.unauthorized('Missing Bearer token', 'MISSING_TOKEN');
  }
  req.user = verifyToken(token);
}

export function requireRoles(...roles: UserRole[]) {
  return async function roleGuard(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
    if (!req.user) {
      throw Errors.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    if (!roles.includes(req.user.role)) {
      throw Errors.forbidden(
        `Role '${req.user.role}' is not allowed to access this resource`,
        'INSUFFICIENT_ROLE',
        { required: roles, actual: req.user.role }
      );
    }
  };
}
