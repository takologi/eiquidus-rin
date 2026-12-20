var mongoose = require('mongoose'),
    Schema = mongoose.Schema;

// Undo data of the batch that the fast block sync is currently writing.
// The address totals of a batch cannot be written in one atomic step with its transactions,
// so the previous totals are stored here first. If the sync dies in the middle of a batch,
// the next block sync puts the previous state back before continuing.
// Records only exist while a batch is being written.
var FastSyncJournalSchema = new Schema({
  // 'addresses' or 'txids' for the data records, 'header' for the record that marks the journal as complete
  type: { type: String, index: true },
  // header: block range of the batch and the tx count from before the batch
  first_block: { type: Number },
  last_block: { type: Number },
  txes: { type: Number },
  // addresses: totals from before the batch ({a_id, sent, received, balance}) or {a_id, is_new: true} for addresses that did not exist
  addresses: { type: Array, default: undefined },
  // txids: transactions written by the batch
  txids: { type: Array, default: undefined }
}, {id: false});

module.exports = mongoose.model('FastSyncJournal', FastSyncJournalSchema);
