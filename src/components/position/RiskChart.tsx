"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { fmtPct, fmtPrice, fmtUsd, pnlClass } from "@/lib/format";
import { positionValueAt, type AssetClass, type PositionSide } from "@/lib/position/calc";

// 权益 / 市值 随价格变化的示意图：曲线与维持保证金线的交点即强平价

const COLORS = {
  equity: "#f0b90b",
  maintenance: "#f6465d",
  entry: "#5e6673",
  mark: "#eaecef",
  grid: "#2b3139",
  muted: "#848e9c",
  danger: "#f6465d",
};

const HEIGHT = 380;
const PAD = { top: 16, right: 14, bottom: 24, left: 66 };

export interface RiskChartProps {
  asset: AssetClass;
  side: PositionSide;
  entryPrice: number;
  markPrice: number;
  qty: number;
  margin: number;
  maintenanceMarginRate: number;
  liquidationPrice: number | null;
  /** 现货用作成本线 */
  totalCost: number;
  unit: "USDT" | "BTC";
}

export function RiskChart(props: RiskChartProps) {
  const { asset, side, entryPrice, markPrice, qty, margin, maintenanceMarginRate, liquidationPrice, totalCost, unit } =
    props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hoverPrice, setHoverPrice] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width ?? 0;
      if (next > 0) setWidth(next);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isSpot = asset === "spot";
  const liq = liquidationPrice !== null && Number.isFinite(liquidationPrice) ? liquidationPrice : null;

  const { xLow, xHigh } = useMemo(() => {
    const anchorLow = Math.min(entryPrice, markPrice);
    const anchorHigh = Math.max(entryPrice, markPrice);
    let low: number;
    let high: number;
    if (liq !== null) {
      if (side === "long") {
        low = Math.min(liq, markPrice) * 0.97;
        high = anchorHigh * 1.06;
      } else {
        low = anchorLow * 0.94;
        high = Math.max(liq, markPrice) * 1.03;
      }
    } else {
      low = anchorLow * 0.72;
      high = anchorHigh * 1.28;
    }
    // 保证窗口至少有 8% 宽度，避免高杠杆下曲线被压成一条竖线
    const minSpan = entryPrice * 0.08;
    if (high - low < minSpan) {
      const mid = (high + low) / 2;
      low = mid - minSpan / 2;
      high = mid + minSpan / 2;
    }
    return { xLow: Math.max(low, entryPrice * 0.01), xHigh: high };
  }, [entryPrice, markPrice, liq, side]);

  const samples = useMemo(() => {
    const points: { price: number; equity: number; maintenance: number }[] = [];
    const count = 120;
    for (let i = 0; i <= count; i++) {
      const price = xLow + ((xHigh - xLow) * i) / count;
      const mtm = positionValueAt({ asset, side, entryPrice, qty, price, margin, maintenanceMarginRate });
      points.push({ price, equity: mtm.equity, maintenance: mtm.maintenanceMargin });
    }
    return points;
  }, [asset, side, entryPrice, qty, margin, maintenanceMarginRate, xLow, xHigh]);

  const { yMin, yMax } = useMemo(() => {
    const values = samples.map((s) => s.equity);
    if (isSpot) values.push(totalCost);
    else values.push(0, margin, ...samples.map((s) => s.maintenance));
    let min = Math.min(...values);
    let max = Math.max(...values);
    const span = Math.max(max - min, Math.abs(max) * 0.02, 1e-9);
    min -= span * 0.08;
    max += span * 0.08;
    return { yMin: min, yMax: max };
  }, [samples, isSpot, totalCost, margin]);

  const plotW = Math.max(width - PAD.left - PAD.right, 10);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (price: number) => PAD.left + ((price - xLow) / (xHigh - xLow)) * plotW;
  const y = (value: number) => PAD.top + ((yMax - value) / (yMax - yMin)) * plotH;

  const linePath = samples
    .map((s, i) => `${i === 0 ? "M" : "L"}${x(s.price).toFixed(2)},${y(s.equity).toFixed(2)}`)
    .join(" ");
  const maintenancePath = samples
    .map((s, i) => `${i === 0 ? "M" : "L"}${x(s.price).toFixed(2)},${y(s.maintenance).toFixed(2)}`)
    .join(" ");
  const areaPath = `${linePath} L${x(xHigh).toFixed(2)},${y(yMin).toFixed(2)} L${x(xLow).toFixed(2)},${y(yMin).toFixed(2)} Z`;

  const gridValues = useMemo(() => {
    const n = 4;
    return Array.from({ length: n + 1 }, (_, i) => yMin + ((yMax - yMin) * i) / n);
  }, [yMin, yMax]);

  const hover = useMemo(() => {
    if (hoverPrice === null) return null;
    const mtm = positionValueAt({
      asset,
      side,
      entryPrice,
      qty,
      price: hoverPrice,
      margin,
      maintenanceMarginRate,
    });
    const pnlPct = isSpot ? mtm.unrealizedPnl / totalCost : margin > 0 ? mtm.unrealizedPnl / margin : null;
    return { ...mtm, pnlPct };
  }, [hoverPrice, asset, side, entryPrice, qty, margin, maintenanceMarginRate, isSpot, totalCost]);

  const onMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const px = Math.min(Math.max(event.clientX - rect.left, PAD.left), PAD.left + plotW);
    const price = xLow + ((px - PAD.left) / plotW) * (xHigh - xLow);
    setHoverPrice(price);
  };

  // 同一张图内的刻度保持相同小数位，避免 0.009721 / 0.017 混排
  const axisDigits = (() => {
    const span = Math.abs(yMax - yMin);
    if (span >= 100) return 0;
    if (span >= 10) return 1;
    if (span >= 1) return 2;
    if (span >= 0.1) return 3;
    if (span >= 0.01) return 4;
    return 6;
  })();

  const axisNumber = (v: number) => {
    const abs = Math.abs(v);
    if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (abs >= 1e4) return `${(v / 1e3).toFixed(1)}k`;
    return v.toLocaleString("en-US", { minimumFractionDigits: axisDigits, maximumFractionDigits: axisDigits });
  };

  return (
    <div ref={wrapRef} className="w-full">
      <div className="flex h-6 items-center justify-between px-4 text-[11px] text-muted">
        {hover ? (
          <>
            <span className="num">
              价格 <span className="text-fg">{fmtPrice(hover.price)}</span>
              <span className="mx-2 text-line">|</span>
              {isSpot ? "市值" : "权益"} <span className="text-fg">{fmtUsd(hover.equity)}</span> {unit}
            </span>
            <span className={`num ${hover.pnlPct === null ? "" : pnlClass(hover.pnlPct)}`}>
              {isSpot ? "浮动盈亏 " : "权益收益率 "}
              {fmtPct(hover.pnlPct)}
              <span className="ml-2 text-muted">{fmtUsd(hover.unrealizedPnlUsd, true)} USDT</span>
            </span>
          </>
        ) : (
          <>
            <span>横轴：价格（USDT） · 纵轴：{isSpot ? "持仓市值" : "账户权益"}（{unit}）</span>
            <span>鼠标移动查看各价位</span>
          </>
        )}
      </div>

      <svg
        width={width}
        height={HEIGHT}
        className="block"
        onMouseMove={onMove}
        onMouseLeave={() => setHoverPrice(null)}
        role="img"
        aria-label="权益与强平价格示意图"
      >
        <defs>
          <linearGradient id="equity-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={COLORS.equity} stopOpacity="0.22" />
            <stop offset="100%" stopColor={COLORS.equity} stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {/* 强平危险区 */}
        {liq !== null && (
          <rect
            x={side === "long" ? PAD.left : x(liq)}
            y={PAD.top}
            width={side === "long" ? Math.max(x(liq) - PAD.left, 0) : Math.max(PAD.left + plotW - x(liq), 0)}
            height={plotH}
            fill={COLORS.danger}
            opacity={0.07}
          />
        )}

        {/* 横向网格 */}
        {gridValues.map((v, i) => (
          <g key={i}>
            <line x1={PAD.left} x2={PAD.left + plotW} y1={y(v)} y2={y(v)} stroke={COLORS.grid} strokeWidth={1} />
            <text x={PAD.left - 8} y={y(v) + 3} textAnchor="end" fontSize={10} fill={COLORS.muted}>
              {axisNumber(v)}
            </text>
          </g>
        ))}
        {!isSpot && yMin < 0 && yMax > 0 && (
          <line x1={PAD.left} x2={PAD.left + plotW} y1={y(0)} y2={y(0)} stroke={COLORS.muted} strokeDasharray="2 3" />
        )}

        {/* 曲线 */}
        {!isSpot && <path d={areaPath} fill="url(#equity-fill)" />}
        {!isSpot && (
          <path d={maintenancePath} fill="none" stroke={COLORS.maintenance} strokeWidth={1} strokeDasharray="4 4" opacity={0.85} />
        )}
        <path d={linePath} fill="none" stroke={COLORS.equity} strokeWidth={1.8} />

        {/* 现货成本线 */}
        {isSpot && (
          <line
            x1={PAD.left}
            x2={PAD.left + plotW}
            y1={y(totalCost)}
            y2={y(totalCost)}
            stroke={COLORS.maintenance}
            strokeWidth={1}
            strokeDasharray="4 4"
          />
        )}

        {/* 开仓价 / 标记价 / 强平价 */}
        <line
          x1={x(entryPrice)}
          x2={x(entryPrice)}
          y1={PAD.top}
          y2={PAD.top + plotH}
          stroke={COLORS.entry}
          strokeWidth={1}
          strokeDasharray="3 3"
        />
        {Math.abs(markPrice - entryPrice) > 1e-9 && (
          <line
            x1={x(markPrice)}
            x2={x(markPrice)}
            y1={PAD.top}
            y2={PAD.top + plotH}
            stroke={COLORS.mark}
            strokeWidth={1}
            opacity={0.55}
          />
        )}
        {liq !== null && (
          <>
            <line x1={x(liq)} x2={x(liq)} y1={PAD.top} y2={PAD.top + plotH} stroke={COLORS.danger} strokeWidth={1.2} />
            <text
              x={Math.min(Math.max(x(liq), PAD.left + 22), PAD.left + plotW - 22)}
              y={PAD.top + 10}
              textAnchor="middle"
              fontSize={10}
              fill={COLORS.danger}
            >
              强平 {fmtPrice(liq)}
            </text>
          </>
        )}

        {/* 悬停十字线 */}
        {hover && (
          <g>
            <line x1={x(hover.price)} x2={x(hover.price)} y1={PAD.top} y2={PAD.top + plotH} stroke={COLORS.muted} strokeDasharray="2 2" />
            <circle cx={x(hover.price)} cy={y(hover.equity)} r={3} fill={COLORS.equity} />
          </g>
        )}

        {/* 价格刻度 */}
        {[0, 1, 2, 3].map((i) => {
          const price = xLow + ((xHigh - xLow) * i) / 3;
          const anchor = i === 0 ? "start" : i === 3 ? "end" : "middle";
          return (
            <text
              key={i}
              x={i === 0 ? PAD.left : i === 3 ? PAD.left + plotW : x(price)}
              y={HEIGHT - 6}
              textAnchor={anchor}
              fontSize={10}
              fill={COLORS.muted}
            >
              {fmtPrice(price)}
            </text>
          );
        })}
      </svg>
    </div>
  );
}
