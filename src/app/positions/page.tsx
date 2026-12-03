import type { Metadata } from "next";
import { PositionManagerLoader } from "@/components/simulator/loaders";

export const metadata: Metadata = {
  title: "仓位管理 · TradeSim",
  description: "现货、U本位与币本位合约的建仓成本、强平价与追加保证金估算",
};

export default function PositionsPage() {
  return <PositionManagerLoader />;
}
