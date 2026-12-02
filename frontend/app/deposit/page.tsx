import type { Metadata } from "next";
import { PageTransition } from "@/components/shell/PageTransition";
import DepositPage from "@/features/deposit/DepositPage";

export const metadata: Metadata = {
  title: "Add funds",
  description: "Add USDC to your Tredio trading account on Solana, or take it out.",
};

export default function Page() {
  return (
    <PageTransition>
      <DepositPage />
    </PageTransition>
  );
}
