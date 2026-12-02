import type { Metadata } from "next";
import OraclePage from "@/src/modules/oracle/OraclePage";

export const metadata: Metadata = { title: "Oracle" };

export default function Page() {
  return <OraclePage />;
}
