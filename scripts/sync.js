const mongoose = require('mongoose');
const lib = require('../lib/explorer');
const blkSync = require('../lib/block_sync');
const fastSync = require('../lib/fast_block_sync');
const db = require('../lib/database');
const Tx = require('../models/tx');
const Address = require('../models/address');
const AddressTx = require('../models/addresstx');
const Orphans = require('../models/orphans');
const OrphanedTx = require('../models/orphaned_tx');
const Peers = require('../models/peers');
const Richlist = require('../models/richlist');
const Stats = require('../models/stats');
const DashboardBlockStats = require('../models/dashboard_block_stats');
const HistoryCheckpoint = require('../models/history_checkpoint');
const HistoryWalletState = require('../models/history_wallet_state');
const HistoryChainState = require('../models/history_chain_state');
const historicalCollectors = require('../lib/historical_collectors');
const networkCrawler = require('../lib/network_crawler');
const settings = require('../lib/settings');
const async = require('async');

// sync script only performs database and RPC tasks; normalize coin key for DB lookups
settings.coin.name = (settings.coin.dbname || settings.coin.name);

let mode = 'update';
let database = 'index';
let block_start = 1;
let checkpoint_tx_interval = ((settings.sync != null && settings.sync.checkpoint_tx_interval != null && !isNaN(settings.sync.checkpoint_tx_interval) && Number(settings.sync.checkpoint_tx_interval) > 0) ? Number(settings.sync.checkpoint_tx_interval) : 50000);
let lockCreated = false;
let stopSync = false;
let exiting = false;

const net = require('net');

// tests peer connectivity, returns boolean value
function testPortOpen(host, port = 9555, timeout = 500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let connected = false;
    let closedByPeer = false;

    socket.setTimeout(timeout);

    // TCP handshake successful = port is open
    socket.once('connect', () => {
      connected = true;
      setTimeout(() => {
        if (closedByPeer) {
          resolve(false); // port reacts, but does not offer handshake
        } else {
          socket.destroy();
          resolve(true);  // port really open
        }
      }, 50);
    });

    // timeout, refusal or error = port is closed or unreachable
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });

    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });

    socket.once('close', () => {
      if (connected) {
        closedByPeer = true;
      }
    });

    socket.connect(port, host);
  });
}

// async wrapper for testing peer connectivity
async function isPeerReachable(ip) {
  return await testPortOpen(ip, 9555, 500);
}

// prevent stopping of the sync script to be able to gracefully shut down
process.on('SIGINT', () => {
  if (!blkSync.getStackSizeErrorId())
    console.log(`${settings.localization.stopping_sync_process}.. ${settings.localization.please_wait}..`);

  blkSync.setStopSync(true);
  stopSync = true;
});

// prevent killing of the sync script to be able to gracefully shut down
process.on('SIGTERM', () => {
  if (!blkSync.getStackSizeErrorId())
    console.log(`${settings.localization.stopping_sync_process}.. ${settings.localization.please_wait}..`);

  blkSync.setStopSync(true);
  stopSync = true;
});

function handleFatalError(error, label) {
  if (exiting)
    return;

  exiting = true;

  if (error != null) {
    console.log(`${label}: ${error && error.stack ? error.stack : error}`);
  }

  blkSync.setStopSync(true);
  stopSync = true;
  exit(1);
}

process.on('uncaughtException', (error) => {
  handleFatalError(error, 'Uncaught exception');
});

process.on('unhandledRejection', (reason) => {
  handleFatalError(reason, 'Unhandled rejection');
});

// displays usage and exits
function usage() {
  console.log('Usage: /path/to/node scripts/sync.js [mode]');
  console.log('');
  console.log('Mode: (required)');
  console.log('update           Updates index from last sync to current block');
  console.log('check            Checks index for (and adds) any missing transactions/addresses');
  console.log('                 Optional parameter: block number to start checking from');
  console.log('reindex          Clears index then resyncs from genesis to current block');
  console.log('fastsync         Same result as update, but loads the blocks in large batches');
  console.log('                 Use this for the initial sync or to catch up after a long break');
  console.log('fastreindex      Same as reindex, but resyncs with fastsync');
  console.log('reindex-rich     Clears and recreates the richlist data');
  console.log('reindex-txcount  Rescan and flatten the tx count value for faster access');
  console.log('reindex-last     Rescan and flatten the last blockindex value for faster access');
  console.log('checkpoint       Builds historical wallet checkpoints based on tx interval');
  console.log('                 Optional parameter: tx interval (default: 50000)');
  console.log('market-history   Collects historical market snapshots from local market sync data');
  console.log('historical-market   Alias for market-history (backward compatible)');
  console.log('historical-network  Collects historical network security snapshot for latest block');
  console.log('market           Updates market summaries, orderbooks, trade history + charts');
  console.log('peers            Updates peer info based on local wallet connections');
  console.log('masternodes      Updates the list of active masternodes on the network');
  console.log('network-crawl       Discovers/verifies reachable p2p nodes network-wide (light cycle, run frequently e.g. every 30 min)');
  console.log('network-crawl-full  Re-verifies + re-geolocates every known p2p node (deep cycle, run infrequently e.g. monthly)');
  console.log('network-crawl-seed  Records handshake data for the local wallet\'s current p2p connections + re-handshakes recently-reachable nodes to keep the Full view fresh (cheap, run often e.g. every 5 min)');
  console.log('');
  console.log('Notes:');
  console.log('- \'current block\' is the latest created block when script is executed.');
  console.log('- The market + peers databases only support (& defaults to) reindex mode.');
  console.log('- If check mode finds missing data (other than new data since last sync),');
  console.log('  this likely means that sync.update_timeout in settings.json is set too low.');
  console.log('');
  process.exit(100);
}

// exit function used to cleanup before finishing script
function exit(exitCode) {
  // always disconnect mongo connection
  mongoose.disconnect();

  // only remove sync lock if it was created in this session
  if (!lockCreated || lib.remove_lock(database) == true) {
    // clean exit with previous exit code
    process.exit(exitCode);
  } else {
    // error removing lock
    process.exit(1);
  }
}

// fixes data belonging to orphaned blocks
function update_orphans(orphan_index, orphan_current, last_blockindex, timeout, cb) {
  // lookup the earliest orphaned block if this is the first time that orphans are being checked
  get_earliest_orphan_block(orphan_index, orphan_current, last_blockindex, function(orphan_data, err) {
    if (err != null) {
      console.log(err);
      return cb();
    } else {
      // re-populate the orphan data in case it has changed
      orphan_index = orphan_data.orphan_index;
      orphan_current = orphan_data.orphan_current;

      // Check if the sync msg should be shown
      check_show_sync_message(last_blockindex - orphan_index);

      // start from the current orphan (if exists) or else use the last orphan index
      let current_block = (orphan_current == 0 ? orphan_index : orphan_current);
      let unresolved_forks = [];
      let correct_block_data = null;
      let reorgEventDepth = 0;

      // loop infinitely until finished iterating through all known blocks
      async.forever(function(next) {
        // check if the script is stopping or if the last block has been reached
        if (stopSync || current_block >= last_blockindex) {
          // stop the main loop
          next('stop');
        } else {
          if (unresolved_forks.length == 0 && current_block % settings.sync.save_stats_after_sync_blocks === 0) {
            Stats.updateOne({coin: settings.coin.name}, {
              orphan_index: current_block - 1,
              orphan_current: (unresolved_forks.length == 0 ? 0 : unresolved_forks[0])
            }).then(() => {}).catch((staterr) => {
              console.log(staterr);
            });
          }

          // do not show the 'checking...' msg if this block is about to be resolved
          if (correct_block_data == null)
            console.log(current_block.toString() + ': Checking for forks...');

          // check if there is a fork in this block
          check_block_height_for_fork(current_block, function(blockhashes, fork_err) {
            if (fork_err != null) {
              // an error occurred
              // stop looking for orphans
              next(fork_err);
            } else if (blockhashes == null) {
              // no forks found in this block
              // check if there are previously unresolved forks
              if (unresolved_forks.length == 0) {
                // move to the next block
                current_block++;

                setTimeout(function() {
                  // process next block
                  next(null);
                }, timeout);
              } else {
                // one or more forks still need to be resolved
                // set the current block to the block after the next orphaned block
                current_block = unresolved_forks[unresolved_forks.length - 1] + 1;

                // lookup the block hash using the block height
                lib.get_blockhash(current_block, function(block_hash) {
                  // check if the block hash was found
                  if (block_hash) {
                    // lookup the current block data from the wallet
                    lib.get_block(block_hash, function (block_data) {
                      // remember the correct block hashes
                      correct_block_data = {
                        prev_hash: block_data.previousblockhash,
                        next_hash: block_data.hash
                      };

                      console.log('Good ' + current_block.toString() + ' block found. Returning to fix block ' + unresolved_forks[unresolved_forks.length -1].toString());

                      // capture reorg depth before popping (length before pop = total orphaned heights)
                      reorgEventDepth = Math.max(reorgEventDepth, unresolved_forks.length);

                      // go back to the last unresolved fork
                      current_block = unresolved_forks.pop();

                      setTimeout(function() {
                        // process next block
                        next(null);
                      }, timeout);
                    });
                  } else {
                    // an error occurred
                    // stop looking for orphans
                    next('cannot find block ' + current_block.toString());
                  }
                });
              }
            } else {
              // there is at least one fork in this block height
              // check if the correct block hash is known
              if (correct_block_data != null) {
                // this fork needs to be resolved
                // lookup the current block data from the wallet
                lib.get_block(correct_block_data.prev_hash, function (block_data) {
                  let tx_count = 0;

                  // check if the good block hash is in the list of blockhashes
                  if (blockhashes.indexOf(correct_block_data.prev_hash) > -1) {
                    // remove the good block hash
                    blockhashes.splice(blockhashes.indexOf(correct_block_data.prev_hash), 1);
                  }

                  // loop through the remaining orphaned block hashes
                  async.timesSeries(blockhashes.length, function(i, block_loop) {
                    console.log('Resolving orphaned block [' + (i + 1).toString() + '/' + blockhashes.length.toString() + ']: ' + blockhashes[i]);

                    // find all orphaned txid's from the current orphan block hash
                    get_orphaned_txids(blockhashes[i], function(txids) {
                      var orphanTxCount = (txids == null ? 0 : txids.length);
                      var orphanBlockhash = blockhashes[i];

                      // snapshot full TX records to the orphaned_tx archive before deletion
                      Tx.find({blockhash: orphanBlockhash}).lean().exec().then(function(orphanTxDocs) {
                        if (orphanTxDocs != null && orphanTxDocs.length > 0) {
                          var archiveDocs = orphanTxDocs.map(function(doc) {
                            return {
                              txid: doc.txid,
                              vin: doc.vin,
                              vout: doc.vout,
                              total: doc.total,
                              timestamp: doc.timestamp,
                              blockhash: doc.blockhash,
                              blockindex: doc.blockindex,
                              tx_type: doc.tx_type,
                              op_return: doc.op_return,
                              algo: doc.algo,
                              flags: doc.flags,
                              orphan_blockhash: orphanBlockhash,
                              orphaned_at: new Date()
                            };
                          });

                          OrphanedTx.insertMany(archiveDocs, {ordered: false}).catch(function(e) {
                            // duplicate key errors (re-run) are silently ignored; log unexpected errors
                            if (e != null && e.toString().indexOf('E11000') == -1 && e.toString().indexOf('duplicate key') == -1)
                              console.log('OrphanedTx archive warning: ' + e);
                          });
                        }
                      }).catch(function(e) {
                        console.log('OrphanedTx archive error: ' + e);
                      });

                      // save the orphan block data to the orphan collection
                      create_orphan(current_block, orphanBlockhash, correct_block_data.prev_hash, block_data.previousblockhash, correct_block_data.next_hash, orphanTxCount, reorgEventDepth, new Date(), function() {
                        // loop through the remaining orphaned block hashes
                        async.eachSeries(txids, function(current_txid, tx_loop) {
                          // remove the orphaned tx and cleanup all associated data
                          blkSync.delete_and_cleanup_tx(current_txid, current_block, timeout, function(updated_tx_count) {
                            // update the running tx count
                            tx_count += updated_tx_count;

                            // some blockchains will reuse the same orphaned transaction ids
                            // lookup the transaction that was just deleted to ensure it doesn't belong to another block
                            check_add_tx(current_txid, blockhashes[i], tx_count, function(updated_tx_count2) {
                              // update the running tx count
                              tx_count = updated_tx_count2;

                              setTimeout(function() {
                                // check if there was a memory error
                                if (blkSync.getStackSizeErrorId() != null) {
                                  // stop the loop
                                  tx_loop({});
                                } else {
                                  // move to the next tx record
                                  tx_loop();
                                }
                              }, timeout);
                            });
                          });
                        }, function() {
                          setTimeout(function() {
                            // check if there was a memory error
                            if (blkSync.getStackSizeErrorId() != null) {
                              // stop the loop
                              block_loop({});
                            } else {
                              // move to the next block record
                              block_loop();
                            }
                          }, timeout);
                        });
                      });
                    });
                  }, function() {
                    // check if there was a memory error
                    if (!blkSync.getStackSizeErrorId()) {
                      // get the most recent stats
                      Stats.findOne({coin: settings.coin.name}).then((stats) => {
                        // add missing txes for the current block
                        blkSync.update_tx_db(settings.coin.name, current_block, current_block, (stats.txes + tx_count), timeout, 2, function(updated_tx_count) {
                          // mark canonical TXes at this height as belonging to a reorged block
                          Tx.updateMany({blockindex: current_block}, {$set: {has_reorg: true}}).catch(function(e) {
                            console.log('has_reorg mark error: ' + e);
                          });

                          // update the stats collection by removing the orphaned txes in this block from the tx count
                          // and setting the orphan_index and orphan_current values in case the sync is interrupted before finishing
                          Stats.updateOne({coin: settings.coin.name}, {
                            orphan_index: current_block,
                            orphan_current: (unresolved_forks.length == 0 ? 0 : unresolved_forks[0])
                          }).then(() => {
                            // clear the saved block hash data
                            correct_block_data = null;

                            // reset reorg depth tracker when all forks have been resolved
                            if (unresolved_forks.length == 0)
                              reorgEventDepth = 0;

                            // move to the next block
                            current_block++;

                            setTimeout(function() {
                              // process next block
                              next(null);
                            }, timeout);
                          }).catch((err) => {
                            console.log(err);

                            // clear the saved block hash data
                            correct_block_data = null;

                            // reset reorg depth tracker when all forks have been resolved
                            if (unresolved_forks.length == 0)
                              reorgEventDepth = 0;

                            // move to the next block
                            current_block++;

                            setTimeout(function() {
                              // process next block
                              next(null);
                            }, timeout);
                          });
                        });
                      }).catch((err) => {
                        console.log(err);

                        setTimeout(function() {
                          // process next block
                          next(null);
                        }, timeout);
                      });
                    } else {
                      setTimeout(function() {
                        // stop the loop
                        next('StackSizeError');
                      }, timeout);
                    }
                  });
                });
              } else {
                // correct block hash is unknown
                console.log('Block ' + current_block.toString() + ' has ' + (blockhashes.length - 1).toString() + ' unresolved fork' + (blockhashes.length - 1 == 1 ? '' : 's'));

                // add this block height to the list of unresolved forks
                unresolved_forks.push(current_block);

                // move to the next block
                current_block++;

                setTimeout(function() {
                  // process next block
                  next(null);
                }, timeout);
              }
            }
          });
        }
      },
      function(err) {
        // check if there is a msg to display
        if (err != '' && err != 'stop') {
          // check if this is the StackSizeError error
          if (err == 'StackSizeError') {
            // reload the sync process
            blkSync.respawnSync();
          } else {
            // display the msg
            console.log(err);

            // stop fixing orphaned block data
            return cb();
          }
        } else {
          // check if the script is stopping
          if (!stopSync)
            console.log('Finished looking for forks');

          // get the list of orphans with a null next_blockhash
          Orphans.find({next_blockhash: null}).exec().then((orphans) => {
            // loop through the list of orphans
            async.eachSeries(orphans, function(current_orphan, orphan_loop) {
              // lookup the block data from the wallet
              lib.get_block(current_orphan.good_blockhash, function (good_block_data) {
                // check if the next block hash is known
                if (good_block_data.nextblockhash != null) {
                  // update the next blockhash for this orphan record
                  Orphans.updateOne({blockindex: current_orphan.blockindex, orphan_blockhash: current_orphan.orphan_blockhash}, {
                    next_blockhash: good_block_data.nextblockhash
                  }).then(() => {
                    setTimeout(function() {
                      // move to the next orphan record
                      orphan_loop();
                    }, timeout);
                  }).catch((err) => {
                    console.log(err);

                    setTimeout(function() {
                      // move to the next orphan record
                      orphan_loop();
                    }, timeout);
                  });
                } else {
                  setTimeout(function() {
                    // move to the next orphan record
                    orphan_loop();
                  }, timeout);
                }
              });
            }, function() {
              // update the orphan stats
              Stats.updateOne({coin: settings.coin.name}, {
                orphan_index: current_block - 1,
                orphan_current: (unresolved_forks.length == 0 ? 0 : unresolved_forks[0])
              }).then(() => {
                // finished fixing orphaned block data
                return cb();
              }).catch((err) => {
                console.log(err);
                return cb();
              });
            });
          }).catch((err) => {
            console.log(err);
            return cb();
          });
        }
      });
    }
  });
}

function get_earliest_orphan_block(orphan_index, orphan_current, last_blockindex, cb) {
  // check if it is necessary to search for orphan data
  if (orphan_index == null || orphan_index == 0) {
    console.log(`${settings.localization.finding_earliest_orphan}.. ${settings.localization.please_wait}..`);

    Tx.aggregate([
      { $match: {
        "vout": { $exists: true, $ne: [] }
      }},
      { $group: {
        _id: "$blockindex",
        blockhashes: { $addToSet: "$blockhash" }
      }},
      { $match: {
        "blockhashes.1": { "$exists": true }
      }},
      { $sort: {
        "_id": 1
      }},
      { $limit: 1 },
      { $project: {
        "_id": 1
      }}
    ]).option({ allowDiskUse: true }).then((data) => {
      if (data.length > 0) {
        // found the first unprocessed orphaned block
        orphan_current = data[0]._id;
        orphan_index = (orphan_current - 1);
        console.log('Found orphan block index: ' + orphan_current.toString());

        Stats.updateOne({coin: settings.coin.name}, {
          orphan_current: orphan_current,
          orphan_index: orphan_index
        }).then(() => {
          return cb({orphan_index: orphan_index, orphan_current: orphan_current}, null);
        });
      } else {
        // no unprocessed orphaned blocks found
        orphan_current = 0;
        orphan_index = last_blockindex;
        console.log('No orphaned blocks found');

        Stats.updateOne({coin: settings.coin.name}, {
          orphan_current: orphan_current,
          orphan_index: orphan_index
        }).then(() => {
          return cb({orphan_index: orphan_index, orphan_current: orphan_current}, null);
        });
      }
    }).catch((err) => {
      return cb(null, err);
    });
  } else
    return cb({orphan_index: orphan_index, orphan_current: orphan_current}, null);
}

function check_block_height_for_fork(block_height, cb) {
  // find all unique blockhashes in the txes collections for this block height
  Tx.aggregate([
    { $match: {
      $and: [
        {"blockindex": { $eq: block_height }},
        {"vout": { $exists: true, $ne: [] }}
      ]
    }},
    { $group: {
      _id: "$blockindex",
      blockhashes: { $addToSet: "$blockhash" }
    }}
  ]).then((data) => {
    if (data.length > 0) {
      // lookup the "good" block hash using the block height
      lib.get_blockhash(block_height, function(block_hash) {
        // check if there is more than 1 block hash
        if (data[0].blockhashes.length == 1) {
          // 1 block found
          // check if the found block is the good block
          if (data[0].blockhashes[0] == block_hash) {
            // no forks found
            return cb(null, null);
          } else {
            // add the good block to the list of blockhashes
            data[0].blockhashes.push(block_hash);

            // return the block hashes
            return cb(data[0].blockhashes, null);
          }
        } else {
          // more than 1 block found
          // check if the good block is already in the list
          if (data[0].blockhashes.indexOf(block_hash) == -1) {
            // add the good block to the list of blockhashes
            data[0].blockhashes.push(block_hash);
          }

          // return the block hashes
          return cb(data[0].blockhashes, null);
        }
      });
    } else {
      // no blocks found
      return cb(null, null);
    }
  }).catch((err) => {
    // an error was returned
    return cb(null, err);
  });
}

function create_orphan(blockindex, orphan_blockhash, good_blockhash, prev_blockhash, next_blockhash, tx_count, reorg_depth, detected_at, cb) {
  var newOrphan = new Orphans({
    blockindex: blockindex,
    orphan_blockhash: orphan_blockhash,
    good_blockhash: good_blockhash,
    prev_blockhash: prev_blockhash,
    next_blockhash: next_blockhash,
    tx_count: (tx_count || 0),
    reorg_depth: (reorg_depth > 0 ? reorg_depth : 1),
    detected_at: (detected_at || new Date())
  });

  // create a new orphan record in the local database
  newOrphan.save().then(() => {
    // new orphan record saved successfully
    return cb();
  }).catch((err) => {
    // check if this is a duplicate key error which can be ignored
    if (!(err.toString().indexOf('E11000') > -1 || err.toString().indexOf('duplicate key error') > -1))
      console.log(err);

    return cb();
  });
}

function get_orphaned_txids(block_hash, cb) {
  // get all transactions by block hash
  Tx.find({blockhash: block_hash}).exec().then((txes) => {
    if (txes.length > 0) {
      // found at least one orphaned transaction
      var txids = [];

      // populate an array of txids without the object data
      for (t = 0; t < txes.length; t++)
        txids.push(txes[t].txid);

      return cb(txids, null);
    } else {
      // no txes found
      return cb(null, null);
    }
  }).catch((err) => {
    // an error was returned
    return cb(null, err);
  });
}

function check_add_tx(txid, blockhash, tx_count, cb) {
  // lookup the transaction to ensure it doesn't belong to another block
  lib.get_rawtransaction(txid, function(tx) {
    // check if this txid belongs to the main blockchain
    if (tx && tx.txid && tx.blockhash != blockhash && tx.confirmations > 0) {
      // lookup the correct block index in case it is not the same as the current block
      lib.get_block(tx.blockhash, function(block) {
        // check if the block was found
        if (block) {
          // save the tx to the local database
          blkSync.save_tx(txid, block.height, block, function(save_tx_err, tx_has_vout, newTx) {
            // check for errors
            if (save_tx_err) {
              // check the error code
              if (save_tx_err.code == 'StackSizeError') {
                // ensure the process halts after stopping all sync threads
                blkSync.setStackSizeErrorId(txid);
              } else
                console.log(save_tx_err);

              return cb(tx_count);
            } else {
              // save the tx
              newTx.save().then(() => {
                console.log('%s: %s', block.height, txid);

                // check if the tx has vouts
                if (tx_has_vout) {
                  // keep a running total of txes that were added
                  tx_count++;
                }

                return cb(tx_count);
              }).catch((err) => {
                console.log(err);
                return cb(tx_count);
              });
            }
          });
        } else {
          // block not found so there is nothing to fix
          return cb(tx_count);
        }
      });
    } else {
      // block does not belong to main blockchain so there is nothing to fix
      return cb(tx_count);
    }
  });
}

function update_heavy(coin, height, count, heavycoin_enabled, cb) {
  if (heavycoin_enabled == true) {
    db.update_heavy(coin, height, count, function() {
      return cb(true);
    });
  } else
    return cb(false);
}

function update_network_history(height, network_history_enabled, cb) {
  if (network_history_enabled == true) {
    db.update_network_history(height, function() {
      return cb(true);
    });
  } else
    return cb(false);
}

function check_show_sync_message(blocks_to_sync) {
  var retVal = false;
  var filePath = './tmp/show_sync_message.tmp';
  // Check if the sync msg should be shown
  if (blocks_to_sync > settings.sync.show_sync_msg_when_syncing_more_than_blocks) {
    // Check if the show sync stub file already exists
    if (!db.fs.existsSync(filePath)) {
      // File doesn't exist, so create it now
      db.fs.writeFileSync(filePath, '');
    }

    retVal = true;
  }

  return retVal;
}

function get_market_price(market_array) {
  function update_market_prices(last_price, last_usd_price, cb) {
    const safe_last_price = (last_price == null || isNaN(last_price) ? 0 : Number(last_price));
    const safe_last_usd_price = (last_usd_price == null || isNaN(last_usd_price) ? 0 : Number(last_usd_price));

    Stats.updateOne({coin: settings.coin.name}, {
      last_price: safe_last_price,
      last_usd_price: safe_last_usd_price
    }).then(() => {
      return cb(null);
    }).catch((err) => {
      return cb(err);
    });
  }

  function fail_market_sync(error_message) {
    if (error_message != null && error_message != '')
      console.log(error_message);

    finish_market_sync(true);
  }

  // check how the market price should be updated
  if (settings.markets_page.market_price == 'COINPAPRIKA') {
    // find the coinpaprika id
    find_coinpaprika_id(settings.coin.symbol, function(coinpaprika_id) {
      // check if the coinpaprika_id was found
      if (coinpaprika_id != null && coinpaprika_id != '') {
        const coinpaprika = require('../lib/apis/coinpaprika');
        const currency = lib.get_market_currency_code();

        console.log(`${settings.localization.calculating_market_price}.. ${settings.localization.please_wait}..`);

        // get the market price from coinpaprika api
        coinpaprika.get_market_prices(coinpaprika_id, currency, function (err, last_price, last_usd_price) {
          // check for errors
          if (err == null) {
            // get current stats
            Stats.findOne({coin: settings.coin.name}).then((stats) => {
              // update market stat prices
              Stats.updateOne({coin: settings.coin.name}, {
                last_price: (last_price == null ? 0 : last_price),
                last_usd_price: (last_usd_price == null ? 0 : last_usd_price)
              }).then(() => {
                // market prices updated successfully
                finish_market_sync();
              }).catch((err) => {
                // error saving stats
                fail_market_sync(err);
              });
            }).catch((err) => {
              // error getting stats
              fail_market_sync(err);
            });
          } else {
            // coinpaprika api returned an error
            fail_market_sync(`${settings.localization.ex_error}: ${err}`);
          }
        });
      } else {
        // coinpaprika_id is not set which should have already thrown an error, so just exit
        fail_market_sync('Error: coinpaprika id is missing');
      }
    });
  } else if (settings.markets_page.market_price == 'COINGECKO') {
    // find the coingecko id
    find_coingecko_id(settings.coin.symbol, function(coingecko_id) {
      // check if the coingecko_id was found
      if (coingecko_id != null && coingecko_id != '') {
        const coingecko = require('../lib/apis/coingecko');
        const currency = lib.get_market_currency_code();

        console.log(`${settings.localization.calculating_market_price}.. ${settings.localization.please_wait}..`);

        // get the market price from coingecko api
        coingecko.get_market_prices(coingecko_id, currency, settings.markets_page.coingecko_api_key, function (err, last_price, last_usd_price) {
          // check for errors
          if (err == null) {
            // get current stats
            Stats.findOne({coin: settings.coin.name}).then((stats) => {
              // update market stat prices
              Stats.updateOne({coin: settings.coin.name}, {
                last_price: (last_price == null ? 0 : last_price),
                last_usd_price: (last_usd_price == null ? 0 : last_usd_price)
              }).then(() => {
                // market prices updated successfully
                finish_market_sync();
              }).catch((err) => {
                // error saving stats
                fail_market_sync(err);
              });
            }).catch((err) => {
              // error getting stats
              fail_market_sync(err);
            });
          } else {
            // coingecko api returned an error
            fail_market_sync(`${settings.localization.ex_error}: ${err}`);
          }
        });
      } else {
        // coingecko_id is not set which should have already thrown an error, so just exit
        fail_market_sync('Error: coingecko id is missing');
      }
    });
  } else {
    console.log(`${settings.localization.calculating_market_price}.. ${settings.localization.please_wait}..`);

    const currency = lib.get_market_currency_code();
    const normalized_currency = (currency == null ? '' : currency.toString().trim().toUpperCase());
    const normalized_market_array = (Array.isArray(market_array) ? market_array : [])
      .filter((m) => m != null && m.currency != null && !isNaN(Number(m.last_price)) && Number(m.last_price) > 0)
      .map((m) => ({
        currency: m.currency.toString().trim().toUpperCase(),
        last_price: Number(m.last_price)
      }));

    if (normalized_market_array.length == 0)
      return fail_market_sync('Error: Unable to calculate market average because no valid market prices were collected');

    // If all enabled markets already quote against the default market currency, no conversion API is needed.
    if (normalized_currency != '' && normalized_market_array.every((m) => m.currency === normalized_currency)) {
      const summed = normalized_market_array.reduce((sum, m) => sum + m.last_price, 0);
      const direct_last_price = (summed / normalized_market_array.length);
      const stable_usd_symbols = ['USD', 'USDT', 'USDC', 'BUSD', 'DAI', 'TUSD', 'USDP', 'FDUSD', 'USDE'];
      const direct_last_usd = (stable_usd_symbols.indexOf(normalized_currency) > -1 ? direct_last_price : 0);

      return update_market_prices(direct_last_price, direct_last_usd, function(update_err) {
        if (update_err)
          return fail_market_sync(update_err);

        return finish_market_sync();
      });
    }

    // get the list of coins from coingecko
    coingecko_coin_list_api(normalized_market_array, function (coin_err, coin_list) {
      // check for errors
      if (coin_err == null) {
        let api_ids = '';

        // loop through all unique currencies in the market_array
        for (let m = 0; m < normalized_market_array.length; m++) {
          const index = coin_list.findIndex(p => p.symbol.toLowerCase() == normalized_market_array[m].currency.toLowerCase());

          // check if the market currency is found in the coin list
          if (index > -1) {
            // add to the list of api_ids
            api_ids += (api_ids == '' ? '' : ',') + coin_list[index].id;

            // add the coingecko id back to the market_array
            normalized_market_array[m].coingecko_id = coin_list[index].id;
          } else {
            // coin symbol not found in the api
            console.log('Error: Cannot find symbol "' + normalized_market_array[m].currency + '" in the coingecko api');
          }
        }

        // check if any api_ids were found
        if (api_ids != '') {
          const coingecko = require('../lib/apis/coingecko');

          // get the market price from coingecko api
          coingecko.get_avg_market_prices(api_ids, normalized_currency, normalized_market_array, settings.markets_page.coingecko_api_key, function (mkt_err, last_price, last_usd) {
            // check for errors
            if (mkt_err == null) {
              update_market_prices(last_price, last_usd, function(update_err) {
                if (update_err)
                  return fail_market_sync(update_err);

                // market price updated successfully
                return finish_market_sync();
              });
            } else {
              // conversion api failed. fallback to direct average in default currency and preserve last_usd if not stable quote.
              const fallback_sum = normalized_market_array.reduce((sum, m) => sum + m.last_price, 0);
              const fallback_last_price = (fallback_sum / normalized_market_array.length);
              const stable_usd_symbols = ['USD', 'USDT', 'USDC', 'BUSD', 'DAI', 'TUSD', 'USDP', 'FDUSD', 'USDE'];

              Stats.findOne({coin: settings.coin.name}).then((stats) => {
                const fallback_last_usd = (stable_usd_symbols.indexOf(normalized_currency) > -1
                  ? fallback_last_price
                  : Number((stats && stats.last_usd_price != null) ? stats.last_usd_price : 0));

                update_market_prices(fallback_last_price, fallback_last_usd, function(update_err) {
                  if (update_err)
                    return fail_market_sync(update_err);

                  console.log(`Warning: ${mkt_err}. Falling back to direct average for ${normalized_currency}.`);
                  return finish_market_sync();
                });
              }).catch((stats_err) => {
                fail_market_sync(`Error: ${mkt_err}. Fallback failed: ${stats_err}`);
              });
            }
          });
        } else {
          // no api_ids found so cannot continue to getting the usd price and error msgs were already thrown, so just exit
          fail_market_sync('Error: Unable to build market price id list');
        }
      } else {
        // coingecko api returned an error
        fail_market_sync(`Error: ${coin_err}`);
      }
    });
  }
}

function finish_market_sync(has_error = false) {
  function finalize_market_sync() {
    // update markets_last_updated value
    db.update_last_updated_stats(settings.coin.name, { markets_last_updated: Math.floor(new Date() / 1000) }, function() {
      // check if the script stopped prematurely
      if (stopSync) {
        console.log('Market sync was stopped prematurely');
        exit(1);
      } else if (has_error) {
        console.log('Market sync completed with errors');
        exit(1);
      } else {
        console.log('Market sync complete');
        exit(0);
      }
    });
  }

  const historicalSettings = (settings.historical_collectors || {});
  const historicalMarketSettings = (historicalSettings.market || {});

  if (historicalSettings.enabled === true && historicalMarketSettings.enabled === true) {
    historicalCollectors.collect_all_configured_markets(function(histErr, histResult) {
      if (histErr)
        console.log('Historical market collector warning: ' + histErr);
      else if (histResult != null)
        console.log('Historical market collector: ' + histResult.collected.toString() + '/' + histResult.total.toString() + ' pairs processed');

      historicalCollectors.record_coinpaprika_postponed(function() {
        finalize_market_sync();
      });
    });
  } else
    finalize_market_sync();

}

function coingecko_coin_list_api(market_symbols, cb) {
  let coin_array = [];
  let call_coin_list_api = false;

  // check if market_symbols is an array
  if (!Array.isArray(market_symbols)) {
    // add this symbol to an array
    market_symbols = [{currency: market_symbols}];
  }

  // loop through all symbols
  for (var symbol of market_symbols) {
    // check if this symbol has a default coingecko id in the settings
    const index = settings.default_coingecko_ids.findIndex(p => p.symbol.toLowerCase() == symbol.currency.toLowerCase());

    // check if the coin symbol is found in settings
    if (index > -1) {
      // add this symbol and id to a new array
      coin_array.push({
        id: settings.default_coingecko_ids[index].id.toLowerCase(),
        symbol: symbol.currency.toLowerCase()
      });
    } else {
      // missing at least 1 symbol, so the coingecko api must be called
      call_coin_list_api = true;
      break;
    }
  }

  // check if the coin list api needs to be called
  if (call_coin_list_api) {
    const coingecko = require('../lib/apis/coingecko');

    // get the list of coins from coingecko
    coingecko.get_coin_data(settings.markets_page.coingecko_api_key, function (err, coin_list) {
      // check if there was an error
      if (err == null) {
          // initialize the rate limiter to wait 2 seconds between requests to prevent abusing external apis
          const rateLimitLib = require('../lib/ratelimit');
          const rateLimit = new rateLimitLib.RateLimit(1, 2000, false);

          // automatically pause for 2 seconds in between requests
          rateLimit.schedule(function() {
            return cb(err, coin_list);
          });
      } else {
        return cb(err, coin_list);
      }
    });
  } else {
    // return the custom array of known symbols and ids
    return cb(null, coin_array);
  }
}

function find_coingecko_id(symbol, cb) {
  coingecko_coin_list_api(symbol, function (err, coin_list) {
    // check for errors
    if (err == null) {
      // find the index of the first coin symbol match
      const index = coin_list.findIndex(p => p.symbol.toLowerCase() == symbol.toLowerCase());

      // check if the coin symbol is found in the api coin list
      if (index > -1)
        return cb(coin_list[index].id);
      else {
        // coin symbol not found in the api
        console.log('Error: Cannot find symbol "' + symbol + '" in the coingecko api');
        return cb('');
      }
    } else {
      // failed to get the coingecko api list
      console.log(`Error: ${err}`);
      return cb('');
    }
  });
}

function coinpaprika_coin_list_api(market_symbols, cb) {
  let coin_array = [];
  let call_coin_list_api = false;

  // check if market_symbols is an array
  if (!Array.isArray(market_symbols)) {
    // add this symbol to an array
    market_symbols = [{currency: market_symbols}];
  }

  // loop through all symbols
  for (var symbol of market_symbols) {
    // check if this symbol has a default coinpaprika id in the settings
    const index = settings.default_coinpaprika_ids ? settings.default_coinpaprika_ids.findIndex(p => p.symbol.toLowerCase() == symbol.currency.toLowerCase()) : -1;

    // check if the coin symbol is found in settings
    if (index > -1) {
      // add this symbol and id to a new array
      coin_array.push({
        id: settings.default_coinpaprika_ids[index].id.toLowerCase(),
        symbol: symbol.currency.toLowerCase()
      });
    } else {
      // missing at least 1 symbol, so the coinpaprika api must be called
      call_coin_list_api = true;
      break;
    }
  }

  // check if the coin list api needs to be called
  if (call_coin_list_api) {
    const coinpaprika = require('../lib/apis/coinpaprika');

    // get the list of coins from coinpaprika
    coinpaprika.get_coin_data(function (err, coin_list) {
      // check if there was an error
      if (err == null) {
        // initialize the rate limiter to wait 2 seconds between requests to prevent abusing external apis
        const rateLimitLib = require('../lib/ratelimit');
        const rateLimit = new rateLimitLib.RateLimit(1, 2000, false);

        // automatically pause for 2 seconds in between requests
        rateLimit.schedule(function() {
          return cb(err, coin_list);
        });
      } else {
        return cb(err, coin_list);
      }
    });
  } else {
    // return the custom array of known symbols and ids
    return cb(null, coin_array);
  }
}

function find_coinpaprika_id(symbol, cb) {
  coinpaprika_coin_list_api(symbol, function (err, coin_list) {
    // check for errors
    if (err == null) {
      // find the index of the first coin symbol match
      const index = coin_list.findIndex(p => p.symbol.toLowerCase() == symbol.toLowerCase());

      // check if the coin symbol is found in the api coin list
      if (index > -1)
        return cb(coin_list[index].id);
      else {
        // coin symbol not found in the api
        console.log('Error: Cannot find symbol "' + symbol + '" in the coinpaprika api');
        return cb('');
      }
    } else {
      // failed to get the coinpaprika api list
      console.log(`Error: ${err}`);
      return cb('');
    }
  });
}

/** Function that count occurrences of a substring in a string;
 * @param {String} string               The string
 * @param {String} subString            The sub string to search for
 * @param {Boolean} [allowOverlapping]  Optional. (Default:false)
 *
 * @author Vitim.us https://gist.github.com/victornpb/7736865
 * @see Unit Test https://jsfiddle.net/Victornpb/5axuh96u/
 * @see http://stackoverflow.com/questions/4009756/how-to-count-string-occurrence-in-string/7924240#7924240
 */
function occurrences(string, subString, allowOverlapping) {
  string += "";
  subString += "";
  if (subString.length <= 0) return (string.length + 1);

  var n = 0,
      pos = 0,
      step = allowOverlapping ? 1 : subString.length;

  while (true) {
      pos = string.indexOf(subString, pos);
      if (pos >= 0) {
          ++n;
          pos += step;
      } else break;
  }
  return n;
}

function block_sync(reindex, stats) {
  // get the last synced block index value
  let last = (stats.last ? stats.last : 0);

  // get the total number of blocks
  let count = (stats.count ? stats.count : 0);

  // Check if the sync msg should be shown
  check_show_sync_message(count - last);

  blkSync.update_tx_db(settings.coin.name, last, count, stats.txes, settings.sync.update_timeout, 0, function() {
    // check if the script stopped prematurely
    if (stopSync) {
      console.log(`${(reindex ? 'Reindex' : 'Block sync')} was stopped prematurely`);
      exit(1);
    } else {
      // update blockchain_last_updated value
      db.update_last_updated_stats(settings.coin.name, { blockchain_last_updated: Math.floor(new Date() / 1000) }, function(cb) {
        // fix data from orphaned blocks
        update_orphans(stats.orphan_index, stats.orphan_current, count, settings.sync.update_timeout, function() {
          // check if the script stopped prematurely
          if (stopSync) {
            console.log(`${(reindex ? 'Reindex' : 'Block sync')} was stopped prematurely`);
            exit(1);
          } else {
            db.update_richlist('received', function() {
              db.update_richlist('balance', function() {
                update_address_count(function() {
                  // update richlist_last_updated value
                  db.update_last_updated_stats(settings.coin.name, { richlist_last_updated: Math.floor(new Date() / 1000) }, function(cb) {                              
                    db.get_stats(settings.coin.name, function(nstats) {
                      // check for and update heavycoin data if applicable
                      update_heavy(settings.coin.name, count, 20, settings.blockchain_specific.heavycoin.enabled, function(heavy) {
                        // check for and update network history data if applicable
                        update_network_history(nstats.last, settings.network_history.enabled, function(network_hist) {
                          // always check for and remove the sync msg if exists
                          const historicalSettings = (settings.historical_collectors || {});

                          function finalize_block_sync_success() {
                            // always check for and remove the sync msg if exists
                            db.remove_sync_message();

                            console.log(`${(reindex ? 'Reindex' : 'Block sync')} complete (block: %s)`, nstats.last);
                            exit(0);
                          }

                          if (historicalSettings.enabled === true && (historicalSettings.network_security || {}).enabled === true) {
                            historicalCollectors.collect_network_security(nstats.last, function(secErr) {
                              if (secErr)
                                console.log('Historical network collector warning: ' + secErr.message);

                              historicalCollectors.collect_confirmation_policy(function(policyErr) {
                                if (policyErr)
                                  console.log('Historical confirmation policy warning: ' + policyErr.message);

                                finalize_block_sync_success();
                              });
                            });
                          } else
                            finalize_block_sync_success();
                        });
                      });
                    });
                  });
                });
              });
            });
          }
        });
      });
    }
  });
}

// loads the blocks with the fast sync and then continues with the normal sync, which adds the blocks that
// were created in the meantime and updates all data that depends on the blocks (orphans, richlist, network history..)
function fast_block_sync(reindex, stats) {
  // get the last synced block index value
  let last = (stats.last ? stats.last : 0);

  // get the total number of blocks
  let count = (stats.count ? stats.count : 0);

  // Check if the sync msg should be shown
  check_show_sync_message(count - last);

  fastSync.update_tx_db(settings.coin.name, last, count, stats.txes, function(err) {
    if (err) {
      console.log(`${settings.localization.ex_error}: Fast sync failed: ${err && err.stack ? err.stack : err}`);
      exit(1);
    } else if (stopSync) {
      // check if the script stopped prematurely
      console.log(`${(reindex ? 'Reindex' : 'Block sync')} was stopped prematurely`);
      exit(1);
    } else {
      db.update_db(settings.coin.name, function(nstats) {
        // check if stats returned properly
        if (nstats !== false) {
          // finish with the normal block sync
          block_sync(reindex, nstats);
        } else {
          // update_db threw an error so exit
          exit(1);
        }
      });
    }
  });
}

// same as db.update_db but first restores the data from before a fast sync batch that was interrupted (if there is one),
// which must be done before block data is read or changed
function update_db_for_block_data(cb) {
  fastSync.recover_interrupted_batch(settings.coin.name, function(err) {
    if (err) {
      console.log(err);
      return cb(false);
    } else
      db.update_db(settings.coin.name, cb);
  });
}

async function bulk_upsert_wallet_state(checkpoint_height, rows) {
  const batch_size = settings.sync.batch_size;
  let index = 0;

  while (index < rows.length) {
    const batch = rows.slice(index, index + batch_size);
    index += batch_size;

    const ops = batch.map((row) => {
      return {
        updateOne: {
          filter: {
            checkpoint_height: checkpoint_height,
            a_id: row._id
          },
          update: {
            $set: {
              checkpoint_height: checkpoint_height,
              a_id: row._id,
              address_sort: row.address_sort,
              tx_count: row.tx_count,
              deposited: row.deposited,
              balance: row.balance,
              withdrawn: row.withdrawn,
              sent: row.withdrawn,
              received: row.deposited,
              last_to_block: row.last_to_block,
              last_from_block: row.last_from_block
            }
          },
          upsert: true
        }
      };
    });

    if (ops.length > 0)
      await HistoryWalletState.bulkWrite(ops, { ordered: false });
  }
}

function find_next_checkpoint_candidates(start_height, tx_interval, cb) {
  let running_tx_since_checkpoint = 0;
  let running_tx_total = 0;
  let checkpoints = [];

  // if a checkpoint already exists, continue from its tx_total
  HistoryCheckpoint.findOne({}).sort({ height: -1 }).select('tx_total').lean().then((last_checkpoint) => {
    if (last_checkpoint != null && last_checkpoint.tx_total != null)
      running_tx_total = Number(last_checkpoint.tx_total);

    Tx.find({ blockindex: { $gt: start_height } }).select('blockindex').sort({ blockindex: 1 }).lean().cursor().on('data', function(tx) {
      running_tx_since_checkpoint++;
      running_tx_total++;

      if (running_tx_since_checkpoint >= tx_interval) {
        checkpoints.push({
          height: tx.blockindex,
          tx_total: running_tx_total
        });

        running_tx_since_checkpoint = 0;
      }
    }).on('end', function() {
      return cb(checkpoints);
    }).on('error', function(err) {
      console.log(err);
      return cb([]);
    });
  }).catch((err) => {
    console.log(err);
    return cb([]);
  });
}

function build_wallet_snapshot_for_height(height, cb) {
  AddressTx.aggregate([
    {
      $match: {
        blockindex: { $lte: Number(height) },
        a_id: { $nin: ['coinbase', 'hidden_address', 'unknown_address'] }
      }
    },
    {
      $group: {
        _id: '$a_id',
        tx_count: { $sum: 1 },
        deposited: {
          $sum: {
            $cond: [
              { $gt: ['$amount', 0] },
              '$amount',
              0
            ]
          }
        },
        balance: { $sum: '$amount' },
        withdrawn: {
          $sum: {
            $cond: [
              { $lt: ['$amount', 0] },
              { $abs: '$amount' },
              0
            ]
          }
        },
        last_to_block: {
          $max: {
            $cond: [
              { $gt: ['$amount', 0] },
              '$blockindex',
              0
            ]
          }
        },
        last_from_block: {
          $max: {
            $cond: [
              { $lt: ['$amount', 0] },
              '$blockindex',
              0
            ]
          }
        }
      }
    },
    {
      $addFields: {
        address_sort: { $toString: '$_id' }
      }
    }
  ], { allowDiskUse: true }).then((rows) => {
    return cb(rows || []);
  }).catch((err) => {
    console.log(err);
    return cb([]);
  });
}

function update_chain_snapshot_for_height(height, tx_total, cb) {
  Promise.all([
    DashboardBlockStats.findOne({ height: Number(height) }).select('height hash time difficulty').lean(),
    DashboardBlockStats.aggregate([
      { $match: { height: { $lte: Number(height) } } },
      { $group: { _id: null, total_reward: { $sum: '$block_reward' } } }
    ]),
    Tx.countDocuments({ blockindex: { $lte: Number(height) } })
  ]).then(([block_stats, reward_rows, tx_count]) => {
    const reward_total = (reward_rows != null && reward_rows.length > 0 ? Number(reward_rows[0].total_reward) : 0);

    HistoryChainState.updateOne({
      height: Number(height)
    }, {
      $set: {
        height: Number(height),
        tx_total: Number(tx_total),
        supply: (reward_total / 100000000),
        tx_count: Number(tx_count || 0),
        hash: (block_stats && block_stats.hash ? block_stats.hash : ''),
        time: (block_stats && block_stats.time ? Number(block_stats.time) : 0),
        difficulty: (block_stats && block_stats.difficulty ? Number(block_stats.difficulty) : 0),
        created_at: Math.floor(new Date() / 1000)
      }
    }, {
      upsert: true
    }).then(() => {
      return cb(true);
    }).catch((err) => {
      console.log(err);
      return cb(false);
    });
  }).catch((err) => {
    console.log(err);
    return cb(false);
  });
}

function build_history_checkpoints(tx_interval, cb) {
  HistoryCheckpoint.findOne({}).sort({ height: -1 }).select('height').lean().then((last_checkpoint) => {
    const start_height = (last_checkpoint && last_checkpoint.height ? Number(last_checkpoint.height) : 0);

    console.log('Building history checkpoints with tx interval = ' + tx_interval.toString());
    console.log('Starting from block height ' + start_height.toString());

    find_next_checkpoint_candidates(start_height, tx_interval, function(checkpoints) {
      if (checkpoints == null || checkpoints.length == 0) {
        console.log('No new checkpoints to build');
        return cb();
      }

      console.log('Found ' + checkpoints.length.toString() + ' checkpoint candidates');

      async.eachSeries(checkpoints, function(checkpoint, next_checkpoint) {
        // avoid duplicate work if a checkpoint already exists at this exact height
        HistoryCheckpoint.findOne({ height: checkpoint.height }).select('height').lean().then((exists) => {
          if (exists) {
            console.log('Skipping existing checkpoint at block ' + checkpoint.height.toString());
            return next_checkpoint();
          }

          console.log('Creating checkpoint at block ' + checkpoint.height.toString() + ' (tx_total=' + checkpoint.tx_total.toString() + ')');

          build_wallet_snapshot_for_height(checkpoint.height, function(rows) {
            bulk_upsert_wallet_state(checkpoint.height, rows).then(() => {
              update_chain_snapshot_for_height(checkpoint.height, checkpoint.tx_total, function(chain_ok) {
                if (!chain_ok)
                  console.log('Warning: failed to save chain state for checkpoint ' + checkpoint.height.toString());

                HistoryCheckpoint.updateOne({
                  height: checkpoint.height
                }, {
                  $set: {
                    height: checkpoint.height,
                    tx_total: checkpoint.tx_total,
                    tx_interval: tx_interval,
                    wallet_count: rows.length,
                    created_at: Math.floor(new Date() / 1000)
                  }
                }, {
                  upsert: true
                }).then(() => {
                  console.log('Checkpoint created for block ' + checkpoint.height.toString() + ' with ' + rows.length.toString() + ' wallets');
                  return next_checkpoint();
                }).catch((err) => {
                  console.log(err);
                  return next_checkpoint();
                });
              });
            }).catch((err) => {
              console.log(err);
              return next_checkpoint();
            });
          });
        }).catch((err) => {
          console.log(err);
          return next_checkpoint();
        });
      }, function() {
        console.log('Checkpoint build complete');
        return cb();
      });
    });
  }).catch((err) => {
    console.log(err);
    return cb();
  });
}

function process_peer_object(peerList, peer) {
  // NOTE: 'A' (addnodes) and 'O' (onetry) table_types were removed here - the Add Nodes tab on
  // the network page now sources its candidate list from the network crawler (see
  // lib/network_crawler.js / models/network_node_statistics.js) instead of from whatever this
  // wallet happens to be connected to. Only 'C' (connections) peer records are still collected here.
  const table_types = [
    {
      table_type: 'C',
      enabled: settings.network_page.connections_table.enabled,
      port_filter: settings.network_page.connections_table.port_filter,
      hide_protocols: settings.network_page.connections_table.hide_protocols
    }
  ];
  let newPeers = [];

  // loop through the table types
  table_types.forEach(function (table_type) {
    // check if this table type is enabled
    if (table_type.enabled) {
      const normalized_port_filter = (parseInt(table_type.port_filter) || -1);
      let add_peer = true;

      // filter out this peer in the following scenarios:
      // 1) if the peers port is not included in the port_filter setting
      // 2) if the port column/field should be hidden based on the port_filter
      //    setting and the peer has connected more than once on different ports
      // 3) if the peers protocol is included in the hide_protocols setting
      if (
        (
          normalized_port_filter > 0 &&
          normalized_port_filter != (parseInt(peer.port) || -1)
        ) ||
        (
          normalized_port_filter == -1 &&
          peerList.some(item => item.address == peer.address && item.table_type == table_type.table_type)
        ) ||
        table_type.hide_protocols.indexOf(parseInt(peer.protocol) || -1) > -1
      )
        add_peer = false;

      // check if the peer should be added to the array
      if (add_peer) {
        // add peer to the array
        newPeers.push({...peer});

        // set the correct table type
        newPeers[newPeers.length - 1].table_type = table_type.table_type;
      }
    }
  });

  return newPeers;
}

function bulkUpsertPeers(peerList, cb) {
  const batch_size = settings.sync.batch_size;
  let index = 0;

  // check if there are any peers
  if (!Array.isArray(peerList) || peerList.length === 0) {
    // finish without doing anything because there are no peers
    return cb();
  }

  function processNextBatch() {
    // check if all records were saved
    if (index >= peerList.length) {
      // all records were saved
      return cb();
    }

    // get the next batch of peers
    const batch = peerList.slice(index, index + batch_size);

    // build bulkWrite operations to updateOne per document
    const operations = batch.map(doc => ({
      updateOne: {
        filter: {
          address:    doc.address,
          port:       doc.port,
          protocol:   doc.protocol,
          table_type: doc.table_type,
          ipv6:       doc.ipv6
        },
        update: {
          // overwrite all fields from `doc`
          $set: doc,
          // reset createdAt to now (server time) on both insert and update
          $currentDate: { createdAt: true }
        },
        upsert: true     // insert if no match
      }
    }));

    // increment the index by the batch size
    index += batch_size;

    try {
      // asynchronously write data to the peers collection
      Peers.bulkWrite(
        operations,
        {
          ordered: false,
          writeConcern: {
            w: settings.sync.wait_for_bulk_database_save ? 1 : 0
          }
        }
      )
      .then((result) => {
        // process the next batch of records
        processNextBatch();
      }).catch((err) => {
        console.log(err);

        // process the next batch of records
        processNextBatch();
      });
    } catch(err) {
      console.log(err);

      // process the next batch of records
      processNextBatch();
    }
  }

  // start processing records
  processNextBatch();
}

function removeDuplicatePeers(cb) {
  // remove duplicate peers from the connections table_type
  // ('A'/'O' table_types are no longer written - see the note in process_peer_object above)
  removeDuplicatePeersByType('C', settings.network_page.connections_table.enabled, settings.network_page.connections_table.port_filter, function() {
    return cb();
  });
}

function removeDuplicatePeersByType(table_type, enabled, port_filter, cb) {
  const normalized_port_filter = (parseInt(port_filter) || -1);

  // check if this table_type is enabled and the port filter is set to -1 which indicates that duplicates should be removed
  if (enabled && normalized_port_filter == -1) {
    // find duplicate groups for this table_type
    Peers.aggregate([
      { $match: { table_type: table_type } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: {
            address: "$address",
            protocol: "$protocol",
            table_type: "$table_type"
          },
          ids: { $push: "$_id" },
          count: { $sum: 1 }
        }
      },
      { $match: { count: { $gt: 1 } } }
    ]).then((groups) => {
      if (!groups || !groups.length)
        return cb();

      // build delete ops: keep first id, delete the rest
      let ops = [];

      for (let i = 0; i < groups.length; i++) {
        const ids = groups[i].ids || [];
        const toDelete = ids.slice(1);

        for (var j = 0; j < toDelete.length; j++)
          ops.push({ deleteOne: { filter: { _id: toDelete[j] } } });
      }

      if (!ops.length)
        return cb();

      try {
        // do one bulkWrite for this type
        Peers.bulkWrite(ops, { ordered: false }).then((result) => {
          return cb();
        }).catch((err) => {
          console.log(err);
          return cb();
        });
      } catch(err) {
        console.log(err);
        return cb();
      }
    }).catch((err) => {
      console.log(err);
      return cb();
    });
  } else
    return cb();
}

function update_address_count(cb) {
  // check if the address count should be found
  if (settings.richlist_page.wealth_distribution.show_address_count) {
    // get the count of all addresses used in transactions
    Address.find({}).countDocuments().then((count) => {
      console.log(`Found ${count} addresses`);

      Stats.updateOne({coin: settings.coin.name}, {
        address_count: count
      }).then(() => {
        return cb();
      }).catch((err) => {
        console.log(err);
        return cb();
      });
    }).catch((err) => {
      console.log(err);
      return cb();
    });
  } else
    return cb();
}

// check options
if (process.argv[2] == null || process.argv[2] == 'index' || process.argv[2] == 'update' || process.argv[2] == 'checkpoint') {
  if (process.argv[2] == 'checkpoint') {
    mode = 'checkpoint';

    if (!isNaN(process.argv[3]) && Number.isInteger(parseFloat(process.argv[3])) && parseInt(process.argv[3]) > 0)
      checkpoint_tx_interval = parseInt(process.argv[3]);
  }

  if (mode == 'checkpoint') {
    // already parsed above using `sync.js checkpoint [interval]`
  } else {
  mode = null;

  switch (process.argv[3]) {
    case undefined:
    case null:
    case 'update':
      mode = 'update';
      break;
    case 'check':
      mode = 'check';

      // check if the block start value was passed in and is an integer
      if (!isNaN(process.argv[4]) && Number.isInteger(parseFloat(process.argv[4]))) {
        // Check if the block start value is less than 1
        if (parseInt(process.argv[4]) < 1)
          block_start = 1;
        else
          block_start = parseInt(process.argv[4]);
      }

      break;
    case 'reindex':
      mode = 'reindex';
      break;
    case 'fastsync':
      mode = 'fastsync';
      break;
    case 'fastreindex':
      mode = 'fastreindex';
      break;
    case 'reindex-rich':
      mode = 'reindex-rich';
      break;
    case 'reindex-txcount':
      mode = 'reindex-txcount';
      break;
    case 'reindex-last':
      mode = 'reindex-last';
      break;
    case 'checkpoint':
      mode = 'checkpoint';

      if (!isNaN(process.argv[4]) && Number.isInteger(parseFloat(process.argv[4])) && parseInt(process.argv[4]) > 0)
        checkpoint_tx_interval = parseInt(process.argv[4]);

      break;
    default:
      usage();
  }
  }
} else if (process.argv[2] == 'peers' || process.argv[2] == 'masternodes')
  database = process.argv[2];
else if (process.argv[2] == 'market')
  database = `${process.argv[2]}s`;
else if (process.argv[2] == 'market-history' || process.argv[2] == 'historical-market') {
  mode = 'historical-market';
  database = 'historical';
} else if (process.argv[2] == 'historical-network') {
  mode = 'historical-network';
  database = 'historical';
} else if (process.argv[2] == 'network-crawl') {
  mode = 'network-crawl';
  database = 'network-crawl';
} else if (process.argv[2] == 'network-crawl-full') {
  mode = 'network-crawl-full';
  database = 'network-crawl-full';
} else if (process.argv[2] == 'network-crawl-seed') {
  mode = 'network-crawl-seed';
  // own lock key (distinct from 'network-crawl') so the frequent, cheap seed-only cadence never
  // blocks on / gets blocked by the much longer-running light or full crawl cycles
  database = 'network-crawl-seed';
}
else
  usage();

// check if this sync option is already running/locked
if (lib.is_locked([database]) == false) {
  // create a new sync lock before checking the rest of the locks to minimize problems with running scripts at the same time
  if (lib.create_lock(database) !== true) {
    console.log(`Error: Unable to create ${database} lock`);
    process.exit(1);
  }
  // ensure the lock will be deleted on exit
  lockCreated = true;
  // check the backup, restore and delete locks since those functions would be problematic when updating data
  if (lib.is_locked(['backup', 'restore', 'delete']) == false) {
    // all tests passed. OK to run sync
    console.log(`${settings.localization.script_launched }: ${process.pid}`);

    if (mode == 'update' || mode == 'fastsync') {
      switch (database) {
        case 'index':
          console.log(`${settings.localization.syncing_blocks}.. ${settings.localization.please_wait}..`);
          break;
        case 'peers':
          console.log(`${settings.localization.syncing_peers}.. ${settings.localization.please_wait}..`);
          break;
        case 'masternodes':
          console.log(`${settings.localization.syncing_masternodes}.. ${settings.localization.please_wait}..`);
          break;
        default: // markets
          console.log(`${settings.localization.syncing_markets}.. ${settings.localization.please_wait}..`);
          break;
      }
    }

    var dbString = 'mongodb://' + encodeURIComponent(settings.dbsettings.user);
    dbString = dbString + ':' + encodeURIComponent(settings.dbsettings.password);
    dbString = dbString + '@' + settings.dbsettings.address;
    dbString = dbString + ':' + settings.dbsettings.port;
    dbString = dbString + '/' + settings.dbsettings.database;

    mongoose.set('strictQuery', true);

    mongoose.connect(dbString).then(() => {
      if (mode == 'historical-market') {
        historicalCollectors.collect_all_configured_markets(function(err, result) {
          if (err)
            console.log('Historical market collector error: ' + err.message);
          else
            console.log('Historical market collector complete: ' + (result ? result.collected : 0).toString() + '/' + (result ? result.total : 0).toString() + ' pairs processed');

          historicalCollectors.record_coinpaprika_postponed(function() {
            exit(err ? 1 : 0);
          });
        });
      } else if (mode == 'historical-network') {
        db.get_stats(settings.coin.name, function(nstats) {
          if (!nstats || nstats.last == null) {
            console.log('Historical network collector error: unable to determine latest block height from stats');
            return exit(1);
          }

          historicalCollectors.collect_network_security(nstats.last, function(secErr) {
            if (secErr)
              console.log('Historical network collector warning: ' + secErr.message);

            historicalCollectors.collect_confirmation_policy(function(policyErr) {
              if (policyErr)
                console.log('Historical confirmation policy warning: ' + policyErr.message);

              exit((secErr || policyErr) ? 1 : 0);
            });
          });
        });
      } else if (mode == 'network-crawl') {
        networkCrawler.run_crawl(function(err, summary) {
          if (err)
            console.log('Network crawl error: ' + (err.message || err));
          else
            console.log('Network crawl complete: ' + JSON.stringify(summary));

          exit(err ? 1 : 0);
        });
      } else if (mode == 'network-crawl-full') {
        networkCrawler.run_full_rescan(function(err, summary) {
          if (err)
            console.log('Network full rescan error: ' + (err.message || err));
          else
            console.log('Network full rescan complete: ' + JSON.stringify(summary));

          exit(err ? 1 : 0);
        });
      } else if (mode == 'network-crawl-seed') {
        networkCrawler.run_seed_only(function(err, summary) {
          if (err)
            console.log('Network live-peer seed error: ' + (err.message || err));
          else
            console.log('Network live-peer seed complete: ' + JSON.stringify(summary));

          exit(err ? 1 : 0);
        });
      } else if (database == 'index') {
        db.check_stats(settings.coin.name, function(exists) {
          if (exists == false) {
            console.log('Run \'npm start\' to create database structures before running this script.');
            exit(1);
          } else {
            // determine which index mode to run
            if (mode == 'reindex' || mode == 'fastreindex') {
              const { execSync } = require('child_process');

              try {
                // delete the database
                execSync('node ./scripts/delete_database.js reindex', {stdio : 'inherit'});
              } catch (err) {
                // delete_database.js was not successful, so exit
                exit(1);
              }

              db.update_db(settings.coin.name, function(stats) {
                // check if stats returned properly
                if (stats !== false) {
                  // start the block sync
                  if (mode == 'fastreindex')
                    fast_block_sync(true, stats);
                  else
                    block_sync(true, stats);
                } else {
                  // update_db threw an error so exit
                  exit(1);
                }
              });
            } else if (mode == 'check') {
              update_db_for_block_data(function(stats) {
                // check if stats returned properly
                if (stats !== false) {
                  console.log(`${settings.localization.checking_blocks}.. ${settings.localization.please_wait}..`);

                  blkSync.update_tx_db(settings.coin.name, block_start, stats.count, stats.txes, settings.sync.check_timeout, 1, function() {
                    // check if the script stopped prematurely
                    if (stopSync) {
                      console.log('Block check was stopped prematurely');
                      exit(1);
                    } else {
                      db.get_stats(settings.coin.name, function(nstats) {
                        console.log('Block check complete (block: %s)', nstats.last);
                        exit(0);
                      });
                    }
                  });
                } else {
                  // update_db threw an error so exit
                  exit(1);
                }
              });
            } else if (mode == 'update') {
              update_db_for_block_data(function(stats) {
                // check if stats returned properly
                if (stats !== false) {
                  // start the block sync
                  block_sync(false, stats);
                } else {
                  // update_db threw an error so exit
                  exit(1);
                }
              });
            } else if (mode == 'fastsync') {
              update_db_for_block_data(function(stats) {
                // check if stats returned properly
                if (stats !== false) {
                  // start the fast block sync
                  fast_block_sync(false, stats);
                } else {
                  // update_db threw an error so exit
                  exit(1);
                }
              });
            } else if (mode == 'reindex-rich') {
              update_db_for_block_data(function(stats) {
                // check if stats returned properly
                if (stats !== false) {
                  console.log('Check richlist');

                  db.check_richlist(settings.coin.name, function(exists) {
                    if (exists)
                      console.log('Richlist entry found, deleting now..');

                    db.delete_richlist(settings.coin.name, function(deleted) {
                      if (deleted)
                        console.log('Richlist entry deleted');

                      db.create_richlist(settings.coin.name, false, function() {
                        console.log('Richlist created');

                        db.update_richlist('received', function() {
                          console.log('Richlist updated received');

                          db.update_richlist('balance', function() {
                            update_address_count(function() {
                              // update richlist_last_updated value
                              db.update_last_updated_stats(settings.coin.name, { richlist_last_updated: Math.floor(new Date() / 1000) }, function(cb) {
                                console.log('Richlist update complete');
                                exit(0);
                              });
                            });
                          });
                        });
                      });
                    });
                  });
                } else {
                  // update_db threw an error so exit
                  exit(1);
                }
              });
            } else if (mode == 'reindex-txcount') {
              update_db_for_block_data(function(stats) {
                // check if stats returned properly
                if (stats !== false) {
                  console.log(`${settings.localization.calculating_tx_count}.. ${settings.localization.please_wait}..`);

                  // Resetting the transaction counter requires a single lookup on the txes collection to find all txes that have a positive or zero total and 1 or more vout
                  Tx.find({'total': {$gte: 0}, 'vout': { $gte: { $size: 1 }}}).countDocuments().then((count) => {
                    console.log('Found tx count: ' + count.toString());
                    Stats.updateOne({coin: settings.coin.name}, {
                      txes: count
                    }).then(() => {
                      console.log('Tx count update complete');
                      exit(0);
                    }).catch((err) => {
                      console.log(err);
                      exit(1);
                    });
                  }).catch((err) => {
                    console.log(err);
                    exit(1);
                  });
                } else {
                  // update_db threw an error so exit
                  exit(1);
                }
              });
            } else if (mode == 'reindex-last') {
              update_db_for_block_data(function(stats) {
                // check if stats returned properly
                if (stats !== false) {
                  console.log(`${settings.localization.finding_last_blockindex}.. ${settings.localization.please_wait}..`);

                  // Resetting the last blockindex counter requires a single lookup on the txes collection to find the last indexed blockindex
                  Tx.find({}, {blockindex:1, _id:0}).sort({blockindex: -1}).limit(1).exec().then((tx) => {
                    // check if any blocks exists
                    if (tx == null || tx.length == 0) {
                      console.log('No blocks found. setting last blockindex to 0.');

                      Stats.updateOne({coin: settings.coin.name}, {
                        last: 0
                      }).then(() => {
                        console.log('Last blockindex update complete');
                        exit(0);
                      }).catch((err) => {
                        console.log(err);
                        exit(1);
                      });
                    } else {
                      console.log('Found last blockindex: ' + tx[0].blockindex.toString());

                      Stats.updateOne({coin: settings.coin.name}, {
                        last: tx[0].blockindex
                      }).then(() => {
                        console.log('Last blockindex update complete');
                        exit(0);
                      }).catch((err) => {
                        console.log(err);
                        exit(1);
                      });
                    }
                  }).catch((err) => {
                    console.log(err);
                    exit(1);
                  });
                } else {
                  // update_db threw an error so exit
                  exit(1);
                }
              });
            } else if (mode == 'checkpoint') {
              update_db_for_block_data(function(stats) {
                if (stats !== false) {
                  build_history_checkpoints(checkpoint_tx_interval, function() {
                    exit(0);
                  });
                } else {
                  exit(1);
                }
              });
            }
          }
        });
      } else if (database == 'peers') {
        // get peer data from the getpeerinfo wallet cmd
        lib.get_peerinfo(function(body) {
          // add self-peer
          lib.get_networkinfo(function(info) {
            // NOTE: every "skip" case below must only leave selfbody unset and fall through to the
            // normal peer processing - returning early from this callback would never reach exit(),
            // leaving the script idling forever on its open db connections while holding the peers
            // lock (this happened when the job started while the wallet was still loading after a
            // reboot and getnetworkinfo had no usable data yet)
            let selfbody = null;

            // a failed getpeerinfo call (e.g. rpc error object while the wallet is still warming up)
            // is treated the same as no peer data at all
            if (!Array.isArray(body))
              body = null;

            try {
              if (!info || !info.localaddresses || !info.connections) {
                console.log("Skipping self-peer: insufficient networkinfo");
              } else {
                // Find a valid public IPv4 address (exclude private ranges)
                const publicAddr = info.localaddresses.find(addr =>
                  addr.address &&
                  /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(addr.address) &&
                  !addr.address.startsWith("10.") &&
                  !addr.address.startsWith("192.168.") &&
                  !addr.address.startsWith("172.")
                );

                if (!publicAddr) {
                  console.log("Skipping self-peer: no public IP address");
                } else if (info.connections_in < 1) {
                  // Check for inbound connections (means P2P port reachable)
                  console.log("Skipping self-peer: no inbound connections");
                } else {
                  const address = publicAddr.address;
                  const port = publicAddr.port || settings.port || 9555;

                  selfbody = {
                    id: -1,
                    addr: address + ':' + port,
                    version: info.protocolversion,
                    subver: info.subversion,
                    connection_type: 'self',
                    inbound: false,
                  };
                }
              }
            } catch(e) {
              console.log("Self-peer error:", e);
            }

            if (selfbody != null) {
              if (body == null) {
                body = [selfbody];
              } else {
                body.push(selfbody);
              }
            }

            // check if data was returned
            if (body != null) {
              let peerList = [];

              // start an async loop to process the peer data
              async.timesSeries(body.length, function(i, loop) {

                // flag for inbound-only peer
                let is_inbound = body[i].inbound;

                let address = body[i].addr;
                let port = null;

                // check if the port number is included in the peer address data
                if (occurrences(address, ':') == 1 || occurrences(address, ']:') == 1) {
                  // separate the port # from the IP address
                  address = address.substring(0, address.lastIndexOf(':')).replace('[', '').replace(']', '');
                  port = body[i].addr.substring(body[i].addr.lastIndexOf(':') + 1);
                }

                // check if this an IPv6 address
                if (address.indexOf(']') > -1) {
                  // remove [] characters from IPv6 addresses
                  address = address.replace('[', '').replace(']', '');
                }

                isPeerReachable(address).then(is_open => {

                  if (!is_open){
                    console.log('Ignoring unreachable peer %s%s [%s/%s]', address, (port == null || port == '' ? '' : ':' + port.toString()), (i + 1).toString(), body.length.toString());
                    return loop();
                  }

                  // try to find this peer in the local database from the last peer sync
                  db.find_peer(address, port, function(peer) {
                    // check if the peer was found in the local database with a resolved country
                    // (peers saved while the geolocation lookup failed are looked up again)
                    if (peer && peer.country != null && peer.country != '' && peer.country != 'Unknown') {
                      // process the existing peer to refresh the data
                      const newPeers = process_peer_object(peerList, {
                        address: address,
                        port: port,
                        protocol: body[i].version,
                        version: body[i].subver.replace('/', '').replace('/', ''),
                        country: peer.country,
                        country_code: peer.country_code,
                        ipv6: (address && address.length > 15),
                        lastseen: Math.floor(new Date()),
                      });
  
                      // check if any peers should be saved
                      if (newPeers != null && newPeers.length > 0) {
                        // add peers to peer array
                        peerList = peerList.concat(newPeers);
                        console.log('Update existing peer %s%s [%s/%s]', address, (port == null || port == '' ? '' : ':' + port.toString()), (i + 1).toString(), body.length.toString());
                      } else
                        console.log('Skip peer %s%s [%s/%s]', address, (port == null || port == '' ? '' : ':' + port.toString()), (i + 1).toString(), body.length.toString());
  
                      // check if the script is stopping
                      if (stopSync) {
                        // stop the loop
                        loop({});
                      } else {
                        // move to next peer
                        loop();
                      }
                    } else {
                      // this peer does not exist in the local database from last peer sync
                      // process the peer object
                      const newPeers = process_peer_object(peerList, {
                        address: address,
                        port: port,
                        protocol: body[i].version,
                        version: body[i].subver.replace('/', '').replace('/', ''),
                        ipv6: (address && address.length > 15),
                        lastseen: Math.floor(new Date()),
                      });
                    
                      // check if any peers should be saved
                      if (newPeers != null && newPeers.length) {
                        // set up the rate limit library to limit how fast external api calls are made
                        const rateLimitLib = require('../lib/ratelimit');
                        const rateLimit = new rateLimitLib.RateLimit(1, settings.sync.rate_limit.peer_sync_rate_limit, false);
  
                        // wait before running the external geo location api call below
                        rateLimit.schedule(function() {
                          // call an external geo location api to determine which country the current peer is from
                          lib.get_geo_location(address, function(error, geo) {
                            // check if an error was returned
                            if (error) {
                              console.log(`Warning: geolocation lookup failed for ${address}: ${error.message || error}`);

                              // preserve peer even when geolocation provider is unavailable
                              newPeers.forEach(function (newPeer) {
                                newPeer.country = 'Unknown';
                                newPeer.country_code = 'unknown';
                              });

                              // add peers to peer array
                              peerList = peerList.concat(newPeers);
                              console.log('Add new peer %s%s [%s/%s] (geo fallback)', address, (port == null || port == '' ? '' : ':' + port.toString()), (i + 1).toString(), body.length.toString());

                              // check if the script is stopping
                              if (stopSync) {
                                // stop the loop
                                loop({});
                              } else {
                                // move to next peer
                                loop();
                              }
                            } else if (geo == null || typeof geo != 'object') {
                              console.log(`Warning: geolocation api returned unexpected results for ip address ${address}`);

                              // preserve peer even when geolocation provider returns unexpected payload
                              newPeers.forEach(function (newPeer) {
                                newPeer.country = 'Unknown';
                                newPeer.country_code = 'unknown';
                              });

                              // add peers to peer array
                              peerList = peerList.concat(newPeers);
                              console.log('Add new peer %s%s [%s/%s] (geo fallback)', address, (port == null || port == '' ? '' : ':' + port.toString()), (i + 1).toString(), body.length.toString());

                              // check if the script is stopping
                              if (stopSync) {
                                // stop the loop
                                loop({});
                              } else {
                                // move to next peer
                                loop();
                              }
                            } else {
                               // add the geolocation data to the new peer record(s)
                              newPeers.forEach(function (newPeer) {
                                newPeer.country = geo.country_name;
                                newPeer.country_code = geo.country_code;
                              });
                             
                              // add peers to peer array
                              peerList = peerList.concat(newPeers);
                              console.log('Add new peer %s%s [%s/%s]', address, (port == null || port == '' ? '' : ':' + port.toString()), (i + 1).toString(), body.length.toString());
 
                              // check if the script is stopping
                              if (stopSync) {
                                // stop the loop
                                loop({});
                              } else {
                                // move to next peer
                                loop();
                              }
                            }
                          });
                        });
                      } else {
                        console.log('Skip peer %s%s [%s/%s]', address, (port == null || port == '' ? '' : ':' + port.toString()), (i + 1).toString(), body.length.toString());
  
                        // check if the script is stopping
                        if (stopSync) {
                          // stop the loop
                          loop({});
                        } else {
                          // move to next peer
                          loop();
                        }
                      }
                    }
                  });
                });
              }, function() {
                // save the sorted list of peers to the local database
                bulkUpsertPeers(peerList, function() {
                  // remove duplicates if necessary
                  removeDuplicatePeers(function() {
                    // update network_last_updated value
                    db.update_last_updated_stats(settings.coin.name, { network_last_updated: Math.floor(new Date() / 1000) }, function(cb) {
                      // check if the script stopped prematurely
                      if (stopSync) {
                        console.log('Peer sync was stopped prematurely');
                        exit(1);
                      } else {
                        console.log('Peer sync complete');
                        exit(0);
                      }
                    });
                  });
                });
              });
            } else {
              console.log('No peers found');
              exit(2);
            }

          });
        });
      } else if (database == 'masternodes') {
        lib.get_masternodelist(function(body) {
          if (body != null) {
            let isObject = false;
            let objectKeys = null;

            // check if the masternode data is an array or an object
            if (body.length == null) {
              // process data as an object
              objectKeys = Object.keys(body);
              isObject = true;
            }

            async.timesSeries((isObject ? objectKeys : body).length, function(i, loop) {
              db.save_masternode((isObject ? body[objectKeys[i]] : body[i]), (isObject ? objectKeys[i] : null), function(success) {
                if (success) {
                  // check if the script is stopping
                  if (stopSync) {
                    // stop the loop
                    loop({});
                  } else {
                    // move to next masternode
                    loop();
                  }
                } else {
                  console.log('Error: Cannot save masternode %s.', (isObject ? (body[objectKeys[i]].payee ? body[objectKeys[i]].payee : 'UNKNOWN') : (body[i].addr ? body[i].addr : 'UNKNOWN')));
                  exit(1);
                }
              });
            }, function() {
              db.remove_old_masternodes(function() {
                db.update_last_updated_stats(settings.coin.name, { masternodes_last_updated: Math.floor(new Date() / 1000) }, function(update_success) {
                  // check if the script stopped prematurely
                  if (stopSync) {
                    console.log('Masternode sync was stopped prematurely');
                    exit(1);
                  } else {
                    console.log('Masternode sync complete');
                    exit(0);
                  }
                });
              });
            });
          } else {
            console.log('No masternodes found');
            exit(2);
          }
        });
      } else {
        // start market sync
        // check if market feature is enabled or the market_price option is set to COINGECKO
        if (settings.markets_page.enabled == true || settings.markets_page.market_price == 'COINGECKO') {
          var total_pairs = 0;
          var exchanges = Object.keys(settings.markets_page.exchanges);

          // loop through all exchanges to determine how many trading pairs must be updated
          exchanges.forEach(function(key, index, map) {
            // check if market is enabled via settings
            if (settings.markets_page.enabled == true && settings.markets_page.exchanges[key].enabled == true) {
              // check if market is installed/supported
              if (db.fs.existsSync('./lib/markets/' + key + '.js')) {
                // add trading pairs to total
                total_pairs += settings.markets_page.exchanges[key].trading_pairs.length;

                // loop through all trading pairs for this market
                for (var i = 0; i < settings.markets_page.exchanges[key].trading_pairs.length; i++) {
                  // ensure trading pair setting is always uppercase
                  settings.markets_page.exchanges[key].trading_pairs[i] = settings.markets_page.exchanges[key].trading_pairs[i].toUpperCase();
                }
              }
            }
          });

          // check if there are any trading pairs to update
          if (total_pairs > 0) {
            let market_array = [];

            // initialize the rate limiter to wait 2 seconds between requests to prevent abusing external apis
            var rateLimitLib = require('../lib/ratelimit');
            var rateLimit = new rateLimitLib.RateLimit(1, 2000, false);
            var complete = 0;

            // loop through and test all exchanges defined in the settings.json file
            exchanges.forEach(function(key, index, map) {
              // check if market is enabled via settings
              if (settings.markets_page.exchanges[key].enabled == true) {
                // check if market is installed/supported
                if (db.fs.existsSync('./lib/markets/' + key + '.js')) {
                  // loop through all trading pairs
                  settings.markets_page.exchanges[key].trading_pairs.forEach(function(pair_key, pair_index, pair_map) {
                    // split the pair data
                    var split_pair = pair_key.split('/');
                    // check if this is a valid trading pair
                    if (split_pair.length == 2) {
                      // lookup the exchange in the market collection
                      db.check_market(key, split_pair[0], split_pair[1], function(mkt, exists) {
                        // check if exchange trading pair exists in the market collection
                        if (exists) {
                          // automatically pause for 2 seconds in between requests
                          rateLimit.schedule(function() {
                            // update market data
                            db.update_markets_db(key, split_pair[0], split_pair[1], function(err, last_price) {
                              if (!err) {
                                console.log('%s[%s]: Market data updated successfully', key, pair_key);

                                // only add to the market_array if market data is being averaged
                                if (settings.markets_page.market_price == 'AVERAGE') {
                                  // check if the currency already exists in the market array
                                  const index = market_array.findIndex(item => item.currency.toUpperCase() == split_pair[1].toUpperCase());

                                  if (index != -1) {
                                    // update running sum/count and maintain arithmetic mean
                                    market_array[index].sum_price += Number(last_price || 0);
                                    market_array[index].sample_count += 1;
                                    market_array[index].last_price = (market_array[index].sum_price / market_array[index].sample_count);
                                  } else {
                                    // add new object to the array
                                    market_array.push({
                                      currency: split_pair[1],
                                      last_price: Number(last_price || 0),
                                      sum_price: Number(last_price || 0),
                                      sample_count: 1
                                    });
                                  }
                                }
                              } else
                                console.log('%s[%s] Error: %s', key, pair_key, err);

                              complete++;

                              if (complete == total_pairs || stopSync)
                                get_market_price(market_array);
                            });
                          });
                        } else {
                          console.log('%s[%s] Error: Market not found in local database. Please restart the explorer', key, pair_key);
                          complete++;

                          if (complete == total_pairs || stopSync)
                            get_market_price(market_array);
                        }
                      });
                    } else {
                      // market pair not formatted correctly
                      console.log('%s market pair is invalid', pair_key);
                      complete++;

                      if (complete == total_pairs || stopSync)
                        get_market_price(market_array);
                    }
                  });
                } else {
                  // market not installed
                  console.log('%s market not installed', key);
                  complete++;

                  if (complete == total_pairs || stopSync)
                    get_market_price(market_array);
                }
              }
            });
          } else if (settings.markets_page.market_price == 'COINGECKO' || settings.markets_page.market_price == 'COINPAPRIKA')
            get_market_price([]);
          else {
            // no market trading pairs are enabled
            console.log('Error: No market trading pairs are enabled in settings');
            exit(1);
          }
        } else {
          // market page is not enabled
          console.log('Error: Market feature is disabled in settings');
          exit(1);
        }
      }
    }).catch((err) => {
      console.log('Error: Unable to connect to database: %s', err);
      exit(1);
    });
  } else {
    // another script process is currently running
    console.log("Sync aborted");
    exit(2);
  }
} else {
  // sync process is already running
  console.log("Sync aborted");
  exit(2);
}
