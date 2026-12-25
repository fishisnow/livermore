const carousel = document.querySelector("[data-carousel]");
const track = carousel.querySelector(".carousel-track");
const slides = [...track.children];
const controls = carousel.querySelector(".carousel-controls");
const counter = carousel.querySelector(".carousel-count");
const playbackButton = carousel.querySelector(".carousel-playback");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const slideDuration = 6000;

let selected = 0;
let scrollTimer;
let autoplayTimer;
let playing = !reducedMotion.matches;
let visible = false;
let hovering = false;

function setSelected(index) {
  selected = index;
  const label = `${index + 1} / ${slides.length}`;
  if (counter.textContent !== label) counter.textContent = label;
}

function goTo(index) {
  const next = (index + slides.length) % slides.length;
  const smooth = !reducedMotion.matches && Math.abs(next - selected) === 1;
  setSelected(next);
  track.scrollTo({ left: slides[next].offsetLeft, behavior: smooth ? "smooth" : "instant" });
}

function schedulePlayback() {
  clearTimeout(autoplayTimer);
  if (!playing || !visible || hovering || document.hidden) return;
  autoplayTimer = setTimeout(() => {
    goTo(selected + 1);
    schedulePlayback();
  }, slideDuration);
}

function setPlaying(value) {
  playing = value;
  playbackButton.textContent = playing ? "暂停" : "播放";
  playbackButton.setAttribute("aria-label", playing ? "暂停自动轮播" : "播放自动轮播");
  counter.setAttribute("aria-live", playing ? "off" : "polite");
  schedulePlayback();
}

playbackButton.addEventListener("click", () => setPlaying(!playing));

for (const button of controls.querySelectorAll("[data-step]")) {
  button.addEventListener("click", () => {
    setPlaying(false);
    goTo(selected + Number(button.dataset.step));
  });
}

track.addEventListener("scroll", () => {
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    const nearest = Math.round(track.scrollLeft / track.clientWidth);
    setSelected(Math.min(slides.length - 1, Math.max(0, nearest)));
  }, 120);
}, { passive: true });

carousel.addEventListener("keydown", (event) => {
  const steps = { ArrowLeft: -1, ArrowRight: 1 };
  if (event.altKey || event.ctrlKey || event.metaKey || !Object.hasOwn(steps, event.key)) return;
  event.preventDefault();
  setPlaying(false);
  goTo(selected + steps[event.key]);
});

carousel.addEventListener("focusin", (event) => {
  if (event.target !== playbackButton || playbackButton.matches(":focus-visible")) setPlaying(false);
});

carousel.addEventListener("pointerenter", (event) => {
  if (event.pointerType !== "mouse") return;
  hovering = true;
  schedulePlayback();
});

carousel.addEventListener("pointerleave", () => {
  hovering = false;
  schedulePlayback();
});

track.addEventListener("pointerdown", () => setPlaying(false));
document.addEventListener("visibilitychange", schedulePlayback);
reducedMotion.addEventListener("change", (event) => {
  if (event.matches) setPlaying(false);
});

new IntersectionObserver(([entry]) => {
  visible = entry.intersectionRatio >= 0.35;
  schedulePlayback();
}, { threshold: 0.35 }).observe(track);

setSelected(0);
setPlaying(playing);
controls.hidden = false;
