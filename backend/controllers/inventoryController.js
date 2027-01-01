const { PrismaClient } = require('@prisma/client');
const { sendLowStockAlert } = require('../services/email.service');
const { getReplenishmentSuggestions, getExpiryLiquidationAdvice } = require('../services/gemini.service');
const {
  SCENARIO_FACTORS,
  WEATHER_FACTORS,
  resolveScenarioConfig,
  getSeasonalProductRole,
  getProductWeightedVelocityMap,
  getSupplierQualityMap,
  getIncomingStockMap,
  getLastImportQtyMap,
  getZoneShelfCapacityMap,
  learnWarehousePreferences,
  rankSuppliersForProduct,
  evaluateAutonomousDecision,
  computeExpiryRiskIndex,
  computeExpiryDiscountRule,
  calculateDynamicInventoryRisk,
  executeAutonomousReplenishments,
  generateRunoutForecast,
  evaluateForecastModel,
  recordAiFeedback,
  getAiFeedbackStats,
} = require('../services/inventoryForecastService');

const prisma = new PrismaClient();
const responseCache = require('../utils/responseCache');

const toNumber = (value) => (value === null || value === undefined ? value : Number(value));
const toIsoDate = (value) => {
  if (!value) return value;
  if (value instanceof Date) return value.toISOString().split('T')[0];
  return value;
};

const serializeRow = (row) => {
  const result = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) result[key] = toIsoDate(value);
    else if (typeof value === 'bigint') result[key] = Number(value);
    else if (value && typeof value === 'object' && typeof value.toNumber === 'function') result[key] = value.toNumber();
    else result[key] = value;
  }
  return result;
};

const formatDateCode = () => {
  const today = new Date();
  return [
    String(today.getFullYear()).slice(-2),
    String(today.getMonth() + 1).padStart(2, '0'),
    String(today.getDate()).padStart(2, '0'),
  ].join('');
};

const getNextReceiptCode = async ({ model, prefix, digits }) => {
  const fullPrefix = `${prefix}${formatDateCode()}`;
  const last = await prisma[model].findFirst({
    where: { receipt_code: { startsWith: fullPrefix } },
    orderBy: { receipt_code: 'desc' },
  });

  const lastSequence = last ? Number.parseInt(last.receipt_code.slice(-digits), 10) : 0;
  return `${fullPrefix}${String((Number.isNaN(lastSequence) ? 0 : lastSequence) + 1).padStart(digits, '0')}`;
};

// GET /api/inventory/next-import-code
exports.getNextImportCode = async (req, res) => {
  try {
    const receiptCode = await getNextReceiptCode({ model: 'importReceipt', prefix: 'PN', digits: 4 });
    return res.json({ success: true, receipt_code: receiptCode });
  } catch (error) {
    console.error('Error generating next import code:', error);
    return res.status(500).json({ success: false, error: 'Không thể tạo mã phiếu nhập kế tiếp.' });
  }
};

// GET /api/inventory/next-export-code
exports.getNextExportCode = async (req, res) => {
  try {
    const receiptCode = await getNextReceiptCode({ model: 'exportReceipt', prefix: 'PX', digits: 3 });
    return res.json({ success: true, receipt_code: receiptCode });
  } catch (error) {
    console.error('Error generating next export code:', error);
    return res.status(500).json({ success: false, error: 'Không thể tạo mã phiếu xuất kế tiếp.' });
  }
};

// GET /api/inventory
exports.getInventory = async (req, res) => {
  try {
    const { category, low_stock_only, scenario } = req.query;
    const activeScenario = scenario || req.headers['x-scenario'] || 'NORMAL';
    const cacheKey = `inv:${category || 'ALL'}:${low_stock_only || 'false'}:${activeScenario}`;

    const payload = await responseCache.getOrSet(cacheKey, 20000, async () => {
      const [rows, riskResult] = await Promise.all([
        prisma.$queryRaw`
          SELECT *
          FROM "v_stock_balance"
          WHERE (${category || null}::text IS NULL OR "category" = ${category || null})
            AND (${low_stock_only === 'true'}::boolean = false OR "current_stock" < "min_stock")
          ORDER BY "product_code" ASC
        `,
        calculateDynamicInventoryRisk({ scenario: activeScenario }).catch(() => null),
      ]);

      const riskMap = new Map(
        (riskResult?.all_products || []).map((p) => [p.product_id, p])
      );

      const inventory = rows.map((row) => {
        const base = serializeRow(row);
        const ai = riskMap.get(Number(base.product_id));
        return {
          ...base,
          dynamic_rop: ai?.dynamic_rop ?? base.min_stock,
          days_to_stockout: ai?.days_to_stockout ?? 999,
          risk_level: ai?.risk_level ?? (base.current_stock < base.min_stock ? 'WARNING' : 'SAFE'),
          seasonal_badge: ai?.seasonal_badge ?? 'Ổn định',
          daily_demand_adj: ai?.daily_demand_adj ?? 0,
        };
      });
      return { total: inventory.length, inventory };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching inventory:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải tồn kho hiện tại.' });
  }
};

// GET /api/inventory/lots/:productId
exports.getProductLots = async (req, res) => {
  try {
    const productId = parseInt(req.params.productId, 10);
    if (!productId) return res.status(400).json({ error: 'productId không hợp lệ.' });

    const lots = await prisma.$queryRaw`
      SELECT vls."lot_id"::int,
             COALESCE(vls."batch_code", 'LOT-' || regexp_replace(vls."receipt_code", '^PN', '') || '-' || vls."lot_id"::text) AS "batch_code",
             id_raw."mfg_date",
             vls."expiry_date",
             vls."import_date",
             vls."supplier_id"::int,
             s."name" AS "supplier_name",
             vls."import_qty"::int,
             vls."exported_qty"::int,
             vls."current_lot_stock"::int,
             vls."available_lot_stock"::int,
             vls."unit_price"::float,
             vls."receipt_code",
             CASE
               WHEN vls."expiry_date" IS NOT NULL
               THEN GREATEST(0, (vls."expiry_date" - COALESCE(id_raw."mfg_date", vls."import_date")))::int
               ELSE NULL
             END AS "total_shelf_life_days",
             CASE
               WHEN vls."expiry_date" IS NOT NULL
               THEN (vls."expiry_date" - CURRENT_DATE)::int
               ELSE NULL
             END AS "days_until_expiry"
      FROM "v_lot_stock" vls
      JOIN "import_details" id_raw ON id_raw."id" = vls."lot_id"
      LEFT JOIN "suppliers" s ON s."id" = vls."supplier_id"
      WHERE vls."product_id" = ${productId}
      ORDER BY vls."expiry_date" ASC NULLS LAST, vls."import_date" ASC
    `;

    const enrichedLots = lots.map((lot) => {
      const base = serializeRow(lot);
      const discRule =
        base.days_until_expiry !== null && base.days_until_expiry !== undefined
          ? computeExpiryDiscountRule({
              days_until_expiry: Number(base.days_until_expiry),
              total_shelf_life_days: Number(base.total_shelf_life_days || 365),
            })
          : null;
      return {
        ...base,
        discount_rule: discRule,
      };
    });

    return res.json({
      product_id: productId,
      lots: enrichedLots,
      total: enrichedLots.length,
    });
  } catch (error) {
    console.error('Error fetching product lots:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải danh sách lô hàng.' });
  }
};

// GET /api/inventory/returnable-products?supplier_id=1
exports.getReturnableProducts = async (req, res) => {
  try {
    const supplierId = parseInt(req.query.supplier_id, 10);
    if (!supplierId) return res.status(400).json({ error: 'supplier_id là bắt buộc.' });

    const rows = await prisma.$queryRaw`
      SELECT
          p.id,
          p.product_code,
          p.name,
          p.unit,
          p.category,
          p.description,
          p.min_stock,
          p.min_days_to_sell,
          p.expiry_warning_days,
          p.unit_price::float,
          p.location_id,
          COALESCE(SUM(vls.available_lot_stock), 0)::int AS current_stock
      FROM "v_lot_stock" vls
      JOIN "products" p ON p.id = vls.product_id
      WHERE vls.supplier_id = ${supplierId}
        AND vls.available_lot_stock > 0
        AND p.is_active = TRUE
      GROUP BY p.id, p.product_code, p.name, p.unit, p.category,
               p.description, p.min_stock, p.min_days_to_sell,
               p.expiry_warning_days, p.unit_price, p.location_id
      ORDER BY p.product_code
    `;

    return res.json({
      supplier_id: supplierId,
      products: rows.map(serializeRow),
      total: rows.length,
    });
  } catch (error) {
    console.error('Error fetching returnable products:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải sản phẩm có thể trả NCC.' });
  }
};

// GET /api/inventory/dashboard
exports.getDashboard = async (req, res) => {
  try {
    const payload = await responseCache.getOrSet('dashboard-metrics', 20000, async () => {
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

      const [summary, stockValue, monthlyImports, monthlyExports] = await Promise.all([
        prisma.$queryRaw`
          SELECT
            COUNT(DISTINCT "product_id")::int          AS "total_product_types",
            COALESCE(SUM("total_imported"), 0)::int    AS "total_imported_qty",
            COALESCE(SUM("total_exported"), 0)::int    AS "total_exported_qty",
            COALESCE(SUM("current_stock"), 0)::int     AS "total_current_stock"
          FROM "v_stock_balance"
        `,
        prisma.$queryRaw`
          SELECT COALESCE(SUM("current_lot_stock" * "unit_price"), 0)::float AS "total_stock_value"
          FROM "v_lot_stock"
          WHERE "current_lot_stock" > 0
        `,
        prisma.$queryRaw`
          SELECT COUNT(DISTINCT ir.id)::int AS "count", COALESCE(SUM(id.quantity), 0)::int AS "qty"
          FROM import_receipts ir
          JOIN import_details id ON id.receipt_id = ir.id
          WHERE ir.import_date >= ${monthStart}
            AND ir.status = 'COMPLETED'
        `,
        prisma.$queryRaw`
          SELECT COUNT(DISTINCT receipt_id)::int AS "count", COALESCE(SUM(quantity), 0)::int AS "qty"
          FROM export_details ed
          JOIN export_receipts er ON er.id = ed.receipt_id
          WHERE er.export_date >= ${monthStart}
            AND er.status = 'COMPLETED'
        `,
      ]);

      return {
        overview: {
          total_product_types: summary[0]?.total_product_types || 0,
          total_imported_qty: summary[0]?.total_imported_qty || 0,
          total_exported_qty: summary[0]?.total_exported_qty || 0,
          total_current_stock: summary[0]?.total_current_stock || 0,
          total_stock_value: stockValue[0]?.total_stock_value || 0,
        },
        this_month: {
          import_receipts_count: monthlyImports[0]?.count || 0,
          import_qty: monthlyImports[0]?.qty || 0,
          export_receipts_count: monthlyExports[0]?.count || 0,
          export_qty: monthlyExports[0]?.qty || 0,
        },
        generated_at: now.toISOString(),
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching inventory dashboard metrics:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải số liệu tổng quan.' });
  }
};

// GET /api/inventory/alerts
exports.getAlerts = async (req, res) => {
  try {
    const lowStock = await prisma.$queryRaw`
      SELECT "product_id"::int, "product_code", "product_name", "unit",
             "current_stock"::int, "min_stock"::int,
             ("min_stock" - "current_stock")::int AS "shortage"
      FROM "v_stock_balance"
      WHERE "current_stock" < "min_stock"
      ORDER BY "shortage" DESC
    `;

    const expiringSoonRaw = await prisma.$queryRaw`
      SELECT vls.lot_id::int, vls.product_id::int, vls.product_code, vls.product_name,
             COALESCE(vls.batch_code, 'LOT-' || regexp_replace(vls.receipt_code, '^PN', '') || '-' || vls.lot_id::text) AS batch_code,
             vls.expiry_date, id_raw.mfg_date,
             GREATEST(0, (vls.expiry_date - COALESCE(id_raw.mfg_date, vls.import_date)))::int AS total_shelf_life_days,
             vls.current_lot_stock::int,
             vls.available_lot_stock::int, vls.unit, vls.supplier_id::int,
             s.name AS supplier_name,
             vls.unit_price::float,
             (vls.expiry_date - CURRENT_DATE)::int AS days_until_expiry,
             p.min_days_to_sell::int, p.expiry_warning_days::int
      FROM v_lot_stock vls
      JOIN import_details id_raw ON id_raw.id = vls.lot_id
      JOIN products p ON p.id = vls.product_id
      LEFT JOIN suppliers s ON s.id = vls.supplier_id
      WHERE vls.expiry_date IS NOT NULL
        AND (vls.expiry_date - CURRENT_DATE) <= p.expiry_warning_days
        AND vls.expiry_date >= CURRENT_DATE
        AND vls.available_lot_stock > 0
      ORDER BY vls.expiry_date ASC
    `;

    const rawScenario = req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const scenarioCfg = resolveScenarioConfig(rawScenario);
    const velocityMap = await getProductWeightedVelocityMap(prisma);

    const expiringSoon = expiringSoonRaw.map(lot => {
      const pId = Number(lot.product_id);
      const velStats = velocityMap.get(pId);
      const hasSalesHistory = Boolean(velStats && velStats.wmaVelocity > 0);
      const riskData = computeExpiryRiskIndex(lot, velStats?.wmaVelocity || 0, hasSalesHistory, scenarioCfg.key);
      const discRule = computeExpiryDiscountRule({
        days_until_expiry: Number(lot.days_until_expiry),
        total_shelf_life_days: Number(lot.total_shelf_life_days || 365),
      });
      return {
        ...Object.fromEntries(Object.entries(lot).map(([k, v]) => {
          if (v instanceof Date) return [k, v.toISOString().split('T')[0]];
          if (typeof v === 'bigint') return [k, Number(v)];
          return [k, v];
        })),
        ...riskData,
        ...discRule,
      };
    });

    // Sắp xếp theo risk_score giảm dần để lô nguy hiểm nhất lên đầu
    expiringSoon.sort((a, b) => b.expiry_risk_score - a.expiry_risk_score);

    const expired = await prisma.$queryRaw`
      SELECT vls.lot_id::int, vls.product_id::int, vls.product_code, vls.product_name,
             COALESCE(vls.batch_code, 'LOT-' || regexp_replace(vls.receipt_code, '^PN', '') || '-' || vls.lot_id::text) AS batch_code,
             id_raw.mfg_date,
             vls.expiry_date,
             GREATEST(0, (vls.expiry_date - COALESCE(id_raw.mfg_date, vls.import_date)))::int AS total_shelf_life_days,
             vls.current_lot_stock::int,
             vls.available_lot_stock::int, vls.unit, vls.supplier_id::int,
             (vls.expiry_date - CURRENT_DATE)::int AS days_until_expiry,
             p.min_days_to_sell::int, p.expiry_warning_days::int
      FROM v_lot_stock vls
      JOIN import_details id_raw ON id_raw.id = vls.lot_id
      JOIN products p ON p.id = vls.product_id
      WHERE vls.expiry_date IS NOT NULL
        AND vls.expiry_date < CURRENT_DATE
        AND vls.available_lot_stock > 0
      ORDER BY vls.expiry_date ASC
    `;

    const slowMovingThreshold = new Date();
    slowMovingThreshold.setDate(slowMovingThreshold.getDate() - 30);

    const slowMoving = await prisma.$queryRaw`
      SELECT
          vsb.product_id::int,
          vsb.product_code,
          vsb.product_name,
          vsb.unit,
          vsb.current_stock::int,
          MAX(er.export_date) AS last_export_date,
          (CURRENT_DATE - MAX(er.export_date))::int AS days_since_last_export
      FROM v_stock_balance vsb
      LEFT JOIN export_details ed ON ed.product_id = vsb.product_id
      LEFT JOIN export_receipts er
          ON er.id = ed.receipt_id
          AND er.status = 'COMPLETED'
          AND er.reason = 'SELL'
      WHERE vsb.current_stock > 0
      GROUP BY vsb.product_id, vsb.product_code, vsb.product_name,
               vsb.unit, vsb.current_stock
      HAVING MAX(er.export_date) IS NULL
          OR MAX(er.export_date) < ${slowMovingThreshold}
      ORDER BY last_export_date ASC NULLS FIRST
    `;

    const now = new Date();

    return res.json({
      generated_at: now.toISOString(),
      low_stock: lowStock,
      expiring_soon: expiringSoon,
      expired: expired.map(r => {
        const mapped = Object.fromEntries(Object.entries(r).map(([k, v]) => {
          if (v instanceof Date) return [k, v.toISOString().split('T')[0]];
          if (typeof v === 'bigint') return [k, Number(v)];
          return [k, v];
        }));
        return {
          ...mapped,
          shelf_life_months: mapped.total_shelf_life_days ? Number((Number(mapped.total_shelf_life_days) / 30).toFixed(1)) : null,
          risk_level: 'EXPIRED',
          risk_color: 'red',
        };
      }),
      slow_moving: slowMoving.map(r => ({
        ...Object.fromEntries(Object.entries(r).map(([k, v]) => {
          if (v instanceof Date) return [k, v.toISOString().split('T')[0]];
          if (typeof v === 'bigint') return [k, Number(v)];
          return [k, v];
        })),
      })),
      summary: {
        low_stock_count: lowStock.length,
        expiring_soon_count: expiringSoon.length,
        expired_count: expired.length,
        slow_moving_count: slowMoving.length,
        critical_expiry_count: expiringSoon.filter(x => x.risk_level === 'CRITICAL').length,
      }
    });
  } catch (error) {
    console.error('Error fetching inventory alerts:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải cảnh báo kho.' });
  }
};

// GET /api/inventory/alerts/ai-liquidation  — Gemini gợi ý xả hàng thông minh
exports.getAiLiquidationAdvice = async (req, res) => {
  try {
    // Lấy danh sách lô hàng sắp hết hạn có nguy cơ cao (CRITICAL + HIGH)
    const expiringSoonRaw = await prisma.$queryRaw`
      SELECT vls.lot_id::int, vls.product_id::int, vls.product_code, vls.product_name,
             COALESCE(vls.batch_code, 'LOT-' || regexp_replace(vls.receipt_code, '^PN', '') || '-' || vls.lot_id::text) AS batch_code,
             vls.expiry_date, id_raw.mfg_date,
             GREATEST(0, (vls.expiry_date - COALESCE(id_raw.mfg_date, vls.import_date)))::int AS total_shelf_life_days,
             vls.available_lot_stock::int, vls.unit,
             vls.supplier_id::int, s.name AS supplier_name,
             vls.unit_price::float,
             (vls.expiry_date - CURRENT_DATE)::int AS days_until_expiry,
             p.min_days_to_sell::int, p.expiry_warning_days::int
      FROM v_lot_stock vls
      JOIN import_details id_raw ON id_raw.id = vls.lot_id
      JOIN products p ON p.id = vls.product_id
      LEFT JOIN suppliers s ON s.id = vls.supplier_id
      WHERE vls.expiry_date IS NOT NULL
        AND (vls.expiry_date - CURRENT_DATE) <= p.expiry_warning_days
        AND vls.expiry_date >= CURRENT_DATE
        AND vls.available_lot_stock > 0
      ORDER BY vls.expiry_date ASC
      LIMIT 25
    `;

    if (!expiringSoonRaw.length) {
      return res.json({ advice: [], ai_engine: 'rule-based-fallback', message: 'Không có lô hàng nào cần tư vấn xả hàng.' });
    }

    const rawScenario = req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const scenarioCfg = resolveScenarioConfig(rawScenario);
    const velMap = await getProductWeightedVelocityMap(prisma);

    const enrichedLotsRaw = expiringSoonRaw.map(lot => {
      const pId = Number(lot.product_id);
      const qty = Number(lot.available_lot_stock);
      const daysLeft = Number(lot.days_until_expiry);
      const totalShelfLife = Number(lot.total_shelf_life_days || 365);
      const velStats = velMap.get(pId);
      const hasSalesHistory = Boolean(velStats && velStats.wmaVelocity > 0);
      const riskData = computeExpiryRiskIndex(lot, velStats?.wmaVelocity || 0, hasSalesHistory, scenarioCfg.key);
      const discRule = computeExpiryDiscountRule({
        days_until_expiry: daysLeft,
        total_shelf_life_days: totalShelfLife,
      });
      const potential_loss = qty * Number(lot.unit_price || 0);
      return {
        lot_id: Number(lot.lot_id),
        product_id: pId,
        product_code: lot.product_code,
        product_name: lot.product_name,
        batch_code: lot.batch_code,
        supplier_id: lot.supplier_id ? Number(lot.supplier_id) : null,
        supplier_name: lot.supplier_name || 'Nhà cung cấp',
        unit: lot.unit,
        days_until_expiry: daysLeft,
        total_shelf_life_days: totalShelfLife,
        shelf_life_months: discRule.shelf_life_months,
        is_long_shelf_life: discRule.is_long_shelf_life,
        owner_decide_discount: discRule.owner_decide_discount,
        policy_label: discRule.policy_label,
        available_qty: qty,
        unit_price: Number(lot.unit_price || 0),
        potential_loss: parseFloat(potential_loss.toFixed(0)),
        daily_velocity: riskData.daily_velocity,
        days_needed_to_sell: riskData.days_needed_to_sell,
        risk_level: riskData.risk_level,
        expiry_risk_score: riskData.expiry_risk_score,
        seasonal_role: riskData.seasonal_role,
        seasonal_badge: riskData.seasonal_badge,
        xai_formula: riskData.xai_formula,
      };
    }).filter(l =>
      l.risk_level === 'CRITICAL' ||
      l.risk_level === 'HIGH' ||
      l.owner_decide_discount ||
      (l.is_long_shelf_life && l.days_until_expiry <= 90)
    );

    if (!enrichedLotsRaw.length) {
      return res.json({ advice: [], ai_engine: 'rule-based-fallback', message: 'Chưa có lô hàng nào ở mức nguy cơ CRITICAL hoặc HIGH.' });
    }

    const recentFeedbackLogs = await prisma.aiFeedbackLog
      .findMany({ orderBy: { created_at: 'desc' }, take: 12 })
      .catch(() => []);
    const advice = await getExpiryLiquidationAdvice(enrichedLotsRaw, recentFeedbackLogs);
    return res.json({
      generated_at: new Date().toISOString(),
      total_lots: enrichedLotsRaw.length,
      ai_engine: advice[0]?.ai_engine || 'rule-based-fallback',
      advice,
    });
  } catch (error) {
    console.error('AI liquidation advice error:', error.message);
    return res.status(500).json({ error: error.message || 'Không thể tải tư vấn xả hàng AI.' });
  }
};

// POST /api/inventory/alerts/dispose
exports.disposeLot = async (req, res) => {
  try {
    const { import_detail_id, product_id, quantity } = req.body;
    
    if (!import_detail_id || !product_id || quantity === undefined) {
      return res.status(400).json({ error: 'Thiếu thông tin lô hàng cần tiêu hủy.' });
    }

    if (quantity <= 0) {
      return res.status(400).json({ error: 'Số lượng tiêu hủy phải lớn hơn 0.' });
    }

    // 1. Generate receipt_code for disposal
    const today = new Date();
    const prefix = 'PX' + [
      String(today.getFullYear()).slice(-2),
      String(today.getMonth() + 1).padStart(2, '0'),
      String(today.getDate()).padStart(2, '0'),
    ].join('');

    const last = await prisma.exportReceipt.findFirst({
      where: { receipt_code: { startsWith: prefix } },
      orderBy: { receipt_code: 'desc' },
    });

    const lastSequence = last ? Number.parseInt(last.receipt_code.slice(-3), 10) : 0;
    const nextSequence = (Number.isNaN(lastSequence) ? 0 : lastSequence) + 1;
    const receipt_code = `${prefix}${String(nextSequence).padStart(3, '0')}`;

    // 2. Create ExportReceipt with reason DISPOSE
    const exportReceipt = await prisma.exportReceipt.create({
      data: {
        receipt_code,
        export_date: today,
        reason: 'DISPOSE',
        status: 'COMPLETED',
        note: `Tiêu hủy tự động từ cảnh báo lô hàng hết hạn (Lot ID: ${import_detail_id})`,
        created_by: req.user.id,
        approved_by: req.user.id,
        approved_at: today,
        details: {
          create: {
            product_id: parseInt(product_id, 10),
            import_detail_id: parseInt(import_detail_id, 10),
            quantity: parseInt(quantity, 10),
            selling_price: 0
          }
        }
      }
    });

    return res.json({ success: true, message: 'Đã tiêu hủy lô hàng thành công.', receipt_code });
  } catch (error) {
    console.error('Error disposing lot:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tiêu hủy lô hàng.' });
  }
};

// GET /api/inventory/stats
exports.getStats = async (req, res) => {
  try {
    const payload = await responseCache.getOrSet('stats-7days', 20000, async () => {
      const today = new Date();
      const startDate = new Date(today);
      startDate.setDate(today.getDate() - 6);
      const startDateStr = [
        startDate.getFullYear(),
        String(startDate.getMonth() + 1).padStart(2, '0'),
        String(startDate.getDate()).padStart(2, '0'),
      ].join('-');

      const [impRows, expRows, categoryStock] = await Promise.all([
        prisma.$queryRaw`
          SELECT TO_CHAR(ir.import_date, 'YYYY-MM-DD') AS day_key, COALESCE(SUM(id.quantity), 0)::int AS qty
          FROM import_details id
          JOIN import_receipts ir ON ir.id = id.receipt_id
          WHERE ir.import_date >= ${startDateStr}::DATE
            AND ir.status = 'COMPLETED'
          GROUP BY TO_CHAR(ir.import_date, 'YYYY-MM-DD')
        `,
        prisma.$queryRaw`
          SELECT TO_CHAR(er.export_date, 'YYYY-MM-DD') AS day_key, COALESCE(SUM(ed.quantity), 0)::int AS qty
          FROM export_details ed
          JOIN export_receipts er ON er.id = ed.receipt_id
          WHERE er.export_date >= ${startDateStr}::DATE
            AND er.status = 'COMPLETED'
          GROUP BY TO_CHAR(er.export_date, 'YYYY-MM-DD')
        `,
        prisma.$queryRaw`
          SELECT
              COALESCE(category, 'Chưa phân loại') as name,
              COALESCE(SUM(current_stock), 0)::float as value
          FROM v_stock_balance
          GROUP BY category
          ORDER BY value DESC
        `,
      ]);

      const impMap = new Map(impRows.map((r) => [r.day_key, Number(r.qty || 0)]));
      const expMap = new Map(expRows.map((r) => [r.day_key, Number(r.qty || 0)]));
      const stats_7days = [];

      for (let i = 6; i >= 0; i--) {
        const d = new Date(today);
        d.setDate(today.getDate() - i);
        const dayKey = [
          d.getFullYear(),
          String(d.getMonth() + 1).padStart(2, '0'),
          String(d.getDate()).padStart(2, '0'),
        ].join('-');
        const dateLabel = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
        stats_7days.push({
          date: dateLabel,
          import: impMap.get(dayKey) || 0,
          export: expMap.get(dayKey) || 0,
        });
      }

      return { stats_7days, category_stock: categoryStock };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching inventory stats:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải thống kê biểu đồ.' });
  }
};

// GET /api/inventory/bell-notifications
exports.getBellNotifications = async (req, res) => {
  try {
    const payload = await responseCache.getOrSet('bell-notifications', 15000, async () => {
    const [lowStock, expiringSoon, expired, pendingImports, pendingReturns, recentImports, recentExports] = await Promise.all([
      prisma.$queryRaw`SELECT COUNT(*)::int AS c FROM "v_stock_balance" WHERE "current_stock" < "min_stock"`,
      prisma.$queryRaw`
        SELECT COUNT(*)::int AS c
        FROM "v_lot_stock" vls
        JOIN "products" p ON p.id = vls.product_id
        WHERE vls.expiry_date IS NOT NULL
          AND (vls.expiry_date - CURRENT_DATE) <= p.expiry_warning_days
          AND vls.expiry_date >= CURRENT_DATE
          AND vls.available_lot_stock > 0
      `,
      prisma.$queryRaw`
        SELECT COUNT(*)::int AS c
        FROM "v_lot_stock" vls
        WHERE vls.expiry_date IS NOT NULL
          AND vls.expiry_date < CURRENT_DATE
          AND vls.available_lot_stock > 0
      `,
      prisma.importReceipt.count({ where: { status: { in: ['ARRIVED', 'INSPECTING', 'PENDING_APPROVAL'] } } }),
      prisma.exportReceipt.count({ where: { reason: 'RETURN', status: 'PENDING_APPROVAL' } }),
      prisma.importReceipt.findMany({
        orderBy: { created_at: 'desc' },
        take: 5,
        include: { creator: { select: { full_name: true } } },
      }),
      prisma.exportReceipt.findMany({
        orderBy: { created_at: 'desc' },
        take: 5,
        include: { creator: { select: { full_name: true } } },
      }),
    ]);

    const alerts = [];
    if (lowStock[0]?.c > 0) alerts.push({ type: 'low_stock', message: `Có ${lowStock[0].c} sản phẩm dưới mức tồn kho tối thiểu.` });
    if (expiringSoon[0]?.c > 0) alerts.push({ type: 'expiring_soon', message: `Có ${expiringSoon[0].c} lô hàng sắp hết hạn.` });
    if (expired[0]?.c > 0) alerts.push({ type: 'expired', message: `Có ${expired[0].c} lô hàng đã hết hạn.` });
    if (pendingImports > 0) alerts.push({ type: 'arrival_confirmation', message: `Có ${pendingImports} phiếu nhập cần xử lý.` });
    if (pendingReturns > 0) alerts.push({ type: 'pending_return', message: `Có ${pendingReturns} phiếu trả NCC đang chờ duyệt.` });

    const activities = [...recentImports.map((item) => ({
      type: 'import',
      created_at: item.created_at,
      message: `${item.creator?.full_name || 'Người dùng'} vừa tạo phiếu nhập ${item.receipt_code}`,
    })), ...recentExports.map((item) => ({
      type: 'export',
      created_at: item.created_at,
      message: `${item.creator?.full_name || 'Người dùng'} vừa tạo phiếu xuất ${item.receipt_code}`,
    }))].sort((a, b) => b.created_at - a.created_at).slice(0, 5).map(({ type, message }) => ({ type, message }));

    const alertsCount = Number(lowStock[0]?.c || 0)
      + Number(expiringSoon[0]?.c || 0)
      + Number(expired[0]?.c || 0)
      + Number(pendingImports || 0)
      + Number(pendingReturns || 0);

      return {
        alerts_count: alertsCount,
        alerts,
        activities,
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching bell notifications:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải thông báo.' });
  }
};

// GET /api/inventory/replenishments/suggestions — Sử dụng chung 1 nguồn sự thật calculateDynamicInventoryRisk()
exports.getReplenishmentSuggestions = async (req, res) => {
  try {
    const rawScenario = req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const scenarioCfg = resolveScenarioConfig(rawScenario);

    const payload = await responseCache.getOrSet(`rep-suggestions:${scenarioCfg.key}`, 20000, async () => {
      const riskResult = await calculateDynamicInventoryRisk({ scenario: scenarioCfg.key, prismaInstance: prisma });
      const candidates = (riskResult.all_products || []).filter(
        (p) => (p.current_stock < p.min_stock || p.is_below_rop || p.decision_mode === 'AUTO_ORDER') &&
               p.decision_mode !== 'HOLD_ORDER' &&
               p.suggested_qty > 0 &&
               p.supplier_id
      );

      if (candidates.length === 0) {
        return {
          suggestions: [],
          total_suppliers: 0,
          total_items: 0,
          scenario: scenarioCfg.key,
          learned_profile: riskResult.learned_profile,
        };
      }

      const suggestionsBySupplier = new Map();
      for (const item of candidates) {
        if (!suggestionsBySupplier.has(item.supplier_id)) {
          suggestionsBySupplier.set(item.supplier_id, {
            supplier_id: item.supplier_id,
            supplier_name: item.supplier_name,
            supplier_phone: item.supplier_phone || '',
            items: [],
            total_estimated_amount: 0,
            max_lead_time_days: 0,
          });
        }

        const shortage = Math.max(0, Number(item.min_stock) - Number(item.current_stock));
        const unitPrice = Number(item.contract_price || 0);
        const leadTimeDays = Number(item.effective_lead_time || 2);
        const estimatedAmount = Number(item.suggested_qty) * unitPrice;

        const group = suggestionsBySupplier.get(item.supplier_id);
        group.items.push({
          product_id: item.product_id,
          product_code: item.product_code,
          product_name: item.product_name,
          unit: item.unit,
          category: item.category,
          current_stock: Number(item.current_stock),
          incoming_stock: Number(item.incoming_stock || 0),
          min_stock: Number(item.min_stock),
          dynamic_rop: Number(item.dynamic_rop || item.min_stock),
          shortage,
          suggested_qty: Number(item.suggested_qty),
          unit_price: unitPrice,
          estimated_amount: estimatedAmount,
          lead_time_days: leadTimeDays,
          decision_mode: item.decision_mode,
          velocity_method: item.velocity_method,
        });
        group.total_estimated_amount += estimatedAmount;
        group.max_lead_time_days = Math.max(group.max_lead_time_days, leadTimeDays);
      }

      const suggestions = Array.from(suggestionsBySupplier.values());
      return {
        suggestions,
        total_suppliers: suggestions.length,
        total_items: suggestions.reduce((sum, supplier) => sum + supplier.items.length, 0),
        scenario: scenarioCfg.key,
        learned_profile: riskResult.learned_profile,
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching replenishment suggestions:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi lập đề xuất bổ sung hàng.' });
  }
};

// GET /api/imports (recent)
exports.getImports = async (req, res) => {
  try {
    const imports = await prisma.importReceipt.findMany({
      include: {
        supplier: true
      },
      orderBy: {
        import_date: 'desc'
      },
      take: 20
    });
    
    const result = imports.map(imp => ({
      id: imp.id,
      receipt_code: imp.receipt_code,
      supplier_name: imp.supplier?.name || '—',
      import_date: imp.import_date ? imp.import_date.toISOString().split('T')[0] : '—',
      status: imp.status,
      total_amount: Number(imp.total_amount)
    }));
    
    return res.json(result);
  } catch (error) {
    console.error('Error fetching import receipts:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải danh sách phiếu nhập.' });
  }
};

// GET /api/exports (recent)
exports.getExports = async (req, res) => {
  try {
    const exports = await prisma.exportReceipt.findMany({
      include: {
        supplier: true
      },
      orderBy: {
        export_date: 'desc'
      },
      take: 20
    });
    
    const result = exports.map(exp => ({
      id: exp.id,
      receipt_code: exp.receipt_code,
      reason: exp.reason,
      supplier_name: exp.supplier?.name || '—',
      export_date: exp.export_date ? exp.export_date.toISOString().split('T')[0] : '—',
      status: exp.status,
      total_amount: Number(exp.total_amount)
    }));
    
    return res.json(result);
  } catch (error) {
    console.error('Error fetching export receipts:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải danh sách phiếu xuất.' });
  }
};

// POST /api/inventory/alerts/send-email — gửi email cảnh báo tồn thấp (admin)
exports.sendLowStockEmail = async (req, res) => {
  try {
    const lowStock = await prisma.$queryRaw`
      SELECT "product_code", "product_name",
             "current_stock"::int, "min_stock"::int,
             ("min_stock" - "current_stock")::int AS "shortage"
      FROM "v_stock_balance"
      WHERE "current_stock" < "min_stock"
      ORDER BY "shortage" DESC
      LIMIT 50
    `;

    if (!lowStock.length) {
      return res.json({ success: true, message: 'Không có sản phẩm tồn thấp để gửi cảnh báo.', sent: 0 });
    }

    const adminEmail =
      process.env.ADMIN_ALERT_EMAIL ||
      req.user?.email ||
      process.env.EMAIL_USER;

    if (!adminEmail) {
      return res.status(400).json({ error: 'Chưa cấu hình ADMIN_ALERT_EMAIL hoặc email admin.' });
    }

    await sendLowStockAlert(lowStock, adminEmail);

    return res.json({
      success: true,
      message: `Đã gửi email cảnh báo tới ${adminEmail}`,
      sent: lowStock.length,
      sentTo: adminEmail,
    });
  } catch (error) {
    console.error('sendLowStockEmail error:', error);
    return res.status(500).json({
      error: error.message || 'Không thể gửi email cảnh báo.',
    });
  }
};

// ── Gemini AI: Gợi ý đặt hàng bổ sung thông minh (1 nguồn sự thật: calculateDynamicInventoryRisk) ──
exports.getAiReplenishmentSuggestions = async (req, res) => {
  try {
    const rawScenario = req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const scenarioCfg = resolveScenarioConfig(rawScenario);
    const isRainySeason = scenarioCfg.key === 'RAINY_SEASON';

    const riskResult = await calculateDynamicInventoryRisk({ scenario: scenarioCfg.key, prismaInstance: prisma });
    const learnedPrefs = riskResult.learned_profile;

    const targetProducts = (riskResult.all_products || [])
      .filter((p) => {
        const rainyDryTrigger =
          isRainySeason &&
          p.seasonal_role === 'DRY_STOCKPILE' &&
          p.last_import_qty > 0 &&
          p.current_stock <= p.last_import_qty * 0.2;
        return p.current_stock < p.min_stock || p.is_below_rop || p.incoming_stock > 0 || rainyDryTrigger;
      })
      .sort((a, b) => (b.is_risk_48h ? 1 : 0) - (a.is_risk_48h ? 1 : 0) || a.days_to_stockout - b.days_to_stockout)
      .slice(0, 20);

    if (targetProducts.length === 0) {
      return res.json({
        message: 'Kho hàng an toàn: Không có sản phẩm nào chạm ngưỡng bổ sung hoặc kích hoạt mùa mưa.',
        low_stock_count: 0,
        learned_profile: learnedPrefs,
        suggestions: [],
      });
    }

    const now = new Date();
    const dayOfWeek = now.getDay();
    const isWeekendSurge = dayOfWeek === 5 || dayOfWeek === 6 || dayOfWeek === 0;
    const isWeekendScenario = scenarioCfg.key === 'WEEKEND_PEAK' || (!isRainySeason && isWeekendSurge);
    const dayNames = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
    const currentDayName = dayNames[dayOfWeek];

    const enrichedProducts = targetProducts.map((p) => {
      let priority = 'medium';
      if (p.current_stock === 0 || p.days_to_stockout <= p.effective_lead_time) {
        priority = 'urgent';
      } else if (p.current_stock < p.min_stock) {
        priority = 'high';
      }

      const shortage = Math.max(0, Number(p.min_stock) - Number(p.current_stock));
      let surgeNote = '';
      if (isRainySeason) {
        surgeNote = ` [${p.seasonal_badge}] ${p.seasonal_advice}`;
      } else if (isWeekendScenario && p.category === 'Đồ uống và bánh kẹo') {
        surgeNote = ` Cao điểm cuối tuần (${currentDayName}): nhu cầu tăng theo mùa vụ.`;
      }

      return {
        product_id: p.product_id,
        product_code: p.product_code,
        product_name: p.product_name,
        unit: p.unit,
        category: p.category,
        current_stock: p.current_stock,
        incoming_stock: p.incoming_stock,
        incoming_receipts: p.incoming_receipts,
        last_import_qty: p.last_import_qty,
        last_import_receipt: p.last_import_receipt,
        shelf_free_capacity: p.shelf_free_capacity,
        min_stock: p.min_stock,
        shortage,
        daily_velocity: p.daily_demand_adj,
        base_velocity: p.base_velocity,
        velocity_method: p.velocity_method,
        std_daily: p.std_daily,
        safety_stock_method: p.safety_stock_method,
        surge_active: isWeekendScenario && p.category === 'Đồ uống và bánh kẹo',
        runout_days: p.days_to_stockout,
        lead_time_days: p.effective_lead_time,
        safety_stock: p.dynamic_safety_stock,
        reorder_point: p.dynamic_rop,
        suggested_qty: p.suggested_qty,
        supplier_id: p.supplier_id,
        supplier_name: p.supplier_name,
        estimated_price: p.contract_price,
        recommended_suppliers: p.recommended_suppliers,
        seasonal_role: p.seasonal_role,
        seasonal_badge: p.seasonal_badge,
        seasonal_advice: p.seasonal_advice,
        decision_mode: p.decision_mode,
        auto_rule: p.auto_rule,
        decision_label: p.decision_label,
        quantity_stance: p.quantity_stance,
        quantity_stance_label: p.quantity_stance_label,
        decision_reason: p.decision_reason,
        priority,
        xai_trace: p.xai_trace,
        baseline_reason: `${p.decision_reason}${surgeNote}`,
      };
    });

    const recentFeedbackLogs = await prisma.aiFeedbackLog
      .findMany({ orderBy: { created_at: 'desc' }, take: 12 })
      .catch(() => []);
    const suggestions = await getReplenishmentSuggestions(enrichedProducts, learnedPrefs, recentFeedbackLogs);

    return res.json({
      generated_at: new Date().toISOString(),
      low_stock_count: targetProducts.length,
      ai_engine: suggestions[0]?.ai_engine || 'rule-based-fallback',
      learned_profile: learnedPrefs,
      market_context: {
        scenario: scenarioCfg.key,
        scenario_label: scenarioCfg.label,
        current_day: currentDayName,
        is_weekend_surge: isWeekendScenario,
        is_rainy_season: isRainySeason,
        note: scenarioCfg.description,
      },
      suggestions,
    });
  } catch (error) {
    console.error('AI replenishment error:', error.message);
    return res.status(500).json({
      error: error.message || 'Không thể tạo gợi ý bổ sung hàng AI.',
    });
  }
};

// GET /api/inventory/forecast/risk-48h
exports.get48hRiskProducts = async (req, res) => {
  try {
    const { scenario, weather = 'NORMAL', weekend_factor } = req.query;
    const activeScenario = scenario || weather || 'NORMAL';
    const cacheKey = `risk48h:${activeScenario}:${weekend_factor || 'auto'}`;

    const payload = await responseCache.getOrSet(cacheKey, 20000, async () => {
      const result = await calculateDynamicInventoryRisk({
        scenario: activeScenario,
        weather,
        customWeekendFactor: weekend_factor ? Number(weekend_factor) : null,
      });

      return {
        success: true,
        scenario_factors: SCENARIO_FACTORS,
        weather_factors: WEATHER_FACTORS,
        context: result.context,
        total_critical: result.top_48h_risk.length,
        top_48h_risk: result.top_48h_risk,
        summary: {
          out_of_stock: result.all_products.filter((p) => p.risk_level === 'OUT_OF_STOCK').length,
          critical_48h: result.top_48h_risk.length,
          warning_rop: result.all_products.filter((p) => p.risk_level === 'WARNING').length,
          safe: result.all_products.filter((p) => p.risk_level === 'SAFE').length,
        },
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error calculating 48h risk:', error);
    return res.status(500).json({ success: false, error: 'Không thể tính toán rủi ro đứt gãy 48h.' });
  }
};

// GET /api/inventory/forecast/runout
exports.getRunoutForecast = async (req, res) => {
  try {
    const { productId, days = 14, scenario, weather = 'NORMAL', weekend_factor } = req.query;
    const activeScenario = scenario || weather || 'NORMAL';
    const cacheKey = `runout:${productId || 'auto'}:${days}:${activeScenario}:${weekend_factor || 'auto'}`;

    const payload = await responseCache.getOrSet(cacheKey, 20000, async () => {
      const forecast = await generateRunoutForecast({
        productId: productId ? Number(productId) : null,
        days: Number(days),
        scenario: activeScenario,
        weather,
        customWeekendFactor: weekend_factor ? Number(weekend_factor) : null,
      });
      return { success: true, forecast };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error generating runout forecast:', error);
    return res.status(500).json({ success: false, error: 'Không thể tạo biểu đồ dự báo cạn kho.' });
  }
};

// GET /api/inventory/forecast/backtest
exports.getForecastBacktest = async (req, res) => {
  try {
    const payload = await responseCache.getOrSet('forecast-backtest', 20000, async () => {
      const [evaluation, feedbackStats, learnedProfile] = await Promise.all([
        evaluateForecastModel(prisma),
        getAiFeedbackStats(prisma),
        learnWarehousePreferences(prisma),
      ]);
      return {
        success: true,
        evaluation,
        feedback_stats: feedbackStats,
        learned_profile: learnedProfile,
      };
    });
    return res.json(payload);
  } catch (error) {
    console.error('Error evaluating forecast model:', error);
    return res.status(500).json({ success: false, error: 'Không thể đánh giá sai số mô hình dự báo.' });
  }
};

// POST /api/inventory/ai-autonomous/run
exports.runAutonomousDecisions = async (req, res) => {
  try {
    const rawScenario = req.body?.scenario || req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const result = await executeAutonomousReplenishments({
      scenario: rawScenario,
      triggeredByUserId: req.user?.id || null,
      prismaInstance: prisma,
    });
    return res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error('Error running autonomous decisions:', error);
    return res.status(500).json({ success: false, error: 'Không thể thực thi chính sách AI tự ra quyết định.' });
  }
};

// GET /api/inventory/ai-autonomous/logs
exports.getAutonomousLogs = async (req, res) => {
  try {
    const [autoReceipts, learnedProfile, feedbackStats] = await Promise.all([
      prisma.importReceipt.findMany({
        where: { note: { contains: '[AI-AUTO]' } },
        include: {
          supplier: { select: { name: true } },
          details: { include: { product: { select: { product_code: true, name: true, unit: true } } } },
        },
        orderBy: { created_at: 'desc' },
        take: 10,
      }),
      learnWarehousePreferences(prisma),
      getAiFeedbackStats(prisma),
    ]);

    return res.json({
      success: true,
      learned_profile: learnedProfile,
      feedback_stats: feedbackStats,
      autonomous_receipts: autoReceipts.map((r) => ({
        id: r.id,
        receipt_code: r.receipt_code,
        status: r.status,
        supplier_name: r.supplier?.name || 'NCC',
        total_amount: Number(r.total_amount || 0),
        created_at: r.created_at,
        note: r.note,
        items: r.details.map((d) => ({
          product_code: d.product?.product_code,
          product_name: d.product?.name,
          qty: d.expected_quantity,
          unit: d.product?.unit,
        })),
      })),
    });
  } catch (error) {
    console.error('Error loading autonomous logs:', error);
    return res.status(500).json({ success: false, error: 'Không thể tải nhật ký quyết định tự động của AI.' });
  }
};

// PATCH /api/inventory/lots/:detailId/expiry — Chủ kho chỉnh tay HSD / NSX của lô hàng
exports.updateLotExpiry = async (req, res) => {
  try {
    const detailId = Number(req.params.detailId);
    const { expiry_date, mfg_date } = req.body;
    if (!detailId || !expiry_date) {
      return res.status(400).json({ success: false, error: 'Vui lòng nhập ngày hết hạn hợp lệ.' });
    }
    const expDateObj = new Date(expiry_date);
    if (Number.isNaN(expDateObj.getTime())) {
      return res.status(400).json({ success: false, error: 'Định dạng ngày hết hạn không hợp lệ.' });
    }
    const data = { expiry_date: expDateObj };
    if (mfg_date) {
      const mfgObj = new Date(mfg_date);
      if (!Number.isNaN(mfgObj.getTime())) data.mfg_date = mfgObj;
    }

    const updated = await prisma.importDetail.update({
      where: { id: detailId },
      data,
    });
    return res.json({ success: true, lot: updated, message: 'Đã cập nhật hạn sử dụng lô hàng.' });
  } catch (error) {
    console.error('Error updating lot expiry:', error);
    return res.status(500).json({ success: false, error: 'Không thể cập nhật hạn sử dụng của lô.' });
  }
};

// POST /api/inventory/ai-feedback
exports.postAiFeedback = async (req, res) => {
  try {
    const {
      feature_type,
      product_id,
      supplier_id,
      scenario,
      user_action,
      recommended_value,
      final_value,
      note,
    } = req.body;

    if (!feature_type || !user_action) {
      return res.status(400).json({ success: false, error: 'Thiếu feature_type hoặc user_action.' });
    }

    const created = await recordAiFeedback({
      feature_type,
      product_id,
      supplier_id,
      scenario,
      user_action,
      recommended_value,
      final_value,
      note,
      user_id: req.user?.id || null,
      prismaInstance: prisma,
    });

    return res.status(201).json({ success: true, log: created });
  } catch (error) {
    console.error('Error recording AI feedback:', error);
    return res.status(500).json({ success: false, error: 'Không thể lưu phản hồi tương tác AI.' });
  }
};

// GET /api/inventory/ai-feedback/stats
exports.getAiFeedbackStatistics = async (req, res) => {
  try {
    const stats = await getAiFeedbackStats(prisma);
    return res.json({ success: true, stats });
  } catch (error) {
    console.error('Error getting AI feedback stats:', error);
    return res.status(500).json({ success: false, error: 'Không thể tải thống kê phản hồi AI.' });
  }
};
