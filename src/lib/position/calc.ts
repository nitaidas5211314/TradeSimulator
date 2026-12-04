// 仓位管理：现货 / U本位（线性）/ 币本位（反向）三种资产的开仓成本、
// 浮动盈亏、强平价，以及「把强平价推到指定价位需要多少保证金」的反推。
//
// 统一约定
// - 价格以 USDT 计，数量以 BTC 计，名义价值以 USD 计
// - U本位：名义价值 = 价格 × 数量，保证金以 USDT 计
// - 币本位：1 张 = 1 美元面值，张数 = 名义价值，保证金与盈亏以 BTC 计
// - 逐仓保证金，强平条件为「账户权益 ≤ 维持保证金」
// - 未计手续费、资金费与维持保证金档位对强平价的影响，实际强平会略早于计算值

export type AssetClass = "spot" | "linear" | "inverse";
export type PositionSide = "long" | "short";
export type PositionMode = "plan" | "existing";
export type RiskLevel = "safe" | "watch" | "danger";

export const ASSET_CLASS_LABEL: Record<AssetClass, string> = {
  spot: "现货",
  linear: "U本位合约",
  inverse: "币本位合约",
};

/** 保证金计价单位：币本位以 BTC 计 */
export const MARGIN_UNIT: Record<AssetClass, "USDT" | "BTC"> = {
  spot: "USDT",
  linear: "USDT",
  inverse: "BTC",
};

export interface PositionInput {
  asset: AssetClass;
  mode: PositionMode;
  side: PositionSide;
  /** 计划买入价 / 开仓均价 */
  entryPrice: number;
  /** BTC 数量 */
  qty: number;
  /** 当前标记价，已有仓位模式使用；预估开仓按开仓价计 */
  markPrice: number;
  /** 杠杆倍数，现货固定按 1 处理 */
  leverage: number;
  /** 维持保证金率，小数（0.005 = 0.5%） */
  maintenanceMarginRate: number;
  /** 单边手续费率，小数 */
  feeRate: number;
  /**
   * 已有仓位可直接指定保证金，单位同 MARGIN_UNIT。
   * 不填（NaN / <= 0）时按「名义价值 / 杠杆」推导；预估开仓模式忽略该字段。
   */
  margin?: number;
}

export interface MarkToMarket {
  price: number;
  /** 未实现盈亏，保证金单位 */
  unrealizedPnl: number;
  /** 未实现盈亏折合 USDT */
  unrealizedPnlUsd: number;
  /** 账户权益，保证金单位；现货为持仓市值 */
  equity: number;
  /** 维持保证金，保证金单位 */
  maintenanceMargin: number;
  /** 维持保证金 / 权益，1 即触发强平；现货为 null */
  marginRatio: number | null;
  /** 持仓名义价值（按当前价） */
  positionValue: number;
}

export interface PositionEstimate {
  asset: AssetClass;
  mode: PositionMode;
  side: PositionSide;
  entryPrice: number;
  markPrice: number;
  qty: number;
  leverage: number;
  /** 名义价值（开仓价） */
  notional: number;
  /** 名义价值（当前价） */
  notionalAtMark: number;
  /** 币本位为合约张数（1 张 = 1 美元）；现货与 U本位为 BTC 数量 */
  contracts: number;
  marginUnit: "USDT" | "BTC";
  /** 按杠杆推导的理论初始保证金 */
  initialMargin: number;
  /** 实际保证金超出理论初始保证金的部分（通常来自补仓） */
  addedMargin: number;
  /** 当前保证金 = 直接指定的保证金，或初始保证金 */
  margin: number;
  openFee: number;
  /** 按当前价预估的平仓手续费 */
  closeFee: number;
  /** 建仓占用资金 = 保证金 + 开仓手续费 */
  totalCost: number;
  maintenanceMargin: number;
  liquidationPrice: number | null;
  /** 现价距强平价的比例，负数表示已击穿 */
  liquidationDistance: number | null;
  unrealizedPnl: number;
  unrealizedPnlUsd: number;
  /** 平仓后净盈亏（含双边手续费），保证金单位 */
  netPnl: number;
  /** 收益率：合约按保证金计，现货按建仓成本计 */
  roe: number | null;
  equity: number;
  /** 名义价值 / 当前保证金 */
  effectiveLeverage: number | null;
  marginRatio: number | null;
  riskLevel: RiskLevel | null;
  maintenanceMarginRate: number;
  feeRate: number;
}

export interface MarginTopUp {
  targetPrice: number;
  /** 该价位所需的总保证金 */
  requiredMargin: number;
  /** > 0 需补充，< 0 可撤出 */
  delta: number;
  /** 目标价是否构成有效强平价（多单须低于开仓价，空单须高于开仓价） */
  feasible: boolean;
  /** 所需保证金占名义价值的比例 */
  requiredMarginRatio: number;
  /** 按所需保证金计算的实际杠杆 */
  resultingLeverage: number | null;
}

const isPositive = (v: number) => Number.isFinite(v) && v > 0;

export function initialMarginOf(asset: AssetClass, notional: number, entryPrice: number, leverage: number): number {
  if (asset === "spot") return notional;
  if (asset === "inverse") return notional / entryPrice / leverage;
  return notional / leverage;
}

/**
 * 逐仓强平价
 *
 * 线性（U本位）：权益 = 保证金 + 方向 × (价格 - 开仓价) × 数量，
 *   强平条件 权益 = 价格 × 数量 × mmr
 *   多单：P = (P0·Q - M) / (Q·(1 - mmr))
 *   空单：P = (M + P0·Q) / (Q·(1 + mmr))
 *
 * 反向（币本位）：N = P0·Q 为美元面值张数，权益 = M + 方向 × N × (1/P0 - 1/P)，
 *   强平条件 权益 = N / P × mmr
 *   多单：P = N·(1 + mmr) / (M + N/P0)
 *   空单：P = N·(1 - mmr) / (N/P0 - M)
 */
export function liquidationPriceOf(
  asset: AssetClass,
  side: PositionSide,
  entryPrice: number,
  qty: number,
  margin: number,
  maintenanceMarginRate: number,
): number | null {
  if (asset === "spot") return null;
  if (!isPositive(entryPrice) || !isPositive(qty) || !isPositive(margin)) return null;
  if (!(maintenanceMarginRate >= 0 && maintenanceMarginRate < 1)) return null;

  const notional = entryPrice * qty;
  if (asset === "linear") {
    const price =
      side === "long"
        ? (notional - margin) / (qty * (1 - maintenanceMarginRate))
        : (margin + notional) / (qty * (1 + maintenanceMarginRate));
    return isPositive(price) ? price : null;
  }

  const denominator = side === "long" ? margin + notional / entryPrice : notional / entryPrice - margin;
  if (!isPositive(denominator)) return null;
  const price =
    side === "long"
      ? (notional * (1 + maintenanceMarginRate)) / denominator
      : (notional * (1 - maintenanceMarginRate)) / denominator;
  return isPositive(price) ? price : null;
}

/** 强平价在 targetPrice 时所需的保证金（保证金单位），可能为负 */
export function marginForLiquidation(
  asset: AssetClass,
  side: PositionSide,
  entryPrice: number,
  qty: number,
  targetPrice: number,
  maintenanceMarginRate: number,
): number | null {
  if (asset === "spot") return null;
  if (!isPositive(entryPrice) || !isPositive(qty) || !isPositive(targetPrice)) return null;

  const notional = entryPrice * qty;
  if (asset === "linear") {
    return side === "long"
      ? notional - targetPrice * qty * (1 - maintenanceMarginRate)
      : targetPrice * qty * (1 + maintenanceMarginRate) - notional;
  }

  const contracts = notional;
  return side === "long"
    ? (contracts * (1 + maintenanceMarginRate)) / targetPrice - contracts / entryPrice
    : contracts / entryPrice - (contracts * (1 - maintenanceMarginRate)) / targetPrice;
}

export interface ValueAtInput {
  asset: AssetClass;
  side: PositionSide;
  entryPrice: number;
  qty: number;
  price: number;
  /** 保证金，现货忽略 */
  margin: number;
  maintenanceMarginRate: number;
}

/** 指定价格下的权益与盈亏 */
export function positionValueAt(input: ValueAtInput): MarkToMarket {
  const { asset, side, entryPrice, qty, margin, maintenanceMarginRate } = input;
  const price = isPositive(input.price) ? input.price : entryPrice;
  const notional = entryPrice * qty;
  const positionValue = price * qty;

  if (asset === "spot") {
    const pnl = (price - entryPrice) * qty;
    return {
      price,
      unrealizedPnl: pnl,
      unrealizedPnlUsd: pnl,
      equity: positionValue,
      maintenanceMargin: 0,
      marginRatio: null,
      positionValue,
    };
  }

  const dir = side === "long" ? 1 : -1;
  if (asset === "linear") {
    const pnl = (price - entryPrice) * qty * dir;
    const maintenanceMargin = positionValue * maintenanceMarginRate;
    const equity = margin + pnl;
    return {
      price,
      unrealizedPnl: pnl,
      unrealizedPnlUsd: pnl,
      equity,
      maintenanceMargin,
      marginRatio: equity > 0 ? maintenanceMargin / equity : Infinity,
      positionValue,
    };
  }

  // 币本位：盈亏以 BTC 计
  const pnl = dir === 1 ? notional * (1 / entryPrice - 1 / price) : notional * (1 / price - 1 / entryPrice);
  const maintenanceMargin = (notional / price) * maintenanceMarginRate;
  const equity = margin + pnl;
  return {
    price,
    unrealizedPnl: pnl,
    unrealizedPnlUsd: pnl * price,
    equity,
    maintenanceMargin,
    marginRatio: equity > 0 ? maintenanceMargin / equity : Infinity,
    positionValue,
  };
}

export function validatePositionInput(input: PositionInput): string | null {
  if (!isPositive(input.entryPrice)) return "请输入有效的买入 / 开仓价格";
  if (!isPositive(input.qty)) return "请输入有效的数量 / 名义价值";
  if (input.mode === "existing" && !isPositive(input.markPrice)) return "请输入有效的当前价格";
  if (!Number.isFinite(input.feeRate) || input.feeRate < 0 || input.feeRate > 0.01) {
    return "手续费率须在 0% ~ 1% 之间";
  }
  if (input.asset === "spot") return null;
  if (!(input.leverage >= 1 && input.leverage <= 125)) return "杠杆倍数须在 1 ~ 125 之间";
  if (!(input.maintenanceMarginRate >= 0 && input.maintenanceMarginRate < 0.5)) {
    return "维持保证金率须在 0% ~ 50% 之间";
  }
  if (input.margin !== undefined && Number.isFinite(input.margin) && input.margin < 0) {
    return "持仓保证金不能为负";
  }
  return null;
}

export function riskLevelOf(marginRatio: number | null): RiskLevel | null {
  if (marginRatio === null || !Number.isFinite(marginRatio)) return marginRatio === Infinity ? "danger" : null;
  if (marginRatio >= 0.8) return "danger";
  if (marginRatio >= 0.5) return "watch";
  return "safe";
}

export function computePosition(input: PositionInput): PositionEstimate | null {
  const { asset, mode, side, entryPrice, qty, maintenanceMarginRate, feeRate } = input;
  if (!isPositive(entryPrice) || !isPositive(qty)) return null;
  if (!Number.isFinite(feeRate) || feeRate < 0) return null;

  const leverage = asset === "spot" ? 1 : input.leverage;
  if (!(leverage >= 1)) return null;
  if (asset !== "spot" && !(maintenanceMarginRate >= 0 && maintenanceMarginRate < 1)) return null;

  const notional = entryPrice * qty;
  const initialMargin = initialMarginOf(asset, notional, entryPrice, leverage);
  // 已有仓位允许直接指定保证金（抄交易所「保证金」）；其余情况按杠杆推导
  const specifiedMargin =
    asset !== "spot" && mode === "existing" && Number.isFinite(input.margin) && (input.margin ?? 0) > 0
      ? (input.margin as number)
      : 0;
  const margin = specifiedMargin > 0 ? specifiedMargin : initialMargin;
  const addedMargin = Math.max(margin - initialMargin, 0);
  const marginUnit = MARGIN_UNIT[asset];

  // 币本位手续费以 BTC 计：名义价值 × 费率 / 价格 = 数量 × 费率
  const openFee = (asset === "inverse" ? qty : notional) * feeRate;
  const totalCost = margin + openFee;

  const markPrice = mode === "existing" && isPositive(input.markPrice) ? input.markPrice : entryPrice;
  const mtm = positionValueAt({ asset, side, entryPrice, qty, price: markPrice, margin, maintenanceMarginRate });
  const closeFee = (asset === "inverse" ? qty : markPrice * qty) * feeRate;

  const liquidationPrice =
    asset === "spot" ? null : liquidationPriceOf(asset, side, entryPrice, qty, margin, maintenanceMarginRate);
  const liquidationDistance =
    liquidationPrice !== null && isPositive(markPrice)
      ? side === "long"
        ? (markPrice - liquidationPrice) / markPrice
        : (liquidationPrice - markPrice) / markPrice
      : null;

  const unrealizedPnl = mtm.unrealizedPnl;
  const roe = margin > 0 ? unrealizedPnl / (asset === "spot" ? totalCost : margin) : null;
  // 币本位保证金以 BTC 计，折算成 USDT 后再算杠杆
  const marginUsd = asset === "inverse" ? margin * markPrice : margin;

  return {
    asset,
    mode,
    side,
    entryPrice,
    markPrice,
    qty,
    leverage,
    notional,
    notionalAtMark: mtm.positionValue,
    contracts: asset === "inverse" ? notional : qty,
    marginUnit,
    initialMargin,
    addedMargin,
    margin,
    openFee,
    closeFee,
    totalCost,
    maintenanceMargin: mtm.maintenanceMargin,
    liquidationPrice,
    liquidationDistance,
    unrealizedPnl,
    unrealizedPnlUsd: mtm.unrealizedPnlUsd,
    netPnl: unrealizedPnl - openFee - closeFee,
    roe,
    equity: mtm.equity,
    effectiveLeverage: marginUsd > 0 ? notional / marginUsd : null,
    marginRatio: mtm.marginRatio,
    riskLevel: riskLevelOf(mtm.marginRatio),
    maintenanceMarginRate,
    feeRate,
  };
}

/** 指定强平价所需保证金；现货返回 null */
export function topUpToLiquidation(
  estimate: PositionEstimate,
  targetPrice: number,
  maintenanceMarginRate: number,
): MarginTopUp | null {
  if (estimate.asset === "spot") return null;
  if (!isPositive(targetPrice)) return null;

  const required = marginForLiquidation(
    estimate.asset,
    estimate.side,
    estimate.entryPrice,
    estimate.qty,
    targetPrice,
    maintenanceMarginRate,
  );
  if (required === null || !Number.isFinite(required)) return null;

  // 多单的强平价必然低于开仓价，空单必然高于开仓价，否则无解
  const feasible = estimate.side === "long" ? targetPrice < estimate.entryPrice : targetPrice > estimate.entryPrice;
  const requiredMargin = Math.max(required, 0);
  const requiredUsd = estimate.asset === "inverse" ? requiredMargin * estimate.markPrice : requiredMargin;

  return {
    targetPrice,
    requiredMargin,
    delta: required - estimate.margin,
    feasible: feasible && required > 0,
    requiredMarginRatio: estimate.notional > 0 ? requiredUsd / estimate.notional : 0,
    resultingLeverage: requiredUsd > 0 ? estimate.notional / requiredUsd : null,
  };
}

export interface MarginTrancheInput {
  /** 买入价（USDT） */
  price: number;
  /** 投入的 USDT */
  usdt: number;
}

export interface MarginTrancheRow extends MarginTrancheInput {
  /** 价格与金额均为正数时才计入 */
  valid: boolean;
  /** 该笔买到的 BTC */
  btc: number;
  cumulativeBtc: number;
  cumulativeUsdt: number;
  /** 计入该笔后的保证金（BTC） */
  marginAfter: number;
  /** 计入该笔后的强平价 */
  liquidationAfter: number | null;
  /** 买入价已越过补前强平价，该笔成交前可能先被强平 */
  blocked: boolean;
}

export interface MarginTranchePlan {
  rows: MarginTrancheRow[];
  totalBtc: number;
  totalUsdt: number;
  /** 按投入金额加权的平均买入价 */
  averagePrice: number | null;
  marginAfter: number;
  liquidationAfter: number | null;
  /** 目标强平价所需总保证金 */
  requiredMargin: number | null;
  /** 距目标还差的 BTC，负数表示富余 */
  gapBtc: number | null;
  /** 距目标还差的 USDT，按传入的 markPrice 折算 */
  gapUsd: number | null;
  targetFeasible: boolean;
}

/**
 * 币本位分批补保证金：按 USDT 金额逐笔买入 BTC 计入保证金，
 * 逐笔推演强平价，并按目标强平价给出还差多少 BTC / USDT。
 */
export function planMarginTranches(input: {
  side: PositionSide;
  entryPrice: number;
  qty: number;
  /** 当前有效保证金（BTC） */
  baseMargin: number;
  maintenanceMarginRate: number;
  targetPrice: number;
  /** 用于把 BTC 缺口折算成 USDT */
  markPrice: number;
  tranches: MarginTrancheInput[];
}): MarginTranchePlan {
  const { side, entryPrice, qty, baseMargin, maintenanceMarginRate, targetPrice, markPrice, tranches } = input;

  let cumulativeBtc = 0;
  let cumulativeUsdt = 0;

  const rows = tranches.map((tranche) => {
    const valid = isPositive(tranche.price) && isPositive(tranche.usdt);
    const btc = valid ? tranche.usdt / tranche.price : 0;
    // 该笔成交前的强平价：若买入价已经越过它，价格到不了这个买点就先强平
    const before = liquidationPriceOf(
      "inverse",
      side,
      entryPrice,
      qty,
      baseMargin + cumulativeBtc,
      maintenanceMarginRate,
    );
    const blocked =
      valid && before !== null && (side === "long" ? tranche.price <= before : tranche.price >= before);

    cumulativeBtc += btc;
    cumulativeUsdt += valid ? tranche.usdt : 0;
    const marginAfter = baseMargin + cumulativeBtc;

    return {
      ...tranche,
      valid,
      btc,
      cumulativeBtc,
      cumulativeUsdt,
      marginAfter,
      liquidationAfter: liquidationPriceOf(
        "inverse",
        side,
        entryPrice,
        qty,
        marginAfter,
        maintenanceMarginRate,
      ),
      blocked,
    };
  });

  const marginAfter = baseMargin + cumulativeBtc;
  const targetFeasible =
    isPositive(targetPrice) && (side === "long" ? targetPrice < entryPrice : targetPrice > entryPrice);
  const requiredRaw = targetFeasible
    ? marginForLiquidation("inverse", side, entryPrice, qty, targetPrice, maintenanceMarginRate)
    : null;
  const requiredMargin =
    requiredRaw !== null && Number.isFinite(requiredRaw) ? Math.max(requiredRaw, 0) : null;
  const gapBtc = requiredMargin !== null ? requiredMargin - marginAfter : null;
  const gapUsd = gapBtc !== null && isPositive(markPrice) ? gapBtc * markPrice : null;

  return {
    rows,
    totalBtc: cumulativeBtc,
    totalUsdt: cumulativeUsdt,
    averagePrice: cumulativeBtc > 0 ? cumulativeUsdt / cumulativeBtc : null,
    marginAfter,
    liquidationAfter: liquidationPriceOf(
      "inverse",
      side,
      entryPrice,
      qty,
      marginAfter,
      maintenanceMarginRate,
    ),
    requiredMargin,
    gapBtc,
    gapUsd,
    targetFeasible,
  };
}

// ---------------------------------------------------------------------------
// 币本位资金费：持仓期间按固定周期结算，每期以 BTC 结算
//
// 结算时点按 UTC 整点对齐（8 小时周期为 00:00 / 08:00 / 16:00），
// 每期资金费 = 张数（美元面值）× 费率 ÷ 结算价，即 (名义价值 × 费率) / 价格 个 BTC。
// 未追加开仓时名义价值不变，所以每期金额只随费率与结算价变化：
// - 传入交易所资金费记录时，按记录里的费率与标记价逐期结算（已发生的期间即真实账单口径）
// - 没有记录的期间（未来）沿用最近一期费率，按结算价假设折算
// 正费率时多单支付、空单收取，因此现金流以「正数=收入、负数=支出」返回。
// ---------------------------------------------------------------------------

const HOUR_MS = 3_600_000;

/** 单次结算的资金费最多展开多少期，避免 1h 周期 + 超长时间跨度把表格撑爆 */
export const MAX_FUNDING_ROWS = 500;

/** 结算点与交易所记录时间的最大匹配偏差 */
const FUNDING_MATCH_MS = 30 * 60 * 1000;

/** 交易所资金费记录，rate 为小数（0.0001 = 0.01%） */
export interface FundingRatePoint {
  time: number;
  rate: number;
  /** 该期结算用的标记价，缺失时回落到结算价假设 */
  markPrice?: number | null;
}

export interface FundingFeeRow {
  /** 期序号，从开仓后的第一次结算开始 */
  index: number;
  /** 结算时间（毫秒，UTC 整点对齐） */
  time: number;
  /** 结算时间是否已过（≤ now） */
  settled: boolean;
  rate: number;
  /** 本期折算资金费所用的价格 */
  price: number;
  /** 费率是否来自交易所记录；false 表示沿用最近一期或固定费率估算 */
  fromMarket: boolean;
  /** 本期资金费，BTC；正数=收入，负数=支出 */
  feeBtc: number;
  /** 截至本期的累计资金费，BTC */
  cumulativeBtc: number;
}

export interface FundingFeePlan {
  rows: FundingFeeRow[];
  /** 开仓到计划平仓之间跨越的结算期数 */
  count: number;
  settledCount: number;
  pendingCount: number;
  /** 已结算部分合计（BTC，正数=净收入） */
  settledBtc: number;
  /** 待结算（未来）部分合计（BTC） */
  pendingBtc: number;
  /** 全部合计（BTC），负数表示净支出 */
  totalBtc: number;
  /** 全部合计折合 USDT（按结算价假设） */
  totalUsd: number;
  /** 每期资金费，BTC；不同费率下取最近一期的口径 */
  perPeriodBtc: number;
  /** 每日资金费，BTC */
  perDayBtc: number;
  /** 每日资金费 / 保证金，年化后占保证金的比例 */
  annualizedRoe: number | null;
  /** 合计资金费 / 保证金 */
  marginRatio: number | null;
  /** 期数是否被 MAX_FUNDING_ROWS 截断 */
  truncated: boolean;
  /** 距下一次结算的毫秒数，null 表示已过计划平仓时间 */
  nextSettlementIn: number | null;
  /** 有交易所记录匹配到的期数 */
  matchedCount: number;
}

export interface FundingFeeInput {
  side: PositionSide;
  /** 名义价值（USD）；币本位下等于合约张数 */
  notional: number;
  /** 每期资金费率，小数，可为负；没有交易所记录时使用 */
  rate: number;
  /** 结算周期，小时（常见 1 / 4 / 8） */
  intervalHours: number;
  /** 开仓时间（毫秒） */
  entryTime: number;
  /** 计划平仓时间（毫秒） */
  exitTime: number;
  /** 当前时间（毫秒），用于区分已结算与待结算 */
  now: number;
  /** 结算价假设（USDT），用于把美元面值的资金费折成 BTC */
  price: number;
  /** 当前保证金（BTC），用于计算资金费占保证金的比例 */
  margin?: number;
  /** 交易所资金费记录，按时间升序；不传即全部按固定费率估算 */
  rates?: FundingRatePoint[];
}

export function planFundingFees(input: FundingFeeInput): FundingFeePlan | null {
  const { side, notional, rate, intervalHours, entryTime, exitTime, now, price } = input;
  if (!isPositive(notional) || !isPositive(price)) return null;
  if (!Number.isFinite(rate) || !Number.isFinite(intervalHours) || intervalHours <= 0) return null;
  if (!Number.isFinite(entryTime) || !Number.isFinite(exitTime) || exitTime <= entryTime) return null;

  const intervalMs = intervalHours * HOUR_MS;
  const rates = (input.rates ?? [])
    .filter((point) => Number.isFinite(point.time) && Number.isFinite(point.rate))
    .sort((a, b) => a.time - b.time);

  // 多单在正费率下支出，所以现金流方向与持仓方向相反
  const dir = side === "long" ? -1 : 1;
  const feeOf = (periodRate: number, periodPrice: number) =>
    isPositive(periodPrice) ? (notional * periodRate * dir) / periodPrice : (notional * periodRate * dir) / price;

  const rows: FundingFeeRow[] = [];
  let cumulative = 0;
  let settledCount = 0;
  let pendingCount = 0;
  let settledBtc = 0;
  let pendingBtc = 0;
  let matchedCount = 0;
  let truncated = false;
  let lastRate = rate;
  let cursorRate = 0;

  // 第一次结算是开仓之后的第一个整点周期，开仓瞬间的结算不算
  let cursor = Math.floor(entryTime / intervalMs) + 1;
  for (;;) {
    const time = cursor * intervalMs;
    if (time > exitTime) break;
    if (rows.length >= MAX_FUNDING_ROWS) {
      truncated = true;
      break;
    }

    // 跳过早于本期的记录，指针停在本期附近或之后
    while (cursorRate < rates.length && rates[cursorRate].time < time - FUNDING_MATCH_MS) cursorRate += 1;
    const point =
      cursorRate < rates.length && Math.abs(rates[cursorRate].time - time) <= FUNDING_MATCH_MS
        ? rates[cursorRate]
        : undefined;
    const fromMarket = point !== undefined;
    const periodRate = point ? point.rate : lastRate;
    // 有记录的期间用当期标记价，没有记录的期间（未来）用结算价假设
    const periodPrice = point?.markPrice && isPositive(point.markPrice) ? point.markPrice : price;
    lastRate = periodRate;
    if (fromMarket) matchedCount += 1;

    const feeBtc = feeOf(periodRate, periodPrice);
    const settled = time <= now;
    cumulative += feeBtc;
    if (settled) {
      settledCount += 1;
      settledBtc += feeBtc;
    } else {
      pendingCount += 1;
      pendingBtc += feeBtc;
    }
    rows.push({
      index: rows.length + 1,
      time,
      settled,
      rate: periodRate,
      price: periodPrice,
      fromMarket,
      feeBtc,
      cumulativeBtc: cumulative,
    });
    cursor += 1;
  }

  // 每日口径按最后一期（future 用最近费率）折算，避免历史费率回撤时失真
  const tail = rows.length > 0 ? rows[rows.length - 1] : null;
  const perPeriodBtc = tail ? tail.feeBtc : feeOf(rate, price);
  const perDayBtc = perPeriodBtc * (24 / intervalHours);
  const margin = input.margin !== undefined && isPositive(input.margin) ? input.margin : 0;
  const totalBtc = settledBtc + pendingBtc;
  const nextIndex = Math.floor(now / intervalMs) + 1;
  const nextSettlementIn = nextIndex * intervalMs > exitTime ? null : nextIndex * intervalMs - now;

  return {
    rows,
    count: rows.length,
    settledCount,
    pendingCount,
    settledBtc,
    pendingBtc,
    totalBtc,
    totalUsd: totalBtc * price,
    perPeriodBtc,
    perDayBtc,
    annualizedRoe: margin > 0 ? (perDayBtc * 365) / margin : null,
    marginRatio: margin > 0 ? totalBtc / margin : null,
    truncated,
    nextSettlementIn,
    matchedCount,
  };
}
