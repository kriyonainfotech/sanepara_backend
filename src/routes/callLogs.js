import { Router } from 'express';
import mongoose from 'mongoose';
import { CALL_CLIENT_NAME_LIMIT, CALL_DIRECTIONS, CALL_NOTE_LIMIT, CallLog } from '../models/CallLog.js';
import { Customer } from '../models/Customer.js';
import { can, isSuperAdmin, protect } from '../middleware/auth.js';
import { asyncHandler, HttpError } from '../utils/asyncHandler.js';
import { dayKey, isDayKey } from '../utils/dates.js';

const router = Router();
const PAGE_SIZE = 20;
const newestFirst = { calledAt: -1, _id: -1 };
router.use(protect, can('customers', 'view'));

const callVisibility = (user) => user.role === 'team' ? { loggedBy: user._id } : {};

async function findCustomer(id, fields) {
  if (!mongoose.isObjectIdOrHexString(id)) throw new HttpError(400, 'Select a valid client');
  const customer = await Customer.findById(id).select(fields).lean();
  if (!customer) throw new HttpError(404, 'Client not found');
  return customer;
}

function dateBound(value, time) {
  if (value === undefined) return null;
  if (!isDayKey(value)) throw new HttpError(400, 'Enter a valid filter date');
  const date = new Date(`${value}T${time}+05:30`);
  if (dayKey(date) !== value) throw new HttpError(400, 'Enter a valid filter date');
  return date;
}

router.get('/members', asyncHandler(async (req, res) => {
  const visibility = callVisibility(req.user);
  const members = await CallLog.aggregate([
    ...(visibility.loggedBy ? [{ $match: visibility }] : []),
    { $sort: { loggedBy: 1, calledAt: -1, _id: -1 } },
    { $group: { _id: '$loggedBy', name: { $first: '$loggedByName' } } },
    { $sort: { name: 1, _id: 1 } },
  ]);
  res.json({ members });
}));

async function historyFilters(query, user) {
  const from = dateBound(query.from, '00:00:00.000');
  const to = dateBound(query.to, '23:59:59.999');
  if (from && to && from > to) throw new HttpError(400, 'From date must be on or before the to date');
  const customer = query.customer === undefined
    ? null
    : await findCustomer(query.customer, 'businessName contactPerson phone email');
  const filter = callVisibility(user);
  if (customer) filter.customer = customer._id;
  if (query.loggedBy !== undefined) {
    if (!mongoose.isObjectIdOrHexString(query.loggedBy)) throw new HttpError(400, 'Select a valid team member');
    if (filter.loggedBy && !filter.loggedBy.equals(query.loggedBy)) throw new HttpError(403, 'You can only view calls you logged');
    filter.loggedBy ??= query.loggedBy;
  }
  if (from || to) filter.calledAt = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
  return { customer, filter };
}

router.get('/export', asyncHandler(async (req, res) => {
  const { filter } = await historyFilters(req.query, req.user);
  const calls = await CallLog.find(filter).select('customerName direction calledAt loggedByName notes').sort(newestFirst).lean();
  res.json({ calls });
}));

router.get('/', asyncHandler(async (req, res) => {
  const { customer, filter } = await historyFilters(req.query, req.user);
  const total = await CallLog.countDocuments(filter);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1));
  const calls = await CallLog.find(filter)
    .sort(newestFirst)
    .skip((page - 1) * PAGE_SIZE)
    .limit(PAGE_SIZE)
    .lean();
  res.json({ customer, calls, total, page, pages });
}));

async function callFields(body = {}, previous) {
  const { customer: customerId, direction, calledAt } = body;
  const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
  if (!notes || notes.length > CALL_NOTE_LIMIT) {
    throw new HttpError(400, `Enter conversation notes of up to ${CALL_NOTE_LIMIT} characters`);
  }
  if (!CALL_DIRECTIONS.includes(direction)) throw new HttpError(400, 'Select a call direction');

  const callTime = typeof calledAt === 'string' ? new Date(calledAt) : new Date(NaN);
  if (Number.isNaN(callTime.getTime()) || callTime.toISOString() !== calledAt || callTime > new Date()) {
    throw new HttpError(400, 'Enter a valid call date and time that has already passed');
  }

  const customer = customerId === undefined ? null : (
    previous?.customer?.toString() === customerId
      ? { _id: previous.customer, businessName: previous.customerName }
      : await findCustomer(customerId, 'businessName')
  );
  const typedName = typeof body.customerName === 'string' ? body.customerName.trim() : '';
  if (!customer && (!typedName || typedName.length > CALL_CLIENT_NAME_LIMIT)) {
    throw new HttpError(400, `Select an existing client or enter a client name of up to ${CALL_CLIENT_NAME_LIMIT} characters`);
  }
  return {
    customer: customer?._id ?? null,
    customerName: customer?.businessName ?? typedName,
    direction,
    calledAt: callTime,
    notes,
  };
}

async function manageableCall(req) {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) throw new HttpError(400, 'Select a valid call');
  const call = await CallLog.findOne({ _id: req.params.id, ...callVisibility(req.user) }).lean();
  if (!call) throw new HttpError(404, 'Call not found');
  if (!isSuperAdmin(req.user) && !call.loggedBy.equals(req.user._id)) {
    throw new HttpError(403, 'You can only manage calls you logged');
  }
  return call;
}

router.post('/', asyncHandler(async (req, res) => {
  const fields = await callFields(req.body);
  const call = await CallLog.create({ ...fields, loggedBy: req.user._id, loggedByName: req.user.name });
  res.status(201).json({ call });
}));

router.put('/:id', asyncHandler(async (req, res) => {
  const previous = await manageableCall(req);
  if (req.body.updatedAt !== previous.updatedAt.toISOString()) throw new HttpError(409, 'This call has changed. Reopen it and try again.');
  const fields = await callFields(req.body, previous);
  const call = await CallLog.findOneAndUpdate(
    { _id: previous._id, updatedAt: previous.updatedAt },
    { $set: fields },
    { returnDocument: 'after', runValidators: true }
  );
  if (!call) throw new HttpError(409, 'This call has changed. Reopen it and try again.');
  res.json({ call });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const call = await manageableCall(req);
  const result = await CallLog.deleteOne({ _id: call._id });
  if (!result.deletedCount) throw new HttpError(404, 'Call not found');
  res.status(204).end();
}));

export default router;
