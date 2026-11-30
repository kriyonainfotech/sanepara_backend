import { User } from '../models/User.js';

export async function taskScope(user) {
  if (user.role === 'superadmin') return {};
  if (user.role !== 'admin') return { assignedTo: user._id };
  const teamIds = await User.distinct('_id', { role: 'team' });
  return { assignedTo: { $in: [user._id, ...teamIds] } };
}

export function canAssignTask(user, assignee) {
  return user.role === 'superadmin' || String(user._id) === String(assignee._id)
    || (user.role === 'admin' && assignee.role === 'team');
}
