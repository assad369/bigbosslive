import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AdminRole, BanDetails } from '@bigboss/shared';
import type { Ctx } from '../context.js';
import type { UserDoc } from '../db/schema.js';
import { AppError, unauthorized } from '../lib/errors.js';
import type { VerifiedToken } from '../infra/firebase.js';
import { requestDevice, type DeviceKeys } from '../lib/device-identity.js';

export interface AuthUser {
  uid: string;
  token: VerifiedToken;
  /** Admin role from the verified custom claim — the claim, not the Mongo mirror, is authoritative. */
  adminRole: AdminRole | null;
  user: UserDoc;
  /** The phone the request comes from (hashed keys; all null without device headers). */
  device: DeviceKeys;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthUser;
    /** Set by `requireToken` for the session bootstrap route, before a user document exists. */
    token?: VerifiedToken;
    requestId?: string;
  }
}

const LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60_000;

function bearer(req: Request): string | null {
  const header = req.header('authorization');
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

async function verify(ctx: Ctx, req: Request): Promise<VerifiedToken> {
  const token = bearer(req);
  if (!token) throw unauthorized();
  try {
    return await ctx.auth.verifyIdToken(token);
  } catch {
    throw unauthorized('Invalid or expired session');
  }
}

/** Verifies the Firebase ID token only. Used by `POST /v1/auth/session` to create the profile. */
export function requireToken(ctx: Ctx): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    req.token = await verify(ctx, req);
    next();
  };
}

/**
 * Verifies the token, loads the user, and enforces account and device bans and maintenance
 * mode. Every user-facing route except session bootstrap sits behind this.
 */
export function requireAuth(
  ctx: Ctx,
  opts: {
    /** The admin dashboard keeps working while the app is closed for maintenance. */
    duringMaintenance?: boolean;
    /**
     * Banned accounts may still use this route. Only account deletion opts in:
     * Play requires that anyone can delete their account.
     */
    forDeletion?: boolean;
  } = {},
): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const token = await verify(ctx, req);
    const user = await ctx.col.users.findOne({ _id: token.uid });
    if (!user || user.status === 'deleted') {
      throw new AppError(
        401,
        'profile_required',
        'Create a profile via POST /v1/auth/session first',
      );
    }
    const now = ctx.clock.now();
    if (user.status === 'banned' && !opts.forDeletion) {
      if (user.ban?.until && user.ban.until <= now) {
        await ctx.services.users.liftExpiredBan(user._id);
        user.status = 'active';
        user.ban = null;
      } else {
        throw accountBanned(user);
      }
    }

    // A blocked phone is refused whichever account it uses. Requests without a device id
    // (the admin dashboard) are not device-gated.
    const device = requestDevice(req);
    if (!opts.forDeletion) await ctx.services.deviceBans.assertDeviceAllowed(device);

    // Only users on the maintenance access list get through (503 `maintenance`).
    if (!opts.duringMaintenance) await ctx.services.maintenance.assertOpen(user._id);

    req.auth = { uid: user._id, token, adminRole: token.adminRole, user, device };

    // Fire-and-forget: bookkeeping must never fail a request.
    ctx.services.devices.touch(user._id, device);
    if (now.getTime() - user.lastSeenAt.getTime() > LAST_SEEN_WRITE_INTERVAL_MS) {
      void ctx.services.users
        .touch(user._id)
        .catch((err: unknown) => ctx.log.warn({ err }, 'touch failed'));
    }
    next();
  };
}

/** 403 `account_banned`, with the ban's reason and end (`BanDetails`). */
export function accountBanned(user: Pick<UserDoc, 'ban'>): AppError {
  const details: BanDetails = {
    reason: user.ban?.reason ?? null,
    until: user.ban?.until?.toISOString() ?? null,
    scope: 'account',
  };
  return new AppError(403, 'account_banned', 'This account is banned', details);
}
