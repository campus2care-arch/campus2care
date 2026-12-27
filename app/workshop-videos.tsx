"use client";

import Image, { type StaticImageData } from "next/image";
import { useState } from "react";

import workshopOpening from "../public/images/events/hero-sept13-workshop.webp";
import workshopRoom from "../public/images/events/hero-sept13-room.webp";

const videos: Array<{ id: string; title: string; length: string; image: StaticImageData }> = [
  { id: "SCQLZz6kGXc", title: "Welcome to our first workshop", length: "1:32", image: workshopOpening },
  { id: "TaNxzU-4fbs", title: "Why volunteers matter", length: "0:53", image: workshopRoom },
];

/** Nothing loads from YouTube until a visitor taps a video. */
function WorkshopVideo({ id, title, length, image }: (typeof videos)[number]) {
  const [playing, setPlaying] = useState(false);

  return (
    <li>
      <div className="relative aspect-video overflow-hidden rounded-[1.5rem] bg-[#151515]">
        {playing ? (
          <iframe
            className="absolute inset-0 h-full w-full"
            src={`https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0`}
            title={title}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            ref={(frame) => frame?.focus()}
          />
        ) : (
          <button
            type="button"
            onClick={() => setPlaying(true)}
            className="group absolute inset-0 h-full w-full cursor-pointer"
            aria-label={`Play video: ${title}, ${length}`}
          >
            <Image src={image} alt="" fill sizes="(max-width: 768px) 100vw, 640px" className="object-cover opacity-80 transition duration-500 group-hover:scale-[1.02]" />
            <span className="absolute left-1/2 top-1/2 grid h-20 w-20 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-white/50 bg-[#b3131b]/85 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.6),0_18px_50px_rgba(0,0,0,0.4)] backdrop-blur-md">
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor" className="ml-1 h-8 w-8">
                <path d="m6 4 10 6-10 6V4Z" />
              </svg>
            </span>
          </button>
        )}
      </div>
      <p className="mt-4 text-xl font-extrabold tracking-[-0.025em]">
        {title} <span className="text-base font-semibold text-[#62625d]">{length}</span>
      </p>
    </li>
  );
}

export default function WorkshopVideos() {
  return (
    <section id="workshops" className="section-anchor bg-[#f7f7f4] py-24 sm:py-32">
      <div className="mx-auto max-w-[1440px] px-5 sm:px-8 lg:px-12">
        <p className="eyebrow">Inside our workshops</p>
        <h2 className="section-title mt-5">Hear it from the room.</h2>
        <ul className="mt-12 grid gap-8 md:grid-cols-2">
          {videos.map((video) => <WorkshopVideo key={video.id} {...video} />)}
        </ul>
      </div>
    </section>
  );
}
