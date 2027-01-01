/**
 * Script xuất toàn bộ dữ liệu thực tế từ Neon PostgreSQL ra 1 file Excel duy nhất:
 *   D:\thongminh\wms-logistics-system\SmartWMS_Data_Nhom27.xlsx
 * Gồm: TongQuan, products, suppliers, supplier_product_prices, locations,
 *      import_receipts, import_details, export_receipts, export_details,
 *      ai_feedback_logs, v_stock_balance, v_lot_stock.
 * (KHÔNG xuất password_hash hay refresh_tokens để đảm bảo bảo mật khi nộp bài.)
 */

const path = require('path');
const fs = require('fs');
const backendDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendDir, '..');

require(path.join(backendDir, 'node_modules', 'dotenv')).config({
  path: path.join(backendDir, '.env'),
});

const { PrismaClient } = require(path.join(backendDir, 'node_modules', '@prisma', 'client'));
const XLSX = require(path.join(repoRoot, 'frontend', 'node_modules', 'xlsx'));

const prisma = new PrismaClient();
const outputPath = path.join(repoRoot, 'SmartWMS_Data_Nhom27.xlsx');

const cleanVal = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().split('T')[0];
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  return v;
};

const cleanRows = (rows) =>
  (rows || []).map((row) =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k, cleanVal(v)]))
  );

function addSheet(wb, name, rows) {
  const safeName = name.slice(0, 31);
  const safeRows = rows.length > 0 ? rows : [{ GhiChu: 'Không có dữ liệu' }];
  const ws = XLSX.utils.json_to_sheet(safeRows);
  const cols = Object.keys(safeRows[0]).map((key) => {
    const maxLen = Math.min(
      45,
      Math.max(
        key.length + 2,
        ...safeRows.slice(0, 200).map((r) => String(r[key] ?? '').length + 2)
      )
    );
    return { wch: maxLen };
  });
  ws['!cols'] = cols;
  XLSX.utils.book_append_sheet(wb, ws, safeName);
}

async function main() {
  console.log('[1/2] Connecting to Neon PostgreSQL...');
  const [
    products,
    suppliers,
    supplierPrices,
    locations,
    importReceipts,
    importDetails,
    exportReceipts,
    exportDetails,
    feedbackLogs,
    stockBalance,
    lotStock,
  ] = await Promise.all([
    prisma.product.findMany({ orderBy: { product_code: 'asc' } }),
    prisma.supplier.findMany({ orderBy: { id: 'asc' } }),
    prisma.supplierProductPrice.findMany({ orderBy: [{ product_id: 'asc' }, { contract_price: 'asc' }] }),
    prisma.location.findMany({ orderBy: { location_code: 'asc' } }),
    prisma.importReceipt.findMany({ orderBy: { import_date: 'asc' } }),
    prisma.importDetail.findMany({ orderBy: { id: 'asc' } }),
    prisma.exportReceipt.findMany({ orderBy: { export_date: 'asc' } }),
    prisma.exportDetail.findMany({ orderBy: { id: 'asc' } }),
    prisma.aiFeedbackLog.findMany({ orderBy: { created_at: 'desc' } }),
    prisma.$queryRaw`SELECT * FROM "v_stock_balance" ORDER BY "product_code" ASC`,
    prisma.$queryRaw`SELECT * FROM "v_lot_stock" ORDER BY "product_code" ASC, "expiry_date" ASC NULLS LAST`,
  ]);

  console.log('[2/2] Building Excel workbook...');
  const wb = XLSX.utils.book_new();

  const summary = [
    { Bang_Du_Lieu: 'products', So_Ban_Ghi: products.length, Vai_Tro: 'Danh mục 22 SKU đóng gói FMCG (vòng đời >= 4 tháng)' },
    { Bang_Du_Lieu: 'suppliers', So_Ban_Ghi: suppliers.length, Vai_Tro: '9 nhà cung cấp FMCG (cự ly, tọa độ lat/lng)' },
    { Bang_Du_Lieu: 'supplier_product_prices', So_Ban_Ghi: supplierPrices.length, Vai_Tro: 'Giá hợp đồng & Lead Time cạnh tranh (input xếp hạng NCC & L2)' },
    { Bang_Du_Lieu: 'locations', So_Ban_Ghi: locations.length, Vai_Tro: '6 kệ thuộc 3 Zones (max_capacity, current_occupied)' },
    { Bang_Du_Lieu: 'import_receipts', So_Ban_Ghi: importReceipts.length, Vai_Tro: 'Phiếu nhập kho (gồm cả PN_IN_TRANSIT_01 & [AI-AUTO])' },
    { Bang_Du_Lieu: 'import_details', So_Ban_Ghi: importDetails.length, Vai_Tro: 'Chi tiết từng lô: QC đạt/loại, batch_code, NSX (mfg_date), HSD (expiry_date)' },
    { Bang_Du_Lieu: 'export_receipts', So_Ban_Ghi: exportReceipts.length, Vai_Tro: 'Phiếu xuất kho 30 ngày (SELL / RETURN / DISPOSE)' },
    { Bang_Du_Lieu: 'export_details', So_Ban_Ghi: exportDetails.length, Vai_Tro: 'Chi tiết xuất theo lô FEFO (input WMA/Damped Holt & Backtest)' },
    { Bang_Du_Lieu: 'ai_feedback_logs', So_Ban_Ghi: feedbackLogs.length, Vai_Tro: 'Nhật ký phản hồi chủ kho (ACCEPTED/MODIFIED/REJECTED/AUTO_EXECUTED)' },
    { Bang_Du_Lieu: 'v_stock_balance (View)', So_Ban_Ghi: stockBalance.length, Vai_Tro: 'SQL View tồn kho tổng khả dụng thời gian thực' },
    { Bang_Du_Lieu: 'v_lot_stock (View)', So_Ban_Ghi: lotStock.length, Vai_Tro: 'SQL View tồn kho từng lô FEFO (đã trừ giữ chỗ trả NCC)' },
    { Bang_Du_Lieu: 'users (đã ẩn)', So_Ban_Ghi: 1, Vai_Tro: '1 tài khoản quản trị thống nhất (admin) — ẩn password_hash để bảo mật' },
  ];

  addSheet(wb, 'TongQuan', summary);
  addSheet(wb, 'products', cleanRows(products));
  addSheet(wb, 'suppliers', cleanRows(suppliers));
  addSheet(wb, 'supplier_product_prices', cleanRows(supplierPrices));
  addSheet(wb, 'locations', cleanRows(locations));
  addSheet(wb, 'import_receipts', cleanRows(importReceipts));
  addSheet(wb, 'import_details', cleanRows(importDetails));
  addSheet(wb, 'export_receipts', cleanRows(exportReceipts));
  addSheet(wb, 'export_details', cleanRows(exportDetails));
  addSheet(wb, 'ai_feedback_logs', cleanRows(feedbackLogs));
  addSheet(wb, 'v_stock_balance', cleanRows(stockBalance));
  addSheet(wb, 'v_lot_stock', cleanRows(lotStock));

  XLSX.writeFile(wb, outputPath);
  const stats = fs.statSync(outputPath);
  console.log(`[OK] Exported ${outputPath} (${(stats.size / 1024).toFixed(1)} KB)`);
  console.table(summary.map((s) => ({ Bang: s.Bang_Du_Lieu, Dong: s.So_Ban_Ghi })));
}

main()
  .catch((err) => {
    console.error('[ERROR] Export failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
