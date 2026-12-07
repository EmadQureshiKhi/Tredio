"use client";

import { useEffect, useState } from "react";
import { useLenis } from "lenis/react";
import "./home.css";
import Hero from "@/components/home/Hero";
import Statement from "@/components/home/Statement";
import HowItWorks from "@/components/home/HowItWorks";
import Navbar from "@/components/header/Navbar";
import Tracks from "@/components/home/Tracks";
import Markets from "@/components/home/Markets";
import Stack from "@/components/home/Stack";
import Numbers from "@/components/home/Numbers";
import Launch from "@/components/home/Launch";
import Footer from "@/components/footer/Footer";
import MobileFooter from "@/components/footer/MobileFooter";
import WaitlistSection from "@/components/waitlist/WaitlistSection";

export default function Home() {
  const [isMobile, setIsMobile] = useState(false);
  const lenis = useLenis();

  // Arriving from another page at a section ("/#tracks"): scroll there once the layout settles.
  useEffect(() => {
    const hash = window.location.hash;
    if (!lenis || !hash || !document.querySelector(hash)) return;
    const timer = setTimeout(() => lenis.scrollTo(hash, { duration: 1.2 }), 800);
    return () => clearTimeout(timer);
  }, [lenis]);

  // Every section lays itself out for phones; only the footer has a separate phone version.
  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth <= 768);
    checkMobile();
    window.addEventListener("resize", checkMobile);
    return () => window.removeEventListener("resize", checkMobile);
  }, []);

  return (
    <>
      <Navbar />
      <main className="home">
        <Hero />
        <Statement />
        <HowItWorks />
        <Tracks />
        <Markets />
        <Stack />
        <Numbers />
        <Launch />
        <WaitlistSection />
      </main>
      {isMobile ? <MobileFooter /> : <Footer />}
    </>
  );
}
