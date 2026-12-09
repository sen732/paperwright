import { useEffect, useRef, useState } from 'react';
import type { FieldChanges, FormDataFormat, FormFieldInfo, NewField, NewFieldType } from '../../engine/edit';
import { Dialog } from './Dialog';

export const FIELD_TYPES: Array<{ type: NewFieldType; label: string }> = [
  { type: 'text', label: 'Text field' },
  { type: 'multiline', label: 'Multi-line text' },
  { type: 'checkbox', label: 'Check box' },
  { type: 'radio', label: 'Radio button' },
  { type: 'dropdown', label: 'Drop-down' },
  { type: 'list', label: 'List box' },
];

const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => l !== '');

/** Asks for the name and properties of a new field whose box was just dragged. */
export function NewFieldDialog(props: { type: NewFieldType; rect: NewField['rect']; existing: FormFieldInfo[]; onConfirm(field: NewField): void; onCancel(): void }) {
  const [name, setName] = useState('');
  const [option, setOption] = useState('');
  const [choices, setChoices] = useState('');
  const [required, setRequired] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [tooltip, setTooltip] = useState('');
  const [fontSize, setFontSize] = useState('');
  const [maxLength, setMaxLength] = useState('');
  const t = props.type;
  const group = t === 'radio' && props.existing.some((f) => f.name === name && f.type === 'radio');
  const clash = props.existing.some((f) => f.name === name) && !group;
  const list = lines(choices);
  const invalid =
    name.trim() === '' ? 'Give the field a name.' :
    name.includes('..') || name.startsWith('.') || name.endsWith('.') ? 'The name cannot start or end with a full stop.' :
    clash ? `A field named "${name}" already exists.` :
    t === 'radio' && option.trim() === '' ? 'Give this radio button its choice name.' :
    (t === 'dropdown' || t === 'list') && list.length === 0 ? 'Type the choices, one on each line.' :
    new Set(list).size !== list.length ? 'The choices must all be different.' :
    fontSize !== '' && !(Number(fontSize) >= 0 && Number(fontSize) <= 200) ? 'The font size must be between 0 and 200.' :
    maxLength !== '' && !(Number.isInteger(Number(maxLength)) && Number(maxLength) > 0) ? 'The length limit must be a whole number above zero.' : null;
  return (
    <Dialog
      title={`New ${FIELD_TYPES.find((f) => f.type === t)?.label.toLowerCase() ?? 'field'}`}
      testId="new-field-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Cancel</button>
          <button
            type="button"
            disabled={invalid !== null}
            onClick={() =>
              props.onConfirm({
                type: t,
                name: name.trim(),
                rect: props.rect,
                ...(t === 'radio' ? { option: option.trim() } : {}),
                ...(t === 'dropdown' || t === 'list' ? { options: list } : {}),
                ...(required ? { required } : {}),
                ...(readOnly ? { readOnly } : {}),
                ...(tooltip ? { tooltip } : {}),
                ...(fontSize !== '' ? { fontSize: Number(fontSize) } : {}),
                ...(maxLength !== '' && (t === 'text' || t === 'multiline') ? { maxLength: Number(maxLength) } : {}),
              })
            }
          >
            Add field
          </button>
        </>
      }
    >
      <label>
        Name
        <input aria-label="Field name" data-autofocus value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {t === 'radio' && (
        <label>
          This button's choice
          <input aria-label="Choice name" value={option} onChange={(e) => setOption(e.target.value)} />
        </label>
      )}
      {(t === 'dropdown' || t === 'list') && (
        <label>
          Choices (one on each line)
          <textarea aria-label="Choices" rows={4} value={choices} onChange={(e) => setChoices(e.target.value)} />
        </label>
      )}
      <label>
        Tooltip
        <input aria-label="Tooltip" value={tooltip} onChange={(e) => setTooltip(e.target.value)} />
      </label>
      {t !== 'checkbox' && t !== 'radio' && (
        <label>
          Font size (0 = automatic)
          <input aria-label="Font size" inputMode="numeric" value={fontSize} onChange={(e) => setFontSize(e.target.value)} />
        </label>
      )}
      {(t === 'text' || t === 'multiline') && (
        <label>
          Longest text allowed
          <input aria-label="Length limit" inputMode="numeric" value={maxLength} onChange={(e) => setMaxLength(e.target.value)} />
        </label>
      )}
      <label>
        <input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} /> Required
      </label>
      <label>
        <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} /> Read-only
      </label>
      <p className={invalid ? 'pw-error' : 'pw-hint'}>{invalid ?? (group ? 'This button joins the radio group that already has this name.' : 'The field is added where you dragged.')}</p>
    </Dialog>
  );
}

/** Lists the fields; choose one to change its properties, delete it, or set how Tab moves. */
export function FieldsDialog(props: {
  fields: FormFieldInfo[] | null;
  onChange(name: string, changes: FieldChanges): void;
  onDelete(name: string): void;
  onTabOrder(order: 'row' | 'column' | 'structure'): void;
  onClose(): void;
}) {
  const fields = props.fields ?? [];
  const [selected, setSelected] = useState('');
  const field = fields.find((f) => f.name === selected) ?? fields[0];
  const [state, setState] = useState({ name: '', required: false, readOnly: false, tooltip: '', maxLength: '', options: '', fontSize: '' });
  const loaded = useRef('');
  useEffect(() => {
    if (field && loaded.current !== field.name) {
      loaded.current = field.name;
      setState({ name: field.name, required: field.required, readOnly: field.readOnly, tooltip: '', maxLength: field.maxLength ? String(field.maxLength) : '', options: field.options.join('\n'), fontSize: '' });
    }
  }, [field]);
  const hasChoices = field?.type === 'dropdown' || field?.type === 'list';
  const invalid =
    state.name.trim() === '' || state.name.includes('.') ? 'The name cannot be empty or contain a full stop.' :
    state.name !== field?.name && fields.some((f) => f.name === state.name) ? 'Another field has that name.' :
    state.maxLength !== '' && !(Number.isInteger(Number(state.maxLength)) && Number(state.maxLength) > 0) ? 'The length limit must be a whole number above zero.' :
    state.fontSize !== '' && !(Number(state.fontSize) >= 0 && Number(state.fontSize) <= 200) ? 'The font size must be between 0 and 200.' :
    hasChoices && lines(state.options).length === 0 ? 'Keep at least one choice.' : null;
  return (
    <Dialog
      title="Form fields"
      testId="fields-dialog"
      onCancel={props.onClose}
      actions={
        <>
          <button type="button" onClick={props.onClose}>Close</button>
          <button
            type="button"
            disabled={!field || invalid !== null}
            onClick={() => {
              if (!field) return;
              const changes: FieldChanges = { required: state.required, readOnly: state.readOnly };
              if (state.name !== field.name) changes.name = state.name;
              if (state.tooltip !== '') changes.tooltip = state.tooltip;
              if (field.type === 'text') changes.maxLength = state.maxLength === '' ? null : Number(state.maxLength);
              if (hasChoices) changes.options = lines(state.options);
              if (state.fontSize !== '' && field.type !== 'checkbox' && field.type !== 'radio') changes.fontSize = Number(state.fontSize);
              props.onChange(field.name, changes);
            }}
          >
            Apply changes
          </button>
        </>
      }
    >
      {props.fields === null && <p className="pw-hint">Reading the form…</p>}
      {props.fields !== null && fields.length === 0 && <p className="pw-hint">This document has no form fields. Use Add field to create some.</p>}
      {field && (
        <>
          <label>
            Field
            <select aria-label="Field" value={field.name} onChange={(e) => setSelected(e.target.value)}>
              {fields.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.name} ({f.type})
                </option>
              ))}
            </select>
          </label>
          <label>
            Name
            <input aria-label="Name" value={state.name} onChange={(e) => setState({ ...state, name: e.target.value })} />
          </label>
          <label>
            Tooltip (leave empty to keep the current one)
            <input aria-label="Tooltip" value={state.tooltip} onChange={(e) => setState({ ...state, tooltip: e.target.value })} />
          </label>
          {field.type === 'text' && (
            <label>
              Longest text allowed (empty = no limit)
              <input aria-label="Length limit" value={state.maxLength} onChange={(e) => setState({ ...state, maxLength: e.target.value })} />
            </label>
          )}
          {hasChoices && (
            <label>
              Choices (one on each line)
              <textarea aria-label="Choices" rows={4} value={state.options} onChange={(e) => setState({ ...state, options: e.target.value })} />
            </label>
          )}
          {field.type !== 'checkbox' && field.type !== 'radio' && field.type !== 'signature' && field.type !== 'button' && (
            <label>
              Font size (empty = keep, 0 = automatic)
              <input aria-label="Font size" value={state.fontSize} onChange={(e) => setState({ ...state, fontSize: e.target.value })} />
            </label>
          )}
          <label>
            <input type="checkbox" checked={state.required} onChange={(e) => setState({ ...state, required: e.target.checked })} /> Required
          </label>
          <label>
            <input type="checkbox" checked={state.readOnly} onChange={(e) => setState({ ...state, readOnly: e.target.checked })} /> Read-only
          </label>
          <p className={invalid ? 'pw-error' : 'pw-hint'}>{invalid ?? ' '}</p>
          <p>
            <button type="button" onClick={() => props.onDelete(field.name)}>
              Delete this field
            </button>
          </p>
        </>
      )}
      <label>
        Tab order on all pages
        <select aria-label="Tab order" defaultValue="" onChange={(e) => e.target.value && props.onTabOrder(e.target.value as 'row' | 'column' | 'structure')}>
          <option value="">Choose…</option>
          <option value="row">Row by row</option>
          <option value="column">Column by column</option>
          <option value="structure">Document order</option>
        </select>
      </label>
    </Dialog>
  );
}

const EXT: Record<FormDataFormat, string> = { json: 'json', xfdf: 'xfdf', fdf: 'fdf' };

/** Export the values of the form as a file, or fill the form from a data file. */
export function FormDataDialog(props: { load(format: FormDataFormat): Promise<string>; onImport(format: FormDataFormat, text: string): void; onCancel(): void }) {
  const [format, setFormat] = useState<FormDataFormat>('json');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const read = useRef(0);
  useEffect(() => {
    const id = ++read.current;
    props.load(format).then(
      (t) => id === read.current && (setText(t), setError(null)),
      () => id === read.current && setError('The form data could not be read.'),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [format]);
  return (
    <Dialog
      title="Form data"
      testId="form-data-dialog"
      onCancel={props.onCancel}
      actions={
        <>
          <button type="button" onClick={props.onCancel}>Close</button>
          <button
            type="button"
            onClick={() => {
              const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
              const a = document.createElement('a');
              a.href = url;
              a.download = `form-data.${EXT[format]}`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}
          >
            Save as file
          </button>
          <button type="button" disabled={text.trim() === ''} onClick={() => props.onImport(format, text)}>
            Fill the form from this text
          </button>
        </>
      }
    >
      <label>
        Format
        <select aria-label="Format" value={format} onChange={(e) => setFormat(e.target.value as FormDataFormat)}>
          <option value="json">JSON</option>
          <option value="xfdf">XFDF</option>
          <option value="fdf">FDF</option>
        </select>
      </label>
      <label>
        Open a data file
        <input
          type="file"
          aria-label="Data file"
          accept=".json,.xfdf,.fdf,.xml,.txt"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            if (file.size > 8 * 1024 * 1024) return setError('That file is too large.');
            const ext = file.name.split('.').pop()?.toLowerCase();
            if (ext === 'json' || ext === 'xfdf' || ext === 'fdf') setFormat(ext);
            else if (ext === 'xml') setFormat('xfdf');
            void file.text().then((t) => (setText(t), setError(null)));
          }}
        />
      </label>
      <label>
        Data (the current values of the form, or paste or open a file to fill it)
        <textarea aria-label="Form data" rows={10} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      {error && <p className="pw-error">{error}</p>}
    </Dialog>
  );
}
