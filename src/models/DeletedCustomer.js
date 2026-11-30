import mongoose from 'mongoose';

const deletedCustomerSchema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, required: true },
  businessName: { type: String, required: true },
  addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  createdAt: Date,
  deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  deletedAt: { type: Date, required: true },
});

deletedCustomerSchema.index({ addedBy: 1 });
deletedCustomerSchema.index({ deletedBy: 1 });

export const DeletedCustomer = mongoose.model('DeletedCustomer', deletedCustomerSchema);
