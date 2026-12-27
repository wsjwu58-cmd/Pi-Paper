import type { ComfyMapping, ComfyValue } from '@/desktop/desktop-bridge'
import { t as uiText } from '@/lib/i18n'

type Values = Record<string, ComfyValue>

export function ComfyWorkflowFields({ mapping, values, onChange }: {
  mapping: ComfyMapping
  values: Values
  onChange: (values: Values) => void
}) {
  const media = { image: uiText('图片'), audio: uiText('音频'), video: uiText('视频') }
  const control = 'w-full min-w-0 rounded-lg border border-current/15 bg-transparent px-2 py-1.5 text-[12px]'
  return <div className="flex flex-col gap-2 text-[12px]" data-testid="comfy-parameters">
    {mapping.inputs.map(input => <div key={input.id} className="flex justify-between gap-3">
      <strong className="shrink-0">{media[input.kind]} {input.index + 1}</strong>
      <span className="truncate opacity-75">{input.label}</span>
    </div>)}
    {!!mapping.fields.length && <details>
      <summary className="cursor-pointer font-semibold">{uiText('工作流参数')} · {mapping.fields.length}</summary>
      <div className="nowheel mt-2 flex max-h-52 flex-col gap-2 overflow-y-auto pr-1">
        {mapping.fields.map(field => {
          const value = values[field.id] ?? field.value
          const update = (next: ComfyValue) => onChange({ ...values, [field.id]: next })
          return <label key={field.id} className="grid grid-cols-2 items-center gap-2" data-field={field.id}>
            <span title={field.label} className="truncate">{field.key} <small className="opacity-60">#{field.id.split('.')[0]}</small></span>
            {field.kind === 'boolean'
              ? <input type="checkbox" className="justify-self-start" checked={value === true} onChange={e => update(e.target.checked)} />
              : field.kind === 'select'
                ? <select className={control} value={String(value)}
                    onChange={e => update(field.choices?.[e.target.selectedIndex] ?? field.value)}>
                    {field.choices?.map(choice => <option value={choice} key={choice}>{choice}</option>)}
                  </select>
                : field.kind === 'text'
                  ? <textarea rows={2} className={control} maxLength={32768} value={String(value)} onChange={e => update(e.target.value)} />
                  : <input type="number" className={control} min={field.min} max={field.max}
                      step={field.step ?? (field.kind === 'integer' ? 1 : 'any')} value={String(value)}
                      onChange={e => update(e.target.value === '' ? '' : e.target.valueAsNumber)} />}
          </label>
        })}
        <button type="button" className="self-end underline" onClick={() => onChange({})}>{uiText('恢复导入值')}</button>
      </div>
    </details>}
    {!mapping.promptField && <p className="opacity-75">{uiText('此工作流不使用画布提示词。')}</p>}
  </div>
}
