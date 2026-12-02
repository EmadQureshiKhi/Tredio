import type { Metadata } from "next";
import FleetPage from "@/src/modules/fleet/FleetPage";

export const metadata: Metadata = { title: "Fleet" };

export default function Page() {
  return <FleetPage />;
}
