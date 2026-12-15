import { Router } from 'express';
import mongoose from 'mongoose';
import { RolePermission } from '../models/RolePermission.js';
import { User } from '../models/User.js';
import { PERMISSION_CATALOG, DEFAULT_PERMISSIONS, sanitizePermissionOverrides } from '../config/permissions.js';
import { protect, superAdminOnly } from '../middleware/auth.js';
import { asyncHandler, HttpError } from '../utils/asyncHandler.js';

const router = Router();
router.use(protect, superAdminOnly);

const ROLES = ['admin', 'team'];
const memberFields = 'name email role isActive';
const memberFilter = { role: { $in: ROLES }, deletedAt: null };

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const [admin, team] = await Promise.all(ROLES.map((r) => RolePermission.forRole(r)));
    res.json({ catalog: PERMISSION_CATALOG, roles: { admin, team }, defaults: DEFAULT_PERMISSIONS });
  })
);

router.get('/members', asyncHandler(async (_req, res) => {
  const members = await User.find(memberFilter).select(memberFields).sort({ name: 1, email: 1 }).lean();
  res.json({ members });
}));

router.get('/members/:id', asyncHandler(async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) throw new HttpError(400, 'Select a valid member');
  const member = await User.findOne({ ...memberFilter, _id: req.params.id }).select(`${memberFields} +permissionOverrides`).lean();
  if (!member) throw new HttpError(404, 'Member not found');
  const { permissionOverrides, ...profile } = member;
  res.json({ member: profile, overrides: sanitizePermissionOverrides(permissionOverrides) });
}));

router.put('/members/:id', asyncHandler(async (req, res) => {
  const { overrides: input, role } = req.body;
  if (!mongoose.isObjectIdOrHexString(req.params.id) || !ROLES.includes(role)) throw new HttpError(400, 'Select a valid member and role');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Enter member permissions');
  const overrides = sanitizePermissionOverrides(input);
  const update = Object.keys(overrides).length ? { $set: { permissionOverrides: overrides } } : { $unset: { permissionOverrides: 1 } };
  const result = await User.updateOne({ ...memberFilter, _id: req.params.id, role }, update);
  if (!result.matchedCount) throw new HttpError(409, 'This member’s role changed or the account was removed. Select the member again.');
  res.json({ overrides });
}));

router.put(
  '/:role',
  asyncHandler(async (req, res) => {
    if (!ROLES.includes(req.params.role)) throw new HttpError(400, 'Unknown role');
    const permissions = await RolePermission.setForRole(req.params.role, req.body.permissions, req.user._id);
    res.json({ permissions });
  })
);

export default router;
