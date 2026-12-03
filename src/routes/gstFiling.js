import { Router } from 'express';
import mongoose from 'mongoose';
import { GstFiling } from '../models/GstFiling.js';
import { Customer } from '../models/Customer.js';
import { CustomerService } from '../models/CustomerService.js';
import { Sale } from '../models/Sale.js';
import { nextNumber } from '../models/Counter.js';
import { buildSale, invoiceGroupFor, recalcSale } from '../services/sales.js';
import { getSetting, setSetting } from '../models/Setting.js';
import { createGstWork } from '../jobs/gstWork.js';
import { protect, can, hasPermission } from '../middleware/auth.js';
import { asyncHandler, HttpError } from '../utils/asyncHandler.js';
import { addDaysKey, isDayKey, todayKey } from '../utils/dates.js';
import { isQuarterly, periodEnd, periodLabel, prevMonthOf } from '../utils/periods.js';
import { COMPLIANCE_RULES } from '../config/compliance.js';
import { ScheduleItem } from '../models/ScheduleItem.js';
import { Task } from '../models/Task.js';
import { returnOfStep, returnStatus } from '../services/gstReturns.js';
import { syncCustomerService } from '../services/scheduleSync.js';
import { encrypt, decrypt } from '../utils/secretBox.js';

const router = Router();
router.use(protect);

const RETURN_TYPES = ['Monthly', 'Quarterly (QRMP)', 'Composition'];
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const gstBillKey = (filingId, period) => `${filingId}:${period}`;
const billingSettings = (req, filing) => {
  const { monthlyFilingFee, autoBillMonthly } = req.body;
  if (monthlyFilingFee === undefined && autoBillMonthly === undefined) return {};
  if (!hasPermission(req, 'sales', 'create')) throw new HttpError(403, 'Sales create permission is required to set filing fees');
  const fee = monthlyFilingFee === undefined ? filing?.monthlyFilingFee
    : monthlyFilingFee === '' || monthlyFilingFee === null ? undefined : Number(monthlyFilingFee);
  if (fee !== undefined && (!Number.isFinite(fee) || fee <= 0 || Math.round(fee * 100) <= 0))
    throw new HttpError(400, 'Enter a positive monthly filing fee');
  const enabled = autoBillMonthly === undefined ? filing?.autoBillMonthly : autoBillMonthly === true;
  if (enabled && !fee) throw new HttpError(400, 'Set a monthly fee before enabling automatic billing');
  return { monthlyFilingFee: fee === undefined ? undefined : Math.round(fee * 100) / 100, autoBillMonthly: Boolean(enabled) };
};
const escapeRegex = (s = '') => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const populate = (q) =>
  q.populate('customer', 'businessName contactPerson phone gstNumber').populate('addedBy', 'name').populate('history.by', 'name');

// Customers whose GST filing the firm is doing. ?status=running|stopped
router.get(
  '/',
  can('gst_filing', 'view'),
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.status === 'running') filter.isRunning = true;
    if (req.query.status === 'stopped') filter.isRunning = false;
    if (req.query.search?.trim()) {
      const rx = { $regex: escapeRegex(req.query.search.trim()), $options: 'i' };
      filter.$or = [
        { customer: { $in: await Customer.find({ $or: [{ businessName: rx }, { phone: rx }, { contactPerson: rx }] }).distinct('_id') } },
        { gstNumber: rx },
        { firmName: rx },
      ];
    }
    const [filings, running, stopped, withLogin] = await Promise.all([
      populate(GstFiling.find(filter).sort({ isRunning: -1, updatedAt: -1 })),
      GstFiling.countDocuments({ isRunning: true }),
      GstFiling.countDocuments({ isRunning: false }),
      GstFiling.find({ 'portalLogin.password': { $nin: [null, ''] } }).distinct('_id'),
    ]);
    const saved = new Set(withLogin.map(String));
    const data = filings.map((f) => ({ ...f.toObject(), hasLogin: saved.has(String(f._id)) }));
    const byType = await GstFiling.aggregate([{ $match: { isRunning: true } }, { $group: { _id: '$returnType', count: { $sum: 1 } } }]);
    res.json({ data, stats:{ running, stopped, byType: Object.fromEntries(byType.map((t) => [t._id, t.count])) } });
  })
);

router.post(
  '/import',
  can('gst_filing', 'manage'),
  asyncHandler(async (req, res) => {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    if (!rows.length) throw new HttpError(400, 'The file has no GST filing rows');
    if (rows.length > 3000) throw new HttpError(400, 'Import at most 3,000 rows at a time');
    const customers = await Customer.find().select('businessName gsts').lean();
    const existing = new Set((await GstFiling.find().select('customer gstNumber').lean()).map((f) => `${f.customer}|${f.gstNumber}`));
    const seen = new Set();
    const results = rows.map((row, index) => {
      const customerName = String(row.customer || '').trim().replace(/\\s+/g, ' ');
      const gstNumber = String(row.gstNumber || '').trim().toUpperCase();
      const firmNameInput = String(row.firmName || '').trim();
      const returnType = String(row.returnType || 'Monthly').trim();
      const customer = customers.find((c) => c.businessName.toLowerCase() === customerName.toLowerCase());
      let status = 'ok';
      let message = 'Ready to import';
      if (!customer) [status, message] = ['error', 'Customer name was not found'];
      else if (!gstNumber || !GSTIN_RE.test(gstNumber)) [status, message] = ['error', 'Enter a valid 15-character GSTIN'];
      else if (!customer.gsts?.some((g) => g.gstNumber === gstNumber)) [status, message] = ['error', 'This GSTIN is not saved under this customer. Add it in Customers first'];
      else if (firmNameInput && customer.gsts.find((g) => g.gstNumber === gstNumber)?.firmName && customer.gsts.find((g) => g.gstNumber === gstNumber).firmName.toLowerCase() !== firmNameInput.toLowerCase()) [status, message] = ['error', 'Firm Name does not match the saved GSTIN for this customer'];
      else if (!RETURN_TYPES.includes(returnType)) [status, message] = ['error', 'Return type must be Monthly, Quarterly (QRMP), or Composition'];
      else if (existing.has(`${customer._id}|${gstNumber}`) || seen.has(`${customer._id}|${gstNumber}`)) [status, message] = ['duplicate', 'This customer and GSTIN are already in Running GST File'];
      if (status === 'ok') seen.add(`${customer._id}|${gstNumber}`);
      return { row: Number(row.row) || index + 2, customer: customerName, gstNumber, firmName: customer?.gsts?.find((g) => g.gstNumber === gstNumber)?.firmName || firmNameInput, returnType, status, message, customerId: customer?._id };
    });
    const ready = results.filter((r) => r.status === 'ok');
    const counts = { ok: ready.length, duplicate: results.filter((r) => r.status === 'duplicate').length, error: results.filter((r) => r.status === 'error').length };
    if (req.body.dryRun || !ready.length) return res.json({ results, counts });
    const startedOn = todayKey();
    await GstFiling.insertMany(ready.map((r) => ({ customer: r.customerId, gstNumber: r.gstNumber, firmName: r.firmName, returnType: r.returnType, startedOn, addedBy: req.user._id, history: [{ action: 'Started', date: startedOn, note: 'Imported from Excel', by: req.user._id }] })));
    res.status(201).json({ counts, message: `${ready.length} GST filing${ready.length === 1 ? '' : 's'} imported` });
  })
);

// Monthly GST work: settings and how far this month's / quarter's work has got.
const lastQuarterOf = (day) => {
  const [y, m] = day.split('-').map(Number);
  const q = Math.floor((m - 1) / 3); // quarters fully over this year
  return q === 0 ? `${y - 1}-Q4` : `${y}-Q${q}`;
};

router.get(
  '/work',
  can('gst_filing', 'view'),
  asyncHandler(async (_req, res) => {
    const today = todayKey();
    const periods = [prevMonthOf(today), lastQuarterOf(today)];
    const counts = await CustomerService.aggregate([
      { $match: { period: { $in: periods }, status: { $ne: 'cancelled' } } },
      { $group: { _id: '$period', total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } } } },
    ]);
    const by = Object.fromEntries(counts.map((c) => [c._id, c]));
    res.json({
      settings: await getSetting('gstWork'),
      periods: periods.map((p) => ({ period: p, label: periodLabel(p), quarterly: p.includes('Q'), total: by[p]?.total || 0, completed: by[p]?.completed || 0 })),
    });
  })
);

router.put(
  '/work',
  can('gst_filing', 'manage'),
  asyncHandler(async (req, res) => {
    const b = req.body;
    const id = (v) => (mongoose.isValidObjectId(v) ? String(v) : '');
    const day = (v, d) => Math.min(Math.max(parseInt(v) || d, 1), 28);
    const value = { enabled: Boolean(b.enabled), serviceId: id(b.serviceId), assignTo: id(b.assignTo), createOnDay: day(b.createOnDay, 1), dueDay: day(b.dueDay, 10) };
    if (value.enabled && !value.serviceId) throw new HttpError(400, 'Choose the GST service to create every month');
    res.json({ message: 'Monthly GST work settings saved', settings: await setSetting('gstWork', value, req.user._id) });
  })
);

// GST Return Tracker: one row per customer with its GSTR-1 and GSTR-3B for a month (quarterly
// filers: the quarter that month is in). ?month=YYYY-MM&status=pending|filed&member=&search=
const RETURN_RULES = { Monthly: { gstr1: 'gstr1', gstr3b: 'gstr3b' }, 'Quarterly (QRMP)': { gstr1: 'gstr1q', gstr3b: 'gstr3bq' } };

router.get(
  '/tracker',
  can('gst_filing', 'view'),
  asyncHandler(async (req, res) => {
    const today = todayKey();
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month || '') ? req.query.month : prevMonthOf(today);
    const quarter = `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5)) / 3)}`;
    const periodOf = (type) => (isQuarterly(type) ? quarter : month);
    const customerScope = {};
    if (req.query.customer !== undefined) {
      if (!mongoose.isValidObjectId(req.query.customer)) throw new HttpError(400, 'Select a valid customer');
      customerScope.customer = req.query.customer;
    }

    const [filings, work, { overrides = {} }] = await Promise.all([
      GstFiling.find(customerScope).populate('customer', 'businessName contactPerson phone gstNumber').lean(),
      CustomerService.find({ ...customerScope, gstFiling: { $exists: true }, period: { $in: [month, quarter] }, status: { $ne: 'cancelled' } }).sort({ createdAt: -1 }).lean(),
      getSetting('compliance'),
    ]);
    const info = await returnStatus(work);

    // Due date of a return for the period, with any government extension from the Compliance Calendar.
    const dueOf = (type, period, kind) => {
      const rule = COMPLIANCE_RULES.find((r) => r.key === RETURN_RULES[type]?.[kind]);
      if (!rule) return null;
      const original = `${addDaysKey(periodEnd(period), 1).slice(0, 7)}-${String(rule.day).padStart(2, '0')}`;
      return overrides[`${rule.key}:${original}`] || original;
    };

    const rows = [];
    for (const f of filings) {
      if (!f.customer) continue;
      // Latest work of this filing for the period (the return type may have changed since).
      const cs = work.find((w) => String(w.gstFiling) === String(f._id) && w.period === periodOf(w.gstReturnType));
      const type = cs?.gstReturnType || f.returnType;
      const period = periodOf(type);
      if (!cs && (!f.isRunning || f.startedOn > periodEnd(period)) && !f.returnsLog?.some((entry) => entry.period === period && entry.status === 'filed')) continue;
      const i = cs ? info.get(String(cs._id)) : null;
      const ret = (kind) => {
        if (!RETURN_RULES[type]) return { status: 'na' };
        const dueOn = dueOf(type, period, kind);
        const log = (f.returnsLog || []).find((l) => l.period === period && l.kind === kind);
        if (log) {
          return {
            status: log.status,
            filedOn: log.status === 'filed' ? log.filedOn : null,
            arn: log.status === 'filed' ? log.arn : undefined,
            dueOn,
            manual: true,
          };
        }
        if (!cs) return { status: 'pending', dueOn, noWork: true };
        return { ...(i[kind] || { status: cs.status === 'completed' ? 'filed' : 'pending', fromWork: true }), dueOn };
      };
      const gstr1 = ret('gstr1');
      const gstr3b = ret('gstr3b');
      rows.push({
        filingId: f._id,
        customer: f.customer,
        gstNumber: f.gstNumber,
        firmName: f.firmName,
        returnType: type,
        isRunning: f.isRunning,
        period,
        periodLabel: periodLabel(period),
        work: cs ? { _id: cs._id, status: cs.status, steps: i.steps } : null,
        members: i?.members || [],
        gstr1,
        gstr3b,
        done: RETURN_RULES[type] ? [gstr1, gstr3b].every((r) => r.status === 'filed') : (cs ? cs.status === 'completed' : false),
      });
    }

    const showBilling = hasPermission(req, 'sales', 'view') || hasPermission(req, 'sales', 'create');
    if (showBilling) {
      const keysByWork = new Map(work.map((item) => [String(item._id), gstBillKey(item.gstFiling, item.period)]));
      const sales = await Sale.find({ $or: [
        { gstBillingKey: { $in: rows.map((row) => gstBillKey(row.filingId, row.period)) } },
        { customerService: { $in: work.map((item) => item._id) } },
      ] }).select('gstBillingKey customerService totalAmount balance').lean();
      const totals = new Map();
      for (const sale of sales) {
        const key = sale.gstBillingKey || keysByWork.get(String(sale.customerService));
        const total = totals.get(key) || { amount: 0, balance: 0 };
        total.amount += sale.totalAmount || 0;
        total.balance += Math.max(0, sale.balance || 0);
        totals.set(key, total);
      }
      const fees = new Map(filings.map((filing) => [String(filing._id), filing.monthlyFilingFee]));
      for (const row of rows) {
        row.billing = totals.get(gstBillKey(row.filingId, row.period)) || null;
        if (row.returnType === 'Monthly') row.monthlyFilingFee = fees.get(String(row.filingId));
      }
    }
    let list = rows;
    if (mongoose.isValidObjectId(req.query.member)) list = list.filter((r) => r.members.some((m) => String(m._id) === req.query.member));
    if (req.query.search?.trim()) {
      const q = req.query.search.trim().toLowerCase();
      list = list.filter((r) => [r.customer.businessName, r.gstNumber, r.firmName, r.customer.phone, r.customer.contactPerson].some((v) => v?.toLowerCase().includes(q)));
    }
    const applies = list.filter((r) => RETURN_RULES[r.returnType]);
    const stats = {
      total: list.length,
      done: list.filter((r) => r.done).length,
      noWork: list.filter((r) => !r.work).length,
      returns: applies.length,
      gstr1Filed: applies.filter((r) => r.gstr1.status === 'filed').length,
      gstr3bFiled: applies.filter((r) => r.gstr3b.status === 'filed').length,
    };
    if (req.query.status === 'pending') list = list.filter((r) => !r.done);
    if (req.query.status === 'filed') list = list.filter((r) => r.done);
    if (req.query.status === 'billing') list = list.filter((r) => r.done && r.billing === null);
    list.sort((a, b) => a.done - b.done || a.customer.businessName.localeCompare(b.customer.businessName) || a.gstNumber.localeCompare(b.gstNumber));

    res.json({ today, month, monthLabel: periodLabel(month), quarter, quarterLabel: periodLabel(quarter), stats, data: list });
  })
);

async function createPeriodBill(filing, { period, professionalFee, govtFee, saleDate, userId }) {
    const assignments = await CustomerService.find({ gstFiling: filing._id, period, status: { $ne: 'cancelled' } })
      .sort({ createdAt: -1 }).lean();
    const [work] = assignments;
    const type = work?.gstReturnType || filing.returnType;
    if (isQuarterly(type) !== period.includes('-Q')) throw new HttpError(400, 'Filing period does not match the return type');
    const info = work ? (await returnStatus([work])).get(String(work._id)) : null;
    const filed = RETURN_RULES[type] ? ['gstr1', 'gstr3b'].every((kind) => {
      const log = filing.returnsLog?.find((entry) => entry.period === period && entry.kind === kind);
      return log ? log.status === 'filed' : (info?.[kind]?.status || (work?.status === 'completed' ? 'filed' : 'pending')) === 'filed';
    }) : work?.status === 'completed';
    if (!filed) throw new HttpError(400, 'Complete the filing before billing this period');
    const gstBillingKey = gstBillKey(filing._id, period);
    const duplicate = () => new HttpError(409, 'This GSTIN and filing period already have a linked sale');
    if (await Sale.exists({ $or: [{ gstBillingKey }, { customerService: { $in: assignments.map((item) => item._id) } }] })) throw duplicate();
    const data = await buildSale({
      customer: filing.customer, gstNumber: filing.gstNumber, customerService: work?._id,
      title: `GST Filing · ${periodLabel(period)}`, professionalFee, govtFee, saleDate, soldBy: userId,
    });
    const sale = new Sale({
      ...data, gstBillingKey, invoiceGroupKey: invoiceGroupFor(data),
      saleNo: await nextNumber('sale', 'S'), createdBy: userId,
    });
    try {
      await recalcSale(sale);
    } catch (error) {
      if (error.code === 11000 && error.keyPattern?.gstBillingKey) throw duplicate();
      throw error;
    }
    return sale;
}

router.post(
  '/:id/bill-period',
  can('gst_filing', 'view'),
  can('sales', 'create'),
  asyncHandler(async (req, res) => {
    const { period } = req.body;
    if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/.test(period))
      throw new HttpError(400, 'Select a valid filing period');
    const filing = await GstFiling.findById(req.params.id);
    if (!filing) throw new HttpError(404, 'Filing not found');
    const sale = await createPeriodBill(filing, { ...req.body, userId: req.user._id });
    res.status(201).json({ message: `Sale ${sale.saleNo} created for ${periodLabel(period)}` });
  })
);

// Create this month's work now instead of waiting for the set day.
router.post(
  '/work/run',
  can('gst_filing', 'manage'),
  asyncHandler(async (req, res) => {
    const { created, startedLater } = await createGstWork({ manual: true, userId: req.user._id });
    const later = startedLater ? `${startedLater} customer${startedLater === 1 ? '' : 's'} started filing after that period and will get work from the next one` : '';
    const message = created ? `GST work created for ${created} customer${created === 1 ? '' : 's'}${later ? `. ${later}` : ''}` : later ? `No new work: ${later}` : 'Every running customer already has this period’s GST work';
    res.json({ created, message });
  })
);

router.post(
  '/',
  can('gst_filing', 'manage'),
  asyncHandler(async (req, res) => {
    const { customer, returnType, startedOn, notes } = req.body;
    const c = mongoose.isValidObjectId(customer) ? await Customer.findById(customer).select('gsts').lean() : null;
    if (!c) throw new HttpError(400, 'Select a customer');
    // One filing per GSTIN of the customer; a customer without any GSTIN saved can have one filing.
    const gstNumber = String(req.body.gstNumber || '').toUpperCase().trim();
    const gst = c.gsts?.find((g) => g.gstNumber === gstNumber);
    if (c.gsts?.length ? !gst : gstNumber) throw new HttpError(400, 'Select one of the customer’s GST numbers');
    if (await GstFiling.exists({ customer, gstNumber })) throw new HttpError(400, gstNumber ? `${gstNumber} is already in the GST filing list` : 'This customer is already in the GST filing list');
    const day = isDayKey(startedOn) ? startedOn : todayKey();
    const filing = await GstFiling.create({
      customer,
      gstNumber,
      firmName: gst?.firmName || '',
      returnType: RETURN_TYPES.includes(returnType) ? returnType : 'Monthly',
      ...billingSettings(req),
      startedOn: day,
      notes,
      addedBy: req.user._id,
      history: [{ action: 'Started', date: day, by: req.user._id }],
    });
    res.status(201).json({ message: 'GST filing started', data: await populate(GstFiling.findById(filing._id)) });
  })
);

router.put(
  '/:id',
  can('gst_filing', 'manage'),
  asyncHandler(async (req, res) => {
    const filing = await GstFiling.findById(req.params.id);
    if (!filing) throw new HttpError(404, 'Not found');
    const previousType = filing.returnType;
    const previousNotes = filing.notes;
    const previousFee = filing.monthlyFilingFee;
    const previousAuto = Boolean(filing.autoBillMonthly);
    if (RETURN_TYPES.includes(req.body.returnType)) filing.returnType = req.body.returnType;
    if (req.body.notes !== undefined) filing.notes = req.body.notes;
    Object.assign(filing, billingSettings(req, filing));
    if (previousFee !== filing.monthlyFilingFee || previousAuto !== Boolean(filing.autoBillMonthly)) {
      const fee = filing.monthlyFilingFee ? `Monthly fee ₹${filing.monthlyFilingFee}` : 'Monthly fee removed';
      filing.activity.push({
        action: 'GST filing fee updated', by: req.user._id,
        note: `${fee} · Automatic billing ${filing.autoBillMonthly ? 'on' : 'off'}`,
      });
    }
    if (previousType !== filing.returnType || previousNotes !== filing.notes)
      filing.activity.push({ action: 'GST filing details updated', by: req.user._id });
    await filing.save();
    res.json({ message: 'Saved', data: await populate(GstFiling.findById(filing._id)) });
  })
);

// Record a return acknowledgement or reopen a return.
router.post(
  ['/:id/mark-return', '/:id/return-arn'],
  can('gst_filing', 'manage'),
  asyncHandler(async (req, res) => {
    const { period, kind, status, filedOn } = req.body;
    const arn = typeof req.body.arn === 'string' ? req.body.arn.trim().toUpperCase() : '';
    if (!period) throw new HttpError(400, 'Period is required');
    if (!['gstr1', 'gstr3b'].includes(kind)) throw new HttpError(400, 'Invalid return kind (must be gstr1 or gstr3b)');
    if (!['filed', 'pending'].includes(status)) throw new HttpError(400, 'Status must be filed or pending');
    if (status === 'filed' && !/^[A-Z0-9]{15}$/.test(arn)) throw new HttpError(400, 'Enter a 15-character ARN using letters and numbers');

    const filing = await GstFiling.findById(req.params.id);
    if (!filing) throw new HttpError(404, 'Filing not found');

    const day = status === 'filed' ? (isDayKey(filedOn) ? filedOn : todayKey()) : null;

    filing.returnsLog = filing.returnsLog || [];
    const idx = filing.returnsLog.findIndex((l) => l.period === period && l.kind === kind);
    const newlyFiled = status === 'filed' && filing.returnsLog[idx]?.status !== 'filed';
    if (status === 'filed' && (
      filing.returnsLog.some((log, index) => index !== idx && log.arn === arn) ||
      await GstFiling.exists({ _id: { $ne: filing._id }, 'returnsLog.arn': arn })
    )) throw new HttpError(409, 'This ARN is already used for another return');
    const entry = {
      period,
      kind,
      status,
      filedOn: day || undefined,
      arn: status === 'filed' ? arn : undefined,
      updatedBy: req.user._id,
      updatedAt: new Date(),
      recordedInActivity: true,
    };

    const action = status === 'pending' ? 'GST return reopened' : newlyFiled ? 'GST return filed' : 'GST ARN updated';
    const previous = filing.returnsLog[idx];
    const returnName = kind === 'gstr1' ? 'GSTR-1' : 'GSTR-3B';
    if (previous?.updatedBy && previous.updatedAt && !previous.recordedInActivity) {
      filing.activity.push({
        action: previous.status === 'filed' ? 'GST return filed' : 'GST return reopened',
        period, by: previous.updatedBy, at: previous.updatedAt, note: returnName,
      });
    }
    filing.activity.push({
      action, period, by: req.user._id, at: entry.updatedAt,
      note: returnName,
    });

    if (idx >= 0) {
      filing.returnsLog[idx] = entry;
    } else {
      filing.returnsLog.push(entry);
    }
    await filing.save();

    // If there is linked CustomerService work for this period, also sync schedule steps and tasks
    const cs = await CustomerService.findOne({
      gstFiling: filing._id,
      period,
      status: { $ne: 'cancelled' },
    });

    if (cs) {
      const items = await ScheduleItem.find({ customerService: cs._id, status: { $ne: 'Cancelled' } });
      const matchingItems = items.filter((it) => returnOfStep(it.content) === kind);
      for (const item of matchingItems) {
        if (status === 'filed') {
          item.status = 'Completed';
          if (item.linkedTask) {
            await Task.findByIdAndUpdate(item.linkedTask, {
              status: 'Completed',
              completedAt: new Date(),
            });
          }
        } else {
          item.status = 'Pending';
          if (item.linkedTask) {
            await Task.findByIdAndUpdate(item.linkedTask, {
              status: 'Pending',
              completedAt: null,
            });
          }
        }
        await item.save();
      }
      if (matchingItems.length > 0) {
        await syncCustomerService(cs._id);
      }
    }

    let autoBill;
    if (newlyFiled && /^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
      const latest = await GstFiling.findById(filing._id);
      if (latest?.autoBillMonthly && latest.monthlyFilingFee > 0 && latest.returnType === 'Monthly' &&
        ['gstr1', 'gstr3b'].every((returnKind) => latest.returnsLog.some((log) =>
          log.period === period && log.kind === returnKind && log.status === 'filed' && log.arn))) {
        try {
          const sale = await createPeriodBill(latest, { period, professionalFee: latest.monthlyFilingFee, userId: req.user._id });
          autoBill = { saleNo: sale.saleNo };
        } catch (error) {
          if (error.status !== 409) autoBill = { needsReview: true };
        }
      }
    }
    res.json({
      message: `${kind.toUpperCase()} marked as ${status}`,
      autoBill,
      data: { period, kind, status, filedOn: day, arn: entry.arn },
    });
  })
);

// GST portal login of the customer. Needs GST Filing → GST portal login.
router.get(
  '/:id/login',
  can('gst_filing', 'credentials'),
  asyncHandler(async (req, res) => {
    const filing = await GstFiling.findById(req.params.id).select('+portalLogin').populate('portalLogin.updatedBy', 'name');
    if (!filing) throw new HttpError(404, 'Not found');
    const l = filing.portalLogin || {};
    const password = decrypt(l.password);
    res.json({
      data: { username: l.username || '', password: password || '', unreadable: password === null, updatedAt: l.updatedAt, updatedBy: l.updatedBy?.name },
    });
  })
);

router.put(
  '/:id/login',
  can('gst_filing', 'credentials'),
  asyncHandler(async (req, res) => {
    const filing = await GstFiling.findById(req.params.id).select('+portalLogin');
    if (!filing) throw new HttpError(404, 'Not found');
    const username = String(req.body.username || '').trim().slice(0, 100);
    const password = String(req.body.password || '').slice(0, 100);
    filing.portalLogin = username || password ? { username, password: encrypt(password), updatedAt: new Date(), updatedBy: req.user._id } : undefined;
    await filing.save();
    res.json({ message: username || password ? 'GST login saved' : 'GST login removed' });
  })
);

// Stop or resume filing, keeping a history of every change.
for (const [path, running, action] of [['stop', false, 'Stopped'], ['resume', true, 'Resumed']]) {
  router.post(
    `/:id/${path}`,
    can('gst_filing', 'manage'),
    asyncHandler(async (req, res) => {
      const filing = await GstFiling.findById(req.params.id);
      if (!filing) throw new HttpError(404, 'Not found');
      if (filing.isRunning === running) throw new HttpError(400, running ? 'Filing is already running' : 'Filing is already stopped');
      const day = isDayKey(req.body.date) ? req.body.date : todayKey();
      filing.isRunning = running;
      filing.stoppedOn = running ? undefined : day;
      filing.history.push({ action, date: day, note: req.body.note, by: req.user._id });
      await filing.save();
      res.json({ message: `GST filing ${action.toLowerCase()}`, data: await populate(GstFiling.findById(filing._id)) });
    })
  );
}

router.delete(
  '/:id',
  can('gst_filing', 'manage'),
  asyncHandler(async (req, res) => {
    const filing = await GstFiling.findByIdAndDelete(req.params.id);
    if (!filing) throw new HttpError(404, 'Not found');
    res.json({ message: 'Removed from GST filing list' });
  })
);

export default router;
