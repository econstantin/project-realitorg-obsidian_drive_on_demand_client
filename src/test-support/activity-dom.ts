/** Obsidian's element helpers backed by real DOM nodes for Activity UI tests. */
export function activityElement<K extends keyof HTMLElementTagNameMap>(tag: K, options?: { cls?: string; text?: string }): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = options?.cls ?? '';
  el.textContent = options?.text ?? '';
  const create = <T extends keyof HTMLElementTagNameMap>(type: T, childOptions?: { cls?: string; text?: string }) =>
    el.appendChild(activityElement(type, childOptions));
  return Object.assign(el, {
    empty: () => el.replaceChildren(),
    setText: (value: string) => { el.textContent = value; },
    setAttr: (name: string, value: string) => el.setAttribute(name, value),
    addClass: (cls: string) => el.classList.add(cls),
    toggleClass: (cls: string, enabled: boolean) => el.classList.toggle(cls, enabled),
    setCssProps: (props: Record<string, string>) => {
      for (const [name, value] of Object.entries(props)) el.style.setProperty(name, value);
    },
    createEl: create,
    createDiv: (childOptions?: { cls?: string; text?: string }) => create('div', childOptions),
    createSpan: (childOptions?: { cls?: string; text?: string }) => create('span', childOptions),
  });
}
