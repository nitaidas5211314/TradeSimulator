"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLiveTicker } from "@/components/paper/useLiveTicker";
import { FundingFeeCard, defaultFundingForm, fromLocalInput, type FundingForm } from "@/components/position/FundingFeeCard";
import { RiskChart } from "@/components/position/RiskChart";
import { parseNum } from "@/components/simulator/costForm";
import { SimulatorLayout } from "@/components/simulator/SimulatorLayout";
import { Card, Field, NumberInput, Section, Segmented, SmallButton } from "@/components/ui/controls";
import { fmtBtc, fmtBtcSigned, fmtPct, fmtPrice, fmtTime, fmtUsd, pnlClass, roundPrice } from "@/lib/format";
import {
  ASSET_CLASS_LABEL,
  computePosition,
  initialMarginOf,
  marginForLiquidation,
  planMarginTranches,
  positionValueAt,
  topUpToLiquidation,
  validatePositionInput,
  type AssetClass,
  type PositionInput,
  type PositionMode,
  type PositionSide,
  type RiskLevel,
} from "@/lib/position/calc";

// 仓位管理：现货 / U本位 / 币本位三种资产的开仓成本估算与已有仓位风险模拟

type QtyUnit = "btc" | "usd";

interface Form {
  /** 计划买入价（预估）或开仓均价（已有仓位） */
  entryPrice: string;
  qty: string;
  /** 数量口径：BTC 数量 / USDT 名义价值；币本位建议用名义价值，避开交易所按标记价折算 */
  qtyUnit: QtyUnit;
  markPrice: string;
  leverage: string;
  /** 百分比 */
  maintenanceMarginRate: string;
  /** 百分比 */
  feeRate: string;
  /** 持仓保证金（交易所「保证金」），留空按杠杆推导 */
  margin: string;
  /** 交易所强平价，用于反推有效保证金 */
  exchangeLiq: string;
  target: string;
}

interface TrancheForm {
  id: number;
  price: string;
  usdt: string;
}

const MAX_TRANCHES = 8;

const DEFAULT_FORM: Form = {
  entryPrice: "65000",
  qty: "0.1",
  qtyUnit: "btc",
  markPrice: "68000",
  leverage: "10",
  maintenanceMarginRate: "0.5",
  feeRate: "0.05",
  margin: "",
  exchangeLiq: "",
  target: "",
};

const ASSET_TABS: { value: AssetClass; label: string; hint: string }[] = [
  { value: "spot", label: "现货", hint: "全额本金 · 无杠杆" },
  { value: "linear", label: "U本位合约", hint: "USDT 保证金 · 线性" },
  { value: "inverse", label: "币本位合约", hint: "BTC 保证金 · 反向" },
];

const LEVERAGE_PRESETS = [1, 3, 5, 10, 20, 50, 100];
const FEE_PRESETS = ["0.02", "0.05", "0.1"];

const riskTextClass = (level: RiskLevel | null) =>
  level === "danger" ? "text-down" : level === "watch" ? "text-accent" : "text-fg";

const ratioText = (v: number | null) => (v === null ? "—" : Number.isFinite(v) ? fmtPct(v, false) : "已击穿");

interface ImportedTranche {
  price: string;
  usdt: string;
}

interface ImportedState {
  asset: AssetClass;
  mode: PositionMode;
  side: PositionSide;
  form: Form;
  tranches: ImportedTranche[];
  funding?: FundingForm;
}

const FORM_LABELS: Record<string, string> = {
  entryPrice: "开仓价",
  qty: "数量 / 名义价值",
  markPrice: "当前价格",
  leverage: "杠杆",
  maintenanceMarginRate: "维持保证金率",
  feeRate: "手续费率",
  margin: "持仓保证金",
  exchangeLiq: "交易所强平价",
  target: "目标强平价",
};

const STRING_KEYS = [
  "entryPrice",
  "qty",
  "markPrice",
  "leverage",
  "maintenanceMarginRate",
  "feeRate",
  "margin",
  "exchangeLiq",
  "target",
] as const;

const REQUIRED_NUMERIC = ["entryPrice", "qty", "markPrice", "leverage", "maintenanceMarginRate", "feeRate"] as const;
const OPTIONAL_NUMERIC = ["margin", "exchangeLiq", "target"] as const;

const fileStamp = () => {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
};

/** 校验导入 JSON；兼容带 version 的导出文件与只有 data 的精简对象 */
function parseImportPayload(raw: string): { state: ImportedState } | { error: string } {
  const text = raw.trim();
  if (!text) return { error: "请先粘贴 JSON 或选择文件" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "JSON 解析失败，请检查格式" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "JSON 顶层必须是对象" };
  }

  const root = parsed as Record<string, unknown>;
  if (root.version !== undefined && root.version !== 1) {
    return { error: `不支持的版本：${String(root.version)}` };
  }
  const data =
    root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;

  const asset = data.asset;
  if (asset !== "spot" && asset !== "linear" && asset !== "inverse") {
    return { error: "asset 须为 spot / linear / inverse" };
  }
  const mode = data.mode;
  if (mode !== "plan" && mode !== "existing") {
    return { error: "mode 须为 plan / existing" };
  }
  const side = data.side === undefined ? "long" : data.side;
  if (side !== "long" && side !== "short") {
    return { error: "side 须为 long / short" };
  }

  const formRaw = data.form;
  if (!formRaw || typeof formRaw !== "object" || Array.isArray(formRaw)) {
    return { error: "缺少 form 对象" };
  }
  const source = formRaw as Record<string, unknown>;
  const form: Form = { ...DEFAULT_FORM };

  for (const key of STRING_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "string" && typeof value !== "number") {
      return { error: `字段「${FORM_LABELS[key]}」类型不正确` };
    }
    form[key] = String(value);
  }
  if (source.qtyUnit !== undefined) {
    if (source.qtyUnit !== "btc" && source.qtyUnit !== "usd") {
      return { error: "qtyUnit 须为 btc / usd" };
    }
    form.qtyUnit = source.qtyUnit;
  }

  for (const key of REQUIRED_NUMERIC) {
    const value = parseNum(form[key]);
    if (!Number.isFinite(value) || value <= 0) {
      return { error: `字段「${FORM_LABELS[key]}」不是有效的正数` };
    }
  }
  for (const key of OPTIONAL_NUMERIC) {
    if (form[key].trim() === "") continue;
    const value = parseNum(form[key]);
    if (!Number.isFinite(value) || value < 0) {
      return { error: `字段「${FORM_LABELS[key]}」不是有效的非负数` };
    }
  }

  const tranches: ImportedTranche[] = [];
  if (data.tranches !== undefined) {
    if (!Array.isArray(data.tranches)) return { error: "tranches 须为数组" };
    if (data.tranches.length > MAX_TRANCHES) return { error: `tranches 最多 ${MAX_TRANCHES} 笔` };
    for (const item of data.tranches) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { error: "tranches 每笔须为对象" };
      }
      const row = item as Record<string, unknown>;
      for (const key of ["price", "usdt"] as const) {
        const value = row[key];
        if (value !== undefined && typeof value !== "string" && typeof value !== "number") {
          return { error: `分批字段「${key}」类型不正确` };
        }
      }
      tranches.push({
        price: row.price === undefined ? "" : String(row.price),
        usdt: row.usdt === undefined ? "" : String(row.usdt),
      });
    }
  }

  let funding: FundingForm | undefined;
  if (data.funding !== undefined) {
    if (!data.funding || typeof data.funding !== "object" || Array.isArray(data.funding)) {
      return { error: "funding 须为对象" };
    }
    const source = data.funding as Record<string, unknown>;
    const base = defaultFundingForm();
    const next: FundingForm = { ...base };
    for (const key of ["entry", "exit", "rate", "interval", "price"] as const) {
      const value = source[key];
      if (value === undefined) continue;
      if (typeof value !== "string" && typeof value !== "number") {
        return { error: `资金费字段「${key}」类型不正确` };
      }
      next[key] = String(value);
    }
    if (!Number.isFinite(fromLocalInput(next.entry)) || !Number.isFinite(fromLocalInput(next.exit))) {
      return { error: "资金费的开仓 / 平仓时间格式不正确" };
    }
    funding = next;
  }

  return { state: { asset, mode, side, form, tranches, funding } };
}

export default function PositionManager() {
  const [asset, setAsset] = useState<AssetClass>("linear");
  const [mode, setMode] = useState<PositionMode>("plan");
  const [side, setSide] = useState<PositionSide>("long");
  const [form, setForm] = useState<Form>(DEFAULT_FORM);
  const [calibrationMsg, setCalibrationMsg] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 币本位浮动盈亏显示单位：USDT 折算 / BTC 数量
  const [pnlUnit, setPnlUnit] = useState<"usd" | "btc">("usd");
  // 币本位分批补保证金：每行一笔「买入价 + 投入 USDT」
  const trancheSeq = useRef(3);
  // 币本位资金费：开仓与计划平仓时间、单期费率、结算周期与结算价假设
  const [funding, setFunding] = useState<FundingForm>(() => defaultFundingForm());
  const [tranches, setTranches] = useState<TrancheForm[]>([
    { id: 1, price: "", usdt: "" },
    { id: 2, price: "", usdt: "" },
    { id: 3, price: "", usdt: "" },
  ]);

  const patch = (next: Partial<Form>) => setForm((f) => ({ ...f, ...next }));

  const live = useLiveTicker("spot", "BTCUSDT", 15000);
  const seeded = useRef(false);
  // 首次拿到实时价时填入，之后不再覆盖用户输入
  useEffect(() => {
    const price = live.ticker?.price;
    if (!price || seeded.current) return;
    seeded.current = true;
    const text = String(roundPrice(price));
    setForm((f) => ({ ...f, entryPrice: text, markPrice: text }));
  }, [live.ticker]);

  // 设置弹窗打开时锁定页面滚动，Esc 关闭
  useEffect(() => {
    if (!settingsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSettingsOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [settingsOpen]);

  const entryNum = parseNum(form.entryPrice);
  const qtyNum = parseNum(form.qty);
  // 名义价值口径按开仓价折算成 BTC 数量，统一交给计算内核
  const qtyBtc = form.qtyUnit === "btc" ? qtyNum : entryNum > 0 ? qtyNum / entryNum : Number.NaN;

  const input = useMemo<PositionInput>(
    () => ({
      asset,
      mode,
      side,
      entryPrice: entryNum,
      qty: qtyBtc,
      markPrice: parseNum(form.markPrice),
      leverage: parseNum(form.leverage),
      maintenanceMarginRate: parseNum(form.maintenanceMarginRate) / 100,
      feeRate: parseNum(form.feeRate) / 100,
      margin: parseNum(form.margin),
    }),
    [asset, mode, side, entryNum, qtyBtc, form.markPrice, form.leverage, form.maintenanceMarginRate, form.feeRate, form.margin],
  );

  const errorMsg = useMemo(() => validatePositionInput(input), [input]);
  const estimate = useMemo(() => (errorMsg ? null : computePosition(input)), [errorMsg, input]);

  const isSpot = asset === "spot";
  const isInverse = asset === "inverse";
  const pnlInBtc = isInverse && pnlUnit === "btc";
  const unit = estimate?.marginUnit ?? "USDT";
  const leverageNum = parseNum(form.leverage);

  const positionSummary = `${ASSET_CLASS_LABEL[asset]} · ${mode === "plan" ? "预估开仓" : "已有仓位"}${
    isSpot ? "" : ` · ${side === "long" ? "做多" : "做空"}`
  }`;

  // 弹窗打开时生成当前快照；数据变化（例如导入）后同步刷新
  const exportJson = useMemo(
    () =>
      JSON.stringify(
        {
          app: "TradeSim/positions",
          version: 1,
          exportedAt: new Date().toISOString(),
          summary: positionSummary,
          data: {
            asset,
            mode,
            side,
            form,
            tranches: tranches.map(({ price, usdt }) => ({ price, usdt })),
            funding,
          },
        },
        null,
        2,
      ),
    [asset, mode, side, form, tranches, funding, positionSummary],
  );

  const markPrice = mode === "existing" && Number.isFinite(input.markPrice) ? input.markPrice : input.entryPrice;
  const notionalPreview = Number.isFinite(entryNum * qtyBtc) ? entryNum * qtyBtc : 0;

  // 保证金留空时按杠杆推导，作为输入框占位提示
  const derivedMarginPreview = useMemo(() => {
    if (isSpot || !(notionalPreview > 0) || !(leverageNum >= 1) || !(entryNum > 0)) return null;
    return initialMarginOf(asset, notionalPreview, entryNum, leverageNum);
  }, [asset, isSpot, notionalPreview, entryNum, leverageNum]);

  // 目标强平价为空时，默认把强平价再推远 8%
  const defaultTarget = useMemo(() => {
    const liq = estimate?.liquidationPrice ?? null;
    if (liq !== null && liq > 0) return liq * (side === "long" ? 0.92 : 1.08);
    if (Number.isFinite(markPrice)) return markPrice * (side === "long" ? 0.8 : 1.2);
    return 0;
  }, [estimate?.liquidationPrice, side, markPrice]);

  const targetRaw = parseNum(form.target);
  const target = Number.isFinite(targetRaw) && targetRaw > 0 ? targetRaw : defaultTarget;
  const topUp = useMemo(
    () => (estimate ? topUpToLiquidation(estimate, target, input.maintenanceMarginRate) : null),
    [estimate, target, input.maintenanceMarginRate],
  );

  // 分批补保证金只在币本位「已有仓位」下有意义：买 BTC 充保证金
  const tranchePlan = useMemo(() => {
    if (!estimate || asset !== "inverse") return null;
    return planMarginTranches({
      side,
      entryPrice: estimate.entryPrice,
      qty: estimate.qty,
      baseMargin: estimate.margin,
      maintenanceMarginRate: estimate.maintenanceMarginRate,
      targetPrice: target,
      markPrice: estimate.markPrice,
      tranches: tranches.map((row) => ({ price: parseNum(row.price), usdt: parseNum(row.usdt) })),
    });
  }, [estimate, asset, side, target, tranches]);

  const comparison = useMemo(
    () =>
      (["spot", "linear", "inverse"] as AssetClass[]).map((kind) =>
        computePosition({
          ...input,
          asset: kind,
          mode: "existing",
          margin: 0,
          side: kind === "spot" ? "long" : side,
        }),
      ),
    [input, side],
  );

  const scenarios = useMemo(() => {
    if (!estimate) return [];
    const pcts = [-0.3, -0.2, -0.1, -0.05, 0, 0.05, 0.1, 0.2, 0.3];
    const prices = new Set(pcts.map((p) => Number((estimate.entryPrice * (1 + p)).toFixed(2))));
    if (estimate.mode === "existing") prices.add(Number(estimate.markPrice.toFixed(2)));
    return [...prices]
      .sort((a, b) => a - b)
      .map((price) => {
        const mtm = positionValueAt({
          asset: estimate.asset,
          side: estimate.side,
          entryPrice: estimate.entryPrice,
          qty: estimate.qty,
          price,
          margin: estimate.margin,
          maintenanceMarginRate: estimate.maintenanceMarginRate,
        });
        const roe =
          estimate.asset === "spot"
            ? mtm.unrealizedPnl / estimate.totalCost
            : estimate.margin > 0
              ? mtm.unrealizedPnl / estimate.margin
              : null;
        const crossed =
          estimate.liquidationPrice !== null &&
          (estimate.side === "long" ? price <= estimate.liquidationPrice : price >= estimate.liquidationPrice);
        return { price, change: price / estimate.entryPrice - 1, mtm, roe, crossed };
      });
  }, [estimate]);

  const detailRows = useMemo(() => {
    if (!estimate) return [];
    const marginTol = isInverse ? 1e-8 : 0.01;
    const marginDiff = estimate.margin - estimate.initialMargin;
    const rows: { label: string; value: string; sub?: string; className?: string }[] = [
      { label: "开仓价格", value: `${fmtPrice(estimate.entryPrice)} USDT` },
      { label: "数量", value: `${fmtBtc(estimate.qty)} BTC`, sub: `名义价值 ${fmtUsd(estimate.notional)} USDT` },
    ];
    if (isInverse) {
      rows.push({ label: "合约张数", value: estimate.contracts.toLocaleString("en-US"), sub: "1 张 = 1 美元面值" });
    }
    rows.push(
      { label: "开仓手续费", value: isInverse ? `${fmtBtc(estimate.openFee)} BTC` : `${fmtUsd(estimate.openFee)} USDT` },
      {
        label: "建仓总成本",
        value: isInverse ? `${fmtBtc(estimate.totalCost)} BTC` : `${fmtUsd(estimate.totalCost)} USDT`,
        sub: isInverse ? `≈ ${fmtUsd(estimate.totalCost * estimate.entryPrice)} USDT` : "保证金 + 开仓手续费",
      },
      {
        label: "平仓手续费（现价）",
        value: isInverse ? `${fmtBtc(estimate.closeFee)} BTC` : `${fmtUsd(estimate.closeFee)} USDT`,
        sub: `费率 ${fmtPct(estimate.feeRate, false, 3)}`,
      },
    );

    if (isSpot) {
      rows.push(
        {
          label: "持仓均价",
          value: `${fmtPrice(estimate.totalCost / estimate.qty)} USDT`,
          sub: "含买入手续费",
        },
        { label: "当前市值", value: `${fmtUsd(estimate.equity)} USDT` },
        {
          label: "浮动盈亏",
          value: `${fmtUsd(estimate.unrealizedPnl, true)} USDT`,
          sub: `收益率 ${fmtPct(estimate.roe)}`,
          className: pnlClass(estimate.unrealizedPnl),
        },
        {
          label: "回本价",
          value: `${fmtPrice(estimate.totalCost / (estimate.qty * (1 - estimate.feeRate)))} USDT`,
          sub: "含双边手续费",
        },
        {
          label: "平仓后净盈亏",
          value: `${fmtUsd(estimate.netPnl, true)} USDT`,
          className: pnlClass(estimate.netPnl),
        },
      );
      return rows;
    }

    rows.push(
      { label: "杠杆 / 实际杠杆", value: `${estimate.leverage}x / ${estimate.effectiveLeverage?.toFixed(2) ?? "—"}x` },
      {
        label: "初始保证金",
        value: isInverse ? `${fmtBtc(estimate.initialMargin)} BTC` : `${fmtUsd(estimate.initialMargin)} USDT`,
        sub: isInverse
          ? `按 ${estimate.leverage}x · ≈ ${fmtUsd(estimate.initialMargin * estimate.markPrice)} USDT`
          : `按 ${estimate.leverage}x 杠杆`,
      },
      ...(estimate.mode === "existing"
        ? [
            {
              label: "持仓保证金",
              value: isInverse ? `${fmtBtc(estimate.margin)} BTC` : `${fmtUsd(estimate.margin)} USDT`,
              sub:
                Math.abs(marginDiff) <= marginTol
                  ? isInverse
                    ? `≈ ${fmtUsd(estimate.margin * estimate.markPrice)} USDT`
                    : "按杠杆推导"
                  : marginDiff > 0
                    ? "直接填写，含补仓或全仓其他抵押"
                    : "低于初始保证金，按实际杠杆计",
            },
          ]
        : []),
      {
        label: "维持保证金（现价）",
        value: isInverse ? `${fmtBtc(estimate.maintenanceMargin)} BTC` : `${fmtUsd(estimate.maintenanceMargin)} USDT`,
        sub: `维持保证金率 ${fmtPct(estimate.maintenanceMarginRate, false, 3)}`,
      },
      {
        label: "当前权益",
        value: isInverse ? `${fmtBtc(estimate.equity)} BTC` : `${fmtUsd(estimate.equity)} USDT`,
        sub: isInverse ? `≈ ${fmtUsd(estimate.equity * estimate.markPrice)} USDT` : undefined,
      },
      {
        label: "保证金率",
        value: ratioText(estimate.marginRatio),
        sub: "维持保证金 / 权益",
        className: riskTextClass(estimate.riskLevel),
      },
      {
        label: "预估强平价",
        value: estimate.liquidationPrice !== null ? `${fmtPrice(estimate.liquidationPrice)} USDT` : "—",
        className: "text-down",
      },
      {
        label: "距强平价",
        value: fmtPct(estimate.liquidationDistance, false),
        sub: `标记价 ${fmtPrice(estimate.markPrice)} USDT`,
        className: (estimate.liquidationDistance ?? 0) <= 0 ? "text-down" : undefined,
      },
      {
        label: "平仓后净盈亏",
        value: isInverse ? `${fmtBtc(estimate.netPnl)} BTC` : `${fmtUsd(estimate.netPnl, true)} USDT`,
        sub: "含双边手续费",
        className: pnlClass(estimate.netPnl),
      },
    );
    return rows;
  }, [estimate, isSpot, isInverse]);

  const kpis = useMemo(() => {
    if (!estimate) return [];
    if (isSpot) {
      return [
        { label: "持仓市值", value: `${fmtUsd(estimate.equity)}`, sub: "按当前价 × 数量" },
        { label: "建仓成本", value: `${fmtUsd(estimate.totalCost)}`, sub: "含开仓手续费" },
        { label: "持仓均价", value: fmtPrice(estimate.totalCost / estimate.qty), sub: "USDT / BTC（含买入费）" },
        {
          label: "浮动盈亏",
          value: fmtUsd(estimate.unrealizedPnl, true),
          sub: `收益率 ${fmtPct(estimate.roe)}`,
          className: pnlClass(estimate.unrealizedPnl),
        },
        { label: "卖出净得", value: fmtUsd(estimate.equity * (1 - estimate.feeRate)), sub: "按当前价扣手续费" },
        {
          label: "回本价",
          value: fmtPrice(estimate.totalCost / (estimate.qty * (1 - estimate.feeRate))),
          sub: "含双边手续费",
        },
      ];
    }
    const amount = (v: number) => (isInverse ? `${fmtBtc(v)} BTC` : `${fmtUsd(v)}`);
    const subUsd = (v: number) => (isInverse ? `≈ ${fmtUsd(v * estimate.markPrice)} USDT` : undefined);
    const planned = estimate.mode === "plan";
    const entryDistance =
      estimate.liquidationPrice !== null ? estimate.liquidationPrice / estimate.entryPrice - 1 : null;
    return [
      { label: "名义价值", value: fmtUsd(estimate.notional), sub: `开仓价 ${fmtPrice(estimate.entryPrice)}` },
      {
        label: planned ? "初始保证金" : "当前保证金",
        value: amount(planned ? estimate.initialMargin : estimate.margin),
        sub: planned
          ? isInverse
            ? `≈ ${fmtUsd(estimate.initialMargin * estimate.markPrice)} USDT`
            : "即最大亏损（逐仓全损）"
          : Math.abs(estimate.margin - estimate.initialMargin) > (isInverse ? 1e-8 : 0.01)
            ? `按 ${estimate.leverage}x 初始 ${amount(estimate.initialMargin)}`
            : subUsd(estimate.margin),
      },
      {
        label: "建仓总成本",
        value: amount(estimate.totalCost),
        sub: isInverse ? `≈ ${fmtUsd(estimate.totalCost * estimate.markPrice)} USDT` : "保证金 + 开仓手续费",
      },
      {
        label: "开仓手续费",
        value: amount(estimate.openFee),
        sub: `单边费率 ${fmtPct(estimate.feeRate, false, 3)}`,
      },
      planned
        ? {
            label: "维持保证金",
            value: amount(estimate.maintenanceMargin),
            sub: `开仓时 · 费率 ${fmtPct(estimate.maintenanceMarginRate, false, 3)}`,
          }
        : {
            label: "当前权益",
            value: amount(estimate.equity),
            sub: `维持保证金 ${amount(estimate.maintenanceMargin)}`,
          },
      planned
        ? {
            label: "可承受波动",
            value: fmtPct(estimate.liquidationDistance, false),
            sub: "现价到强平价的距离",
          }
        : {
            label: "浮动盈亏",
            value: pnlInBtc
              ? `${fmtBtcSigned(estimate.unrealizedPnl)} BTC`
              : fmtUsd(estimate.unrealizedPnlUsd, true),
            sub: pnlInBtc
              ? `≈ ${fmtUsd(estimate.unrealizedPnlUsd, true)} USDT · ROE ${fmtPct(estimate.roe)}`
              : isInverse
                ? `${fmtBtcSigned(estimate.unrealizedPnl)} BTC · ROE ${fmtPct(estimate.roe)}`
                : `ROE ${fmtPct(estimate.roe)}`,
            className: pnlClass(estimate.unrealizedPnl),
          },
      {
        label: "预估强平价",
        value: estimate.liquidationPrice !== null ? fmtPrice(estimate.liquidationPrice) : "—",
        sub: `距开仓价 ${fmtPct(entryDistance)}`,
        className: "text-down",
      },
      {
        label: "保证金率",
        value: ratioText(estimate.marginRatio),
        sub: "≥ 100% 触发强平",
        className: riskTextClass(estimate.riskLevel),
      },
    ];
  }, [estimate, isSpot, isInverse, pnlInBtc]);

  const tol = unit === "BTC" ? 1e-6 : 0.01;
  const amountText = (v: number) => (unit === "BTC" ? `${fmtBtc(v)} BTC` : `${fmtUsd(v)} USDT`);
  const formatMargin = (v: number) => String(unit === "BTC" ? Number(v.toFixed(6)) : Number(v.toFixed(2)));

  const patchTranche = (id: number, next: Partial<TrancheForm>) =>
    setTranches((rows) => rows.map((row) => (row.id === id ? { ...row, ...next } : row)));

  const addTranche = () => {
    if (tranches.length >= MAX_TRANCHES) return;
    trancheSeq.current += 1;
    setTranches((rows) => [...rows, { id: trancheSeq.current, price: "", usdt: "" }]);
  };

  const removeTranche = (id: number) =>
    setTranches((rows) => (rows.length > 1 ? rows.filter((row) => row.id !== id) : rows));

  // 把分批买入的 BTC 一次性计入保证金，随后清空分批，避免重复计算
  const applyTranches = () => {
    if (!estimate || !tranchePlan || tranchePlan.totalBtc <= 0) return;
    const next = estimate.margin + tranchePlan.totalBtc;
    patch({ margin: formatMargin(next) });
    setCalibrationMsg(
      `已把分批买入的 ${fmtBtc(tranchePlan.totalBtc)} BTC 计入保证金；补后强平价 ${
        tranchePlan.liquidationAfter ? `${fmtPrice(tranchePlan.liquidationAfter)} USDT` : "无法形成"
      }`,
    );
    trancheSeq.current += 1;
    setTranches([{ id: trancheSeq.current, price: "", usdt: "" }]);
  };

  const applyTopUp = () => {
    if (!estimate || !topUp || topUp.delta <= 0) return;
    const next = estimate.margin + topUp.delta;
    patch({
      margin: formatMargin(next),
      // 固定目标价，避免默认目标随强平价移动后继续要求补仓
      target: String(roundPrice(target)),
    });
    setCalibrationMsg("");
  };

  // 用交易所强平价反推有效保证金：全仓下该值包含账户其他抵押，能复现真实强平价
  const calibrateMargin = () => {
    if (!estimate) return;
    const price = parseNum(form.exchangeLiq);
    const required = marginForLiquidation(
      asset,
      side,
      estimate.entryPrice,
      estimate.qty,
      price,
      input.maintenanceMarginRate,
    );
    if (required === null || !Number.isFinite(required) || required <= 0) {
      setCalibrationMsg("该价格反推不出有效保证金：多单需低于开仓价，空单需高于开仓价");
      return;
    }
    patch({ margin: formatMargin(required) });
    setCalibrationMsg(
      `已校准：有效保证金 ${amountText(required)}，可复现 ${fmtPrice(price)} 的强平价；ROE 改按该有效保证金计`,
    );
  };

  const changeAsset = (next: AssetClass) => {
    if (next === asset) return;
    setAsset(next);
    // 保证金单位随资产变化，清空直接填写的保证金与校准价，避免 BTC / USDT 混用
    patch({ margin: "", exchangeLiq: "", target: "" });
    setCalibrationMsg("");
  };

  const switchQtyUnit = (next: QtyUnit) => {
    if (next === form.qtyUnit) return;
    if (!(entryNum > 0) || !Number.isFinite(qtyNum)) {
      patch({ qtyUnit: next });
      return;
    }
    // 换单位保持同一笔仓位：BTC 数量 × 开仓价 = USDT 名义价值
    patch({
      qtyUnit: next,
      qty:
        next === "usd"
          ? String(Number((qtyNum * entryNum).toFixed(2)))
          : String(Number((qtyNum / entryNum).toFixed(6))),
    });
  };

  const applyImportedState = (next: ImportedState) => {
    setAsset(next.asset);
    setMode(next.mode);
    setSide(next.side);
    setForm(next.form);
    if (next.funding) setFunding(next.funding);
    const rows = next.tranches.length ? next.tranches : [{ price: "", usdt: "" }];
    setTranches(
      rows.map((row) => {
        trancheSeq.current += 1;
        return { id: trancheSeq.current, ...row };
      }),
    );
    // 导入值是用户明确给定的，阻止实时价首次回填覆盖
    seeded.current = true;
    setCalibrationMsg("");
  };

  const fillLive = () => {
    const price = live.ticker?.price;
    if (!price) return;
    seeded.current = true;
    const text = String(roundPrice(price));
    patch(mode === "existing" ? { markPrice: text } : { entryPrice: text });
  };

  return (
    <SimulatorLayout
      sidebar={
        <>
          <Section title="计算模式">
            <Segmented<PositionMode>
              size="sm"
              value={mode}
              onChange={(next) => {
                setMode(next);
                patch({ target: "" });
              }}
              options={[
                { value: "plan", label: "预估开仓" },
                { value: "existing", label: "已有仓位" },
              ]}
            />
            <p className="text-[11px] leading-snug text-muted">
              {mode === "plan"
                ? "按计划买入价与数量估算建仓成本、占用保证金与开仓后的强平价。"
                : "按开仓均价与当前价计算浮动盈亏、保证金率，并反推把强平价推到目标价位所需的保证金。"}
            </p>
          </Section>

          <Section title="交易参数">
            {!isSpot && (
              <Field label="方向">
                <Segmented<PositionSide>
                  size="sm"
                  value={side}
                  onChange={(next) => {
                    setSide(next);
                    patch({ target: "" });
                  }}
                  options={[
                    { value: "long", label: "做多" },
                    { value: "short", label: "做空" },
                  ]}
                />
              </Field>
            )}

            <div className="grid grid-cols-2 gap-2">
              <Field label={mode === "plan" ? "计划买入价" : "开仓均价"}>
                <NumberInput
                  value={form.entryPrice}
                  onChange={(entryPrice) => {
                    seeded.current = true;
                    patch({ entryPrice });
                  }}
                  suffix="USDT"
                  min={0}
                />
              </Field>
              <QtyField
                label={form.qtyUnit === "btc" ? "数量" : "名义价值"}
                value={form.qty}
                unit={form.qtyUnit}
                onChange={(qty) => patch({ qty })}
                onUnitChange={switchQtyUnit}
              />
            </div>
            <p className="text-[11px] leading-snug text-muted">
              {form.qtyUnit === "btc" ? (
                <>
                  {mode === "plan" ? "买入" : "持仓"} {fmtBtc(qtyBtc || 0)} BTC，名义价值约{" "}
                  <span className="num text-fg">{fmtUsd(notionalPreview)}</span> USDT
                </>
              ) : (
                <>
                  名义价值约 <span className="num text-fg">{fmtUsd(notionalPreview)}</span> USDT ≈ {fmtBtc(qtyBtc || 0)} BTC
                  （按开仓价）
                </>
              )}
              {isInverse && "。币本位 1 张 = 1 美元，名义价值即张数"}
            </p>

            {mode === "existing" && (
              <Field label="当前价格" hint="标记价，用于计算浮动盈亏与保证金率">
                <NumberInput
                  value={form.markPrice}
                  onChange={(markPrice) => {
                    seeded.current = true;
                    patch({ markPrice });
                  }}
                  suffix="USDT"
                  min={0}
                />
              </Field>
            )}

            {!isSpot && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="杠杆倍数">
                    <NumberInput value={form.leverage} onChange={(leverage) => patch({ leverage })} suffix="x" min={1} max={125} />
                  </Field>
                  <Field label="维持保证金率">
                    <NumberInput
                      value={form.maintenanceMarginRate}
                      onChange={(maintenanceMarginRate) => patch({ maintenanceMarginRate })}
                      suffix="%"
                      min={0}
                    />
                  </Field>
                </div>
                <div className="flex flex-wrap gap-1">
                  {LEVERAGE_PRESETS.map((value) => (
                    <SmallButton key={value} onClick={() => patch({ leverage: String(value) })}>
                      {value}x
                    </SmallButton>
                  ))}
                </div>

                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
                  <Field label="手续费率（单边）">
                    <NumberInput value={form.feeRate} onChange={(feeRate) => patch({ feeRate })} suffix="%" min={0} />
                  </Field>
                  <div className="flex gap-1 pb-0.5">
                    {FEE_PRESETS.map((value) => (
                      <SmallButton key={value} onClick={() => patch({ feeRate: value })}>
                        {value}%
                      </SmallButton>
                    ))}
                  </div>
                </div>

                {mode === "existing" && (
                  <>
                    <Field
                      label="持仓保证金"
                      hint={
                        derivedMarginPreview !== null
                          ? `单位 ${unit}；留空按 ${form.leverage || "—"}x 自动（${unit === "BTC" ? fmtBtc(derivedMarginPreview) : fmtUsd(derivedMarginPreview)} ${unit}），可直接抄交易所「保证金」`
                          : `单位 ${unit}；留空按杠杆自动，可直接抄交易所「保证金」`
                      }
                    >
                      <NumberInput
                        value={form.margin}
                        onChange={(margin) => {
                          patch({ margin });
                          setCalibrationMsg("");
                        }}
                        suffix={unit}
                        min={0}
                        placeholder={
                          derivedMarginPreview !== null
                            ? unit === "BTC"
                              ? fmtBtc(derivedMarginPreview)
                              : fmtUsd(derivedMarginPreview)
                            : undefined
                        }
                      />
                    </Field>

                    <details className="rounded border border-line/70 bg-panel-2/30 px-2 py-1.5">
                      <summary className="cursor-pointer select-none text-[11px] text-muted">
                        用交易所强平价校准保证金
                      </summary>
                      <div className="mt-2 space-y-2">
                        <p className="text-[10px] leading-snug text-muted">
                          全仓的强平价包含账户其他抵押，和「保证金」并不一一对应；填入交易所强平价，反推能复现该价位的有效保证金。
                        </p>
                        <div className="flex gap-2">
                          <div className="min-w-0 flex-1">
                            <NumberInput
                              value={form.exchangeLiq}
                              onChange={(exchangeLiq) => patch({ exchangeLiq })}
                              suffix="USDT"
                              min={0}
                              placeholder="如 47826.1"
                            />
                          </div>
                          <button
                            type="button"
                            onClick={calibrateMargin}
                            className="h-8 shrink-0 rounded border border-accent/60 bg-accent/10 px-2 text-xs text-accent transition-colors hover:bg-accent/20"
                          >
                            校准
                          </button>
                        </div>
                        {calibrationMsg && <p className="text-[10px] leading-snug text-muted">{calibrationMsg}</p>}
                      </div>
                    </details>
                  </>
                )}
              </>
            )}

            {isSpot && (
              <Field label="手续费率（单边）" hint="现货买入与卖出各收一次">
                <NumberInput value={form.feeRate} onChange={(feeRate) => patch({ feeRate })} suffix="%" min={0} />
              </Field>
            )}

            <details className="rounded border border-line/70 bg-panel-2/30 px-2 py-1.5">
              <summary className="cursor-pointer select-none text-[11px] text-muted">怎么从交易所抄数？</summary>
              <ul className="mt-2 space-y-1 text-[10px] leading-snug text-muted">
                <li>· 开仓价格 → 开仓均价；标记价格 → 当前价格。</li>
                <li>
                  · 数量：币本位交易所的「数量(BTC)」按标记价折算，和开仓时的 BTC 数量不同；建议切到 USDT
                  按名义价值填。
                </li>
                <li>
                  · 保证金 → 持仓保证金（单位随资产：U本位 USDT、币本位 BTC）；留空则按名义价值 / 杠杆自动算。
                </li>
                <li>
                  · 全仓的强平价含账户其他抵押，直接填保证金会显示权益为负；填交易所强平价点「校准」，反推有效保证金。
                </li>
              </ul>
            </details>
          </Section>

          <Section title="估算结果">
            <dl className="space-y-2 text-xs">
              <SummaryRow label="名义价值" value={`${fmtUsd(notionalPreview)} USDT`} />
              <SummaryRow
                label={isSpot ? "买入本金" : "占用保证金"}
                value={
                  estimate
                    ? isInverse
                      ? `${fmtBtc(estimate.margin)} BTC`
                      : `${fmtUsd(estimate.margin)} USDT`
                    : "—"
                }
                hint={isInverse && estimate ? `≈ ${fmtUsd(estimate.margin * estimate.markPrice)} USDT` : undefined}
              />
              <SummaryRow
                label="建仓总成本"
                value={
                  estimate
                    ? isInverse
                      ? `${fmtBtc(estimate.totalCost)} BTC`
                      : `${fmtUsd(estimate.totalCost)} USDT`
                    : "—"
                }
              />
              {!isSpot && (
                <SummaryRow
                  label="预估强平价"
                  value={estimate?.liquidationPrice ? `${fmtPrice(estimate.liquidationPrice)} USDT` : "—"}
                  className="text-down"
                />
              )}
            </dl>
          </Section>
        </>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-panel px-3 py-2">
        <div className="flex flex-wrap gap-1">
          {ASSET_TABS.map((tab) => {
            const active = asset === tab.value;
            return (
              <button
                key={tab.value}
                type="button"
                onClick={() => changeAsset(tab.value)}
                className={`rounded-md px-3 py-1.5 text-left transition-colors ${
                  active ? "bg-panel-2 ring-1 ring-accent/50" : "hover:bg-panel-2/60"
                }`}
              >
                <span className={`block text-sm ${active ? "font-medium text-fg" : "text-muted"}`}>{tab.label}</span>
                <span className="block text-[10px] text-muted">{tab.hint}</span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="rounded bg-panel-2 px-1.5 py-0.5 text-muted">BTC / USDT</span>
          <span className="num text-base font-medium">
            {live.ticker ? fmtPrice(live.ticker.price) : live.loading ? "…" : "—"}
          </span>
          {live.ticker && (
            <span className={`num text-xs ${pnlClass(live.ticker.changePercent)}`}>{fmtPct(live.ticker.changePercent)}</span>
          )}
          {live.ticker ? (
            <>
              <span className="num text-[11px] text-muted">{fmtTime(live.receivedAt)}</span>
              <SmallButton onClick={fillLive} title="把最新价填入价格输入框">
                填入{mode === "existing" ? "当前价" : "买入价"}
              </SmallButton>
            </>
          ) : live.error ? (
            <SmallButton onClick={live.refresh} title={live.error}>
              行情不可用，重试
            </SmallButton>
          ) : null}
          <span className="h-5 w-px bg-line" aria-hidden="true" />
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="设置：导入 / 导出当前数据"
            aria-label="设置"
            className="flex h-8 w-8 items-center justify-center rounded border border-line text-muted transition-colors hover:border-accent hover:text-accent"
          >
            <GearIcon />
          </button>
        </div>
      </div>

      {!estimate ? (
        <Card>
          <div className="px-4 py-6 text-sm text-down">{errorMsg ?? "参数不完整，无法计算"}</div>
        </Card>
      ) : (
        <>
          <Card
            title="成本与风险概览"
            extra={
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted">
                  {ASSET_CLASS_LABEL[asset]} · {mode === "plan" ? "预估开仓" : "已有仓位"}
                  {!isSpot && ` · ${side === "long" ? "做多" : "做空"} ${estimate.leverage}x`}
                </span>
                {isInverse && (
                  <>
                    <span className="text-[11px] text-muted">盈亏单位</span>
                    <Segmented
                      size="sm"
                      value={pnlUnit}
                      onChange={setPnlUnit}
                      options={[
                        { value: "usd", label: "USDT" },
                        { value: "btc", label: "BTC" },
                      ]}
                    />
                  </>
                )}
              </div>
            }
          >
            <div className={`grid grid-cols-2 gap-2 p-3 sm:grid-cols-3 ${isSpot ? "xl:grid-cols-3" : "xl:grid-cols-4"}`}>
              {kpis.map((kpi) => (
                <div key={kpi.label} className="rounded-md border border-line bg-panel-2/40 px-3 py-2.5">
                  <div className="text-[11px] text-muted">{kpi.label}</div>
                  <div className={`num mt-1 text-lg font-semibold ${kpi.className ?? "text-fg"}`}>{kpi.value}</div>
                  {kpi.sub && <div className="mt-0.5 truncate text-[11px] text-muted">{kpi.sub}</div>}
                </div>
              ))}
            </div>
          </Card>

          <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
            <Card title={isSpot ? "持仓市值与成本" : "权益与强平"} extra={<ChartLegend spot={isSpot} liquidation={estimate.liquidationPrice !== null} />}>
              <RiskChart
                asset={asset}
                side={side}
                entryPrice={estimate.entryPrice}
                markPrice={estimate.markPrice}
                qty={estimate.qty}
                margin={estimate.margin}
                maintenanceMarginRate={estimate.maintenanceMarginRate}
                liquidationPrice={estimate.liquidationPrice}
                totalCost={estimate.totalCost}
                unit={unit}
              />
            </Card>

            {isSpot ? (
              <Card title="现货没有强平" extra={<span className="text-[11px] text-muted">无杠杆 · 无保证金</span>}>
                <div className="space-y-3 p-4">
                  <p className="text-xs leading-relaxed text-muted">
                    现货按全额本金买入，价格下跌只体现为浮亏，不会被强制平仓；最大亏损为全部建仓成本。
                  </p>
                  <div className="rounded-md border border-line bg-panel-2 px-3 py-2">
                    <div className="text-[11px] text-muted">最大亏损（价格归零）</div>
                    <div className="num mt-1 text-xl font-semibold text-down">{fmtUsd(estimate.totalCost)} USDT</div>
                    <div className="text-[11px] text-muted">占建仓成本 100%</div>
                  </div>
                  <dl className="space-y-1.5 text-xs">
                    <SummaryRow label="持仓数量" value={`${fmtBtc(estimate.qty)} BTC`} />
                    <SummaryRow label="持仓均价" value={`${fmtPrice(estimate.totalCost / estimate.qty)} USDT`} />
                    <SummaryRow label="回本价" value={`${fmtPrice(estimate.totalCost / (estimate.qty * (1 - estimate.feeRate)))} USDT`} />
                    <SummaryRow label="当前浮盈" value={`${fmtUsd(estimate.unrealizedPnl, true)} USDT`} className={pnlClass(estimate.unrealizedPnl)} />
                  </dl>
                  <p className="text-[11px] leading-snug text-muted">
                    若要对比杠杆效果，可切换到 U本位 / 币本位页签查看保证金与强平价。
                  </p>
                </div>
              </Card>
            ) : (
              <Card
                title="把强平价推到指定价位"
                extra={
                  <span className="text-[11px] text-muted">
                    {Math.abs(estimate.margin - estimate.initialMargin) > (isInverse ? 1e-8 : 0.01)
                      ? "逐仓口径 · 按有效保证金"
                      : `逐仓 ${side === "long" ? "多单" : "空单"}`}
                  </span>
                }
              >
                <div className="space-y-3 p-4">
                  {estimate.equity <= 0 && (
                    <div className="rounded-md border border-accent/40 bg-accent/5 px-3 py-2 text-[11px] leading-relaxed text-accent">
                      当前权益已 ≤ 0：全仓仓位通常由账户其他余额支撑，逐仓口径会判定已击穿。可在左侧「用交易所强平价校准保证金」反推有效保证金。
                    </div>
                  )}
                  <Field
                    label="目标强平价"
                    hint={
                      estimate.liquidationPrice ? `当前强平价 ${fmtPrice(estimate.liquidationPrice)} USDT` : "当前保证金下无法形成强平价"
                    }
                  >
                    <NumberInput
                      value={form.target}
                      onChange={(value) => patch({ target: value })}
                      suffix="USDT"
                      min={0}
                      placeholder={defaultTarget > 0 ? fmtPrice(defaultTarget) : "目标价"}
                    />
                  </Field>

                  {estimate.liquidationPrice !== null && (
                    <div className="flex flex-wrap gap-1">
                      <SmallButton
                        onClick={() =>
                          patch({
                            target: String(
                              roundPrice(
                                estimate.liquidationPrice! * (side === "long" ? 0.95 : 1.05),
                              ),
                            ),
                          })
                        }
                      >
                        再远 5%
                      </SmallButton>
                      <SmallButton
                        onClick={() =>
                          patch({
                            target: String(
                              roundPrice(
                                estimate.liquidationPrice! * (side === "long" ? 0.9 : 1.1),
                              ),
                            ),
                          })
                        }
                      >
                        再远 10%
                      </SmallButton>
                      <SmallButton
                        onClick={() =>
                          patch({
                            target: String(
                              roundPrice(
                                estimate.liquidationPrice! * (side === "long" ? 0.8 : 1.2),
                              ),
                            ),
                          })
                        }
                      >
                        再远 20%
                      </SmallButton>
                      {form.target !== "" && <SmallButton onClick={() => patch({ target: "" })}>重置</SmallButton>}
                    </div>
                  )}

                  {topUp && !topUp.feasible ? (
                    <div className="rounded-md border border-line bg-panel-2 px-3 py-3 text-xs leading-relaxed text-muted">
                      {side === "long" ? "多单" : "空单"}的强平价必须
                      {side === "long" ? "低于" : "高于"}开仓价 {fmtPrice(estimate.entryPrice)} USDT，该目标价不构成有效强平价。
                    </div>
                  ) : topUp && Math.abs(topUp.delta) <= tol ? (
                    <div className="rounded-md border border-up/40 bg-up/5 px-3 py-3">
                      <div className="text-[11px] text-muted">保证金已足够</div>
                      <div className="num mt-1 text-xl font-semibold text-up">强平价 ≈ {fmtPrice(target)}</div>
                      <div className="mt-1 text-[11px] text-muted">当前保证金刚好覆盖目标价位，无需调整。</div>
                    </div>
                  ) : topUp && topUp.delta > 0 ? (
                    <div className="rounded-md border border-down/40 bg-down/5 px-3 py-3">
                      <div className="text-[11px] text-muted">需补充保证金</div>
                      <div className="num mt-1 text-2xl font-semibold text-down">+{amountText(topUp.delta)}</div>
                      <div className="mt-1 text-[11px] text-muted">
                        追加后强平价 {fmtPrice(target)} USDT，实际杠杆 {(topUp.resultingLeverage ?? 0).toFixed(2)}x
                      </div>
                    </div>
                  ) : topUp ? (
                    <div className="rounded-md border border-up/40 bg-up/5 px-3 py-3">
                      <div className="text-[11px] text-muted">无需补充，可撤出保证金</div>
                      <div className="num mt-1 text-2xl font-semibold text-up">{amountText(-topUp.delta)}</div>
                      <div className="mt-1 text-[11px] text-muted">
                        目标价位比当前强平价更近，保证金存在富余。
                      </div>
                    </div>
                  ) : null}

                  {topUp && (
                    <dl className="space-y-1.5 text-xs">
                      <SummaryRow label="当前保证金" value={amountText(estimate.margin)} />
                      <SummaryRow label="目标所需保证金" value={amountText(topUp.requiredMargin)} />
                      <SummaryRow
                        label="所需保证金 / 名义价值"
                        value={fmtPct(topUp.requiredMarginRatio, false)}
                      />
                      <SummaryRow
                        label="补充后实际杠杆"
                        value={topUp.resultingLeverage ? `${topUp.resultingLeverage.toFixed(2)}x` : "—"}
                      />
                      <SummaryRow
                        label="补充后距现价"
                        value={fmtPct(
                          side === "long"
                            ? (estimate.markPrice - target) / estimate.markPrice
                            : (target - estimate.markPrice) / estimate.markPrice,
                          false,
                        )}
                      />
                    </dl>
                  )}

                  {mode === "existing" && topUp && topUp.delta > tol && (
                    <button
                      type="button"
                      onClick={applyTopUp}
                      className="h-8 w-full rounded border border-accent/60 bg-accent/10 text-xs text-accent transition-colors hover:bg-accent/20"
                    >
                      计入持仓保证金
                    </button>
                  )}

                  <p className="border-t border-line pt-3 text-[11px] leading-relaxed text-muted">
                    {isInverse
                      ? side === "long"
                        ? `目标所需保证金 = 张数 × (1 + 维持保证金率) / 目标价 − ${fmtBtc(estimate.qty)} BTC`
                        : `目标所需保证金 = ${fmtBtc(estimate.qty)} BTC − 张数 × (1 − 维持保证金率) / 目标价`
                      : side === "long"
                        ? "目标所需保证金 = 开仓价 × 数量 − 目标价 × 数量 × (1 − 维持保证金率)"
                        : "目标所需保证金 = 目标价 × 数量 × (1 + 维持保证金率) − 开仓价 × 数量"}
                    ；补充量 = 目标所需 − 当前保证金。
                  </p>
                </div>
              </Card>
            )}
          </div>

          {isInverse && mode === "existing" && tranchePlan && (
            <Card
              title="分批补保证金"
              extra={<span className="text-[11px] text-muted">USDT 买入 BTC · 逐笔推演强平价</span>}
            >
              <div className="grid gap-4 p-4 xl:grid-cols-[minmax(0,1fr)_300px]">
                <div className="space-y-2">
                  <p className="text-[11px] leading-relaxed text-muted">
                    每行填「买入价 + 投入 USDT」，按该价买入 BTC 后计入保证金并重算强平价；上方补仓金额仍按当前保证金计。
                  </p>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[720px] text-xs">
                      <thead className="text-muted">
                        <tr className="border-b border-line">
                          <th className="px-2 py-1.5 text-left font-normal">#</th>
                          <th className="px-2 py-1.5 text-left font-normal">买入价</th>
                          <th className="px-2 py-1.5 text-left font-normal">投入</th>
                          <th className="px-2 py-1.5 text-right font-normal">得到 BTC</th>
                          <th className="px-2 py-1.5 text-right font-normal">补后保证金</th>
                          <th className="px-2 py-1.5 text-right font-normal">补后强平价</th>
                          <th className="w-10 px-1 py-1.5" />
                        </tr>
                      </thead>
                      <tbody>
                        {tranchePlan.rows.map((row, index) => {
                          const formRow = tranches[index];
                          return (
                            <tr key={formRow.id} className="border-b border-line/60 last:border-0">
                              <td className="px-2 py-1.5 text-muted">{index + 1}</td>
                              <td className="px-2 py-1.5">
                                <NumberInput
                                  value={formRow.price}
                                  onChange={(value) => patchTranche(formRow.id, { price: value })}
                                  min={0}
                                  placeholder="50000"
                                />
                              </td>
                              <td className="px-2 py-1.5">
                                <NumberInput
                                  value={formRow.usdt}
                                  onChange={(value) => patchTranche(formRow.id, { usdt: value })}
                                  min={0}
                                  placeholder="5000"
                                />
                              </td>
                              <td className="num px-2 py-1.5 text-right">{row.valid ? fmtBtc(row.btc) : "—"}</td>
                              <td className="num whitespace-nowrap px-2 py-1.5 text-right">
                                {fmtBtc(row.marginAfter)} <span className="text-[10px] text-muted">BTC</span>
                              </td>
                              <td className={`num px-2 py-1.5 text-right ${row.blocked ? "text-down" : ""}`}>
                                {row.liquidationAfter ? fmtPrice(row.liquidationAfter) : "—"}
                                {row.blocked && <div className="text-[10px]">先于成交强平</div>}
                              </td>
                              <td className="w-10 whitespace-nowrap py-1.5 pl-3 pr-1 text-right">
                                <button
                                  type="button"
                                  aria-label={`删除第 ${index + 1} 笔`}
                                  title="删除这一笔"
                                  onClick={() => removeTranche(formRow.id)}
                                  disabled={tranches.length === 1}
                                  className="inline-flex h-6 w-6 items-center justify-center rounded text-muted/70 transition-colors hover:bg-panel-2 hover:text-down disabled:opacity-30"
                                >
                                  <TrashIcon />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={addTranche}
                      disabled={tranches.length >= MAX_TRANCHES}
                      className="rounded border border-line px-2.5 py-1 text-[11px] text-muted transition-colors hover:border-accent hover:text-accent disabled:opacity-40"
                    >
                      ＋ 添加一笔
                    </button>
                    <span className="text-[10px] text-muted">
                      最多 {MAX_TRANCHES} 笔；买入价越过补前强平价时，该笔会先触发强平
                    </span>
                  </div>
                </div>

                <div className="space-y-2 rounded-md border border-line bg-panel-2/40 p-3">
                  <div className="text-xs font-medium">补后汇总</div>
                  <dl className="space-y-1.5 text-xs">
                    <SummaryRow label="合计投入" value={`${fmtUsd(tranchePlan.totalUsdt)} USDT`} />
                    <SummaryRow label="买到 BTC" value={`${fmtBtc(tranchePlan.totalBtc)} BTC`} />
                    <SummaryRow
                      label="平均买入价"
                      value={tranchePlan.averagePrice ? `${fmtPrice(tranchePlan.averagePrice)} USDT` : "—"}
                    />
                    <SummaryRow label="补后保证金" value={`${fmtBtc(tranchePlan.marginAfter)} BTC`} />
                    <SummaryRow
                      label="补后强平价"
                      value={tranchePlan.liquidationAfter ? `${fmtPrice(tranchePlan.liquidationAfter)} USDT` : "—"}
                    />
                  </dl>
                  <div className="border-t border-line pt-2">
                    <div className="text-[11px] text-muted">
                      目标强平价 {fmtPrice(target)} USDT
                      {form.target.trim() === "" && <span className="text-muted/70"> · 默认</span>}
                    </div>
                    {tranchePlan.gapBtc === null ? (
                      <div className="mt-1 text-xs text-muted">
                        {tranchePlan.targetFeasible
                          ? "填目标价后显示缺口"
                          : `目标价需${side === "long" ? "低于" : "高于"}开仓价`}
                      </div>
                    ) : tranchePlan.gapBtc > 0 ? (
                      <>
                        <div className="num mt-1 text-lg font-semibold text-down">
                          还差 {fmtBtc(tranchePlan.gapBtc)} BTC
                        </div>
                        <div className="text-[11px] text-muted">
                          ≈ {tranchePlan.gapUsd !== null ? fmtUsd(tranchePlan.gapUsd) : "—"} USDT（按现价{" "}
                          {fmtPrice(estimate.markPrice)}）
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="num mt-1 text-lg font-semibold text-up">已覆盖目标</div>
                        <div className="text-[11px] text-muted">
                          富余 {fmtBtc(-tranchePlan.gapBtc)} BTC
                          {tranchePlan.gapUsd !== null ? ` ≈ ${fmtUsd(-tranchePlan.gapUsd)} USDT` : ""}
                        </div>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={applyTranches}
                    disabled={tranchePlan.totalBtc <= 0}
                    className="h-8 w-full rounded border border-accent/60 bg-accent/10 text-xs text-accent transition-colors hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    计入保证金并清空分批
                  </button>
                  <p className="text-[10px] leading-snug text-muted">
                    按现价折算 USDT；未计买入手续费、换币滑点与资金费。
                  </p>
                </div>
              </div>
            </Card>
          )}

          {isInverse && estimate && (
            <FundingFeeCard estimate={estimate} value={funding} onChange={(next) => setFunding((f) => ({ ...f, ...next }))} />
          )}

          <div className="grid gap-4 xl:grid-cols-2">
            <Card title="计算明细" extra={<span className="text-xs text-muted">{isSpot ? "现货" : "逐仓"}</span>}>
              <dl className="grid grid-cols-1 gap-x-6 gap-y-2 px-4 py-3 text-xs sm:grid-cols-2">
                {detailRows.map((row) => (
                  <SummaryRow key={row.label} label={row.label} value={row.value} hint={row.sub} className={row.className} />
                ))}
              </dl>
            </Card>

            <Card
              title="价格情景"
              extra={
                <span className="text-xs text-muted">
                  盈亏折算 {pnlInBtc ? "BTC" : "USDT"} · 收益率按{isSpot ? "成本" : "保证金"}
                </span>
              }
            >
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="text-muted">
                    <tr className="border-b border-line">
                      <th className="px-3 py-2 text-left font-normal">价格</th>
                      <th className="px-3 py-2 text-right font-normal">涨跌</th>
                      <th className="px-3 py-2 text-right font-normal">浮动盈亏{pnlInBtc ? "（BTC）" : ""}</th>
                      <th className="px-3 py-2 text-right font-normal">收益率</th>
                      <th className="px-3 py-2 text-right font-normal">{isSpot ? "市值" : "保证金率"}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scenarios.map((row) => {
                      const active = Math.abs(row.price - estimate.markPrice) < 0.01;
                      return (
                        <tr
                          key={row.price}
                          className={`border-b border-line/60 last:border-0 ${active ? "bg-panel-2/60" : ""}`}
                        >
                          <td className={`num px-3 py-1.5 text-left ${active ? "text-accent" : ""}`}>
                            {fmtPrice(row.price)}
                          </td>
                          <td className={`num px-3 py-1.5 text-right ${pnlClass(row.change)}`}>{fmtPct(row.change)}</td>
                          <td className={`num px-3 py-1.5 text-right ${pnlClass(row.mtm.unrealizedPnlUsd)}`}>
                            {pnlInBtc ? fmtBtcSigned(row.mtm.unrealizedPnl) : fmtUsd(row.mtm.unrealizedPnlUsd, true)}
                          </td>
                          <td className={`num px-3 py-1.5 text-right ${pnlClass(row.roe ?? 0)}`}>{fmtPct(row.roe)}</td>
                          <td className="num px-3 py-1.5 text-right">
                            {isSpot ? (
                              fmtUsd(row.mtm.equity)
                            ) : row.crossed ? (
                              <span className="text-down">已击穿</span>
                            ) : (
                              <span className={riskTextClass(estimate.riskLevel)}>{ratioText(row.mtm.marginRatio)}</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>

          <Card
            title="三类资产对比"
            extra={<span className="text-xs text-muted">同一价格 / 数量 / 杠杆，保证金按杠杆推导</span>}
          >
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-muted">
                  <tr className="border-b border-line">
                    <th className="px-4 py-2 text-left font-normal">资产</th>
                    <th className="px-4 py-2 text-right font-normal">名义价值</th>
                    <th className="px-4 py-2 text-right font-normal">占用保证金</th>
                    <th className="px-4 py-2 text-right font-normal">建仓总成本</th>
                    <th className="px-4 py-2 text-right font-normal">开仓手续费</th>
                    <th className="px-4 py-2 text-right font-normal">强平价</th>
                    <th className="px-4 py-2 text-right font-normal">距开仓价</th>
                    <th className="px-4 py-2 text-right font-normal">实际杠杆</th>
                  </tr>
                </thead>
                <tbody>
                  {comparison.map((row) => {
                    if (!row) return null;
                    const rowBtc = row.marginUnit === "BTC";
                    return (
                      <tr key={row.asset} className="border-b border-line/60 last:border-0">
                        <td className="px-4 py-2.5">
                          <span className={row.asset === asset ? "font-medium text-accent" : "text-fg"}>
                            {ASSET_CLASS_LABEL[row.asset]}
                          </span>
                          <span className="ml-2 text-[11px] text-muted">{rowBtc ? "反向" : row.asset === "spot" ? "全额" : "线性"}</span>
                        </td>
                        <td className="num px-4 py-2.5 text-right">{fmtUsd(row.notional)}</td>
                        <td className="num px-4 py-2.5 text-right">
                          {rowBtc ? `${fmtBtc(row.margin)} BTC` : fmtUsd(row.margin)}
                          {rowBtc && <div className="text-[10px] text-muted">≈ {fmtUsd(row.margin * row.markPrice)}</div>}
                        </td>
                        <td className="num px-4 py-2.5 text-right">
                          {rowBtc ? `${fmtBtc(row.totalCost)} BTC` : fmtUsd(row.totalCost)}
                        </td>
                        <td className="num px-4 py-2.5 text-right">
                          {rowBtc ? `${fmtBtc(row.openFee)} BTC` : fmtUsd(row.openFee)}
                        </td>
                        <td className="num px-4 py-2.5 text-right">
                          {row.liquidationPrice ? <span className="text-down">{fmtPrice(row.liquidationPrice)}</span> : <span className="text-muted">无强平</span>}
                        </td>
                        <td className="num px-4 py-2.5 text-right">
                          {row.liquidationPrice ? fmtPct(row.liquidationPrice / row.entryPrice - 1) : "—"}
                        </td>
                        <td className="num px-4 py-2.5 text-right">
                          {row.effectiveLeverage ? `${row.effectiveLeverage.toFixed(2)}x` : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>

          <Card title="计算口径">
            <ul className="space-y-1.5 px-4 py-3 text-[11px] leading-relaxed text-muted">
              <li>· 现货按全额本金买入，成本含开仓手续费；不存在强平，最大亏损为全部建仓成本。</li>
              <li>· U本位按 USDT 计价与结算，名义价值 = 价格 × BTC 数量；币本位 1 张 = 1 美元面值，保证金与盈亏以 BTC 计。</li>
              <li>· 强平价按逐仓「权益 = 维持保证金」求解：U本位多单 P = (开仓价×数量 − 保证金) / (数量×(1 − 维持保证金率))，其余方向与币本位按同一原理推导。</li>
              <li>· 未计手续费、资金费与维持保证金档位对强平价的影响，实际强平价会略早于计算值；手续费按单边 Taker 费率，开仓与预估平仓各收一次。</li>
              <li>· 已有仓位可直接填交易所「保证金」（U本位 USDT、币本位 BTC）；留空则按「名义价值 / 杠杆」推导，点击「计入持仓保证金」可模拟补仓效果。</li>
              <li>· 本页按逐仓计算强平价；交易所全仓的强平价还取决于账户全部权益，可用「用交易所强平价校准保证金」反推出包含其他抵押的有效保证金。</li>
              <li>· 分批补保证金按每笔「投入 USDT ÷ 买入价」买入 BTC 计入保证金；买入价越过该笔补前强平价时，价格到不了买点就会先强平。</li>
              <li>· 资金费按 UTC 整点对齐逐期结算（8 小时周期为 00:00 / 08:00 / 16:00），每期 = 张数 × 费率 ÷ 结算价；只补保证金不改张数时每期金额不变，实际费率与结算价以交易所公示为准。</li>
            </ul>
          </Card>
        </>
      )}
      {settingsOpen && typeof document !== "undefined"
        ? createPortal(
            <SettingsDialog
              json={exportJson}
              summary={positionSummary}
              onClose={() => setSettingsOpen(false)}
              onApply={applyImportedState}
            />,
            document.body,
          )
        : null}
    </SimulatorLayout>
  );
}

function QtyField({
  label,
  value,
  unit,
  onChange,
  onUnitChange,
}: {
  label: string;
  value: string;
  unit: QtyUnit;
  onChange: (value: string) => void;
  onUnitChange: (unit: QtyUnit) => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted">{label}</span>
        <div className="flex rounded border border-line p-0.5" role="group" aria-label="数量单位">
          {(["btc", "usd"] as QtyUnit[]).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => onUnitChange(option)}
              className={`rounded-sm px-1.5 py-0.5 text-[10px] transition-colors ${
                unit === option ? "bg-line text-fg" : "text-muted hover:text-fg"
              }`}
            >
              {option === "btc" ? "BTC" : "USDT"}
            </button>
          ))}
        </div>
      </div>
      <NumberInput value={value} onChange={onChange} suffix={unit === "btc" ? "BTC" : "USDT"} min={0} />
    </div>
  );
}

function SummaryRow({
  label,
  value,
  hint,
  className = "",
}: {
  label: string;
  value: string;
  hint?: string;
  className?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className={`num text-right ${className || "text-fg"}`}>
        {value}
        {hint && <span className="ml-1 text-[10px] text-muted">{hint}</span>}
      </dd>
    </div>
  );
}

function ChartLegend({ spot, liquidation }: { spot: boolean; liquidation: boolean }) {
  const items = [
    { color: "#f0b90b", label: spot ? "持仓市值" : "账户权益" },
    ...(spot ? [{ color: "#f6465d", label: "建仓成本" }] : [{ color: "#f6465d", label: "维持保证金" }]),
    { color: "#5e6673", label: "开仓价" },
    { color: "#eaecef", label: "标记价" },
    ...(liquidation ? [{ color: "#f6465d", label: "强平价" }] : []),
  ];
  return (
    <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted">
      {items.map((item) => (
        <span key={item.label} className="flex items-center gap-1">
          <i className="inline-block h-0.5 w-3" style={{ background: item.color }} />
          {item.label}
        </span>
      ))}
    </div>
  );
}

const dialogSecondaryButton =
  "h-8 rounded border border-line px-3 text-xs text-muted transition-colors hover:border-accent hover:text-accent";
const dialogPrimaryButton =
  "h-8 rounded border border-accent/60 bg-accent/10 px-3 text-xs text-accent transition-colors hover:bg-accent/20";

function SettingsDialog({
  json,
  summary,
  onClose,
  onApply,
}: {
  json: string;
  summary: string;
  onClose: () => void;
  onApply: (state: ImportedState) => void;
}) {
  const [importText, setImportText] = useState("");
  const [importMsg, setImportMsg] = useState<{ type: "ok" | "error"; text: string } | null>(null);
  const [exportMsg, setExportMsg] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(json);
      setExportMsg("已复制到剪贴板");
    } catch {
      setExportMsg("复制失败，请手动全选复制");
    }
  };

  const download = () => {
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `tradesim-positions-${fileStamp()}.json`;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setExportMsg("已开始下载");
  };

  const readFile = async (file: File) => {
    if (file.size > 1024 * 1024) {
      setImportMsg({ type: "error", text: "文件过大（上限 1 MB）" });
      return;
    }
    try {
      setImportText(await file.text());
      setImportMsg(null);
    } catch {
      setImportMsg({ type: "error", text: "读取文件失败" });
    }
  };

  const apply = () => {
    const result = parseImportPayload(importText);
    if ("error" in result) {
      setImportMsg({ type: "error", text: result.error });
      return;
    }
    onApply(result.state);
    setImportMsg({ type: "ok", text: "导入成功，已应用到当前页面。" });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="关闭设置"
        onClick={onClose}
        className="absolute inset-0 cursor-default bg-black/60 backdrop-blur-[1px]"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="positions-settings-title"
        tabIndex={-1}
        className="relative flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-lg border border-line bg-panel shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div>
            <h2 id="positions-settings-title" className="text-sm font-medium">
              设置
            </h2>
            <p className="text-[11px] text-muted">当前页面：{summary}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="flex h-8 w-8 items-center justify-center rounded border border-line text-muted transition-colors hover:border-accent hover:text-accent"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          <section className="space-y-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="text-xs font-medium text-fg">导出当前数据</h3>
                <p className="text-[11px] leading-snug text-muted">
                  资产、模式、方向与全部输入项，可保存为 JSON 备份。
                </p>
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={copy} className={dialogSecondaryButton}>
                  复制
                </button>
                <button type="button" onClick={download} className={dialogSecondaryButton}>
                  下载 .json
                </button>
              </div>
            </div>
            <textarea
              readOnly
              value={json}
              onFocus={(event) => event.currentTarget.select()}
              spellCheck={false}
              className="h-56 w-full resize-y rounded border border-line bg-panel-2 p-2 font-mono text-[11px] leading-relaxed text-fg outline-none focus:border-accent"
            />
            {exportMsg && <p className="text-[11px] text-muted">{exportMsg}</p>}
          </section>

          <section className="space-y-2 border-t border-line pt-4">
            <div>
              <h3 className="text-xs font-medium text-fg">导入数据</h3>
              <p className="text-[11px] leading-snug text-muted">
                粘贴上面格式的 JSON，或选择文件；导入会覆盖当前页面的输入。
              </p>
            </div>
            <textarea
              value={importText}
              onChange={(event) => {
                setImportText(event.target.value);
                setImportMsg(null);
              }}
              spellCheck={false}
              placeholder='{"version":1,"data":{...}}'
              className="h-32 w-full resize-y rounded border border-line bg-panel-2 p-2 font-mono text-[11px] leading-relaxed text-fg outline-none placeholder:text-muted/50 focus:border-accent"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <input
                ref={fileRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void readFile(file);
                  event.target.value = "";
                }}
              />
              <button type="button" onClick={() => fileRef.current?.click()} className={dialogSecondaryButton}>
                选择文件
              </button>
              <button type="button" onClick={apply} className={dialogPrimaryButton}>
                导入并应用
              </button>
            </div>
            {importMsg && (
              <p className={`text-[11px] ${importMsg.type === "error" ? "text-down" : "text-up"}`}>{importMsg.text}</p>
            )}
          </section>

          <p className="border-t border-line pt-3 text-[10px] leading-snug text-muted">
            导入只影响当前浏览器里的页面输入，不会上传到服务器；导出的 JSON 也不包含账户或密钥信息。
          </p>
        </div>
      </div>
    </div>
  );
}

function GearIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}
