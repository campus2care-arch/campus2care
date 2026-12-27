import { fundraiser, fundraiserIsOn } from "@/lib/fundraiser";

import DuringFundraiser from "./during-fundraiser";

/** A thin bar above the menu while the fundraiser runs. Pages that use it refresh hourly, so it leaves on its own. */
export default function LiveStrip() {
  if (!fundraiserIsOn()) return null;

  return (
    <DuringFundraiser>
      <aside aria-label="Live fundraiser" className="bg-[#b3131b] text-white">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-center gap-x-6 px-5 py-1 text-center text-sm font-bold sm:px-8 lg:px-12">
          <p className="py-1.5">
            Live December 25 to 29 with Prince Bubba <span role="img" aria-label="therapy dog in training">🦮</span>
          </p>
          <p className="flex gap-6">
            <a className="inline-flex min-h-11 items-center underline underline-offset-4 outline-white" href={fundraiser.streamUrl} target="_blank" rel="noopener noreferrer">
              Watch live<span className="sr-only"> (opens in a new tab)</span>
            </a>
            <a className="inline-flex min-h-11 items-center underline underline-offset-4 outline-white" href={fundraiser.goFundMeUrl} target="_blank" rel="noopener noreferrer">
              Give on GoFundMe<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </p>
        </div>
      </aside>
    </DuringFundraiser>
  );
}
