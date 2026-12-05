import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import type { JwtClaims, Role } from '@pariksha/contracts';
import { config } from './config.js';
import { forbidden, unauthorized } from './errors.js';

declare global {
  namespace Express {
    interface Request {
      auth?: JwtClaims;
      traceId: string;
    }
  }
}

export function signToken(claims: JwtClaims, expiresIn: string = '12h'): string {
  return jwt.sign(claims, config.jwtSecret, { expiresIn } as jwt.SignOptions);
}

export function verifyToken(token: string): JwtClaims {
  return jwt.verify(token, config.jwtSecret) as JwtClaims;
}

export function authRequired(req: Request, _res: Response, next: NextFunction): void {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) return next(unauthorized());
  try {
    req.auth = verifyToken(header.slice(7));
    next();
  } catch {
    next(unauthorized('Invalid or expired token'));
  }
}

export function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) return next();
  try {
    req.auth = verifyToken(header.slice(7));
  } catch {
    // ignore invalid optional token
  }
  next();
}

export function roles(...allowed: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) return next(unauthorized());
    if (!allowed.includes(req.auth.role)) return next(forbidden());
    next();
  };
}

export function requireInternal(req: Request, _res: Response, next: NextFunction): void {
  if (req.header('x-internal-token') !== config.internalToken) {
    return next(unauthorized('Internal token required'));
  }
  next();
}

export function isAdmin(req: Request): boolean {
  return req.auth?.role === 'admin';
}
