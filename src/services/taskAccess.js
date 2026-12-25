import { User } from '../models/User.js';

const hasPerm = (permissions, module, action) => Boolean(permissions?.[module]?.includes(action));

const hasTaskManagerPerm = (permissions) =>
  hasPerm(permissions, 'tasks', 'view')
  || hasPerm(permissions, 'tasks', 'create')
  || hasPerm(permissions, 'tasks', 'edit')
  || hasPerm(permissions, 'tasks', 'delete')
  || hasPerm(permissions, 'schedule', 'view')
  || hasPerm(permissions, 'schedule', 'manage');

export async function taskScope(user, permissions) {
  if (user.role === 'superadmin') return {};
  if (user.role !== 'admin' && !hasTaskManagerPerm(permissions)) return { assignedTo: user._id };
  const teamIds = await User.distinct('_id', { role: 'team' });
  return { assignedTo: { $in: [user._id, ...teamIds] } };
}

export function canAssignTask(user, assignee, permissions) {
  if (user.role === 'superadmin' || String(user._id) === String(assignee._id)) return true;
  const canAssignTeam = user.role === 'admin'
    || hasPerm(permissions, 'tasks', 'create')
    || hasPerm(permissions, 'tasks', 'edit')
    || hasPerm(permissions, 'schedule', 'manage');
  return canAssignTeam && assignee.role === 'team';
}
