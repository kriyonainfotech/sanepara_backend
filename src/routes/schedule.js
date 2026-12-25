import { Router } from 'express';
import mongoose from 'mongoose';
import { ScheduleItem } from '../models/ScheduleItem.js';
import { CustomerService } from '../models/CustomerService.js';
import { Task } from '../models/Task.js';
import { Service } from '../models/Service.js';
import { protect, can } from '../middleware/auth.js';
import { syncCustomerService, syncItemFromTask, revertItemForTask, validateSchedule, scheduleServiceTasks } from '../services/scheduleSync.js';
import { isDoneStatus } from '../services/taskStatus.js';
import { taskScope } from '../services/taskAccess.js';
import { asyncHandler, HttpError } from '../utils/asyncHandler.js';

const router = Router();
router.use(protect);

// Service bunches are the unit of scheduling. A bunch is "unscheduled" while
// any of its items has no task, "scheduled" while it has open tasks, and
// "completed" when every item is done (a partly scheduled bunch counts as both
// unscheduled and scheduled).
const bunchState = (b) => ({
  unscheduled: b.unscheduled > 0,
  scheduled: b.scheduled > 0,
  completed: b.total > 0 && b.completed === b.total,
});

const groupItems = [
  { $match: { status: { $ne: 'Cancelled' }, customerService: { $ne: null } } },
  {
    $group: {
      _id: '$customerService',
      customer: { $first: '$customer' },
      total: { $sum: 1 },
      unscheduled: { $sum: { $cond: [{ $eq: ['$status', 'Unscheduled'] }, 1, 0] } },
      scheduled: { $sum: { $cond: [{ $eq: ['$status', 'Scheduled'] }, 1, 0] } },
      completed: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } },
    },
  },
];

router.get(
  '/analytics',
  can('schedule', 'view'),
  asyncHandler(async (_req, res) => {
    const bunches = await ScheduleItem.aggregate(groupItems);
    const states = bunches.map(bunchState);
    res.json({
      data: {
        totalServices: bunches.length,
        totalPending: states.filter((s) => s.unscheduled).length,
        totalScheduled: states.filter((s) => s.scheduled).length,
        totalCompleted: states.filter((s) => s.completed).length,
      },
    });
  })
);

// Per-customer service counts, with the customer's name for the left column.
router.get(
  '/summary',
  can('schedule', 'view'),
  asyncHandler(async (_req, res) => {
    const bunches = await ScheduleItem.aggregate(groupItems);
    const byCustomer = {};
    for (const b of bunches) {
      const s = bunchState(b);
      const c = (byCustomer[b.customer] ||= { _id: b.customer, total: 0, unscheduled: 0, scheduled: 0, completed: 0 });
      c.total++;
      if (s.unscheduled) c.unscheduled++;
      if (s.scheduled) c.scheduled++;
      if (s.completed) c.completed++;
    }
    const customers = await mongoose.model('Customer').find({ _id: { $in: Object.keys(byCustomer) } }).select('businessName contactPerson phone').lean();
    const data = customers
      .map((c) => ({ ...byCustomer[c._id], businessName: c.businessName, contactPerson: c.contactPerson, phone: c.phone }))
      .sort((a, b) => a.businessName.localeCompare(b.businessName));
    res.json({ data });
  })
);

router.get(
  '/service-tracking',
  can('schedule', 'view'),
  asyncHandler(async (req, res) => {
    const active = { status: { $ne: 'cancelled' } };
    const serviceIds = await CustomerService.distinct('service', active);
    const services = await Service.find({ _id: { $in: serviceIds } }).select('name').sort({ name: 1 }).lean();
    const service = req.query.service
      ? services.find((item) => String(item._id) === req.query.service)
      : services[0];
    if (!service) return res.json({ services, service: null, data: [] });

    const assignments = await CustomerService.find({ ...active, service: service._id })
      .select('customer firmName gstNumber periodLabel')
      .populate('customer', 'businessName')
      .lean();
    const items = await ScheduleItem.find({
      customerService: { $in: assignments.map((item) => item._id) },
      status: { $ne: 'Cancelled' },
    })
      .select('customerService serviceTask content status order date linkedTask')
      .populate({
        path: 'linkedTask',
        match: await taskScope(req.user, req.permissions),
        select: 'assignedTo status',
        populate: { path: 'assignedTo', select: 'name' },
      })
      .sort({ order: 1, _id: 1 }).lean();
    const byAssignment = new Map();
    for (const item of items) {
      const key = String(item.customerService);
      if (!byAssignment.has(key)) byAssignment.set(key, []);
      byAssignment.get(key).push({
        _id: item._id,
        taskId: item.linkedTask?._id,
        key: String(item.serviceTask || `${item.order}:${item.content}`),
        title: item.content,
        status: item.status,
        date: item.date,
        assignee: item.linkedTask?.assignedTo?.name,
      });
    }
    const data = assignments.filter((item) => item.customer && byAssignment.has(String(item._id)))
      .map((item) => ({ ...item, steps: byAssignment.get(String(item._id)) }))
      .sort((a, b) => a.customer.businessName.localeCompare(b.customer.businessName));
    res.json({ services, service: service._id, data });
  })
);

// All service bunches of a customer with their items (and linked task info).
router.get(
  '/customer/:id',
  can('schedule', 'view'),
  asyncHandler(async (req, res) => {
    const scope = await taskScope(req.user, req.permissions);
    const [services, items] = await Promise.all([
      CustomerService.find({ customer: req.params.id, status: { $ne: 'cancelled' } }).populate('service', 'name').sort({ createdAt: -1 }).lean(),
      ScheduleItem.find({ customer: req.params.id, status: { $ne: 'Cancelled' } })
        .populate({ path: 'linkedTask', match: scope, select: 'title status dueDate taskTime assignedTo completedAt', populate: { path: 'assignedTo', select: 'name' } })
        .sort({ order: 1 })
        .lean(),
    ]);
    const byBunch = {};
    for (const i of items) (byBunch[i.customerService] ||= []).push(i);
    const data = services
      .map((s) => {
        const its = byBunch[s._id] || [];
        const tasks = its.map((i) => i.linkedTask).filter(Boolean);
        const open = tasks.filter((t) => !isDoneStatus(t.status));
        const ref = open[0] || tasks[0];
        return {
          ...s,
          serviceName: [s.service?.name || its[0]?.postType || 'Service', s.periodLabel].filter(Boolean).join(' · '),
          items: its,
          total: its.length,
          unscheduled: its.filter((i) => i.status === 'Unscheduled').length,
          scheduled: its.filter((i) => i.status === 'Scheduled').length,
          completed: its.filter((i) => i.status === 'Completed').length,
          assignedTo: ref?.assignedTo || null,
          dueDate: ref?.dueDate || null,
          taskTime: ref?.taskTime || null,
          mixed: new Set(open.map((t) => `${t.assignedTo?._id}|${t.dueDate}`)).size > 1,
        };
      })
      .filter((b) => b.total > 0);
    res.json({ data });
  })
);

// Schedule a whole service: every unscheduled item becomes a task for one member on one day.
router.post(
  '/bunch/:id',
  can('schedule', 'manage'),
  asyncHandler(async (req, res) => {
    const cs = await CustomerService.findById(req.params.id).populate('service', 'name');
    if (!cs) throw new HttpError(404, 'Service not found');
    const schedule = await validateSchedule(req.body, req.user, req.permissions);
    const tasks = await scheduleServiceTasks(cs, cs.service?.name, schedule, req.user._id);
    res.status(201).json({ message: `${tasks.length} tasks scheduled`, count: tasks.length });
  })
);

// Reschedule: move every open task of the service to a member / day.
router.put(
  '/bunch/:id',
  can('schedule', 'manage'),
  asyncHandler(async (req, res) => {
    const cs = await CustomerService.findById(req.params.id);
    if (!cs) throw new HttpError(404, 'Service not found');
    const { assignedTo, dueDate, taskTime } = await validateSchedule(req.body, req.user, req.permissions);
    const tasks = await Task.find({ customerService: cs._id, ...await taskScope(req.user, req.permissions) });
    const open = tasks.filter((t) => !isDoneStatus(t.status));
    if (!open.length) throw new HttpError(400, 'No open tasks to reschedule');
    for (const t of open) {
      Object.assign(t, { assignedTo, dueDate, taskTime: taskTime ?? t.taskTime });
      await t.save();
      await syncItemFromTask(t);
    }
    res.json({ message: `${open.length} tasks rescheduled`, count: open.length });
  })
);

// Unschedule: remove the service's open tasks; their items go back to Unscheduled.
router.delete(
  '/bunch/:id',
  can('schedule', 'manage'),
  asyncHandler(async (req, res) => {
    const cs = await CustomerService.findById(req.params.id);
    if (!cs) throw new HttpError(404, 'Service not found');
    const open = (await Task.find({ customerService: cs._id, ...await taskScope(req.user, req.permissions) })).filter((t) => !isDoneStatus(t.status));
    if (!open.length) throw new HttpError(400, 'No open tasks to unschedule');
    await Task.deleteMany({ _id: { $in: open.map((t) => t._id) } });
    for (const t of open) await revertItemForTask(t);
    res.json({ message: `${open.length} tasks unscheduled`, count: open.length });
  })
);

// Rename a single item inside a service (title follows onto its task).
router.put(
  '/:id',
  can('schedule', 'manage'),
  asyncHandler(async (req, res) => {
    const item = await ScheduleItem.findById(req.params.id);
    if (!item) throw new HttpError(404, 'Item not found');
    if (item.status === 'Completed') throw new HttpError(400, 'You cannot edit a completed item');
    if (item.linkedTask && !(await Task.exists({ _id: item.linkedTask, ...await taskScope(req.user, req.permissions) })))
      throw new HttpError(403, 'You do not have access to the linked task');
    const content = req.body.content?.trim();
    if (!content) throw new HttpError(400, 'Title is required');
    item.content = content;
    await item.save();
    if (item.linkedTask) await Task.findByIdAndUpdate(item.linkedTask, { title: content });
    res.json({ data: item });
  })
);

router.delete(
  '/:id',
  can('schedule', 'manage'),
  asyncHandler(async (req, res) => {
    const item = await ScheduleItem.findById(req.params.id);
    if (!item) throw new HttpError(404, 'Item not found');
    if (item.status === 'Completed') throw new HttpError(400, 'You cannot delete a completed item');
    if (item.linkedTask && !(await Task.exists({ _id: item.linkedTask, ...await taskScope(req.user, req.permissions) })))
      throw new HttpError(403, 'You do not have access to the linked task');
    if (item.linkedTask) await Task.findByIdAndDelete(item.linkedTask);
    await item.deleteOne();
    await syncCustomerService(item.customerService);
    res.json({ message: 'Item removed from the service' });
  })
);

export default router;
