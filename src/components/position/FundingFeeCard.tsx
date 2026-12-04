"use client";

import { useEffect, useMemo, useState } from "react";
import { Card, Field, NumberInput, Segmented, SmallButton, inputClass } from "@/components/ui/controls";
import { fmtBtcSigned, fmtDateTime, fmtDuration, fmtPct, fmtPrice, fmtUsd, pnlClass } from "@/lib/format";
import { planFundingFees, type FundingRatePoint, type PositionEstimate } from "@/lib/position/calc";

// 币本位资金费汇总：按「开仓时间 → 计划平仓时间」逐期展开结算点，
// 区分已结算与待结算，并把每期资金费折成 BTC 与 USDT
// 只加保证金、不再开仓时名义价值不变，因此每期金额只随费率与结算价变化

export interface FundingForm {
  /** 开仓时间，datetime-local 字符串（本地时区） */
  entry: string;
  /** 计划平仓时间，datetime-local 字符串 */
  exit: string;
  /** 单期资金费率，百分比；没有交易所记录时使用 */
  rate: string;
  /** 结算周期，小时 */
  interval: string;
  /** 结算价假设（USDT），留空按当前标记价 */
  price: string;
  /** 费率来源：固定费率 / 交易所历史记录 */
  source: "fixed" | "market";
}

const INTERVAL_OPTIONS = [
  { value: "8", label: "8 小时" },
  { value: "4", label: "4 小时" },
  { value: "1", label: "1 小时" },
];

const RATE_PRESETS = ["0.01", "0.03", "0.05", "-0.01"];

const HOLD_PRESETS = [
  { days: 7, label: "7 天" },
  { days: 30, label: "30 天" },
  { days: 90, label: "90 天" },
];

const DAY_MS = 86_400_000;
/** 资金费记录取自该合约：币本位 BTCUSD 永续与之费率高度接近，用 BTCUSDT 作近似 */
const FUNDING_SYMBOL = "BTCUSDT";

const pad = (n: number) => String(n).padStart(2, "0");

/** 毫秒 → datetime-local 需要的本地时间字符串 */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** datetime-local 字符串 → 毫秒，空或非法返回 NaN */
export function fromLocalInput(text: string): number {
  if (!text) return Number.NaN;
  const ms = new Date(text).getTime();
  return Number.isFinite(ms) ? ms : Number.NaN;
}

export function defaultFundingForm(now = Date.now()): FundingForm {
  return {
    entry: toLocalInput(now - 30 * DAY_MS),
    exit: toLocalInput(now + 7 * DAY_MS),
    rate: "0.01",
    interval: "8",
    price: "",
    source: "fixed",
  };
}

const parseDecimal = (text: string) => {
  const value = Number(text.replace(/,/g, "").trim());
  return Number.isFinite(value) ? value : Number.NaN;
};

export function FundingFeeCard({
  estimate,
  value,
  onChange,
}: {
  estimate: PositionEstimate;
  value: FundingForm;
  onChange: (next: Partial<FundingForm>) => void;
}) {
  // 结算状态依赖「现在」，每分钟推进一次即可
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const entryTime = fromLocalInput(value.entry);
  const exitTime = fromLocalInput(value.exit);
  const ratePct = parseDecimal(value.rate);
  const intervalHours = parseDecimal(value.interval);
  const priceRaw = parseDecimal(value.price);
  const price = Number.isFinite(priceRaw) && priceRaw > 0 ? priceRaw : estimate.markPrice;
  const useMarket = value.source === "market";

  // 交易所资金费记录：结果按「开仓 / 平仓时间」缓存，切换参数后视为未加载
  const [result, setResult] = useState<{ key: string; rates: FundingRatePoint[]; error: string } | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const requestKey = `${FUNDING_SYMBOL}|${entryTime}|${exitTime}`;
  const active = result && result.key === requestKey ? result : null;
  const rates = useMemo(() => active?.rates ?? [], [active]);
  const loadError = active?.error ?? "";
  const fetchEnd = Math.min(exitTime, now);
  const canFetch = useMarket && Number.isFinite(entryTime) && fetchEnd > entryTime;
  const loading = canFetch && active === null;

  useEffect(() => {
    if (!canFetch) return;
    const controller = new AbortController();
    const key = requestKey;
    fetch(`/api/funding?symbol=${FUNDING_SYMBOL}&start=${entryTime}&end=${fetchEnd}`, { signal: controller.signal })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as { rates?: FundingRatePoint[]; error?: string };
        if (!res.ok) throw new Error(body.error ?? `请求失败（${res.status}）`);
        return body;
      })
      .then((body) => setResult({ key, rates: body.rates ?? [], error: "" }))
      .catch((err: Error) => {
        if (err.name === "AbortError") return;
        setResult({ key, rates: [], error: err.message || "资金费记录加载失败" });
      });
    return () => controller.abort();
    // fetchEnd 每分钟推进一次，不参与依赖避免反复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canFetch, requestKey, entryTime, reloadSeq]);

  const plan = useMemo(
    () =>
      planFundingFees({
        side: estimate.side,
        notional: estimate.notional,
        rate: ratePct / 100,
        intervalHours,
        entryTime,
        exitTime,
        now,
        price,
        margin: estimate.margin,
        rates: useMarket ? rates : undefined,
      }),
    [estimate.side, estimate.notional, estimate.margin, ratePct, intervalHours, entryTime, exitTime, now, price, useMarket, rates],
  );

  const timeError = !Number.isFinite(entryTime)
    ? "请填写有效的开仓时间"
    : !Number.isFinite(exitTime)
      ? "请填写有效的计划平仓时间"
      : exitTime <= entryTime
        ? "计划平仓时间须晚于开仓时间"
        : null;

  const netWithFunding = estimate.netPnl + (plan?.totalBtc ?? 0);
  const nextText =
    plan === null
      ? "—"
      : plan.nextSettlementIn === null
        ? "结束前不再结算"
        : fmtDuration(plan.nextSettlementIn);

  return (
    <Card
      title="资金费汇总"
      extra={
        <span className="text-[11px] text-muted">
          币本位 · 每 {Number.isFinite(intervalHours) ? intervalHours : "—"}h 结算一次 · 名义价值固定
        </span>
      }
    >
      <div className="grid gap-4 p-4 xl:grid-cols-[300px_minmax(0,1fr)]">
        <div className="space-y-3">
          <div className="space-y-1">
            <span className="block text-xs text-muted">费率来源</span>
            <Segmented<"fixed" | "market">
              size="sm"
              value={value.source}
              onChange={(source) => onChange({ source })}
              options={[
                { value: "fixed", label: "固定费率" },
                { value: "market", label: "交易所记录" },
              ]}
            />
            <span className="block text-[10px] leading-snug text-muted/80">
              {useMarket
                ? `已结算期间用 ${FUNDING_SYMBOL} 永续的实际费率与标记价，未来期间沿用最近一期费率`
                : "按固定单期费率估算全部期间，适合快速试算"}
            </span>
          </div>

          <Field label="开仓时间" hint="首次结算取开仓之后的下一个 UTC 结算点">
            <input
              type="datetime-local"
              className={`${inputClass} num`}
              value={value.entry}
              onChange={(e) => onChange({ entry: e.target.value })}
            />
          </Field>
          <Field label="计划平仓时间" hint="按该时间估算全部资金费，含未来待结算部分">
            <input
              type="datetime-local"
              className={`${inputClass} num`}
              value={value.exit}
              min={value.entry}
              onChange={(e) => onChange({ exit: e.target.value })}
            />
          </Field>
          <div className="flex flex-wrap gap-1">
            <SmallButton
              title="把开仓时间设为当前时间，适合预估开仓"
              onClick={() => {
                const stamp = Date.now();
                const nextEntry = toLocalInput(stamp);
                onChange({
                  entry: nextEntry,
                  exit: Number.isFinite(exitTime) && exitTime > stamp ? value.exit : toLocalInput(stamp + 7 * DAY_MS),
                });
              }}
            >
              开仓设为现在
            </SmallButton>
            {HOLD_PRESETS.map((preset) => (
              <SmallButton
                key={preset.days}
                title={`计划平仓时间设为开仓后 ${preset.days} 天`}
                onClick={() =>
                  Number.isFinite(entryTime)
                    ? onChange({ exit: toLocalInput(entryTime + preset.days * DAY_MS) })
                    : undefined
                }
              >
                持有{preset.label}
              </SmallButton>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Field label={useMarket ? "备用费率" : "单期资金费率"}>
              <NumberInput value={value.rate} onChange={(next) => onChange({ rate: next })} suffix="%" />
            </Field>
            <Field label="结算周期">
              <select
                className={inputClass}
                value={value.interval}
                onChange={(e) => onChange({ interval: e.target.value })}
              >
                {INTERVAL_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="flex flex-wrap gap-1">
            {RATE_PRESETS.map((preset) => (
              <SmallButton key={preset} onClick={() => onChange({ rate: preset })}>
                {preset}%
              </SmallButton>
            ))}
          </div>

          <Field
            label="结算价假设"
            hint={`留空按当前标记价 ${fmtPrice(estimate.markPrice)} USDT；交易所记录带标记价时优先用记录值`}
          >
            <NumberInput
              value={value.price}
              onChange={(next) => onChange({ price: next })}
              suffix="USDT"
              min={0}
              placeholder={String(estimate.markPrice)}
            />
          </Field>

          <p className="text-[11px] leading-relaxed text-muted">
            每期资金费 = 张数 × 费率 ÷ 结算价（BTC）。正费率时多单支出、空单收取；只补保证金不改张数，所以每期金额不变。
          </p>
        </div>

        <div className="space-y-3">
          {timeError ? (
            <div className="rounded-md border border-line bg-panel-2/40 px-3 py-6 text-center text-xs text-down">
              {timeError}
            </div>
          ) : plan ? (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <Stat
                  label="结算期数"
                  value={String(plan.count)}
                  sub={`已结算 ${plan.settledCount} · 待结算 ${plan.pendingCount}`}
                />
                <Stat
                  label="每期资金费"
                  value={`${fmtBtcSigned(plan.perPeriodBtc)} BTC`}
                  sub={`≈ ${fmtUsd(plan.perPeriodBtc * price, true)} USDT`}
                  className={pnlClass(plan.perPeriodBtc)}
                />
                <Stat
                  label="已结算合计"
                  value={`${fmtBtcSigned(plan.settledBtc)} BTC`}
                  sub={`≈ ${fmtUsd(plan.settledBtc * price, true)} USDT`}
                  className={pnlClass(plan.settledBtc)}
                />
                <Stat
                  label="待结算合计"
                  value={`${fmtBtcSigned(plan.pendingBtc)} BTC`}
                  sub={`≈ ${fmtUsd(plan.pendingBtc * price, true)} USDT`}
                  className={pnlClass(plan.pendingBtc)}
                />
                <Stat
                  label="资金费合计"
                  value={`${fmtBtcSigned(plan.totalBtc)} BTC`}
                  sub={`≈ ${fmtUsd(plan.totalUsd, true)} USDT · 占保证金 ${
                    plan.marginRatio === null ? "—" : fmtPct(plan.marginRatio, false)
                  }`}
                  className={pnlClass(plan.totalBtc)}
                />
                <Stat
                  label="含资金费净盈亏"
                  value={`${fmtBtcSigned(netWithFunding)} BTC`}
                  sub={`≈ ${fmtUsd(netWithFunding * estimate.markPrice, true)} USDT`}
                  className={pnlClass(netWithFunding)}
                />
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted">
                <span>
                  每日 {fmtBtcSigned(plan.perDayBtc)} BTC
                  {plan.annualizedRoe !== null && ` · 年化占保证金 ${fmtPct(plan.annualizedRoe, true)}`}
                </span>
                <span>距下次结算 {nextText}</span>
                <span>结算价假设 {fmtPrice(price)} USDT</span>
                {useMarket && (
                  <span className={loadError ? "text-down" : plan.matchedCount > 0 ? "text-accent" : undefined}>
                    {loading
                      ? "正在拉取资金费记录…"
                      : loadError
                        ? `记录加载失败：${loadError}`
                        : `已匹配 ${plan.matchedCount} 期交易所记录`}
                    {!loading && !loadError && (
                      <button
                        type="button"
                        onClick={() => setReloadSeq((seq) => seq + 1)}
                        className="ml-1 text-muted underline decoration-dotted hover:text-accent"
                      >
                        重新拉取
                      </button>
                    )}
                  </span>
                )}
                {plan.truncated && <span className="text-down">期数过多，仅展开前 500 期</span>}
              </div>

              {plan.count === 0 ? (
                <div className="rounded-md border border-line bg-panel-2/40 px-3 py-6 text-center text-xs text-muted">
                  开仓到计划平仓之间没有结算点
                </div>
              ) : (
                <div className="max-h-80 overflow-auto rounded-md border border-line">
                  <table className="w-full min-w-[640px] text-xs">
                    <thead className="sticky top-0 bg-panel text-muted">
                      <tr className="border-b border-line">
                        <th className="px-3 py-2 text-left font-normal">期</th>
                        <th className="px-3 py-2 text-left font-normal">结算时间（UTC）</th>
                        <th className="px-3 py-2 text-left font-normal">状态</th>
                        <th className="px-3 py-2 text-right font-normal">费率</th>
                        <th className="px-3 py-2 text-right font-normal">结算价</th>
                        <th className="px-3 py-2 text-right font-normal">资金费（BTC）</th>
                        <th className="px-3 py-2 text-right font-normal">累计（BTC）</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.rows.map((row) => (
                        <tr key={row.time} className="border-b border-line/60 last:border-0">
                          <td className="num px-3 py-1.5 text-muted">{row.index}</td>
                          <td className="num px-3 py-1.5 text-left">{fmtDateTime(row.time)}</td>
                          <td className="px-3 py-1.5">
                            <span className={row.settled ? "text-muted" : "text-accent"}>
                              {row.settled ? "已结算" : "待结算"}
                            </span>
                          </td>
                          <td className="num px-3 py-1.5 text-right">
                            {fmtPct(row.rate, false, 3)}
                            {!row.fromMarket && <span className="ml-1 text-[10px] text-muted">估</span>}
                          </td>
                          <td className="num px-3 py-1.5 text-right text-muted">{fmtPrice(row.price)}</td>
                          <td className={`num px-3 py-1.5 text-right ${pnlClass(row.feeBtc)}`}>
                            {fmtBtcSigned(row.feeBtc)}
                          </td>
                          <td className={`num px-3 py-1.5 text-right ${pnlClass(row.cumulativeBtc)}`}>
                            {fmtBtcSigned(row.cumulativeBtc)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <p className="text-[10px] leading-snug text-muted">
                正数=收取、负数=支出；标「估」的期间没有交易所记录，沿用最近一期费率与结算价假设。未计借币利息与交易所费率细则差异。
              </p>
            </>
          ) : null}
        </div>
      </div>
    </Card>
  );
}

function Stat({
  label,
  value,
  sub,
  className = "",
}: {
  label: string;
  value: string;
  sub?: string;
  className?: string;
}) {
  return (
    <div className="rounded-md border border-line bg-panel-2/40 px-3 py-2">
      <div className="text-[11px] text-muted">{label}</div>
      <div className={`num mt-0.5 text-sm font-semibold ${className || "text-fg"}`}>{value}</div>
      <div className="mt-0.5 truncate text-[10px] text-muted">{sub ?? ""}</div>
    </div>
  );
}
