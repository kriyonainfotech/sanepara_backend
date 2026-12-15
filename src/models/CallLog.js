import mongoose from 'mongoose';

export const CALL_DIRECTIONS = ['outgoing', 'incoming'];
export const CALL_NOTE_LIMIT = 3000;
export const CALL_CLIENT_NAME_LIMIT = 200;

const callLogSchema = new mongoose.Schema({
  customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
  customerName: { type: String, required: true, trim: true },
  loggedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  loggedByName: { type: String, required: true, trim: true },
  direction: { type: String, enum: CALL_DIRECTIONS, required: true },
  calledAt: { type: Date, required: true },
  notes: { type: String, required: true, trim: true, maxlength: CALL_NOTE_LIMIT },
}, { timestamps: true });

callLogSchema.index({ customer: 1, calledAt: -1, _id: -1 });
callLogSchema.index({ loggedBy: 1, calledAt: -1, _id: -1 });
callLogSchema.index({ calledAt: -1, _id: -1 });

export const CallLog = mongoose.model('CallLog', callLogSchema);
