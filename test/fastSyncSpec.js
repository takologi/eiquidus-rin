describe('fast block sync', function() {
  var lib = require('../lib/explorer');
  var fastSync = require('../lib/fast_block_sync');
  var data = require('./testData.js');

  function make_tx(txid, vout) {
    return { txid: txid, vout: vout };
  }

  describe('output cache', function() {
    it('should return an output only once', function() {
      var cache = fastSync.create_output_cache(100);
      var tx = make_tx('aa', [
        { n: 0, value: 1.5, scriptPubKey: { type: 'pubkeyhash', addresses: ['addr0'] } },
        { n: 1, value: 2.5, scriptPubKey: { type: 'witness_v0_keyhash', address: 'addr1' } }
      ]);

      cache.add(tx.txid, cache.get_compact_outputs(tx));

      expect(cache.count()).toEqual(2);
      expect(cache.has('aa', 1)).toBe(true);
      expect(cache.take('aa', 1)).toEqual({ n: 1, value: 2.5, scriptPubKey: { type: 'witness_v0_keyhash', address: 'addr1' } });
      expect(cache.has('aa', 1)).toBe(false);
      expect(cache.take('aa', 1)).toBeNull();
      expect(cache.take('aa', 0).scriptPubKey.addresses).toEqual(['addr0']);
      expect(cache.count()).toEqual(0);
      expect(cache.take('bb', 0)).toBeNull();
    });

    it('should not keep data outputs and should keep the asm value of outputs without an address', function() {
      var cache = fastSync.create_output_cache(100);
      var tx = make_tx('aa', [
        { n: 0, value: 0, scriptPubKey: { type: 'nulldata', asm: 'OP_RETURN 00' } },
        { n: 1, value: 50, scriptPubKey: { type: 'pubkey', asm: '02abcd OP_CHECKSIG' } }
      ]);

      cache.add(tx.txid, cache.get_compact_outputs(tx));

      expect(cache.count()).toEqual(1);
      expect(cache.has('aa', 0)).toBe(false);
      expect(cache.take('aa', 1).scriptPubKey.asm).toEqual('02abcd OP_CHECKSIG');
    });

    it('should not be affected by later changes to the address list of the tx', function() {
      var cache = fastSync.create_output_cache(100);
      var tx = make_tx('aa', [{ n: 0, value: 1, scriptPubKey: { type: 'pubkeyhash', addresses: ['addr0'] } }]);
      var outputs = cache.get_compact_outputs(tx);

      tx.vout[0].scriptPubKey.addresses[0] = 'changed';
      cache.add(tx.txid, outputs);

      expect(cache.take('aa', 0).scriptPubKey.addresses).toEqual(['addr0']);
    });

    it('should forget the oldest outputs when the limit is reached', function() {
      var cache = fastSync.create_output_cache(10);

      for (var i = 0; i < 11; i++) {
        var tx = make_tx('tx' + i, [{ n: 0, value: 1, scriptPubKey: { type: 'pubkeyhash', addresses: ['addr' + i] } }]);

        cache.add(tx.txid, cache.get_compact_outputs(tx));
      }

      expect(cache.count()).toEqual(9);
      expect(cache.has('tx0', 0)).toBe(false);
      expect(cache.has('tx1', 0)).toBe(false);
      expect(cache.has('tx2', 0)).toBe(true);
      expect(cache.has('tx10', 0)).toBe(true);
    });
  });

  describe('previous tx source', function() {
    afterEach(function() {
      lib.set_previous_tx_source(null);
    });

    it('should be used by prepare_vin instead of an rpc cmd', function(done) {
      var tx = data.txA();
      var requested = [];

      lib.set_previous_tx_source(function(input, cb) {
        requested.push(input.txid + ':' + input.vout);

        return cb({ vout: [{ n: input.vout, value: 12.5, scriptPubKey: { type: 'pubkeyhash', addresses: ['sender_address'] } }] });
      });

      lib.prepare_vin(tx, function(prepared) {
        expect(requested).toEqual([tx.vin[0].txid + ':' + tx.vin[0].vout]);
        expect(prepared).toEqual([{ addresses: 'sender_address', amount: 1250000000 }]);
        done();
      });
    });
  });
});
