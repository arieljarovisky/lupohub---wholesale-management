import assert from 'assert';
import { saleFeeOfLine, sellerShippingCost, totalWithEstimate } from '../utils/mlChargesMath';

assert.equal(saleFeeOfLine({ sale_fee: 1500.5, quantity: 2 }), 3001);
assert.equal(saleFeeOfLine({ sale_fee: 0, quantity: 2 }), 0);
assert.equal(saleFeeOfLine({ quantity: 2 }), null);
assert.equal(sellerShippingCost({ senders: [{ cost: 5000 }, { cost: 200 }] }), 5200);
assert.equal(sellerShippingCost({ senders: [{ cost: 0 }] }), 0);
assert.equal(sellerShippingCost({ message: 'not found' }), null);
assert.equal(totalWithEstimate([100, 300], 2), 800);
assert.equal(totalWithEstimate([], 5), 0);
console.log('mlCharges OK');
