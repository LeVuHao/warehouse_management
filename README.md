<div align="center">

# 📦 Smart WMS — Hệ thống Quản lý Kho Thông minh & AI Khuyến nghị Tự động

**Đồ án Cuối kỳ Môn Phát triển các Hệ thống Thông minh — Học viện Công nghệ Bưu chính Viễn thông (PTIT TP.HCM)**  
**Giảng viên hướng dẫn:** ThS. Nguyễn Ngọc Duy · **Lớp:** D23CQCNPM02-N · **Học kỳ I (2026 – 2027)**

<p>
  <img src="https://img.shields.io/badge/Next.js-16_App_Router-000000?style=for-the-badge&logo=next.js&logoColor=white" alt="Next.js 16" />
  <img src="https://img.shields.io/badge/Node.js-Express_API-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js Express" />
  <img src="https://img.shields.io/badge/Prisma-Neon_PostgreSQL-2D3748?style=for-the-badge&logo=prisma&logoColor=white" alt="Prisma Neon PostgreSQL" />
  <img src="https://img.shields.io/badge/Google-Gemini_Flash-4285F4?style=for-the-badge&logo=google&logoColor=white" alt="Google Gemini" />
  <img src="https://img.shields.io/badge/Jest-26%2F26_PASSED-C21325?style=for-the-badge&logo=jest&logoColor=white" alt="Jest 26/26" />
  <img src="https://img.shields.io/badge/Build-18%2F18_Routes-0EA5E9?style=for-the-badge&logo=vercel&logoColor=white" alt="Build 18/18" />
</p>

**[🌐 Live Demo (Vercel)](https://quan-ly-kho-hang-vnqv.vercel.app)** · **[⚙️ Backend Health (Render)](https://wms-backend-fsyd.onrender.com/api/health)** · **[📁 GitHub Repository](https://github.com/LeVuHao/Warehouse-Management)**

> **Tài khoản demo thống nhất (`admin`):** `admin` / `admin123`

</div>

---

## ✨ Tổng quan Hệ thống

**Smart WMS** là hệ thống quản lý kho hàng tiêu dùng nhanh đóng gói (**FMCG**, vòng đời ≥ 4 tháng) tích hợp **Hybrid AI 3 tầng** theo mô hình tác tử thông minh (**PEAS**). Thay vì chỉ ghi nhận nhập – xuất – tồn theo ngưỡng tĩnh `min_stock`, hệ thống vận hành một vòng lặp hỗ trợ ra quyết định khép kín:

* **Nhận thức dữ liệu thật (Sensors):** đọc trực tiếp SQL Views (`v_stock_balance`, `v_lot_stock`), hàng đang vận chuyển (`IN_TRANSIT`), sức chứa còn trống của từng kệ (`locations`), `NSX/HSD` từng lô, lịch sử xuất bán 30 ngày và nhật ký phản hồi `ai_feedback_logs`.
* **Suy luận toán học & học thích nghi (Reasoning & Learning):** kết hợp dự báo **`WMA + TrendFactor`** (chọn theo Backtest thực nghiệm, đối chứng `Damped Holt`), tồn kho an toàn thống kê (**`z × σ_d × √LT_eff`**), phân bổ kệ Zone (**`Risk-Prioritized Greedy`**), xếp hạng nhà cung cấp đa tiêu chí **`[0..100]`**, và học ưu tiên bằng **`Feature-based Online Pairwise Logistic Regression + L2`**.
* **Tự ra quyết định có kiểm soát & giải thích được (Actuators, XAI & Fault Tolerance):** tự lập phiếu `[AI-AUTO]` ở trạng thái **`IN_TRANSIT`** (chưa cộng tồn kho), tự hoãn chống đặt trùng (`HOLD_ORDER`), phân tầng xử lý hạn dùng **`FEFO`** (`< 10 tháng` vs `≥ 10 tháng`), tích hợp **Domain-Trained Gemini** (`System Instruction` + `Dynamic Few-Shot` + `Guardrails ±30%`) và **`Rule-based Fallback`** khi mất API ngoài.

### Phạm vi & Quy mô Dữ liệu
| Thành phần | Quy mô | Ghi chú |
| :--- | :---: | :--- |
| **Vai trò vận hành** | `1` (`admin`) | Hợp nhất Quản lý kiêm Thủ kho: nhập QC + QR, xuất FEFO/trả NCC, duyệt AI, chỉnh tay `%` & HSD. |
| **Danh mục sản phẩm** | `22` SKU | 3 nhóm FMCG đóng gói (Thực phẩm khô & Nhu yếu phẩm, Đồ uống & Bánh kẹo, Hóa mỹ phẩm); vòng đời `4–24` tháng. |
| **Hệ thống kệ lưu trữ** | `6` kệ / `3` Zones | Chia đều A/B trong mỗi Zone; tổng sức chứa `1.200–2.000` đơn vị/Zone. |
| **Nhà cung cấp** | `9` NCC | TP.HCM – Đồng Nai (`Vinamilk`, `Masan`, `Acecook`, `KIDO`, `Unilever`, `Nestlé`, `Coca-Cola`, `Suntory PepsiCo`, `L'Oreal`); `48` mức giá hợp đồng cạnh tranh. |
| **Lịch sử giao dịch mẫu** | `30` ngày | `36` phiếu nhập (`PN_IN_TRANSIT_01` + lịch sử nhiều kỳ), `104` phiếu xuất (`544` dòng chi tiết), `5` bản ghi `ai_feedback_logs`. |

---

## 🧠 Kiến trúc Hybrid AI (5 Động cơ Khép kín)

```mermaid
flowchart TD
    DB[("Neon PostgreSQL\nv_stock_balance · v_lot_stock · locations\nimport/export 30d · ai_feedback_logs")]
    CTX["Ngữ cảnh ngoại cảnh\nNORMAL · RAINY_SEASON · WEEKEND_PEAK"]

    E1["1. Learned Warehouse Profile\nFeature-based Pairwise Logistic Regression + L2\n(15 epochs · λ=0.05 · η=0.08)"]
    E2["2. Demand, Safety Stock & Dynamic ROP\nWMA+Trend (0.5/0.3/0.2) · z·σ_d·√LT_eff\nRisk-Prioritized Greedy Zone Allocation"]
    E3["3. Multi-Criteria Supplier Ranking [0..100]\nGiá · Lead Time hiệu dụng · QC lịch sử · Cự ly"]
    E4["4. Autonomous Decision Engine\nAUTO_ORDER (IN_TRANSIT) · HOLD_ORDER\nSUGGEST_APPROVAL (Chống trùng 12h theo SKU)"]
    E5["5. FEFO Expiry Monitor & Domain-Trained Gemini\nExpiryRiskIndex · Phân tầng 10 tháng\nFew-Shot · Guardrails ±30% · Rule Fallback"]

    UI["Next.js 16 Dashboard (Single-Admin)\n/dashboard · /replenishments · /inventory · /alerts · Copilot"]

    DB --> E1
    DB --> E2
    CTX --> E2
    E1 --> E3
    E2 --> E3
    E2 --> E4
    E3 --> E4
    DB --> E5
    CTX --> E5
    E4 --> E5
    E4 --> UI
    E5 --> UI
    UI -- "ACCEPTED / MODIFIED / REJECTED\n(Đổi NCC · Sửa SL · Sửa % / HSD)" --> DB
```

### Chi tiết 5 Động cơ AI (`backend/services/`)

| # | Động cơ | Đầu vào chính | Xử lý & Ràng buộc an toàn | Đầu ra |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Học hồ sơ ưu tiên kho** (`computePreferencesFromLogs`) | Tối đa `100` bản ghi `ai_feedback_logs` *(chỉ lấy `ACCEPTED`, `MODIFIED`, `REJECTED` của `REPLENISHMENT` — tách khỏi `AUTO_EXECUTED` & `LIQUIDATION`)* | Rút **vector chênh lệch đặc trưng thật** `(dxSpeed, dxPrice)` trên `supplier_product_prices` giữa NCC được chọn và mặt bằng NCC cạnh tranh; `15` vòng Gradient Ascent có điều chuẩn L2 (`λ = 0.05`, `η = 0.08`); kẹp `speed_bias ∈ [−0.10, +0.12]`, `order_qty_bias ∈ [0.80, 1.25]`. | Trọng số thích nghi `(Giá, Tốc độ, QC, Cự ly)`, `order_qty_bias`, `training_loss_bce`. |
| **2** | **Dự báo nhu cầu & Dynamic ROP** (`calculateDynamicInventoryRisk` — *1 nguồn sự thật duy nhất*) | Xuất `SELL` 30 ngày, `incoming_stock`, `locations`, kịch bản mùa vụ | `WMA = 0.5×D7d + 0.3×D8–15d + 0.2×D16–30d`, nhân `TrendFactor ∈ [0.75, 1.35]` và hệ số mùa vụ (`DRY_STOCKPILE ×1.20`, `HUMIDITY_SENSITIVE ×0.95`, `STANDARD ×1.05`). **Safety Stock thống kê:** `max(⌈0.25×min_stock⌉, ⌈z×σ_d×√LT_eff⌉)` (`z = 1.28 / 1.65`). **Phân bổ Zone kệ:** `Risk-Prioritized Greedy Allocation`. | `D_adj`, `SS_động`, `ROP_động`, `DTS`, biểu đồ cạn kho 14 ngày kèm dải bất định `±1σ` và `xai_trace`. |
| **3** | **Xếp hạng NCC đa tiêu chí** (`rankSuppliersForProduct`) | `contract_price`, `lead_time_days`, `distance_km`, tỷ lệ đạt QC lịch sử | Chấm điểm `[0..100]` trên 4 trục (`Price`, `Effective Lead Time`, `QC Rate`, `Distance`) theo bộ trọng số đã học L2 (`normal`: 42/25/20/13; `urgent/rainy/weekend`: 25/40/20/15). | Top-3 NCC kèm điểm chi tiết từng tiêu chí & nhãn lý do. |
| **4** | **Tự ra quyết định** (`evaluateAutonomousDecision`) | Tồn, `incoming_stock`, `DTS`, `last_import_qty`, điểm NCC #1, sức chứa Zone | **`HOLD_ORDER`:** đủ tồn đang về / kệ đầy / tiêu thụ chậm (`≤ 0.15/d`).<br>**`AUTO_ORDER`:** `incoming = 0`, NCC `#1 ≥ 82/100`, kệ còn chỗ, **khóa chống trùng 12h đến cấp `(supplier_id, product_id)`**, luôn dừng ở **`IN_TRANSIT`**:<br>• *Mùa mưa đồ khô (`RAINY_10PCT_BUFFER`):* tồn `≤ 20%` lần nhập gần nhất → tự đặt **`10%`** lần nhập gần nhất.<br>• *Nguy cấp (`CRITICAL_STOCKOUT`):* tồn `= 0` hoặc `DTS ≤ 1.2` ngày (trừ nhạy ẩm). | Phiếu nhập `[AI-AUTO]` `IN_TRANSIT`, lệnh `HOLD_ORDER`, hoặc đề xuất `SUGGEST_APPROVAL`. |
| **5** | **FEFO, Domain-Trained Gemini & Copilot** (`gemini.service.js`, `chatAgent.service.js`) | `v_lot_stock` (`available_lot_stock > 0`), `NSX/HSD`, `WMA`, câu hỏi người dùng | **`ExpiryRiskIndex`** (phạt `+0.15` mùa mưa cho hàng nhạy ẩm) & phân tầng tổng hạn `HSD − NSX`:<br>• **`≤ 0d`:** `DISPOSE` (`0%`).<br>• **`< 10 tháng` (`< 300d`):** `OWNER_DECIDE` (`0%`, chủ kho tự quyết `%`).<br>• **`≥ 10 tháng` (`≥ 300d`):** còn `31–90d` giảm **`5%`**, `16–30d` **`15%`**, `8–15d` **`30%`**, `1–7d` **`40%`**.<br>**Gemini:** chuỗi `gemini-3-flash-preview → gemini-flash-latest → gemini-flash-lite-latest`, `temperature = 0.15`, **Dynamic Few-Shot** (4 tiền lệ), **Guardrail kẹp biên `[0.7× .. 1.3×]`** quanh `algo_suggested_qty`, cấm bịa NCC, tự **`Rule-based Fallback`**. | Đề xuất xả hàng/trả NCC/tiêu hủy theo từng lô, câu trả lời Copilot từ **7 nguồn PostgreSQL thật** kèm nút **1-Click**. |

---

## 📊 Kết quả Thực nghiệm & Kiểm chứng (Cập nhật `01/01/2027`)

### 1. Backtesting 5 Mô hình Dự báo (`Hold-out`: Train 23 ngày → Test TB 7 ngày, `n = 12` SKU)
Sau khi loại bỏ bước nhảy nhân tạo ở ngày `−7` (thay bằng hiệu ứng cuối tuần T6–CN và nhiễu tất định) và đồng bộ cùng trọng số `WMA (0.5 / 0.3 / 0.2)` với production:

| Mô hình đối chứng | MAE (đv/ngày) | RMSE | WAPE (%) | Chính xác (`100 − WAPE`) | Ghi chú |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `SMA 23 ngày` *(Baseline)* | `0.64` | `0.89` | `42.7%` | `57.3%` | Trung bình giản đơn |
| `WMA (0.5 / 0.3 / 0.2)` | `0.65` | `0.87` | `43.2%` | `56.8%` | Chưa có hệ số xu hướng |
| **`WMA + TrendFactor` *(Production)*** | **`0.56`** | **`0.77`** | **`37.1%`** | **`62.9%`** | **Tốt nhất — giảm `12.5%` MAE so với SMA** |
| `Damped Holt (Grid α, β, φ=0.85, 7-step)` | `1.40` | `1.58` | `93.3%` | `6.7%` | Nhạy với dao động cuối tuần |
| `Adaptive Blend (70% Holt + 30% WMA+Trend)` | `1.09` | `1.29` | `72.8%` | `27.2%` | Kém ổn định hơn `WMA + TrendFactor` |

> **Quyết định kỹ thuật dựa trên thực nghiệm:** hệ thống sử dụng **`WMA + TrendFactor (0.5 / 0.3 / 0.2)`** làm mô hình vận hành chính vì đạt `MAE`, `RMSE` và `WAPE` thấp nhất trên dữ liệu kiểm chứng công bằng; vẫn giữ `Damped Holt` và `Adaptive Blend` trong bảng đối chứng để theo dõi khi chuỗi lịch sử dài hơn.

### 2. Hồ sơ Học `Feature-based L2` & Sức chứa Kệ Cân đối (Sau `db:seed-demo`)
* **Phản hồi người dùng (`ai_feedback_logs`):** `5` bản ghi (`2 ACCEPTED`, `3 MODIFIED`, `0 REJECTED`) → **Độ tin cậy AI = `70.0%`**.
* **Học L2 đặc trưng thật:** lọc riêng **`3` mẫu bổ sung thủ công** (`3` cặp đặc trưng thật từ `supplier_product_prices`) → Trọng số ngày thường **`Giá 40.1% / Tốc độ 26.9%`**, `order_qty_bias = 0.98×`, `BCE = 0.6889`.
* **Cân đối 6 kệ lưu trữ (`locations.current_occupied` đồng bộ trực tiếp từ `v_lot_stock`):**

| Zone | Kệ A | Kệ B | Tổng sử dụng Zone |
| :--- | :---: | :---: | :---: |
| **Thực phẩm khô & Nhu yếu phẩm** | `TPK-NYP-A`: `336 / 1000` | `TPK-NYP-B`: `424 / 1000` | `760 / 2000` (`38%`) |
| **Đồ uống & bánh kẹo** | `DUBK-A`: `304 / 800` | `DUBK-B`: `385 / 800` | `689 / 1600` (`43%`) |
| **Hóa mỹ phẩm** | `HMP-A`: `429 / 600` | `HMP-B`: `527 / 600` | `956 / 1200` (`80%`) |

### 3. Kiểm thử Tự động & Production Build
* **Backend Jest (`npm test`):** **`26/26 PASSED`** (`0.624s`) — bao phủ tồn kho FEFO, `ExpiryRiskIndex`, `resolveScenarioConfig`, `rankSuppliersForProduct`, `Feature-based L2` (lọc `AUTO_EXECUTED`/`LIQUIDATION`, khớp `#2`, `REJECTED`), `Statistical Safety Stock`, `Zone Greedy Allocation`, `AUTO_ORDER` / `HOLD_ORDER` / `RAINY_10PCT_BUFFER`, `computeExpiryDiscountRule`, `holtDoubleExpForecast`, `Few-Shot`, `Guardrails ±30%`, `OWNER_DECIDE`, và `responseCache`.
* **Frontend ESLint:** **`0 lỗi, 0 cảnh báo`** trên toàn bộ các trang lõi AI & kho.
* **Next.js 16 Production Build:** **`18/18 routes`** biên dịch thành công (`5.0s`).

---

## 🛠️ Điểm nổi bật về Giao diện (Single-Admin UX)

* **`/dashboard`:** `ContextSimulatorBar` (3 kịch bản), biểu đồ cạn kho 14 ngày (`Recharts`), cảnh báo đứt gãy 48h, `xai_trace` từng bước, bảng đối chứng Backtest 5 mô hình (**`WAPE`**, `MAE`, `RMSE`) và nút **Kích hoạt AI Tự quyết định**.
* **`/dashboard/replenishments`:** hiển thị hồ sơ trọng số L2, trạng thái **`HOLD_ORDER`** chống đặt trùng, **Top-3 NCC `[0..100]`**, **ô chỉnh tay số lượng đặt** (ghi thật `MODIFIED` cho `order_qty_bias`) và suy luận `Chain-of-Thought` của Gemini.
* **`/dashboard/inventory`:** xem tồn thực tế song song `Dynamic ROP`; **bấm vào bất kỳ dòng sản phẩm nào** để xổ bảng chi tiết **từng lô chuẩn FEFO** *(mã lô, NCC, còn khả dụng/nhập, **`NSX`**, **`HSD`**, **tổng hạn**, số ngày còn lại và chính sách AI áp cho đúng lô đó)*.
* **`/dashboard/alerts`:** 4 tab *(Tồn thấp, Sắp hết hạn, Đã hết hạn, Tồn lâu)*, đồng hồ đo `ExpiryRiskIndex`, hiển thị **`NSX` + `Hạn X tháng`** ngay dưới `HSD`, hỗ trợ **chỉnh tay HSD** và **chỉnh tay `%` giảm giá** kèm nút **1-Click** xả hàng / trả NCC / tiêu hủy.
* **`AICopilotWidget`:** trợ lý toàn cục truy vấn song song **7 nguồn dữ liệu PostgreSQL thật** + radar thời tiết theo ngữ cảnh, kèm nút tạo phiếu nháp **1-Click**.

---

## 📁 Cấu trúc Thư mục & API Trọng tâm

```text
wms-logistics-system/
├── backend/
│   ├── server.js                              # Express + Socket.IO server (cổng 5001) + auto-invalidate TTL cache
│   ├── db/ensureStockViews.js                 # Tự tạo SQL Views v_stock_balance, v_lot_stock & bảng ai_feedback_logs
│   ├── controllers/
│   │   ├── inventoryController.js             # Forecast, Replenishment (1 nguồn sự thật), Autonomous, Lots NSX/HSD, FEFO
│   │   ├── importController.js                # Nhập kho: IN_TRANSIT -> ARRIVED -> INSPECTING -> COMPLETED + QC + kệ
│   │   ├── exportController.js                # Xuất kho SELL / RETURN / DISPOSE chuẩn FEFO
│   │   └── chatController.js                  # Endpoint AI Warehouse Copilot
│   ├── services/
│   │   ├── inventoryForecastService.js        # Feature-based L2, WMA+Trend, Damped Holt, Statistical SS, Greedy, Autonomous, FEFO
│   │   ├── gemini.service.js                  # Gemini System Instruction + Few-Shot + Guardrails ±30% + Fallback
│   │   └── chatAgent.service.js               # AI Copilot truy vấn 7 nguồn PostgreSQL thời gian thực
│   ├── prisma/
│   │   ├── schema.prisma                      # Schema PostgreSQL (10 bảng + refresh_tokens)
│   │   ├── seed.js                            # Seed 1 admin, 22 SKU, 9 NCC, 48 giá hợp đồng, 6 kệ / 3 Zones
│   │   └── seed_demo_ai.js                    # Seed lịch sử 30d (chia đều kệ A/B), PN_IN_TRANSIT_01 & ai_feedback_logs
│   ├── scripts/exportDataToExcel.js           # Xuất dữ liệu thật từ Neon DB ra 1 file Excel (12 sheets, ẩn password_hash)
│   └── __tests__/stockValidation.test.js      # Bộ Unit Test Jest (26/26 PASSED)
└── frontend/
    └── src/
        ├── lib/api.js                         # Axios client (mặc định http://localhost:5001/api) + JWT refresh
        ├── store/useScenarioStore.js          # Đồng bộ kịch bản mùa vụ toàn hệ thống
        ├── components/
        │   ├── AICopilotWidget.jsx            # Khung AI Copilot kèm Radar Thời tiết & Nút 1-Click
        │   ├── ContextSimulatorBar.jsx        # Thanh chuyển kịch bản (Ổn định / Mùa mưa / Cuối tuần)
        │   └── dashboard/DynamicForecastWidget.js
        └── app/dashboard/
            ├── page.js & DashboardClient.js   # Tổng quan kho, Backtest 5 mô hình (WAPE) & Autonomous AI
            ├── replenishments/page.js         # Top-3 NCC, ô chỉnh tay số lượng & Chain-of-Thought Gemini
            ├── inventory/page.js              # Bảng tồn kho + bấm mở chi tiết từng lô (NSX/HSD/chính sách AI)
            ├── alerts/page.js                 # Giám sát FEFO, hiển thị NSX/HSD, chỉnh tay % giảm & HSD lô
            └── imports/, exports/, products/, suppliers/, users/, profile/
```

### Nhóm API Trọng tâm
| Method | Endpoint | Chức năng |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Kiểm tra trạng thái backend & kết nối Neon PostgreSQL |
| `GET` | `/api/inventory` | Tồn kho thực tế kèm `dynamic_rop`, `days_to_stockout`, `risk_level` |
| `GET` | `/api/inventory/lots/:productId` | Chi tiết từng lô FEFO: `batch_code`, `mfg_date` (NSX), `expiry_date` (HSD), `total_shelf_life_days`, `discount_rule` |
| `PATCH` | `/api/inventory/lots/:detailId/expiry` | Chủ kho chỉnh tay ngày hết hạn (`expiry_date`) của từng lô |
| `GET` | `/api/inventory/replenishments/suggestions` | Đề xuất bổ sung hàng dùng chung `calculateDynamicInventoryRisk()` |
| `GET` | `/api/inventory/replenishments/ai-suggest` | Phân tích Gemini (`Few-Shot + Guardrails ±30% + Fallback`) + Top-3 NCC |
| `POST` / `GET` | `/api/inventory/ai-autonomous/run` · `/logs` | Thực thi `AUTO_ORDER` (chống trùng 12h theo cặp SKU–NCC) & xem nhật ký |
| `GET` | `/api/inventory/alerts` · `/alerts/ai-liquidation` | Cảnh báo `ExpiryRiskIndex` & tư vấn xả hàng phân tầng 10 tháng |
| `GET` | `/api/inventory/forecast/risk-48h` · `/runout` | Top nguy cơ đứt kho 48h & dự phóng cạn kho 14 ngày kèm `xai_trace` |
| `GET` | `/api/inventory/forecast/backtest` | Đối chứng 5 mô hình (`MAE`, `RMSE`, `WAPE`, `MAPE`) & `learned_profile` |
| `POST` / `GET` | `/api/inventory/ai-feedback` · `/stats` | Lưu phản hồi người dùng & thống kê độ tin cậy AI |
| `POST` | `/api/chat` | Trợ lý AI Warehouse Copilot tra cứu PostgreSQL thật |

---

## 🚀 Hướng dẫn Cài đặt, Xuất Dữ liệu & Kiểm thử Local

### 1. Backend (`Node.js` + `Express` + `Prisma` + `Neon PostgreSQL`)
Đảm bảo `backend/.env` đã có `DATABASE_URL`, `JWT_SECRET`, `PORT=5001` và `GEMINI_API_KEY` *(tùy chọn — bỏ trống vẫn chạy đầy đủ bằng `Rule-based Fallback`)*.
```bash
cd backend
npm install
npx prisma generate
npx prisma db push
npx prisma db seed
npm run db:seed-demo            # Nạp lịch sử 30d mới, chia đều kệ A/B & đồng bộ current_occupied
node scripts/exportDataToExcel.js  # (Tùy chọn) Xuất SmartWMS_Data_Nhom27.xlsx (12 sheets, ẩn mật khẩu)
npm test                        # Chạy Jest Unit Test (26/26 PASSED)
npm run dev                     # Chạy tại http://localhost:5001
```

### 2. Frontend (`Next.js 16` + `Tailwind CSS`)
Đảm bảo `frontend/.env` (hoặc `.env.local`) trỏ `NEXT_PUBLIC_API_URL=http://localhost:5001/api`.
```bash
cd frontend
npm install
npx eslint src/components/AICopilotWidget.jsx src/components/dashboard/DynamicForecastWidget.js src/app/dashboard/page.js src/app/dashboard/replenishments/page.js src/app/dashboard/alerts/page.js src/app/dashboard/inventory/page.js
npm run build                   # Biên dịch production (18/18 routes)
npm run dev                     # Chạy tại http://localhost:3000
```

> **Lưu ý bảo mật:** Không bao giờ commit hoặc chia sẻ file `backend/.env` (chứa `DATABASE_URL`, `JWT_SECRET`, `GEMINI_API_KEY`). Khi nộp bài chỉ chia sẻ `.env.example` và file dữ liệu đã ẩn mật khẩu (`SmartWMS_Data_Nhom27.xlsx`).

---

## 👥 Thành viên Nhóm thực hiện

| STT | MSSV | Họ và tên | Vai trò & Phân hệ chính |
| :---: | :---: | :--- | :--- |
| 1 | `N23DCCN154` | **Lê Vũ Hảo** *(Nhóm trưởng)* | AI Giám sát Hạn dùng FEFO (`/dashboard/alerts`, chi tiết từng lô NSX/HSD), AI Copilot Chatbot, Quản lý Phiếu xuất kho, Điều phối & Deploy |
| 2 | `N23DCCN163` | **Võ Gia Huy** | AI Khuyến nghị Nhập hàng (`WMA+Trend`, `Statistical SS`, `Zone Greedy`, `AUTO_ORDER / HOLD_ORDER`), Xếp hạng NCC & Học L2, Quản lý Phiếu nhập QC |
| 3 | `N23DCCN159` | **Sang Xuân Hùng** | Dashboard Tổng quan & Backtest 5 mô hình (`WAPE`), `ContextSimulatorBar` & `xai_trace`, Chuẩn hóa dữ liệu & CRUD SP / NCC / Bản đồ |

---

<div align="center">
  <sub>Phát triển phục vụ môn học <strong>Phát triển các Hệ thống Thông minh</strong> — PTIT TP.HCM (2026–2027)</sub>
</div>
