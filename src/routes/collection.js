import { Router } from 'express';
import { SalePayment } from '../models/SalePayment.js';
import { Sale } from '../models/Sale.js';
import { expenseTotals } from '../services/expenses.js';
import { getSetting, setSetting } from '../models/Setting.js';
import { protect, can } from '../middleware/auth.js';
import { eachDay, monthBounds } from '../services/payroll.js';
import { splitNet } from '../services/collection.js';
import { asyncHandler, HttpError } from '../utils/asyncHandler.js';
import { isDayKey, todayKey } from '../utils/dates.js';

const router = Router();
router.use(protect);

const isMonth = (m) => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Date-wise collection sheet for a month.
 * Collection = money received on sales that day; government fee part is
 * passed on, the rest is net business. Net business is split into the
 * reserve heads by %; together they are the day's saving, kept aside. What is
 * left of net business after saving is that day's expense limit (spending
 * more is allowed, it is only shown as over).
 */
router.get(
  '/',
  can('collection', 'view'),
  asyncHandler(async (req, res) => {
    const month = isMonth(req.query.month) ? req.query.month : todayKey().slice(0, 7);
    const [from, to] = monthBounds(month);
    const [settings, goal, payments, expenses, salesAgg] = await Promise.all([
      getSetting('collection'),
      getSetting(`goal:${month}`),
      SalePayment.aggregate([
        { $match: { date: { $gte: from, $lte: to } } },
        { $group: { _id: '$date', collection: { $sum: '$amount' }, govt: { $sum: '$govtPart' }, net: { $sum: '$professionalPart' }, count: { $sum: 1 } } },
      ]),
      expenseTotals({ $gte: from, $lte: to }, '$date', 'expense'),
      Sale.aggregate([
        { $match: { saleDate: { $gte: from, $lte: to } } },
        { $group: { _id: '$saleDate', total: { $sum: '$totalAmount' }, count: { $sum: 1 } } },
      ]),
    ]);
    const payBy = Object.fromEntries(payments.map((p) => [p._id, p]));
    const expBy = Object.fromEntries(expenses.map((e) => [e._id, e]));
    const salesBy = Object.fromEntries(salesAgg.map((s) => [s._id, s]));
    const heads = settings.heads || [];
    const today = todayKey();

    const days = eachDay(from, to)
      .filter((d) => d <= today || payBy[d] || expBy[d] || salesBy[d])
      .map((date) => {
        const p = payBy[date] || {};
        const net = r2(p.net);
        const { split, saving, limit } = splitNet(net, heads);
        const expense = r2(expBy[date]?.expense);
        return {
          date,
          sales: r2(salesBy[date]?.total),
          collection: r2(p.collection),
          govt: r2(p.govt),
          net,
          payments: p.count || 0,
          heads: split,
          saving,
          limit,
          expense,
          remaining: r2(limit - expense),
        };
      });

    const sum = (k) => r2(days.reduce((a, d) => a + d[k], 0));
    const totals = {
      collection: sum('collection'),
      govt: sum('govt'),
      net: sum('net'),
      heads: heads.map((_, i) => r2(days.reduce((a, d) => a + d.heads[i], 0))),
      saving: sum('saving'),
      expense: sum('expense'),
      limit: sum('limit'),
      overDays: days.filter((d) => d.remaining < 0).length,
    };
    totals.remaining = r2(totals.limit - totals.expense);

    res.json({
      month,
      settings,
      days: days.reverse(),
      totals,
      goals: {
        salesGoal: Number(goal.salesGoal) || 0,
        collectionGoal: Number(goal.collectionGoal) || 0,
        sales: r2(salesAgg.reduce((total, day) => total + day.total, 0)),
        salesCount: salesAgg.reduce((total, day) => total + day.count, 0),
        collection: totals.collection,
      },
    });
  })
);

const collectionPayments = (date) => SalePayment.find({ date })
  .select('date amount discount govtPart professionalPart mode reference note receipt customer sale receivedBy bank createdAt')
  .populate('customer', 'businessName contactPerson phone')
  .populate({ path: 'sale', select: 'saleNo title firmName ownerName gstNumber service b2bPartner referredBy', populate: [{ path: 'service', select: 'name' }, { path: 'b2bPartner', select: 'name firmName' }] })
  .populate('receivedBy', 'name')
  .populate('bank', 'name')
  .sort({ date: 1, createdAt: 1, _id: 1 })
  .lean();

router.get('/export', can('collection', 'view'), asyncHandler(async (req, res) => {
  const { month, date } = req.query;
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, 'Pick a month');
  const [from, to] = monthBounds(month);
  if (date !== undefined && (!isDayKey(date) || date < from || date > to)) throw new HttpError(400, 'Pick a date in the selected month');
  res.json({ data: await collectionPayments(date || { $gte: from, $lte: to }) });
}));

// Where one day's collection came from: every payment received that day, with the customer,
// the firm / bill it was for and the govt / professional split. ?date=YYYY-MM-DD
router.get(
  '/day',
  can('collection', 'view'),
  asyncHandler(async (req, res) => {
    const date = String(req.query.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Pick a date');
    const payments = await collectionPayments(date);
    const sum = (k) => r2(payments.reduce((a, p) => a + (p[k] || 0), 0));
    const byMode = {};
    for (const p of payments) if (p.amount) byMode[p.mode] = r2((byMode[p.mode] || 0) + p.amount);
    res.json({ date, data: payments, totals: { amount: sum('amount'), govt: sum('govtPart'), net: sum('professionalPart'), discount: sum('discount'), byMode } });
  })
);

router.put(
  '/settings',
  can('collection', 'manage'),
  asyncHandler(async (req, res) => {
    const heads = (Array.isArray(req.body.heads) ? req.body.heads : [])
      .map((h) => ({ name: String(h.name || '').trim(), percent: Number(h.percent) }))
      .filter((h) => h.name);
    if (heads.some((h) => !(h.percent >= 0 && h.percent <= 100))) throw new HttpError(400, 'Each head % must be between 0 and 100');
    if (heads.reduce((a, h) => a + h.percent, 0) > 100) throw new HttpError(400, 'Heads cannot add up to more than 100%');
    const current = await getSetting('collection');
    const accounts = Array.isArray(req.body.expenseAccounts)
      ? [...new Set(req.body.expenseAccounts.map((a) => String(a).trim()).filter(Boolean))]
      : current.expenseAccounts;
    res.json({ message: 'Collection settings saved', data: await setSetting('collection', { heads, expenseAccounts: accounts }, req.user._id) });
  })
);

router.put(
  '/goals',
  can('collection', 'manage'),
  asyncHandler(async (req, res) => {
    if (!isMonth(req.body.month)) throw new HttpError(400, 'Select the month');
    const salesGoal = Number(req.body.salesGoal) || 0;
    const collectionGoal = Number(req.body.collectionGoal) || 0;
    if (salesGoal < 0 || collectionGoal < 0) throw new HttpError(400, 'Goals cannot be negative');
    res.json({ message: 'Goals saved', data: await setSetting(`goal:${req.body.month}`, { salesGoal, collectionGoal }, req.user._id) });
  })
);

export default router;
