-- Migration 001: Load a year of flat sales spreadsheet rows into staging.flat_sales.
-- This intentionally keeps unnormalized spreadsheet problems so later migrations
-- and compare_designs can demonstrate 1NF, 2NF, and 3NF fixes:
--   1. Multi-value cells (comma-separated products in one row) violate 1NF.
--   2. Repeated customer/product facts cause update anomalies (Ayesha Traders
--      appears with both 'Lahore' and 'Karachi'; SKU-101 has a typo on one row).
--   3. Catalog products with zero orders cannot exist without faking an order.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id INTEGER NOT NULL,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_codes TEXT NOT NULL,
  product_names TEXT NOT NULL,
  category_names TEXT NOT NULL,
  category_departments TEXT NOT NULL,
  catalog_prices_cents TEXT NOT NULL,
  unit_prices_cents TEXT NOT NULL,
  quantities TEXT NOT NULL,
  PRIMARY KEY (org_id, row_id)
);

INSERT INTO staging.flat_sales (
  row_id,
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city,
  product_codes,
  product_names,
  category_names,
  category_departments,
  catalog_prices_cents,
  unit_prices_cents,
  quantities
) VALUES
  (1,  'demo-org', 'ord-001', '2026-01-08', 'shipped',   'cust-001', 'Ayesha Traders',      'orders@ayeshatraders.pk',   'Lahore',     'SKU-101',           'Thermal Label Printer',                         'Hardware',  'POS & Fulfillment',                 '12000',        '12000',        '2'),
  (2,  'demo-org', 'ord-001', '2026-01-08', 'shipped',   'cust-001', 'Ayesha Traders',      'orders@ayeshatraders.pk',   'Lahore',     'SKU-201',           'Thermal Labels 4x6 (Roll)',                     'Supplies',  'Consumables',                       '1800',         '1800',         '10'),
  (3,  'demo-org', 'ord-002', '2026-01-22', 'shipped',   'cust-002', 'Crescent Mart',       'buying@crescentmart.pk',    'Karachi',    'SKU-102',           'Handheld Barcode Scanner',                      'Hardware',  'POS & Fulfillment',                 '9500',         '9500',         '3'),
  (4,  'demo-org', 'ord-003', '2026-02-05', 'shipped',   'cust-003', 'Indus Distributors',  'ap@indusdist.pk',           'Islamabad',  'SKU-301',           'Heavy Duty Stretch Wrap',                       'Packaging', 'Warehouse & Shipping',              '3200',         '3200',         '12'),
  (5,  'demo-org', 'ord-004', '2026-02-18', 'shipped',   'cust-001', 'Ayesha Traders',      'orders@ayeshatraders.pk',   'Lahore',     'SKU-104',           'Digital Shipping Scale',                        'Hardware',  'POS & Fulfillment',                 '8500',         '8500',         '1'),
  (6,  'demo-org', 'ord-005', '2026-03-04', 'shipped',   'cust-004', 'Ravi Retail Co',      'supply@raviretail.pk',      'Faisalabad', 'SKU-202',           'Kraft Shipping Boxes (50-pack)',                'Packaging', 'Warehouse & Shipping',              '4500',         '4500',         '6'),
  (7,  'demo-org', 'ord-006', '2026-03-19', 'shipped',   'cust-005', 'Khyber Wholesale',    'procure@khyberwh.pk',       'Peshawar',   'SKU-101, SKU-104',  'Thermal Printer, Digital Shipping Scale',       'Hardware, Hardware', 'POS & Fulfillment, POS & Fulfillment', '12000, 8500', '12000, 8500', '1, 2'),
  (8,  'demo-org', 'ord-007', '2026-04-06', 'shipped',   'cust-002', 'Crescent Mart',       'buying@crescentmart.pk',    'Karachi',    'SKU-201',           'Thermal Labels 4x6 (Roll)',                     'Supplies',  'Consumables',                       '1800',         '1800',         '15'),
  (9,  'demo-org', 'ord-008', '2026-04-21', 'cancelled', 'cust-006', 'Margalla Grocers',    'finance@margallagrocers.pk','Islamabad',  'SKU-103',           'Receipt POS Printer',                           'Hardware',  'POS & Fulfillment',                 '11000',        '11000',        '2'),
  (10, 'demo-org', 'ord-009', '2026-05-09', 'shipped',   'cust-003', 'Indus Distributors',  'ap@indusdist.pk',           'Islamabad',  'SKU-102',           'Handheld Barcode Scanner',                      'Hardware',  'POS & Fulfillment',                 '9500',         '9500',         '4'),
  (11, 'demo-org', 'ord-010', '2026-05-24', 'shipped',   'cust-004', 'Ravi Retail Co',      'supply@raviretail.pk',      'Faisalabad', 'SKU-302',           'Tamper-Evident Packing Tape (24-pack)',         'Packaging', 'Warehouse & Shipping',              '2600',         '2600',         '8'),
  (12, 'demo-org', 'ord-011', '2026-06-11', 'shipped',   'cust-001', 'Ayesha Traders',      'orders@ayeshatraders.pk',   'Karachi',    'SKU-101',           'Thermal Label Printer',                         'Hardware',  'POS & Fulfillment',                 '13500',        '13500',        '3'),
  (13, 'demo-org', 'ord-012', '2026-06-27', 'shipped',   'cust-005', 'Khyber Wholesale',    'procure@khyberwh.pk',       'Peshawar',   'SKU-202',           'Kraft Shipping Boxes (50-pack)',                'Packaging', 'Warehouse & Shipping',              '4500',         '4500',         '10'),
  (14, 'demo-org', 'ord-013', '2026-07-08', 'shipped',   'cust-002', 'Crescent Mart',       'buying@crescentmart.pk',    'Karachi',    'SKU-103, SKU-201',  'Receipt POS Printer, Thermal Labels 4x6 (Roll)','Hardware, Supplies', 'POS & Fulfillment, Consumables', '11000, 1800', '11000, 1800', '2, 20'),
  (15, 'demo-org', 'ord-014', '2026-07-23', 'shipped',   'cust-006', 'Margalla Grocers',    'finance@margallagrocers.pk','Islamabad',  'SKU-104',           'Digital Shipping Scale',                        'Hardware',  'POS & Fulfillment',                 '8500',         '8500',         '2'),
  (16, 'demo-org', 'ord-015', '2026-08-12', 'shipped',   'cust-003', 'Indus Distributors',  'ap@indusdist.pk',           'Islamabad',  'SKU-101',           'Thermal Label Printer',                         'Hardware',  'POS & Fulfillment',                 '13500',        '13500',        '2'),
  (17, 'demo-org', 'ord-015', '2026-08-12', 'shipped',   'cust-003', 'Indus Distributors',  'ap@indusdist.pk',           'Islamabad',  'SKU-301',           'Heavy Duty Stretch Wrap',                       'Packaging', 'Warehouse & Shipping',              '3200',         '3200',         '15'),
  (18, 'demo-org', 'ord-016', '2026-09-03', 'shipped',   'cust-001', 'Ayesha Traders',      'orders@ayeshatraders.pk',   'Karachi',    'SKU-102',           'Handheld Barcode Scanner',                      'Hardware',  'POS & Fulfillment',                 '9500',         '9500',         '5'),
  (19, 'demo-org', 'ord-017', '2026-09-19', 'shipped',   'cust-004', 'Ravi Retail Co',      'supply@raviretail.pk',      'Faisalabad', 'SKU-101',           'Thermal Label Printer',                         'Hardware',  'POS & Fulfillment',                 '13500',        '13500',        '2'),
  (20, 'demo-org', 'ord-018', '2026-10-07', 'shipped',   'cust-002', 'Crescent Mart',       'buying@crescentmart.pk',    'Karachi',    'SKU-202, SKU-302',  'Kraft Shipping Boxes (50-pack), Tamper-Evident Packing Tape (24-pack)', 'Packaging, Packaging', 'Warehouse & Shipping, Warehouse & Shipping', '4500, 2600', '4500, 2600', '8, 10'),
  (21, 'demo-org', 'ord-019', '2026-10-25', 'shipped',   'cust-005', 'Khyber Wholesale',    'procure@khyberwh.pk',       'Peshawar',   'SKU-103',           'Receipt POS Printer',                           'Hardware',  'POS & Fulfillment',                 '11000',        '11000',        '3'),
  (22, 'demo-org', 'ord-020', '2026-11-10', 'confirmed', 'cust-001', 'Ayesha Traders',      'orders@ayeshatraders.pk',   'Karachi',    'SKU-101',           'Thermal Label Printer',                         'Hardware',  'POS & Fulfillment',                 '13500',        '13500',        '4'),
  (23, 'demo-org', 'ord-020', '2026-11-10', 'confirmed', 'cust-001', 'Ayesha Traders',      'orders@ayeshatraders.pk',   'Karachi',    'SKU-201',           'Thermal Labels 4x6 (Roll)',                     'Supplies',  'Consumables',                       '1800',         '1800',         '25'),
  (24, 'demo-org', 'ord-021', '2026-11-28', 'confirmed', 'cust-003', 'Indus Distributors',  'ap@indusdist.pk',           'Islamabad',  'SKU-104',           'Digital Shipping Scale',                        'Hardware',  'POS & Fulfillment',                 '8500',         '8500',         '3'),
  (25, 'demo-org', 'ord-022', '2026-12-05', 'pending',   'cust-006', 'Margalla Grocers',    'finance@margallagrocers.pk','Islamabad',  'SKU-102',           'Handheld Barcode Scanner',                      'Hardware',  'POS & Fulfillment',                 '9500',         '9500',         '2'),
  (26, 'demo-org', 'ord-022', '2026-12-05', 'pending',   'cust-006', 'Margalla Grocers',    'finance@margallagrocers.pk','Islamabad',  'SKU-301',           'Heavy Duty Stretch Wrap',                       'Packaging', 'Warehouse & Shipping',              '3200',         '3200',         '5')
ON CONFLICT (org_id, row_id) DO NOTHING;
