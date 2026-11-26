import React, { useEffect, useRef } from "react";

export type ImportFileFormat = "json" | "wav";

export interface SplitImportDetail {
  format: ImportFileFormat;
}

const TEMPLATE_STYLES = `
  :host {
    display: inline-block;
    position: relative;
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, sans-serif;
  }

  .split-root {
    display: inline-flex;
    align-items: stretch;
    border: 1px solid #334155;
    border-radius: 0.5rem;
    background: #080b11;
    overflow: hidden;
    transition: border-color 150ms ease, background-color 150ms ease;
  }

  .split-root:hover:not(.is-disabled) {
    border-color: #475569;
  }

  .split-root.is-disabled {
    opacity: 0.5;
    pointer-events: none;
  }

  button {
    appearance: none;
    border: 0;
    background: transparent;
    color: #e2e8f0;
    font: inherit;
    font-size: 0.75rem;
    line-height: 1rem;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background-color 150ms ease, color 150ms ease;
  }

  button:focus-visible {
    outline: 2px solid #06b6d4;
    outline-offset: -2px;
  }

  .primary-btn {
    padding: 0.5rem 0.75rem;
    gap: 0.4rem;
    font-weight: 600;
    white-space: nowrap;
  }

  .primary-btn:hover {
    background: rgba(30, 41, 59, 0.75);
  }

  .icon {
    width: 0.875rem;
    height: 0.875rem;
    color: #22d3ee;
    flex-shrink: 0;
  }

  .main-label {
    color: #f1f5f9;
    font-weight: 600;
  }

  .format-bracket {
    color: #94a3b8;
    font-size: 0.6875rem;
    font-weight: 500;
    letter-spacing: 0.01em;
  }

  .divider {
    width: 1px;
    background: #334155;
    flex-shrink: 0;
  }

  .toggle-btn {
    padding: 0.5rem 0.45rem;
    color: #94a3b8;
  }

  .toggle-btn:hover,
  .toggle-btn[aria-expanded="true"] {
    background: rgba(30, 41, 59, 0.75);
    color: #e2e8f0;
  }

  .chevron {
    width: 0.875rem;
    height: 0.875rem;
    transition: transform 150ms ease;
  }

  .toggle-btn[aria-expanded="true"] .chevron {
    transform: rotate(180deg);
  }

  .menu {
    position: absolute;
    top: calc(100% + 0.375rem);
    right: 0;
    min-width: 11.5rem;
    background: #0f1521;
    border: 1px solid #334155;
    border-radius: 0.5rem;
    padding: 0.25rem;
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.45);
    z-index: 60;
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }

  .menu[hidden] {
    display: none;
  }

  .menu-item {
    width: 100%;
    justify-content: space-between;
    padding: 0.45rem 0.6rem;
    border-radius: 0.375rem;
    text-align: left;
    gap: 0.65rem;
  }

  .menu-item:hover {
    background: rgba(30, 41, 59, 0.85);
  }

  .menu-item-text {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }

  .menu-item-title {
    color: #f1f5f9;
    font-weight: 600;
    font-size: 0.75rem;
  }

  .menu-item-sub {
    color: #94a3b8;
    font-size: 0.6875rem;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  .check {
    width: 0.875rem;
    height: 0.875rem;
    color: #22d3ee;
    flex-shrink: 0;
    opacity: 0;
  }

  .menu-item[aria-checked="true"] .check {
    opacity: 1;
  }
`;

export class SplitImportButtonElement extends HTMLElement {
  public static get observedAttributes(): string[] {
    return ["format", "disabled"];
  }

  private readonly shadow: ShadowRoot;
  private menuOpen = false;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: "open" });
  }

  public get format(): ImportFileFormat {
    return this.getAttribute("format") === "wav" ? "wav" : "json";
  }

  public set format(next: ImportFileFormat) {
    this.setAttribute("format", next === "wav" ? "wav" : "json");
  }

  public get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  public set disabled(next: boolean) {
    if (next) {
      this.setAttribute("disabled", "");
    } else {
      this.removeAttribute("disabled");
    }
  }

  public connectedCallback(): void {
    this.render();
    document.addEventListener("pointerdown", this.handleOutsidePointerDown);
    document.addEventListener("keydown", this.handleKeyDown);
  }

  public disconnectedCallback(): void {
    document.removeEventListener("pointerdown", this.handleOutsidePointerDown);
    document.removeEventListener("keydown", this.handleKeyDown);
  }

  public attributeChangedCallback(): void {
    if (this.isConnected) {
      this.render();
    }
  }

  private handleOutsidePointerDown = (ev: PointerEvent) => {
    if (!this.menuOpen) return;
    const path = ev.composedPath();
    if (!path.includes(this)) {
      this.menuOpen = false;
      this.render();
    }
  };

  private handleKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && this.menuOpen) {
      this.menuOpen = false;
      this.render();
    }
  };

  private emitImport(format: ImportFileFormat): void {
    this.dispatchEvent(
      new CustomEvent<SplitImportDetail>("import-action", {
        bubbles: true,
        composed: true,
        detail: { format },
      }),
    );
  }

  private selectFormat(next: ImportFileFormat): void {
    this.menuOpen = false;
    this.format = next;
    this.dispatchEvent(
      new CustomEvent<SplitImportDetail>("format-change", {
        bubbles: true,
        composed: true,
        detail: { format: next },
      }),
    );
    this.emitImport(next);
  }

  private render(): void {
    const fmt = this.format;
    const isDisabled = this.disabled;
    const formatLabel = fmt === "wav" ? "WAV" : "JSON";

    this.shadow.innerHTML = `
      <style>${TEMPLATE_STYLES}</style>
      <div class="split-root${isDisabled ? " is-disabled" : ""}">
        <button
          type="button"
          class="primary-btn"
          ${isDisabled ? "disabled" : ""}
          aria-label="Import ${formatLabel} file"
        >
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="17 8 12 3 7 8"/>
            <line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
          <span class="main-label">Import</span>
          <span class="format-bracket">(${formatLabel})</span>
        </button>
        <span class="divider" aria-hidden="true"></span>
        <button
          type="button"
          class="toggle-btn"
          ${isDisabled ? "disabled" : ""}
          aria-haspopup="menu"
          aria-expanded="${this.menuOpen ? "true" : "false"}"
          aria-label="Select import file format"
        >
          <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="6 9 12 15 18 9"/>
          </svg>
        </button>
      </div>
      <div class="menu" role="menu" ${this.menuOpen ? "" : "hidden"}>
        <button
          type="button"
          class="menu-item"
          role="menuitemradio"
          data-format="json"
          aria-checked="${fmt === "json" ? "true" : "false"}"
        >
          <span class="menu-item-text">
            <span class="menu-item-title">JSON</span>
            <span class="menu-item-sub">.sound.json</span>
          </span>
          <svg class="check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12"/>
          </svg>
        </button>
        <button
          type="button"
          class="menu-item"
          role="menuitemradio"
          data-format="wav"
          aria-checked="${fmt === "wav" ? "true" : "false"}"
        >
          <span class="menu-item-text">
            <span class="menu-item-title">WAV</span>
            <span class="menu-item-sub">.wav audio</span>
          </span>
          <svg class="check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12"/>
          </svg>
        </button>
      </div>
    `;

    const primaryBtn = this.shadow.querySelector<HTMLButtonElement>(".primary-btn");
    const toggleBtn = this.shadow.querySelector<HTMLButtonElement>(".toggle-btn");
    const menuItems = this.shadow.querySelectorAll<HTMLButtonElement>(".menu-item");

    primaryBtn?.addEventListener("click", () => {
      if (this.disabled) return;
      this.menuOpen = false;
      this.emitImport(this.format);
    });

    toggleBtn?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (this.disabled) return;
      this.menuOpen = !this.menuOpen;
      this.render();
    });

    menuItems.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (this.disabled) return;
        const chosen = btn.dataset.format === "wav" ? "wav" : "json";
        this.selectFormat(chosen);
      });
    });
  }
}

export const SPLIT_IMPORT_BUTTON_TAG = "split-import-button";

if (typeof window !== "undefined" && !customElements.get(SPLIT_IMPORT_BUTTON_TAG)) {
  customElements.define(SPLIT_IMPORT_BUTTON_TAG, SplitImportButtonElement);
}

interface SplitImportButtonProps {
  format?: ImportFileFormat;
  disabled?: boolean;
  onFormatChange?: (format: ImportFileFormat) => void;
  onImport: (format: ImportFileFormat) => void;
}

export const SplitImportButton: React.FC<SplitImportButtonProps> = ({
  format = "json",
  disabled = false,
  onFormatChange,
  onImport,
}) => {
  const hostRef = useRef<SplitImportButtonElement | null>(null);
  const onImportRef = useRef(onImport);
  const onFormatChangeRef = useRef(onFormatChange);
  onImportRef.current = onImport;
  onFormatChangeRef.current = onFormatChange;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const handleImport = (ev: Event) => {
      const detail = (ev as CustomEvent<SplitImportDetail>).detail;
      onImportRef.current(detail?.format ?? "json");
    };
    const handleFormatChange = (ev: Event) => {
      const detail = (ev as CustomEvent<SplitImportDetail>).detail;
      onFormatChangeRef.current?.(detail?.format ?? "json");
    };
    el.addEventListener("import-action", handleImport);
    el.addEventListener("format-change", handleFormatChange);
    return () => {
      el.removeEventListener("import-action", handleImport);
      el.removeEventListener("format-change", handleFormatChange);
    };
  }, []);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    el.format = format;
    el.disabled = disabled;
  }, [format, disabled]);

  return React.createElement(SPLIT_IMPORT_BUTTON_TAG, {
    ref: hostRef,
    format,
    ...(disabled ? { disabled: "" } : {}),
  });
};
