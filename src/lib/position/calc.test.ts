import { describe, expect, it } from "vitest";
import {
  computePosition,
  liquidationPriceOf,
  marginForLiquidation,
  planFundingFees,
  planMarginTranches,
  topUpToLiquidation,
  validatePositionInput,
  type PositionInput,
} from "./calc";

const base: PositionInput = {
  asset: "linear",
  mode: "plan",
  side: "long",
  entryPrice: 100,
  qty: 1,
  markPrice: 100,
  leverage: 10,
  maintenanceMarginRate: 0.005,
  feeRate: 0.0005,
  margin: 0,
};

describe("现货", () => {
  it("按买入价与数量计算成本与盈亏", () => {
    const r = computePosition({ ...base, asset: "spot", leverage: 1 })!;
    expect(r.notional).toBeCloseTo(100);
    expect(r.initialMargin).toBeCloseTo(100);
    expect(r.openFee).toBeCloseTo(0.05);
    expect(r.totalCost).toBeCloseTo(100.05);
    expect(r.liquidationPrice).toBeNull();
    expect(r.roe).toBeCloseTo(0);

    const up = computePosition({ ...base, asset: "spot", leverage: 1, mode: "existing", markPrice: 110 })!;
    expect(up.unrealizedPnl).toBeCloseTo(10);
    expect(up.equity).toBeCloseTo(110);
    expect(up.roe).toBeCloseTo(10 / 100.05);
    expect(up.netPnl).toBeCloseTo(10 - 0.05 - 0.055);
  });
});

describe("U本位合约", () => {
  it("10 倍多单强平价与权益校验", () => {
    const r = computePosition(base)!;
    expect(r.initialMargin).toBeCloseTo(10);
    expect(r.liquidationPrice).toBeCloseTo(90 / 0.995);

    const liq = r.liquidationPrice!;
    const equity = r.margin + (liq - r.entryPrice) * r.qty;
    expect(equity).toBeCloseTo(liq * r.qty * 0.005);
    expect(r.liquidationDistance).toBeCloseTo((100 - liq) / 100);
  });

  it("10 倍空单强平价", () => {
    const r = computePosition({ ...base, side: "short" })!;
    expect(r.liquidationPrice).toBeCloseTo(110 / 1.005);
    const liq = r.liquidationPrice!;
    expect(r.margin + (r.entryPrice - liq) * r.qty).toBeCloseTo(liq * r.qty * 0.005);
  });

  it("指定强平价反推所需保证金", () => {
    const r = computePosition(base)!;
    const required = marginForLiquidation("linear", "long", 100, 1, 85, 0.005)!;
    expect(required).toBeCloseTo(100 - 85 * 0.995);

    const topUp = topUpToLiquidation(r, 85, 0.005)!;
    expect(topUp.requiredMargin).toBeCloseTo(required);
    expect(topUp.delta).toBeCloseTo(required - 10);
    expect(topUp.feasible).toBe(true);
    expect(liquidationPriceOf("linear", "long", 100, 1, topUp.requiredMargin, 0.005)).toBeCloseTo(85);
  });

  it("目标价在开仓价上方时不构成有效强平价", () => {
    const r = computePosition(base)!;
    const topUp = topUpToLiquidation(r, 105, 0.005)!;
    expect(topUp.feasible).toBe(false);
    expect(topUp.requiredMargin).toBe(0);
    expect(topUp.delta).toBeLessThan(0);
  });

  it("已有仓位按当前价计算浮盈与保证金率", () => {
    const r = computePosition({ ...base, mode: "existing", markPrice: 110 })!;
    expect(r.unrealizedPnl).toBeCloseTo(10);
    expect(r.equity).toBeCloseTo(20);
    expect(r.roe).toBeCloseTo(1);
    expect(r.marginRatio).toBeCloseTo((110 * 0.005) / 20);
    expect(r.effectiveLeverage).toBeCloseTo(10);
  });

  it("已有仓位直接指定保证金会把强平价推远", () => {
    const before = computePosition(base)!;
    const after = computePosition({ ...base, mode: "existing", markPrice: 100, margin: 15 })!;
    expect(after.initialMargin).toBeCloseTo(10);
    expect(after.margin).toBeCloseTo(15);
    expect(after.addedMargin).toBeCloseTo(5);
    expect(after.liquidationPrice!).toBeLessThan(before.liquidationPrice!);
    expect(after.effectiveLeverage).toBeCloseTo(100 / 15);
    expect(after.riskLevel).toBe("safe");
  });

  it("预估开仓与现货忽略指定保证金", () => {
    const plan = computePosition({ ...base, margin: 5 })!;
    expect(plan.margin).toBeCloseTo(10);
    expect(plan.addedMargin).toBe(0);

    const spot = computePosition({ ...base, asset: "spot", leverage: 1, margin: 50 })!;
    expect(spot.margin).toBeCloseTo(100);
  });

  it("保证金留空或为 0 时按杠杆推导", () => {
    expect(computePosition({ ...base, mode: "existing", margin: Number.NaN })!.margin).toBeCloseTo(10);
    expect(computePosition({ ...base, mode: "existing", margin: 0 })!.margin).toBeCloseTo(10);
  });
});

describe("币本位合约", () => {
  it("10 倍多单：保证金以 BTC 计，强平价符合反向合约公式", () => {
    const r = computePosition({ ...base, asset: "inverse" })!;
    expect(r.marginUnit).toBe("BTC");
    expect(r.initialMargin).toBeCloseTo(0.1);
    expect(r.contracts).toBeCloseTo(100);
    expect(r.liquidationPrice).toBeCloseTo(91.36363636, 6);

    const liq = r.liquidationPrice!;
    const equity = r.margin + r.contracts * (1 / r.entryPrice - 1 / liq);
    expect(equity).toBeCloseTo((r.contracts / liq) * 0.005);
  });

  it("10 倍空单强平价", () => {
    const r = computePosition({ ...base, asset: "inverse", side: "short" })!;
    expect(r.liquidationPrice).toBeCloseTo(99.5 / 0.9);
    const liq = r.liquidationPrice!;
    expect(r.margin + r.contracts * (1 / liq - 1 / r.entryPrice)).toBeCloseTo((r.contracts / liq) * 0.005);
  });

  it("价格上涨 10% 时多单盈亏折合 USDT 与线性合约一致", () => {
    const r = computePosition({ ...base, asset: "inverse", mode: "existing", markPrice: 110 })!;
    expect(r.unrealizedPnl).toBeCloseTo(10 / 110, 6);
    expect(r.unrealizedPnlUsd).toBeCloseTo(10, 6);
  });

  it("指定强平价反推保证金可回代", () => {
    const r = computePosition({ ...base, asset: "inverse" })!;
    const topUp = topUpToLiquidation(r, 80, 0.005)!;
    expect(topUp.feasible).toBe(true);
    expect(topUp.requiredMargin).toBeGreaterThan(r.margin);
    expect(liquidationPriceOf("inverse", "long", 100, 1, topUp.requiredMargin, 0.005)).toBeCloseTo(80);
  });

  it("已有仓位可直接指定 BTC 保证金", () => {
    const r = computePosition({ ...base, asset: "inverse", mode: "existing", margin: 0.25 })!;
    expect(r.initialMargin).toBeCloseTo(0.1);
    expect(r.margin).toBeCloseTo(0.25);
    expect(r.addedMargin).toBeCloseTo(0.15);
    expect(r.effectiveLeverage).toBeCloseTo(100 / (0.25 * 100));
  });

  it("实际杠杆按保证金折合 USDT 计算", () => {
    const r = computePosition({ ...base, asset: "inverse" })!;
    expect(r.effectiveLeverage).toBeCloseTo(10);
    const topUp = topUpToLiquidation(r, 80, 0.005)!;
    expect(topUp.requiredMarginRatio).toBeCloseTo((topUp.requiredMargin * r.markPrice) / r.notional);
    expect(topUp.resultingLeverage).toBeCloseTo(r.notional / (topUp.requiredMargin * r.markPrice));
  });

  it("空单强平价必须高于开仓价", () => {
    const r = computePosition({ ...base, asset: "inverse", side: "short" })!;
    expect(topUpToLiquidation(r, 95, 0.005)!.feasible).toBe(false);
    expect(topUpToLiquidation(r, 120, 0.005)!.feasible).toBe(true);
  });
});

describe("参数校验", () => {
  it("拒绝非法杠杆与价格", () => {
    expect(validatePositionInput({ ...base, leverage: 0 })).not.toBeNull();
    expect(validatePositionInput({ ...base, leverage: 126 })).not.toBeNull();
    expect(validatePositionInput({ ...base, entryPrice: 0 })).not.toBeNull();
    expect(validatePositionInput({ ...base, qty: Number.NaN })).not.toBeNull();
    expect(validatePositionInput({ ...base, mode: "existing", markPrice: 0 })).not.toBeNull();
    expect(validatePositionInput({ ...base, margin: -1 })).not.toBeNull();
    expect(validatePositionInput(base)).toBeNull();
  });

  it("缺少保证金时无法给出强平价", () => {
    expect(liquidationPriceOf("linear", "long", 100, 1, 0, 0.005)).toBeNull();
    expect(liquidationPriceOf("spot", "long", 100, 1, 100, 0.005)).toBeNull();
  });
});

describe("分批补保证金（币本位）", () => {
  const planBase = {
    side: "long" as const,
    entryPrice: 107675,
    qty: 107143 / 107675,
    baseMargin: 1.256411,
    maintenanceMarginRate: 0.005,
    targetPrice: 40000,
    markPrice: 52945.52,
  };

  it("逐笔累计 BTC 并推演强平价", () => {
    const plan = planMarginTranches({
      ...planBase,
      tranches: [
        { price: 50000, usdt: 5000 },
        { price: 48000, usdt: 5000 },
        { price: 45000, usdt: 5000 },
      ],
    });

    expect(plan.totalUsdt).toBeCloseTo(15000);
    expect(plan.totalBtc).toBeCloseTo(0.3152778, 6);
    expect(plan.averagePrice).toBeCloseTo(47577.09, 2);
    expect(plan.rows).toHaveLength(3);
    expect(plan.rows[0].liquidationAfter).toBeCloseTo(45792.08, 2);
    expect(plan.rows[1].liquidationAfter).toBeCloseTo(43849.61, 2);
    expect(plan.rows[2].liquidationAfter).toBeCloseTo(41951.42, 2);
    expect(plan.rows.every((row) => !row.blocked)).toBe(true);
  });

  it("按目标强平价给出 BTC 与 USDT 缺口", () => {
    const plan = planMarginTranches({
      ...planBase,
      tranches: [
        { price: 50000, usdt: 5000 },
        { price: 48000, usdt: 5000 },
        { price: 45000, usdt: 5000 },
      ],
    });

    expect(plan.requiredMargin).toBeCloseTo(1.6969087, 6);
    expect(plan.gapBtc).toBeCloseTo(0.1252199, 6);
    expect(plan.gapUsd).toBeCloseTo(6629.83, 1);
  });

  it("买入价越过补前强平价时标记先强平", () => {
    const plan = planMarginTranches({
      ...planBase,
      tranches: [{ price: 45000, usdt: 5000 }],
    });
    expect(plan.rows[0].blocked).toBe(true);
  });

  it("忽略未填完的行，空单方向同样适用", () => {
    const plan = planMarginTranches({
      ...planBase,
      side: "short",
      targetPrice: 120000,
      tranches: [
        { price: Number.NaN, usdt: 5000 },
        { price: 110000, usdt: 5000 },
      ],
    });

    expect(plan.rows[0].valid).toBe(false);
    expect(plan.rows[0].btc).toBe(0);
    expect(plan.totalBtc).toBeCloseTo(5000 / 110000, 8);
    expect(plan.targetFeasible).toBe(true);
    expect(plan.gapBtc).not.toBeNull();
    expect(plan.gapBtc!).toBeLessThan(0);
  });

  it("目标价缺失时不给出缺口", () => {
    const plan = planMarginTranches({
      ...planBase,
      targetPrice: Number.NaN,
      tranches: [{ price: 50000, usdt: 5000 }],
    });
    expect(plan.targetFeasible).toBe(false);
    expect(plan.requiredMargin).toBeNull();
    expect(plan.gapBtc).toBeNull();
    expect(plan.gapUsd).toBeNull();
  });
});

describe("币本位资金费", () => {
  const HOUR = 3_600_000;
  const entry = Date.UTC(2026, 0, 1, 5, 30); // 05:30 UTC，第一次结算在 08:00
  const fundingBase = {
    side: "long" as const,
    notional: 60000, // 张数 = 美元面值
    rate: 0.0001, // 0.01%
    intervalHours: 8,
    entryTime: entry,
    exitTime: entry + 48 * HOUR,
    now: entry,
    price: 60000,
    margin: 0.01,
  };

  it("按 UTC 整点对齐逐期展开并区分已结算 / 待结算", () => {
    const plan = planFundingFees({ ...fundingBase, now: entry + 30 * HOUR })!;

    // 48 小时内跨越 08:00 / 16:00 / 24:00 / 32:00 / 40:00 / 48:00 共 6 期
    expect(plan.count).toBe(6);
    expect(plan.rows[0].time).toBe(Date.UTC(2026, 0, 1, 8));
    expect(plan.rows[1].time).toBe(Date.UTC(2026, 0, 1, 16));
    expect(plan.rows.every((row) => (row.time / (8 * HOUR)) % 1 === 0)).toBe(true);

    // now = 开仓 + 30h，已结算 08:00 / 16:00 / 24:00 与次日 08:00（开仓 + 26.5h）
    expect(plan.settledCount).toBe(4);
    expect(plan.pendingCount).toBe(2);
    expect(plan.rows[3].settled).toBe(true);
    expect(plan.rows[4].settled).toBe(false);
  });

  it("每期资金费 = 张数 × 费率 ÷ 结算价，多单在正费率下支出", () => {
    const plan = planFundingFees(fundingBase)!;
    const perPeriod = (60000 * 0.0001) / 60000; // 0.0001 BTC
    expect(plan.perPeriodBtc).toBeCloseTo(-perPeriod, 10);
    expect(plan.rows[0].feeBtc).toBeCloseTo(-perPeriod, 10);
    expect(plan.totalBtc).toBeCloseTo(-perPeriod * 6, 10);
    expect(plan.totalUsd).toBeCloseTo(plan.totalBtc * 60000, 6);
    expect(plan.rows[5].cumulativeBtc).toBeCloseTo(-perPeriod * 6, 10);
    expect(plan.settledBtc + plan.pendingBtc).toBeCloseTo(plan.totalBtc, 12);
  });

  it("空单在正费率下收取，负费率则多单收取", () => {
    const short = planFundingFees({ ...fundingBase, side: "short" })!;
    expect(short.perPeriodBtc).toBeCloseTo(0.0001, 10);

    const negative = planFundingFees({ ...fundingBase, rate: -0.0001 })!;
    expect(negative.perPeriodBtc).toBeCloseTo(0.0001, 10);
    expect(negative.totalBtc).toBeGreaterThan(0);
  });

  it("每日与年化占用、占保证金比例", () => {
    const plan = planFundingFees(fundingBase)!;
    // 8h 周期，每期 0.0001 BTC，支出为负
    expect(plan.perDayBtc).toBeCloseTo(-0.0003, 10);
    expect(plan.annualizedRoe).toBeCloseTo((-0.0003 * 365) / 0.01, 8);
    expect(plan.marginRatio).toBeCloseTo(-0.0006 / 0.01, 8);
  });

  it("平仓时间早于第一次结算时没有资金费", () => {
    const plan = planFundingFees({ ...fundingBase, exitTime: entry + 2 * HOUR })!;
    expect(plan.count).toBe(0);
    expect(plan.totalBtc).toBe(0);
    expect(plan.rows).toHaveLength(0);
  });

  it("有交易所记录时按当期费率与标记价结算，未来期间沿用最近费率", () => {
    const plan = planFundingFees({
      ...fundingBase,
      now: entry + 20 * HOUR,
      rates: [
        { time: Date.UTC(2026, 0, 1, 8), rate: 0.0002, markPrice: 61000 },
        { time: Date.UTC(2026, 0, 1, 16), rate: -0.0001, markPrice: 59000 },
      ],
    })!;

    // 前两期用交易所记录：BTC 折算价分别是 61000 / 59000
    expect(plan.matchedCount).toBe(2);
    expect(plan.rows[0].fromMarket).toBe(true);
    expect(plan.rows[0].rate).toBeCloseTo(0.0002, 10);
    expect(plan.rows[0].price).toBe(61000);
    expect(plan.rows[0].feeBtc).toBeCloseTo(-(60000 * 0.0002) / 61000, 10);

    expect(plan.rows[1].rate).toBeCloseTo(-0.0001, 10);
    expect(plan.rows[1].feeBtc).toBeCloseTo((60000 * 0.0001) / 59000, 10);

    // 第三期（次日 00:00）无记录：沿用最近一期费率，价格回到假设值
    expect(plan.rows[2].fromMarket).toBe(false);
    expect(plan.rows[2].rate).toBeCloseTo(-0.0001, 10);
    expect(plan.rows[2].price).toBe(60000);
  });

  it("记录时间与整点偏差超过 30 分钟时不匹配", () => {
    const plan = planFundingFees({
      ...fundingBase,
      now: entry + 48 * HOUR,
      rates: [{ time: Date.UTC(2026, 0, 1, 9), rate: 0.0005, markPrice: 60000 }],
    })!;
    expect(plan.matchedCount).toBe(0);
    expect(plan.rows[0].rate).toBeCloseTo(0.0001, 10);
  });

  it("参数非法时返回 null", () => {
    expect(planFundingFees({ ...fundingBase, price: 0 })).toBeNull();
    expect(planFundingFees({ ...fundingBase, intervalHours: 0 })).toBeNull();
    expect(planFundingFees({ ...fundingBase, exitTime: entry })).toBeNull();
    expect(planFundingFees({ ...fundingBase, notional: Number.NaN })).toBeNull();
  });
});
