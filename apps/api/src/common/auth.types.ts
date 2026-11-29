export type Role = 'customer' | 'admin';

export interface AuthUser {
  id: string;
  role: Role;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
    accessExpiresAt?: number;
  }
}