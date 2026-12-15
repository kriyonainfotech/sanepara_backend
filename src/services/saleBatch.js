import mongoose from 'mongoose';
import { Sale } from '../models/Sale.js';
import { SalePayment } from '../models/SalePayment.js';
import { nextNumber } from '../models/Counter.js';
import { HttpError } from '../utils/asyncHandler.js';
import { todayKey } from '../utils/dates.js';
import { pickBank } from './banks.js';
import { buildSale, commissionOf, invoiceGroupFor } from './sales.js';

const MODES = ['Cash', 'Bank', 'UPI', 'Cheque'];
const roundMoney = (value) => Math.round(value * 100) / 100;

export async function prepareSaleBatch(body, userId, { allowSingle = false } = {}) {
  const additionalItems = body.additionalItems ?? [];
  if (!Array.isArray(additionalItems) || (!allowSingle && additionalItems.length === 0) || additionalItems.length > 99 ||
      additionalItems.some((item) => !item || typeof item.title !== 'string')) {
    throw new HttpError(400, allowSingle ? 'Enter up to 100 valid service items' : 'Enter between 2 and 100 service items');
  }
  const shared = { soldBy: String(userId), ...body };
  const itemData = await Promise.all([
    buildSale(shared),
    ...additionalItems.map(({ title, service, customerService, professionalFee, govtFee }) =>
      buildSale({ ...shared, title, service, customerService: customerService || '', professionalFee, govtFee, referralAmount: 0 })),
  ]);
  if (itemData.some((item) => item.gstNumber !== itemData[0].gstNumber)) {
    throw new HttpError(400, 'Choose services billed to the same GSTIN');
  }
  const total = roundMoney(itemData.reduce((sum, item) => sum + item.totalAmount, 0));
  const remaining = roundMoney(Number(body.receivedNow) || 0);
  if (remaining < 0 || remaining > total) throw new HttpError(400, 'Received amount must be between 0 and the total');
  if (remaining > 0 && itemData[0].saleDate > todayKey()) throw new HttpError(400, 'A future-dated sale cannot have a payment yet');
  const bank = remaining > 0 ? await pickBank(body.receivedBank) : undefined;
  return { itemData, upfront: remaining, bank, mode: MODES.includes(body.receivedMode) ? body.receivedMode : 'Cash' };
}

export async function saveSaleBatch({ itemData, upfront, bank, mode }, userId, { customerService, afterSave } = {}) {
  let remaining = upfront;
  const receipt = remaining > 0 && itemData.length > 1 ? await nextNumber('receipt', 'R') : undefined;
  const invoiceBatch = itemData.length > 1 ? new mongoose.Types.ObjectId() : undefined;
  const sales = [];
  const payments = [];
  for (const [index, data] of itemData.entries()) {
    const amount = Math.min(data.totalAmount, remaining);
    const govtPart = Math.min(data.govtFee, amount);
    const balance = roundMoney(data.totalAmount - amount);
    remaining = roundMoney(remaining - amount);
    const sale = new Sale({
      ...data, ...(index === 0 && customerService && { customerService }), invoiceBatch, invoiceGroupKey: invoiceGroupFor(data), saleNo: await nextNumber('sale', 'S'), createdBy: userId,
      receivedAmount: amount, govtReceived: govtPart, balance, b2bCommission: commissionOf(data),
      status: balance === 0 ? 'Cleared' : amount > 0 ? 'Partial' : 'Pending',
    });
    sales.push(sale);
    if (amount > 0) payments.push({
      sale: sale._id, customer: sale.customer, amount, govtPart, professionalPart: roundMoney(amount - govtPart),
      date: sale.saleDate, mode,
      bank, receivedBy: userId, receipt,
    });
  }
  await Promise.all(sales.map((sale) => sale.validate()));
  const write = async (session) => {
    const options = session ? { session } : {};
    if (payments.length) await SalePayment.insertMany(payments, options);
    await Sale.insertMany(sales.map((sale) => sale.toObject()), options);
    await afterSave?.(sales[0], session);
  };
  try {
    await mongoose.connection.transaction(write);
  } catch (error) {
    const transactionError = error.originalError ?? error;
    if (transactionError.code !== 20 || !transactionError.message.includes('Transaction numbers')) throw error;
    try {
      await write();
    } catch (writeError) {
      const saleIds = sales.map((sale) => sale._id);
      await Promise.all([
        Sale.deleteMany({ _id: { $in: saleIds } }),
        SalePayment.deleteMany({ sale: { $in: saleIds } }),
      ]);
      throw writeError;
    }
  }
  return sales;
}
