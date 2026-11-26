var assert = require('node:assert/strict');
var test = require('node:test');
var invoice = require('../lib/invoice');
var orders = require('../lib/orders');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');

function placeMixedSlabOrder(db) {
  // Use the same line fields and totals that the order route passes to orders.add.
  var items = [
    { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 500, qty: 2 },
    { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', price: 1000, qty: 1 }
  ];
  var coupon = 'SAVE10';
  var totals = pricing.computeTotals(items, coupon);
  var order = orders.add(db, {
    date: '15/11/2021',
    items: items,
    coupon: coupon,
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total
  });
  return { order: order, totals: totals };
}

test('checkout caps SAVE10 and applies each HSN rate after the allocated discount', function () {
  var result = placeMixedSlabOrder({ nextOrderId: 1, orders: [] });
  var totals = result.totals;

  assert.deepEqual(totals.lines.map(function (line) {
    return [line.gstPercent, line.gross, line.discount, line.taxable, line.tax, line.net];
  }), [
    [5, 1000, 75, 925, 46.25, 971.25],
    [12, 1000, 75, 925, 111, 1036]
  ]);
  assert.equal(totals.taxable, 1850);
  assert.equal(totals.cgst, 78.63);
  assert.equal(totals.sgst, 78.62);
  assert.equal(result.order.subtotal, 2000);
  assert.equal(result.order.discount, 150);
  assert.equal(result.order.tax, 157.25);
  assert.equal(result.order.total, 2007.25);
});

test('invoice matches the billed amounts and per-line GST for a mixed-slab order with a capped coupon', function () {
  var result = placeMixedSlabOrder({ nextOrderId: 1, orders: [] });
  var order = result.order;
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([figures.subtotal, figures.discount, figures.tax, figures.total],
    [order.subtotal, order.discount, order.tax, order.total]);
  assert.deepEqual([figures.cgst, figures.sgst], [result.totals.cgst, result.totals.sgst]);
  assert.deepEqual(figures.rows.map(function (row) {
    return [row.hsn, row.gstPercent, row.line, row.lineTax];
  }), result.totals.lines.map(function (line) {
    return [line.hsn, line.gstPercent, line.gross, line.tax];
  }));
});

test('printed invoice shows the billed GST and total for a capped coupon', function () {
  var order = placeMixedSlabOrder({ nextOrderId: 1, orders: [] }).order;
  var html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\).*₹157\.25/);
  assert.match(html, /Coupon Discount \(SAVE10\).*₹150\.00/);
  assert.match(html, /Invoice Total.*₹2007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice and checkout both round GST per line', function () {
  var items = [
    { id: 1, name: 'First item', price: 1.10, qty: 1, gstRate: 5 },
    { id: 2, name: 'Second item', price: 1.10, qty: 1, gstRate: 5 }
  ];
  var billed = pricing.computeTotals(items, '');
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(billed.lines.map(function (line) { return line.tax; }), [0.06, 0.06]);
  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0.06, 0.06]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.12, 0.06, 0.06, 2.32]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [0.12, 0.06, 0.06, 2.32]);
});

test('reconciliation flags recorded total and tax differences and ignores cancelled orders', function () {
  var db = { nextOrderId: 1, orders: [] };
  var order = placeMixedSlabOrder(db).order;
  var totalOnly = Object.assign({}, order, { id: 2, total: 2006 });
  var taxOnly = Object.assign({}, order, { id: 3, tax: 157.24 });
  var cancelled = Object.assign({}, order, { id: 4, status: 'cancelled' });
  db.orders.push(totalOnly, taxOnly, cancelled);

  var reconciliation = reports.getGstReconciliation(db);
  assert.equal(reconciliation.totalChecked, 3);
  assert.equal(reconciliation.mismatchCount, 2);
  assert.equal(reconciliation.totalDelta, 1.25);
  assert.deepEqual(reconciliation.rows.map(function (row) {
    return [row.orderId, row.ledgerTax, row.invoiceTax, row.delta, row.matched];
  }), [
    [1, 157.25, 157.25, 0, true],
    [2, 157.25, 157.25, 1.25, false],
    [3, 157.24, 157.25, 0, false]
  ]);
  assert.match(invoice.render(totalOnly), /Accountant Reconciliation Notice:.*₹2007\.25.*₹2006\.00.*\+₹1\.25/);
  assert.doesNotMatch(invoice.render(taxOnly), /Accountant Reconciliation Notice/);
});

test('legacy invoice and checkout agree for a whole-percent GST rate without a coupon', function () {
  var items = [{ name: 'Ghee', price: 100, qty: 2, gstRate: 12 }];
  var billed = pricing.computeTotals(items, '');
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [24, 12, 12, 224]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [24, 12, 12, 224]);
  assert.equal(figures.rows[0].gstPercent, 12);
});

test('invoice uses decimal GST rates and honours zero-rated items', function () {
  var items = [
    { name: 'Rice', hsn: '1006', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Exempt item', price: 100, qty: 1, gstRate: 0 }
  ];
  var billed = pricing.computeTotals(items, '');
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(billed.lines.map(function (line) {
    return [line.gstPercent, line.tax];
  }), [[5, 5], [0, 0]]);
  assert.deepEqual(figures.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[5, 5], [0, 0]]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [5, 2.5, 2.5, 205]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [5, 2.5, 2.5, 205]);
});

test('invoice of an order with only items and coupon applies checkout coupon eligibility', function () {
  var cases = [
    { coupon: 'DIWALI20', price: 1000, billedTotal: 1180 },
    { coupon: 'FLAT50', price: 25, billedTotal: 29.5 }
  ];

  cases.forEach(function (example) {
    var items = [{ name: 'Tea', hsn: '0902', price: example.price, qty: 1 }];
    var billed = pricing.computeTotals(items, example.coupon);
    var figures = invoice.computeInvoiceFigures({ items: items, coupon: example.coupon });

    assert.equal(billed.discount, 0, example.coupon);
    assert.equal(billed.total, example.billedTotal, example.coupon);
    assert.equal(figures.discount, 0, example.coupon);
    assert.equal(figures.total, example.billedTotal, example.coupon);
  });
});

test('CURRENT BEHAVIOUR: independently rounded line discounts can exceed the cart discount', function () {
  var items = [
    { name: 'First item', price: 0.1, qty: 1, gstRate: 18 },
    { name: 'Second item', price: 0.1, qty: 1, gstRate: 18 }
  ];
  var totals = pricing.computeTotals(items, 'WELCOME');

  assert.deepEqual(totals.lines.map(function (line) {
    return [line.discount, line.taxable, line.tax, line.net];
  }), [[0.01, 0.09, 0.02, 0.11], [0.01, 0.09, 0.02, 0.11]]);
  assert.equal(totals.discount, 0.01);
  assert.equal(totals.taxable, 0.19);
  assert.equal(totals.tax, 0.04);
  assert.equal(totals.total, 0.23);
});
