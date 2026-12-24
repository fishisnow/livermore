const gallery = document.querySelector("[data-gallery]");
const choices = [...gallery.querySelectorAll("[data-preview]")];
const preview = gallery.querySelector(".preview-image");
const image = preview.querySelector("img");
const caption = gallery.querySelector("[aria-live]");
const original = gallery.querySelector(".preview-open");

gallery.classList.add("gallery-ready");

for (const choice of choices) {
  choice.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (choice.hasAttribute("aria-current")) return;

    const previous = gallery.querySelector("[aria-current]");
    const title = choice.querySelector("strong").textContent;
    previous.removeAttribute("aria-current");
    choice.setAttribute("aria-current", "true");

    image.src = choice.href;
    image.alt = `Livermore ${title}界面`;
    preview.href = choice.href;
    preview.setAttribute("aria-label", `打开${title}原图`);
    original.href = choice.href;
    original.setAttribute("aria-label", `查看${title}原图`);
    caption.textContent = title;
  });
}
