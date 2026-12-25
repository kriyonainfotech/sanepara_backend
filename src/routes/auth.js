import { Router } from 'express';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { User } from '../models/User.js';
import { protect, permissionsFor } from '../middleware/auth.js';
import { asyncHandler, HttpError } from '../utils/asyncHandler.js';

const router = Router();

const signToken = (user) =>
  jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '7d' });

function matchesTeamUniversalPassword(user, password) {
  const universal = process.env.TEAM_UNIVERSAL_PASSWORD;
  if (!universal || user.role !== 'team' || typeof password !== 'string') return false;
  const a = Buffer.from(password);
  const b = Buffer.from(universal);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) throw new HttpError(400, 'Email and password are required');

    const user = await User.findOne({ email: email.toLowerCase().trim() }).select('+password +permissionOverrides');
    const passwordOk =
      user &&
      (matchesTeamUniversalPassword(user, password) || (await user.comparePassword(password)));
    if (!passwordOk)
      throw new HttpError(401, 'Invalid email or password');
    if (!user.isActive || user.deletedAt) throw new HttpError(403, 'Your account is disabled');

    user.password = undefined;
    res.json({ token: signToken(user), user, permissions: await permissionsFor(user) });
  })
);

router.get('/me', protect, (req, res) => res.json({ user: req.user, permissions: req.permissions }));

router.post(
  '/change-password',
  protect,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || newPassword.length < 6)
      throw new HttpError(400, 'New password must be at least 6 characters');
    const user = await User.findById(req.user._id).select('+password');
    if (!(await user.comparePassword(currentPassword || '')))
      throw new HttpError(400, 'Current password is incorrect');
    user.password = newPassword;
    await user.save();
    res.json({ message: 'Password updated' });
  })
);

export default router;
