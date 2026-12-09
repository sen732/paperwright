/**
 * Filling in forms: over each rendered page, a control for every form field widget (text box, check box, radio button, drop-down,
 * list). A change is committed to the document as soon as the reader leaves the control or picks an option. The controls are
 * built once per state of the document; a change made here does not rebuild them, so Tab goes on to the next field.
 */

import type { FormFieldInfo, FormValue } from '../../engine/edit';

export interface FormLayerOptions {
  host: HTMLElement;
  list(key: string): Promise<FormFieldInfo[]>;
  commit(name: string, value: FormValue): void;
}

export class FormLayer {
  private fields: FormFieldInfo[] = [];
  private lastKey = '';
  private requested = '';
  private generation = 0;
  private own = false;
  private enabled = false;

  constructor(private readonly options: FormLayerOptions) {}

  /** Call after this layer committed a value: the next change of `key` is its own and does not rebuild the controls. */
  noteOwnCommit(): void {
    this.own = true;
  }

  sync(params: { enabled: boolean; key: string; pages: number[]; rotated: boolean; busy: boolean }): void {
    const { enabled, key, pages, rotated, busy } = params;
    this.enabled = enabled && !rotated;
    if (!this.enabled) {
      this.clear();
      return;
    }
    if (key !== this.lastKey) {
      if (this.own && this.lastKey !== '' && this.fields.length > 0) {
        // Our own change: the controls already show it.
        this.own = false;
        this.lastKey = key;
        this.requested = key;
      } else {
        this.own = false;
        this.removeLayers();
        this.fields = [];
        this.lastKey = key;
        this.generation++;
      }
    }
    if (this.requested !== key) {
      this.requested = key;
      const generation = this.generation;
      this.options
        .list(key)
        .then((fields) => {
          if (generation !== this.generation) return;
          this.fields = fields;
          this.paint(pages, busy);
        })
        .catch(() => {
          this.requested = '';
        });
    }
    this.paint(pages, busy);
  }

  destroy(): void {
    this.clear();
  }

  private clear(): void {
    this.removeLayers();
    this.fields = [];
    this.lastKey = '';
    this.requested = '';
    this.own = false;
    this.generation++;
  }

  private removeLayers(): void {
    for (const el of Array.from(this.options.host.querySelectorAll('.pw-formlayer'))) el.remove();
  }

  private paint(pages: number[], busy: boolean): void {
    if (!this.enabled || this.fields.length === 0) return;
    const host = this.options.host.querySelector<HTMLElement>('.pw-page-host:not([hidden])');
    if (!host) return;
    for (const page of pages) {
      const element = host.querySelector<HTMLElement>(`.pw-page[data-page="${page}"]`);
      if (!element) continue;
      let layer = element.querySelector<HTMLElement>(':scope > .pw-formlayer');
      if (!layer) {
        layer = element.ownerDocument.createElement('div');
        layer.className = 'pw-formlayer';
        layer.dataset.page = String(page);
        element.append(layer);
        this.build(layer, element, page);
      }
      layer.classList.toggle('is-busy', busy);
    }
  }

  private build(layer: HTMLElement, pageElement: HTMLElement, page: number): void {
    const doc = layer.ownerDocument;
    const pageBox = pageElement.getBoundingClientRect();
    for (const field of this.fields) {
      field.widgets.forEach((w, index) => {
        if (w.page !== page - 1) return;
        const s = pageBox.width / w.pageWidth;
        let control: HTMLElement | null = null;
        const label = field.name + (field.widgets.length > 1 && field.type !== 'radio' ? ` ${index + 1}` : '');
        if (field.type === 'text') {
          const multi = field.multiline;
          const input = doc.createElement(multi ? 'textarea' : 'input');
          if (!multi) (input as HTMLInputElement).type = field.password ? 'password' : 'text';
          input.value = typeof field.value === 'string' ? field.value : '';
          if (field.maxLength) input.maxLength = field.maxLength;
          input.style.fontSize = `${Math.max(7, Math.min(multi ? 12 : w.rect.height * 0.62, 16)) * s}px`;
          input.addEventListener('change', () => this.send(field.name, input.value));
          if (!multi) input.addEventListener('keydown', (e) => (e as KeyboardEvent).key === 'Enter' && (e.preventDefault(), input.blur()));
          control = input;
        } else if (field.type === 'checkbox') {
          const input = doc.createElement('input');
          input.type = 'checkbox';
          input.checked = field.value === true;
          input.addEventListener('change', () => this.send(field.name, input.checked));
          control = input;
        } else if (field.type === 'radio') {
          const input = doc.createElement('input');
          input.type = 'radio';
          input.name = field.name;
          input.value = w.onValue ?? String(index);
          input.checked = field.value === input.value;
          input.addEventListener('change', () => input.checked && this.send(field.name, input.value));
          control = input;
        } else if (field.type === 'dropdown' || field.type === 'list') {
          const select = doc.createElement('select');
          if (field.type === 'list') {
            select.multiple = true;
          } else {
            const blank = doc.createElement('option');
            blank.value = '';
            select.append(blank);
          }
          const chosen = new Set(Array.isArray(field.value) ? field.value : [field.value as string]);
          for (const o of field.options) {
            const opt = doc.createElement('option');
            opt.value = o;
            opt.textContent = o;
            opt.selected = chosen.has(o);
            select.append(opt);
          }
          select.style.fontSize = `${Math.max(7, Math.min(w.rect.height * 0.62, 16)) * s}px`;
          select.addEventListener('change', () => this.send(field.name, field.type === 'list' ? Array.from(select.selectedOptions).map((o) => o.value) : select.value));
          control = select;
        }
        if (!control) return;
        control.classList.add('pw-formfield');
        control.setAttribute('aria-label', label);
        control.dataset.field = field.name;
        if (field.readOnly) {
          control.dataset.locked = '1';
          (control as HTMLInputElement).disabled = true;
        }
        if (field.required) control.classList.add('is-required');
        const st = control.style;
        st.left = `${w.rect.x * s}px`;
        st.top = `${w.rect.y * s}px`;
        st.width = `${w.rect.width * s}px`;
        st.height = `${w.rect.height * s}px`;
        layer.append(control);
      });
    }
  }

  private send(name: string, value: FormValue): void {
    this.noteOwnCommit();
    this.options.commit(name, value);
  }
}
