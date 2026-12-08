"use client";
import React, { useEffect, useRef, useState } from "react";
import Image from "next/image";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { APP_URL } from "@/config/links";
import { useWaitlist } from "@/components/waitlist/Waitlist";
import { WIDE_LETTERS, WIDE_VIEWBOX } from "@/components/brand/Logo";

gsap.registerPlugin(ScrollTrigger);

// TRE in the painting's sky blue, DIO in its cloud cream, on the deep sky at the foot of the stage.
const LETTER_FILLS = ["#9FD0FF", "#9FD0FF", "#9FD0FF", "#F6F1E7", "#F6F1E7", "#F6F1E7"];
const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));

// Material speaker icons (sound off and sound on).
const SOUND_OFF_PATH =
  "M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z";
const SOUND_ON_PATH =
  "M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z";

// The hero's film, when there is one ({ src, poster }); without it the hero shows a still of the markets.
const HERO_FILM = { src: "/assets/video/hero-film.mp4", poster: "/assets/img/hero-film-poster.webp" };
const HERO_STILL = "/assets/img/hero.webp";
// The owner's painting of an eye looking through a torn sky (ASSETS.md), upscaled with Real-ESRGAN to 4200 x 1767.
const SKY = "/assets/img/eye-in-the-clouds.webp";

const Hero = () => {
  const waitlist = useWaitlist();
  const videoRef = useRef(null);
  const videoElRef = useRef(null);
  const cursorRef = useRef(null);
  const heroRef = useRef(null);
  const [scrollProgress, setScrollProgress] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [isMuted, setIsMuted] = useState(true);
  const [videoProgress, setVideoProgress] = useState(0);
  const [isCursorVisible, setIsCursorVisible] = useState(false);
  // True while the browser has blocked sound and the video plays muted until the visitor interacts.
  const [needsTap, setNeedsTap] = useState(false);
  // The visitor muted the video on purpose: never unmute it for them.
  const userMutedRef = useRef(false);
  // Paused by us because the hero left the screen, so it resumes when it comes back.
  const autoPausedRef = useRef(false);
  // Phones and tablets toggle sound by tapping the video. Set after mount so the server render and
  // the first client render agree.
  const [tapTogglesSound, setTapTogglesSound] = useState(false);
  useEffect(() => setTapTogglesSound(window.innerWidth < 1024), []);
  // False once the film fails to load (or is not there yet): the poster stays and the playback
  // controls hide.
  const [hasVideo, setHasVideo] = useState(Boolean(HERO_FILM));

  const isFullyScaled = scrollProgress >= 0.85;
  const controlsOpacity = Math.min(1, Math.max(0, (scrollProgress - 0.65) / 0.2));

  // A missing or unplayable film: keep the poster, drop the controls. The error can fire before
  // hydration, so the element's state is read once on mount too.
  useEffect(() => {
    const video = videoElRef.current;
    if (!video) return;
    const fail = () => setHasVideo(false);
    if (video.error || video.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) fail();
    video.addEventListener("error", fail);
    return () => video.removeEventListener("error", fail);
  }, []);

  // Track video playback progress
  useEffect(() => {
    const video = videoElRef.current;
    if (!video) return;

    const onTimeUpdate = () => {
      if (video.duration) {
        setVideoProgress((video.currentTime / video.duration) * 100);
      }
    };
    const onPlay = () => setIsPlaying(true);
    const onPause = () => setIsPlaying(false);
    const onVolumeChange = () => setIsMuted(video.muted);

    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("volumechange", onVolumeChange);

    return () => {
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("volumechange", onVolumeChange);
    };
  }, []);

  // Play with sound. Browsers block unmuted autoplay until the visitor has interacted with the
  // site, so when play() is refused the video starts muted and a "Tap for sound" control shows.
  useEffect(() => {
    const video = videoElRef.current;
    if (!video) return;
    let cancelled = false;
    video.muted = false;
    video.play().then(
      () => {
        if (!cancelled) setIsMuted(false);
      },
      () => {
        if (cancelled) return;
        video.muted = true;
        setIsMuted(true);
        setNeedsTap(true);
        video.play().catch(() => {});
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // While sound is blocked, the first click, tap or key press anywhere on the page turns it on.
  // Sound controls handle their own clicks, so they are skipped here.
  useEffect(() => {
    if (!needsTap) return;
    const events = ["pointerdown", "touchend", "click", "keydown"];
    const unmute = (e) => {
      if (e.target instanceof Element && e.target.closest("[data-video-sound]")) return;
      // Unmuting without a user activation makes the browser pause the video, so wait for one.
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      const video = videoElRef.current;
      if (!video || userMutedRef.current) return;
      video.muted = false;
      if (video.paused && !autoPausedRef.current) video.play().catch(() => {});
      setNeedsTap(false);
    };
    events.forEach((t) => window.addEventListener(t, unmute, { capture: true }));
    return () => events.forEach((t) => window.removeEventListener(t, unmute, { capture: true }));
  }, [needsTap]);

  // Pause while the hero is off screen, so the sound does not follow the visitor down the page.
  useEffect(() => {
    const hero = heroRef.current;
    const video = videoElRef.current;
    if (!hero || !video || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && !video.paused) {
        autoPausedRef.current = true;
        video.pause();
      } else if (entry.isIntersecting && autoPausedRef.current) {
        autoPausedRef.current = false;
        video.play().catch(() => {});
      }
    });
    observer.observe(hero);
    return () => observer.disconnect();
  }, []);

  // Wide screens: the film rests just under the painted fingertips and grows to the full screen as the page scrolls.
  // The top logo is white over the sky and turns beige once the film fills the screen (body classes read by the navbar).
  useEffect(() => {
    const body = document.body;
    const mm = gsap.matchMedia();
    mm.add("(min-width: 1024px)", () => {
      const card = videoRef.current;
      let tl;
      const build = () => {
        tl?.scrollTrigger?.kill();
        tl?.kill();
        const vw = window.innerWidth / 100;
        const H = window.innerHeight;
        const top = 29.6 * vw;
        const bottom = H - 18.5 * vw;
        const s = clamp((bottom - top) / H, 0.2, 0.27);
        card.style.transformOrigin = `50% ${top / (1 - s)}px`;
        tl = gsap.timeline({
          scrollTrigger: {
            trigger: heroRef.current,
            start: "top top",
            end: "bottom bottom",
            scrub: 0.3,
            onUpdate: (st) => {
              setScrollProgress(st.progress);
              gsap.set(".hx-eye", { scale: 1 + st.progress * 0.07 });
              gsap.set(".hx-rays", { opacity: 1 - clamp(st.progress * 1.6) });
            },
          },
        });
        tl.fromTo(card, { scale: s, borderRadius: "7vw" }, { scale: 1, borderRadius: "0vw", ease: "none", duration: 1 }, 0).to(".hx-copy", { opacity: 0, ease: "none", duration: 0.4 }, 0);
      };
      build();
      const hero = heroRef.current;
      const logo = ScrollTrigger.create({
        start: () => hero.offsetTop + (hero.offsetHeight - window.innerHeight) * 0.93,
        end: () => hero.offsetTop + hero.offsetHeight - window.innerHeight * 0.04,
        toggleClass: { targets: body, className: "hero-full" },
      });
      const sky = ScrollTrigger.create({ trigger: hero, start: "top bottom", end: () => hero.offsetTop + (hero.offsetHeight - window.innerHeight) * 0.93, toggleClass: { targets: body, className: "hero-sky" } });
      window.addEventListener("resize", build);
      return () => {
        window.removeEventListener("resize", build);
        tl?.scrollTrigger?.kill();
        tl?.kill();
        logo.kill();
        sky.kill();
        body.classList.remove("hero-full", "hero-sky");
      };
    });

    // Phones: the logo stays plain white while the painting is under it.
    mm.add("(max-width: 1023px)", () => {
      const sky = ScrollTrigger.create({ trigger: heroRef.current, start: "top bottom", end: "bottom top", toggleClass: { targets: body, className: "hero-sky" } });
      return () => {
        sky.kill();
        body.classList.remove("hero-sky");
      };
    });

    // The first screen arrives: the painting settles, the light fans out, the letters rise.
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const ctx = gsap.context(() => {
      gsap.set(".hero-veil", { opacity: 0, delay: 0.2 });
      if (reduce) return;
      gsap
        .timeline({ delay: 0.25 })
        .from(".hx-eye", { scale: 1.1, opacity: 0, duration: 1.5, ease: "power3.out" })
        .from(".hx-rays i", { opacity: 0, scaleX: 0.2, duration: 1.3, ease: "power3.out", stagger: { each: 0.09, from: "center" } }, "-=1")
        .from(".hx-card-in", { opacity: 0, y: 40, duration: 1, ease: "power3.out" }, "-=1")
        .from(".hx-word path", { y: 330, duration: 1.1, ease: "power3.out", stagger: 0.05 }, "-=1")
        .from(".hx-l > *, .hx-r", { opacity: 0, y: 18, duration: 0.8, ease: "power2.out", stagger: 0.09 }, "-=.8");
    }, heroRef);
    return () => {
      ctx.revert();
      mm.revert();
    };
  }, []);

  const togglePlayPause = () => {
    const video = videoElRef.current;
    if (!video) return;
    // The first click on a muted autoplay turns the sound on rather than pausing.
    if (needsTap) {
      turnSoundOn();
      return;
    }
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  };

  const turnSoundOn = () => {
    const video = videoElRef.current;
    if (!video) return;
    userMutedRef.current = false;
    video.muted = false;
    if (video.paused) video.play().catch(() => {});
    setIsMuted(false);
    setNeedsTap(false);
  };

  const toggleMute = () => {
    const video = videoElRef.current;
    if (!video) return;
    video.muted = !video.muted;
    userMutedRef.current = video.muted;
    if (!video.muted && video.paused) video.play().catch(() => {});
    setIsMuted(video.muted);
    setNeedsTap(false);
  };

  const handleProgressClick = (e) => {
    const video = videoElRef.current;
    if (!video) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    video.currentTime = ratio * video.duration;
  };

  // Custom cursor follows mouse when video is fullscreen
  const handleCursorMove = (e) => {
    if (!cursorRef.current) return;
    gsap.to(cursorRef.current, {
      x: e.clientX,
      y: e.clientY,
      duration: 0.4,
      ease: "power2.out",
      overwrite: "auto",
    });
  };

  return (
    <section ref={heroRef} id="hero" className="hx">
      {/* A sky-blue veil (the painting's deep sky) over the first paint, lifted once the page has loaded. */}
      <div className="fixed inset-0 bg-[#2770B5] pointer-events-none h-full w-full hero-veil z-[99999]"></div>

      <div className="hx-stage">
        <Image
          src={SKY}
          alt="A painted eye looking through a torn hole in a sky of clouds, three fingers holding the edge"
          width={4200}
          height={1767}
          priority
          quality={90}
          sizes="100vw"
          className="hx-eye"
        />
        <div className="hx-rays" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
          <i />
        </div>
        <div className="hx-word" aria-hidden="true">
          <svg viewBox={WIDE_VIEWBOX} fillRule="evenodd">
            {WIDE_LETTERS.map((d, i) => (
              <path key={i} d={d} fill={LETTER_FILLS[i]} />
            ))}
          </svg>
        </div>

        <div className="hx-card-in">
          <div
            ref={videoRef}
            className="hx-card"
            onClick={tapTogglesSound && hasVideo ? toggleMute : undefined}
            data-video-sound={tapTogglesSound && hasVideo ? "" : undefined}
          >
            {HERO_FILM ? (
              // Started from script, with sound when the browser allows it (see the effects above).
              <video ref={videoElRef} src={HERO_FILM.src} poster={HERO_FILM.poster} preload="auto" loop playsInline aria-label="Tredio product film" />
            ) : (
              <Image
                src={HERO_STILL}
                alt="Tredio's markets: a 3x long attention perp, a Solana Up/Down series with its index chart, an oracle report signed by 4 of 6 signers, and the on-chain order book"
                fill
                priority
                sizes="100vw"
                className="object-cover"
              />
            )}
            {/* Phone and tablet mute indicator */}
            <div className={`absolute inset-0 hidden ${hasVideo ? "max-lg:flex" : ""} items-end justify-end p-3 pointer-events-none`}>
              <div className="w-8 h-8 rounded-full bg-black/40 backdrop-blur-sm flex items-center justify-center">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="white">
                  <path d={isMuted ? SOUND_OFF_PATH : SOUND_ON_PATH} />
                </svg>
              </div>
            </div>
          </div>
        </div>

        <div className="hx-copy">
          <div className="hx-l">
            <h1>
              Trade the World&apos;s <br /> Attention
            </h1>
            <div className="hx-cta">
              <a href={APP_URL} target="_blank" rel="noopener noreferrer" className="pill-btn solid">
                Launch App
              </a>
              <button type="button" onClick={waitlist.open} className="pill-btn line" data-testid="hero-waitlist">
                Join the waitlist
              </button>
            </div>
          </div>
          <p className="hx-r">When something starts trending, Tredio opens a market on it. Trade where the attention goes next, from Solflare or a passkey, with no SOL.</p>
        </div>

        {/* Play and pause under a round cursor once the film fills the screen */}
        <div
          className="absolute inset-0 z-50 max-lg:hidden"
          style={{ cursor: isFullyScaled && hasVideo ? "none" : "default", pointerEvents: isFullyScaled && hasVideo ? "auto" : "none" }}
          onClick={isFullyScaled && hasVideo ? togglePlayPause : undefined}
          data-video-sound=""
          onMouseMove={isFullyScaled ? handleCursorMove : undefined}
          onMouseEnter={() => isFullyScaled && setIsCursorVisible(true)}
          onMouseLeave={() => setIsCursorVisible(false)}
        />
        <div
          ref={cursorRef}
          className="fixed pointer-events-none z-[60] w-[4vw] h-[4vw] rounded-full bg-white/10 backdrop-blur-sm border border-white/20 flex items-center justify-center text-white max-lg:hidden"
          style={{ left: 0, top: 0, transform: "translate(-50%, -50%)", opacity: isCursorVisible && isFullyScaled && hasVideo ? 1 : 0, transition: "opacity 0.2s ease" }}
        >
          {needsTap ? (
            <svg width="1.5vw" height="1.5vw" viewBox="0 0 24 24" fill="white" aria-hidden="true">
              <path d={SOUND_ON_PATH} />
            </svg>
          ) : isPlaying ? (
            <svg width="1.5vw" height="1.5vw" viewBox="0 0 24 24" fill="white">
              <rect x="6" y="4" width="4" height="16" />
              <rect x="14" y="4" width="4" height="16" />
            </svg>
          ) : (
            <svg width="1.5vw" height="1.5vw" viewBox="0 0 24 24" fill="white">
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
        </div>

        {/* Progress and mute, once the film is nearly full */}
        {hasVideo && (
          <div className="absolute bottom-0 left-0 right-0 z-50 px-8 pb-8 flex flex-row items-center gap-4 max-lg:hidden pointer-events-none" style={{ opacity: controlsOpacity }}>
            <div className="flex-1 h-[3px] bg-white/20 rounded-full cursor-pointer group" onClick={handleProgressClick} style={{ pointerEvents: controlsOpacity > 0.1 ? "auto" : "none" }}>
              <div className="h-full bg-white rounded-full relative" style={{ width: `${videoProgress}%` }}>
                <div className="absolute right-0 top-1/2 -translate-y-1/2 w-3 h-3 bg-white rounded-full opacity-0 group-hover:opacity-100 transition-opacity" />
              </div>
            </div>
            <button
              type="button"
              data-video-sound=""
              onClick={toggleMute}
              className="w-10 h-10 shrink-0 rounded-full bg-white/10 backdrop-blur-sm border border-white/20 flex items-center justify-center transition-transform hover:scale-110 active:scale-95"
              style={{ pointerEvents: controlsOpacity > 0.1 ? "auto" : "none" }}
              aria-label={isMuted ? "Unmute video" : "Mute video"}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="white">
                <path d={isMuted ? SOUND_OFF_PATH : SOUND_ON_PATH} />
              </svg>
            </button>
          </div>
        )}

        {/* Tap for sound, while the browser keeps the film muted */}
        {needsTap && hasVideo && (
          <button
            type="button"
            data-video-sound=""
            onClick={turnSoundOn}
            className={`absolute left-1/2 -translate-x-1/2 ${isFullyScaled ? "bottom-20" : "bottom-[24vw]"} max-lg:hidden z-[55] flex items-center gap-2 rounded-full bg-black/55 backdrop-blur-md border border-white/25 px-4 py-2 text-white font-body font-semibold uppercase tracking-[0.14em] text-[11px] shadow-lg cursor-pointer transition-transform hover:scale-105 active:scale-95`}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="white" aria-hidden="true">
              <path d={SOUND_ON_PATH} />
            </svg>
            Tap for sound
          </button>
        )}
      </div>
    </section>
  );
};

export default Hero;
