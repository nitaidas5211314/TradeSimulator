import { describe, expect, it } from "vitest";
import {
  computePosition,
  liquidationPriceOf,
  marginForLiquidation,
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
