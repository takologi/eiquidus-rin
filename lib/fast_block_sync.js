// Fast block sync for the initial load of a blockchain and for catching up after a long break.
//
// The normal block sync (lib/block_sync.js) uses several rpc calls and database writes for every
// transaction. This sync produces the same records in the txes, addresses and addresstxes collections
// but works in a different way:
// - whole blocks are downloaded with all transaction details (getblock <hash> 2), many blocks per request
// - blocks are processed in chain order, so the outputs spent by later inputs are kept in memory
//   instead of looking up every previous transaction with its own rpc call
// - records are collected over many blocks and written to the database in large batches
//
// The transaction and address data itself is prepared by the same code as in the normal sync
// (block_sync.build_tx_data), and a block that cannot be handled here in exactly the same way
// (e.g. a block that is already partly in the database) is passed on to the normal sync.

const http = require('http');
const https = require('https');
const Stats = require('../models/stats');
const Tx = require('../models/tx');
const Address = require('../models/address');
const AddressTx = require('../models/addresstx');
const FastSyncJournal = require('../models/fast_sync_journal');
const lib = require('./explorer');
const blkSync = require('./block_sync');
const settings = require('./settings');

// rough size limit of a single rpc response, used to lower the number of blocks per request when blocks are large
const target_response_bytes = 8 * 1024 * 1024;
// maximum number of items in one "$in" database query and in one journal record
const query_chunk_size = 5000;
// number of attempts for a failed rpc request
const rpc_attempts = 5;

function get_coin_db_name(coin) {
  return settings.coin.dbname || coin || settings.coin.name;
}

function get_fast_sync_setting(name, default_value, min_value) {
  const fast_sync_settings = (settings.sync.fast_sync || {});
  const value = parseInt(fast_sync_settings[name]);

  return (isNaN(value) || value < min_value ? default_value : value);
}

function split_into_chunks(array, chunk_size) {
  let chunks = [];

  for (let i = 0; i < array.length; i += chunk_size)
    chunks.push(array.slice(i, i + chunk_size));

  return chunks;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// returns the rpc method name of an api cmd from the settings or null if the cmd is disabled or needs extra parameters
function get_rpc_method(cmd) {
  if (cmd == null || cmd.trim() == '' || cmd.trim().indexOf(' ') > -1)
    return null;
  else
    return cmd.trim();
}

// rpc client that keeps its connections open and sends many rpc cmds in a single request
function create_rpc_client(max_connections) {
  const transport = (settings.wallet.ssl ? https : http);
  const agent = new transport.Agent({ keepAlive: true, maxSockets: max_connections });
  let request_id = 0;

  function post(body) {
    return new Promise((resolve, reject) => {
      let options = {
        host: settings.wallet.host,
        port: settings.wallet.port,
        method: 'POST',
        path: '/',
        headers: {
          'Host': settings.wallet.host,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        },
        agent: agent,
        rejectUnauthorized: (settings.wallet.ssl ? settings.wallet.sslStrict !== false : undefined)
      };

      if (settings.wallet.ssl && settings.wallet.sslCa)
        options.ca = settings.wallet.sslCa;

      if (settings.wallet.username && settings.wallet.password)
        options.auth = settings.wallet.username + ':' + settings.wallet.password;

      const request = transport.request(options, (response) => {
        let chunks = [];

        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const buffer = Buffer.concat(chunks);

          if (response.statusCode != 200)
            return reject(new Error('rpc request failed with http status ' + response.statusCode + (buffer.length > 0 ? ': ' + buffer.toString().substring(0, 200) : '')));

          return resolve(buffer);
        });
      });

      // large batches of big blocks can take a while to prepare
      request.setTimeout(Math.max(settings.wallet.timeout || 0, 120000), () => {
        request.destroy(new Error('rpc request timed out'));
      });

      request.on('error', reject);
      request.end(body);
    });
  }

  return {
    // runs a list of [method, params] rpc cmds in one request
    // returns the list of {result, error} objects in the same order and the size of the response
    batch: async function(cmds) {
      const first_id = request_id;
      const body = JSON.stringify(cmds.map((cmd, index) => {
        return { jsonrpc: '1.0', id: first_id + index, method: cmd[0], params: cmd[1] };
      }));
      let last_error = null;

      request_id += cmds.length;

      for (let attempt = 1; attempt <= rpc_attempts; attempt++) {
        try {
          const buffer = await post(body);
          const responses = JSON.parse(buffer.toString());
          let items = new Array(cmds.length);

          if (!Array.isArray(responses) || responses.length != cmds.length)
            throw new Error('unexpected rpc batch response');

          // do not rely on the order of the responses
          responses.forEach((response) => {
            items[response.id - first_id] = { result: (response.error == null ? response.result : null), error: response.error };
          });

          for (let i = 0; i < items.length; i++) {
            if (items[i] == null)
              throw new Error('incomplete rpc batch response');
          }

          return { items: items, bytes: buffer.length };
        } catch (err) {
          last_error = err;

          // wait a little longer after every failed attempt
          if (attempt < rpc_attempts)
            await sleep(500 * attempt * attempt);
        }
      }

      throw last_error;
    },

    close: function() {
      agent.destroy();
    }
  };
}

// keeps the not yet spent outputs of the processed transactions in memory
function create_output_cache(max_outputs) {
  // txid => list of compact vout entries
  const transactions = new Map();
  let output_count = 0;

  return {
    // reduces the vout list of a raw tx to the data that is needed when the outputs are spent
    get_compact_outputs: function(tx) {
      let outputs = [];

      (tx.vout || []).forEach(function(vout) {
        const script = (vout.scriptPubKey || {});

        // data outputs cannot be spent
        if (script.type == 'nulldata')
          return;

        let compact_script = { type: script.type };

        if (script.addresses != null)
          compact_script.addresses = (Array.isArray(script.addresses) ? script.addresses.slice() : script.addresses);

        if (script.address != null)
          compact_script.address = script.address;

        // the asm value is only used to find the address of outputs without one
        if (script.addresses == null && script.address == null)
          compact_script.asm = script.asm;

        outputs.push({ n: vout.n, value: vout.value, scriptPubKey: compact_script });
      });

      return outputs;
    },

    add: function(txid, outputs) {
      const previous = transactions.get(txid);

      if (previous != null) {
        output_count -= previous.length;
        transactions.delete(txid);
      }

      if (outputs.length > 0) {
        transactions.set(txid, outputs);
        output_count += outputs.length;
      }

      // forget the oldest transactions when the cache is full. Their outputs are looked up by rpc cmd if they are ever spent
      if (output_count > max_outputs) {
        for (const [old_txid, old_outputs] of transactions) {
          transactions.delete(old_txid);
          output_count -= old_outputs.length;

          if (output_count <= max_outputs * 0.9)
            break;
        }
      }
    },

    has: function(txid, n) {
      const outputs = transactions.get(txid);

      if (outputs == null)
        return false;

      for (let i = 0; i < outputs.length; i++) {
        if (outputs[i].n == n)
          return true;
      }

      return false;
    },

    // returns an output and removes it from the cache since an output can only be spent once
    take: function(txid, n) {
      const outputs = transactions.get(txid);

      if (outputs == null)
        return null;

      for (let i = 0; i < outputs.length; i++) {
        if (outputs[i].n == n) {
          const output = outputs[i];

          if (outputs.length == 1)
            transactions.delete(txid);
          else
            outputs.splice(i, 1);

          output_count--;

          return output;
        }
      }

      return null;
    },

    count: function() {
      return output_count;
    }
  };
}

function create_batch() {
  return {
    first_block: 0,
    last_block: 0,
    blocks: 0,
    // number of txes that count towards the stats.txes value
    counted_txes: 0,
    txids: new Set(),
    tx_docs: [],
    address_tx_docs: [],
    // a_id => changes of the address totals
    addresses: new Map()
  };
}

// puts the database back to the state from before an interrupted batch
async function recover_interrupted_batch(coin) {
  const journal = FastSyncJournal.collection;
  const header = await journal.findOne({ type: 'header' });

  if (header == null) {
    // without a header the journal was not complete yet, which means that no data of the batch has been written
    await journal.deleteMany({});
    return false;
  }

  const stats = await Stats.findOne({coin: coin}).lean();

  // the last step of a batch is to save the last block height, so a batch with a saved height is complete
  if (stats != null && stats.last >= header.last_block) {
    await journal.deleteMany({});
    return false;
  }

  console.log(`Fast sync: the batch of blocks ${header.first_block}-${header.last_block} was interrupted. Restoring the previous data.. ${settings.localization.please_wait}..`);

  const block_filter = { $gte: header.first_block, $lte: header.last_block };
  const txid_records = await journal.find({ type: 'txids' }).toArray();

  for (const record of txid_records) {
    await AddressTx.collection.deleteMany({ txid: { $in: record.txids }, blockindex: block_filter });
    await Tx.collection.deleteMany({ txid: { $in: record.txids }, blockindex: block_filter });
  }

  const address_records = await journal.find({ type: 'addresses' }).toArray();

  for (const record of address_records) {
    await Address.collection.bulkWrite(record.addresses.map((address) => {
      if (address.is_new)
        return { deleteOne: { filter: { a_id: address.a_id } } };
      else
        return { updateOne: { filter: { a_id: address.a_id }, update: { $set: { sent: address.sent, received: address.received, balance: address.balance } } } };
    }), { ordered: false });
  }

  await Stats.updateOne({coin: coin}, { txes: header.txes });
  await journal.deleteMany({});

  console.log('Fast sync: previous data restored');

  return true;
}

// writes a batch to the database
async function save_batch(coin, batch, txes) {
  const journal = FastSyncJournal.collection;
  const a_ids = Array.from(batch.addresses.keys());
  let previous_addresses = new Map();

  // step 1: remember the current totals of all addresses of the batch
  for (const chunk of split_into_chunks(a_ids, query_chunk_size)) {
    const found = await Address.collection.find({ a_id: { $in: chunk } }, { projection: { _id: 0, a_id: 1, sent: 1, received: 1, balance: 1 } }).toArray();

    found.forEach((address) => previous_addresses.set(address.a_id, address));
  }

  let journal_records = [];

  split_into_chunks(a_ids, query_chunk_size).forEach((chunk) => {
    journal_records.push({
      type: 'addresses',
      addresses: chunk.map((a_id) => {
        const previous = previous_addresses.get(a_id);

        return (previous == null ? { a_id: a_id, is_new: true } : { a_id: a_id, sent: previous.sent, received: previous.received, balance: previous.balance });
      })
    });
  });

  split_into_chunks(Array.from(batch.txids), query_chunk_size).forEach((chunk) => {
    journal_records.push({ type: 'txids', txids: chunk });
  });

  if (journal_records.length > 0)
    await journal.insertMany(journal_records, { ordered: true });

  // the header is written last and marks the journal as complete
  await journal.insertOne({ type: 'header', first_block: batch.first_block, last_block: batch.last_block, txes: txes });

  // step 2: write the data of the batch
  const address_ops = a_ids.map((a_id) => {
    const totals = batch.addresses.get(a_id);

    // same update as in the normal sync, with the changes of all txes of the batch added up
    return {
      updateOne: {
        filter: { a_id: a_id },
        update: {
          $setOnInsert: { a_id: a_id },
          $inc: { sent: totals.sent, balance: totals.balance, received: totals.received }
        },
        upsert: true
      }
    };
  });

  let writes = [];

  split_into_chunks(batch.tx_docs, settings.sync.batch_size).forEach((chunk) => {
    writes.push(Tx.collection.insertMany(chunk, { ordered: false }));
  });

  split_into_chunks(batch.address_tx_docs, settings.sync.batch_size).forEach((chunk) => {
    writes.push(AddressTx.collection.insertMany(chunk, { ordered: false }));
  });

  split_into_chunks(address_ops, settings.sync.batch_size).forEach((chunk) => {
    writes.push(Address.bulkWrite(chunk, { ordered: false }));
  });

  await Promise.all(writes);

  // step 3: save the new position. From here on the batch counts as complete
  await Stats.updateOne({coin: coin}, { last: batch.last_block, txes: txes + batch.counted_txes });

  // step 4: the undo data is no longer needed
  await journal.deleteMany({});

  return txes + batch.counted_txes;
}

// syncs a single block with the normal block sync
function sync_block_with_normal_sync(coin, block_height, txes) {
  return new Promise((resolve) => {
    blkSync.update_tx_db(coin, block_height, block_height, txes, settings.sync.update_timeout, 0, function(updated_txes) {
      return resolve(updated_txes);
    });
  });
}

async function sync_blocks(coin, start, end, txes) {
  const getblockhash = get_rpc_method(settings.api_cmds.getblockhash);
  const getblock = get_rpc_method(settings.api_cmds.getblock);
  const getrawtransaction = get_rpc_method(settings.api_cmds.getrawtransaction);

  if (!settings.api_cmds.use_rpc || getblockhash == null || getblock == null || getrawtransaction == null)
    throw new Error('the fast sync needs api_cmds.use_rpc = true and the getblockhash, getblock and getrawtransaction cmds without extra parameters');

  const parallel_requests = get_fast_sync_setting('rpc_parallel_requests', 4, 1);
  const max_blocks_per_request = get_fast_sync_setting('rpc_blocks_per_request', 200, 1);
  const rpc = create_rpc_client(parallel_requests);
  const cache = create_output_cache(get_fast_sync_setting('max_cached_outputs', 2000000, 0));
  const start_time = Date.now();
  let batch = create_batch();
  // txids that were saved after the database was checked for the txes of the current blocks
  let saved_txids = new Set();
  let blocks_per_request = Math.min(max_blocks_per_request, 50);
  let next_height = start;
  let requests = [];
  // previous transactions of the current block that are not in the cache, txid => raw tx
  let previous_txes = new Map();
  let processed_blocks = 0;
  let processed_txes = 0;
  let passed_on_blocks = 0;
  let last_progress_time = start_time;
  let last_progress_blocks = 0;
  // time spent waiting for the wallet and for the database, shown at the end to help with tuning
  let rpc_wait_ms = 0;
  let database_ms = 0;

  async function timed_database(promise) {
    const started = Date.now();

    try {
      return await promise;
    } finally {
      database_ms += Date.now() - started;
    }
  }

  // downloads a range of blocks with all transaction details
  async function fetch_blocks(first, last) {
    let heights = [];

    for (let height = first; height <= last; height++)
      heights.push(height);

    for (let attempt = 1; ; attempt++) {
      const hashes = await rpc.batch(heights.map((height) => [getblockhash, [height]]));

      hashes.items.forEach((item, index) => {
        if (item.error != null || !item.result)
          throw new Error(`unable to get the hash of block ${heights[index]}` + (item.error != null && item.error.message ? ': ' + item.error.message : ''));
      });

      const blocks = await rpc.batch(hashes.items.map((item) => [getblock, [item.result, 2]]));
      let changed = false;

      blocks.items.forEach((item, index) => {
        // a block can be replaced by another one between the 2 requests
        if (item.error != null || item.result == null || item.result.height != heights[index])
          changed = true;
        else if (!Array.isArray(item.result.tx) || (item.result.tx.length > 0 && typeof item.result.tx[0] !== 'object'))
          throw new Error('the wallet does not return transaction details with the cmd ' + getblock + ' <hash> 2, which the fast sync needs');
      });

      if (!changed)
        return { blocks: blocks.items.map((item) => item.result), bytes: blocks.bytes };
      else if (attempt >= rpc_attempts)
        throw new Error(`unable to get the blocks ${first}-${last}`);

      await sleep(500 * attempt);
    }
  }

  // keeps a few requests for the next blocks running while the current blocks are processed
  function start_requests() {
    while (requests.length < parallel_requests && next_height <= end) {
      const first = next_height;
      const last = Math.min(end, first + blocks_per_request - 1);
      const request = fetch_blocks(first, last);

      // the error is handled when the result is used
      request.catch(() => {});
      requests.push(request);
      next_height = last + 1;
    }
  }

  // looks up the previous transactions of a block that are not in memory with as few rpc requests as possible
  async function load_previous_txes(block, block_txids) {
    let missing = new Set();

    previous_txes = new Map();

    block.tx.forEach((tx) => {
      (tx.vin || []).forEach((input) => {
        if (input.coinbase == null && input.txid != null && !block_txids.has(input.txid) && !cache.has(input.txid, input.vout))
          missing.add(input.txid);
      });
    });

    for (const chunk of split_into_chunks(Array.from(missing), 100)) {
      const wait_started = Date.now();
      const response = await rpc.batch(chunk.map((txid) => [getrawtransaction, [txid, 1]]));

      rpc_wait_ms += Date.now() - wait_started;

      response.items.forEach((item, index) => {
        if (item.error == null && item.result != null)
          previous_txes.set(chunk[index], item.result);
      });
    }
  }

  // prepares all records of a block
  async function build_block(block) {
    let results = [];

    for (const tx of block.tx) {
      // add the values that only the getrawtransaction cmd returns
      if (tx.time == null)
        tx.time = block.time;

      if (tx.blockhash == null)
        tx.blockhash = block.hash;

      // must be done before the tx data is prepared since that changes the tx object
      const outputs = cache.get_compact_outputs(tx);

      const result = await new Promise((resolve, reject) => {
        try {
          blkSync.build_tx_data(tx, block.height, block, function(err, address_batch, tx_has_vout, new_tx) {
            if (err)
              return reject(err);
            else
              return resolve({ txid: tx.txid, address_batch: address_batch, tx_has_vout: tx_has_vout, new_tx: new_tx });
          });
        } catch (err) {
          return reject(err);
        }
      });

      // outputs can be spent by a later tx of the same block
      cache.add(tx.txid, outputs);
      results.push(result);
    }

    return results;
  }

  function add_block_to_batch(block, results) {
    if (batch.blocks == 0)
      batch.first_block = block.height;

    batch.last_block = block.height;
    batch.blocks++;

    results.forEach((result) => {
      const txid = String(result.txid).toLowerCase();

      batch.txids.add(result.txid);
      batch.tx_docs.push(result.new_tx.toObject());

      if (result.tx_has_vout)
        batch.counted_txes++;

      result.address_batch.forEach((address) => {
        let totals = batch.addresses.get(address.hash);

        if (totals == null) {
          totals = { sent: 0, balance: 0, received: 0 };
          batch.addresses.set(address.hash, totals);
        }

        totals.sent += address.sent;
        totals.balance += address.balance;
        totals.received += address.received;

        // same record as in the normal sync
        if (address.hash !== 'coinbase')
          batch.address_tx_docs.push({ a_id: address.hash, txid: txid, __v: 0, amount: (address.type == 'vin' ? -address.amount : address.amount), blockindex: block.height });
      });
    });
  }

  async function flush_batch() {
    if (batch.blocks > 0) {
      txes = await timed_database(save_batch(coin, batch, txes));
      batch.txids.forEach((txid) => saved_txids.add(txid));
      batch = create_batch();
    }
  }

  // keeps the output cache correct for a block that was synced by the normal sync
  function update_cache_for_block(block) {
    block.tx.forEach((tx) => {
      (tx.vin || []).forEach((input) => {
        if (input.coinbase == null && input.txid != null)
          cache.take(input.txid, input.vout);
      });

      cache.add(tx.txid, cache.get_compact_outputs(tx));
    });
  }

  function show_progress(block_height) {
    const now = Date.now();

    if (now - last_progress_time >= 5000) {
      const seconds = (now - last_progress_time) / 1000;
      const blocks_per_second = (seconds > 0 ? Math.round((processed_blocks - last_progress_blocks) / seconds) : 0);

      console.log(`Fast sync: block ${block_height} of ${end} (${blocks_per_second} blocks/s, ${processed_txes} txes, ${cache.count()} unspent outputs in memory)`);

      last_progress_time = now;
      last_progress_blocks = processed_blocks;
    }
  }

  // resolve the inputs from memory instead of using 1 rpc cmd per input
  lib.set_previous_tx_source(function(input, cb) {
    const output = cache.take(input.txid, input.vout);

    if (output != null)
      return cb({ vout: [output] });

    const previous_tx = previous_txes.get(input.txid);

    if (previous_tx != null)
      return cb(previous_tx);

    // not found in memory, use the normal rpc lookup
    return lib.get_rawtransaction(input.txid, cb);
  });

  try {
    start_requests();

    while (requests.length > 0 && !blkSync.getStopSync() && !blkSync.getStackSizeErrorId()) {
      const wait_started = Date.now();
      const response = await requests.shift();
      const blocks = response.blocks;

      rpc_wait_ms += Date.now() - wait_started;

      // adjust the number of blocks per request to the size of the blocks
      if (blocks.length > 0) {
        const bytes_per_block = Math.max(1, response.bytes / blocks.length);

        blocks_per_request = Math.max(1, Math.min(max_blocks_per_request, Math.floor(target_response_bytes / bytes_per_block)));
      }

      start_requests();

      // find the txes of these blocks that are already in the database
      let all_txids = [];
      let existing_txids = new Set();

      saved_txids.clear();
      blocks.forEach((block) => block.tx.forEach((tx) => all_txids.push(tx.txid)));

      for (const chunk of split_into_chunks(all_txids, query_chunk_size)) {
        const found = await timed_database(Tx.collection.find({ txid: { $in: chunk } }, { projection: { _id: 0, txid: 1 } }).toArray());

        found.forEach((tx) => existing_txids.add(tx.txid));
      }

      for (const block of blocks) {
        if (blkSync.getStopSync() || blkSync.getStackSizeErrorId())
          break;

        const block_txids = new Set(block.tx.map((tx) => tx.txid));
        // a block with a tx that is already saved (or that is repeated) needs the checks of the normal sync
        let pass_on = (block_txids.size != block.tx.length || block.tx.some((tx) => existing_txids.has(tx.txid) || saved_txids.has(tx.txid) || batch.txids.has(tx.txid)));
        let results = null;

        if (!pass_on) {
          await load_previous_txes(block, block_txids);

          try {
            results = await build_block(block);
          } catch (err) {
            // let the normal sync deal with the problem in the same way as always
            console.log(`Fast sync: block ${block.height} is passed on to the normal sync (${err && err.message ? err.message : err})`);
            pass_on = true;
          }
        }

        if (pass_on) {
          await flush_batch();
          txes = await sync_block_with_normal_sync(coin, block.height, txes);
          update_cache_for_block(block);
          block_txids.forEach((txid) => saved_txids.add(txid));
          passed_on_blocks++;
        } else {
          add_block_to_batch(block, results);

          if (batch.tx_docs.length >= settings.sync.batch_size || batch.address_tx_docs.length >= settings.sync.batch_size * 4)
            await flush_batch();
        }

        processed_blocks++;
        processed_txes += block.tx.length;
        show_progress(block.height);
      }
    }

    await flush_batch();

    if (processed_blocks > 0) {
      const seconds = (Date.now() - start_time) / 1000;

      console.log(`Fast sync: ${processed_blocks} blocks with ${processed_txes} txes synced in ${seconds.toFixed(1)} seconds` + (passed_on_blocks > 0 ? ` (${passed_on_blocks} blocks were synced by the normal sync)` : ''));
      console.log(`Fast sync: ${(rpc_wait_ms / 1000).toFixed(1)} seconds waiting for the wallet, ${(database_ms / 1000).toFixed(1)} seconds waiting for the database`);
    }

    return txes;
  } finally {
    lib.set_previous_tx_source(null);
    rpc.close();
  }
}

module.exports = {
  // exported for the unit tests
  create_output_cache: create_output_cache,

  // syncs the blocks from start to end. Returns the callback with an error or with the updated tx count
  // NOTE: the sync stops early (without an error) when blkSync.setStopSync(true) is called
  update_tx_db: function(coin, start, end, txes, cb) {
    coin = get_coin_db_name(coin);

    // skip the genesis block as it should not have valid txs
    if (typeof start === 'undefined' || start < 1)
      start = 1;

    recover_interrupted_batch(coin).then((restored) => {
      // the tx count was changed back to the value from before the interrupted batch
      if (restored)
        return Stats.findOne({coin: coin}).lean().then((stats) => (stats != null && stats.txes != null ? stats.txes : txes));
      else
        return txes;
    }).then((current_txes) => {
      return sync_blocks(coin, start, end, current_txes);
    }).then((updated_txes) => {
      return cb(null, updated_txes);
    }).catch((err) => {
      return cb(err, txes);
    });
  },

  // restores the data from before a batch that was interrupted, if there is one. Must be called before any other block sync changes data
  recover_interrupted_batch: function(coin, cb) {
    recover_interrupted_batch(get_coin_db_name(coin)).then((restored) => {
      return cb(null, restored);
    }).catch((err) => {
      return cb(err, false);
    });
  }
};
