type DiagnosticFields = {
  action: HTMLParagraphElement;
  detail: HTMLParagraphElement;
  location: HTMLElement;
  disclosure: HTMLDetailsElement;
  stackText: HTMLPreElement;
};
type DiagnosticNotice = HTMLElement & { _errorFields?: DiagnosticFields };

let notice: DiagnosticNotice | null = null;
let latestAction = "";
let latestActionAt = 0;

document.documentElement.classList.add("js");

const isOrphan = (value: string | null): boolean => (value || "").trim() === "/>";
const clean = (root: Node): void => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (isOrphan(node.nodeValue)) nodes.push(node);
  }
  nodes.forEach((node) => node.parentNode?.removeChild(node));
};
clean(document.body);
new MutationObserver((records) => {
  records.forEach((record) => record.addedNodes.forEach((node) => {
    if (node.nodeType === Node.TEXT_NODE && isOrphan(node.nodeValue)) node.parentNode?.removeChild(node);
    else if (node.nodeType === Node.ELEMENT_NODE) clean(node);
  }));
}).observe(document.body, { childList: true, subtree: true });

const findControl = (target: EventTarget | null): HTMLElement | null => {
  let control: Element | null = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (control && control !== document.documentElement) {
    const tag = control.tagName.toLowerCase();
    const submitInput = control instanceof HTMLInputElement && control.type === "submit";
    const authLink = control instanceof HTMLAnchorElement && ["#signup", "#login"].includes(control.getAttribute("href") || "");
    if (tag === "button" || submitInput || authLink || control.getAttribute("role") === "button" || control.hasAttribute("data-auth")) {
      return control as HTMLElement;
    }
    control = control.parentElement;
  }
  return null;
};

document.addEventListener("click", (event: MouseEvent) => {
  const control = findControl(event.target);
  if (!control) return;
  latestAction = (control.getAttribute("aria-label") || control.innerText || control.textContent || control.id || "bouton sans libellé").trim().slice(0, 100);
  latestActionAt = Date.now();
}, true);

const reportClientError = (error: unknown, source = ""): void => {
  const normalized = error instanceof Error ? error : new Error(String(error || "Erreur inconnue"));
  const message = normalized.message;
  const stack = normalized.stack || "";
  if (!notice) {
    notice = document.createElement("section") as DiagnosticNotice;
    notice.setAttribute("role", "alert");
    notice.style.cssText = "position:fixed;z-index:99999;left:12px;right:12px;bottom:12px;max-height:min(55vh,420px);overflow:auto;padding:14px 16px;border:1px solid #ff7588;border-radius:12px;background:#25121b;color:#fff;font:14px/1.5 system-ui,sans-serif;box-shadow:0 8px 30px #0009";
    const heading = document.createElement("strong");
    heading.textContent = "Erreur Audinoo — action interrompue";
    const action = document.createElement("p");
    const detail = document.createElement("p");
    const location = document.createElement("small");
    const disclosure = document.createElement("details");
    const summary = document.createElement("summary");
    const stackText = document.createElement("pre");
    const close = document.createElement("button");
    summary.textContent = "Détails techniques";
    stackText.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.45 monospace;max-height:180px;overflow:auto;user-select:text";
    disclosure.append(summary, stackText);
    close.type = "button";
    close.textContent = "Fermer";
    close.style.cssText = "margin-top:8px;padding:7px 12px;border:1px solid #ffffff55;border-radius:8px;background:#ffffff12;color:white;font:inherit";
    close.addEventListener("click", () => { if (notice) notice.hidden = true; });
    notice.append(heading, action, detail, location, disclosure, close);
    document.body.append(notice);
    notice._errorFields = { action, detail, location, disclosure, stackText };
  }
  const fields = notice._errorFields;
  if (!fields) return;
  fields.action.textContent = Date.now() - latestActionAt < 15000 ? "Bouton/action : " + latestAction : "Action : erreur JavaScript";
  fields.detail.textContent = (normalized.name ? normalized.name + ": " : "") + message;
  fields.location.textContent = source ? "Emplacement : " + source : "";
  fields.location.hidden = !source;
  fields.stackText.textContent = stack || message;
  fields.disclosure.hidden = !stack;
  notice.hidden = false;
};

document.addEventListener("touchstart", (event: TouchEvent) => {
  const touch = event.touches[0];
  if (!touch || document.querySelector(".auth-overlay.open")) return;
  const authButtons = document.querySelectorAll<HTMLElement>('.auth-trigger, a[href="#signup"], a[href="#login"]');
  let intendedButton: HTMLElement | null = null;
  for (const button of authButtons) {
    const rect = button.getBoundingClientRect();
    if (touch.clientX >= rect.left && touch.clientX <= rect.right && touch.clientY >= rect.top && touch.clientY <= rect.bottom) {
      intendedButton = button;
      break;
    }
  }
  if (!intendedButton) return;
  latestAction = (intendedButton.getAttribute("aria-label") || intendedButton.innerText || intendedButton.textContent || intendedButton.id || "connexion").trim().slice(0, 100);
  latestActionAt = Date.now();
  const hitTarget = document.elementFromPoint(touch.clientX, touch.clientY);
  const actualControl = findControl(hitTarget);
  if (actualControl !== intendedButton && !intendedButton.contains(actualControl)) {
    const describe = (element: Element | null): string => {
      if (!element) return "aucun élément détecté";
      const tag = element.tagName.toLowerCase();
      const id = element.id ? "#" + element.id : "";
      const className = element instanceof HTMLElement ? element.className : "";
      const classes = typeof className === "string" && className.trim() ? "." + className.trim().replace(/\s+/g, ".") : "";
      const style = window.getComputedStyle(element);
      return "<" + tag + id + classes + "> (position: " + style.position + "; z-index: " + style.zIndex + "; pointer-events: " + style.pointerEvents + ")";
    };
    reportClientError(new Error("Le toucher vise « " + latestAction + " », mais " + describe(hitTarget) + " intercepte le toucher au-dessus du bouton."), "diagnostic tactile mobile");
    return;
  }
  const checkOpen = (): void => {
    if (!document.querySelector(".auth-overlay.open")) {
      reportClientError(new Error("Le téléphone a bien transmis le toucher à « " + latestAction + " », mais le formulaire ne s’est pas ouvert. Vérifie le détail technique ci-dessous."), "diagnostic tactile mobile");
    }
  };
  const onEnd = (): void => {
    document.removeEventListener("touchcancel", onCancel, true);
    window.setTimeout(checkOpen, 500);
  };
  const onCancel = (): void => document.removeEventListener("touchend", onEnd, true);
  document.addEventListener("touchend", onEnd, { once: true, capture: true, passive: true });
  document.addEventListener("touchcancel", onCancel, { once: true, capture: true, passive: true });
}, { capture: true, passive: true });

window.addEventListener("error", (event: ErrorEvent) => {
  reportClientError(event.error || event.message, event.filename ? event.filename + ":" + (event.lineno || 0) + ":" + (event.colno || 0) : "");
});
window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => reportClientError(event.reason));
