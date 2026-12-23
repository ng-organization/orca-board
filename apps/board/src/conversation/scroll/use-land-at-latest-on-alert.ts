import { useEffect, type RefObject } from "react";
import { questionFocus } from "../../questions/question-focus.ts";

const LANDING_QUIET_FRAMES = 3;
const LANDING_MAX_FRAMES = 30;
const HAND_EVENTS = ["touchstart", "pointerdown", "wheel"] as const;

/** Keeps the list at its latest message until it rests, and gives it back at once when the owner touches it. */
function holdAtLatest(el: HTMLDivElement, jumpToLatest: () => void): () => void {
  let frame = 0;
  let restingTop = -1;
  let quietFrames = 0;
  let framesLeft = LANDING_MAX_FRAMES;
  const release = (): void => {
    cancelAnimationFrame(frame);
    el.style.removeProperty("overflow-y");
    for (const name of HAND_EVENTS) el.removeEventListener(name, release);
  };
  const check = (): void => {
    quietFrames = el.scrollTop === restingTop ? quietFrames + 1 : 0;
    framesLeft -= 1;
    if (quietFrames === 0) jumpToLatest();
    restingTop = el.scrollTop;
    if (quietFrames >= LANDING_QUIET_FRAMES || framesLeft <= 0) release();
    else frame = requestAnimationFrame(check);
  };
  for (const name of HAND_EVENTS) el.addEventListener(name, release, { passive: true });
  el.style.setProperty("overflow-y", "hidden");
  check();
  return release;
}

/** A swipe may still be coasting when the alert is tapped and would carry the list away again; a list that cannot scroll stops it. */
export function useLandAtLatestOnAlert(scrollRef: RefObject<HTMLDivElement | null>, jumpToLatest: () => void): void {
  useEffect(() => {
    let release = (): void => undefined;
    const unsubscribe = questionFocus.subscribeShowLatest(() => {
      release();
      if (scrollRef.current !== null) release = holdAtLatest(scrollRef.current, jumpToLatest);
    });
    return () => {
      unsubscribe();
      release();
    };
  }, [jumpToLatest, scrollRef]);
}
