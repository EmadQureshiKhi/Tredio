import type { Metadata } from "next";
import { PageTransition } from "@/components/shell/PageTransition";
import AutopilotPage from "@/features/autopilot/AutopilotPage";

export const metadata: Metadata = { title: "Autopilot", description: "Rules that trade a trend's attention perp when its attention moves, backtested before they run and capped while they do." };

export default function Page() {
  return (
    <PageTransition>
      <AutopilotPage />
    </PageTransition>
  );
}
