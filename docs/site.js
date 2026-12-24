const carousel = document.querySelector("[data-carousel]");
const track = carousel.querySelector(".carousel-track");
const slides = [...track.children];
const controls = carousel.querySelector(".carousel-controls");
const counter = carousel.querySelector(".carousel-count");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

let selected = 0;
let scrollTimer;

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

for (const button of controls.querySelectorAll("button")) {
  button.addEventListener("click", () => goTo(selected + Number(button.dataset.step)));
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
  goTo(selected + steps[event.key]);
});

setSelected(0);
controls.hidden = false;
