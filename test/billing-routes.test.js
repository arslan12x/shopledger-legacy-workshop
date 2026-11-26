var assert = require('node:assert/strict');
var test = require('node:test');
var orderRoutes = require('../routes/orders');
var reportRoutes = require('../routes/reports');
var store = require('../lib/store');
var invoice = require('../lib/invoice');

function post(router, path, body) {
  var layer = router.stack.find(function (entry) {
    return entry.route && entry.route.path === path && entry.route.methods.post;
  });
  var response = {
    statusCode: 200,
    status: function (code) {
      this.statusCode = code;
      return this;
    },
    json: function (payload) {
      this.body = payload;
    }
  };

  layer.handle_request({ method: 'POST', body: body }, response, function (err) {
    throw err || new Error('POST handler did not send a response for ' + path);
  });
  return response;
}

test('invoice matches the preview and saved order when checkout uses the HSN rate', function (t) {
  var db = {
    products: [{ id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 200, stock: 10, gstRate: 12 }],
    orders: [],
    nextOrderId: 1
  };
  t.mock.method(store, 'read', function () { return db; });
  var write = t.mock.method(store, 'write', function (savedDb) {
    assert.equal(savedDb, db);
  });
  var body = { items: [{ id: 1, qty: 2 }], coupon: ' flat50 ' };

  var preview = post(reportRoutes, '/pricing/preview', body);
  var checkout = post(orderRoutes, '/orders', body);
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.couponStatus.code, 'FLAT50');
  assert.equal(preview.body.totals.lines[0].gstPercent, 5);
  assert.equal(checkout.statusCode, 201);
  assert.equal(write.mock.callCount(), 1);
  var order = db.orders[0];
  assert.deepEqual(checkout.body, order);
  assert.equal(order.coupon, 'FLAT50');
  assert.equal(Object.hasOwn(order.items[0], 'gstRate'), false);

  var previewTotals = preview.body.totals;
  assert.deepEqual([previewTotals.subtotal, previewTotals.discount, previewTotals.tax, previewTotals.total],
    [400, 50, 17.5, 367.5]);
  assert.deepEqual([order.subtotal, order.discount, order.tax, order.total], [400, 50, 17.5, 367.5]);

  var figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.rows[0].gstPercent, 5);
  assert.equal(figures.rows[0].lineTax, 17.5);
  assert.deepEqual([figures.discount, figures.tax, figures.cgst, figures.sgst, figures.total],
    [50, 17.5, 8.75, 8.75, 367.5]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});
