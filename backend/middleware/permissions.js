/**
 * Role → permission matrix for admin-panel access.
 *
 * `admin` can use the admin panel (enforced by `requireAdmin` in auth.js).
 * Operations that change platform configuration or are destructive are
 * restricted to `super_admin` and must be guarded with `requirePermission`.
 *
 * Keep this matrix in sync with docs/SECURITY_SETUP.md (Admin Role Permission Matrix).
 */
export const PERMISSIONS = Object.freeze({
  ADMIN_ACCESS: "admin:access",
  CHAINS_WRITE: "chains:write",
  TOKENS_WRITE: "tokens:write",
  INDEXER_RESET: "indexer:reset",
  FEES_MANAGE: "fees:manage",
  CONTRACTS_UPGRADE: "contracts:upgrade",
  ADMINS_MANAGE: "admins:manage",
});

const ADMIN_PERMISSIONS = Object.freeze([PERMISSIONS.ADMIN_ACCESS]);

export const ROLE_PERMISSIONS = Object.freeze({
  user: Object.freeze([]),
  admin: ADMIN_PERMISSIONS,
  super_admin: Object.freeze([
    ...ADMIN_PERMISSIONS,
    PERMISSIONS.CHAINS_WRITE,
    PERMISSIONS.TOKENS_WRITE,
    PERMISSIONS.INDEXER_RESET,
    PERMISSIONS.FEES_MANAGE,
    PERMISSIONS.CONTRACTS_UPGRADE,
    PERMISSIONS.ADMINS_MANAGE,
  ]),
});

export const hasPermission = (role, permission) =>
  Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role) &&
  ROLE_PERMISSIONS[role].includes(permission);

/** Requires the authenticated user's role to grant `permission`. Use after `authenticate`. */
export const requirePermission = (permission) => (req, res, next) => {
  if (!hasPermission(req.user?.role, permission)) {
    return res.status(403).json({ error: "Insufficient permissions" });
  }
  next();
};
