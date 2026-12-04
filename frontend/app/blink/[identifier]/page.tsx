import type { Metadata } from "next";
import { PageTransition } from "@/components/shell/PageTransition";
import BlinkView from "@/features/blink/BlinkView";

export async function generateMetadata({ params }: { params: Promise<{ identifier: string }> }): Promise<Metadata> {
  const identifier = decodeURIComponent((await params).identifier);
  return { title: "Blink", description: `Trade ${identifier}'s attention from your own wallet in one transaction: a Solana Action on Tredio.` };
}

export default async function Page({ params }: { params: Promise<{ identifier: string }> }) {
  const identifier = decodeURIComponent((await params).identifier).toLowerCase();
  return (
    <PageTransition>
      <BlinkView identifier={identifier} />
    </PageTransition>
  );
}
